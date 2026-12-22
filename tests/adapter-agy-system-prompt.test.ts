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
const scoped = '以下为 Hostlet 规则。如有多份 Hostlet 规则，仅最后一份完整生效。\n\n' + identity;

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
  const rulesFile = join(host.home, 'prompts/rules.md');
  const original = readFileSync(rulesFile, 'utf8');
  const editRules = (marker?: string) => writeFileSync(rulesFile, marker ? `${original}\n${marker}\n` : original);
  const stop = () => host.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  return { turn, editRules, stop };
}

test('agy keeps one scoped text for its rules, so a deleted rule stays out across reopens', async (t) => {
  const { turn, editRules, stop } = await agyScene(t, '--fixture-system-append');

  editRules('REMOVED RULE MARKER');
  const first = await turn('START');
  assert.ok(first.kept.system?.startsWith(scoped), 'session/new carries the scoped rules');
  assert.ok(first.kept.system?.includes('REMOVED RULE MARKER'));
  assert.ok(!first.kept.heard[0]!.includes(identity), 'the first turn is not prefixed with the rules');

  await stop();
  const same = await turn('SAME');
  assert.equal(same.sessionId, first.sessionId);
  assert.equal(same.kept.reopenedSystem, undefined, 'an unchanged reopen gives the same text, which the client drops');

  editRules();
  const edited = await turn('EDITED');
  assert.equal(edited.sessionId, first.sessionId);
  assert.equal(edited.kept.system, first.kept.system, 'what session/new gave stays as the client stored it');
  assert.ok(edited.kept.reopenedSystem?.startsWith(scoped), 'the later set says it is the one in effect');
  assert.ok(!edited.kept.reopenedSystem?.includes('REMOVED RULE MARKER'));
  assert.ok(!edited.kept.reopenedSystem?.includes(heading));
  assert.ok(!edited.kept.heard[2]!.includes(heading), 'the turn itself carries no rules');

  // The second reopen after a deletion: nothing changed since the last turn, and the stored text still has the rule.
  await stop();
  const resumed = await turn('RESUMED');
  assert.equal(resumed.sessionId, first.sessionId);
  assert.ok(resumed.kept.system?.includes('REMOVED RULE MARKER'), 'the client still holds the text it was opened with');
  assert.equal(resumed.kept.reopenedSystem, edited.kept.reopenedSystem, 'the same scoped set follows it again');
  assert.ok(!resumed.kept.heard[3]!.includes(heading));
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
