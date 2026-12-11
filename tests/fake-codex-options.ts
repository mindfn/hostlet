import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [stateFile, traceFile, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile!, 'utf8'));
const keyed = args.includes('model_provider="hostlet"');
const threadId = 'fixture-codex-thread';
const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id: number, result: object) => send({ id, result });
const model = (id: string, efforts: string[], properties: object = {}) => ({
  id, model: id, displayName: id, description: '', isDefault: false, hidden: false,
  defaultReasoningEffort: efforts[0],
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })),
  serviceTiers: [], defaultServiceTier: null, ...properties,
});
const tier = (id: string, name: string) => ({ id, name, description: '' });

if (args[0] === 'debug') {
  send({ models: [
    { slug: 'native', context_window: 500000, max_context_window: 872000 },
    { slug: 'configured-alias', context_window: 272000 },
  ] });
} else createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      if (state.recordAnalytics) {
        const analyticsDisabled = args.some((arg, index) => arg === '-c' && args[index + 1] === 'analytics.enabled=false');
        const overrides = args.filter((_, index) => args[index - 1] === '-c');
        appendFileSync(traceFile!, JSON.stringify({ method, analyticsDisabled, overrides }) + '\n');
      }
      reply(id, {});
      break;
    case 'config/read':
      if (state.failConfig) send({ id, error: { code: -32601, message: 'config/read unavailable' } });
      else reply(id, { config: { model: state.model ?? null, model_context_window: state.configuredWindow ?? null, mcp_servers: state.mcpServers ?? {} } });
      break;
    case 'model/list':
      if (state.failCatalog) send({ id, error: { code: -32603, message: 'model catalog unavailable' } });
      else if (keyed) reply(id, { data: [model('gateway-known', ['medium'], { serviceTiers: [tier('gateway-turbo', 'Turbo')] })] });
      else if (params.cursor === 'next') reply(id, { data: [
        model('configured', ['max'], { model: 'configured-alias', hidden: true, defaultServiceTier: 'catalog-default' }),
        model('standard-only', [], { defaultReasoningEffort: 'none' }),
      ] });
      else reply(id, {
        data: [model('native', ['low', 'high', 'ultra'], { isDefault: true, serviceTiers: [tier('priority', 'Fast'), tier('ultrafast', 'Ultrafast')] })],
        nextCursor: 'next',
      });
      break;
    case 'thread/list':
      appendFileSync(traceFile!, JSON.stringify({ method, params }) + '\n');
      reply(id, state.threadPages?.[params.cursor ?? 'first'] ?? { data: [], nextCursor: null });
      break;
    case 'thread/inject_items':
      appendFileSync(traceFile!, JSON.stringify({ method, params }) + '\n');
      if (state.rejectInstructions) send({ id, error: { code: -32603, message: 'fixture rejected the instructions' } });
      else reply(id, {});
      break;
    case 'thread/start':
    case 'thread/resume':
    case 'turn/start': {
      const { threadId: resumeId, model, effort, serviceTier } = params;
      // Thread settings that turn off desktop-control servers are traced on their own.
      const settings = Object.entries(params.config ?? {});
      const desktop = Object.fromEntries(settings.filter(([name]) => name.startsWith('mcp_servers.')));
      const rest = settings.filter(([name]) => !name.startsWith('mcp_servers.'));
      const config = rest.length ? Object.fromEntries(rest) : undefined;
      const contextWindow = args.find((arg) => arg.startsWith('model_context_window='));
      appendFileSync(traceFile!, JSON.stringify({ method, keyed, threadId: resumeId, model, config, effort, serviceTier, contextWindow, ...(state.recordDesktop && method !== 'turn/start' ? { desktop } : {}) }) + '\n');
      if (method === 'turn/start') {
        const failed = state.turnError ? { id: 'fixture-codex-turn', status: 'failed', error: state.turnError } : undefined;
        const turn = failed ?? { id: 'fixture-codex-turn', status: 'completed' };
        reply(id, { turn: { id: turn.id, status: failed ? 'inProgress' : turn.status } });
        if (failed) {
          send({ method: 'turn/completed', params: { threadId, turn: failed } });
          break;
        }
        send({ method: 'thread/tokenUsage/updated', params: {
          threadId, tokenUsage: { last: { inputTokens: 100, totalTokens: 100 }, modelContextWindow: state.usageWindow },
        } });
        send({ method: 'thread/tokenUsage/updated', params: {
          threadId, tokenUsage: { last: { inputTokens: 120, totalTokens: 120 } },
        } });
        send({ method: 'item/completed', params: {
          threadId, turnId: turn.id, item: { id: 'fixture-codex-msg', type: 'agentMessage', phase: 'final_answer', text: 'ok' },
        } });
        send({ method: 'turn/completed', params: { threadId, turn } });
      } else {
        reply(id, { thread: { id: threadId }, model: model ?? 'native' });
      }
      break;
    }
    default:
      send({ id, error: { code: -32601, message: `no ${method}` } });
  }
});
