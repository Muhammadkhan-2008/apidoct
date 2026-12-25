import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { scanAndAutoFetchFreeModels, sizeOf } from '../../services/free-model-scanner.js';
import { parseOffers } from '../../services/provider-models.js';
import { mintDashboardToken } from '../helpers/auth.js';

const realFetch = globalThis.fetch;

describe('the list of models follows the providers', () => {
  /** What each provider answers, by host; a number = that HTTP status. */
  let lists: Record<string, unknown>;
  let session: string;

  beforeAll(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); });

  beforeEach(() => {
    initDb(':memory:');
    getDb().exec(`DELETE FROM fallback_config; DELETE FROM profile_models; DELETE FROM models; DELETE FROM api_keys;
      DELETE FROM catalog_model_tombstones; DELETE FROM model_overrides;`);
    lists = {};
    session = mintDashboardToken();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === '127.0.0.1') return realFetch(input, init);
      const answer = lists[url.hostname];
      if (typeof answer === 'number' || answer === undefined) return new Response('{}', { status: (answer as number) ?? 500 });
      return Response.json(answer);
    });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('turns a model off when its provider drops it, and on again when it is back', async () => {
    addKey('groq');
    addModel('groq', 'old');
    addModel('groq', 'new');
    lists['api.groq.com'] = { data: [{ id: 'new' }] };
    await scanAndAutoFetchFreeModels();
    expect(state('old')).toEqual([0, 'not offered']);
    expect(state('new')).toEqual([1, null]);

    lists['api.groq.com'] = { data: [{ id: 'new' }, { id: 'old' }] };
    await scanAndAutoFetchFreeModels();
    expect(state('old')).toEqual([1, null]);
  });

  it('changes nothing when a provider does not answer or uses other names', async () => {
    addKey('groq');
    addModel('groq', 'a');
    for (const answer of [503, { data: [] }, { data: [{ id: 'accounts/x/a' }] }]) {
      lists['api.groq.com'] = answer;
      await scanAndAutoFetchFreeModels();
      expect(state('a')).toEqual([1, null]);
    }
  });

  it('turns models without a key off and brings them back with the key', async () => {
    addModel('groq', 'a');
    await scanAndAutoFetchFreeModels();
    expect(state('a')).toEqual([0, 'no key']);
    addKey('groq');
    lists['api.groq.com'] = 503;
    await scanAndAutoFetchFreeModels();
    expect(state('a')).toEqual([1, null]);
  });

  it('uses the models at once when a key is added or turned on', async () => {
    addModel('groq', 'a');
    addModel('mistral', 'b');
    await scanAndAutoFetchFreeModels();
    const { body } = await call('POST', '/api/keys', { platform: 'groq', key: 'gsk_test' });
    expect([body.modelsAvailable, body.notice ?? null, state('a'), state('b')]).toEqual([1, null, [1, null], [0, 'no key']]);

    await call('PATCH', `/api/keys/${body.id}`, { enabled: false });
    await scanAndAutoFetchFreeModels();
    expect(state('a')).toEqual([0, 'no key']);
    await call('PATCH', `/api/keys/${body.id}`, { enabled: true });
    expect(state('a')).toEqual([1, null]);
  });

  it('leaves alone what the owner turned off or on', async () => {
    addKey('groq');
    lists['api.groq.com'] = { data: [{ id: 'served' }, { id: 'other' }] };
    addModel('groq', 'other');
    await patch(addModel('groq', 'served'), { enabled: false });
    await patch(addModel('groq', 'hidden'), { enabled: true });
    await scanAndAutoFetchFreeModels();
    await scanAndAutoFetchFreeModels();
    expect(state('served')[0]).toBe(0);
    expect(state('hidden')[0]).toBe(1);
  });

  it('keeps a model retired that answers requests with "gone"', async () => {
    addKey('groq');
    const id = addModel('groq', 'dead');
    getDb().prepare("INSERT INTO catalog_model_tombstones (kind, platform, model_id, source, reason) VALUES ('chat', 'groq', 'dead', 'upstream_eol', '410')").run();
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(id);
    lists['api.groq.com'] = { data: [{ id: 'dead' }] };
    await scanAndAutoFetchFreeModels();
    expect(isInUse(id)).toBe(false);
    await patch(id, { enabled: true });
    await scanAndAutoFetchFreeModels();
    expect(isInUse(id)).toBe(true);
  });

  it("adds OpenRouter's free chat models only, and respects a deleted or renamed one", async () => {
    addKey('openrouter');
    const free = { prompt: '0', completion: '0' };
    const text = { output_modalities: ['text'], input_modalities: ['text', 'image'] };
    lists['openrouter.ai'] = { data: [
      { id: 'a/chat-550b:free', name: 'A: Chat (free)', pricing: free, architecture: text, context_length: 1000, supported_parameters: ['tools'] },
      { id: 'a/paid', pricing: { prompt: '0.1', completion: '0.1' }, architecture: text },
      { id: 'a/song', pricing: free, architecture: { output_modalities: ['audio', 'text'] } },
      { id: '~a/latest:free', pricing: free, architecture: text },
      { id: 'a/deleted:free', pricing: free, architecture: text },
    ] };
    getDb().prepare("INSERT INTO catalog_model_tombstones (kind, platform, model_id, source) VALUES ('chat', 'openrouter', 'a/deleted:free', 'user')").run();
    await scanAndAutoFetchFreeModels();
    const rows = () => getDb().prepare('SELECT model_id, display_name, size_label, context_window, supports_vision, supports_tools, enabled FROM models').all();
    const expected = { model_id: 'a/chat-550b:free', display_name: 'A: Chat (Free)', size_label: 'Frontier', context_window: 1000, supports_vision: 1, supports_tools: 1, enabled: 1 };
    expect(rows()).toEqual([expected]);

    await patch((getDb().prepare('SELECT id FROM models').get() as { id: number }).id, { displayName: 'Mine', enabled: false });
    await scanAndAutoFetchFreeModels();
    expect(rows()).toEqual([{ ...expected, display_name: 'Mine', enabled: 0 }]);
  });

  it('shows what a key can use and adds the picked ones for good', async () => {
    const keyId = addKey('google');
    addModel('google', 'gemini-old');
    lists['generativelanguage.googleapis.com'] = { models: [
      { name: 'models/gemini-new', displayName: 'Gemini New', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-old', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-new-tts', supportedGenerationMethods: ['generateContent'] },
    ] };
    const { models } = (await call('GET', `/api/keys/${keyId}/models`)).body;
    expect(models.map((model: any) => [model.id, model.name, model.contextWindow, model.enabled])).toEqual([
      ['gemini-new', 'Gemini New', 1048576, false],
      ['gemini-old', 'gemini-old', null, true],
    ]);
    expect((await call('POST', `/api/keys/${keyId}/models`, { models: [models[0]] })).status).toBe(201);
    expect(state('gemini-new')).toEqual([1, null]);

    lists['generativelanguage.googleapis.com'] = { models: [{ name: 'models/gemini-old', supportedGenerationMethods: ['generateContent'] }] };
    await scanAndAutoFetchFreeModels();
    expect(state('gemini-new')).toEqual([1, null]);
  });

  it('says why a list cannot be shown', async () => {
    const keyId = addKey('groq');
    lists['api.groq.com'] = 401;
    const { status, body } = await call('GET', `/api/keys/${keyId}/models`);
    expect([status, body.error.message]).toEqual([502, 'Groq refused its list of models (HTTP 401)']);
    expect((await call('GET', '/api/keys/999/models')).status).toBe(404);
    expect((await call('POST', `/api/keys/${keyId}/models`, { models: [] })).status).toBe(400);
  });

  it('reads the lists of Mistral and Cohere', () => {
    expect(parseOffers({ data: [
      { id: 'mistral-large-2512', aliases: ['mistral-large-latest'], max_context_length: 5, capabilities: { completion_chat: true, function_calling: false, vision: true } },
      { id: 'mistral-embed', capabilities: { completion_chat: false } },
    ] }).map(model => [model.id, model.contextWindow, model.supportsTools, model.supportsVision])).toEqual([
      ['mistral-large-2512', 5, false, true],
      ['mistral-large-latest', 5, false, true],
    ]);
    expect(parseOffers({ models: [{ name: 'command-a', endpoints: ['chat'] }, { name: 'rerank-4', endpoints: ['rerank'] }] }).map(model => model.id)).toEqual(['command-a']);
    expect(parseOffers('<html>')).toEqual([]);
  });

  it('ranks by size with labels the scoring knows', () => {
    expect(['nvidia/nemotron-3-ultra-550b-a55b:free', 'x/llama-70b', 'google/gemma-4-31b-it:free', 'liquid/lfm-3-1.7b:free', 'a/nano-v1', 'z-ai/glm-5.3:free', 'minimax/minimax-m4']
      .map(id => sizeOf(id).sizeLabel)).toEqual(['Frontier', 'Large', 'Medium', 'Small', 'Small', 'Medium', 'Medium']);
  });

  function addKey(platform: string): number {
    const { encrypted, iv, authTag } = encrypt('secret');
    return Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, 'main', ?, ?, ?, 'healthy', 1)
    `).run(platform, encrypted, iv, authTag).lastInsertRowid);
  }

  function addModel(platform: string, modelId: string): number {
    const id = Number(getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source) VALUES (?, ?, ?, 5, 5, 1, 'catalog')
    `).run(platform, modelId, modelId).lastInsertRowid);
    getDb().prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, id);
    return id;
  }

  function state(modelId: string): unknown[] {
    const row = getDb().prepare('SELECT enabled, off_reason FROM models WHERE model_id = ?').get(modelId) as { enabled: number; off_reason: string | null };
    return [row.enabled, row.off_reason];
  }

  function isInUse(id: number): boolean {
    return (getDb().prepare('SELECT m.enabled AND f.enabled AS on_ FROM models m JOIN fallback_config f ON f.model_db_id = m.id WHERE m.id = ?').get(id) as { on_: number }).on_ === 1;
  }

  const patch = (id: number, body: unknown) => call('PATCH', `/api/models/${id}`, body);

  async function call(method: string, path: string, body?: unknown) {
    const server = createApp().listen(0);
    try {
      const response = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as any };
    } finally {
      server.close();
    }
  }
});
