#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const client = process.env.HOSTLET_FIXTURE_CLIENT ?? basename(process.argv[1]);
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log(client === 'claude' ? '2.1.326 (Claude Code)' : client === 'codex' ? 'codex-cli 0.172.0' : '2.6.3');
  process.exit(0);
}

if (client === 'claude') {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const sessionFile = configDir ? join(configDir, 'keychain-session') : '';
  if (args[0] === 'auth' && args[1] === 'status') {
    const loggedIn = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN) || (sessionFile ? existsSync(sessionFile) : false);
    console.log(JSON.stringify({ loggedIn, configDirectory: configDir ?? null }));
    process.exit(loggedIn ? 0 : 1);
  }
  if (args[0] === 'auth' && args[1] === 'login') {
    assert.ok(process.stdin.isTTY);
    assert.equal(process.env.BROWSER, 'none');
    assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(process.env.CLAUDE_ACCOUNT, undefined);
    const id = basename(configDir);
    console.log(`If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?state=${id}&code=true`);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    const label = (await rl.question('Fixture account name: ')).trim();
    rl.close();
    mkdirSync(configDir, { recursive: true });
    writeFileSync(sessionFile, label, { mode: 0o600 });
    process.exit(0);
  }
  if (args[0] === 'auth' && args[1] === 'logout') {
    if (sessionFile) rmSync(sessionFile, { force: true });
    process.exit(0);
  }
  // `claude -p --output-format stream-json ...`
  let stdinText = '';
  for await (const chunk of process.stdin) stdinText += chunk.toString();
  void stdinText;
  const payload = {
    configDir: configDir ?? null,
    session: sessionFile && existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8') : null,
    oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
    authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
    accountVar: process.env.CLAUDE_ACCOUNT ?? null,
  };
  const reply = JSON.stringify(payload);
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-' + randomUUID(), model: 'claude-fixture' }));
  console.log(JSON.stringify({ type: 'assistant', message: { id: 'msg_1', model: 'claude-fixture', content: [{ type: 'text', text: reply }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply, usage: { input_tokens: 1, output_tokens: 1 } }));
  process.exit(0);
}

if (client === 'codex') {
  const codexHome = process.env.CODEX_HOME;
  const authFile = codexHome ? join(codexHome, 'auth.json') : '';
  const hasFileStore = args.includes('cli_auth_credentials_store="file"');
  const label = authFile && existsSync(authFile) ? JSON.parse(readFileSync(authFile, 'utf8')).label : 'local-codex';

  if (args.includes('login')) {
    assert.ok(process.stdin.isTTY);
    assert.ok(hasFileStore);
    assert.equal(process.env.BROWSER, 'none');
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.CODEX_API_KEY, undefined);
    const id = basename(codexHome);
    console.log(`https://auth.openai.com/oauth/authorize?state=${id}&response_type=code`);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    const name = (await rl.question('Fixture account name: ')).trim();
    rl.close();
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(authFile, JSON.stringify({ label: name }), { mode: 0o600 });
    process.exit(0);
  }
  if (args.includes('logout')) {
    assert.ok(hasFileStore);
    rmSync(authFile, { force: true });
    process.exit(0);
  }
  if (args.includes('debug') && args.includes('models')) {
    if (codexHome) assert.ok(hasFileStore);
    console.log(JSON.stringify({ models: [{ slug: label, context_window: 200000 }] }));
    process.exit(0);
  }
  // `codex app-server`
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === 'initialize') {
      console.log(JSON.stringify({ id, result: {} }));
    } else if (method === 'model/list') {
      console.log(JSON.stringify({ id, result: { data: [{ id: label, model: label, displayName: label, hidden: false, isDefault: true, supportedReasoningEfforts: [] }] } }));
    } else if (method === 'config/read') {
      console.log(JSON.stringify({ id, result: { config: { model: null } } }));
    } else if (method === 'account/rateLimits/read') {
      assert.equal(process.env.OPENAI_API_KEY, undefined);
      assert.equal(process.env.CODEX_API_KEY, undefined);
      const pct = label.endsWith('North') ? 11 : 22;
      console.log(JSON.stringify({ id, result: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: pct } } } }));
    } else if (method === 'thread/start' || method === 'thread/resume') {
      console.log(JSON.stringify({ id, result: { thread: { id: 'thr-' + label }, model: label } }));
    } else if (method === 'turn/start') {
      const turnId = 't-' + randomUUID();
      const payload = JSON.stringify({
        label,
        codexHome: codexHome ?? null,
        hasFileStore,
        openaiKey: process.env.OPENAI_API_KEY ?? null,
        codexKey: process.env.CODEX_API_KEY ?? null,
      });
      console.log(JSON.stringify({ id, result: { turn: { id: turnId } } }));
      console.log(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-' + label, turn: { id: turnId } } }));
      console.log(JSON.stringify({ method: 'item/started', params: { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer' } } }));
      console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: payload } }));
      console.log(JSON.stringify({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: payload } } }));
      console.log(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-' + label, turn: { id: turnId, status: 'completed' } } }));
    } else {
      console.log(JSON.stringify({ id, result: {} }));
    }
  }
  process.exit(0);
}

if (client === 'kimi') {
  const kimiHome = process.env.KIMI_CODE_HOME;
  const credFile = kimiHome ? join(kimiHome, 'credentials', 'kimi-code.json') : '';
  const label = credFile && existsSync(credFile) ? JSON.parse(readFileSync(credFile, 'utf8')).label : 'local-kimi';
  const expectedHome = process.env.HOSTLET_MULTI_ACCOUNT_HOME;
  if (expectedHome) {
    assert.equal(process.env.HOME, expectedHome);
    assert.equal(process.env.USERPROFILE, expectedHome);
  }

  if (args[0] === 'login') {
    assert.ok(process.stdin.isTTY);
    assert.ok(kimiHome);
    assert.equal(basename(kimiHome), '.kimi-code');
    assert.equal(process.env.KIMI_API_KEY, undefined);
    assert.equal(process.env.KIMI_MODEL_API_KEY, undefined);
    assert.equal(process.env.MOONSHOT_API_KEY, undefined);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    const name = (await rl.question('Fixture account name: ')).trim();
    rl.close();
    mkdirSync(dirname(credFile), { recursive: true });
    writeFileSync(credFile, JSON.stringify({ label: name }), { mode: 0o600 });
    process.exit(0);
  }
  if (args[0] === 'provider' && args[1] === 'list') {
    console.log(JSON.stringify({ models: { [label]: { maxContextSize: 128000 } } }));
    process.exit(0);
  }
  if (args[0] === 'web') {
    const ratio = label.endsWith('North') ? 0.15 : 0.35;
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/auth') {
        res.end(JSON.stringify({ code: 0, data: { managed_provider: { status: 'authenticated', name: 'managed:kimi-code' } } }));
      } else if (req.url === '/api/v1/config') {
        res.end(JSON.stringify({ code: 0, data: { default_model: label, models: { [label]: { provider: 'managed:kimi-code' } } } }));
      } else {
        res.end(JSON.stringify({ code: 0, data: { kind: 'ok', quota: { usages: { limit5h: { usedRatio: ratio } } } } }));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      console.log(`Local: http://127.0.0.1:${addr.port}/#token=fixturetok`);
    });
    process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
    await new Promise(() => {});
  }
  // `kimi acp`
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result = {};
    if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
    if (method === 'session/new' || method === 'session/load') {
      result = { sessionId: params.sessionId ?? randomUUID(), configOptions: [
        { id: 'model', type: 'select', currentValue: label, options: [{ value: label, name: label }] },
      ] };
    }
    if (method === 'session/prompt') {
      const payload = JSON.stringify({
        label,
        kimiHome: kimiHome ?? null,
        home: process.env.HOME ?? null,
        userProfile: process.env.USERPROFILE ?? null,
        kimiApiKey: process.env.KIMI_API_KEY ?? null,
        kimiModelKey: process.env.KIMI_MODEL_API_KEY ?? null,
        moonshotKey: process.env.MOONSHOT_API_KEY ?? null,
      });
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } } } }));
      result = { stopReason: 'end_turn' };
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }
  process.exit(0);
}
