import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const send = (value: object) => process.stdout.write(JSON.stringify(value) + '\n');

if (mode === 'claude') {
  if (process.env.PRINT_SECRETS_STDERR) {
    console.error(`fatal ${process.env.REGISTRY_SECRET ?? ''} ${process.env.PROCESS_SECRET ?? ''}`);
    process.exit(2);
  }
  if (process.env.CAPTURE_ENV_PATH) {
    writeFileSync(process.env.CAPTURE_ENV_PATH, JSON.stringify({
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
      MEMBER_ONLY: process.env.MEMBER_ONLY ?? null,
    }));
  }
  process.stdin.resume().on('end', () => {
    const model = process.argv[process.argv.indexOf('--model') + 1];
    send({ type: 'system', subtype: 'init', session_id: 'fixture-claude' });
    send({ type: 'assistant', message: { content: [{ type: 'text', text: model }] } });
    send({ type: 'result', subtype: 'success' });
  });
} else {
  const config = mode === 'opencode' ? JSON.parse(readFileSync(process.env.OPENCODE_CONFIG!, 'utf8')) : undefined;
  const configOptions = [
    { id: mode === 'opencode' ? 'model' : 'engine', name: 'Model', category: 'model', type: 'select', currentValue: 'catalog/one',
      options: [{ group: 'catalog', name: 'Catalog', options: [{ value: 'catalog/one', name: 'One' }] }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: ' high ', name: 'High' }] },
  ];
  const changes: [string, string][] = [];
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = (data: object) => send({ jsonrpc: '2.0', id, result: data });
    switch (method) {
      case 'initialize':
        result({ protocolVersion: 1, agentCapabilities: {} });
        break;
      case 'session/new':
        if (mode === 'failed') send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture could not open a session' } });
        else result({ sessionId: 'fixture-options', configOptions });
        break;
      case 'session/set_config_option': {
        const option = configOptions.find(({ id }) => id === params.configId)!;
        changes.push([option.id, params.value]);
        option.currentValue = params.value;
        result({ configOptions });
        break;
      }
      case 'session/prompt': {
        const window = process.env.KIMI_MODEL_MAX_CONTEXT_SIZE ?? null;
        const state = config ? { configured: config.model, ids: Object.keys(config.provider.hostlet.models), limits: config.provider.hostlet.models[config.model.slice('hostlet/'.length)].limit } : {};
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ changes, ...state, ...(mode === 'kimi' ? { window } : {}) }) },
        } } });
        const usage = mode === 'kimi' ? { used: 100, ...(process.env.KIMI_MODEL_NAME && !window ? { size: 262144 } : {}) } : undefined;
        result({ stopReason: 'end_turn', usage });
        break;
      }
    }
  });
}
