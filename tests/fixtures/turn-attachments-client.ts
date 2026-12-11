import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';

const [client, output, ...args] = process.argv.slice(2);
const write = (frame: object) => process.stdout.write(JSON.stringify(frame) + '\n');
const record = (frame: object) => appendFileSync(output!, JSON.stringify(frame) + '\n');
const sessionId = 'attachment-fixture-session';
const has = (flag: string) => args.includes(flag);

if (client === 'claude') {
  if (!has('--help')) {
    const input = await text(process.stdin);
    const resume = has('--resume') ? args[args.indexOf('--resume') + 1] : undefined;
    record({ input, args, resume });
    write({ type: 'system', subtype: 'init', session_id: sessionId });
    write({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'ok' }] } });
    write({ type: 'result', subtype: 'success', session_id: sessionId });
  }
} else {
  const rpc = (frame: object) => write(client === 'acp' ? { jsonrpc: '2.0', ...frame } : frame);
  const codexTurnId = 'attachment-fixture-codex-turn';
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const reply = (result: object) => rpc({ id, result });
    switch (method) {
      case 'initialize':
        reply(client === 'acp' ? {
          protocolVersion: 1,
          agentCapabilities: has('--image') ? { promptCapabilities: { image: true } } : {},
        } : {});
        break;
      case 'config/read':
        reply({ config: {} });
        break;
      case 'thread/start':
        reply({ thread: { id: sessionId } });
        break;
      case 'turn/start':
        record({ method, input: params.input });
        if (params.input[0].text.includes('Hold this turn for an append')) {
          const gate = setInterval(() => {
            if (!existsSync(output + '.append')) return;
            clearInterval(gate);
            reply({ turn: { id: codexTurnId } });
          }, 10).unref();
          break;
        }
        reply({ turn: { id: codexTurnId } });
        rpc({ method: 'item/completed', params: {
          threadId: sessionId, turnId: codexTurnId, item: { id: 'm', type: 'agentMessage', phase: 'final_answer', text: 'ok' },
        } });
        rpc({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: codexTurnId, status: 'completed' } } });
        break;
      case 'turn/steer':
        record({ method, input: params.input, expectedTurnId: params.expectedTurnId });
        reply({ turnId: codexTurnId });
        break;
      case 'session/new':
        reply({ sessionId });
        break;
      case 'session/prompt':
        record({ method, input: params.prompt });
        rpc({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' },
        } } });
        reply({ stopReason: 'end_turn' });
        break;
      default:
        rpc({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
    }
  });
}
