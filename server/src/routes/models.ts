import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import type { Db } from '../db/types.js';
import { hasProvider, resolveProvider } from '../providers/index.js';
import { decrypt } from '../lib/crypto.js';
import type { Platform } from '@apidoct/shared/types.js';
import { deleteUnusedCustomEndpointKey } from '../lib/custom-provider-cleanup.js';
import {
  clearCatalogModelTombstone,
  isCatalogManagedModel,
  overriddenFieldNames,
  recordCatalogModelTombstone,
  upsertModelOverrides,
  type ModelOverridePatch,
} from '../services/model-state.js';
import { pruneUnavailableSavedFusionConfig } from '../services/fusion.js';
import { getActiveProfileId } from '../services/profile-models.js';
import { endpointScopeForBaseUrl, qualifiedModelMemberId } from '../lib/endpoint-scope.js';
import { scanAndAutoFetchFreeModels } from '../services/free-model-scanner.js';

export const modelsRouter = Router();

modelsRouter.post('/scan', async (_req: Request, res: Response) => {
  try {
    const result = await scanAndAutoFetchFreeModels();
    res.json({
      success: true,
      scanned: result.scanned,
      inserted: result.inserted,
      updated: result.updated,
      message: `Live free models scan complete (${result.scanned} scanned, ${result.inserted} added, ${result.updated} refreshed).`,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? String(err) });
  }
});

modelsRouter.post('/test', async (req: Request, res: Response) => {
  try {
    const { modelDbId, platform, modelId, prompt, keyId } = req.body;
    const db = getDb();

    let targetPlatform = platform as string | undefined;
    let targetModelId = modelId as string | undefined;
    let displayName = (modelId || 'Unknown Model') as string;
    let endpointScope: string | null = null;
    let budget = '—';

    if (modelDbId) {
      const modelRow = db.prepare('SELECT * FROM models WHERE id = ?').get(modelDbId) as any;
      if (modelRow) {
        targetPlatform = modelRow.platform;
        targetModelId = modelRow.model_id;
        displayName = modelRow.display_name;
        endpointScope = modelRow.endpoint_scope;
        budget = modelRow.monthly_token_budget;
      }
    }

    // One key alone, also a key that is turned off: does it answer?
    const onlyKey = keyId == null ? null : keyForTest(db, Number(keyId));
    if (keyId != null && !onlyKey) {
      res.status(404).json({ success: false, error: 'Key not found' });
      return;
    }
    if (onlyKey) {
      if (targetPlatform && targetPlatform !== onlyKey.platform) {
        res.status(400).json({ success: false, error: `This key is for "${onlyKey.platform}"` });
        return;
      }
      targetPlatform = onlyKey.platform;
      endpointScope = onlyKey.base_url;
      targetModelId ??= bestModelOf(db, onlyKey);
      if (!targetModelId) {
        res.json({ success: false, status: 404, latencyMs: 0, error: `No model of "${onlyKey.platform}" is enabled, so there is nothing to ask.` });
        return;
      }
      displayName = targetModelId ?? displayName;
    }

    if (!targetPlatform || !targetModelId) {
      res.status(400).json({ success: false, error: 'Platform and modelId are required' });
      return;
    }

    // Find enabled key for this platform
    const keyRows: TestKey[] = onlyKey ? [onlyKey] : (db.prepare(
      `SELECT ${TEST_KEY_COLUMNS} FROM api_keys WHERE platform = ? AND enabled = 1 ORDER BY (status = 'healthy') DESC, id ASC`
    ).all(targetPlatform) as TestKey[])
      // Another endpoint's key must not be sent to this one.
      .filter(key => targetPlatform !== 'custom' || isSameEndpoint(key.base_url, endpointScope));

    if (keyRows.length === 0) {
      res.json({
        success: false,
        status: 401,
        latencyMs: 0,
        error: `No active API key configured for provider "${targetPlatform}". Please add a key in the Keys page.`,
        keyAvailable: false,
        keyCount: 0,
        platform: targetPlatform,
        modelId: targetModelId,
        displayName,
      });
      return;
    }

    const keyRow = keyRows[0];
    let apiKey: string;
    try {
      apiKey = decrypt(keyRow.encrypted_key, keyRow.iv, keyRow.auth_tag);
    } catch {
      res.json({
        success: false,
        status: 500,
        latencyMs: 0,
        error: `Failed to decrypt key "${keyRow.label}". Check ENCRYPTION_KEY.`,
        keyAvailable: false,
        keyCount: keyRows.length,
        platform: targetPlatform,
        modelId: targetModelId,
        displayName,
      });
      return;
    }

    const provider = resolveProvider(targetPlatform as Platform, endpointScope);
    if (!provider) {
      res.json({
        success: false,
        status: 400,
        latencyMs: 0,
        error: `No provider adapter registered for "${targetPlatform}".`,
        keyAvailable: true,
        keyCount: keyRows.length,
        platform: targetPlatform,
        modelId: targetModelId,
        displayName,
      });
      return;
    }

    const testPrompt = prompt || 'Say "ApiDoct OK" in 3 words.';
    const startTime = Date.now();

    try {
      const completion = await provider.chatCompletion(
        apiKey,
        [{ role: 'user', content: testPrompt }],
        targetModelId,
        { max_tokens: 35, temperature: 0.1 }
      );
      const latencyMs = Date.now() - startTime;
      const rawContent = completion.choices?.[0]?.message?.content || '(No response)';
      const contentStr = typeof rawContent === 'string' ? rawContent.trim() : JSON.stringify(rawContent);

      res.json({
        success: true,
        status: 200,
        latencyMs,
        content: contentStr,
        keyLabel: keyRow.label,
        keyCount: keyRows.length,
        keyAvailable: true,
        platform: targetPlatform,
        modelId: targetModelId,
        displayName,
        budget,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      const latencyMs = Date.now() - startTime;
      const errorMessage = err?.message || String(err);
      const isRateLimit = err?.status === 429 || /rate|quota|too many/i.test(errorMessage);
      const isAuthError = err?.status === 401 || err?.status === 403 || /unauthorized|auth|forbidden|billing/i.test(errorMessage);

      res.json({
        success: false,
        status: err?.status || (isRateLimit ? 429 : isAuthError ? 403 : 500),
        latencyMs,
        error: errorMessage,
        keyLabel: keyRow.label,
        keyCount: keyRows.length,
        keyAvailable: true,
        platform: targetPlatform,
        modelId: targetModelId,
        displayName,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (outerErr: any) {
    res.status(500).json({ success: false, error: outerErr?.message || String(outerErr) });
  }
});

const modelUpdateSchema = z.object({
  displayName: z.string().min(1).max(200).optional(),
  intelligenceRank: z.number().int().min(1).max(1000).optional(),
  speedRank: z.number().int().min(1).max(1000).optional(),
  sizeLabel: z.string().min(1).max(40).optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  rpdLimit: z.number().int().positive().nullable().optional(),
  tpmLimit: z.number().int().positive().nullable().optional(),
  tpdLimit: z.number().int().positive().nullable().optional(),
  monthlyTokenBudget: z.string().max(80).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  fallbackEnabled: z.boolean().optional(),
}).strict();

const MODEL_FIELD_COLUMNS: Record<keyof ModelOverridePatch | 'enabled', string> = {
  displayName: 'display_name',
  intelligenceRank: 'intelligence_rank',
  speedRank: 'speed_rank',
  sizeLabel: 'size_label',
  rpmLimit: 'rpm_limit',
  rpdLimit: 'rpd_limit',
  tpmLimit: 'tpm_limit',
  tpdLimit: 'tpd_limit',
  monthlyTokenBudget: 'monthly_token_budget',
  contextWindow: 'context_window',
  supportsVision: 'supports_vision',
  supportsTools: 'supports_tools',
  enabled: 'enabled',
};

type ModelRow = {
  id: number;
  platform: string;
  model_id: string;
  key_id: number | null;
  source: string;
};

function dbValue(key: keyof typeof MODEL_FIELD_COLUMNS, value: unknown): unknown {
  if (key === 'enabled' || key === 'supportsVision' || key === 'supportsTools') return value ? 1 : 0;
  return value;
}

function fetchModelRow(id: number): ModelRow | undefined {
  return getDb()
    .prepare('SELECT id, platform, model_id, key_id, source FROM models WHERE id = ?')
    .get(id) as ModelRow | undefined;
}

modelsRouter.delete('/custom/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const db = getDb();
  const row = db.prepare("SELECT id, key_id FROM models WHERE id = ? AND platform = 'custom'").get(id) as { id: number; key_id: number | null } | undefined;
  if (!row) {
    res.status(404).json({ error: { message: `Unknown custom model ${id}` } });
    return;
  }

  const remove = db.transaction(() => {
    db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
    db.prepare("DELETE FROM models WHERE id = ? AND platform = 'custom'").run(id);
    deleteUnusedCustomEndpointKey(db, row.key_id);
  });
  remove();
  res.json({ success: true });
});

modelsRouter.patch('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const parsed = modelUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.errors.map(e => e.message).join(', ') } });
    return;
  }

  const db = getDb();
  const row = fetchModelRow(id);
  if (!row) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }

  const modelPatch: Partial<typeof parsed.data> = { ...parsed.data };
  delete modelPatch.fallbackEnabled;
  const modelKeys = Object.keys(modelPatch) as Array<keyof typeof modelPatch>;
  if (modelKeys.length === 0 && parsed.data.fallbackEnabled === undefined) {
    res.status(400).json({ error: { message: 'No model fields provided' } });
    return;
  }

  const applyUpdate = db.transaction(() => {
    const disablesModel = modelPatch.enabled === false;

    if (modelKeys.length > 0) {
      const assignments: string[] = [];
      const values: unknown[] = [];
      for (const key of modelKeys) {
        assignments.push(`${MODEL_FIELD_COLUMNS[key as keyof typeof MODEL_FIELD_COLUMNS]} = ?`);
        values.push(dbValue(key as keyof typeof MODEL_FIELD_COLUMNS, modelPatch[key]));
      }
      values.push(id);
      db.prepare(`UPDATE models SET ${assignments.join(', ')} WHERE id = ?`).run(...values);

      if (isCatalogManagedModel(row)) {
        const overridePatch: ModelOverridePatch = {};
        for (const key of [
          'displayName', 'intelligenceRank', 'speedRank', 'sizeLabel',
          'rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit',
          'monthlyTokenBudget', 'contextWindow', 'supportsVision', 'supportsTools', 'enabled',
        ] as const) {
          if (Object.prototype.hasOwnProperty.call(modelPatch, key)) {
            overridePatch[key] = modelPatch[key] as never;
          }
        }
        upsertModelOverrides(db, row.platform, row.model_id, overridePatch);
      }

      if (modelPatch.enabled !== undefined) {
        db.prepare('UPDATE models SET off_reason = NULL WHERE id = ?').run(id);
      }
      if (disablesModel) {
        db.prepare('UPDATE profile_models SET enabled = 0 WHERE model_db_id = ?').run(id);
        pruneUnavailableSavedFusionConfig();
      } else if (modelPatch.enabled && isCatalogManagedModel(row)) {
        // On means usable, also when it was turned off or retired before.
        clearCatalogModelTombstone(db, 'chat', row.platform, row.model_id);
        for (const table of ['fallback_config', 'profile_models']) {
          db.prepare(`UPDATE ${table} SET enabled = 1 WHERE model_db_id = ?`).run(id);
        }
      }
    }

    if (disablesModel || parsed.data.fallbackEnabled !== undefined) {
      const next = disablesModel ? 0 : parsed.data.fallbackEnabled ? 1 : 0;
      db.prepare('UPDATE fallback_config SET enabled = ? WHERE model_db_id = ?')
        .run(next, id);
      const activeProfileId = getActiveProfileId(db);
      if (activeProfileId != null) {
        db.prepare('UPDATE profile_models SET enabled = ? WHERE profile_id = ? AND model_db_id = ?')
          .run(next, activeProfileId, id);
      }
    }
  });
  applyUpdate();

  res.json({ success: true, id });
});

modelsRouter.delete('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const db = getDb();
  const row = fetchModelRow(id);
  if (!row) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }

  const remove = db.transaction(() => {
    if (isCatalogManagedModel(row)) {
      recordCatalogModelTombstone(db, 'chat', row.platform, row.model_id);
    }
    db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
    db.prepare('DELETE FROM models WHERE id = ?').run(id);
    if (row.platform === 'custom') deleteUnusedCustomEndpointKey(db, row.key_id);
  });
  remove();

  res.json({ success: true, tombstoned: isCatalogManagedModel(row) });
});

// List all models with availability info
modelsRouter.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const activeProfileId = getActiveProfileId(db);
  const models = activeProfileId == null ? db.prepare(`
    SELECT m.*, fc.priority, fc.enabled as fallback_enabled,
           mo.overrides_json IS NOT NULL AS has_overrides, mo.overrides_json,
           ak.label AS key_label
    FROM models m
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    LEFT JOIN model_overrides mo ON mo.platform = m.platform AND mo.model_id = m.model_id
    LEFT JOIN api_keys ak ON ak.id = m.key_id
    ORDER BY COALESCE(fc.priority, m.intelligence_rank) ASC
  `).all() as any[] : db.prepare(`
    SELECT m.*, COALESCE(pm.priority, fc.priority) AS priority,
           COALESCE(pm.enabled, fc.enabled) AS fallback_enabled,
           mo.overrides_json IS NOT NULL AS has_overrides, mo.overrides_json,
           ak.label AS key_label
    FROM models m
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
    LEFT JOIN model_overrides mo ON mo.platform = m.platform AND mo.model_id = m.model_id
    LEFT JOIN api_keys ak ON ak.id = m.key_id
    ORDER BY COALESCE(pm.priority, fc.priority, m.intelligence_rank) ASC
  `).all(activeProfileId) as any[];

  // Count keys per platform
  const keyCounts = db.prepare(`
    SELECT platform, COUNT(*) as count
    FROM api_keys
    WHERE enabled = 1
    GROUP BY platform
  `).all() as { platform: string; count: number }[];

  const keyCountMap = new Map(keyCounts.map(k => [k.platform, k.count]));

  const result = models.map(m => ({
    id: m.id,
    platform: m.platform,
    modelId: m.model_id,
    displayName: m.display_name,
    intelligenceRank: m.intelligence_rank,
    speedRank: m.speed_rank,
    sizeLabel: m.size_label,
    rpmLimit: m.rpm_limit,
    rpdLimit: m.rpd_limit,
    tpmLimit: m.tpm_limit,
    tpdLimit: m.tpd_limit,
    monthlyTokenBudget: m.monthly_token_budget,
    contextWindow: m.context_window,
    enabled: m.enabled === 1,
    /** Turned off by the scanner: 'no key' or 'not offered' by its provider. */
    offReason: m.off_reason ?? null,
    supportsVision: m.supports_vision === 1,
    supportsTools: m.supports_tools === 1,
    priority: m.priority,
    fallbackEnabled: m.fallback_enabled === 1,
    // Real provenance from models.source ('catalog' | 'user'). The dashboard's
    // existing vocabulary for user-added rows is 'custom', so map 1:1 here —
    // this now also flags user models on native platforms (declarative
    // config / admin adds), which the old platform/key_id heuristic missed.
    source: m.source === 'user' ? 'custom' : 'catalog',
    keyId: m.key_id ?? null,
    keyLabel: m.key_label ?? null,
    // Endpoint identity for custom rows (#651); null for catalog models and for
    // custom rows that carry no endpoint scope.
    endpointScope: m.endpoint_scope || null,
    qualifiedModelId: qualifiedModelMemberId(m.platform, m.model_id, m.endpoint_scope),
    hasOverrides: Boolean(m.has_overrides),
    overrideFields: overriddenFieldNames(m.overrides_json),
    hasProvider: hasProvider(m.platform),
    keyCount: keyCountMap.get(m.platform) ?? 0,
  }));

  res.json(result);
});

const TEST_KEY_COLUMNS = 'id, platform, label, encrypted_key, iv, auth_tag, status, base_url';

interface TestKey {
  id: number;
  platform: string;
  label: string;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  status: string;
  base_url: string | null;
}

function keyForTest(db: Db, id: number): TestKey | undefined {
  return db.prepare(`SELECT ${TEST_KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as TestKey | undefined;
}

/** The strongest enabled model a key can be asked with. */
function bestModelOf(db: Db, key: TestKey): string | undefined {
  const rows = db.prepare(
    'SELECT model_id, endpoint_scope FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank ASC'
  ).all(key.platform) as Array<{ model_id: string; endpoint_scope: string }>;
  return rows.find(row => key.platform !== 'custom' || isSameEndpoint(key.base_url, row.endpoint_scope))?.model_id;
}

function isSameEndpoint(one: string | null, other: string | null): boolean {
  return Boolean(one && other) && endpointScopeForBaseUrl(one!) === endpointScopeForBaseUrl(other!);
}
