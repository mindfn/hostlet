// Offline, one time: migrate legacy model-profiles `family` strings into `verifiedFamilies: [family]` (2026-12).
// The runtime does not use this script and has no legacy `family` fallback.
// Preview: node scripts/migrate-model-families.ts HOME [TOPICS]
// Stop the host (or disable model-profiles before restarting), then repeat with --apply.
// It backs up data/profiles.json and data/profiles.history.jsonl into HOME/backups/model-families-migration-<time>/,
// promotes each kind=model record with a non-empty legacy `family` into `verifiedFamilies: [family]` and `families: [family]`,
// appends a migration entry to data/profiles.history.jsonl, and strips the legacy `family` field.
// Retire this script once 4170 has moved.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOPIC = /^top_[a-z0-9]+$/;
const FAMILY_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const MIGRATION_ACTOR = 'script:migrate-model-families';

interface RawModelRecord {
  key: string;
  kind: 'model' | 'client';
  family?: string | null;
  families?: string[];
  verifiedFamilies?: string[];
  pendingFamilies?: unknown;
  version: number;
  updatedAt: number;
  updatedBy: string;
  updatedByModel: string | null;
  measured?: unknown;
  lines?: { strengths?: unknown[]; cautions?: unknown[]; review?: unknown[] };
  meta?: string;
  summary?: string;
  detail?: string;
  [extra: string]: unknown;
}

interface RawProfilesBook {
  schemaVersion?: number;
  updatedAt?: number;
  models?: RawModelRecord[];
  clients?: unknown[];
  [extra: string]: unknown;
}

export interface MigratedModelEntry {
  key: string;
  family: string;
  version: number;
}

export interface TopicMigrationSummary {
  topicId: string;
  profilesFile: string;
  migrated: MigratedModelEntry[];
  cleaned: string[];
  unchanged: string[];
}

export interface MigrateModelFamiliesResult {
  topics: TopicMigrationSummary[];
  migratedCount: number;
  cleanedCount: number;
  backup?: string;
}

function updateDetailHeader(detail: string | undefined, key: string, families: readonly string[], version: number, now: number): string | undefined {
  if (typeof detail !== 'string' || !detail.length) return detail;
  const header = [
    `模型 \`${key}\``,
    families.length ? `系列：${families.join(' + ')}` : '',
    `v${version}`,
    `更新于 ${new Date(now).toLocaleString()}`,
  ].filter(Boolean).join(' · ');
  const nl = detail.indexOf('\n');
  return nl < 0 ? header : `${header}${detail.slice(nl)}`;
}

function normalizeTagList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().toLowerCase();
    if (tag) tags.push(tag);
  }
  return [...new Set(tags)].sort();
}

function atomicWrite(file: string, content: string): void {
  const temp = `${file}.migrating`;
  writeFileSync(temp, content);
  renameSync(temp, file);
}

/** Preview what would change, and with `apply` persist the migration with backups. Returns undefined when nothing needs migration. */
export function migrateModelFamilies(
  home: string,
  topicsDir = join(home, 'topics'),
  { apply = false, now = Date.now() }: { apply?: boolean; now?: number } = {},
): MigrateModelFamiliesResult | undefined {
  if (!existsSync(topicsDir)) return undefined;
  const topicIds = readdirSync(topicsDir)
    .filter((name) => TOPIC.test(name) && lstatSync(join(topicsDir, name)).isDirectory())
    .sort();

  const plans: {
    topicId: string;
    profilesFile: string;
    historyFile: string;
    nextBook: RawProfilesBook;
    historyEntries: Record<string, unknown>[];
    summary: TopicMigrationSummary;
  }[] = [];

  for (const topicId of topicIds) {
    const profilesFile = join(topicsDir, topicId, 'data', 'profiles.json');
    if (!lstatSync(profilesFile, { throwIfNoEntry: false })?.isFile()) continue;

    const book = JSON.parse(readFileSync(profilesFile, 'utf8')) as RawProfilesBook;
    if (!Array.isArray(book.models)) continue;

    const migrated: MigratedModelEntry[] = [];
    const cleaned: string[] = [];
    const unchanged: string[] = [];
    const historyEntries: Record<string, unknown>[] = [];
    let topicChanged = false;

    const nextModels = book.models.map((record) => {
      if (!record || typeof record !== 'object' || record.kind !== 'model') return record;

      const hasLegacyField = Object.prototype.hasOwnProperty.call(record, 'family');
      const rawLegacy = typeof record.family === 'string' ? record.family.trim().toLowerCase() : '';
      const existingVerified = normalizeTagList(record.verifiedFamilies);

      if (rawLegacy && !existingVerified.length) {
        if (!FAMILY_TAG_RE.test(rawLegacy)) {
          throw new Error(`Invalid legacy family tag on model "${record.key}": ${JSON.stringify(record.family)}`);
        }
        const nextVersion = (typeof record.version === 'number' && Number.isFinite(record.version) ? record.version : 0) + 1;
        const families = [rawLegacy];
        const lines = record.lines ?? { strengths: [], cautions: [], review: [] };
        const rest = { ...record };
        delete rest.family;

        const nextRecord: RawModelRecord = {
          ...rest,
          families,
          verifiedFamilies: [...families],
          version: nextVersion,
          updatedAt: now,
          updatedBy: MIGRATION_ACTOR,
          updatedByModel: null,
          meta: `v${nextVersion} · ${new Date(now).toLocaleDateString()}`,
          ...(typeof record.summary === 'string'
            ? { summary: record.summary.startsWith(`${rawLegacy} · `) ? record.summary : `${rawLegacy} · ${record.summary}` }
            : {}),
          ...(typeof record.detail === 'string'
            ? { detail: updateDetailHeader(record.detail, record.key, families, nextVersion, now) }
            : {}),
        };

        historyEntries.push({
          key: record.key,
          kind: 'model',
          version: nextVersion,
          at: now,
          by: MIGRATION_ACTOR,
          byModel: null,
          lines,
          families,
          verifiedFamilies: [...families],
        });
        migrated.push({ key: record.key, family: rawLegacy, version: nextVersion });
        topicChanged = true;
        return nextRecord;
      }

      if (hasLegacyField || !Array.isArray(record.families)) {
        const rest = { ...record };
        delete rest.family;
        const nextRecord: RawModelRecord = {
          ...rest,
          families: Array.isArray(record.families) ? normalizeTagList(record.families) : [...existingVerified],
        };
        cleaned.push(record.key);
        topicChanged = true;
        return nextRecord;
      }

      unchanged.push(record.key);
      return record;
    });

    if (!topicChanged) continue;

    plans.push({
      topicId,
      profilesFile,
      historyFile: join(topicsDir, topicId, 'data', 'profiles.history.jsonl'),
      nextBook: { ...book, updatedAt: now, models: nextModels },
      historyEntries,
      summary: { topicId, profilesFile, migrated, cleaned, unchanged },
    });
  }

  if (!plans.length) return undefined;

  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const backup = join(home, 'backups', `model-families-migration-${stamp}`);

  if (apply) {
    mkdirSync(backup, { recursive: true });
    for (const plan of plans) {
      const backupProfiles = join(backup, 'topics', relative(topicsDir, plan.profilesFile));
      mkdirSync(dirname(backupProfiles), { recursive: true });
      copyFileSync(plan.profilesFile, backupProfiles);

      if (plan.historyEntries.length && existsSync(plan.historyFile)) {
        const backupHistory = join(backup, 'topics', relative(topicsDir, plan.historyFile));
        mkdirSync(dirname(backupHistory), { recursive: true });
        copyFileSync(plan.historyFile, backupHistory);
      }

      atomicWrite(plan.profilesFile, JSON.stringify(plan.nextBook, null, 2));

      if (plan.historyEntries.length) {
        const existing = existsSync(plan.historyFile) ? readFileSync(plan.historyFile, 'utf8') : '';
        const prefix = existing.length && !existing.endsWith('\n') ? `${existing}\n` : existing;
        const appended = `${plan.historyEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
        atomicWrite(plan.historyFile, `${prefix}${appended}`);
      }
    }
  }

  const topics = plans.map((plan) => plan.summary);
  const migratedCount = topics.reduce((sum, item) => sum + item.migrated.length, 0);
  const cleanedCount = topics.reduce((sum, item) => sum + item.cleaned.length, 0);
  return { topics, migratedCount, cleanedCount, ...(apply ? { backup } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const [home, topics, ...rest] = args.filter((arg) => arg !== '--apply');
  if (!home || rest.length) {
    throw new Error('Usage: node scripts/migrate-model-families.ts HOME [TOPICS] [--apply]');
  }
  const result = migrateModelFamilies(resolve(home), topics ? resolve(topics) : undefined, { apply });
  console.log(result ? JSON.stringify(result, null, 2) : 'Nothing to migrate: no legacy family fields found.');
  if (result && !apply) console.log('Preview only. Stop the host (or disable model-profiles) and repeat with --apply.');
}
