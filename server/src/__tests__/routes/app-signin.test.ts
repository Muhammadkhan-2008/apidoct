import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';

const EMAIL = 'user@example.com';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const realFetch = globalThis.fetch;
let app: Express;
let outside: string[];

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A session token as Clerk makes it; `key` signs it. */
function clerkToken(key = privateKey): string {
  const body = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ sub: 'user_1', exp: Math.floor(Date.now() / 1000) + 60 })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

/** Clerk as the server sees it. Everything else outside is refused. */
async function clerk(url: string): Promise<Response> {
  outside.push(url);
  if (url.endsWith('/.well-known/jwks.json')) {
    return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
  }
  if (url === 'https://api.clerk.com/v1/users/user_1') {
    return Response.json({ id: 'user_1', email_addresses: [{ id: 'e1', email_address: EMAIL }], primary_email_address_id: 'e1' });
  }
  throw new Error(`not reachable in this test: ${url}`);
}

async function start(env: Record<string, string>) {
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CLERK_SECRET_KEY', 'AXIOM_ADMIN_KEY']) {
    vi.stubEnv(name, env[name] ?? '');
  }
  vi.resetModules();
  const { initDb } = await import('../../db/index.js');
  initDb(':memory:');
  const { createApp } = await import('../../app.js');
  app = createApp();
}

async function call(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: response.status, headers: response.headers, text, json };
  } finally {
    server.close();
  }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Sign in as a user would and return the token of the app. */
async function signIn(): Promise<string> {
  const { json } = await call('POST', '/api/auth/clerk-sync', { body: { clerkToken: clerkToken() } });
  return json.token;
}

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  outside = [];
  vi.stubGlobal('fetch', (input: unknown) => clerk(String(input)));
  await start({ CLERK_SECRET_KEY: 'sk_test_only_here' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('signing in from the apps', () => {
  it('gives nothing for an email alone, also not the token of that user', async () => {
    const token = await signIn();
    expect(token).toMatch(/^axiom_session_/);
    for (const path of ['/auth/connect', '/api/axiom/auth/connect']) {
      const { status, text } = await call('POST', path, { body: { email: EMAIL, tier: 'pro' } });
      expect(status).toBe(410);
      expect(text).not.toContain(token);
    }
    const quick = await call('GET', `/auth/login?auto=1&scheme=axiom&email=${EMAIL}`);
    expect(quick.headers.get('location')).toMatch(/^https:\/\/usable-redfish-6\.accounts\.dev\/sign-in\?/);
    expect(quick.headers.get('location')).not.toContain('token');
  });

  it('gives nothing for a public user id or a token that Clerk did not sign', async () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    for (const body of [{ clerkId: 'user_1' }, { clerkToken: clerkToken(other) }, {}]) {
      expect((await call('POST', '/api/auth/clerk-sync', { body })).status).toBe(401);
      expect((await call('POST', '/auth/clerk-complete', { body })).status).toBe(401);
    }
  });

  it('opens the app after a real sign-in, once', async () => {
    const { headers } = await call('GET', '/auth/login?scheme=apidoct');
    const back = new URL(new URL(headers.get('location')!).searchParams.get('redirect_url')!);
    const body = { authorize_id: back.searchParams.get('authorize_id'), clerkToken: clerkToken() };
    const first = await call('POST', '/auth/clerk-complete', { body });
    const link = new URL(first.json.deepLink);
    expect(link.protocol).toBe('apidoct:');
    expect(link.searchParams.get('tier')).toBe('free');
    expect((await call('GET', '/api/axiom/status', { headers: bearer(link.searchParams.get('token')!) })).json.user.email).toBe(EMAIL);
    expect((await call('POST', '/auth/clerk-complete', { body })).json.deepLink).toBeUndefined();
  });

  it('hands the token to the app that waits for it, and only for ten minutes', async () => {
    const begin = async () => (await call('POST', '/auth-api/v0/axiom/auth_init', { body: {} })).json.data.biz_data.authorize_id;
    const exchange = (id: string) => call('POST', '/auth-api/v0/axiom/auth_exchange', { body: { authorize_id: id } });
    const id = await begin();
    expect((await exchange(id)).json.data.biz_code).toBe(10001);
    await call('POST', '/auth/clerk-complete', { body: { authorize_id: id, clerkToken: clerkToken() } });
    expect((await exchange(id)).json.data.biz_data.token).toMatch(/^axiom_live_/);

    const late = await begin();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);
    expect((await exchange(late)).json.code).toBe(40004);
    vi.restoreAllMocks();
  });

  it('opens only its own apps', async () => {
    expect((await call('GET', '/auth/login?scheme=https')).status).toBe(400);
    expect((await call('GET', '/auth/callback?token=t&scheme=https%3A%2F%2Fevil.example%2F%3Fx%3D')).status).toBe(400);
    expect((await call('GET', '/auth/callback?token=t&scheme=axiom')).headers.get('location')).toBe('axiom://auth?token=t&email=');
  });

  it('lets the sign-in page run its own script and Clerk, and nothing a link brings', async () => {
    const { headers, text } = await call('GET', '/auth/clerk-callback?authorize_id=%3C%2Fscript%3E%3Cscript%3Ealert(1)');
    const policy = headers.get('content-security-policy')!;
    const nonce = policy.match(/'nonce-([^']+)'/)![1];
    expect(text.split(`nonce="${nonce}"`)).toHaveLength(3);
    expect(text).not.toContain('alert(1)');
    expect(policy).toContain('https://usable-redfish-6.clerk.accounts.dev');
    expect(policy.match(/script-src[^;]*/)![0]).not.toContain('unsafe-inline');
  });
});

describe('what needs a secret of the host', () => {
  it('is off without one: no guessable admin key, no call to Supabase', async () => {
    for (const key of ['admin', '']) {
      expect((await call('GET', `/admin/users?admin_key=${key}`, { headers: { 'x-admin-key': key } })).status).toBe(403);
    }
    expect((await call('GET', '/api/axiom/status', { headers: bearer('axiom_live_unknown') })).status).toBe(401);
    expect(outside.filter(url => url.includes('supabase'))).toEqual([]);
    await start({});
    expect((await call('POST', '/api/auth/clerk-sync', { body: { clerkToken: clerkToken() } })).status).toBe(401);
  });

  it('shows the users for the configured admin key only', async () => {
    const key = 'an-admin-key-of-the-owner-0001';
    await start({ AXIOM_ADMIN_KEY: key });
    expect((await call('GET', '/admin/users', { headers: { 'x-admin-key': key } })).json).toEqual({ count: 0, users: [] });
    expect((await call('GET', `/admin/users?admin_key=${key}`)).status).toBe(403);
    expect((await call('GET', '/admin/users', { headers: { 'x-admin-key': `${key}x` } })).status).toBe(403);
  });
});

it('takes a plugin only from a signed-in user', async () => {
  const body = { name: '@stranger/tool', title: 'Tool' };
  expect((await call('POST', '/api/plugins/submit', { body })).status).toBe(401);
  expect((await call('GET', '/plugins/index.json')).text).not.toContain('@stranger/tool');
  const headers = bearer(await signIn());
  expect((await call('POST', '/api/plugins/submit', { body, headers })).status).toBeLessThan(300);
});
