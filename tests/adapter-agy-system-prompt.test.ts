import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionStore } from './fixtures/acp-sessions.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

const fakeScript = fileURLToPath(new URL('./fake-acp.ts', import.meta.url));
const heading = '以下为更新后的完整规则，替换此前的规则。';
const identity = '你是 Hostlet 成员 Gemini (@gemini)';

function fakeAgyCommand(...fixtureArgs: string[]) {
  const windows = process.platform === 'win32';
  const path = join(testDirectory('hostlet-agy-system-exec-'), windows ? 'agy.cmd' : 'agy');
  const args = [process.execPath, fakeScript, ...fixtureArgs];
  const line = windows
    ? `@echo off\r\n${args.map((arg) => `"${arg}"`).join(' ')} --fixture-agy %*\r\n`
    : `#!/bin/sh\nexec ${args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')} --fixture-agy "$@"\n`;
  writeFileSync(path, line, { mode: 0o755 });
  return `"${path}" acp`;
}

async function agyScene(t: { after(fn: () => unknown): void }, ...fixtureArgs: string[]) {
  const storeFile = join(testDirectory('hostlet-agy-system-store-'), 'sessions.db');
  const store = sessionStore(storeFile);
  process.env.FAKE_ACP_STORE = storeFile;
  const host = await testHost();
  t.after(() => host.close());
  const member = host.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy', options: { command: fakeAgyCommand(...fixtureArgs) } });
  const topic = host.topics.create({ title: 'agy system prompt' });
  const turn = async (text: string) => {
    const before = host.a2a.turns(topic.id).length;
    host.say(topic.id, `${mention(member.handle)} ${text}`);
    await until(() => host.a2a.turns(topic.id).length > before && host.a2a.turns(topic.id)[0]?.status === 'completed', `turn ${text}`);
    const sessionId = host.instances.session(topic.id, member.id)!;
    return { sessionId, kept: store.read()[sessionId]! };
  };
  const editRules = (marker: string) => {
    const rules = join(host.home, 'prompts/rules.md');
    writeFileSync(rules, `${readFileSync(rules, 'utf8')}\n${marker}\n`);
  };
  const stop = () => host.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  return { turn, editRules, stop };
}

test('agy takes the rules through its system prompt channel and sends them again on every reopen', async (t) => {
  const { turn, editRules, stop } = await agyScene(t, '--fixture-system-append');

  const first = await turn('START');
  assert.ok(first.kept.system?.startsWith(identity), 'session/new carries the rules');
  assert.ok(!first.kept.heard[0]!.includes(identity), 'the first turn is not prefixed with the rules');

  editRules('CUSTOM RULE MARKER');
  const edited = await turn('EDITED');
  assert.equal(edited.sessionId, first.sessionId);
  assert.equal(edited.kept.system, first.kept.system, 'what session/new gave stays as the client stored it');
  assert.ok(edited.kept.reopenedSystem?.startsWith(heading + '\n\n'), 'a changed prompt says it replaces the earlier rules');
  assert.ok(edited.kept.reopenedSystem?.includes('CUSTOM RULE MARKER'));
  assert.ok(!edited.kept.heard[1]!.includes(heading), 'the turn itself carries no rules');

  await stop();
  const resumed = await turn('RESUMED');
  assert.equal(resumed.sessionId, first.sessionId);
  assert.ok(!resumed.kept.reopenedSystem?.startsWith(heading), 'an unchanged prompt is sent as is');
  assert.ok(resumed.kept.reopenedSystem?.includes('CUSTOM RULE MARKER'), 'the current rules are sent again for the new process');
  assert.ok(!resumed.kept.heard[2]!.includes('CUSTOM RULE MARKER'));
});

test('agy without the system prompt channel keeps the rules in front of the first turn', async (t) => {
  const { turn, editRules } = await agyScene(t);

  const first = await turn('START');
  assert.equal(first.kept.system, undefined);
  assert.ok(first.kept.heard[0]!.startsWith(identity));
  assert.ok(first.kept.heard[0]!.includes('START'));

  editRules('FALLBACK RULE MARKER');
  const edited = await turn('EDITED');
  assert.equal(edited.kept.reopenedSystem, undefined);
  assert.ok(edited.kept.heard[1]!.startsWith(heading));
  assert.ok(edited.kept.heard[1]!.includes('FALLBACK RULE MARKER'));
});
