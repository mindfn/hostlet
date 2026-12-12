import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { upstreamStatus, type WatchedFailure, type WatchFailure } from '@hostlet/adapter-kit';
import type { QuotaWindow, TurnFailure } from 'hostlet/sdk';

/** How long a turn's own record may trail its `end_turn` before the turn is taken as it was reported. */
const RECORD_WAIT_MS = 1000;
const RECORD_POLL_MS = 50;

/** `<KIMI_CODE_HOME>`, or `~/.kimi-code` as Kimi resolves it, for the environment its process is started with. */
export function kimiHome(env: NodeJS.ProcessEnv): string {
  return env.KIMI_CODE_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.kimi-code');
}

type KimiError = { code?: unknown; name?: unknown; message?: unknown; details?: { statusCode?: unknown }; cause?: KimiError };
type TurnEnded = { type: 'turn.ended'; agentId?: unknown; reason?: unknown; error?: KimiError };

/** A failed turn's record, as Kimi 2.8.1 writes it (`code`, `name`, `details.statusCode`, and the error it wraps in `cause`). */
export function kimiFailure(error: KimiError | undefined): TurnFailure | undefined {
  for (let at = error; at; at = at.cause) {
    if (at.name === 'APIProviderQuotaExhaustedError' || at.details?.statusCode === 429 || at.code === 'provider.auth_error') return 'account';
    if (at.code === 'provider.connection_error' || at.name === 'OAuthConnectionError') return 'network';
    const status = upstreamStatus(at.details?.statusCode);
    if (status) return status;
  }
}

/** The latest reset among the windows that are used up. */
export function exhaustedUntil(windows: readonly QuotaWindow[], now = Date.now()): number | undefined {
  const resets = windows.flatMap((window) =>
    (window.usedPercent ?? 0) >= 100 && window.resetsAt !== undefined && window.resetsAt > now ? [window.resetsAt] : []);
  return resets.length ? Math.max(...resets) : undefined;
}

function wireOf(home: string, sessionId: string): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId) || sessionId.startsWith('.')) return;
  const root = join(home, 'sessions');
  let workspaces: string[];
  try {
    workspaces = readdirSync(root);
  } catch {
    return;
  }
  for (const workspace of workspaces) {
    const file = join(root, workspace, sessionId, 'agents', 'main', 'wire.jsonl');
    if (existsSync(file)) return file;
  }
}

const sizeOf = (file: string | undefined) => {
  if (!file) return 0;
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** Complete lines appended since `offset`. */
function linesFrom(file: string, offset: number): string[] {
  const fd = openSync(file, 'r');
  try {
    const length = fstatSync(fd).size - offset;
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    const text = buffer.toString('utf8', 0, read);
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n');
  } finally {
    closeSync(fd);
  }
}

function lastEnded(file: string, offset: number): TurnEnded | undefined {
  let found: TurnEnded | undefined;
  for (const line of linesFrom(file, offset)) {
    if (!line.includes('"turn.ended"')) continue;
    try {
      const record = JSON.parse(line) as TurnEnded;
      if (record.type === 'turn.ended' && record.agentId === 'main') found = record;
    } catch {}
  }
  return found;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Kimi 2.8.1 reports a turn that failed upstream (a spent quota among them) as a plain `end_turn` over ACP, with no
 * error and nothing on stderr. Its session record keeps the error: the turn's `turn.ended` in
 * `<home>/sessions/<workspace>/<session>/agents/main/wire.jsonl`. `resetAt` finds when a spent account can go again.
 */
export function watchKimiFailure(home: string, resetAt: () => Promise<number | undefined>, wait = RECORD_WAIT_MS): WatchFailure {
  const wires = new Map<string, string>();
  const locate = (sessionId: string) => {
    const found = wires.get(sessionId) ?? wireOf(home, sessionId);
    if (found) wires.set(sessionId, found);
    return found;
  };
  return (sessionId) => {
    const offset = sizeOf(locate(sessionId));
    return async (): Promise<WatchedFailure | undefined> => {
      const wire = locate(sessionId);
      if (!wire) return;
      let ended = lastEnded(wire, offset);
      for (let waited = 0; !ended && waited < wait; waited += RECORD_POLL_MS) {
        await pause(RECORD_POLL_MS);
        ended = lastEnded(wire, offset);
      }
      if (ended?.reason !== 'failed') return;
      const error = typeof ended.error?.message === 'string' && ended.error.message ? ended.error.message : 'Kimi 本轮执行失败';
      const failure = kimiFailure(ended.error);
      if (!failure) return error;
      const retryAt = failure === 'account' ? await resetAt().catch(() => undefined) : undefined;
      return { error, failure, ...(retryAt !== undefined ? { retryAt } : {}) };
    };
  };
}
