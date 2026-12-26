// Fake ACP client whose effort choices change when the model changes.
import { createInterface } from 'node:readline';

const mismatch = process.argv.includes('--mismatch');
const appears = process.argv.includes('--appears');
const tables = appears
  ? { 'm/old': [], 'm/new': ['low', 'medium', 'high', 'xhigh', 'max', 'default'] }
  : { 'm/old': ['low', 'high', 'max'], 'm/new': ['low', 'medium', 'high', 'xhigh', 'max', 'default'] };
let model = 'm/old', effort = 'max';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const config = () => [
  { id: 'engine', name: 'Model', category: 'model', type: 'select', currentValue: model, options: Object.keys(tables).map((value) => ({ value, name: value })) },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort, options: tables[model].map((value) => ({ value, name: value })) },
].filter((option) => option.id !== 'effort' || !appears || option.options.length > 0);
const changes = [];

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = (value) => send({ jsonrpc: '2.0', id, result: value });
  if (method === 'initialize') return result({ protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') return result({ sessionId: 's1', configOptions: config() });
  if (method === 'session/set_config_option') {
    changes.push([params.configId, params.value]);
    if (params.configId === 'engine') {
      model = params.value;
      effort = 'default';
    } else {
      effort = mismatch ? 'default' : params.value;
    }
    return result({ configOptions: config() });
  }
  if (method === 'session/prompt') {
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 's1', update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ changes, model, effort }) },
        },
      },
    });
    return result({ stopReason: 'end_turn' });
  }
  result({});
});
