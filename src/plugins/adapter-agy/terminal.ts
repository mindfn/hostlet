import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { upstreamStatus } from '@hostlet/adapter-kit';
import type { WatchedFailure } from '@hostlet/adapter-kit';
import type { TurnFailure } from 'hostlet/sdk';

const executorReport = /^E\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ errorreport\.go:\d+\] (agent executor error: .+|failed to construct executor(?:: .+)?)$/;
const transportError = /^agent executor error:(?: generating and executing:)? transport error \(([^,)]+),\s*HTTP (\d{3})\):/;
const dataDirectory = /^I\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ launcher\.go:\d+\] ACP app data directory: (.+) \(cliDir=.*\)$/;
const sessionUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const errorMessageStep = 17;
const logTailBytes = 64 * 1024;

export function configuredLog(args: string[]): string | undefined {
  let path: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    const flag = /^--(?:log-file|cli_log_file)(?:=(.*))?$/.exec(args[i]!);
    if (flag) path = flag[1] ?? args[++i] ?? '';
  }
  return path;
}

function logSize(path: string): number | undefined {
  try {
    const info = statSync(path);
    if (info.isFile()) return info.size;
  } catch {
    // The client's file may be unavailable.
  }
}

function readTurnLog(path: string, offset: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    const size = info.size;
    if (!info.isFile() || size <= offset) return '';
    const start = Math.max(offset, size - logTailBytes);
    const buffer = Buffer.alloc(size - start);
    const count = readSync(fd, buffer, 0, buffer.length, start);
    const tail = buffer.subarray(0, count).toString();
    if (start === offset) return tail;
    const newline = tail.indexOf('\n');
    return newline === -1 ? '' : tail.slice(newline + 1);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findSessionDatabase(log: string, sessionId: string): string | undefined {
  if (!sessionUuid.test(sessionId)) return;
  const paths = new Set<string>();
  for (const line of readTurnLog(log, 0).split(/[\r\n\0]+/)) {
    const dir = dataDirectory.exec(line)?.[1];
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, 'conversations', `${sessionId}.db`);
    try {
      if (statSync(file).isFile()) paths.add(realpathSync(file));
    } catch {
      // A shared log can also name another client's data directory.
    }
  }
  if (paths.size === 1) return paths.values().next().value;
}

type Step = { idx: number; step_type: number };

function lastStep(file: string): Step | null | undefined {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare('SELECT idx, step_type FROM steps ORDER BY idx DESC LIMIT 1').get() as Step | undefined) ?? null;
    } finally {
      db.close();
    }
  } catch {
    // The optional client store may be unavailable or have a different format.
  }
}

function loggedFailure(path: string, offset: number | undefined): string | undefined {
  if (offset === undefined) return;
  return readTurnLog(path, offset).split(/\r?\n/).map((line) => executorReport.exec(line)?.[1]).findLast(Boolean);
}

const resetsIn = /\bResets in\s+(?:(?<d>\d+)d)?(?:(?<h>\d+)h)?(?:(?<m>\d+)m)?(?:(?<s>\d+)s)?\b/i;

/** Parse the structured resource-exhausted report's own reset duration. */
export function parseAgyRetryAt(report: string, now = Date.now()): number | undefined {
  const transport = transportError.exec(report);
  if (!transport || transport[1] !== 'ResourceExhausted') return undefined;
  const match = resetsIn.exec(report);
  if (!match?.groups) return undefined;
  const parts = ['d', 'h', 'm', 's'].map((key) => Number(match.groups![key] ?? 0));
  if (parts.every((part) => part === 0)) return undefined;
  const [d, h, m, s] = parts as [number, number, number, number];
  const ms = (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
  return ms > 0 ? now + ms : undefined;
}

export function classifyAgyFailure(report: string): TurnFailure | undefined {
  if (/^failed to construct executor(?::|$)/.test(report)) return 'provider';
  const transport = transportError.exec(report);
  if (!transport) return;
  const [, status, http] = transport;
  if (status === 'Unauthenticated' || status === 'PermissionDenied' || status === 'ResourceExhausted') return 'account';
  if (status === 'Unavailable' || status === 'Internal') return 'provider';
  const fallback = upstreamStatus(Number(http));
  return fallback === 'account' || fallback === 'provider' ? fallback : undefined;
}

/** Only a new terminal error step confirms failure. An instance's own log can then explain it. */
export function watchAgyFailure(log: string, privateLog: boolean) {
  let database: string | undefined;
  return (sessionId: string) => {
    const file = database ??= findSessionDatabase(log, sessionId);
    if (!file) return;
    const before = lastStep(file);
    if (before === undefined) return;
    const offset = privateLog ? logSize(log) : undefined;
    return (): WatchedFailure | undefined => {
      const after = lastStep(file);
      if (after?.step_type !== errorMessageStep || after.idx <= (before?.idx ?? -1)) return;
      const report = loggedFailure(log, offset);
      if (!report) return 'Gemini 本轮执行失败';
      const failure = classifyAgyFailure(report);
      const retryAt = failure === 'account' ? parseAgyRetryAt(report) : undefined;
      return failure ? { error: report, failure, ...(retryAt !== undefined ? { retryAt } : {}) } : report;
    };
  };
}
