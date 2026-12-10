import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planLogout, planSignedIn } from '../src/plugins/adapter-opencode/index.ts';

test('the plan sign-in reads only a well-formed auth list', () => {
  const list = (connections: object[]) => JSON.stringify([{ id: 'google-ai-plan', connections }]);
  assert.equal(planSignedIn(list([{ type: 'credential', id: 'cred_1' }])), true);
  assert.equal(planSignedIn(list([{ type: 'env', name: 'GOOGLE_KEY' }])), false);
  assert.equal(planSignedIn(list([])), false);
  assert.equal(planSignedIn('[]'), false);
  assert.equal(planSignedIn(JSON.stringify([{ id: 'other', connections: [{ type: 'credential', id: 'x' }] }])), false);
  // A body that is not a list is an unknown state: callers must not read it as signed out.
  assert.throws(() => planSignedIn('{}'), /不是列表/);
  assert.throws(() => planSignedIn('not json'));
  // A list with a non-object row, or a plan row without connections, is also unknown rather than signed out.
  assert.throws(() => planSignedIn('["google-ai-plan"]'), /无效条目/);
  assert.throws(() => planSignedIn(JSON.stringify([{ connections: [] }])), /无效条目/);
  assert.throws(() => planSignedIn(JSON.stringify([{ id: 'google-ai-plan' }])), /缺少 connections/);
  // Malformed connections are unknown too: no type, a credential without an id, or an env entry without a name.
  assert.throws(() => planSignedIn(list([{}])), /无效连接/);
  assert.throws(() => planSignedIn(list([{ type: 'credential' }])), /缺少 ID/);
  assert.throws(() => planSignedIn(list([{ type: 'env' }])), /缺少变量名/);
  // An unknown connection type, or more than one credential, leaves no unique target: unknown, not signed out.
  assert.throws(() => planSignedIn(list([{ type: 'wellknown', name: 'x' }])), /无法识别的连接类型/);
  assert.throws(() => planSignedIn(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }])), /无法唯一确定/);
  assert.equal(planSignedIn(list([{ type: 'env', name: 'GOOGLE_KEY' }, { type: 'credential', id: 'only' }])), true);
});

test('logout decides from the list at execution time', () => {
  const list = (connections: object[]) => JSON.stringify([{ id: 'google-ai-plan', connections }]);
  // A signed-out list yields no command, so the caller ends the logout as success without running a CLI logout.
  assert.equal(planLogout('[]'), undefined);
  assert.equal(planLogout(list([])), undefined);
  assert.equal(planLogout(list([{ type: 'env', name: 'GOOGLE_KEY' }])), undefined);
  // A single credential yields the command with its id.
  assert.deepEqual(planLogout(list([{ type: 'credential', id: 'cred_1' }])),
    ['opencode', '--standalone', 'auth', 'logout', 'google-ai-plan', 'cred_1']);
  // Unknown shapes and several credentials refuse before any CLI logout.
  assert.throws(() => planLogout('{}'), /不是列表/);
  assert.throws(() => planLogout(list([{ type: 'wellknown', name: 'x' }])), /无法识别的连接类型/);
  assert.throws(() => planLogout(list([{ type: 'credential', id: 'a' }, { type: 'credential', id: 'b' }])), /无法唯一确定/);
});
