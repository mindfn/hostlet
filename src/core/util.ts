import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspect } from 'node:util';

/** Ids sort by creation time, so a list ordered by id is a list ordered by time. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function writeJson(file: string, value: unknown): string {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return text;
}

let writeLog: ((line: string) => void) | undefined;
const quiet = process.env.HOSTLET_LOG === 'silent';

export function setLogWriter(write: (line: string) => void): () => void {
  writeLog = write;
  return () => { if (writeLog === write) writeLog = undefined; };
}

/** `terminal: false` keeps the line in the host log only, for a failure whose short form the caller prints itself. */
export function log(scope: string, message: string, extra?: unknown, options?: { terminal?: boolean }): void {
  const line = `${new Date().toISOString()} [${scope}] ${message}${extra === undefined ? '' : ` ${format(extra)}`}`;
  if (!quiet && options?.terminal !== false) console.log(line);
  try {
    writeLog?.(`${line}\n`);
  } catch (error) {
    console.error(`[storage] 写入宿主日志失败：${errorText(error)}`);
  }
}

function format(extra: unknown): string {
  // With a cause, Node's inspect prints both stacks and copes with cycles; the cause's own inspect hooks are not run.
  if (extra instanceof Error) return extra.cause === undefined ? extra.stack ?? extra.message : inspect(extra, { customInspect: false, depth: 4 });
  return typeof extra === 'string' ? extra : JSON.stringify(extra);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
