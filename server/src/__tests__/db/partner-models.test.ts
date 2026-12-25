import { beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { down, up } from '../../db/migrations/20261225_000001_partner_models.js';

const counts = () => getDb().prepare(`
  SELECT m.platform, COUNT(*) AS models, SUM(m.enabled) AS enabled, COUNT(f.id) AS inChain, COUNT(p.id) AS inProfile
  FROM models m LEFT JOIN fallback_config f ON f.model_db_id = m.id
  LEFT JOIN profile_models p ON p.model_db_id = m.id
  WHERE m.platform IN ('dahl', 'hcnsec', 'xkiro') GROUP BY m.platform ORDER BY m.platform
`).all();

const ALL = [
  { platform: 'dahl', models: 2, enabled: 2, inChain: 2, inProfile: 2 },
  { platform: 'hcnsec', models: 3, enabled: 3, inChain: 3, inProfile: 3 },
  { platform: 'xkiro', models: 4, enabled: 4, inChain: 4, inProfile: 4 },
];

describe('models of HCNsec, Dahl and xKiro', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('are in every new database, without a key', () => {
    expect(counts()).toEqual(ALL);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM api_keys').get()).toEqual({ c: 0 });
  });

  it('are added once, and are switched off by a rollback', () => {
    up(getDb());
    expect(counts()).toEqual(ALL);
    down(getDb());
    expect(counts()).toEqual(ALL.map(row => ({ ...row, enabled: 0 })));
    up(getDb());
    expect(counts()).toEqual(ALL);
  });
});
