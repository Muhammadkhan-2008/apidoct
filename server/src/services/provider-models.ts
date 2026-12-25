import type { Db } from '../db/types.js';
import { decrypt } from '../lib/crypto.js';
import { isAbortLikeError } from '../lib/error-classify.js';
import { resolveProvider } from '../providers/index.js';
import { ModelDiscoveryError, readCappedBody } from './model-discovery.js';

// What a provider serves TODAY, asked with a stored key. Providers retire and
// add models every week; a list written down in code is wrong within a month.

export interface OfferedModel {
  id: string;
  name: string;
  contextWindow: number | null;
  supportsTools: boolean;
  supportsVision: boolean;
  /** Costs nothing. Only OpenRouter says so per model; false = unknown. */
  isFree: boolean;
}

export interface StoredKey {
  id: number;
  platform: string;
  base_url: string | null;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
}

export const STORED_KEY_COLUMNS = 'id, platform, base_url, encrypted_key, iv, auth_tag';

// Models that do not chat. Used only where the provider does not say itself.
const NOT_CHAT = /embed|whisper|tts|speech|audio|ocr|rerank|moderation|guard|transcri|translate|imagen|image|veo|lyria|music|video|robotics|realtime|live|aqa/i;

export function keyById(db: Db, id: number): StoredKey | undefined {
  return db.prepare(`SELECT ${STORED_KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as StoredKey | undefined;
}

/** The chat models this key can be used with, by id. */
export async function modelsOfferedTo(key: StoredKey): Promise<OfferedModel[]> {
  const provider = resolveProvider(key.platform as never, key.base_url);
  if (!provider?.fetchModelCatalog) {
    throw new ModelDiscoveryError(400, `"${key.platform}" has no list of models to ask for`);
  }
  let secret: string;
  try {
    secret = decrypt(key.encrypted_key, key.iv, key.auth_tag);
  } catch {
    throw new ModelDiscoveryError(500, 'This key cannot be opened. Check ENCRYPTION_KEY.');
  }
  let response: Response;
  try {
    response = await provider.fetchModelCatalog(secret);
  } catch (error) {
    const reason = isAbortLikeError(error) ? 'timed out' : ((error as Error)?.message ?? 'unknown error');
    throw new ModelDiscoveryError(502, `${provider.name} did not answer: ${reason}`);
  }
  if (!response.ok) {
    throw new ModelDiscoveryError(502, `${provider.name} refused its list of models (HTTP ${response.status})`);
  }
  let body: unknown;
  try {
    body = JSON.parse(await readCappedBody(response));
  } catch (error) {
    if (error instanceof ModelDiscoveryError) throw error;
    throw new ModelDiscoveryError(502, `${provider.name} sent a list of models that cannot be read`);
  }
  return parseOffers(body);
}

/** The list out of the shapes of OpenAI, OpenRouter, Mistral, Groq, Google and Cohere. */
export function parseOffers(body: unknown): OfferedModel[] {
  const { data, models } = (body ?? {}) as { data?: unknown; models?: unknown };
  const entries = [body, data, models].find(Array.isArray) as Array<Record<string, any>> | undefined;
  const offers = new Map<string, OfferedModel>();
  for (const entry of entries ?? []) {
    for (const id of idsOf(entry)) {
      if (!offers.has(id) && doesChat(entry, id)) offers.set(id, { id, ...describe(entry, id) });
    }
  }
  return [...offers.values()].sort((one, other) => one.id.localeCompare(other.id));
}

/** Its id and the other names it answers to ("mistral-large-latest"). */
function idsOf(entry: Record<string, any> | null): string[] {
  const id = entry?.id ?? entry?.name ?? entry?.model;
  if (typeof id !== 'string') return [];
  const aliases = Array.isArray(entry?.aliases) ? entry.aliases.filter((alias: unknown) => typeof alias === 'string') : [];
  return [id, ...aliases]
    .map((name: string) => name.trim().replace(/^models\//, ''))
    // "~name" is OpenRouter's moving pointer to a model that is in the list anyway.
    .filter(name => name.length > 0 && name.length <= 256 && !name.startsWith('~'));
}

function doesChat(entry: Record<string, any>, id: string): boolean {
  if (entry.active === false) return false;
  const modalities = entry.architecture?.output_modalities;
  if (Array.isArray(modalities)) return modalities.length === 1 && modalities[0] === 'text';
  if (typeof entry.capabilities?.completion_chat === 'boolean') return entry.capabilities.completion_chat;
  if (Array.isArray(entry.endpoints)) return entry.endpoints.includes('chat');
  const methods = entry.supportedGenerationMethods;
  if (Array.isArray(methods) && !methods.includes('generateContent')) return false;
  return !NOT_CHAT.test(id);
}

function describe(entry: Record<string, any>, id: string): Omit<OfferedModel, 'id'> {
  const name = [entry.displayName, entry.display_name, entry.name].find(value => typeof value === 'string' && value.trim());
  const context = [entry.context_window, entry.context_length, entry.max_context_length, entry.inputTokenLimit]
    .find(value => typeof value === 'number' && value > 0);
  const parameters = entry.supported_parameters;
  const inputs = entry.architecture?.input_modalities;
  const { prompt, completion } = entry.pricing ?? {};
  return {
    name: String(name ?? id).replace(/^models\//, '').slice(0, 200),
    contextWindow: context ?? null,
    supportsTools: Array.isArray(parameters) ? parameters.includes('tools') : entry.capabilities?.function_calling !== false,
    supportsVision: Array.isArray(inputs) ? inputs.includes('image') : entry.capabilities?.vision === true,
    isFree: prompt !== undefined && Number(prompt) === 0 && Number(completion) === 0,
  };
}
