import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openHome } from '../src/core/home.ts';
import { SESSION_MAX_AGE_MS } from '../src/core/instances.ts';
import type { Adapter, StartInput } from '../src/core/types.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import {
  createMcpTokenAuthority,
  MCP_KEY_ROTATE_BEFORE_MS,
  MCP_KEY_TTL_MS,
  MCP_TOKEN_TTL_MS,
  type SigningKeyringFile,
} from '../src/plugins/tools/token.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { mention, plainFetch, runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

const DAY_MS = 86_400_000;

test('MCP signing authority persists Ed25519 keys with 0600, rotates 30 days before expiry, and keeps at most two versions', () => {
  let clock = Date.UTC(2026, 0, 1, 0, 0, 0);
  const home = openHome(['--home', testDirectory('mcp-signing-unit-')]);
  const keyFile = home.path('secrets', 'mcp-signing.json');

  const authority = createMcpTokenAuthority(home, { now: () => clock });
  assert.equal(existsSync(keyFile), true);
  assertPrivateFile(keyFile);
  const v1 = authority.versions();
  assert.equal(v1.current.alg, 'Ed25519');
  assert.equal(v1.previous, undefined);
  assert.equal(v1.current.expiresAt - v1.current.createdAt, MCP_KEY_TTL_MS);

  const tokenA = authority.issue('top_alpha', 'mem_ann');
  assert.ok(tokenA.token.startsWith('hlm1.'));
  assert.equal(tokenA.kid, v1.current.kid);
  assert.equal(tokenA.exp - tokenA.iat, MCP_TOKEN_TTL_MS);
  assert.equal(authority.isCurrent(tokenA), true);

  // Reloading from disk keeps the same key and verifies tokens issued before restart.
  const reloaded = createMcpTokenAuthority(home, { now: () => clock });
  assert.equal(reloaded.versions().current.kid, v1.current.kid);
  const verifiedA = reloaded.verify(tokenA.token);
  assert.equal(verifiedA.ok, true);
  if (verifiedA.ok) {
    assert.equal(verifiedA.payload.topicId, 'top_alpha');
    assert.equal(verifiedA.payload.memberId, 'mem_ann');
    assert.equal(verifiedA.payload.kid, v1.current.kid);
  }

  // Tampered payload, forged signature, or malformed strings are rejected.
  const [prefix, payloadB64, sigB64] = tokenA.token.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ ...tokenA, memberId: 'mem_other' }), 'utf8').toString('base64url');
  assert.deepEqual(reloaded.verify(`${prefix}.${forgedPayload}.${sigB64}`), { ok: false, reason: 'invalid' });
  assert.deepEqual(reloaded.verify(`${prefix}.${payloadB64}.${sigB64!.slice(0, -1)}${sigB64!.endsWith('A') ? 'B' : 'A'}`), { ok: false, reason: 'invalid' });
  assert.deepEqual(reloaded.verify('not-a-valid-token'), { ok: false, reason: 'invalid' });

  // Advance to 149 days (31 days before expiry): no rotation yet, mint a fresh token under key A.
  clock += 149 * DAY_MS;
  const tokenA2 = reloaded.issue('top_alpha', 'mem_ann');
  assert.equal(tokenA2.kid, v1.current.kid);
  assert.equal(reloaded.versions().previous, undefined);

  // Advance to 150 days (30 days before expiry): rotation happens automatically.
  clock += 1 * DAY_MS;
  const tokenB = reloaded.issue('top_alpha', 'mem_ann');
  const v2 = reloaded.versions();
  assert.notEqual(v2.current.kid, v1.current.kid);
  assert.equal(v2.previous?.kid, v1.current.kid);
  assert.equal(tokenB.kid, v2.current.kid, 'new tokens always sign with the new current key');
  assert.equal(reloaded.isCurrent(tokenA2), false, 'old key tokens are no longer current');
  assert.equal(reloaded.isCurrent(tokenB), true);
  assertPrivateFile(keyFile);

  // During the 30-day overlap window, verification accepts both current (B) and previous (A).
  assert.equal(reloaded.verify(tokenB.token).ok, true);
  assert.equal(reloaded.verify(tokenA2.token).ok, true);
  assert.deepEqual(reloaded.verify(tokenA.token), { ok: false, reason: 'expired' }, 'expired token from day 0 is rejected');

  // Mint another token under key B five days later so its exp extends past key A's expiry.
  clock += 5 * DAY_MS;
  const tokenB2 = reloaded.issue('top_alpha', 'mem_ann');
  assert.equal(tokenB2.kid, v2.current.kid);

  // After key A expires (180 days from day 0), tokenA2 is rejected as expired while tokenB2 still works.
  clock = v1.current.expiresAt + 1000;
  assert.deepEqual(reloaded.verify(tokenA2.token), { ok: false, reason: 'expired' });
  assert.equal(reloaded.verify(tokenB2.token).ok, true);

  // Second rotation drops key A and keeps only current (C) and previous (B).
  clock = v2.current.expiresAt - MCP_KEY_ROTATE_BEFORE_MS;
  const tokenC = reloaded.issue('top_alpha', 'mem_ann');
  const v3 = reloaded.versions();
  assert.notEqual(v3.current.kid, v2.current.kid);
  assert.equal(v3.previous?.kid, v2.current.kid);
  assert.equal(tokenC.kid, v3.current.kid);
  assert.deepEqual(reloaded.verify(tokenA2.token), { ok: false, reason: 'invalid' }, 'evicted 2-generations-old key is no longer accepted');
  const persisted = JSON.parse(readFileSync(keyFile, 'utf8')) as SigningKeyringFile;
  assert.deepEqual(Object.keys(persisted).sort(), ['current', 'previous']);

  // After prolonged downtime past current.expiresAt, startup drops the expired key completely.
  clock = v3.current.expiresAt + 5 * DAY_MS;
  const afterDowntime = createMcpTokenAuthority(home, { now: () => clock });
  assert.equal(afterDowntime.versions().previous, undefined);
  assert.notEqual(afterDowntime.versions().current.kid, v3.current.kid);
  assert.deepEqual(afterDowntime.verify(tokenC.token), { ok: false, reason: 'invalid' });
});

test('persistent MCP tokens survive host restart and key rotation while enforcing live member and topic checks', async (suite) => {
  const home = testDirectory('mcp-signing-host-');
  let t = await testHost(home);
  suite.after(() => t.close().catch(() => {}));

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Persistent MCP' });
  const getHeaders = async (host: typeof t) => {
    const member = host.members.get(ann.id)!;
    const servers = await runSessionMcp(host.host.runtime, { topicId: topic.id, member });
    return servers.find((s) => s.name === 'hostlet')!.headers!;
  };
  const mcpPost = (host: typeof t, server: string, headers: Record<string, string>, body: unknown) =>
    plainFetch(`${host.host.url}/mcp/${server}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  const headersBeforeRestart = await getHeaders(t);
  assert.match(headersBeforeRestart.Authorization ?? '', /^Bearer hlm1\./);
  assertPrivateFile(join(home, 'secrets', 'mcp-signing.json'));

  // Full host restart: old token issued before restart still authenticates cleanly.
  await t.close(true);
  t = await testHost(home);
  const afterRestartList = await mcpPost(t, 'hostlet', headersBeforeRestart, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(afterRestartList.status, 200);
  const afterRestartStatus = await mcpPost(t, 'hostlet', headersBeforeRestart, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'host_invoke', arguments: { name: 'host.status', args: {} } },
  });
  assert.equal(afterRestartStatus.status, 200);
  const statusJson = await afterRestartStatus.json() as { result: { content: { text: string }[] } };
  assert.equal(JSON.parse(statusJson.result.content[0]!.text).you.name, 'Ann');

  // Real-time check: disabling the member immediately rejects the valid persistent token.
  t.members.save({ ...t.members.get(ann.id)!, enabled: false });
  const disabledMemberRes = await mcpPost(t, 'hostlet', headersBeforeRestart, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(disabledMemberRes.status, 403);
  t.members.save({ ...t.members.get(ann.id)!, enabled: true });
  assert.equal((await mcpPost(t, 'hostlet', headersBeforeRestart, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status, 200);

  // Real-time check: disabling a topic tool group immediately rejects requests for that group only.
  t.topics.update(topic.id, { caps: { 'tools:plans': false } });
  assert.equal((await mcpPost(t, 'plans', headersBeforeRestart, { jsonrpc: '2.0', id: 5, method: 'tools/list' })).status, 403);
  assert.equal((await mcpPost(t, 'hostlet', headersBeforeRestart, { jsonrpc: '2.0', id: 6, method: 'tools/list' })).status, 200);

  // Force key rotation on restart (< 30 days remaining on current key): host rotates current -> previous,
  // mints new tokens with new kid, and still accepts tokens signed with previous kid.
  await t.close(true);
  const keyFile = join(home, 'secrets', 'mcp-signing.json');
  const savedKeyring = JSON.parse(readFileSync(keyFile, 'utf8')) as SigningKeyringFile;
  const oldKid = savedKeyring.current.kid;
  savedKeyring.current.expiresAt = Date.now() + 20 * DAY_MS;
  writeFileSync(keyFile, `${JSON.stringify(savedKeyring, null, 2)}\n`, { mode: 0o600 });

  t = await testHost(home);
  const rotatedKeyring = JSON.parse(readFileSync(keyFile, 'utf8')) as SigningKeyringFile;
  assert.notEqual(rotatedKeyring.current.kid, oldKid);
  assert.equal(rotatedKeyring.previous?.kid, oldKid);
  assert.equal((await mcpPost(t, 'hostlet', headersBeforeRestart, { jsonrpc: '2.0', id: 7, method: 'tools/list' })).status, 200,
    'previous-key token remains accepted during rotation overlap');

  const headersAfterRotate = await getHeaders(t);
  const payload = JSON.parse(Buffer.from(headersAfterRotate.Authorization!.split('.')[1]!, 'base64url').toString('utf8')) as { kid: string };
  assert.equal(payload.kid, rotatedKeyring.current.kid, 'newly issued tokens use the rotated current key');
  assert.equal((await mcpPost(t, 'hostlet', headersAfterRotate, { jsonrpc: '2.0', id: 8, method: 'tools/list' })).status, 200);
});

test('sessions older than 15 days open a fresh session with handoff context on next launch while younger sessions resume', async (suite) => {
  const home = testDirectory('session-max-age-');
  let seq = 0;
  const makeRecorder = () => {
    const starts: StartInput[] = [];
    const adapter: Adapter = {
      ...echoAdapter,
      applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
      open(ctx) {
        const inner = echoAdapter.open(ctx);
        return {
          ...inner,
          async start(input) {
            starts.push(input);
            const id = input.sessionId ?? `age-s${++seq}`;
            await inner.start({ ...input, sessionId: id });
            return id;
          },
        };
      },
    };
    const plugin: Plugin = {
      name: 'adapter-age-recorder',
      start(ctx) { ctx.implement('adapter', { name: 'age-recorder', adapter: adapter }); },
    };
    return { starts, plugin };
  };

  let rec = makeRecorder();
  let t = await testHost(home, [rec.plugin]);
  suite.after(() => t.close().catch(() => {}));

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'age-recorder' });
  const topic = t.topics.create({ title: 'Long Session Topic' });
  t.topics.setSummary(topic.id, '主题最新摘要：用于验证 15 天自动交接重开。');

  const runTurn = async (text: string) => {
    const prev = t.a2a.turns(topic.id, { memberId: ann.id })[0]?.id;
    t.say(topic.id, `${mention('ann')} ${text}\n!say ok`);
    await until(() => {
      const top = t.a2a.turns(topic.id, { memberId: ann.id })[0];
      return top !== undefined && top.id !== prev && top.status !== 'running';
    }, `turn ${text}`);
    const latest = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
    assert.equal(latest.status, 'completed', latest.error ?? undefined);
    return latest;
  };

  await runTurn('turn 1');
  const s1 = t.instances.session(topic.id, ann.id)!;
  // Notes left for this session (what handoff_now writes) reach the opening after it ends.
  mkdirSync(join(topic.dir, 'handoff'), { recursive: true });
  writeFileSync(join(topic.dir, 'handoff', 'ann.md'), `session: ${s1}\n上次进度：已完成第一阶段，下一步做第二阶段。\n`);
  assert.equal(rec.starts.length, 1);
  assert.equal(rec.starts[0]!.opening, true);

  // Backdate session start to 14 days ago (< 15 days) and restart host: session still resumes.
  const db1 = t.host.runtime.get('store').db;
  db1.prepare('UPDATE session_starts SET started_at = ? WHERE topic_id = ? AND member_id = ? AND session_id = ?')
    .run(Date.now() - 14 * DAY_MS, topic.id, ann.id, s1);
  await t.close(true);

  rec = makeRecorder();
  t = await testHost(home, [rec.plugin]);
  await runTurn('turn 2 at 14 days');
  assert.equal(t.instances.session(topic.id, ann.id), s1, '14-day session still resumes after restart');
  assert.equal(rec.starts[0]!.sessionId, s1);
  assert.equal(rec.starts[0]!.opening, false);
  assert.equal(t.instances.sessionEnds(topic.id).length, 0);

  // Backdate session start to > 15 days ago while an idle instance is still alive: next turn stops it and opens a new session.
  const db2 = t.host.runtime.get('store').db;
  db2.prepare('UPDATE session_starts SET started_at = ? WHERE topic_id = ? AND member_id = ? AND session_id = ?')
    .run(Date.now() - (SESSION_MAX_AGE_MS + 60_000), topic.id, ann.id, s1);
  const turn3 = await runTurn('turn 3 after 15 days');
  const s2 = t.instances.session(topic.id, ann.id)!;
  assert.notEqual(s2, s1, 'session older than 15 days automatically opens a fresh session');
  assert.equal(rec.starts.at(-1)!.sessionId, undefined);
  assert.equal(rec.starts.at(-1)!.opening, true);
  const turn3Input = t.turnInput(turn3);
  assert.match(turn3Input, new RegExp(`本主题摘要：summary\\.md \\(res:topic/${topic.id}/summary\\.md`), 'opening turn injects the current topic summary pointer');
  assert.doesNotMatch(turn3Input.split('[续接')[0]!, /主题最新摘要：用于验证 15 天自动交接重开。/, 'opening topic context does not inject the summary body');
  assert.ok(turn3Input.includes(`原因：会话超过 15 天自动重开（expired），会话 ${s1}`), 'opening turn says why the last session ended');
  assert.match(turn3Input, /你为那段会话留的笔记：\n上次进度：已完成第一阶段，下一步做第二阶段。/, 'opening turn injects the notes left for it');
  assert.deepEqual(
    t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })),
    [{ sessionId: s1, reason: 'expired' }],
  );

  // Verify participants API exposes the expired session with reason 'expired' and new session as 'current'.
  const participants = await (await fetch(`${t.host.url}/api/topics/${topic.id}/participants`)).json() as Array<{
    memberId: string;
    sessionId: string | null;
    sessions: Array<{ sessionId: string | null; kind: string; reason?: string }>;
  }>;
  const annP = participants.find((p) => p.memberId === ann.id)!;
  assert.equal(annP.sessionId, s2);
  assert.equal(annP.sessions.find((s) => s.sessionId === s2)?.kind, 'current');
  assert.deepEqual(
    annP.sessions.find((s) => s.sessionId === s1)?.reason,
    'expired',
  );

  // Also verify > 15 days after a full host restart (no idle handle in memory).
  db2.prepare('UPDATE session_starts SET started_at = ? WHERE topic_id = ? AND member_id = ? AND session_id = ?')
    .run(Date.now() - (SESSION_MAX_AGE_MS + DAY_MS), topic.id, ann.id, s2);
  await t.close(true);

  rec = makeRecorder();
  t = await testHost(home, [rec.plugin]);
  const turn4 = await runTurn('turn 4 after restart and 16 days');
  const s3 = t.instances.session(topic.id, ann.id)!;
  assert.notEqual(s3, s2);
  assert.equal(rec.starts[0]!.sessionId, undefined);
  assert.equal(rec.starts[0]!.opening, true);
  const turn4Input = t.turnInput(turn4);
  assert.ok(turn4Input.includes(`原因：会话超过 15 天自动重开（expired），会话 ${s2}`));
  assert.doesNotMatch(turn4Input, /上次进度/, 'notes go with the session after the one they were left for');
  assert.ok(t.instances.sessionEnds(topic.id).some((end) => end.sessionId === s2 && end.reason === 'expired'));
});
