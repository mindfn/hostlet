import { turnCommand } from './fixtures/turn-command.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ConfigField } from '../src/core/config-schema.ts';
import type { Adapter, Member, StartInput } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { redactError, redactText } from '../src/core/instances.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const fixture = fileURLToPath(new URL('./fixtures/member-options.ts', import.meta.url));

interface StartRecord {
  inputSessionId?: string;
  sessionId: string;
  memberEnv: NodeJS.ProcessEnv;
  authEnv?: NodeJS.ProcessEnv;
}

function probePlugin(state: {
  starts: StartRecord[];
  stops: string[];
  sends?: string[];
  held?: { turn: string; release: () => void };
}) {
  const adapter: Adapter = {
    title: 'Environment probe',
    command: 'env-probe --serve',
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'live' },
    open(ctx) {
      let last: StartRecord | undefined;
      return {
        async start(input: StartInput) {
          const record: StartRecord = {
            inputSessionId: input.sessionId,
            sessionId: input.sessionId ?? 'probe-session',
            memberEnv: { ...(input.memberEnv ?? {}) },
            ...(input.env ? { authEnv: { ...input.env } } : {}),
          };
          state.starts.push(record);
          last = record;
          ctx.log(`probe log ${record.memberEnv.REGISTRY_SECRET ?? ''} ${record.memberEnv.PROCESS_SECRET ?? ''}`);
          if (record.memberEnv.FAIL_START) throw new Error(`start failed with ${record.memberEnv.FAIL_START}`);
          return record.sessionId;
        },
        send(input) {
          state.sends?.push(`${ctx.member.handle}:${input.turnId}`);
          const env = last?.memberEnv ?? {};
          const fresh = turnCommand(input.text);
          if (fresh.includes('!hold')) {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => { release = resolve; });
            state.held = { turn: input.turnId, release };
            void gate.then(() => ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' }));
            return;
          }
          setTimeout(() => {
            if (env.FAIL_TURN) {
              ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: `turn failed with ${env.FAIL_TURN} and ${env.PROCESS_SECRET ?? ''}` });
              return;
            }
            ctx.emit({ type: 'text', turn: input.turnId, delta: `REGISTRY=${env.REGISTRY_SECRET ?? ''} PROCESS=${env.PROCESS_SECRET ?? ''}` });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
          }, 0);
        },
        async interrupt() {},
        answer() {},
        async stop() { state.stops.push(last?.sessionId ?? 'unstarted'); },
      };
    },
  };
  return {
    name: 'adapter-env-probe',
    start(ctx) { ctx.implement('adapter', { name: 'env-probe', adapter: adapter }); },
  } satisfies Plugin;
}

async function json<T>(host: Host, path: string, body?: object, method = 'POST'): Promise<T> {
  const response = await fetch(host.host.url + path, body
    ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : {});
  if (response.status !== 200) assert.fail(`${path}: ${response.status} ${await response.text()}`);
  return await response.json() as T;
}

async function saveMember(host: Host, input: Record<string, unknown>) {
  const { kind: _kind, ...rest } = input;
  return await json<Member>(host, '/api/members', rest);
}

async function sendTurn(host: Host, topicId: string, member: Member, text = 'hello') {
  const existing = new Set(host.a2a.turns(topicId, { memberId: member.id }).map((item) => item.id));
  const response = await fetch(`${host.host.url}/api/topics/${topicId}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: `${mention(member.handle)}\n${text}`, targets: [member.id] }),
  });
  assert.equal(response.status, 200);
  const created = () => host.a2a.turns(topicId, { memberId: member.id }).find((item) => !existing.has(item.id));
  await until(() => !!created(), 'probe turn to be created');
  await until(() => created()!.status !== 'running', 'probe turn to finish');
  return created()!;
}

test('adapter options expose unified fields and member env stores only raw templates', async (t) => {
  const state = { starts: [] as StartRecord[], stops: [] as string[] };
  const host = await testHost(undefined, [probePlugin(state)]);
  t.after(() => host.close());

  const options = await (await fetch(`${host.host.url}/api/adapters/env-probe/options`)).json() as ConfigField[];
  const byKey = Object.fromEntries(options.map((field) => [field.key, field]));
  assert.equal(byKey.command?.kind, 'string');
  assert.equal(byKey.command?.default, 'env-probe --serve');
  assert.equal(byKey.handoffAt?.kind, 'number');
  assert.equal(byKey.handoffAt?.unit, 'percent');
  assert.equal(byKey.env?.kind, 'map');

  for (const env of [{ '1BAD': 'x' }, { 'BAD-KEY': 'x' }, { GOOD: 1 }]) {
    const response = await fetch(`${host.host.url}/api/members`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad env', adapter: 'env-probe', env }),
    });
    assert.equal(response.status, 400);
  }

  process.env.MEMBER_ENV_PROCESS_TEST = 'process-secret-one';
  t.after(() => { delete process.env.MEMBER_ENV_PROCESS_TEST; });
  const member = await saveMember(host, {
    name: 'Envy', adapter: 'env-probe',
    env: { REGISTRY_SECRET: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_PROCESS_TEST}' },
  });
  const stored = (JSON.parse(readFileSync(join(host.home, 'members.json'), 'utf8')) as Member[]).find((one) => one.id === member.id)!;
  assert.deepEqual(stored.env, { REGISTRY_SECRET: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_PROCESS_TEST}' });
  assert.ok(JSON.stringify(stored).includes('${env-dynamic.token}'));

  const preserved = await saveMember(host, { ...member, name: 'Envy renamed' });
  assert.deepEqual(preserved.env, member.env);
  const emptyPatch = await saveMember(host, { id: preserved.id, env: {} });
  assert.deepEqual(emptyPatch.env, member.env);
  const removedOne = await saveMember(host, { id: preserved.id, env: { PROCESS_SECRET: null } });
  assert.deepEqual(removedOne.env, { REGISTRY_SECRET: '${env-dynamic.token}' });
  const clearedByKey = await saveMember(host, { id: preserved.id, env: { REGISTRY_SECRET: null } });
  assert.equal(clearedByKey.env, undefined);
  const withNull = await saveMember(host, { id: member.id, env: member.env });
  assert.deepEqual(withNull.env, member.env);
  const clearedAll = await saveMember(host, { id: member.id, env: null });
  assert.equal(clearedAll.env, undefined);
});

test('member env resolves registry and process secrets, restarts idle live clients, and redacts failures', async (t) => {
  const state = { starts: [] as StartRecord[], stops: [] as string[], sends: [] as string[], held: undefined as undefined | { turn: string; release: () => void } };
  const host = await testHost(undefined, [probePlugin(state)]);
  t.after(() => host.close());
  host.config.declare({
    scope: 'plugin:envtest', owner: 'envtest',
    fields: [{ key: 'privateToken', label: 'Private token', kind: 'secret', visibility: 'private' }],
  });
  await host.config.patch('plugin:envtest', { privateToken: 'private-secret' }, { owner: 'envtest' });
  const dynamicPackage = testDirectory('member-env-dynamic-');
  writeFileSync(join(dynamicPackage, 'plugin.yaml'), 'pluginId: env-dynamic\n');
  writeFileSync(join(dynamicPackage, 'index.mjs'), `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    ext.config.declare([{ key: 'token', kind: 'secret', visibility: 'system', label: 'Token' }]);
    ext.config.set('token', 'registry-secret-one');
    ctx.effect(ctx.get('entry').route('POST', '/api/plugins/env-dynamic/rotate', () => {
      ext.config.set('token', 'registry-secret-two');
      return { ok: true };
    }));
  } });`);
  const installed = await fetch(`${host.host.url}/api/plugins/install`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: { kind: 'local-directory', path: dynamicPackage } }),
  });
  assert.equal(installed.status, 200, await installed.text());
  process.env.MEMBER_ENV_RESOLUTION_TEST = 'process-secret-two';
  t.after(() => { delete process.env.MEMBER_ENV_RESOLUTION_TEST; });

  assert.throws(() => host.config.resolveMemberEnv({ X: '${envtest.privateToken}' }), /\$\{envtest\.privateToken\}/);
  assert.throws(() => host.config.resolveMemberEnv({ X: '${envtest.missing}' }), /\$\{envtest\.missing\}/);
  assert.equal(host.config.resolveTemplate('$${env-dynamic.token}').value, '${env-dynamic.token}');

  const member = await saveMember(host, {
    name: 'Resolver', adapter: 'env-probe',
    env: { REGISTRY_SECRET: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_RESOLUTION_TEST}' },
  });
  const topicId = (await json<{ id: string }>(host, '/api/topics', { title: 'env resolution' })).id;
  let turn = await sendTurn(host, topicId, member);
  assert.equal(turn.status, 'completed');
  assert.equal(state.starts.length, 1);
  assert.equal(state.starts[0]!.memberEnv.REGISTRY_SECRET, 'registry-secret-one');
  assert.equal(state.starts[0]!.memberEnv.PROCESS_SECRET, 'process-secret-two');
  assert.equal(turn.sessionId, 'probe-session');

  // Rotate the backing secret while a turn is still open: the open turn finishes on the old process.
  const before = host.a2a.turns(topicId, { memberId: member.id }).length;
  const response = await fetch(`${host.host.url}/api/topics/${topicId}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: `${mention(member.handle)}\n!hold`, targets: [member.id] }),
  });
  assert.equal(response.status, 200);
  await until(() => host.a2a.turns(topicId, { memberId: member.id }).length === before + 1, 'held turn to start');
  await until(() => !!state.held, 'adapter to hold the turn');
  const rotated = await fetch(`${host.host.url}/api/plugins/env-dynamic/rotate`, { method: 'POST' });
  assert.equal(rotated.status, 200, await rotated.text());
  assert.equal(state.stops.length, 0, 'the busy process is not interrupted');
  state.held!.release();
  await until(() => host.a2a.turns(topicId, { memberId: member.id }).at(-1)!.status === 'completed', 'held turn to finish');

  turn = await sendTurn(host, topicId, member, 'after rotation');
  assert.equal(state.starts.length, 2);
  assert.equal(state.starts[1]!.inputSessionId, 'probe-session');
  assert.equal(state.starts[1]!.sessionId, 'probe-session');
  assert.equal(state.starts[1]!.memberEnv.REGISTRY_SECRET, 'registry-secret-two');
  assert.equal(turn.sessionId, 'probe-session');
  assert.equal(state.stops.length, 1);

  // Failure text and turn traces carry [REDACTED], never either backing secret.
  const failing = await saveMember(host, {
    name: 'Failure', adapter: 'env-probe',
    env: { FAIL_TURN: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_RESOLUTION_TEST}' },
  });
  const failed = await sendTurn(host, topicId, failing, 'fail please');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /\[REDACTED\].*\[REDACTED\]/);
  assert.ok(!failed.error!.includes('registry-secret-two'));
  assert.ok(!failed.error!.includes('process-secret-two'));

  const startFailure = await saveMember(host, {
    name: 'Start failure', adapter: 'env-probe',
    env: { FAIL_START: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_RESOLUTION_TEST}' },
  });
  const startFailed = await sendTurn(host, topicId, startFailure, 'fail at start');
  assert.equal(startFailed.status, 'failed');
  assert.match(startFailed.error!, /\[REDACTED\]/);
  assert.ok(!startFailed.error!.includes('registry-secret-two'));
  assert.ok(!startFailed.error!.includes('process-secret-two'));

  const child = await saveMember(host, {
    name: 'Child stderr', adapter: 'claude',
    options: { command: `"${process.execPath}" "${fixture}" claude`, model: 'sonnet' },
    env: { PRINT_SECRETS_STDERR: '1', REGISTRY_SECRET: '${env-dynamic.token}', PROCESS_SECRET: '${MEMBER_ENV_RESOLUTION_TEST}' },
  });
  const childFailed = await sendTurn(host, topicId, child, 'print secrets on stderr');
  assert.equal(childFailed.status, 'failed');
  assert.match(childFailed.error!, /\[REDACTED\].*\[REDACTED\]/);
  assert.ok(!childFailed.error!.includes('registry-secret-two'));
  assert.ok(!childFailed.error!.includes('process-secret-two'));

  const encoded = 'value with spaces/slash';
  assert.equal(redactText(`x ${encoded} x ${encodeURIComponent(encoded)}`, [encoded]), 'x [REDACTED] x [REDACTED]');
  const cause = new Error(`cause ${encoded}`);
  const redacted = redactError(new Error(`outer ${encoded}`, { cause }), [encoded]) as Error & { cause: Error };
  assert.match(redacted.message, /outer \[REDACTED\]/);
  assert.match(redacted.cause.message, /cause \[REDACTED\]/);
  assert.ok(!JSON.stringify([redacted.message, redacted.cause.message]).includes(encoded));
});

test('Claude account token and API key auth override same-named member env while member env remains available', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const capture = join(testDirectory('claude-env-capture-'), 'env.json');
  const command = `"${process.execPath}" "${fixture}" claude`;
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: 'member-token-should-not-win',
    ANTHROPIC_API_KEY: 'member-api-key-should-be-cleared-or-overridden',
    CLAUDE_CONFIG_DIR: 'member-config-should-not-win',
    MEMBER_ONLY: 'member-value',
    CAPTURE_ENV_PATH: capture,
  };

  const accountResponse = await fetch(`${host.host.url}/api/keys/accounts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude token account', adapter: 'claude', method: 'token', token: 'account-token-secret' }),
  });
  if (accountResponse.status !== 200) assert.fail(await accountResponse.text());
  const account = await accountResponse.json() as { id: string };
  const accountMember = await saveMember(host, {
    name: 'Claude account env', adapter: 'claude', key: account.id,
    options: { command, model: 'sonnet' }, env,
  });
  const topicId = (await json<{ id: string }>(host, '/api/topics', { title: 'claude env' })).id;
  const first = await sendTurn(host, topicId, accountMember);
  assert.equal(first.status, 'completed');
  const capturedAccount = JSON.parse(readFileSync(capture, 'utf8')) as Record<string, string | null>;
  assert.equal(capturedAccount.CLAUDE_CODE_OAUTH_TOKEN, 'account-token-secret');
  assert.equal(capturedAccount.ANTHROPIC_API_KEY, null, 'undefined clean-auth entries delete member-supplied auth variables');
  assert.notEqual(capturedAccount.CLAUDE_CONFIG_DIR, 'member-config-should-not-win');
  assert.equal(capturedAccount.MEMBER_ONLY, 'member-value');

  const key = await json<{ id: string }>(host, '/api/keys', {
    name: 'Claude API key', protocol: 'anthropic', endpoint: 'https://anthropic.example.test', apiKey: 'api-key-secret',
  });
  const keyedMember = await saveMember(host, {
    name: 'Claude key env', adapter: 'claude', key: key.id,
    options: { command, model: 'sonnet' }, env,
  });
  const second = await sendTurn(host, topicId, keyedMember);
  assert.equal(second.status, 'completed');
  const capturedKey = JSON.parse(readFileSync(capture, 'utf8')) as Record<string, string | null>;
  assert.equal(capturedKey.ANTHROPIC_API_KEY, 'api-key-secret');
  assert.equal(capturedKey.ANTHROPIC_BASE_URL, 'https://anthropic.example.test');
  assert.equal(capturedKey.CLAUDE_CODE_OAUTH_TOKEN, null);
  assert.equal(capturedKey.MEMBER_ONLY, 'member-value');
});

test('turn trajectory redacts member env secrets across split chunks, thinking, tool diagnostics, and send/append errors', async (t) => {
  const regSecret = 'SYNTHETIC_REG_SECRET_9911';
  const procSecret = 'SYNTHETIC_PROC_SECRET_8822';
  let heldTurn: { turn: string; release: () => void } | undefined;
  const trajAdapter: Adapter = {
    title: 'Trajectory redaction probe',
    append: true,
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'live' },
    open(ctx) {
      let env: NodeJS.ProcessEnv = {};
      return {
        async start(input: StartInput) {
          env = { ...(input.memberEnv ?? {}) };
          return input.sessionId ?? 'traj-session';
        },
        send(input) {
          const cmd = turnCommand(input.text);
          if (cmd.includes('!throw-send')) {
            throw new Error(`send boom ${env.REG ?? ''} / ${env.PROC ?? ''}`);
          }
          if (cmd.includes('!hold-append')) {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => { release = resolve; });
            heldTurn = { turn: input.turnId, release };
            void gate.then(() => ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' }));
            return;
          }
          setTimeout(() => {
            const reg = env.REG ?? '', proc = env.PROC ?? '';
            ctx.emit({ type: 'thinking', turn: input.turnId, delta: `plan ${reg.slice(0, 12)}` });
            ctx.emit({ type: 'thinking', turn: input.turnId, delta: `${reg.slice(12)} done` });
            ctx.emit({ type: 'tool', turn: input.turnId, id: 'call-1', phase: 'start', name: `run_${proc}`, input: `{"token":"${reg}","env":"${proc}"}` });
            ctx.emit({ type: 'tool', turn: input.turnId, id: 'call-1', phase: 'end', name: `run_${proc}`, output: `leaked ${reg} and ${proc}` });
            ctx.emit({ type: 'text', turn: input.turnId, delta: `before ${reg.slice(0, 10)}` });
            ctx.emit({ type: 'usage', turn: input.turnId, usage: { inputTokens: 1, outputTokens: 2 } });
            ctx.emit({ type: 'text', turn: input.turnId, delta: `${reg.slice(10)} mid ${proc.slice(0, 11)}` });
            ctx.emit({ type: 'text', turn: input.turnId, delta: `${proc.slice(11)} after` });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
          }, 0);
        },
        async append() {
          throw new Error(`append boom ${env.REG ?? ''} / ${env.PROC ?? ''}`);
        },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
  const trajPlugin: Plugin = {
    name: 'adapter-traj-probe',
    start(ctx) { ctx.implement('adapter', { name: 'traj-probe', adapter: trajAdapter }); },
  };
  const host = await testHost(undefined, [trajPlugin]);
  t.after(() => host.close());
  host.config.declare({
    scope: 'plugin:trajsec', owner: 'trajsec',
    fields: [{ key: 'token', label: 'Token', kind: 'secret', visibility: 'system' }],
  });
  await host.config.patch('plugin:trajsec', { token: regSecret }, { owner: 'trajsec' });
  process.env.TRAJ_PROC_SECRET_TEST = procSecret;
  t.after(() => { delete process.env.TRAJ_PROC_SECRET_TEST; });

  const member = await saveMember(host, {
    name: 'Tracer', adapter: 'traj-probe',
    env: { REG: '${trajsec.token}', PROC: '${TRAJ_PROC_SECRET_TEST}' },
  });
  const topicId = (await json<{ id: string }>(host, '/api/topics', { title: 'trajectory redaction' })).id;

  const streamed: unknown[] = [];
  const stopWatch = host.watchPush('turn.stream', (payload) => streamed.push(payload));
  t.after(stopWatch);

  const turn = await sendTurn(host, topicId, member, 'emit everything');
  assert.equal(turn.status, 'completed');

  const streamDump = JSON.stringify(streamed);
  assert.ok(!streamDump.includes(regSecret), 'stream must not leak full registry secret');
  assert.ok(!streamDump.includes(procSecret), 'stream must not leak full process secret');
  assert.ok(!streamDump.includes(regSecret.slice(0, 10)), 'stream must not leak split prefix of registry secret');
  assert.ok(!streamDump.includes(procSecret.slice(0, 11)), 'stream must not leak split prefix of process secret');

  const reply = host.messages.page(topicId, { limit: 50 }).find((m) => m.id === turn.replyId)!;
  const replyDump = JSON.stringify(reply);
  assert.ok(!replyDump.includes(regSecret));
  assert.ok(!replyDump.includes(procSecret));
  assert.match(reply.content, /before \[REDACTED\] mid \[REDACTED\] after/);
  const traceParts = turn.trace?.parts ?? [];
  const traceDump = JSON.stringify(traceParts);
  assert.ok(!traceDump.includes(regSecret), 'persisted trace must not leak registry secret');
  assert.ok(!traceDump.includes(procSecret), 'persisted trace must not leak process secret');
  const toolPart = traceParts.find((p): p is Extract<typeof p, { type: 'tool' }> => p.type === 'tool')!;
  assert.equal(toolPart.name, 'run_[REDACTED]');
  assert.equal(toolPart.input, '{"token":"[REDACTED]","env":"[REDACTED]"}');
  assert.equal(toolPart.output, 'leaked [REDACTED] and [REDACTED]');
  const thinkPart = traceParts.find((p) => p.type === 'thinking') as { type: 'thinking'; text: string };
  assert.equal(thinkPart.text, 'plan [REDACTED] done');

  // send() synchronous throw is redacted before entering turn failure.
  const sendFail = await sendTurn(host, topicId, member, '!throw-send');
  assert.equal(sendFail.status, 'failed');
  assert.match(sendFail.error!, /send boom \[REDACTED\] \/ \[REDACTED\]/);
  assert.ok(!sendFail.error!.includes(regSecret));
  assert.ok(!sendFail.error!.includes(procSecret));

  // append() rejection is redacted at instances.append boundary.
  const before = host.a2a.turns(topicId, { memberId: member.id }).length;
  await fetch(`${host.host.url}/api/topics/${topicId}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: `${mention(member.handle)}\n!hold-append`, targets: [member.id] }),
  });
  await until(() => host.a2a.turns(topicId, { memberId: member.id }).length > before && !!heldTurn, 'held turn for append');
  await assert.rejects(
    host.instances.append(topicId, member.id, { turnId: heldTurn!.turn, text: 'extra' }),
    (err: Error) => {
      assert.match(err.message, /append boom \[REDACTED\] \/ \[REDACTED\]/);
      assert.ok(!err.message.includes(regSecret));
      assert.ok(!err.message.includes(procSecret));
      return true;
    },
  );
  heldTurn!.release();
  await until(() => host.a2a.turns(topicId, { memberId: member.id }).at(-1)!.status === 'completed', 'held turn finishes');
});
