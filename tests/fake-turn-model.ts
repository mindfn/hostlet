import { createInterface } from 'node:readline';

const [protocol, scenario] = process.argv.slice(2);
if (process.argv.includes('--help')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}
const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id: number, result: object) => send({ id, result });
const notify = (method: string, params: object) => send({ method, params });
const sessionId = 'fixture-session';
const threadId = 'fixture-thread';
const config = (model: string) => [{ id: 'model', category: 'model', type: 'select', currentValue: model }];
const update = (sessionUpdate: string, fields: object) => notify('session/update', { sessionId, update: { sessionUpdate, ...fields } });
const acpSession = (model: string) => scenario === 'unknown' ? { sessionId }
  : scenario === 'legacy' ? { sessionId, models: { currentModelId: 'acp-legacy' } }
    : { sessionId, configOptions: config(scenario === 'empty-option' ? '' : model), models: { currentModelId: model + '-high' } };

if (protocol === 'claude') {
  process.stdin.resume();
  process.stdin.on('end', () => {
    const at = process.argv.indexOf('--model');
    if (scenario === 'explicit' && at < 0) process.exit(2);
    send({ type: 'system', subtype: 'init', session_id: sessionId, ...(scenario === 'explicit' ? {} : { model: 'claude-init' }) });
    // A resumed session can first flush the empty result of a leftover background-task notification.
    if (scenario === 'notification-only') {
      send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 0, output_tokens: 0 } });
      return;
    }
    if (scenario === 'notification-prelude') {
      send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 0, output_tokens: 0 } });
      setTimeout(() => {
        send({ type: 'assistant', message: { model: 'claude-main', content: [{ type: 'text', text: 'Fixture reply' }] } });
        send({ type: 'result', subtype: 'success', result: 'Fixture reply', usage: { input_tokens: 12, output_tokens: 3 } });
      }, 25);
      return;
    }
    // A message that only names its id still opens a message; it is not an answer.
    if (scenario === 'notification-empty-message') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'empty-message', content: [] } } });
      send({ type: 'assistant', message: { id: 'empty-message', content: [] } });
      send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 0, output_tokens: 0 } });
      setTimeout(() => {
        send({ type: 'assistant', message: { model: 'claude-main', content: [{ type: 'text', text: 'Fixture reply' }] } });
        send({ type: 'result', subtype: 'success', result: 'Fixture reply', usage: { input_tokens: 12, output_tokens: 3 } });
      }, 25);
      return;
    }
    // The rest of the answer is lost after a replayed frame: the turn must keep the partial text and the exit.
    if (scenario === 'notification-partial-exit') {
      send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 0, output_tokens: 0 } });
      setTimeout(() => {
        send({ type: 'assistant', message: { model: 'claude-main', content: [{ type: 'text', text: 'Fixture partial' }] } });
        process.stderr.write('Fixture interrupted transport\n');
        process.exitCode = 17;
      }, 25);
      return;
    }
    // A turn that really ran and answered nothing reports its own usage, not the replayed notification's.
    if (scenario === 'notification-empty-answer') {
      send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 0, output_tokens: 0 } });
      setTimeout(() => {
        send({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 24, output_tokens: 6 } });
      }, 25);
      return;
    }
    send({ type: 'assistant', message: { model: scenario === 'explicit' ? '<synthetic>' : 'claude-main', content: [{ type: 'text', text: 'Fixture reply' }] } });
    send({ type: 'assistant', parent_tool_use_id: 'helper', message: { model: 'claude-helper', content: [] } });
    send({ type: 'assistant', message: { model: '<synthetic>', content: [] } });
    send({ type: 'result', subtype: 'success', modelUsage: { 'claude-helper': {}, 'claude-auxiliary': {} } });
  });
} else {
  let pending: number | undefined;
  let sequence = 0;
  let holding: string | undefined;
  const started = (id: string) => notify('turn/started', { threadId, turn: { id } });
  const rerouted = (id: string, toModel: string, thread = threadId) => notify('model/rerouted', { threadId: thread, turnId: id, toModel });
  const finish = (id: string, actual?: string, lateEvidence = false) => {
    const itemId = 'reply-' + id;
    const trace = (response: object) => process.stderr.write(
      new Date().toISOString() + ' TRACE codex_api::sse::responses: SSE event: '
        + JSON.stringify({ type: 'response.completed', response }) + '\n',
    );
    if (lateEvidence) {
      trace({ id: 'earlier-' + id, model: 'fixture-earlier-model', prompt_cache_key: threadId, output: [] });
      process.stderr.cork();
    }
    if (actual) {
      trace({ id: 'response-' + id, model: actual, output: [{ id: itemId }] });
      trace({ id: 'unbound-' + id, model: 'unattributed', output: [] });
      trace({ id: 'foreign-' + id, model: 'foreign', prompt_cache_key: 'other-thread', output: [{ id: itemId }] });
    }
    notify('item/completed', { threadId, turnId: id, item: { id: itemId, type: 'agentMessage', phase: 'final_answer', text: 'Fixture reply' } });
    notify('turn/completed', { threadId, turn: { id, status: 'completed' } });
    if (lateEvidence) setTimeout(() => process.stderr.uncork(), 30);
  };
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'session/cancel' && pending !== undefined) {
      reply(pending, { stopReason: 'cancelled' });
      pending = undefined;
    }
    if (id === undefined) return;
    switch (method) {
      case 'initialize':
        reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
        break;
      case 'session/new':
        reply(id, acpSession('acp-default'));
        break;
      case 'session/load':
        reply(id, acpSession('acp-resumed'));
        break;
      case 'session/set_config_option':
        if (params.value === 'reject') send({ id, error: { code: -32602, message: 'model rejected' } });
        else if (params.value === 'acknowledged') reply(id, {});
        else if (params.value === 'same-notice') {
          update('config_option_update', { configOptions: config('acp-default') });
          reply(id, {});
        } else reply(id, { configOptions: config('acp-confirmed') });
        break;
      case 'session/prompt': {
        const last = String(params.prompt.at(-1).text).split(/\n\n\[(?:旁观背景|Background)/)[0]!.trim().split('\n').at(-1);
        if (last === 'hold') {
          pending = id;
          break;
        }
        if (last === 'switch') update('config_option_update', { configOptions: config('acp-next') });
        update('agent_message_chunk', { content: { type: 'text', text: 'Fixture reply' } });
        reply(id, { stopReason: last === 'fail' ? 'refusal' : 'end_turn' });
        break;
      }
      case 'model/list':
        reply(id, { data: [{ id: 'fixture-alias', model: 'fixture-model-b' }] });
        break;
      case 'thread/start':
      case 'thread/resume':
        reply(id, { thread: { id: threadId }, ...(scenario === 'unknown' ? {} : { model: method === 'thread/resume' ? 'codex-resumed' : 'codex-default' }) });
        break;
      case 'turn/start': {
        const remoteId = `turn-${++sequence}`;
        const last = String(params.input.at(-1).text).split(/\n\n\[(?:旁观背景|Background)/)[0]!.trim().split('\n').at(-1);
        if (last === 'reroute') {
          rerouted('old-turn', 'stale');
          rerouted(remoteId, 'codex-rerouted');
        }
        reply(id, { turn: { id: remoteId } });
        started(remoteId);
        if (scenario === 'hold-for-steer') {
          holding = remoteId;
          notify('item/started', { threadId, turnId: remoteId, item: { id: 'working', type: 'commandExecution', command: 'fixture' } });
          break;
        }
        if (last === 'reroute') {
          rerouted(remoteId, 'foreign', 'other-thread');
          rerouted('old-turn', 'stale');
          notify('thread/settings/updated', { threadId, threadSettings: { model: 'codex-next' } });
          notify('thread/settings/updated', { threadId: 'other-thread', threadSettings: { model: 'foreign' } });
        }
        finish(remoteId, last === 'body' || last === 'late-body' ? 'fixture-model-b' : undefined, last === 'late-body');
        if (last === 'self') {
          started('self-turn');
          finish('self-turn');
        }
        break;
      }
      case 'turn/steer':
        if (params.threadId !== threadId || !holding || params.expectedTurnId !== holding) {
          send({ id, error: { code: -32602, message: 'unexpected thread or turn' } });
        } else {
          reply(id, { turnId: holding });
          notify('item/agentMessage/delta', { threadId, turnId: holding, itemId: 'steered', delta: 'Steer accepted.' });
        }
        break;
      default:
        send({ id, error: { code: -32601, message: `no ${method}` } });
    }
  });
}
