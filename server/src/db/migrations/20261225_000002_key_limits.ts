import type { Db } from '../types.js';

const COLUMNS = ['rpm_limit', 'rpd_limit', 'tpd_limit'] as const;

/** The owner's own limits for one key. NULL = the provider's default, 0 = no limit. */
export function up(db: Db): void {
  for (const column of COLUMNS) {
    if (!hasColumn(db, column)) db.prepare(`ALTER TABLE api_keys ADD COLUMN ${column} INTEGER`).run();
  }
}

export function down(db: Db): void {
  for (const column of COLUMNS) {
    if (hasColumn(db, column)) db.prepare(`ALTER TABLE api_keys DROP COLUMN ${column}`).run();
  }
}

function hasColumn(db: Db, column: string): boolean {
  const columns = db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[];
  return columns.some(candidate => candidate.name === column);
}
