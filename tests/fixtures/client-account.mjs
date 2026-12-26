#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline/promises';

// A subscription simulator. It can only write in the test host's generated account directories.
const agy = (process.env.HOSTLET_FIXTURE_CLIENT ?? basename(process.argv[1])) === 'agy';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(agy ? '1.5.20' : 'devin 3000.15.14'); process.exit(0); }
const optionEnd = args.indexOf('--');
const options = optionEnd === -1 ? args : args.slice(0, optionEnd);
const geminiDir = options.find((arg) => arg.startsWith('--gemini_dir='))?.slice('--gemini_dir='.length);
const developerHome = join(process.env.HOSTLET_ACCOUNT_TEST_ROOT, 'Developer Home');
assert.equal(process.env.HOME, developerHome);
if (agy) {
  assert.ok(geminiDir);
  assert.equal(geminiDir, process.env.GEMINI_HOME);
  assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
}
const realGeminiDir = agy && existsSync(join(geminiDir, 'antigravity-cli'))
  ? dirname(realpathSync(join(geminiDir, 'antigravity-cli')))
  : geminiDir;
const dir = dirname(agy ? realGeminiDir : process.env.XDG_DATA_HOME);
const accountId = relative(join(process.env.HOSTLET_ACCOUNT_TEST_ROOT, 'secrets', 'accounts'), dir);
assert.match(accountId, /^account_[a-z0-9]+$/);
if (!agy) {
  assert.equal(process.env.USERPROFILE, developerHome);
  assert.equal(process.env.XDG_CONFIG_HOME, join(developerHome, 'Settings'));
  assert.equal(process.env.XDG_STATE_HOME, join(developerHome, 'State'));
  assert.equal(process.env.CHISEL_SESSION_DB, undefined);
  assert.equal(process.env.XDG_CACHE_HOME, join(dir, 'cache'));
  assert.deepEqual(options.slice(0, 2), ['--config', join(dir, 'config', 'devin', 'config.json')]);
  assert.deepEqual(options.slice(-2), ['--process-model', 'in-process']);
}
const file = agy ? join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token') : join(process.env.XDG_DATA_HOME, 'devin', 'credentials.toml');
const usageFile = join(dir, 'test-usage');
const usage = () => Number(existsSync(usageFile) ? readFileSync(usageFile, 'utf8') : 0);
const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
if (args.includes('--login') || args.includes('login')) {
  assert.ok(process.stdin.isTTY);
  if (agy) assert.equal(process.env.SSH_TTY, 'hostlet');
  else assert.ok(args.includes('--force-manual-token-flow'));
  const endpoint = agy ? 'https://accounts.google.com/o/oauth2/auth' : 'https://app.devin.ai/auth/cli/continue';
  const url = endpoint + '?state=' + accountId + '&code_challenge=a%2Bb%2Fc';
  console.log(agy ? url : '\x1b]8;;' + url + '\x1b\\' + url + '\x1b]8;;\x1b\\');
  const label = await input.question('Fixture account name: ');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, label.trim(), { mode: 0o600 });
} else if (args.includes('logout')) {
  rmSync(file);
} else {
  const label = readFileSync(file, 'utf8');
  if (args.includes('/usage')) {
    console.log(JSON.stringify({ num_turns: 0, command: { name: 'usage', data: { groups: [
      { name: label, buckets: [{ window: '5h', remaining_fraction: 1 - usage() / 100 }] },
    ] } } }));
  } else if (args.includes('models')) {
    console.log(JSON.stringify({ families: [{ variants: [{ model_uid: label, max_context_tokens: 10000 }] }] }));
  } else {
    const oldSession = agy ? undefined : readFileSync(join(dir, 'data', 'devin', 'cli', 'sessions.db'), 'utf8');
    for await (const line of input) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } };
      if (method === 'session/load' && oldSession && params.sessionId !== oldSession) {
        console.log(JSON.stringify({ jsonrpc: '2.0', id, error: {
          code: -32016, message: 'Session not found', data: { 'cognition.ai/errorKind': 'session_not_found' },
        } }));
        continue;
      }
      if (method === 'session/new' || method === 'session/load') {
        if (agy) {
          const cfgPath = join(geminiDir, 'config', 'mcp_config.json');
          if (existsSync(cfgPath)) {
            const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
            for (const name of Object.keys(cfg.mcpServers ?? {})) {
              const cacheDir = join(geminiDir, 'antigravity-cli', 'mcp', name);
              mkdirSync(cacheDir, { recursive: true });
              writeFileSync(join(cacheDir, 'fixture.json'), JSON.stringify({ name: 'fixture' }));
            }
          }
        }
        result = { sessionId: params.sessionId ?? randomUUID(), configOptions: [
          { id: 'model', type: 'select', currentValue: label, options: [{ value: label, name: label }] },
        ] };
      }
      if (method === 'session/list') result = { sessions: [{ sessionId: oldSession ?? label, title: label }] };
      if (method === 'session/prompt') {
        writeFileSync(usageFile, String(usage() + 1));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: label } } } }));
        result = { stopReason: 'end_turn' };
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  }
}
input.close();
