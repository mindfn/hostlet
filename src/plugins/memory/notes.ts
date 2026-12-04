import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HttpError, log, newId } from 'hostlet/sdk';
import type { MemoryNote, MemoryService, NotePatch } from 'hostlet/sdk';

const ROLL_BYTES = 4 * 1024 * 1024;
type NoteLine = Omit<MemoryNote, 'topicId'>;

interface NoteFile {
  path: string;
  latest: Map<string, MemoryNote>;
  bytes: number;
  snapshotBytes: number;
}

function parse(text: string, topicId: string | null): MemoryNote[] {
  return text.split('\n').filter(Boolean).map((line) => ({ ...JSON.parse(line) as NoteLine, topicId }));
}

function row({ topicId: _scope, ...note }: MemoryNote): string {
  return JSON.stringify(note) + '\n';
}

function noteText(text: string): string {
  const body = text.trim();
  if (!body) throw new HttpError(400, '笔记不能为空');
  return body;
}

function replace(path: string, write: (temp: string) => void): void {
  const temp = join(dirname(path), `.notes-${randomUUID()}.tmp`);
  try {
    write(temp);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function archives(path: string): string[] {
  const dir = dirname(path);
  return readdirSync(dir).filter((name) => /^notes\.archive-.+\.jsonl$/.test(name)).map((name) => join(dir, name));
}

/** The public, versioned note record. The in-memory index reads the active file once per scope. */
export class NoteStore {
  private readonly pathOf: (topicId: string | null) => string;
  private readonly rollBytes: number;
  private readonly files = new Map<string | null, NoteFile>();
  private readonly byId = new Map<string, MemoryNote>();

  constructor(pathOf: (topicId: string | null) => string, rollBytes = ROLL_BYTES) {
    this.pathOf = pathOf;
    this.rollBytes = rollBytes;
  }

  private file(topicId: string | null): NoteFile {
    const loaded = this.files.get(topicId);
    if (loaded) return loaded;
    const path = this.pathOf(topicId);
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const file = { path, latest: new Map<string, MemoryNote>(), bytes: Buffer.byteLength(text), snapshotBytes: 0 };
    for (const note of parse(text, topicId)) this.remember(file, note);
    this.files.set(topicId, file);
    return file;
  }

  private remember(file: NoteFile, note: MemoryNote): void {
    const previous = file.latest.get(note.id);
    if (previous) file.snapshotBytes -= Buffer.byteLength(row(previous));
    file.snapshotBytes += Buffer.byteLength(row(note));
    file.latest.set(note.id, note);
    this.byId.set(note.id, note);
  }

  forTopic(topicId: string | null): Iterable<MemoryNote> {
    return this.file(topicId).latest.values();
  }

  dropTopic(topicId: string): void {
    const loaded = this.files.get(topicId);
    if (!loaded) return;
    for (const id of loaded.latest.keys()) this.byId.delete(id);
    this.files.delete(topicId);
  }

  get(id: string): MemoryNote | undefined {
    return this.byId.get(id);
  }

  history(note: MemoryNote): MemoryNote[] {
    const file = this.file(note.topicId);
    const versions = new Map<number, MemoryNote>();
    for (const segment of [...archives(file.path), file.path]) {
      for (const entry of parse(readFileSync(segment, 'utf8'), note.topicId)) {
        if (entry.id === note.id) versions.set(entry.version, entry);
      }
    }
    return [...versions.values()].sort((a, b) => a.version - b.version);
  }

  add(input: Parameters<MemoryService['saveNote']>[0]): MemoryNote {
    const now = Date.now();
    const note: MemoryNote = { ...input, text: noteText(input.text), id: newId('note'), at: now, updatedAt: now, version: 1, state: 'active', tags: input.tags ?? [] };
    this.append(note);
    return note;
  }

  update(current: MemoryNote, patch: NotePatch): { conflict: boolean; note: MemoryNote } {
    const { baseVersion, text, ...rawFields } = patch;
    if (baseVersion !== undefined && baseVersion !== current.version) return { conflict: true, note: current };
    const fields = Object.fromEntries(Object.entries(rawFields).filter(([, value]) => value !== undefined));
    const candidate = { ...current, ...fields, text: text === undefined ? current.text : noteText(text) };
    if (isDeepStrictEqual(candidate, current)) return { conflict: false, note: current };
    const note = { ...candidate, updatedAt: Date.now(), version: current.version + 1 };
    this.append(note);
    return { conflict: false, note };
  }

  private append(note: MemoryNote): void {
    const text = row(note);
    const file = this.file(note.topicId);
    appendFileSync(file.path, text);
    file.bytes += Buffer.byteLength(text);
    this.remember(file, note);
    const overhead = file.bytes - file.snapshotBytes;
    // A snapshot with more than 4 MB of current notes can only reclaim space from obsolete versions.
    if (file.bytes < this.rollBytes || overhead <= 0 || (file.snapshotBytes >= this.rollBytes && overhead < this.rollBytes)) return;
    try {
      const archive = join(dirname(file.path), `notes.archive-${Date.now()}-${randomUUID()}.jsonl`);
      // Install the archive first. If interrupted, the active log is still readable and history deduplicates versions.
      replace(archive, (temp) => copyFileSync(file.path, temp));
      replace(file.path, (temp) => writeFileSync(temp, [...file.latest.values()].map(row).join('')));
      file.bytes = file.snapshotBytes;
    } catch (error) {
      // The note was already committed. The next append can retry the compaction.
      log('memory', `could not roll ${file.path}`, error);
    }
  }

  forget(note: MemoryNote): void {
    const file = this.file(note.topicId);
    for (const segment of [...archives(file.path), file.path]) {
      const text = readFileSync(segment, 'utf8');
      const rows = text.split('\n');
      const kept = rows.filter((line) => !line || (JSON.parse(line) as NoteLine).id !== note.id);
      if (kept.length === rows.length) continue;
      const next = kept.join('\n');
      replace(segment, (temp) => writeFileSync(temp, next));
      if (segment === file.path) file.bytes = Buffer.byteLength(next);
    }
    file.latest.delete(note.id);
    file.snapshotBytes -= Buffer.byteLength(row(note));
    this.byId.delete(note.id);
  }
}
