import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Ctx } from '../src/runtime/runtime.ts';
import type { Adapter, Member, StartInput } from '../src/core/types.ts';
import { mention, runSessionInit, testDirectory, testHost, until } from './helpers.ts';

function captureAdapter(prompts: string[]) {
  const adapter: Adapter = {
    title: 'Capture',
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'live' },
    open(ctx) {
      return {
        async start(input: StartInput) {
          prompts.push(input.systemPrompt ?? '');
          return `cap-${prompts.length}`;
        },
        send(input) {
          setTimeout(() => {
            ctx.emit({ type: 'text', turn: input.turnId, delta: 'ok' });
            ctx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
          }, 5);
        },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };
  return {
    name: 'capture',
    start(ctx: Ctx) {
      ctx.implement('adapter', { name: 'capture', adapter });
    },
  };
}

test('members.save persists prompt atomically, preserves raw text across renames and adapter switches, clears on null/whitespace, and never touches prompts/<handle>.md', async (suite) => {
  let pluginCtx!: Ctx;
  const pluginMemberReg = {
    name: 'persona-plugin',
    start(ctx: Ctx) {
      pluginCtx = ctx;
      ctx.get('members').register(ctx, { name: 'Dialog Plugin', handle: 'dialog-plugin', persona: true });
    },
  };
  const t = await testHost(undefined, [pluginMemberReg]);
  suite.after(() => t.close());

  const rawPrompt = '  角色：架构师\r\n性格：直爽  \r\n';
  const created = await (await fetch(`${t.host.url}/api/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ann', handle: 'ann', adapter: 'echo', prompt: rawPrompt }),
  })).json() as Member;
  assert.equal(created.prompt, rawPrompt);
  assert.equal(existsSync(join(t.home, 'prompts', 'ann.md')), false);

  // members.list / members.get carry prompt, plugin member keeps boolean persona: true without conflict.
  const listed = await (await fetch(`${t.host.url}/api/members`)).json() as Array<Member & { persona?: true }>;
  assert.equal(listed.find((m) => m.id === created.id)?.prompt, rawPrompt);
  assert.equal(listed.find((m) => m.id === 'persona-plugin')?.persona, true);
  assert.equal('prompt' in (listed.find((m) => m.id === 'persona-plugin') ?? {}), false);

  // members.list text output stays compact and does not dump multi-line persona text.
  const entry = t.host.runtime.get('entry');
  const listText = await entry.invoke('members.list', {}, { member: created, topicId: t.topics.create({ title: 't' }).id });
  assert.doesNotMatch(String(listText), /架构师/);

  // Omitting prompt preserves it across normal edits, handle renames, and adapter switches.
  t.members.save({ id: created.id, handle: 'ann-renamed' });
  assert.equal(t.members.get(created.id)?.prompt, rawPrompt);
  t.members.save({ id: created.id, adapter: 'other-adapter', options: {} });
  assert.equal(t.members.get(created.id)?.prompt, rawPrompt);

  // Whitespace-only or null clears prompt cleanly from memory and disk.
  t.members.save({ id: created.id, prompt: '   \r\n  ' });
  assert.equal('prompt' in (t.members.get(created.id) ?? {}), false);
  const storedAfterClear = JSON.parse(readFileSync(join(t.home, 'members.json'), 'utf8')) as Array<Record<string, unknown>>;
  assert.equal('prompt' in storedAfterClear.find((m) => m.id === created.id)!, false);

  t.members.save({ id: created.id, prompt: 'Back again' });
  assert.equal(t.members.get(created.id)?.prompt, 'Back again');
  t.members.save({ id: created.id, prompt: null });
  assert.equal('prompt' in (t.members.get(created.id) ?? {}), false);

  // Plugin members and owner cannot be assigned a prompt via members.save or members.prompt_set.
  const savePluginRes = await fetch(`${t.host.url}/api/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'persona-plugin', prompt: 'not allowed' }),
  });
  assert.equal(savePluginRes.status, 400);
  const setPluginRes = await fetch(`${t.host.url}/api/prompts/file`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ edit: 'persona', member: 'persona-plugin', text: 'not allowed' }),
  });
  assert.equal(setPluginRes.status, 400);
  const setOwnerRes = await fetch(`${t.host.url}/api/prompts/file`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ edit: 'persona', member: 'owner', text: 'not allowed' }),
  });
  assert.equal(setOwnerRes.status, 400);

  // members.save approval card summarizes persona edits concisely and never dumps raw text into impact.
  const preparedSet = entry.prepare('members.save', { id: created.id, prompt: 'SECRET_LIKE_MULTILINE\nPERSONA_BODY' }, { member: created });
  const setApproval = preparedSet.op.approval?.(preparedSet.args, preparedSet.asked, { member: created });
  assert.match(setApproval?.impact ?? '', /修改人设/);
  assert.doesNotMatch(setApproval?.impact ?? '', /SECRET_LIKE_MULTILINE/);
  const preparedClear = entry.prepare('members.save', { id: created.id, prompt: null }, { member: created });
  const clearApproval = preparedClear.op.approval?.(preparedClear.args, preparedClear.asked, { member: created });
  assert.match(clearApproval?.impact ?? '', /清空人设/);

  // host.hooks static preview never leaks member persona text and no longer references prompts/<handle>.md.
  t.members.save({ id: created.id, prompt: 'PRIVATE_PERSONA_CANARY' });
  const hooks = await (await fetch(`${t.host.url}/api/hooks`)).json() as Array<{ name: string; by: Array<{ when?: string; content?: string }> }>;
  const sessionInit = hooks.find((h) => h.name === 'session.init')!;
  const combined = sessionInit.by.map((b) => `${b.when ?? ''}\n${b.content ?? ''}`).join('\n');
  assert.doesNotMatch(combined, /PRIVATE_PERSONA_CANARY/);
  assert.doesNotMatch(combined, /prompts\/<@名>\.md|prompts\/<handle>\.md/);
  assert.ok(pluginCtx);
});

test('atomic writeDocuments failure leaves in-memory member state unchanged and does not emit members.changed', async (suite) => {
  const events: string[] = [];
  const t = await testHost(undefined, [{
    name: 'member-change-observer',
    start(ctx) { ctx.on('members.changed', ({ id }) => events.push(id)); },
  }]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', prompt: 'before' });
  events.length = 0;

  suite.mock.method(fs, 'renameSync', () => {
    throw new Error('simulated disk error');
  });
  syncBuiltinESMExports();
  suite.after(() => { suite.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.throws(() => t.members.save({ id: ann.id, prompt: 'after' }), /simulated disk error/);
  assert.equal(t.members.get(ann.id)?.prompt, 'before');
  assert.deepEqual(events, []);
  const onDisk = JSON.parse(readFileSync(join(t.home, 'members.json'), 'utf8')) as Array<Record<string, unknown>>;
  assert.equal(onDisk.find((m) => m.id === ann.id)?.prompt, 'before');
});

test('members.save writes members.json privately with mode 0600 even under umask 022', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const membersFile = join(t.home, 'members.json');
  const prevUmask = process.platform === 'win32' ? undefined : process.umask(0o022);
  suite.after(() => { if (prevUmask !== undefined) process.umask(prevUmask); });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', prompt: 'v1', env: { TOKEN: 'secret' } });
  if (process.platform !== 'win32') {
    assert.equal(statSync(membersFile).mode & 0o777, 0o600, 'newly written members.json must be 0600');
    chmodSync(membersFile, 0o600);
  }
  t.members.save({ id: ann.id, prompt: 'v2' });
  if (process.platform !== 'win32') {
    assert.equal(statSync(membersFile).mode & 0o777, 0o600, 'existing 0600 members.json must stay 0600 after atomic save');
  }
});

test('updating member.prompt refreshes the prompt fingerprint on the next turn without reading prompts/<handle>.md', async (suite) => {
  const prompts: string[] = [];
  const t = await testHost(undefined, [captureAdapter(prompts)]);
  suite.after(() => t.close());

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'capture', prompt: 'PERSONA_V1' });
  // Even if an orphan prompts/ann.md exists on disk after migration, runtime never reads it (no dual-track).
  writeFileSync(join(t.home, 'prompts', 'ann.md'), 'LEGACY_FILE_SHOULD_NOT_BE_READ');
  const topic = t.topics.create({ title: 'live' });

  t.say(topic.id, `${mention('ann')} first`);
  await until(() => prompts.length === 1 && t.a2a.live(topic.id).length === 0, 'first turn finishes');
  assert.ok(prompts[0]!.includes('PERSONA_V1'));
  assert.ok(!prompts[0]!.includes('LEGACY_FILE_SHOULD_NOT_BE_READ'));

  // Editing member.prompt via members.save changes session.init fingerprint and restarts session with new persona.
  t.members.save({ id: ann.id, prompt: 'PERSONA_V2' });
  t.say(topic.id, `${mention('ann')} second`);
  await until(() => prompts.length === 2 && t.a2a.live(topic.id).length === 0, 'second turn restarts with updated persona');
  assert.ok(prompts[1]!.includes('PERSONA_V2'));
  assert.ok(!prompts[1]!.includes('PERSONA_V1'));

  // Fresh startup migrates legacy prompts/<handle>.md into members.json once and retires the file.
  const migHome = testDirectory('hostlet-persona-boot-');
  mkdirSync(join(migHome, 'prompts'), { recursive: true });
  writeFileSync(join(migHome, 'members.json'), JSON.stringify([
    { id: 'mem_m1', kind: 'agent', name: 'M1', handle: 'm1', adapter: 'echo', options: {}, enabled: true },
  ], null, 2));
  writeFileSync(join(migHome, 'prompts', 'm1.md'), 'MIGRATED_ON_BOOT\n');
  const t2 = await testHost(migHome);
  suite.after(() => t2.close());
  assert.equal(t2.members.get('mem_m1')?.prompt, 'MIGRATED_ON_BOOT\n');
  assert.equal(existsSync(join(migHome, 'prompts', 'm1.md')), false);
  const opening = (await runSessionInit(t2.host.runtime, { topicId: t2.topics.create({ title: 'boot' }).id, member: t2.members.get('mem_m1')! })).systemPrompt.join('\n');
  assert.ok(opening.includes('MIGRATED_ON_BOOT'));
});
