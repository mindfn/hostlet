import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { independentConfirmationCount } from './rules.ts';
import type { HistoryEntry, MeasuredStats, Observation, ProfileLine, ProfileRecord, ProfilesBook, WakeupState } from './types.ts';

export const OBSERVATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS observations (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    model TEXT,
    client TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS observations_source ON observations(source);
  CREATE INDEX IF NOT EXISTS observations_at ON observations(at);
`;

export function openObservationsDb(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(OBSERVATIONS_SCHEMA);
  return db;
}

export function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

export function appendJsonl(path: string, entry: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  const rows: T[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try { rows.push(JSON.parse(line) as T); }
    catch { /* skip corrupted trailing line */ }
  }
  return rows;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (minutes < 60) return rem ? `${minutes}m${rem}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin ? `${hours}h${remMin}m` : `${hours}h`;
}

export function formatMeasuredLines(stats: MeasuredStats, kind: 'model' | 'client'): string[] {
  const lines: string[] = [];
  if (stats.turns) {
    const t = stats.turns;
    const failParts = Object.entries(t.failuresByClass)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cls, count]) => `${cls} ${count}`);
    const failText = t.failed ? `失败 ${t.failed}${failParts.length ? `（${failParts.join(' / ')}）` : ''}` : '失败 0';
    const extra = [
      `完成 ${t.completed}`,
      failText,
      ...(t.canceled ? [`取消 ${t.canceled}`] : []),
      `原位重试 ${t.inPlaceRetries}`,
      `平均耗时 ${formatDuration(t.avgDurationMs)}`,
      ...(kind === 'client' && t.modelMismatches ? [`模型不符 ${t.modelMismatches}`] : []),
    ];
    lines.push(`- 回合：${extra.join(' / ')}`);
  }
  if (stats.review) {
    const r = stats.review;
    lines.push(`- 复核：交单 ${r.submitted} 个提交，首次复核即通过 ${r.firstPassApproved}，复核人重跑全量测试通过 ${r.reviewerTestsPassed}`);
  }
  if (stats.plans) {
    const p = stats.plans;
    const parts = [
      `被转派 ${p.reassigned}`,
      `放弃 ${p.dropped}`,
      ...(p.waitCount ? [`卡点平均停留 ${formatDuration(p.avgWaitMs)}（${p.waitCount} 次）`] : []),
    ];
    lines.push(`- 承接：${parts.join(' / ')}`);
  }
  return lines;
}

function formatSectionLines(items: readonly ProfileLine[], domainLabel: (id: string) => string): string[] {
  return items.map((line) => {
    const tags = [
      line.role ? `[${line.role}]` : '',
      line.domain ? `[${domainLabel(line.domain)}]` : '',
      line.selfDescribed ? '[自述]' : '',
      line.reason && !line.selfDescribed ? `[${line.reason}]` : '',
    ].filter(Boolean).join('');
    const refs = line.evidence.length ? `（证据：${line.evidence.join('、')}）` : '';
    return `- ${tags ? `${tags} ` : ''}${line.text}${refs}`;
  });
}

function formatCardLines(items: readonly ProfileLine[], domainLabel: (id: string) => string): string[] {
  return items.map((line) => {
    const tags = [
      line.domain ? domainLabel(line.domain) : '',
      line.selfDescribed ? '自述' : '',
      line.reason && !line.selfDescribed ? line.reason : '',
    ].filter(Boolean).join(' · ');
    const refs = line.evidence.length ? `证据 ${line.evidence.length} 条` : '';
    const note = [tags, refs].filter(Boolean).join(' · ');
    return `- ${line.text}${note ? `（${note}）` : ''}`;
  });
}

/** The page card body: measured stats, then 擅长 and 注意 with evidence counts instead of IDs. */
export function renderProfileCard(
  record: Pick<ProfileRecord, 'kind' | 'measured' | 'lines'>,
  domainLabel: (id: string) => string,
): string {
  const parts: string[] = [];
  const measuredLines = formatMeasuredLines(record.measured, record.kind);
  if (measuredLines.length) parts.push(measuredLines.join('\n'));
  if (record.lines.strengths.length) parts.push(`**擅长**\n${formatCardLines(record.lines.strengths, domainLabel).join('\n')}`);
  if (record.lines.cautions.length) parts.push(`**注意**\n${formatCardLines(record.lines.cautions, domainLabel).join('\n')}`);
  if (!record.lines.strengths.length && !record.lines.cautions.length) parts.push('_暂无经跨系列确认的结论_');
  return parts.join('\n\n');
}

/** 待复核 lines for the row's own expand area, one Markdown line each. */
export function renderProfilePending(record: Pick<ProfileRecord, 'lines'>, domainLabel: (id: string) => string): { text: string }[] {
  return formatCardLines(record.lines.review, domainLabel).map((text) => ({ text: text.replace(/^- /, '') }));
}

/** Row title: the key, family and how many 待复核 lines the row folds away. */
export function renderProfileCaption(record: Pick<ProfileRecord, 'key' | 'families' | 'pendingFamilies' | 'version' | 'lines'>): string {
  return [
    record.key,
    record.families?.length ? record.families.join(' + ') : record.pendingFamilies ? `系列待确认（${record.pendingFamilies.families.join(' + ')}）` : '',
    `v${record.version}`,
    record.lines.review.length ? `待复核 ${record.lines.review.length} 条` : '',
  ].filter(Boolean).join(' · ');
}

export function renderProfileDetail(
  record: Pick<ProfileRecord, 'key' | 'kind' | 'families' | 'pendingFamilies' | 'version' | 'updatedAt' | 'updatedBy' | 'measured' | 'lines'>,
  domainLabel: (id: string) => string,
  bootstrapped = true,
): string {
  const parts: string[] = [];
  const header = [
    record.kind === 'model' ? `模型 \`${record.key}\`` : `客户端 \`${record.key}\``,
    record.families?.length ? `系列：${record.families.join(' + ')}` : '',
    record.pendingFamilies
      ? `待确认系列：${record.pendingFamilies.families.join(' + ')}（已确认 ${independentConfirmationCount(record.pendingFamilies.confirmers, bootstrapped)}/2）`
      : '',
    `v${record.version}`,
    `更新于 ${new Date(record.updatedAt).toLocaleString()}`,
  ].filter(Boolean).join(' · ');
  parts.push(header);

  const measuredLines = formatMeasuredLines(record.measured, record.kind);
  if (measuredLines.length) {
    parts.push(`### 实测（近 ${record.measured.windowDays} 天）\n${measuredLines.join('\n')}`);
  } else {
    parts.push(`### 实测（近 ${record.measured.windowDays} 天）\n暂无统计数据`);
  }

  if (record.lines.strengths.length) {
    parts.push(`### 擅长\n${formatSectionLines(record.lines.strengths, domainLabel).join('\n')}`);
  }
  if (record.lines.cautions.length) {
    parts.push(`### 注意\n${formatSectionLines(record.lines.cautions, domainLabel).join('\n')}`);
  }
  if (record.lines.review.length) {
    parts.push(`### 待复核\n${formatSectionLines(record.lines.review, domainLabel).join('\n')}`);
  }
  if (!record.lines.strengths.length && !record.lines.cautions.length && !record.lines.review.length) {
    parts.push('_尚无文字结论_');
  }
  return parts.join('\n\n');
}

export function renderProfileSummary(record: Pick<ProfileRecord, 'kind' | 'families' | 'pendingFamilies' | 'measured' | 'lines'>): string {
  const bits: string[] = [];
  if (record.families?.length) bits.push(record.families.join(' + '));
  else if (record.pendingFamilies) bits.push(`系列待确认（${record.pendingFamilies.families.join(' + ')}）`);
  if (record.measured.turns) bits.push(`近14天回合 ${record.measured.turns.completed}/${record.measured.turns.total}`);
  if (record.kind === 'client' && record.measured.turns?.modelMismatches) {
    bits.push(`模型不符 ${record.measured.turns.modelMismatches}`);
  }
  bits.push(`擅长 ${record.lines.strengths.length} · 注意 ${record.lines.cautions.length} · 待复核 ${record.lines.review.length}`);
  return bits.join(' · ');
}

export function renderProfileMeta(record: Pick<ProfileRecord, 'version' | 'updatedAt'>): string {
  return `v${record.version} · ${new Date(record.updatedAt).toLocaleDateString()}`;
}

export const DEFAULT_VIEW_JSON = {
  version: 1,
  title: '模型画像',
  panel: 'chat',
  data: {
    profiles: { file: 'data/profiles.json' },
  },
  blocks: [
    {
      type: 'text',
      variant: 'meta',
      text: '按实际模型 ID 与客户端分别维护，结论基于跨系列判断证据并自动过期',
    },
    {
      type: 'stats',
      from: '$.data.profiles.stats',
    },
    {
      type: 'section',
      id: 'models',
      title: '模型画像',
      blocks: [
        {
          type: 'empty',
          when: '$.data.profiles.noModels',
          text: '还没有模型画像。随着回合与跨系列观察积累，画像会自动生成。',
        },
        {
          type: 'list',
          id: 'modelsRows',
          from: '$.data.profiles.models',
          expand: 'many',
          row: {
            layout: 'two',
            key: '@key',
            title: '@caption',
            more: [{ type: 'markdown', text: '@card' }],
            expand: [{ type: 'each', from: '@pending', itemKey: '@text', blocks: [{ type: 'markdown', text: '@text' }] }],
          },
        },
      ],
    },
    {
      type: 'section',
      id: 'clients',
      title: '客户端画像',
      blocks: [
        {
          type: 'empty',
          when: '$.data.profiles.noClients',
          text: '还没有客户端画像。',
        },
        {
          type: 'list',
          id: 'clientsRows',
          from: '$.data.profiles.clients',
          expand: 'many',
          row: {
            layout: 'two',
            key: '@key',
            title: '@caption',
            more: [{ type: 'markdown', text: '@card' }],
            expand: [{ type: 'each', from: '@pending', itemKey: '@text', blocks: [{ type: 'markdown', text: '@text' }] }],
          },
        },
      ],
    },
  ],
};

export class ProfilesStore {
  readonly profilesPath: string;
  readonly historyPath: string;
  readonly memberObsPath: string;
  readonly viewPath: string;
  readonly observationsPath: string;
  readonly wakeupPath: string;
  private obsDb: DatabaseSync | null = null;
  private upsertObsStmt: StatementSync | null = null;
  private deleteObsStmt: StatementSync | null = null;

  constructor(topicDir: string, dataDir: string) {
    this.profilesPath = join(topicDir, 'data', 'profiles.json');
    this.historyPath = join(topicDir, 'data', 'profiles.history.jsonl');
    this.memberObsPath = join(topicDir, 'data', 'member-observations.jsonl');
    this.viewPath = join(topicDir, 'view.json');
    this.observationsPath = join(dataDir, 'observations.sqlite');
    this.wakeupPath = join(dataDir, 'wakeup.json');
  }

  private ensureObsDb(): DatabaseSync {
    if (this.obsDb) {
      if (existsSync(this.observationsPath)) return this.obsDb;
      this.close();
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${this.observationsPath}${suffix}`;
        if (existsSync(sidecar)) {
          try { unlinkSync(sidecar); } catch { /* ignore */ }
        }
      }
    }
    const db = openObservationsDb(this.observationsPath);
    this.obsDb = db;
    this.upsertObsStmt = db.prepare(`
      INSERT INTO observations (id, source, at, model, client, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        at = excluded.at,
        model = excluded.model,
        client = excluded.client,
        data = excluded.data
    `);
    this.deleteObsStmt = db.prepare('DELETE FROM observations WHERE id = ?');
    return db;
  }

  close(): void {
    this.upsertObsStmt = null;
    this.deleteObsStmt = null;
    if (this.obsDb) {
      try { this.obsDb.close(); }
      finally { this.obsDb = null; }
    }
  }

  ensureView(): void {
    if (!existsSync(this.viewPath)) {
      atomicWrite(this.viewPath, `${JSON.stringify(DEFAULT_VIEW_JSON, null, 2)}\n`);
    }
  }

  readBook(sources: Record<string, boolean>): ProfilesBook {
    if (existsSync(this.profilesPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.profilesPath, 'utf8')) as Partial<ProfilesBook>;
        const models = Array.isArray(parsed.models) ? parsed.models : [];
        const clients = Array.isArray(parsed.clients) ? parsed.clients : [];
        return {
          schemaVersion: 1,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
          sources: { ...sources, ...(parsed.sources ?? {}) },
          stats: Array.isArray(parsed.stats) ? parsed.stats : [],
          noModels: models.length === 0,
          noClients: clients.length === 0,
          models,
          clients,
        };
      } catch {
        // Fall through to fresh book if unreadable.
      }
    }
    return { schemaVersion: 1, updatedAt: Date.now(), sources, stats: [], noModels: true, noClients: true, models: [], clients: [] };
  }

  saveBook(book: ProfilesBook, observationCount: number): void {
    const activeSources = Object.entries(book.sources).filter(([, on]) => on).map(([name]) => name);
    book.updatedAt = Date.now();
    book.noModels = book.models.length === 0;
    book.noClients = book.clients.length === 0;
    book.stats = [
      { l: '模型画像', v: book.models.length },
      { l: '客户端画像', v: book.clients.length },
      { l: '观察索引', v: observationCount },
      { l: '可用来源', v: `${activeSources.length}/${Object.keys(book.sources).length}` },
    ];
    book.models.sort((a, b) => a.key.localeCompare(b.key));
    book.clients.sort((a, b) => a.key.localeCompare(b.key));
    atomicWrite(this.profilesPath, `${JSON.stringify(book, null, 2)}\n`);
  }

  appendHistory(entry: HistoryEntry): void {
    appendJsonl(this.historyPath, entry);
  }

  readHistory(): HistoryEntry[] {
    return readJsonl<HistoryEntry>(this.historyPath);
  }

  appendMemberObservation(obs: Observation): void {
    appendJsonl(this.memberObsPath, obs);
  }

  readMemberObservations(): Observation[] {
    return readJsonl<Observation>(this.memberObsPath);
  }

  readObservationsIndex(): Map<string, Observation> {
    if (!existsSync(this.observationsPath)) return new Map();
    try {
      const db = this.ensureObsDb();
      const rows = db.prepare('SELECT data FROM observations ORDER BY at ASC, id ASC').all() as { data: string }[];
      const map = new Map<string, Observation>();
      for (const row of rows) {
        try {
          const obs = JSON.parse(row.data) as Observation;
          if (obs && typeof obs.id === 'string') map.set(obs.id, obs);
        } catch {
          /* skip corrupted row */
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  applyObservationDelta(upserts: readonly Observation[], deletes: readonly string[] = []): void {
    if (!upserts.length && !deletes.length) return;
    const db = this.ensureObsDb();
    db.exec('BEGIN');
    try {
      for (const obs of upserts) {
        this.upsertObsStmt!.run(obs.id, obs.source, obs.at, obs.model ?? null, obs.client ?? null, JSON.stringify(obs));
      }
      for (const id of deletes) {
        this.deleteObsStmt!.run(id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  replaceAllObservations(map: ReadonlyMap<string, Observation>): void {
    const db = this.ensureObsDb();
    const sorted = [...map.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM observations');
      for (const obs of sorted) {
        this.upsertObsStmt!.run(obs.id, obs.source, obs.at, obs.model ?? null, obs.client ?? null, JSON.stringify(obs));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  readWakeupState(): WakeupState {
    if (existsSync(this.wakeupPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.wakeupPath, 'utf8')) as Partial<WakeupState>;
        return {
          models: parsed.models && typeof parsed.models === 'object' ? parsed.models : {},
          memberLastWokeAt: parsed.memberLastWokeAt && typeof parsed.memberLastWokeAt === 'object' ? parsed.memberLastWokeAt : {},
        };
      } catch {
        // Fall through
      }
    }
    return { models: {}, memberLastWokeAt: {} };
  }

  saveWakeupState(state: WakeupState): void {
    atomicWrite(this.wakeupPath, `${JSON.stringify(state, null, 2)}\n`);
  }
}
