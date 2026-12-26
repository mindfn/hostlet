import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acpClientPlugin } from '@hostlet/adapter-kit';
import * as sdk from '../src/sdk/index.ts';
import { mention, testHost, until } from './helpers.ts';

const fixture = fileURLToPath(new URL('./fixtures/acp-effort.mjs', import.meta.url));
type Host = Awaited<ReturnType<typeof testHost>>;

async function run(host: Host, member: ReturnType<Host['members']['save']>, text: string) {
  const topic = host.topics.create({ title: member.name });
  host.say(topic.id, `${mention(member.handle)}\n${text}`);
  await until(() => host.a2a.turns(topic.id)[0]?.status === 'completed', `${member.handle} to reply`);
  const turn = host.a2a.turns(topic.id)[0]!;
  return JSON.parse(host.messages.stored(turn.replyId)!.content) as { changes: [string, string][]; model: string; effort: string };
}

test('ACP reapplies the requested effort after switching models from fresh configOptions', async (t) => {
  const host = await testHost(undefined, [acpClientPlugin(sdk, {
    id: 'acp-effort', title: 'ACP effort', command: process.execPath, args: [fixture],
  } as any, 'ACP effort fixture')]);
  t.after(() => host.close());

  for (const effort of ['max', 'xhigh']) {
    const member = host.members.save({ name: `M ${effort}`, adapter: 'acp-effort', options: { engine: 'm/new', effort } });
    const actual = await run(host, member, 'hi');
    assert.deepEqual(actual, {
      changes: [['engine', 'm/new'], ['effort', effort]], model: 'm/new', effort,
    });
  }
});

test('ACP applies an option that appears only after the model switch', async (t) => {
  const host = await testHost(undefined, [acpClientPlugin(sdk, {
    id: 'acp-effort-appears', title: 'ACP effort appears', command: process.execPath, args: [fixture, '--appears'],
  } as any, 'ACP effort appears fixture')]);
  t.after(() => host.close());

  const member = host.members.save({ name: 'Appears', adapter: 'acp-effort-appears', options: { engine: 'm/new', effort: 'xhigh' } });
  const actual = await run(host, member, 'hi');
  assert.deepEqual(actual, {
    changes: [['engine', 'm/new'], ['effort', 'xhigh']], model: 'm/new', effort: 'xhigh',
  });
});

test('ACP logs a warning when the requested option is gone after the model switch', async (t) => {
  const host = await testHost(undefined, [acpClientPlugin(sdk, {
    id: 'acp-effort-vanishes', title: 'ACP effort vanishes', command: process.execPath, args: [fixture, '--vanishes'],
  } as any, 'ACP effort vanishes fixture')]);
  t.after(() => host.close());

  const member = host.members.save({ name: 'Vanishes', adapter: 'acp-effort-vanishes', options: { engine: 'm/new', effort: 'max' } });
  const actual = await run(host, member, 'hi');
  assert.deepEqual(actual, { changes: [['engine', 'm/new']], model: 'm/new', effort: 'default' });
  const log = readFileSync(join(host.home, 'logs', 'host.log'), 'utf8');
  assert.match(log, /ACP config option warning: effort="max" is unavailable in configOptions/);
});

test('ACP logs a visible warning when a client reports a different effective config option', async (t) => {
  const host = await testHost(undefined, [acpClientPlugin(sdk, {
    id: 'acp-effort-mismatch', title: 'ACP effort mismatch', command: process.execPath, args: [fixture, '--mismatch'],
  } as any, 'ACP effort mismatch fixture')]);
  t.after(() => host.close());

  const member = host.members.save({ name: 'Mismatch', adapter: 'acp-effort-mismatch', options: { engine: 'm/new', effort: 'xhigh' } });
  const actual = await run(host, member, 'hi');
  assert.equal(actual.effort, 'default');
  const log = readFileSync(join(host.home, 'logs', 'host.log'), 'utf8');
  assert.match(log, /ACP config option warning: effort requested "xhigh", effective "default"/);
});
