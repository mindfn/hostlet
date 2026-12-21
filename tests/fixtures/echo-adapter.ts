import { configuredContextWindow, contextWindowOption, keyedModel, keyedOptions } from '@hostlet/adapter-kit';
import type { Adapter, ApiKey, Instance, InstanceContext, Plugin, TurnInput } from 'hostlet/sdk';

/**
 * A member that needs no CLI and spends no tokens: it streams back what it was given. For trying the host and
 * for tests. Lines of the input that start with `!` are commands:
 *   !say <text>   reply with <text>. `(at)` in it stands for `@`: `!say (at)other hello` makes the member address someone,
 *                 without the person who writes the command naming that member (a person names whoever they write `@` to)
 *   !slow <ms>    take this long between chunks
 *   !tool         run a pretend tool call first
 *   !ask          ask for permission first and wait for the answer; a rejection ends the turn as failed
 *   !fail         end the turn as failed
 *   !where        reply with the directory it was started in
 *   !context <used> <size>   report this much of the context window used
 *   !key          reply with the protocol, endpoint, model and context window the instance was started with (never the key)
 */
function open(ctx: InstanceContext): Instance {
  let session = '';
  let cwd = '';
  let key: (ApiKey & { model: string; contextWindow?: number }) | undefined;
  let turn: { id: string; timer?: NodeJS.Timeout; extra: string[]; resume?: (optionId: string) => void } | undefined;
  const end = (outcome: 'completed' | 'failed' | 'canceled', error?: string) => {
    if (!turn) return;
    clearInterval(turn.timer);
    const id = turn.id;
    turn = undefined;
    ctx.emit({ type: 'turn_end', turn: id, outcome, ...(error ? { error } : {}) });
  };
  const run = (input: TurnInput) => {
    const current: NonNullable<typeof turn> = { id: input.turnId, extra: [] };
    turn = current;
    // Above a line of dashes, and inside the trailing no-reply background section, is context; it answers what is for it now.
    const fresh = input.text.split(/\n---\n/).pop()!.split(/\n\n\[(?:旁观背景|Background)/)[0]!.trim();
    const commands = fresh.split(/\r?\n/).filter((line) => line.startsWith('!'));
    const arg = (name: string) => commands.find((c) => c.startsWith(`!${name}`))?.slice(name.length + 1).trim();
    const pace = Number(arg('slow') ?? 15);
    const reply = arg('say')?.replaceAll('(at)', '@') ?? (arg('where') !== undefined ? cwd : undefined) ?? (arg('key') !== undefined ? (key ? `${key.protocol} ${key.endpoint ?? '通常的地址'} ${key.model} ${key.contextWindow ?? '默认'}` : '（没有密钥）') : undefined) ?? `${ctx.member.name} 收到：${fresh.split(/\r?\n/).filter((l) => !l.startsWith('!')).join(' ').slice(0, 200)}`;
    const steps: (() => void)[] = [];
    if (arg('tool') !== undefined) {
      steps.push(() => ctx.emit({ type: 'tool', turn: current.id, id: 't1', phase: 'start', name: 'echo.tool', input: 'ls' }));
      steps.push(() => ctx.emit({ type: 'tool', turn: current.id, id: 't1', phase: 'end', output: 'a.txt\nb.txt' }));
    }
    for (const chunk of reply.match(/[\s\S]{1,6}/g) ?? []) steps.push(() => ctx.emit({ type: 'text', turn: current.id, delta: chunk }));
    steps.push(() => {
      if (current.extra.length) ctx.emit({ type: 'text', turn: current.id, delta: `\n（追加：${current.extra.join('；')}）` });
      const [used, size] = (arg('context') ?? '').split(/\s+/).map(Number);
      ctx.emit({ type: 'usage', turn: current.id, usage: { inputTokens: input.text.length, outputTokens: reply.length, ...(used && size ? { contextUsed: used, contextSize: size } : {}) } });
      end(arg('fail') !== undefined ? 'failed' : 'completed', arg('fail') !== undefined ? '按要求失败' : undefined);
    });
    const play = () => {
      let index = 0;
      current.timer = setInterval(() => steps[index++]!(), pace);
    };
    if (arg('ask') === undefined) return play();
    current.resume = (optionId) => (optionId === 'yes' ? play() : end('failed', '被拒绝'));
    ctx.emit({
      type: 'ask', turn: current.id, askId: 'a1', title: 'echo.tool',
      details: { fields: [{ label: '目标', value: 'build' }], code: { label: '命令', text: 'rm -rf build' } },
      options: [{ id: 'yes', label: '允许', kind: 'allow_once' }, { id: 'no', label: '拒绝', kind: 'reject_once' }],
    });
  };
  return {
    async start(input) {
      session = input.sessionId ?? `echo-${Date.now()}`;
      cwd = input.cwd;
      key = input.key ? {
        ...input.key, model: keyedModel(input.options, ctx.member.name),
        contextWindow: configuredContextWindow(input.options),
      } : undefined;
      return session;
    },
    send: run,
    async append(input) {
      if (!turn) throw new Error('no turn is running');
      turn.extra.push(input.text.slice(0, 80));
    },
    async interrupt() {
      end('canceled');
    },
    answer(_askId, optionId) {
      const resume = turn?.resume;
      if (turn) delete turn.resume;
      resume?.(optionId);
    },
    async stop() {
      end('canceled', '实例被停止');
    },
  };
}

export const echoAdapter: Adapter = {
  title: '回声（不调用模型，用来试用和测试）',
  memberTemplate: { name: 'Echo', color: { primary: '#5B6B7A' }, avatarPath: '/avatars/echo.svg', options: { handoffAt: 0.85 } },
  detect: async () => ({ installed: true }),
  append: true,
  protocols: ['openai', 'openai-responses', 'anthropic', 'gemini'],
  optionFields: [
    { key: 'model', label: '模型', kind: 'string', default: '' },
    contextWindowOption(true),
  ],
  options: async (_fresh, key) => key ? keyedOptions(key, contextWindowOption(true)) : [],
  applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
  open,
};

export const echoAdapterPlugin: Plugin = {
  name: 'adapter-echo',
  title: '回声',
  about: '不调用模型的成员，原样回话，用来试用和测试。',
  group: '客户端',
  caution: '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。',
  start(ctx) {
    ctx.implement('adapter', { name: 'echo', adapter: echoAdapter });
  },
};

export default echoAdapterPlugin;
