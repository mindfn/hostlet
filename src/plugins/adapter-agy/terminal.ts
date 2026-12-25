import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AcpRpcError, WatchedFailure } from '@hostlet/adapter-kit';
import { TurnFailureError } from 'hostlet/sdk';
import type { Adapter, Instance, InstanceContext, InstanceEvent } from 'hostlet/sdk';

const executorReport = /^E\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ errorreport\.go:\d+\] (agent executor error: .+|failed to construct executor(?:: .+)?)$/;
const oauthReady = /^I\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ server_oauth\.go:\d+\] OAuth: authenticated successfully\b/m;
const experimentsReport = /^E\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ errorreport\.go:\d+\] (Failed to poll ListExperiments: (.+))$/gm;
const experimentsRequest = /^Post "https?:\/\/[^"\r\n]+\/v1internal:listExperiments(?:\?[^"\r\n]*)?": /;
const modelsAdvertised = /^I\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ session_handlers\.go:\d+\] Advertising available models to client: [^\r\n]*\bcount=[1-9]\d*\b/m;
const modelsPollReport = /^E\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ errorreport\.go:\d+\] (Failed to poll FetchAvailableModels: (.+))$/gm;
const modelConfigReport = /^E\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ server\.go:\d+\] (failed to get model config: (.+))$/gm;
const modelsRequest = /^Post "https?:\/\/[^"\r\n]+\/v1internal:(?:fetchAvailableModels|loadCodeAssist)(?:\?[^"\r\n]*)?": /;
const loadCodeAssistPrefix = /^failed to get load code assist response: /;
const transientServerStatus = /^(?:[A-Z_]+ \(code 5\d\d\)|HTTP 5\d\d)(?:[: ]|$)/;
const transientTimeout = /^context deadline exceeded(?:[: ]|$)/;
const modelStateExecutorFailure = /^failed to construct executor: (?:plan model not specified\b|unknown model key\b)/;
const inlineMediaBudgetExceeded = /^(?:agent executor error:\s+(?:[^"'`{},\r\n]+:\s+)*)?mediaresolve:\s*request inline media budget exceeded(?:[:\s]|$)/i;
const dataDirectory = /^I\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ launcher\.go:\d+\] ACP app data directory: (.+) \(cliDir=.*\)$/;
const sessionUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const errorMessageStep = 17;
const logTailBytes = 64 * 1024;

export const AGY_INLINE_MEDIA_BUDGET_ERROR =
  'Gemini 当前会话累计图片/视频超过 24 MiB 内联媒体上限，原会话无法继续；若单轮附带的媒体本身超限，请先压缩、抽帧或拆分后再试。';

export function isAgyInlineMediaBudgetError(text: string | undefined): boolean {
  return typeof text === 'string' && inlineMediaBudgetExceeded.test(text);
}

function rpcTextCandidates(data: Record<string, unknown>, error?: AcpRpcError): string[] {
  const nested = data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : undefined;
  return [error?.message, data.message, data.details, data.error, nested?.message, nested?.details]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

/** ACP JSON-RPC errors that render the current agy session unresumable. */
export function agySessionFailure(data: Record<string, unknown>, error?: AcpRpcError): boolean {
  return rpcTextCandidates(data, error).some((text) => isAgyInlineMediaBudgetError(text));
}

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

function readLogTail(path: string, offset: number): string {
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

function postOAuthLog(privateLog: string): string | undefined {
  const log = readLogTail(privateLog, 0);
  const auth = oauthReady.exec(log);
  if (!auth) return;
  return log.slice(auth.index + auth[0].length);
}

function isTransientPollDetail(detail: string, request: RegExp): boolean {
  return request.test(detail) || transientServerStatus.test(detail) || transientTimeout.test(detail);
}

/** Only the instance's own post-login discovery request can justify restarting before the first prompt. */
export function agyExperimentsFailure(privateLog: string): string | undefined {
  const afterAuth = postOAuthLog(privateLog);
  if (!afterAuth) return;
  const report = [...afterAuth.matchAll(experimentsReport)].at(-1);
  if (!report) return;
  // Match the request, explicit 5xx status, or context deadline, never the diagnostic text that follows.
  if (isTransientPollDetail(report[2]!, experimentsRequest)) return report[1];
}

/**
 * When `fetchAvailableModels` or `loadCodeAssist` fails transiently during startup, `agy` still succeeds
 * `session/new` / `session/load` with an empty model catalog, causing the first prompt to fail immediately
 * with `unknown model key` / `plan model not specified`. Detect that before dispatch unless models were
 * subsequently advertised to the client.
 */
export function agyModelsFailure(privateLog: string): string | undefined {
  const afterAuth = postOAuthLog(privateLog);
  if (!afterAuth || modelsAdvertised.test(afterAuth)) return;
  for (const pattern of [modelsPollReport, modelConfigReport]) {
    const report = [...afterAuth.matchAll(pattern)].at(-1);
    if (!report) continue;
    const cause = report[2]!.replace(loadCodeAssistPrefix, '');
    if (isTransientPollDetail(cause, modelsRequest)) return report[1];
  }
}

/** Combined startup readiness check before the first prompt: always verify models, plus experiments when MCP is present. */
export function agyStartupFailure(privateLog: string, options: { checkExperiments?: boolean } = {}): string | undefined {
  const models = agyModelsFailure(privateLog);
  if (models) return models;
  if (options.checkExperiments !== false) return agyExperimentsFailure(privateLog);
}

function findSessionDatabase(log: string, sessionId: string): string | undefined {
  if (!sessionUuid.test(sessionId)) return;
  const paths = new Set<string>();
  for (const line of readLogTail(log, 0).split(/[\r\n\0]+/)) {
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
  return readLogTail(path, offset).split(/\r?\n/).map((line) => executorReport.exec(line)?.[1]).findLast(Boolean);
}

/**
 * Executor failures caused by missing or stale in-process model state (`plan model not specified` or
 * `unknown model key ...`). On agy 1.6.1, once upstream recovers, the same live process can self-heal
 * immediately after a `fetchAvailableModels` failure or after ~10s following a `loadCodeAssist` failure;
 * recycling the instance process as a fallback still avoids waiting on that negative cache and ensures
 * the next retry re-runs startup readiness checks and `session/set_config_option` while preserving the
 * saved session ID.
 */
export function needsAgyInstanceRestart(report: string | undefined): boolean {
  return typeof report === 'string' && modelStateExecutorFailure.test(report);
}

/**
 * Stop only the live `agy` process after a model-state executor failure fallback.
 * Never clears or seals the topic session so subsequent retries resume the exact same session ID.
 */
export function withAgyExecutorRecovery(
  adapter: Adapter,
  stopInstance: (scope: { topicId: string; memberId: string }, reason: string) => Promise<unknown> | void,
): Adapter {
  return {
    ...adapter,
    open(ctx: InstanceContext): Instance {
      let stopped = false;
      const inner = adapter.open({
        ...ctx,
        emit(event: InstanceEvent) {
          if (event.type === 'exit') {
            stopped = true;
            ctx.emit(event);
            return;
          }
          if (event.type === 'turn_end' && event.outcome === 'failed' && event.failure === 'session') {
            ctx.emit({ ...event, error: AGY_INLINE_MEDIA_BUDGET_ERROR });
            return;
          }
          const restart = event.type === 'turn_end'
            && event.outcome === 'failed'
            && needsAgyInstanceRestart(event.error);
          ctx.emit(event);
          if (restart && !stopped) {
            stopped = true;
            const logStopError = (error: unknown) => {
              ctx.log(`could not recycle unhealthy agy instance: ${error instanceof Error ? error.message : String(error)}`);
            };
            try {
              void Promise.resolve(
                stopInstance({ topicId: ctx.topicId, memberId: ctx.member.id }, 'Gemini 模型状态未就绪，回收实例以待原会话续接'),
              ).catch(logStopError);
            } catch (error) {
              logStopError(error);
            }
          }
        },
      });
      return {
        get pid() {
          return inner.pid;
        },
        start: (input) => inner.start(input).catch((error) => {
          if (error instanceof TurnFailureError && error.failure === 'session') {
            throw new TurnFailureError('session', new Error(AGY_INLINE_MEDIA_BUDGET_ERROR, { cause: error }), error.sessionId);
          }
          throw error;
        }),
        send: (input) => inner.send(input),
        ...(inner.append ? { append: (input) => inner.append!(input) } : {}),
        interrupt: () => inner.interrupt(),
        answer: (askId, optionId) => inner.answer(askId, optionId),
        stop: (opts) => {
          stopped = true;
          return inner.stop(opts);
        },
      };
    },
  };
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
      if (isAgyInlineMediaBudgetError(report)) {
        return { error: AGY_INLINE_MEDIA_BUDGET_ERROR, failure: 'session' };
      }
      return report ?? 'Gemini 本轮执行失败';
    };
  };
}
