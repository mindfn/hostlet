import { createInterface } from 'node:readline';

const client = process.argv[2]!;
const sessionId = `fixture-${client}`;
let resumed = false;
let firstPrompt: number | undefined;
let codexTurns = 0;
let replayed = false;
type Counts = { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number; totalTokens: number };
const sum = (a: Counts, b: Counts) => Object.fromEntries(Object.keys(a).map((key) => [key, a[key as keyof Counts] + b[key as keyof Counts]])) as Counts;
const first: Counts = { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 };
const second: Counts = { inputTokens: 300, cachedInputTokens: 250, outputTokens: 7, reasoningOutputTokens: 0, totalTokens: 307 };
const other: Counts = { inputTokens: 9_000, cachedInputTokens: 0, outputTokens: 900, reasoningOutputTokens: 0, totalTokens: 9_900 };
const history: Counts = { inputTokens: 50_000, cachedInputTokens: 40_000, outputTokens: 500, reasoningOutputTokens: 0, totalTokens: 50_500 };
let codexTotal: Counts = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id: number, result: object) => send({ id, result });
const notify = (method: string, params: object) => send({ method, params });
const update = (sessionUpdate: string, fields: object) =>
  notify('session/update', { sessionId, update: { sessionUpdate, ...fields } });
const usage = (fields: object) => update('usage_update', fields);
const said = () => update('agent_message_chunk', { content: { type: 'text', text: 'Fixture reply' } });
const end = (id: number, fields?: object) => reply(id, { stopReason: 'end_turn', ...(fields ? { usage: fields } : {}) });

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      return;
    case 'session/new':
      reply(id, { sessionId });
      return;
    case 'session/load':
      resumed = true;
      usage({ inputTokens: 3, cachedReadTokens: 7, cachedWriteTokens: 5, used: 42, size: 2000 });
      reply(id, {});
      return;
    case 'session/prompt':
      if (client === 'devin' && firstPrompt === undefined) {
        firstPrompt = id;
        usage({ _meta: { 'cognition.ai/inputTokens': 100, 'cognition.ai/cachedReadTokens': 80 } });
        return;
      }
      said();
      if (resumed || client === 'kimi') {
        usage({ used: 0, size: 2000 });
        end(id, {});
      } else if (client === 'agy') {
        usage({ cachedReadTokens: 6612742 });
        usage({ inputTokens: 358157, used: 1200 });
        usage({ inputTokens: 358157, cachedReadTokens: 6612742 });
        usage({ size: 2000 });
        end(id, { inputTokens: 358157, outputTokens: 20, thoughtTokens: 15, cachedWriteTokens: 0, totalTokens: 6970919 });
      } else if (client === 'opencode') {
        end(id, { inputTokens: 21301, cachedReadTokens: 1792, outputTokens: 50, thoughtTokens: 120, totalTokens: 23263 });
      } else if (client === 'thought') {
        const batch = params.prompt[0].text.split(/\n\n\[(?:旁观背景|Background)/)[0].trimEnd();
        if (batch.endsWith('!thought-only')) {
          end(id, { inputTokens: 10, outputTokens: 0, thoughtTokens: 60 });
        } else if (batch.endsWith('!thought-zero')) {
          end(id, { inputTokens: 10, outputTokens: 0, thoughtTokens: 0 });
        } else if (batch.endsWith('!thought-absent')) {
          end(id, { inputTokens: 10, outputTokens: 30 });
        } else if (batch.endsWith('!thought-meta')) {
          end(id, { inputTokens: 10, outputTokens: 5, _meta: { 'cognition.ai/thoughtTokens': 35 } });
        } else if (batch.endsWith('!thought-meta-zero')) {
          end(id, { inputTokens: 10, outputTokens: 5, thoughtTokens: 0, _meta: { 'cognition.ai/thoughtTokens': 35 } });
        } else {
          usage({ thoughtTokens: 40 });
          end(id, { inputTokens: 100, outputTokens: 25, thoughtTokens: 80, totalTokens: 205 });
        }
      } else if (client === 'thought-supersede') {
        if (firstPrompt === undefined) {
          firstPrompt = id;
          usage({ inputTokens: 100, outputTokens: 10, thoughtTokens: 30 });
          return;
        }
        const previous = firstPrompt;
        firstPrompt = undefined;
        end(previous, { inputTokens: 100, outputTokens: 10, thoughtTokens: 30, totalTokens: 140 });
        setTimeout(() => end(id, { inputTokens: 200, outputTokens: 20, thoughtTokens: 50, totalTokens: 270 }), 20);
      } else if (client === 'devin') {
        const snapshot = { inputTokens: 100, cachedReadTokens: 80, cachedWriteTokens: 5, outputTokens: 20, totalTokens: 120 };
        end(id, snapshot);
        end(firstPrompt!, snapshot);
        firstPrompt = undefined;
      } else if (client === 'metadata') {
        const batch = params.prompt[0].text.split(/\n\n\[(?:旁观背景|Background)/)[0];
        const zero = batch.trimEnd().endsWith('!standard-zero');
        usage({
          used: 42, size: 2000, ...(zero ? { inputTokens: 0, cachedReadTokens: 0 } : {}),
          _meta: { 'cognition.ai/inputTokens': 100, 'cognition.ai/cachedReadTokens': 80 },
        });
        end(id, {
          totalTokens: zero ? 0 : 120, ...(zero ? { outputTokens: 0, cachedWriteTokens: 0 } : {}),
          _meta: { 'cognition.ai/outputTokens': 20, 'cognition.ai/cachedWriteTokens': 5 },
        });
      } else if (client === 'custom') {
        usage({ inputTokens: 0, cachedReadTokens: 5, cachedWriteTokens: 2 });
        usage({ cachedReadTokens: 0, _meta: { 'cognition.ai/cachedReadTokens': 5 } });
        end(id, { cachedWriteTokens: 3, outputTokens: 0, thoughtTokens: 9 });
      } else if (client === 'existing') {
        usage({ inputTokens: 100, cachedReadTokens: 30 });
        usage({ cachedReadTokens: 150 });
        usage({ inputTokens: 200 });
        usage({ cachedWriteTokens: 250 });
        usage({ cachedWriteTokens: 0 });
        end(id, { cachedReadTokens: 300, outputTokens: 20, thoughtTokens: 9 });
      }
      return;
    case 'thread/start':
    case 'thread/resume':
      // A resumed thread already carries the history of earlier processes.
      if (method === 'thread/resume') { resumed = true; codexTotal = { ...history }; }
      reply(id, { thread: { id: sessionId } });
      return;
    case 'turn/start': {
      const turnId = 'codex-turn-' + ++codexTurns;
      // A resumed thread replays the report of its previous turn; it can reach the adapter before the turn's ID.
      if (resumed && !replayed) {
        replayed = true;
        notify('thread/tokenUsage/updated', { threadId: sessionId, turnId: 'previous-turn', tokenUsage: { last: second, total: codexTotal } });
      }
      reply(id, { turn: { id: turnId } });
      notify('turn/started', { threadId: sessionId, turn: { id: turnId } });
      const report = (thread: string, turn: string, last: typeof first) => {
        if (thread === sessionId) codexTotal = sum(codexTotal, last);
        notify('thread/tokenUsage/updated', { threadId: thread, turnId: turn, tokenUsage: {
          last, total: thread === sessionId ? codexTotal : sum(history, history), modelContextWindow: 2000,
        } });
      };
      // A sub-agent's thread, then (on a fresh process) another turn of this thread, then two requests of this
      // turn with the first one's snapshot repeated.
      report('sub-agent-thread', 'sub-agent-turn', other);
      if (!resumed) report(sessionId, 'another-turn', other);
      report(sessionId, turnId, first);
      notify('thread/tokenUsage/updated', { threadId: sessionId, turnId, tokenUsage: { last: first, total: codexTotal } });
      report(sessionId, turnId, second);
      notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Fixture reply' });
      notify('turn/completed', { turn: { status: 'completed' } });
      return;
    }
    default:
      send({ id, error: { code: -32601, message: `no ${method}` } });
  }
});
