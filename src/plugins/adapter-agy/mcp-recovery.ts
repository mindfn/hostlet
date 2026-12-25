import { setTimeout as wait } from 'node:timers/promises';
import type { Instance, InstanceContext, StartInput } from 'hostlet/sdk';

/** Spaced startup retry delays before dispatching the first prompt (initial attempt + 3 retries). */
export const AGY_STARTUP_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

interface AgyAttempt {
  instance: Instance;
  startupFailure(input: StartInput): string | undefined;
}

/** Let a cached MCP startup failure reopen once, while terminal model failures keep their normal retry policy. */
export function takeAgyMcpStartupRetry(
  state: { reopened: boolean },
  terminalFailure: string | undefined,
  mcpFailure: string | undefined,
): string | undefined {
  if (terminalFailure) return terminalFailure;
  if (!mcpFailure || state.reopened) return;
  state.reopened = true;
  return mcpFailure;
}

export function openAgyWithMcpRecovery(
  ctx: InstanceContext,
  open: () => AgyAttempt,
  retryDelaysMs: readonly number[] = AGY_STARTUP_RETRY_DELAYS_MS,
): Instance {
  let attempt = open();
  let stopping = false;
  let backoff: AbortController | undefined;

  return {
    get pid() { return attempt.instance.pid; },
    async start(input) {
      let sessionId = await attempt.instance.start(input);
      let error = stopping ? undefined : attempt.startupFailure(input);
      if (!error) return sessionId;

      for (const [index, delayMs] of retryDelaysMs.entries()) {
        // Repeat the original session/new or session/load before any prompt has been sent.
        ctx.log(`Gemini 启动配置未就绪，${delayMs / 1000} 秒后重新拉起实例（第 ${index + 1}/${retryDelaysMs.length} 次重试）：${error}`);
        await attempt.instance.stop({ force: false });
        if (stopping) return sessionId;

        if (delayMs > 0) {
          const controller = new AbortController();
          backoff = controller;
          try {
            await wait(delayMs, undefined, { signal: controller.signal });
          } catch {
            if (stopping) return sessionId;
          } finally {
            if (backoff === controller) backoff = undefined;
          }
        }
        if (stopping) return sessionId;

        attempt = open();
        sessionId = await attempt.instance.start(input);
        error = stopping ? undefined : attempt.startupFailure(input);
        if (!error) return sessionId;
      }

      throw new Error(error);
    },
    send: (input) => attempt.instance.send(input),
    ...(attempt.instance.append ? { append: (input) => attempt.instance.append!(input) } : {}),
    interrupt: () => attempt.instance.interrupt(),
    answer: (askId, optionId) => attempt.instance.answer(askId, optionId),
    stop(opts) {
      stopping = true;
      backoff?.abort();
      return attempt.instance.stop(opts);
    },
  };
}
