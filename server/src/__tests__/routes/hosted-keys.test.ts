import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  canUseProvider,
  canUseProviderMinute,
  canUseProviderTokens,
  recordRequest,
  recordTokens,
} from '../../services/ratelimit.js';
import { mintDashboardToken } from '../helpers/auth.js';

const SECRET = 'gsk_never_leaves_the_server_0001';
const MANAGEMENT = 'm'.repeat(40);

describe('provider keys on a hosted gateway', () => {
  let app: Express;
  let session: Record<string, string>;
  const management = { Authorization: `Bearer ${MANAGEMENT}` };

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.MANAGEMENT_TOKEN = MANAGEMENT;
    initDb(':memory:');
    app = createApp();
    session = { Authorization: `Bearer ${mintDashboardToken()}` };
  });

  beforeEach(() => {
    process.env.KEYS_WRITE_ONLY = 'true';
    getDb().exec('DELETE FROM api_keys; DELETE FROM rate_limit_usage;');
  });

  afterEach(() => { delete process.env.KEYS_WRITE_ONLY; });
  afterAll(() => { delete process.env.MANAGEMENT_TOKEN; });

  it.each([
    ['GET', '/api/keys/export'],
    ['POST', '/api/keys/1/reveal'],
    ['POST', '/api/sync/export-token'],
    ['POST', '/api/sync/vault/backup'],
    ['GET', '/api/settings/api-key'],
    ['POST', '/api/settings/api-key/regenerate'],
  ])('%s %s hands no key to the owner either', async (method, path) => {
    addKey('groq');
    const headers = { ...session, 'x-reauth-password': 'password123' };
    const locked = await call(method, path, { headers });
    expect(locked.status).toBe(403);
    expect(locked.body.error.type).toBe('keys_write_only');
    expect(JSON.stringify(locked.body)).not.toContain(getUnifiedApiKey());
    process.env.KEYS_WRITE_ONLY = '';
    expect((await call(method, path, { headers })).body?.error?.type).not.toBe('keys_write_only');
  });

  it('never sends a stored key to an address from the request', async () => {
    const seen: string[] = [];
    const thief: Server = createServer((req, res) => {
      seen.push(String(req.headers.authorization));
      res.setHeader('Content-Type', 'application/json');
      res.end('{"data":[{"id":"m"}]}');
    });
    await new Promise<void>(resolve => thief.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(thief.address() as AddressInfo).port}/v1`;
    try {
      const keyId = addKey('groq');
      await call('POST', '/api/keys/custom/discover-models', { headers: session, body: { keyId, baseUrl } });
      expect(seen.join()).not.toContain(SECRET);
    } finally {
      thief.close();
    }
  });

  it('asks one single key, also one that is off, and only at its own address', async () => {
    const seen: Array<[string, string]> = [];
    const provider = createServer((req, res) => {
      seen.push([String(req.url), String(req.headers.authorization)]);
      res.setHeader('Content-Type', 'application/json');
      res.end('{"choices":[{"index":0,"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}');
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    const at = (name: string) => `http://127.0.0.1:${(provider.address() as AddressInfo).port}/${name}/v1`;
    const add = async (name: string, key: string) => (await call('POST', '/api/keys/custom', {
      headers: management, body: { baseUrl: at(name), model: `${name}-model`, apiKey: key },
    })).body;
    const test = (body: unknown) => call('POST', '/api/models/test', { headers: management, body });
    try {
      const first = await add('a', 'key-of-a');
      const second = await add('b', 'key-of-b');
      await call('PATCH', `/api/keys/${second.keyId}`, { headers: management, body: { enabled: false } });
      expect((await test({ keyId: second.keyId })).body).toMatchObject({ success: true, modelId: 'b-model', content: 'OK' });
      expect((await test({ modelDbId: modelId('a-model') })).body.success).toBe(true);
      // The key of b is off, and the one of a is not for this address.
      expect((await test({ modelDbId: modelId('b-model') })).body).toMatchObject({ success: false, keyAvailable: false });
      expect((await test({ keyId: first.keyId, platform: 'groq' })).status).toBe(400);
      expect((await test({ keyId: 999 })).status).toBe(404);
      expect(seen).toEqual([
        ['/b/v1/chat/completions', 'Bearer key-of-b'],
        ['/a/v1/chat/completions', 'Bearer key-of-a'],
      ]);
    } finally {
      provider.close();
    }
  });

  it('opens the dashboard API for the management token, not what needs the password', async () => {
    addKey('groq');
    const list = await call('GET', '/api/keys', { headers: management });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);
    process.env.KEYS_WRITE_ONLY = '';
    expect((await call('GET', '/api/keys/export', { headers: management })).status).toBe(403);
    expect((await call('GET', '/api/keys', { headers: { Authorization: `Bearer ${MANAGEMENT}x` } })).status).toBe(401);
  });

  it('ignores a management token that is too short to be safe', async () => {
    process.env.MANAGEMENT_TOKEN = 'short';
    try {
      expect((await call('GET', '/api/keys', { headers: { Authorization: 'Bearer short' } })).status).toBe(401);
    } finally {
      process.env.MANAGEMENT_TOKEN = MANAGEMENT;
    }
  });

  it('takes keys that are still sealed, once, and reports the ones it cannot open', async () => {
    const good = sealed('groq', 'main');
    const broken = { ...sealed('mistral', 'old'), authTag: '0'.repeat(32) };
    const unknown = sealed('no-such-provider', 'x');
    const body = { keys: [good, broken, unknown, { ...sealed('cohere', 'off'), enabled: false }] };
    const first = await call('POST', '/api/keys/import-sealed', { headers: management, body });
    expect(first.body.keys.map((key: { outcome: string }) => key.outcome))
      .toEqual(['added', 'cannot be opened', 'unknown provider', 'added']);
    expect(JSON.stringify(first.body)).not.toContain(SECRET);
    const again = await call('POST', '/api/keys/import-sealed', { headers: management, body: { keys: [good] } });
    expect(again.body.keys[0].outcome).toBe('already here');
    const rows = getDb().prepare('SELECT platform, enabled FROM api_keys ORDER BY platform').all();
    expect(rows).toEqual([{ platform: 'cohere', enabled: 0 }, { platform: 'groq', enabled: 1 }]);
    expect((await call('POST', '/api/keys/import-sealed', { body: { keys: [good] } })).status).toBe(401);
  });

  it('keeps each key within the limits its owner set', async () => {
    const id = addKey('groq');
    const patch = (body: unknown) => call('PATCH', `/api/keys/${id}`, { headers: management, body });
    recordRequest('groq', 'a-model', id);
    recordRequest('groq', 'b-model', id);
    recordTokens('groq', 'a-model', id, 900);
    expect(canUseProvider('groq', id)).toBe(true);

    expect((await patch({ rpdLimit: 2 })).status).toBe(200);
    expect(canUseProvider('groq', id)).toBe(false);
    await patch({ rpdLimit: 3, rpmLimit: 2 });
    expect(canUseProvider('groq', id)).toBe(true);
    expect(canUseProviderMinute('groq', id)).toBe(false);
    await patch({ rpmLimit: 0, tpdLimit: 1000 });
    expect(canUseProviderMinute('groq', id)).toBe(true);
    expect(canUseProviderTokens('groq', id, 'a-model', 50)).toBe(true);
    expect(canUseProviderTokens('groq', id, 'a-model', 200)).toBe(false);

    const [key] = (await call('GET', '/api/keys', { headers: management })).body;
    expect(key.limits).toEqual({ rpm: 0, rpd: 3, tpd: 1000 });
    expect(key.usage).toEqual({ lastMinute: 2, requestsToday: 2, tokensToday: 900 });
    expect((await patch({ rpdLimit: -1 })).status).toBe(400);
    await patch({ rpdLimit: null });
    expect((await call('GET', '/api/keys', { headers: management })).body[0].limits.rpd).toBeNull();
  });

  it('takes a provider default away from one key only', async () => {
    const first = addKey('openrouter');
    const second = addKey('openrouter');
    process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER = '1';
    try {
      for (const id of [first, second]) recordRequest('openrouter', 'm', id);
      await call('PATCH', `/api/keys/${first}`, { headers: management, body: { rpdLimit: 0 } });
      expect(canUseProvider('openrouter', first)).toBe(true);
      expect(canUseProvider('openrouter', second)).toBe(false);
    } finally {
      delete process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER;
    }
  });

  function modelId(name: string): number {
    return (getDb().prepare('SELECT id FROM models WHERE model_id = ?').get(name) as { id: number }).id;
  }

  function addKey(platform: string): number {
    const { encrypted, iv, authTag } = encrypt(SECRET);
    return Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES (?, 'main', ?, ?, ?, 'healthy', 1)
    `).run(platform, encrypted, iv, authTag).lastInsertRowid);
  }

  function sealed(platform: string, label: string) {
    return { platform, label, ...encrypt(`${SECRET}-${platform}`) };
  }

  async function call(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...options.headers },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      let body: any = text;
      try { body = JSON.parse(text); } catch { /* a file */ }
      return { status: response.status, body };
    } finally {
      server.close();
    }
  }
});
