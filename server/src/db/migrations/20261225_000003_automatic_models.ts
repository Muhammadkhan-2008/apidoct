import type { Db } from '../types.js';

// Why the scanner turned a model off ('no key', 'not offered'); NULL = it did
// not. Only what it turned off itself may it turn on again.
export function up(db: Db): void {
  if (!hasColumn(db)) db.prepare('ALTER TABLE models ADD COLUMN off_reason TEXT').run();

  // The scanner used to write down a missing free model as retired for good.
  db.prepare(`
    UPDATE models SET off_reason = 'not offered'
     WHERE platform = 'openrouter' AND source = 'catalog' AND enabled = 0 AND model_id IN (
       SELECT model_id FROM catalog_model_tombstones
        WHERE kind = 'chat' AND platform = 'openrouter' AND source = 'upstream_eol' AND reason LIKE 'OpenRouter 404%')
  `).run();
  for (const table of ['fallback_config', 'profile_models']) {
    db.prepare(`
      UPDATE ${table} SET enabled = 1 WHERE model_db_id IN (
        SELECT id FROM models WHERE platform = 'openrouter' AND off_reason = 'not offered')
    `).run();
  }
  db.prepare(`
    DELETE FROM catalog_model_tombstones
     WHERE kind = 'chat' AND platform = 'openrouter' AND source = 'upstream_eol' AND reason LIKE 'OpenRouter 404%'
  `).run();
  // It also turned off every model of a provider without a key, and forgot it.
  db.prepare(`
    UPDATE models SET off_reason = 'no key'
     WHERE source = 'catalog' AND enabled = 0 AND off_reason IS NULL
       AND platform NOT IN (SELECT platform FROM api_keys)
       AND platform NOT IN (SELECT platform FROM models WHERE enabled = 1)
  `).run();

  // Scoring knows Frontier, Large, Medium and Small, and rank 1 is the best.
  // Any other label counts as the weakest model there is.
  const relabel = db.prepare(`
    UPDATE models SET size_label = ?, intelligence_rank = ?, speed_rank = 8
     WHERE platform = ? AND model_id = ? AND source = 'catalog'
       AND NOT EXISTS (SELECT 1 FROM model_overrides o WHERE o.platform = models.platform AND o.model_id = models.model_id)
  `);
  for (const model of PARTNER_SIZES) relabel.run(...model);
}

export function down(db: Db): void {
  if (hasColumn(db)) db.prepare('ALTER TABLE models DROP COLUMN off_reason').run();
}

const PARTNER_SIZES: Array<[size: string, rank: number, platform: string, modelId: string]> = [
  ['Large', 20, 'hcnsec', 'auto'],
  ['Large', 18, 'hcnsec', 'DeepSeek-V4-Flash'],
  ['Medium', 20, 'hcnsec', 'Qwen3.8-27B'],
  ['Large', 14, 'dahl', 'MiniMaxAI/MiniMax-M2.7'],
  ['Large', 18, 'dahl', 'deepseek-ai/DeepSeek-V4-Flash-0731'],
  ['Frontier', 10, 'xkiro', 'qwen/qwen3.8-max:free'],
  ['Large', 18, 'xkiro', 'minimax/minimax-m3.1-flash'],
  ['Large', 14, 'xkiro', 'mistralai/mistral-large-2512'],
  ['Large', 20, 'xkiro', 'cohere/command-a-plus'],
];

function hasColumn(db: Db): boolean {
  const columns = db.prepare('PRAGMA table_info(models)').all() as { name: string }[];
  return columns.some(column => column.name === 'off_reason');
}
