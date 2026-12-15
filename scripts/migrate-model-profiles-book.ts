// One-shot migration: strip derived runtime fields (stats, updatedAt, sources, measured, rendered strings)
// from data/profiles.json and remove the obsolete topic-local view.json that read data/profiles.json.
// Preview: node --conditions=source scripts/migrate-model-profiles-book.ts <HOME>
// Apply:   node --conditions=source scripts/migrate-model-profiles-book.ts <HOME> --apply [--offline-topic-view] [--no-backup]
// On a live host: reload model-profiles, call topic_update({ id, view: { main: "model-profiles.board", panel: "chat" } }),
// then run this script with --apply. On a stopped host, also pass --offline-topic-view.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, toStoredProfileRecord } from '../src/plugins/model-profiles/storage.ts';
import type { StoredProfileRecord, StoredProfilesBook } from '../src/plugins/model-profiles/types.ts';

export interface MigrateProfilesBookOptions {
  apply?: boolean;
  offlineTopicView?: boolean;
  backup?: boolean;
  now?: number;
}

export interface MigrateProfilesBookTopicResult {
  topicId: string;
  profilesPath: string;
  profilesChanged: boolean;
  beforeBytes: number;
  afterBytes: number;
  modelCount: number;
  clientCount: number;
  removedViewJson: boolean;
  updatedTopicView: boolean;
}

export interface MigrateProfilesBookResult {
  topics: MigrateProfilesBookTopicResult[];
  applied: boolean;
  backupDir?: string;
}

function formatStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function isLegacyProfilesView(viewPath: string): boolean {
  if (!existsSync(viewPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(viewPath, 'utf8')) as { data?: { profiles?: { file?: unknown } } };
    return parsed?.data?.profiles?.file === 'data/profiles.json';
  } catch {
    return false;
  }
}

export function migrateProfilesBook(
  homeDir: string,
  opts: MigrateProfilesBookOptions = {},
): MigrateProfilesBookResult {
  const apply = !!opts.apply;
  const offlineTopicView = !!opts.offlineTopicView;
  const doBackup = opts.backup !== false;
  const now = opts.now ?? Date.now();
  const root = resolve(homeDir);
  const topicsDir = join(root, 'topics');
  if (!existsSync(topicsDir)) {
    return { topics: [], applied: false };
  }

  const candidates: {
    topicId: string;
    topicDir: string;
    profilesPath: string;
    profilesRaw?: string;
    profilesNext?: string;
    profilesChanged: boolean;
    modelCount: number;
    clientCount: number;
    viewPath: string;
    removeView: boolean;
    topicJsonPath: string;
    topicJsonNext?: string;
    updateTopicView: boolean;
  }[] = [];

  for (const entry of readdirSync(topicsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const topicId = entry.name;
    const topicDir = join(topicsDir, topicId);
    const profilesPath = join(topicDir, 'data', 'profiles.json');
    const viewPath = join(topicDir, 'view.json');
    const topicJsonPath = join(topicDir, 'topic.json');

    let isProfilesTopic = false;
    let topicJsonObj: Record<string, unknown> | null = null;
    if (existsSync(topicJsonPath)) {
      try {
        topicJsonObj = JSON.parse(readFileSync(topicJsonPath, 'utf8')) as Record<string, unknown>;
        isProfilesTopic = topicJsonObj.plugin === 'model-profiles';
      } catch {
        topicJsonObj = null;
      }
    }
    if (!isProfilesTopic && !existsSync(profilesPath)) continue;

    let profilesRaw: string | undefined;
    let profilesNext: string | undefined;
    let profilesChanged = false;
    let modelCount = 0;
    let clientCount = 0;
    if (existsSync(profilesPath)) {
      profilesRaw = readFileSync(profilesPath, 'utf8');
      const parsed = JSON.parse(profilesRaw) as Partial<StoredProfilesBook>;
      const models = Array.isArray(parsed.models)
        ? parsed.models.map((r) => toStoredProfileRecord(r as StoredProfileRecord)).sort((a, b) => a.key.localeCompare(b.key))
        : [];
      const clients = Array.isArray(parsed.clients)
        ? parsed.clients.map((r) => toStoredProfileRecord(r as StoredProfileRecord)).sort((a, b) => a.key.localeCompare(b.key))
        : [];
      modelCount = models.length;
      clientCount = clients.length;
      const clean: StoredProfilesBook = { schemaVersion: 1, models, clients };
      profilesNext = `${JSON.stringify(clean, null, 2)}\n`;
      profilesChanged = profilesRaw !== profilesNext;
    }

    const removeView = isLegacyProfilesView(viewPath);

    let updateTopicView = false;
    let topicJsonNext: string | undefined;
    if (offlineTopicView && isProfilesTopic && topicJsonObj) {
      const view = topicJsonObj.view as { main?: unknown; panel?: unknown } | null | undefined;
      if (view && typeof view === 'object' && view.main === 'topic:local') {
        const updated = { ...topicJsonObj, view: { ...view, main: 'model-profiles.board' } };
        topicJsonNext = `${JSON.stringify(updated, null, 2)}\n`;
        updateTopicView = true;
      }
    }

    if (profilesChanged || removeView || updateTopicView) {
      candidates.push({
        topicId,
        topicDir,
        profilesPath,
        profilesRaw,
        profilesNext,
        profilesChanged,
        modelCount,
        clientCount,
        viewPath,
        removeView,
        topicJsonPath,
        topicJsonNext,
        updateTopicView,
      });
    }
  }

  let backupDir: string | undefined;
  if (apply && candidates.length && doBackup) {
    backupDir = join(root, 'backups', `model-profiles-book-migration-${formatStamp(now)}`);
    mkdirSync(backupDir, { recursive: true });
    for (const item of candidates) {
      const topicBackup = join(backupDir, 'topics', item.topicId);
      if (item.profilesChanged && existsSync(item.profilesPath)) {
        const dst = join(topicBackup, 'data', 'profiles.json');
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(item.profilesPath, dst);
      }
      if (item.removeView && existsSync(item.viewPath)) {
        const dst = join(topicBackup, 'view.json');
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(item.viewPath, dst);
      }
      if (item.updateTopicView && existsSync(item.topicJsonPath)) {
        const dst = join(topicBackup, 'topic.json');
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(item.topicJsonPath, dst);
      }
    }
  }

  const topics: MigrateProfilesBookTopicResult[] = [];
  for (const item of candidates) {
    const beforeBytes = item.profilesRaw !== undefined ? Buffer.byteLength(item.profilesRaw) : 0;
    const afterBytes = item.profilesNext !== undefined ? Buffer.byteLength(item.profilesNext) : beforeBytes;
    if (apply) {
      if (item.profilesChanged && item.profilesNext !== undefined) {
        atomicWrite(item.profilesPath, item.profilesNext);
      }
      if (item.removeView && existsSync(item.viewPath)) {
        unlinkSync(item.viewPath);
      }
      if (item.updateTopicView && item.topicJsonNext !== undefined) {
        atomicWrite(item.topicJsonPath, item.topicJsonNext);
      }
    }
    topics.push({
      topicId: item.topicId,
      profilesPath: item.profilesPath,
      profilesChanged: item.profilesChanged,
      beforeBytes,
      afterBytes: apply && existsSync(item.profilesPath) ? statSync(item.profilesPath).size : afterBytes,
      modelCount: item.modelCount,
      clientCount: item.clientCount,
      removedViewJson: item.removeView,
      updatedTopicView: item.updateTopicView,
    });
  }

  return { topics, applied: apply && topics.length > 0, backupDir };
}

function main(): void {
  const args = process.argv.slice(2);
  let homeDir: string | undefined;
  let apply = false;
  let offlineTopicView = false;
  let backup = true;
  for (const arg of args) {
    if (arg === '--apply') apply = true;
    else if (arg === '--offline-topic-view') offlineTopicView = true;
    else if (arg === '--no-backup') backup = false;
    else if (!arg.startsWith('-')) homeDir = arg;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!homeDir) {
    console.error('Usage: node --conditions=source scripts/migrate-model-profiles-book.ts <HOME> [--apply] [--offline-topic-view] [--no-backup]');
    process.exit(1);
  }
  const result = migrateProfilesBook(homeDir, { apply, offlineTopicView, backup });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
