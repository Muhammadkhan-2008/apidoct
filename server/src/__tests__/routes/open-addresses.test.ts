import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { performUnifiedWebSearch } from '../../services/web-search.js';
import { mintDashboardToken } from '../helpers/auth.js';

vi.mock('../../services/web-search.js', () => ({
  performUnifiedWebSearch: vi.fn(async () => ({ results: [] })),
}));

const SECRET = 'gsk_never_to_a_stranger_0001';

async function call(app: Express, method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text };
  } finally {
    server.close();
  }
}

describe('addresses that once answered anyone', () => {
  let app: Express;
  let session: Record<string, string>;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const { encrypted, iv, authTag } = encrypt(SECRET);
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'main', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
    app = createApp();
    session = { Authorization: `Bearer ${mintDashboardToken()}` };
  });

  beforeEach(() => vi.mocked(performUnifiedWebSearch).mockClear());

  it.each([
    ['GET', '/api/sync/vault?email=owner@example.com'],
    ['POST', '/api/sync/vault/backup'],
    ['POST', '/api/sync/vault/restore'],
    ['POST', '/api/sync/export-token'],
    ['POST', '/api/sync/import-token'],
    ['GET', '/api/remote/info'],
    ['POST', '/api/search'],
    ['POST', '/v1/search'],
  ])('%s %s asks who is calling', async (method, path) => {
    const body = method === 'POST' ? { email: 'owner@example.com', token: 'apidoct-sync:v1:e30', query: 'news' } : undefined;
    const { status, text } = await call(app, method, path, { body });
    expect(status).toBe(401);
    expect(text).not.toContain(SECRET);
    expect(performUnifiedWebSearch).not.toHaveBeenCalled();
  });

  it('does not take the gateway key for the keys of the providers', async () => {
    const { status } = await call(app, 'POST', '/api/sync/export-token', {
      headers: { Authorization: `Bearer ${getUnifiedApiKey()}` },
    });
    expect(status).toBe(401);
  });

  it('still exports for the signed-in owner', async () => {
    const { status, text } = await call(app, 'POST', '/api/sync/export-token', { headers: session });
    expect(status).toBe(200);
    const payload = Buffer.from(JSON.parse(text).token.split(':')[2], 'base64url').toString('utf8');
    expect(payload).toContain(SECRET);
  });

  it('searches for a session and for an API key', async () => {
    const body = { query: 'news' };
    expect((await call(app, 'POST', '/api/search', { body, headers: session })).status).toBe(200);
    const key = { Authorization: `Bearer ${getUnifiedApiKey()}` };
    expect((await call(app, 'POST', '/v1/search', { body, headers: key })).status).toBe(200);
    expect(performUnifiedWebSearch).toHaveBeenCalledTimes(2);
  });

  it('lets apps call from any origin, but only the dashboard use its own API', async () => {
    const headers = { Origin: 'https://some-app.example' };
    const allowed = async (path: string) =>
      (await call(app, 'GET', path, { headers })).headers.get('access-control-allow-origin');
    expect(await allowed('/v1/models')).toBe('https://some-app.example');
    expect(await allowed('/api/axiom/status')).toBe('https://some-app.example');
    expect(await allowed('/api/auth/status')).toBeNull();
    expect(await allowed('/api/keys')).toBeNull();
  });
});
