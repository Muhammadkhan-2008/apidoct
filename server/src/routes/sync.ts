import { Router } from 'express';
import type { Request, Response } from 'express';
import { refuseReadingKeys } from '../middleware/keysWriteOnly.js';
import {
  backupVaultForUser,
  restoreVaultForUser,
  hasVaultBackup,
  generatePortableSyncToken,
  importPortableSyncToken,
} from '../services/cloud-vault.js';

// Mounted behind requireAuth. The account is always the signed-in one: an email
// in the request would let one user reach another user's vault.
export const syncRouter = Router();

function signedInEmail(req: Request): string {
  return (req as Request & { user: { email: string } }).user.email;
}

// GET /api/sync/vault — check if a vault exists for the signed-in account
syncRouter.get('/vault', (req: Request, res: Response) => {
  try {
    const email = signedInEmail(req);

    const status = hasVaultBackup(email);
    res.json({
      success: true,
      email,
      ...status,
    });
  } catch (err: any) {
    res.status(500).json({ error: { message: err?.message || 'Failed to check vault status' } });
  }
});

// POST /api/sync/vault/backup — backup active keys
syncRouter.post('/vault/backup', refuseReadingKeys, (req: Request, res: Response) => {
  try {
    const email = signedInEmail(req);

    const result = backupVaultForUser(email);
    res.json({
      success: true,
      message: `Backed up ${result.keyCount} keys to Cloud Vault.`,
      ...result,
    });
  } catch (err: any) {
    res.status(500).json({ error: { message: err?.message || 'Failed to backup vault' } });
  }
});

// POST /api/sync/vault/restore — restore keys from vault
syncRouter.post('/vault/restore', (req: Request, res: Response) => {
  try {
    const email = signedInEmail(req);

    const result = restoreVaultForUser(email);
    res.json({
      success: true,
      message: `Restored ${result.restored} keys from Cloud Vault (${result.skippedDuplicates} duplicates skipped).`,
      ...result,
    });
  } catch (err: any) {
    res.status(500).json({ error: { message: err?.message || 'Failed to restore vault' } });
  }
});

// POST /api/sync/export-token — generate portable sync token
syncRouter.post('/export-token', refuseReadingKeys, (req: Request, res: Response) => {
  try {
    const token = generatePortableSyncToken(signedInEmail(req));
    res.json({ success: true, token });
  } catch (err: any) {
    res.status(500).json({ error: { message: err?.message || 'Failed to generate sync token' } });
  }
});

// POST /api/sync/import-token — import keys from token
syncRouter.post('/import-token', (req: Request, res: Response) => {
  try {
    const { token } = req.body || {};
    if (!token || typeof token !== 'string') {
      res.status(400).json({ error: { message: 'Sync token is required' } });
      return;
    }

    const result = importPortableSyncToken(token);
    res.json({
      success: true,
      message: `Imported ${result.imported} keys (${result.skipped} duplicates skipped).`,
      ...result,
    });
  } catch (err: any) {
    res.status(400).json({ error: { message: err?.message || 'Failed to import token' } });
  }
});
