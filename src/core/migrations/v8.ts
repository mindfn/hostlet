/* Version 8: retire topic `pinned` in favor of explicit sibling order. Pure file steps only. */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataRoots, FileChanges, Step } from '../migrations.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const isDirectory = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const names = (dir: string) => isDirectory(dir) ? readdirSync(dir).sort() : [];

function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

function cleanTreeLog(file: string): { next: string; cleaned: number; dropped: number } | undefined {
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const out: string[] = [];
  let cleaned = 0;
  let dropped = 0;
  for (const line of lines) {
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (!isData(parsed)) {
      out.push(line);
      continue;
    }
    const before = isData(parsed.before) ? parsed.before : undefined;
    const after = isData(parsed.after) ? parsed.after : undefined;
    const hadBefore = !!before && Object.hasOwn(before, 'pinned');
    const hadAfter = !!after && Object.hasOwn(after, 'pinned');
    if (!hadBefore && !hadAfter) {
      out.push(line);
      continue;
    }
    const nextBefore = before ? Object.fromEntries(Object.entries(before).filter(([k]) => k !== 'pinned')) : before;
    const nextAfter = after ? Object.fromEntries(Object.entries(after).filter(([k]) => k !== 'pinned')) : after;
    const affected = Array.isArray(parsed.affected) ? parsed.affected : undefined;
    const emptyBefore = !nextBefore || Object.keys(nextBefore).length === 0;
    const emptyAfter = !nextAfter || Object.keys(nextAfter).length === 0;
    if (emptyBefore && emptyAfter && !affected?.length) {
      dropped += 1;
      continue;
    }
    cleaned += 1;
    out.push(JSON.stringify({ ...parsed, ...(nextBefore !== undefined ? { before: nextBefore } : {}), ...(nextAfter !== undefined ? { after: nextAfter } : {}) }));
  }
  if (!cleaned && !dropped) return undefined;
  return { next: out.length ? `${out.join('\n')}\n` : '', cleaned, dropped };
}

/**
 * Topic pinning is retired in favor of direct tree drag ordering (`order`). Strip `pinned` from topic.json and
 * tree-log.jsonl (preserving other fields on mixed log entries, dropping pin-only log entries).
 */
const removeTopicPinned: Step = ({ topicsDir }: DataRoots) => {
  const updates: { file: string; next: Data }[] = [];
  for (const id of names(topicsDir)) {
    const file = join(topicsDir, id, 'topic.json');
    const topic = document(file);
    if (!isData(topic) || !Object.hasOwn(topic, 'pinned')) continue;
    const { pinned: _, ...next } = topic;
    updates.push({ file, next });
  }
  const logFile = join(topicsDir, 'tree-log.jsonl');
  const logUpdate = cleanTreeLog(logFile);
  if (!updates.length && !logUpdate) return;
  const parts: string[] = [];
  if (updates.length) parts.push(`移除 ${updates.length} 个主题的旧 pinned 字段`);
  if (logUpdate) parts.push(`清理 tree-log.jsonl 中的旧 pinned 记录（保留混合 ${logUpdate.cleaned} 条、丢弃纯置顶 ${logUpdate.dropped} 条）`);
  return {
    what: parts.join('，'),
    files(files: FileChanges) {
      for (const { file, next } of updates) files.write(file, jsonText(next));
      if (logUpdate) files.write(logFile, logUpdate.next);
    },
  };
};

export const steps: readonly Step[] = [removeTopicPinned];
