import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acpClientPlugin } from '@hostlet/adapter-kit';
import * as sdk from '../src/sdk/index.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

test('member CLIs and their scripts inherit their own identity and the configured Git author', async (context) => {
  const reports = testDirectory('member-environment-');
  const env = {
    HOSTLET_FIXTURE_ENV_DIR: reports,
    HOSTLET_MEMBER_ID: 'inherited-id',
    HOSTLET_MEMBER_HANDLE: 'inherited-handle',
    HOSTLET_MEMBER_NAME: 'Inherited name',
    GIT_AUTHOR_NAME: 'Configured Git Author',
    GIT_AUTHOR_EMAIL: 'author@example.test',
  };
  const original = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  context.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const preload = new URL('./fixtures/member-environment.mjs', import.meta.url).href;
  const fixture = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
  const args = (protocol: string) => ['--import', preload, fixture, protocol, 'argument with spaces'];
  const command = (protocol: string) => [process.execPath, ...args(protocol)].map((arg) => `"${arg}"`).join(' ');
  const acp = acpClientPlugin(sdk, {
    id: 'identity-acp', title: 'Identity ACP', command: process.execPath, args: args('acp'),
    prepare: () => ({ env: { HOSTLET_FIXTURE_ADAPTER: 'prepared', HOSTLET_MEMBER_NAME: 'untrusted override' } }),
  }, 'Identity fixture');
  const t = await testHost(undefined, [acp]);
  try {
    const topic = t.topics.create({ title: 'CLI member identity' }).id;
    const agents = [
      t.members.save({ name: 'ACP 成员', handle: '@acp-member', adapter: 'identity-acp', options: { command: command('acp') } }),
      t.members.save({ name: 'Native Codex', adapter: 'codex', options: { command: command('codex') } }),
      t.members.save({ name: 'Claude Code', adapter: 'claude', options: { command: command('claude') } }),
    ];
    const complete = (count: number) => until(
      () => t.a2a.turns(topic).filter(({ status }) => status === 'completed').length === count,
      `${count} completed turns`,
    );
    t.a2a.send({ topicId: topic, from: { kind: 'member', id: 'owner' }, targets: agents.map(({ id }) => id), content: 'Parallel prompts' });
    await complete(3);
    t.say(topic, `${mention(agents[2]!.handle)} another turn`);
    await complete(4);
    await t.instances.adapters().find(({ name }) => name === 'identity-acp')!.adapter.options!(true);

    const seen = readdirSync(reports).map((name) => JSON.parse(readFileSync(join(reports, name), 'utf8')) as {
      args: string[]; env: (string | null)[]; scriptEnv: (string | null)[];
    });
    const git = [env.GIT_AUTHOR_NAME, env.GIT_AUTHOR_EMAIL];
    const identity = (index: number, fromAdapter: string | null = null) => {
      const { id, handle, name } = agents[index]!;
      return [id, handle, name, ...git, fromAdapter];
    };
    const report = (protocol: string, vars: (string | null)[]) => ({
      args: [protocol, 'argument with spaces'], env: vars, scriptEnv: vars,
    });
    assert.deepEqual(seen.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [
      report('acp', identity(0, 'prepared')),
      report('acp', [null, null, null, ...git, null]),
      report('claude', identity(2)),
      report('claude', identity(2)),
      // Its `--help` is read when the instance starts, under the member's identity too.
      report('claude', identity(2)),
      report('codex', identity(1)),
    ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    assert.equal(process.env.HOSTLET_MEMBER_ID, env.HOSTLET_MEMBER_ID);
  } finally {
    await t.close();
  }
});
