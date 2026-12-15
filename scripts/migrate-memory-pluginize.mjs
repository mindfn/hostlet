#!/usr/bin/env node
/**
 * One-time migration for memory pluginization (RFC §5 Plan 3):
 * 1. Reads legacy selected engine from <home>/plugins/memory/settings.json (`engine`).
 * 2. Moves legacy index directories:
 *      <home>/plugins/memory/engines/atlas    -> <home>/data/memory-atlas/index
 *      <home>/plugins/memory/engines/fts-tree -> <home>/data/fts-tree/index
 * 3. Updates <home>/settings.json `plugins.disabled` so the unique `memory` capability group
 *    keeps the previously selected engine enabled (unless `--online`, in which case it prints
 *    the live `host.plugin_switch` instruction instead of mutating settings.json under a running host).
 *
 * Usage:
 *   node scripts/migrate-memory-pluginize.mjs [--home <dir>] [--dry-run] [--online] [--only <atlas|fts-tree>]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE_TO_PLUGIN = {
  atlas: 'memory-atlas',
  'fts-tree': 'fts-tree',
};

const KNOWN_MEMORY_PLUGINS = ['fts-tree', 'memory-atlas'];

function readJsonOr(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.migrate.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

function installedPlugins(home) {
  const pluginsJson = readJsonOr(join(home, 'plugins.json'), { installed: [] });
  const ids = new Set(['fts-tree']);
  for (const item of pluginsJson.installed ?? []) {
    if (item && typeof item.id === 'string') ids.add(item.id);
  }
  return ids;
}

export function migrateMemoryPluginize(homeDir, { dryRun = false, online = false, only } = {}) {
  const home = resolve(homeDir);
  const legacyMemoryDir = join(home, 'plugins', 'memory');
  const legacySettingsPath = join(legacyMemoryDir, 'settings.json');
  const legacyEnginesDir = join(legacyMemoryDir, 'engines');
  const settingsPath = join(home, 'settings.json');

  const legacySettings = readJsonOr(legacySettingsPath, null);
  const legacyEngine = typeof legacySettings?.engine === 'string' && legacySettings.engine.trim()
    ? legacySettings.engine.trim()
    : null;
  const installed = installedPlugins(home);
  const mappedPlugin = legacyEngine ? (ENGINE_TO_PLUGIN[legacyEngine] ?? legacyEngine) : null;
  const targetPlugin = mappedPlugin
    ? (installed.has(mappedPlugin) || online ? mappedPlugin : 'fts-tree')
    : null;

  const engineKeys = only ? [only] : (online ? ['atlas'] : Object.keys(ENGINE_TO_PLUGIN));
  const indexMoves = [];
  for (const engineId of engineKeys) {
    const pluginId = ENGINE_TO_PLUGIN[engineId];
    if (!pluginId) throw new Error(`Unknown engine for --only: ${engineId}`);
    const from = join(legacyEnginesDir, engineId);
    const to = join(home, 'data', pluginId, 'index');
    if (!existsSync(from)) continue;
    const files = readdirSync(from).filter((name) => !name.startsWith('.'));
    if (!files.length) continue;
    if (existsSync(to)) {
      if (online) {
        indexMoves.push({ engineId, pluginId, from, to, files, action: 'skip_existing_online' });
        continue;
      }
      throw new Error(`Conflict: both legacy index ${from} and target ${to} exist. Resolve manually or pass --online / --only.`);
    }
    indexMoves.push({ engineId, pluginId, from, to, files, action: 'move' });
  }

  let settingsPlan = null;
  if (!online) {
    const settings = readJsonOr(settingsPath, {});
    const beforeDisabled = Array.isArray(settings['plugins.disabled']) ? [...settings['plugins.disabled']] : [];
    const nextDisabled = new Set(beforeDisabled.filter((id) => id !== 'memory'));
    if (targetPlugin) {
      for (const pluginId of KNOWN_MEMORY_PLUGINS) {
        if (!installed.has(pluginId)) continue;
        if (pluginId === targetPlugin) nextDisabled.delete(pluginId);
        else nextDisabled.add(pluginId);
      }
    }
    const afterDisabled = [...nextDisabled];
    const changed = beforeDisabled.length !== afterDisabled.length
      || beforeDisabled.some((id, idx) => id !== afterDisabled[idx]);
    settingsPlan = {
      path: settingsPath,
      legacyEngine,
      targetPlugin,
      beforeDisabled,
      afterDisabled,
      changed,
    };
  }

  const legacySettingsArchive = existsSync(legacySettingsPath)
    ? { from: legacySettingsPath, to: legacySettingsPath + '.migrated' }
    : null;

  if (!dryRun) {
    for (const item of indexMoves) {
      if (item.action !== 'move') continue;
      mkdirSync(dirname(item.to), { recursive: true });
      renameSync(item.from, item.to);
    }
    if (settingsPlan?.changed) {
      const settings = readJsonOr(settingsPath, {});
      settings['plugins.disabled'] = settingsPlan.afterDisabled;
      writeJsonAtomic(settingsPath, settings);
    }
    if (legacySettingsArchive && !existsSync(legacySettingsArchive.to)) {
      renameSync(legacySettingsArchive.from, legacySettingsArchive.to);
    }
  }

  return {
    home,
    dryRun,
    online,
    legacyEngine,
    targetPlugin,
    indexMoves,
    settings: settingsPlan,
    legacySettingsArchive,
    ...(online && targetPlugin && targetPlugin !== 'fts-tree' ? {
      nextStep: `Enable "${targetPlugin}" on the running host via host.plugin_switch({ name: "${targetPlugin}", action: "enable" }) (confirming disable of "fts-tree").`,
    } : {}),
  };
}

function parseArgs(argv) {
  let home = process.env.HOSTLET_HOME || join(homedir(), '.hostlet');
  let dryRun = false;
  let online = false;
  let only;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--online') online = true;
    else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      home = next;
    } else if (arg === '--only') {
      const next = argv[++i];
      if (!next) throw new Error('--only requires an engine id (atlas | fts-tree)');
      only = next;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/migrate-memory-pluginize.mjs [--home <dir>] [--dry-run] [--online] [--only <atlas|fts-tree>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { home, dryRun, online, only };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = migrateMemoryPluginize(opts.home, opts);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
