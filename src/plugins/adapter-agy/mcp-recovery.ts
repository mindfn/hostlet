import { TurnFailureError, type Instance, type InstanceContext } from 'hostlet/sdk';

interface AgyAttempt {
  instance: Instance;
  experimentsUnavailable(): boolean;
}

export function openAgyWithMcpRecovery(ctx: InstanceContext, open: () => AgyAttempt): Instance {
  let attempt = open();
  let stopping = false;

  return {
    get pid() { return attempt.instance.pid; },
    async start(input) {
      const sessionId = await attempt.instance.start(input);
      if (stopping || !input.mcpServers.length || !attempt.experimentsUnavailable()) return sessionId;

      // Repeat the original session/new or session/load before any prompt has been sent.
      ctx.log('Gemini 工具发现配置未能加载，重新拉起实例');
      await attempt.instance.stop({ force: false });
      if (stopping) return sessionId;

      attempt = open();
      const restarted = await attempt.instance.start(input);
      if (!stopping && attempt.experimentsUnavailable()) {
        throw new TurnFailureError('provider', new Error('Gemini 未能加载工具发现配置，可重试本轮'));
      }
      return restarted;
    },
    send: (input) => attempt.instance.send(input),
    ...(attempt.instance.append ? { append: (input) => attempt.instance.append!(input) } : {}),
    interrupt: () => attempt.instance.interrupt(),
    answer: (askId, optionId) => attempt.instance.answer(askId, optionId),
    stop(opts) {
      stopping = true;
      return attempt.instance.stop(opts);
    },
  };
}
