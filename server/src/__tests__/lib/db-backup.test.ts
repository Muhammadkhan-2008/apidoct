import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDbNow, restoreDbBackupIfNeeded } from '../../lib/db-backup.js';

const ORIGINAL_BACKUP_PATH = process.env.FREEAPI_DB_BACKUP_PATH;
const ORIGINAL_BACKUP_TARGET = process.env.FREEAPI_DB_BACKUP_TARGET;
const ORIGINAL_BACKUP_URL = process.env.FREEAPI_DB_BACKUP_URL;
const ORIGINAL_BACKUP_KEY = process.env.FREEAPI_DB_BACKUP_KEY;
const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;

function restoreEnv() {
  if (ORIGINAL_BACKUP_PATH === undefined) delete process.env.FREEAPI_DB_BACKUP_PATH;
  else process.env.FREEAPI_DB_BACKUP_PATH = ORIGINAL_BACKUP_PATH;
  if (ORIGINAL_BACKUP_TARGET === undefined) delete process.env.FREEAPI_DB_BACKUP_TARGET;
  else process.env.FREEAPI_DB_BACKUP_TARGET = ORIGINAL_BACKUP_TARGET;
  if (ORIGINAL_BACKUP_URL === undefined) delete process.env.FREEAPI_DB_BACKUP_URL;
  else process.env.FREEAPI_DB_BACKUP_URL = ORIGINAL_BACKUP_URL;
  if (ORIGINAL_BACKUP_KEY === undefined) delete process.env.FREEAPI_DB_BACKUP_KEY;
  else process.env.FREEAPI_DB_BACKUP_KEY = ORIGINAL_BACKUP_KEY;
  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
}

describe('encrypted SQLite backup', () => {
  afterEach(() => restoreEnv());

  it('backs up and restores a SQLite file from a configured path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-db-backup-'));
    const dbPath = path.join(dir, 'freeapi.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.FREEAPI_DB_BACKUP_PATH = backupPath;

    const db = new Database(dbPath);
    db.exec('CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES (\'survived\')');
    const backup = await backupDbNow(db, dbPath);
    db.close();

    expect(backup.ok).toBe(true);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.readFileSync(backupPath).includes(Buffer.from('survived'))).toBe(false);

    fs.rmSync(dbPath);
    const restore = await restoreDbBackupIfNeeded(dbPath);
    expect(restore.restored).toBe(true);

    const restored = new Database(dbPath);
    expect((restored.prepare('SELECT name FROM items').get() as { name: string }).name).toBe('survived');
    restored.close();
  });

  it('keeps the copy on another server: waits for it to wake, uploads only changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-db-backup-'));
    const dbPath = path.join(dir, 'freeapi.db');
    const uploads: Array<{ body: Buffer; startedAt: string; auth: string }> = [];
    let asleep = 2;
    const store = createServer(async (req, res) => {
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        uploads.push({
          body: Buffer.concat(chunks),
          startedAt: String(req.headers['x-backup-started-at']),
          auth: String(req.headers.authorization),
        });
        res.end();
      } else if (asleep-- > 0) {
        res.writeHead(502).end();
      } else {
        res.end(uploads.at(-1)!.body);
      }
    });
    await new Promise<void>(resolve => store.listen(0, '127.0.0.1', resolve));
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.FREEAPI_DB_BACKUP_URL = `http://127.0.0.1:${(store.address() as AddressInfo).port}/backup`;
    process.env.FREEAPI_DB_BACKUP_TOKEN = 'backup-token';
    try {
      const db = new Database(dbPath);
      db.exec("CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES ('limits')");
      await backupDbNow(db, dbPath);
      expect((await backupDbNow(db, dbPath)).skipped).toBe('nothing changed');
      db.exec("INSERT INTO items (name) VALUES ('more')");
      await backupDbNow(db, dbPath);
      db.close();
      expect(uploads).toHaveLength(2);
      expect(uploads[0]!.auth).toBe('Bearer backup-token');
      expect(Number(uploads[0]!.startedAt)).toBeGreaterThan(1.7e12);

      fs.rmSync(dbPath);
      expect((await restoreDbBackupIfNeeded(dbPath, 1)).restored).toBe(true);
      const restored = new Database(dbPath);
      expect(restored.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 2 });
      restored.close();

      // Going on with an empty database would overwrite the good copy.
      fs.rmSync(dbPath);
      asleep = 1000;
      await expect(restoreDbBackupIfNeeded(dbPath, 1)).rejects.toThrow('HTTP 502');
      expect(fs.existsSync(dbPath)).toBe(false);
    } finally {
      store.close();
      delete process.env.FREEAPI_DB_BACKUP_TOKEN;
    }
  });
});
