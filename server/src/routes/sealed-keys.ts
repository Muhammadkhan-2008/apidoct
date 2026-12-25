import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import type { Db } from '../db/types.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { normalizeBaseUrl } from '../lib/endpoint-scope.js';
import { assessProviderUrl } from '../lib/url-guard.js';
import { resolveProvider } from '../providers/index.js';
import { resolveCustomEndpointKey } from '../services/custom-endpoint.js';
import { bringBackModels } from '../services/free-model-scanner.js';

export const sealedKeysRouter = Router();

const hex = z.string().regex(/^[0-9a-f]+$/i);
const sealedKeySchema = z.object({
  platform: z.string().min(1),
  label: z.string().max(120).default(''),
  baseUrl: z.string().url().nullish(),
  encrypted: hex,
  iv: hex,
  authTag: hex.length(32),
  enabled: z.boolean().default(true),
});
const importSchema = z.object({ keys: z.array(sealedKeySchema).min(1).max(200) });

type SealedKey = z.infer<typeof sealedKeySchema>;
type Outcome = 'added' | 'already here' | 'cannot be opened' | 'unknown provider' | 'address refused';

/**
 * POST /api/keys/import-sealed: takes keys that are still encrypted with this
 * server's ENCRYPTION_KEY, for example out of an old database. Whoever moves
 * them never sees one in plain text.
 */
sealedKeysRouter.post('/import-sealed', async (req: Request, res: Response) => {
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).slice(0, 5).join(', ') } });
    return;
  }
  const db = getDb();
  const keys: Array<{ platform: string; label: string; outcome: Outcome }> = [];
  for (const item of parsed.data.keys) {
    keys.push({ platform: item.platform, label: item.label, outcome: await add(db, item) });
  }
  bringBackModels(db);
  res.json({ added: keys.filter(key => key.outcome === 'added').length, keys });
});

async function add(db: Db, item: SealedKey): Promise<Outcome> {
  const isCustom = item.platform === 'custom';
  if (isCustom ? !item.baseUrl : !resolveProvider(item.platform as never)) return 'unknown provider';
  let secret: string;
  try {
    secret = decrypt(item.encrypted, item.iv, item.authTag);
  } catch {
    return 'cannot be opened';
  }
  if (isCustom) {
    const baseUrl = normalizeBaseUrl(item.baseUrl!);
    if (!(await assessProviderUrl(baseUrl)).allowed) return 'address refused';
    const { keyId, created } = resolveCustomEndpointKey(db, baseUrl, secret, item.label || undefined);
    if (!created) return 'already here';
    if (!item.enabled) db.prepare('UPDATE api_keys SET enabled = 0 WHERE id = ?').run(keyId);
    return 'added';
  }
  if (holdsKey(db, item.platform, secret)) return 'already here';
  const sealed = encrypt(secret);
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'unknown', ?)
  `).run(item.platform, item.label || item.platform, sealed.encrypted, sealed.iv, sealed.authTag, item.enabled ? 1 : 0);
  return 'added';
}

function holdsKey(db: Db, platform: string, secret: string): boolean {
  const rows = db.prepare('SELECT encrypted_key, iv, auth_tag FROM api_keys WHERE platform = ?')
    .all(platform) as Array<{ encrypted_key: string; iv: string; auth_tag: string }>;
  return rows.some(row => {
    try {
      return decrypt(row.encrypted_key, row.iv, row.auth_tag) === secret;
    } catch {
      return false;
    }
  });
}
