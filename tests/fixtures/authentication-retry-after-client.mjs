import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin, terminal: false });
const send = (reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...reply }) + '\n');
for await (const line of lines) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new' || method === 'session/load') send({ id, result: { sessionId: 'local-provider-session' } });
  else if (method === 'session/prompt') send({
    id,
    error: { code: -32603, message: 'Invalid API key', data: { status: 401, code: 'invalid_api_key', headers: { 'Retry-After': '1' } } },
  });
  else send({ id, result: {} });
}
