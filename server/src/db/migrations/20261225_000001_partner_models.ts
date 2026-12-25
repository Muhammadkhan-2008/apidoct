import type { Db } from '../types.js';

// The models of HCNsec, Dahl and xKiro. They used to come from a seed file that
// also held an account and API keys; a catalog entry needs neither.

type PartnerModel = [
  platform: string, modelId: string, displayName: string, intelligenceRank: number,
  speedRank: number, sizeLabel: string, monthlyTokenBudget: string, contextWindow: number,
];

const PARTNER_MODELS: PartnerModel[] = [
  ['hcnsec', 'auto', 'HCNsec Auto (Nemotron 550B Router)', 98, 95, '550B+', '100M', 131072],
  ['hcnsec', 'DeepSeek-V4-Flash', 'DeepSeek V4 Flash (HCNsec)', 95, 96, 'Frontier', '100M', 131072],
  ['hcnsec', 'Qwen3.8-27B', 'Qwen 3.8 27B (HCNsec)', 92, 94, '27B', '100M', 131072],
  ['dahl', 'MiniMaxAI/MiniMax-M2.7', 'MiniMax M2.7 (Dahl Global)', 96, 92, 'Frontier', '50M', 200000],
  ['dahl', 'deepseek-ai/DeepSeek-V4-Flash-0731', 'DeepSeek V4 Flash 0731 (Dahl Global)', 95, 93, 'Frontier', '50M', 131072],
  ['xkiro', 'qwen/qwen3.8-max:free', 'Qwen 3.8 Max (xKiro Free)', 98, 90, 'Frontier', '52M', 131072],
  ['xkiro', 'minimax/minimax-m3.1-flash', 'MiniMax M3.1 Flash (xKiro Free)', 94, 95, 'Large', '52M', 200000],
  ['xkiro', 'mistralai/mistral-large-2512', 'Mistral Large 2512 (xKiro Free)', 97, 88, '128K', '52M', 131072],
  ['xkiro', 'cohere/command-a-plus', 'Command A+ (xKiro Free)', 95, 90, '128K', '52M', 131072],
];

export function up(db: Db): void {
  const insertModel = db.prepare(`
    INSERT OR IGNORE INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
      size_label, monthly_token_budget, context_window, enabled, supports_tools, source, endpoint_scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'catalog', '')
  `);
  const insertFallback = db.prepare(`
    INSERT OR IGNORE INTO fallback_config (model_db_id, priority, enabled)
    SELECT id, (SELECT COALESCE(MAX(priority), 0) + 1 FROM fallback_config), 1
    FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ''
  `);
  // The active profile, not fallback_config, decides what "auto" may use.
  const insertInProfiles = db.prepare(`
    INSERT OR IGNORE INTO profile_models (profile_id, model_db_id, priority, enabled)
    SELECT p.id, m.id, (SELECT COALESCE(MAX(priority), 0) + 1 FROM profile_models WHERE profile_id = p.id), 1
    FROM profiles p, models m WHERE m.platform = ? AND m.model_id = ? AND m.endpoint_scope = ''
  `);
  for (const model of PARTNER_MODELS) {
    insertModel.run(...model);
    insertFallback.run(model[0], model[1]);
    insertInProfiles.run(model[0], model[1]);
  }
  setEnabled(db, 1);
}

// Switched off, not deleted: request history and routing profiles point at the rows.
export function down(db: Db): void {
  setEnabled(db, 0);
}

function setEnabled(db: Db, enabled: 0 | 1): void {
  const update = db.prepare("UPDATE models SET enabled = ? WHERE platform = ? AND model_id = ? AND source = 'catalog'");
  for (const [platform, modelId] of PARTNER_MODELS) update.run(enabled, platform, modelId);
}
