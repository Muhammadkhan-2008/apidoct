import { vi } from 'vitest';
import { getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

// Models of a provider without a key are left out of routing, so a test that
// routes a request has to bring a key of its own.
export function addProviderKey(platform: string): void {
  const { encrypted, iv, authTag } = encrypt(`test-key-for-${platform}`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
}

/** Every provider answers 503; requests to the server under test still go through. */
export function stubProvidersDown(): void {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).hostname === '127.0.0.1') return realFetch(input, init);
    return new Response('{"error":{"message":"down"}}', { status: 503 });
  });
}
