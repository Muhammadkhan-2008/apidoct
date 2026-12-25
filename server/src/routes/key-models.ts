import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import type { Db } from '../db/types.js';
import { ModelDiscoveryError } from '../services/model-discovery.js';
import { clearCatalogModelTombstone } from '../services/model-state.js';
import { ensureModelInProfiles } from '../services/profile-models.js';
import { sizeOf } from '../services/free-model-scanner.js';
import { keyById, modelsOfferedTo } from '../services/provider-models.js';

export const keyModelsRouter = Router();

const addSchema = z.object({
  models: z.array(z.object({
    id: z.string().trim().min(1).max(256),
    name: z.string().trim().max(200).optional(),
    contextWindow: z.number().int().positive().nullish(),
    supportsTools: z.boolean().default(true),
    supportsVision: z.boolean().default(false),
    size: z.enum(['Frontier', 'Large', 'Medium', 'Small']).optional(),
  })).min(1).max(50),
});
type NewModel = z.infer<typeof addSchema>['models'][number];

/** GET /api/keys/:id/models: what the provider offers for this key today, and what is in use. */
keyModelsRouter.get('/:id/models', async (req: Request, res: Response) => {
  const db = getDb();
  const key = keyById(db, Number(req.params.id));
  if (!key) {
    res.status(404).json({ error: { message: 'Key not found' } });
    return;
  }
  try {
    const known = new Map((db.prepare('SELECT id, model_id, enabled FROM models WHERE platform = ? AND endpoint_scope = ?')
      .all(key.platform, scopeOf(key)) as Array<{ id: number; model_id: string; enabled: number }>).map(row => [row.model_id, row]));
    const models = (await modelsOfferedTo(key)).map(model => ({
      ...model,
      modelDbId: known.get(model.id)?.id ?? null,
      enabled: known.get(model.id)?.enabled === 1,
    }));
    res.json({ platform: key.platform, models });
  } catch (error) {
    if (!(error instanceof ModelDiscoveryError)) throw error;
    res.status(error.status).json({ error: { message: error.message } });
  }
});

/**
 * POST /api/keys/:id/models: use these models of the key's provider, with all
 * its keys. They are the owner's: neither the scanner nor the catalog removes them.
 */
keyModelsRouter.post('/:id/models', (req: Request, res: Response) => {
  const db = getDb();
  const key = keyById(db, Number(req.params.id));
  if (!key) {
    res.status(404).json({ error: { message: 'Key not found' } });
    return;
  }
  if (key.platform === 'custom') {
    res.status(400).json({ error: { message: 'Models of a custom address are added with POST /api/keys/custom' } });
    return;
  }
  const parsed = addSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).slice(0, 5).join(', ') } });
    return;
  }
  const models = db.transaction(() => parsed.data.models.map(model => ({ id: model.id, modelDbId: add(db, key.platform, model) })))();
  res.status(201).json({ platform: key.platform, models });
});

function add(db: Db, platform: string, model: NewModel): number {
  const { sizeLabel, speedRank } = sizeOf(model.id);
  clearCatalogModelTombstone(db, 'chat', platform, model.id);
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget,
                        context_window, supports_tools, supports_vision, enabled, source, endpoint_scope)
    VALUES (?, ?, ?, 20, ?, ?, '', ?, ?, ?, 1, 'user', '')
    ON CONFLICT(platform, model_id, endpoint_scope) DO UPDATE SET
      enabled = 1, off_reason = NULL, source = 'user',
      context_window = COALESCE(excluded.context_window, context_window),
      supports_tools = excluded.supports_tools, supports_vision = excluded.supports_vision
  `).run(
    platform, model.id, model.name || model.id, speedRank, model.size ?? sizeLabel,
    model.contextWindow ?? null, model.supportsTools ? 1 : 0, model.supportsVision ? 1 : 0,
  );
  const { id } = db.prepare("SELECT id FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ''")
    .get(platform, model.id) as { id: number };
  db.prepare(`
    INSERT INTO fallback_config (model_db_id, priority, enabled)
    VALUES (?, (SELECT COALESCE(MAX(priority), 0) + 1 FROM fallback_config), 1)
    ON CONFLICT(model_db_id) DO UPDATE SET enabled = 1
  `).run(id);
  ensureModelInProfiles(db, id);
  db.prepare('UPDATE profile_models SET enabled = 1 WHERE model_db_id = ?').run(id);
  return id;
}

function scopeOf(key: { platform: string; base_url: string | null }): string {
  return key.platform === 'custom' ? (key.base_url ?? '') : '';
}
