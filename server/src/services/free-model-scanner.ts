import { getDb } from '../db/index.js';
import type { Db } from '../db/types.js';
import { applyModelOverrides, isCatalogModelTombstoned, modelsWithOverriddenField } from './model-state.js';
import { ensureAllModelsInProfiles } from './profile-models.js';
import { modelsOfferedTo, STORED_KEY_COLUMNS, type OfferedModel, type StoredKey } from './provider-models.js';

// Keeps the list of models true. Every 20 minutes each provider with a key is
// asked what it serves today:
//   - a model it does not serve (any more) is turned off, and on again when it is back;
//   - OpenRouter's free models are added by themselves, they cost nothing. What
//     another provider has new is for the owner to add (routes/key-models.ts).
// Whatever the owner turned on or off, renamed or deleted stays that way.

type OffReason = 'no key' | 'not offered';

interface AutomaticModel {
  id: number;
  platform: string;
  model_id: string;
  enabled: number;
  off_reason: OffReason | null;
}

const SCAN_EVERY_MS = 20 * 60 * 1000;

export async function scanAndAutoFetchFreeModels(): Promise<{
  scanned: number;
  inserted: number;
  updated: number;
  activeCount: number;
}> {
  const db = getDb();
  const offers = await askProviders(db);
  const free = (offers.get('openrouter') ?? []).filter(model => model.isFree);
  let inserted = 0;
  let updated = 0;

  db.transaction(() => {
    const decidedByOwner = modelsWithOverriddenField(db, 'enabled');
    const models = db.prepare(`
      SELECT id, platform, model_id, enabled, off_reason FROM models
       WHERE source = 'catalog' AND platform != 'custom'
    `).all() as AutomaticModel[];
    const isServed = servedBy(offers, models);
    for (const model of models) {
      if (!decidedByOwner.has(`${model.platform}:${model.model_id}`)) follow(db, model, isServed(model));
    }
    for (const model of free) {
      if (isCatalogModelTombstoned(db, 'chat', 'openrouter', model.id)) continue;
      if (saveFreeModel(db, model) === 'inserted') inserted++;
      else updated++;
    }
    ensureAllModelsInProfiles(db);
  })();

  const { count: activeCount } = db.prepare(`
    SELECT COUNT(*) AS count FROM fallback_config fc JOIN models m ON m.id = fc.model_db_id
     WHERE fc.enabled = 1 AND m.enabled = 1
  `).get() as { count: number };
  console.log(`[ModelScanner] asked ${offers.size} providers, ${free.length} free OpenRouter models, ${activeCount} models in use`);
  return { scanned: free.length, inserted, updated, activeCount };
}

/** A key for this provider is there (again): its models work from now on, not only after the next scan. */
export function bringBackModels(db: Db, platform?: string): void {
  db.prepare(`
    UPDATE models SET enabled = 1, off_reason = NULL
     WHERE off_reason = 'no key' AND platform IN (SELECT platform FROM api_keys WHERE enabled = 1) AND platform = COALESCE(?, platform)
  `).run(platform ?? null);
}

export function startFreeModelAutoScanner(): void {
  const scan = () => {
    scanAndAutoFetchFreeModels().catch(error => console.error('[ModelScanner] scan failed:', error));
  };
  setTimeout(scan, 3000);
  setInterval(scan, SCAN_EVERY_MS);
}

/** What each provider with a usable key offers; null when it could not be asked. */
async function askProviders(db: Db): Promise<Map<string, OfferedModel[] | null>> {
  const keys = db.prepare(`
    SELECT ${STORED_KEY_COLUMNS} FROM api_keys
     WHERE enabled = 1 AND status != 'invalid' AND platform != 'custom'
     ORDER BY (status = 'healthy') DESC, id ASC
  `).all() as StoredKey[];
  const first = new Map<string, StoredKey>();
  for (const key of keys) if (!first.has(key.platform)) first.set(key.platform, key);

  const answers = await Promise.all([...first].map(async ([platform, key]) => {
    const offered = await modelsOfferedTo(key).catch((error: Error) => {
      console.warn(`[ModelScanner] ${platform}: ${error.message}`);
      return null;
    });
    return [platform, offered?.length ? offered : null] as const;
  }));
  return new Map(answers);
}

/** undefined = no idea: the provider did not answer, or it names its models another way. */
function servedBy(offers: Map<string, OfferedModel[] | null>, models: AutomaticModel[]) {
  const ids = new Map([...offers].map(([platform, offered]) => [
    platform,
    offered && new Set(offered.filter(model => platform !== 'openrouter' || model.isFree).map(model => model.id)),
  ]));
  const understood = new Set(models.filter(model => ids.get(model.platform)?.has(model.model_id)).map(model => model.platform));
  return ({ platform, model_id }: AutomaticModel): OffReason | 'served' | undefined => {
    if (!ids.has(platform)) return 'no key';
    if (!understood.has(platform)) return undefined;
    return ids.get(platform)!.has(model_id) ? 'served' : 'not offered';
  };
}

function follow(db: Db, model: AutomaticModel, state: OffReason | 'served' | undefined): void {
  const isBack = state === 'served' || (state === undefined && model.off_reason === 'no key');
  if (isBack && model.off_reason) set(db, model.id, 1, null);
  else if (state && state !== 'served' && (model.enabled || model.off_reason)) set(db, model.id, 0, state);
}

function set(db: Db, id: number, enabled: 0 | 1, reason: OffReason | null): void {
  db.prepare('UPDATE models SET enabled = ?, off_reason = ? WHERE id = ?').run(enabled, reason, id);
}

function saveFreeModel(db: Db, model: OfferedModel): 'inserted' | 'updated' {
  const known = db.prepare("SELECT id FROM models WHERE platform = 'openrouter' AND model_id = ? AND endpoint_scope = ''")
    .get(model.id) as { id: number } | undefined;
  const { sizeLabel, speedRank } = sizeOf(model.id);
  const facts = [
    `${model.name.replace(/\s*\(free\)$/i, '')} (Free)`, 50, speedRank, sizeLabel,
    model.contextWindow ?? 65536, model.supportsVision ? 1 : 0, model.supportsTools ? 1 : 0,
  ];
  if (known) {
    db.prepare(`
      UPDATE models SET display_name = ?, intelligence_rank = ?, speed_rank = ?, size_label = ?,
             context_window = ?, supports_vision = ?, supports_tools = ?
       WHERE id = ? AND source = 'catalog'
    `).run(...facts, known.id);
    applyModelOverrides(db, 'openrouter', model.id);
    return 'updated';
  }
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO models (display_name, intelligence_rank, speed_rank, size_label, context_window, supports_vision,
                        supports_tools, platform, model_id, rpm_limit, rpd_limit, monthly_token_budget, enabled, source, endpoint_scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'openrouter', ?, 20, 200, '', 1, 'catalog', '')
  `).run(...facts, model.id);
  db.prepare(`
    INSERT OR IGNORE INTO fallback_config (model_db_id, priority, enabled)
    VALUES (?, (SELECT COALESCE(MAX(priority), 0) + 1 FROM fallback_config), 1)
  `).run(Number(lastInsertRowid));
  return 'inserted';
}

/** The provider does not rate its models; the number of parameters in the name is the best hint. */
export function sizeOf(modelId: string): { sizeLabel: string; speedRank: number } {
  const billions = Number(/(?:^|[^\d.a-z])(\d+(?:\.\d+)?)b(?![a-z])/i.exec(modelId)?.[1] ?? NaN);
  if (billions >= 200) return { sizeLabel: 'Frontier', speedRank: 9 };
  if (billions >= 60) return { sizeLabel: 'Large', speedRank: 8 };
  if (billions >= 20) return { sizeLabel: 'Medium', speedRank: 6 };
  if (billions > 0 || /nano|mini(?!max)|tiny|micro|lite|small/i.test(modelId)) return { sizeLabel: 'Small', speedRank: 3 };
  return { sizeLabel: 'Medium', speedRank: 6 };
}
