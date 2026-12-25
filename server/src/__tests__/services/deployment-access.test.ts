import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';
import { userCount, verifyCredentials } from '../../services/auth.js';
import { applyDeploymentAccessFromEnv } from '../../services/deployment-access.js';

const KEY = `apidoct-${'k'.repeat(40)}`;
const PASSWORD = 'a long enough password';

describe('access from the settings of the host', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setSetting('unified_api_key', 'apidoct-made-by-the-migration');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('brings no account and no provider key with the source code', () => {
    applyDeploymentAccessFromEnv();
    expect(userCount()).toBe(0);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM api_keys').get()).toEqual({ c: 0 });
    expect(getUnifiedApiKey()).toBe('apidoct-made-by-the-migration');
  });

  it('takes the key and the account, again after every empty start', () => {
    vi.stubEnv('UNIFIED_API_KEY', KEY);
    vi.stubEnv('ADMIN_EMAIL', 'Owner@Example.com');
    vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
    for (let start = 0; start < 2; start++) {
      initDb(':memory:');
      applyDeploymentAccessFromEnv();
      expect(getUnifiedApiKey()).toBe(KEY);
      expect(verifyCredentials('owner@example.com', PASSWORD)).not.toBeNull();
    }
  });

  it('leaves an existing account alone', () => {
    vi.stubEnv('ADMIN_EMAIL', 'owner@example.com');
    vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
    applyDeploymentAccessFromEnv();
    vi.stubEnv('ADMIN_PASSWORD', 'another long password');
    applyDeploymentAccessFromEnv();
    expect(userCount()).toBe(1);
    expect(verifyCredentials('owner@example.com', PASSWORD)).not.toBeNull();
  });

  it('refuses a short key and a short password', () => {
    vi.stubEnv('UNIFIED_API_KEY', 'short');
    vi.stubEnv('ADMIN_EMAIL', 'owner@example.com');
    vi.stubEnv('ADMIN_PASSWORD', '12345678');
    applyDeploymentAccessFromEnv();
    expect(getUnifiedApiKey()).toBe('apidoct-made-by-the-migration');
    expect(userCount()).toBe(0);
  });
});
