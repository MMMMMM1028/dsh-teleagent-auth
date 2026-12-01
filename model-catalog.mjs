import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { teleagentDataRoot } from './platform.mjs';

// Model catalog source of truth is TeleAgent's own server-pushed cache
// (<dataRoot>/users/<ownerDir>/model-catalog.json). TA's client renders its
// model picker from exactly this file, so reading it keeps this plugin in
// lockstep with new models without code changes. The frozen three-model list
// below is only the fallback when the cache is unreadable (signed out, fresh
// install, corrupt file): offline safety, never the primary path.

const FALLBACK_MODEL_IDS = Object.freeze(['chat-pro', 'chat-flagship', 'chat-flash']);

/** Read the preset+frontier groups from TA's cached server catalog.
 * @param {{root?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<{version: (string|null), models: Array<{id: string, name: string, description: string, context: number, output: number, group: string, isDefault: boolean, tags: string[]}>}>}
 * @throws When the cache is missing or malformed.
 */
export async function readModelCatalog({ root, env = process.env } = {}) {
  const dataRoot = root || teleagentDataRoot({ env });
  const owner = JSON.parse(await fs.readFile(path.join(dataRoot, 'current-owner.json'), 'utf8'));
  if (!/^v1_[A-Za-z0-9_-]+$/.test(String(owner.ownerDir ?? ''))) throw new Error('Unexpected TeleAgent account directory');
  const catalog = JSON.parse(await fs.readFile(path.join(dataRoot, 'users', owner.ownerDir, 'model-catalog.json'), 'utf8'));
  const groups = catalog?.state?.catalog?.groups;
  if (!Array.isArray(groups) || groups.length === 0) throw new Error('Model catalog has no groups');
  const seen = new Set();
  const models = [];
  for (const group of groups) {
    for (const entry of group?.models ?? []) {
      const id = typeof entry?.modelID === 'string' ? entry.modelID.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : id,
        description: typeof entry.description === 'string' ? entry.description.slice(0, 200) : '',
        context: Number.isFinite(entry?.limits?.context) ? entry.limits.context : 400000,
        output: Number.isFinite(entry?.limits?.output) ? entry.limits.output : 65536,
        group: typeof group.key === 'string' ? group.key : 'other',
        isDefault: entry.isDefault === true,
        tags: Array.isArray(entry.tags) ? entry.tags.map(t => t?.key).filter(Boolean) : [],
      });
    }
  }
  if (models.length === 0) throw new Error('Model catalog is empty');
  return { version: typeof catalog?.state?.catalog?.version === 'string' ? catalog.state.catalog.version : null, models };
}

/** Read the catalog with the frozen fallback list on any failure.
 * Unknown callers get the same shape either way; `source` tells diagnostics
 * whether the list is live or fallback.
 * @param {{root?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<{source: 'catalog'|'fallback', version: (string|null), models: Array<{id: string, name: string, description: string, context: number, output: number, group: string, isDefault: boolean, tags: string[]}>}>}
 */
export async function readModelCatalogSafe(options = {}) {
  try {
    const { version, models } = await readModelCatalog(options);
    return { source: 'catalog', version, models };
  } catch {
    return {
      source: 'fallback',
      version: null,
      models: FALLBACK_MODEL_IDS.map(id => ({ id, name: id, description: '', context: 400000, output: 65536, group: 'preset', isDefault: id === 'chat-pro', tags: [] })),
    };
  }
}