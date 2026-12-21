import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { newId, removePathSync, renamePathSync } from 'hostlet/sdk';
import type { JobStart, Message } from 'hostlet/sdk';

export interface JobRecord extends JobStart {
  startedBy?: string;
  originMessageId?: string;
  visibility?: Message['visibility'];
  checkEvery?: number;
  timeout?: number;
  checkTaskId?: string;
  service?: true;
  watch?: true;
  readyTimeout?: number;
  readyAt?: number;
  endedAt?: number;
  code?: number | null;
  signal?: string | null;
  stopped?: boolean;
  timedOut?: true;
  messageId?: string;
  error?: string;
}

const historyTime = (row: JobRecord) => row.endedAt ?? row.startedAt;

/** The JSONL file owns the data. Its latest rows and their ordering are reused across pages. */
export class JobHistory {
  readonly file: string;
  private latest = new Map<string, JobRecord>();
  private sorted?: JobRecord[];
  private ready?: Promise<this>;

  constructor(file: string) { this.file = file; }

  load(): Promise<this> {
    return this.ready ??= this.read().catch((error) => {
      this.ready = undefined;
      throw error;
    });
  }

  private async read(): Promise<this> {
    const rows = new Map<string, JobRecord>();
    const file = await open(this.file, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file) {
      try {
        // Let finally await the native close before Windows can rename over the journal.
        for await (const line of file.readLines({ autoClose: false })) {
          if (!line) continue;
          const row = JSON.parse(line) as JobRecord;
          rows.set(row.id, row);
        }
      } finally {
        await file.close();
      }
    }
    // Appends while an existing file is being streamed take precedence over its snapshot.
    for (const [id, row] of this.latest) rows.set(id, row);
    this.latest = rows;
    return this;
  }

  append(row: JobRecord): void {
    appendFileSync(this.file, JSON.stringify(row) + '\n');
    this.latest.set(row.id, row);
    this.sorted = undefined;
  }

  get(id: string) { return this.latest.get(id); }

  private newest(): JobRecord[] {
    return this.sorted ??= [...this.latest.values()].sort((a, b) =>
      historyTime(b) - historyTime(a) || b.id.localeCompare(a.id, 'en'));
  }

  page(topicId: string, limit: number, before: string | undefined, running: ReadonlyMap<string, unknown>): JobRecord[] {
    const rows = this.newest();
    const start = before === undefined ? 0 : rows.findIndex((row) => row.id === before && row.topicId === topicId) + 1;
    if (before !== undefined && (start === 0 || running.has(before))) return [];
    const page: JobRecord[] = [];
    for (let i = start; i < rows.length && page.length < limit; i++) {
      const row = rows[i]!;
      if (row.topicId === topicId && !running.has(row.id)) page.push(row);
    }
    return page;
  }

  prune(days: number, maxJobs: number, isOpen: (id: string) => boolean): string[] {
    const rows = this.newest(), oldest = rows.at(-1), cutoff = Date.now() - days * 86_400_000;
    if (!oldest || ((!maxJobs || rows.length <= maxJobs) && (!days || historyTime(oldest) > cutoff))) return [];
    let count = 0;
    const keep: JobRecord[] = [];
    const removed: string[] = [];
    for (const row of rows) {
      if (isOpen(row.id)) { keep.push(row); continue; }
      if (days && historyTime(row) <= cutoff) { removed.push(row.id); continue; }
      if (!maxJobs || ++count <= maxJobs) keep.push(row);
      else removed.push(row.id);
    }
    if (!removed.length) return [];
    // Write and rename in one event-loop turn. An append cannot land between the snapshot and replacement.
    const temporary = this.file + '.' + newId('tmp');
    try {
      writeFileSync(temporary, keep.map((row) => JSON.stringify(row) + '\n').join(''), { flag: 'wx', mode: statSync(this.file).mode & 0o777 });
      renamePathSync(temporary, this.file);
    } finally {
      removePathSync(temporary, { force: true });
    }
    this.latest = new Map(keep.map((row) => [row.id, row]));
    this.sorted = keep;
    return removed;
  }
}
