import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { WatchedFailure, WatchFailure } from '@hostlet/adapter-kit';

/** How long a turn's own record may trail its `end_turn` before the turn is taken as it was reported. */
const RECORD_WAIT_MS = 1000;
const RECORD_POLL_MS = 50;

/** `<KIMI_CODE_HOME>`, or `~/.kimi-code` as Kimi resolves it, for the variables its process was started with over the host's. */
export function kimiHome(started: NodeJS.ProcessEnv): string {
  const env = { ...process.env, ...started };
  return env.KIMI_CODE_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.kimi-code');
}

type TurnEnded = { type: 'turn.ended'; agentId?: unknown; reason?: unknown; error?: { message?: unknown } };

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
 * error and nothing on stderr. Its session record keeps the error in its own words (for a limit, which window is
 * spent): the turn's `turn.ended` in `<home>/sessions/<workspace>/<session>/agents/main/wire.jsonl`. The turn fails
 * with those words as they are. That line is written after `end_turn` is answered (measured 7-13 ms later), so the
 * check waits for it.
 */
export function watchKimiFailure(wait = RECORD_WAIT_MS): WatchFailure {
  const wires = new Map<string, string>();
  return (sessionId, env) => {
    const home = kimiHome(env);
    const key = join(home, sessionId);
    const locate = () => {
      const found = wires.get(key) ?? wireOf(home, sessionId);
      if (found) wires.set(key, found);
      return found;
    };
    const offset = sizeOf(locate());
    return async (): Promise<WatchedFailure | undefined> => {
      const wire = locate();
      if (!wire) return;
      let ended = lastEnded(wire, offset);
      for (let waited = 0; !ended && waited < wait; waited += RECORD_POLL_MS) {
        await pause(RECORD_POLL_MS);
        ended = lastEnded(wire, offset);
      }
      if (ended?.reason !== 'failed') return;
      return typeof ended.error?.message === 'string' && ended.error.message ? ended.error.message : 'Kimi 本轮执行失败';
    };
  };
}
