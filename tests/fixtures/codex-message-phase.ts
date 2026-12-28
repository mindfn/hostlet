import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [scenario, destination, ...args] = process.argv.slice(2);
const threadId = 'fixture-thread';
const turnId = 'fixture-turn';
const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id: number, result: object) => send({ id, result });
const notify = (method: string, params: object) => send({ method, params: { threadId, turnId, ...params } });
const item = (stage: 'started' | 'completed', value: object) => notify(`item/${stage}`, { item: value, [`${stage}AtMs`]: Date.now() });

let sequence = 0;
function agentMessage(chunks: string[], phase: string | null, startPhase = phase) {
  const id = `msg-${++sequence}`;
  item('started', { type: 'agentMessage', id, text: '', phase: startPhase });
  for (const delta of chunks) notify('item/agentMessage/delta', { itemId: id, delta });
  item('completed', { type: 'agentMessage', id, text: chunks.join(''), phase });
}

function messageSnapshot(text: string, phase: string) {
  item('completed', { type: 'agentMessage', id: `msg-${++sequence}`, text, phase });
}

function shell() {
  const step = { type: 'commandExecution', id: 'shell', command: 'fixture command' };
  item('started', { ...step, status: 'inProgress' });
  item('completed', { ...step, status: 'completed', exitCode: 0, aggregatedOutput: 'fixture output' });
}

async function post(tool: string, params: object) {
  const setting = (prefix: string) => args.find((arg) => arg.startsWith(prefix))!.slice(prefix.length);
  const url = JSON.parse(setting('mcp_servers.hostlet.url='));
  const authorization = JSON.parse(setting('mcp_servers.hostlet.http_headers={"Authorization"=').slice(0, -1));
  const step = { type: 'mcpToolCall', id: 'post', server: 'hostlet', tool, arguments: params };
  item('started', { ...step, status: 'inProgress' });
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: params } }),
  });
  const { result } = await response.json();
  if (!response.ok || !result || result.isError) throw new Error(`Fixture ${tool} failed`);
  item('completed', { ...step, status: 'completed' });
}

async function run() {
  switch (scenario) {
    case 'silent-tools':
      agentMessage(['正在', '核对。'], 'commentary');
      shell();
      agentMessage(['  NO_', 'REPLY\n'], 'final_answer');
      return;
    case 'silent-snapshot':
      messageSnapshot('查阅完毕。', 'commentary');
      messageSnapshot('NO_REPLY', 'final_answer');
      return;
    case 'independent-message':
      agentMessage(['正在', '准备回复。'], 'commentary', null);
      await post('post_message', { content: '夹具独立答复', replyTo: readFileSync(destination, 'utf8').trim() });
      agentMessage(['NO_', 'REPLY'], 'final_answer');
      return;
    case 'independent-receipt': {
      const [topicId, replyTo] = destination!.split(':');
      agentMessage(['正在', '投递。'], 'commentary');
      await post('post_to_topic', { topicId, ...(replyTo ? { replyTo } : { targets: ['@me'] }), content: '@me 夹具跨题交付', summary: '夹具跨题回执' });
      messageSnapshot('NO_REPLY', 'final_answer');
      return;
    }
    case 'answer-tools':
      messageSnapshot('下面核对输出。', 'commentary');
      agentMessage(['先给', '出一项结果。'], 'partial_answer');
      shell();
      agentMessage(['参考示例\n\n```text\n', 'NO_REPLY\n', '```\n\n说明中的 `NO_REPLY` 原样保留。'], 'final_answer');
      return;
    case 'answer-plain':
      agentMessage(['NO', '_REPLY', ' 是这里讨论的标记。'], 'final_answer');
      return;
    case 'empty-final':
      messageSnapshot('NO_REPLY', 'partial_answer');
      shell();
      messageSnapshot('', 'final_answer');
      return;
    case 'snapshot-tail': {
      const id = 'completed-snapshot';
      notify('item/agentMessage/delta', { itemId: id, delta: 'Late ' });
      item('started', { type: 'agentMessage', id, text: '', phase: 'partial_answer' });
      notify('item/agentMessage/delta', { itemId: id, delta: 'phase' });
      item('completed', { type: 'agentMessage', id, text: 'Late phase and complete snapshot.', phase: 'partial_answer' });
      messageSnapshot('Next message.', 'final_answer');
      return;
    }
    case 'partial-silent-tools':
      agentMessage(['首项', '已有结果。'], 'partial_answer');
      shell();
      agentMessage([' NO', '_RE', 'PLY\n'], 'final_answer');
      return;
    case 'partial-claimed-silent-tools':
      await post('post_message', { content: '夹具独立答复', replyTo: readFileSync(destination, 'utf8').trim() });
      agentMessage(['首项', '已有结果。'], 'partial_answer');
      shell();
      agentMessage([' NO', '_RE', 'PLY\n'], 'final_answer');
      return;
    case 'partial-silent-snapshot':
      agentMessage(['首项', '已有结果。'], 'partial_answer');
      messageSnapshot('NO_REPLY', 'final_answer');
      return;
    case 'partial-silent-failed':
      agentMessage(['首项', '已有结果。'], 'partial_answer');
      agentMessage(['NO_', 'REPLY'], 'final_answer');
      return 'failed';
    case 'partial-silent-interrupted':
      agentMessage(['首项', '已有结果。'], 'partial_answer');
      item('started', { type: 'agentMessage', id: 'interrupted', text: '', phase: 'final_answer' });
      notify('item/agentMessage/delta', { itemId: 'interrupted', delta: 'NO_REPLY' });
      return 'interrupted';
    case 'legacy':
      agentMessage(['旧协议', '普通正文。'], null);
      notify('item/agentMessage/delta', { itemId: 'legacy-delta', delta: '没有阶段事件的正文。' });
      return;
    default:
      throw new Error(`Unknown fixture scenario ${scenario}`);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') reply(id, {});
  else if (method === 'thread/start' || method === 'thread/resume') reply(id, { thread: { id: threadId }, model: 'fixture-model' });
  else if (method === 'turn/start') {
    reply(id, { turn: { id: turnId } });
    notify('turn/started', { turn: { id: turnId } });
    void run().then(
      (status) => notify('turn/completed', { turn: { id: turnId, status: status ?? 'completed' } }),
      (error) => notify('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: error.message } } }),
    );
  } else process.stdout.write(JSON.stringify({ id, error: { code: -32601, message: `no ${method}` } }) + '\n');
});
