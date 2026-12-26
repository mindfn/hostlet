import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { renamePath } from '#platform';
import type { Notice } from '../src/core/notices.ts';
import type { Member, Message, StartInput, Topic } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { sourceChoices } from '../src/sdk/source-choice.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { mention, runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

async function request<T = unknown>(t: Host, path: string, method = 'GET', body?: object, status = 200): Promise<T> {
  const res = await fetch(t.host.url + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text || 'null') as T;
}

const at = (topic: Topic, path: string) => `/api/topics/${topic.id}/${path}`;
const notices = async (t: Host, prefix: string) => (await request<Notice[]>(t, '/api/notices')).filter((n) => n.key?.startsWith(prefix));
const sourceCards = async (t: Host, topic: Topic, sender: string) => (await request<Message[]>(t, '/api/cards?topicId=' + topic.id))
  .filter((m) => m.from.kind === 'member' && m.from.id === sender);
const skillCards = (t: Host, topic: Topic) => sourceCards(t, topic, 'skills');
const mcpCards = (t: Host, topic: Topic) => sourceCards(t, topic, 'mcp');
const question = (message: Message) => message.parts[0] as Card;
const answerCard = <T = Message>(t: Host, message: Message, choice: string, status = 200) =>
  request<T>(t, '/api/cards/' + message.id + '/answer', 'POST', { rev: question(message).rev, picked: [choice] }, status);
const answerSkill = answerCard;
const outcome = (t: Host, message: Message) => question(t.messages.get(message.id)!).outcome;
const answerAndWait = async (t: Host, message: Message, choice: string) => {
  await answerCard(t, message, choice);
  await until(() => !!outcome(t, message), `${choice} answer to apply`);
  return outcome(t, message)!;
};
const instanceFor = (t: Host, topic: Topic, member: Member) => t.instances.list().find((i) => i.topicId === topic.id && i.memberId === member.id)!;

async function turn(t: Host, topic: Topic, member: Member) {
  const latest = () => t.a2a.turns(topic.id, { memberId: member.id })[0];
  const previous = latest()?.id;
  t.say(topic.id, `${mention(member.handle)} verify source\n!say done`);
  await until(() => !!latest() && latest()!.id !== previous && latest()!.status !== 'running', 'the next reply');
  assert.equal(latest()!.status, 'completed', latest()!.error ?? undefined);
  return instanceFor(t, topic, member);
}

async function skillRead(t: Host, topic: Topic, member: Member, name: string) {
  const server = (await runSessionMcp(t.host.runtime, { topicId: topic.id, member })).find((s) => s.name === 'hostlet')!;
  const res = await fetch(server.url!, {
    method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_read', arguments: { name } } }),
  });
  const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
  return { error: result.isError ?? false, text: result.content[0]!.text };
}

function writeSkill(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true });
  const text = `---\nname: ${name}\ndescription: Local test skill\n---\n\n${body}\n`;
  writeFileSync(join(dir, 'SKILL.md'), text);
  return text;
}

test('Skill and MCP publish managed changes and Skill files are read on demand', async () => {
  const skills: Events['skills.changed'][] = [], mcp: Events['mcp.changed'][] = [];
  const overrides: { id: string; on: boolean | null }[] = [];
  const t = await testHost(undefined, [{
    name: 'source-observer',
    start(ctx) {
      ctx.on('skills.changed', (event) => skills.push(event));
      ctx.on('mcp.changed', (event) => mcp.push(event));
      ctx.on('topic.updated', ({ capsChanged }) => { if (capsChanged) overrides.push(...capsChanged); });
    },
  }]);
  const topic = t.topics.create({ title: 'Source changes' });
  const name = 'event-source', global = join(t.home, 'skills', name), own = join(topic.dir, 'skills', name);
  const globalFile = join(global, 'SKILL.md'), ownFile = join(own, 'SKILL.md');
  const skillPath = '/api/skills/' + name;
  const cap = (id: string, on: boolean | null) => request(t, at(topic, 'caps'), 'PUT', { id, on });
  const initial = writeSkill(global, name, 'Global source');
  assert.equal((await request<{ text: string }>(t, skillPath)).text, initial);
  const edited = writeSkill(global, name, 'Edited source');
  assert.equal((await request<{ text: string }>(t, skillPath)).text, edited);
  writeSkill(own, name, 'Topic source');
  await request(t, at(topic, 'skills/conflict'), 'POST', { name, place: 'skills', choice: 'use-upstream' });
  await request(t, skillPath + '/disable', 'POST');
  await request(t, skillPath + '/disable', 'POST');
  await cap('skill:' + name, true);
  await cap('skill:' + name, null);
  await request(t, skillPath + '/enable', 'POST');
  unlinkSync(ownFile);
  unlinkSync(globalFile);
  await request(t, skillPath, 'GET', undefined, 404);

  await request(t, '/api/mcp', 'POST', { name, target: 'https://example.test/global', env: 'TOKEN=fixture' });
  await request(t, '/api/mcp', 'POST', { name, target: 'https://example.test/global-v2' });
  await request(t, '/api/mcp', 'POST', { name, toggle: false });
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://example.test/own' });
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://example.test/own-v2' });
  await request(t, at(topic, 'mcp'), 'POST', { name, toggle: false });
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: 'use-upstream' });
  await cap('mcp:' + name, false);
  await cap('mcp:' + name, null);
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: null });
  await request(t, at(topic, 'mcp'), 'POST', { name, remove: true });
  await request(t, '/api/mcp/' + name, 'DELETE');
  assert.deepEqual(skills, [
    { name, topicId: topic.id, kind: 'selected', place: 'skills', choice: 'use-upstream' },
    { name, kind: 'switched', on: false },
    { name, topicId: topic.id, kind: 'overridden', on: true },
    { name, topicId: topic.id, kind: 'overridden', on: null },
    { name, kind: 'switched', on: true },
  ]);
  assert.deepEqual(mcp, [
    { name, kind: 'added' }, { name, kind: 'updated' }, { name, kind: 'switched', on: false },
    { name, topicId: topic.id, kind: 'added' }, { name, topicId: topic.id, kind: 'updated' },
    { name, topicId: topic.id, kind: 'switched', on: false },
    { name, topicId: topic.id, kind: 'selected', choice: 'use-upstream' },
    { name, topicId: topic.id, kind: 'overridden', on: false },
    { name, topicId: topic.id, kind: 'overridden', on: null },
    { name, topicId: topic.id, kind: 'selected', choice: null },
    { name, topicId: topic.id, kind: 'removed' }, { name, kind: 'removed' },
  ]);
  assert.deepEqual(overrides, [
    { id: 'skill:' + name, on: true }, { id: 'skill:' + name, on: null },
    { id: 'mcp:' + name, on: false }, { id: 'mcp:' + name, on: null },
  ]);
  await t.close();
});

test('Skill discovery rejects cleanup targets and dedupes identical global manifests', async () => {
  const t = await testHost();
  const root = testDirectory('skill-cleanup-targets-');
  const skillsRoot = join(t.home, 'skills');
  mkdirSync(skillsRoot, { recursive: true });
  const valid = join(root, 'valid');
  writeSkill(valid, 'valid-link', 'A valid linked Skill');
  const trashed = join(root, '.trash', 'pdf');
  writeSkill(trashed, 'pdf', 'A trashed Skill');
  const replaced = join(root, '.staging', 'update', '.replaced-old');
  mkdirSync(replaced, { recursive: true });
  symlinkSync(valid, join(skillsRoot, 'valid-link'), 'dir');
  symlinkSync(trashed, join(skillsRoot, 'pdf'), 'dir');
  symlinkSync(replaced, join(skillsRoot, 'pptx'), 'dir');

  const manifest = writeSkill(join(skillsRoot, 'first'), 'shared', 'Same manifest');
  mkdirSync(join(skillsRoot, 'second'), { recursive: true });
  writeFileSync(join(skillsRoot, 'second', 'SKILL.md'), readFileSync(join(skillsRoot, 'first', 'SKILL.md'), 'utf8'));
  const list = async () => (await request<{ skills: { name: string; shadowed?: unknown[] }[] }>(t, '/api/skills')).skills;
  const initial = await list();
  assert.ok(initial.some((skill) => skill.name === 'valid-link'));
  assert.ok(!initial.some((skill) => skill.name === 'pdf' || skill.name === 'pptx'));
  assert.equal(initial.filter((skill) => skill.name === 'shared').length, 1);
  assert.equal(initial.find((skill) => skill.name === 'shared')?.shadowed, undefined);

  mkdirSync(join(skillsRoot, 'different'), { recursive: true });
  writeFileSync(join(skillsRoot, 'different', 'SKILL.md'), manifest.replace('Same manifest', 'Different manifest'));
  const changed = await list();
  assert.equal(changed.filter((skill) => skill.name === 'shared').length, 1);
  assert.equal(changed.find((skill) => skill.name === 'shared')?.shadowed?.length, 1);
  await request(t, '/api/skills/pdf', 'GET', undefined, 404);
  await t.close();
});

test('native Skill and skill_read agree for the same member, including after an ignored conflict, reload and restart', async () => {
  let t = await testHost();
  const project = testDirectory('shared-source-project-');
  const first = t.topics.create({ title: 'first', refs: [{ path: project }] });
  const second = t.topics.create({ title: 'second', refs: [{ path: project }] });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const skill = 'host-ops';
  const place = '.plain/skills';
  const link = join(first.dir, place, skill);
  const native = join(first.dir, place, 'client-copy');
  const choiceFile = join(first.dir, 'skill-sources.json');
  const prefix = `skills:${first.id}:${place}:`;
  const bundled = await skillRead(t, first, ann, skill);
  const own = writeSkill(join(first.dir, 'skills', 'topic-tidy'), 'topic-tidy', 'Topic override');

  const before = await turn(t, first, pat);
  await turn(t, second, pat);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(await skillRead(t, first, pat, 'topic-tidy').then((r) => r.text), own);

  const local = writeSkill(native, skill, 'Client-local version 1');
  const after = await turn(t, first, pat);
  assert.equal(after.sessionId, before.sessionId);
  assert.notEqual(after.startedAt, before.startedAt);
  assert.equal(existsSync(link), false, 'an alias with the same frontmatter name replaces the host link');
  assert.equal(readFileSync(join(native, 'SKILL.md'), 'utf8'), local);
  assert.deepEqual(await skillRead(t, first, pat, skill), { error: false, text: local });
  assert.deepEqual(await skillRead(t, first, ann, skill), bundled);
  assert.deepEqual(await skillRead(t, second, pat, skill), bundled);
  assert.equal(existsSync(join(project, '.plain')), false);

  const nativeCard = (await skillCards(t, first)).find((message) => question(message).data?.key === `${place}:${skill}`);
  assert.ok(nativeCard);
  assert.equal(question(nativeCard).kind, 'choice');
  assert.equal(question(nativeCard).data?.key, `${place}:${skill}`);
  assert.deepEqual(question(nativeCard).options?.map((option) => option.id), ['keep-local']);
  assert.ok(question(nativeCard).body!.includes(native));
  assert.match(question(nativeCard).body!, /宿主接口[\s\S]*host-ops[\\/]SKILL\.md/);
  assert.match(question(nativeCard).body!, /先移走客户端目录/);
  const pdl = Object.fromEntries((await request<{ plugin: string; inserts?: { anchor: string }[] }[]>(t, '/api/console/pdl')).map((row) => [row.plugin, row]));
  assert.equal(pdl.skills?.inserts?.[0]?.anchor, 'topic.config.sections');
  assert.equal((await request<{ name: string; text: string }[]>(t, at(first, 'skills/conflicts'))).find((c) => c.name === skill)?.name, skill);
  await request(t, at(first, 'skills/conflict'), 'POST', { place, name: skill, choice: 'use-upstream' }, 400);
  assert.equal((await answerAndWait(t, nativeCard, 'keep-local')).ok, true);
  assert.equal((await skillCards(t, first)).some((message) => question(message).data?.key === `${place}:${skill}`), false);
  assert.deepEqual(await notices(t, prefix), []);
  assert.match(readFileSync(choiceFile, 'utf8'), /"choice": "keep-local"/);
  assert.equal(existsSync(join(second.dir, 'skill-sources.json')), false);

  await t.host.runtime.disable('skills');
  await t.host.runtime.enable('skills');
  const reloaded = await turn(t, first, pat);
  assert.equal(reloaded.startedAt, after.startedAt, 'reloading with the same files reuses the instance');
  assert.deepEqual(await notices(t, prefix), []);

  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  const resumed = await turn(t, first, pat);
  assert.equal(resumed.sessionId, after.sessionId);
  assert.deepEqual(await notices(t, prefix), []);
  const sources = await request<{ name: string; choice: string }[]>(t, at(first, 'skills/conflicts'));
  assert.equal(sources.find((source) => source.name === skill)?.choice, 'keep-local');
  assert.deepEqual(await skillRead(t, first, pat, skill), { error: false, text: local });

  const changed = writeSkill(native, skill, 'Client-local version 2');
  const edited = await turn(t, first, pat);
  assert.notEqual(edited.startedAt, resumed.startedAt);
  assert.equal(edited.sessionId, resumed.sessionId);
  assert.deepEqual(await skillRead(t, first, pat, skill), { error: false, text: changed });
  assert.deepEqual(await notices(t, prefix), []);

  await request(t, at(first, 'caps'), 'PUT', { id: `skill:${skill}`, on: false });
  assert.equal((await skillRead(t, first, pat, skill)).error, true);
  await request(t, at(first, 'caps'), 'PUT', { id: `skill:${skill}`, on: null });
  await renamePath(native, join(first.dir, 'tmp', 'client-copy'));
  const back = await turn(t, first, pat);
  assert.equal(back.sessionId, resumed.sessionId);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(await skillRead(t, first, pat, skill), bundled);
  assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), bundled.text);
  assert.equal(existsSync(choiceFile), false);
  assert.deepEqual(await notices(t, prefix), []);
  await t.close();
});

test('the next session repairs client Skill links and reports conflicts for real directories', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Moved checkout' });
  const member = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const place = '.plain/skills';
  const dir = join(topic.dir, place);
  const prefix = `skills:${topic.id}:${place}:`;
  const conflicts = () => request<{ name: string; localPath: string }[]>(t, at(topic, 'skills/conflicts'));
  const before = await turn(t, topic, member);

  const broken = join(dir, 'host-ops');
  const wrong = join(dir, 'skill-ops');
  const targets = [readlinkSync(broken), readlinkSync(wrong)];
  const outside = testDirectory('client-skill-source-');
  const nearby = writeSkill(outside, 'skill-ops', 'A different Skill outside the topic');
  unlinkSync(broken);
  unlinkSync(wrong);
  symlinkSync(join(outside, 'hostlet', 'src', 'plugins', 'host-api', 'skills', 'host-ops'), broken, 'dir');
  symlinkSync(outside, wrong, 'dir');
  assert.equal(existsSync(broken), false);
  assert.deepEqual(await conflicts(), []);
  const repaired = await turn(t, topic, member);
  assert.equal(repaired.sessionId, before.sessionId);
  assert.deepEqual([readlinkSync(broken), readlinkSync(wrong)], targets);
  assert.equal(readFileSync(join(outside, 'SKILL.md'), 'utf8'), nearby);
  assert.deepEqual(await notices(t, prefix), []);

  const native = join(dir, 'topic-tidy');
  const file = join(dir, 'host-ops');
  unlinkSync(native);
  unlinkSync(file);
  const local = writeSkill(native, 'topic-tidy', 'A real client-local directory');
  writeFileSync(file, 'A regular file');
  await turn(t, topic, member);
  assert.deepEqual((await conflicts()).map(({ name, localPath }) => [name, localPath]), [['topic-tidy', native]]);
  const [conflictCard] = await skillCards(t, topic);
  assert.ok(conflictCard);
  assert.equal(question(conflictCard).data?.key, `${place}:topic-tidy`);
  assert.deepEqual(question(conflictCard).options?.map((option) => option.id), ['keep-local']);
  assert.deepEqual(await notices(t, prefix), []);
  assert.deepEqual(await skillRead(t, topic, member, 'topic-tidy'), { error: false, text: local });
  assert.equal(readFileSync(file, 'utf8'), 'A regular file');
  await t.close();
});

test('Skill ignores are scoped to the upstream directory version for both override locations', async () => {
  const home = testDirectory('hostlet-skill-versions-');
  const shipped = join(home, 'plugins', 'fixture-pack', 'skills');
  const name = 'versioned-guide';
  const upstream = join(shipped, name);
  const readme = join(upstream, 'docs', 'guide.md');
  const release = (tag: string, body: string) => {
    const text = `---\nname: ${name}\ndescription: Example\nversion: "${tag}"\n---\n\n${body}\n`;
    writeFileSync(join(upstream, 'SKILL.md'), text);
    return text;
  };
  mkdirSync(join(upstream, 'docs'), { recursive: true });
  release('1.0', 'Packaged body');
  writeFileSync(readme, 'First appendix');
  const packaged: Plugin = {
    name: 'fixture-pack', title: '发行包',
    start(ctx) { ctx.when('skills', (skills) => skills.registerDir(shipped)); },
  };
  let t = await testHost(home, [packaged]);
  const canonical = t.topics.create({ title: 'Topic-owned override' });
  const native = t.topics.create({ title: 'Client-owned override' });
  const echo = t.members.save({ name: 'Echo', handle: 'echo', adapter: 'echo' });
  const plain = t.members.save({ name: 'Plain', handle: 'plain', adapter: 'plain' });
  const localCanonical = join(canonical.dir, 'skills', name);
  const localNative = join(native.dir, '.plain/skills', name);
  const first = writeSkill(localCanonical, name, 'Topic-local body');
  const second = writeSkill(localNative, name, 'Client-local body');
  const local = [
    { topic: canonical, member: echo, text: first },
    { topic: native, member: plain, text: second },
  ] as const;
  const selected = (topic: Topic) => join(topic.dir, 'skill-sources.json');
  const decisions = (topic: Topic) => JSON.parse(readFileSync(selected(topic), 'utf8'));

  for (const { topic, member, text } of local) {
    await turn(t, topic, member);
    assert.equal((await skillRead(t, topic, member, name)).text, text);
  }
  const [initialCard] = await skillCards(t, canonical);
  assert.ok(initialCard);
  assert.equal(question(initialCard).kind, 'choice');
  assert.equal(question(initialCard).other, false);
  assert.equal(question(initialCard).multi, undefined);
  assert.deepEqual(question(initialCard).options?.map((o) => o.id), ['keep-local', 'use-upstream']);
  assert.match(question(initialCard).body!, /上游版本 1\.0 · sha256:[a-f0-9]+/);
  const sourceText = question(initialCard).i18n!;
  const i18n = t.host.runtime.get('i18n');
  assert.match(i18n.render(sourceText.title, '', 'en'), /Which source.*versioned-guide/);
  assert.match(i18n.render(sourceText.body, '', 'en'), /Upstream version 1\.0/);
  assert.equal(i18n.render(sourceText.options?.['keep-local'], '', 'en'), 'Keep local');
  assert.deepEqual(await notices(t, `skills:${canonical.id}:`), []);
  assert.equal(existsSync(selected(canonical)), false);
  await answerSkill(t, initialCard, 'keep-local');
  await until(() => !!outcome(t, initialCard), 'keep-local answer to apply');
  assert.equal(outcome(t, initialCard)?.ok, true);
  assert.equal(decisions(canonical)[`skills:${name}`].choice, 'keep-local');
  assert.equal(decisions(canonical)[`skills:${name}`].upstreamVersion, question(initialCard).data?.upstreamVersion);

  const [initialNativeCard] = await skillCards(t, native);
  assert.ok(initialNativeCard);
  assert.match(question(initialNativeCard).body!, /上游版本 1\.0 · sha256:[a-f0-9]+/);
  assert.deepEqual(question(initialNativeCard).options?.map((option) => option.id), ['keep-local']);
  const originalVersion = question(initialNativeCard).data?.upstreamVersion as string;
  assert.equal((await answerAndWait(t, initialNativeCard, 'keep-local')).ok, true);
  assert.equal(decisions(native)[`.plain/skills:${name}`].upstreamVersion, originalVersion);
  assert.match(decisions(native)[`.plain/skills:${name}`].upstreamVersion, /^sha256:[a-f0-9]{64}$/);

  await request(t, '/api/plugins/skills/reload', 'POST');
  for (const { topic, member } of local) await turn(t, topic, member);
  assert.deepEqual(await skillCards(t, canonical), []);
  assert.deepEqual(await skillCards(t, native), []);
  await t.close(true);
  t = await testHost(home, [packaged]);

  writeFileSync(join(upstream, '.ignored'), 'not part of the shipped version');
  for (const { topic, member } of local) await turn(t, topic, member);
  assert.deepEqual(await skillCards(t, canonical), []);
  assert.deepEqual(await skillCards(t, native), []);

  writeFileSync(readme, 'New appendix');
  for (const { topic, member, text } of local) {
    const before = instanceFor(t, topic, member);
    assert.equal((await turn(t, topic, member)).startedAt, before.startedAt, 'a shadowed version update leaves the effective Skill running');
    assert.equal((await skillRead(t, topic, member, name)).text, text);
  }
  const [pendingCard] = await skillCards(t, canonical);
  assert.ok(pendingCard);
  assert.notEqual(question(pendingCard).data?.upstreamVersion, question(initialCard).data?.upstreamVersion);

  const [updatedNativeCard] = await skillCards(t, native);
  assert.ok(updatedNativeCard);
  assert.notEqual(question(updatedNativeCard).data?.upstreamVersion, originalVersion);
  await request(t, at(native, 'skills/conflict'), 'POST', {
    place: '.plain/skills', name, choice: 'keep-local', upstreamVersion: originalVersion,
  }, 409);
  await turn(t, native, plain);
  assert.deepEqual((await skillCards(t, native)).map((message) => message.id), [updatedNativeCard.id], 'the pending native version is not announced on every turn');
  assert.equal((await answerAndWait(t, updatedNativeCard, 'keep-local')).ok, true);

  const link = join(canonical.dir, '.plain/skills', name);
  const plainBefore = await turn(t, canonical, plain);
  const echoBefore = instanceFor(t, canonical, echo);
  assert.equal(readlinkSync(link), localCanonical);
  assert.deepEqual(await skillCards(t, canonical), [pendingCard], 'another member finds the same pending card');
  writeFileSync(readme, 'Latest appendix');
  await turn(t, canonical, echo);
  const refreshed = await skillCards(t, canonical);
  assert.deepEqual(refreshed.map((m) => m.id), [pendingCard.id], 'an upstream change updates the same card');
  const current = refreshed[0]!;
  assert.equal(question(current).rev, question(pendingCard).rev + 1);
  assert.match((await answerSkill<{ error: string }>(t, pendingCard, 'use-upstream', 409)).error, /这张卡刚变了/);
  await answerSkill(t, current, 'use-upstream');
  await until(() => !!outcome(t, current), 'use-upstream answer to apply');
  assert.equal(outcome(t, current)?.ok, true);
  const plainAfter = await turn(t, canonical, plain);
  const echoAfter = await turn(t, canonical, echo);
  assert.equal(plainAfter.sessionId, plainBefore.sessionId);
  assert.notEqual(plainAfter.startedAt, plainBefore.startedAt, 'a client-native Skill source change restarts the instance in place');
  assert.equal(echoAfter.sessionId, echoBefore.sessionId);
  assert.equal(echoAfter.startedAt, echoBefore.startedAt, 'a non-native Skill source change is live through skill_read');
  assert.equal(readlinkSync(link), upstream);
  assert.equal((await skillRead(t, canonical, plain, name)).text, readFileSync(join(upstream, 'SKILL.md'), 'utf8'));
  assert.equal((await skillRead(t, canonical, echo, name)).text, readFileSync(join(upstream, 'SKILL.md'), 'utf8'));

  const next = release('2.0', 'New packaged body');
  assert.notEqual((await turn(t, canonical, plain)).startedAt, plainAfter.startedAt);
  const nextEcho = await turn(t, canonical, echo);
  assert.equal(nextEcho.sessionId, echoAfter.sessionId);
  assert.equal(nextEcho.startedAt, echoAfter.startedAt);
  assert.equal((await skillRead(t, canonical, echo, name)).text, next);
  assert.deepEqual(await skillCards(t, canonical), []);
  await turn(t, native, plain);
  const [nextNativeCard] = await skillCards(t, native);
  assert.match(nextNativeCard ? question(nextNativeCard).body! : '', /上游版本 2\.0/);
  assert.deepEqual(await notices(t, `skills:${native.id}:`), []);
  assert.equal(readFileSync(join(localNative, 'SKILL.md'), 'utf8'), second);
  assert.equal(readFileSync(join(localCanonical, 'SKILL.md'), 'utf8'), first);

  await renamePath(localCanonical, join(canonical.dir, 'tmp', name));
  await turn(t, canonical, plain);
  assert.equal(readlinkSync(link), upstream);
  assert.equal((await skillRead(t, canonical, plain, name)).text, next);
  assert.equal(existsSync(selected(canonical)), false);
  assert.deepEqual(await skillCards(t, canonical), []);
  await t.close();
});

test('waiting Skill source cards are restored at startup and stay in sync with settings and source files', async () => {
  const home = testDirectory('hostlet-skill-card-restore-');
  const name = 'migration-guide';
  const shipped = join(home, 'plugins', 'late-pack', 'skills');
  const upstream = join(shipped, name);
  const packaged: Plugin = {
    name: 'late-pack', title: '测试上游',
    start(ctx) { ctx.when('skills', (skills) => skills.registerDir(shipped)); },
  };
  writeSkill(upstream, name, 'Upstream first version');
  let t = await testHost(home, [packaged]);
  const resolved = t.topics.create({ title: 'Confirmed choice' });
  const local = (topic: Topic) => join(topic.dir, 'skills', name);
  const setting = (topic: Topic, choice: string | null) =>
    request(t, at(topic, 'skills/conflict'), 'POST', { place: 'skills', name, choice });
  const choicesFile = (topic: Topic) => join(topic.dir, 'skill-sources.json');
  const choiceKey = `skills:${name}`;
  writeSkill(local(resolved), name, 'Local version');
  await setting(resolved, 'keep-local');
  const confirmed = readFileSync(choicesFile(resolved), 'utf8');
  const { upstreamVersion } = JSON.parse(confirmed)[choiceKey] as { upstreamVersion: string };

  const waiting = t.topics.create({ title: 'Unresolved reason' });
  const gone = t.topics.create({ title: 'Conflict moved away' });
  for (const topic of [waiting, gone]) {
    writeSkill(local(topic), name, 'Local version');
    await request(t, at(topic, 'skills/conflicts'));
  }
  assert.deepEqual(t.host.runtime.get('cards').pending({ from: { kind: 'member', id: 'skills' } }).map((message) => message.topicId).sort(), [gone.id, waiting.id].sort());
  await renamePath(local(gone), join(gone.dir, 'tmp', name));
  await t.close(true);
  t = await testHost(home, [packaged]);

  const pending = () => t.host.runtime.get('cards').pending({ from: { kind: 'member', id: 'skills' } });
  const startupCards = pending();
  assert.deepEqual(startupCards.map((m) => m.topicId), [waiting.id]);
  const [converted] = startupCards;
  assert.ok(converted);
  assert.deepEqual((await skillCards(t, waiting)).map((m) => m.id), [converted.id]);
  assert.equal(question(converted).data?.key, choiceKey);
  assert.equal(question(converted).data?.upstreamVersion, upstreamVersion);
  assert.deepEqual(t.host.runtime.get('notices').list(), []);
  assert.equal(readFileSync(choicesFile(resolved), 'utf8'), confirmed);
  assert.equal(existsSync(choicesFile(waiting)), false);
  assert.equal(existsSync(choicesFile(gone)), false);

  await request(t, '/api/plugins/skills/reload', 'POST');
  assert.deepEqual(pending().map((m) => m.id), [converted.id]);
  writeSkill(upstream, name, 'Upstream changed without a turn or an open topic');
  const refused = await answerSkill<{ error: string }>(t, converted, 'keep-local', 409);
  assert.match(refused.error, /这张卡刚变了/);
  const waitingCards = await skillCards(t, waiting);
  assert.deepEqual(waitingCards.map((m) => m.id), [converted.id]);
  const refreshed = question(waitingCards[0]!);
  assert.equal(refreshed.rev, question(converted).rev + 1);
  const newVersion = refreshed.data?.upstreamVersion;
  assert.equal(typeof newVersion, 'string');
  assert.notEqual(newVersion, upstreamVersion);
  assert.equal(existsSync(choicesFile(waiting)), false);

  await request(t, at(resolved, 'skills/conflicts'));
  const resolvedCards = await skillCards(t, resolved);
  assert.equal(resolvedCards.length, 1);
  const resolvedCard = resolvedCards[0]!;
  const resolvedData = question(resolvedCard).data;
  assert.equal(resolvedData?.name, name);
  assert.equal(resolvedData?.upstreamVersion, newVersion);

  await setting(waiting, 'use-upstream');
  assert.deepEqual(await skillCards(t, waiting), []);
  const closed = question(t.messages.get(converted.id)!);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.note, '已在 Skill 来源中处理');
  assert.equal(t.inbox('owner').some((x) => x.messageId === converted.id), false, 'a closed card does not return as an unread message');
  assert.equal(JSON.parse(readFileSync(choicesFile(waiting), 'utf8'))[choiceKey].choice, 'use-upstream');

  await setting(waiting, null);
  assert.equal(existsSync(choicesFile(waiting)), false);
  const reopenedCards = await skillCards(t, waiting);
  assert.equal(reopenedCards.length, 1);
  const reopened = reopenedCards[0]!;
  assert.notEqual(reopened.id, converted.id);
  assert.equal(question(reopened).data?.upstreamVersion, newVersion);
  await renamePath(local(waiting), join(waiting.dir, 'tmp', name));
  await request(t, at(waiting, 'skills/conflicts'));
  assert.deepEqual(pending().map((m) => m.id), [resolvedCard.id]);
  const withdrawn = question(t.messages.get(reopened.id)!);
  assert.equal(withdrawn.state, 'closed');
  assert.equal(withdrawn.note, 'Skill 来源冲突已消失');
  assert.equal(t.inbox('owner').some((x) => x.messageId === reopened.id), false);
  assert.equal(existsSync(choicesFile(waiting)), false);
  assert.deepEqual(t.messages.withPart({ type: 'card', topicId: gone.id }).filter((message) => question(message).state === 'pending'), []);
  await t.close();
});

test('installed Skill files are picked up by session refresh and the existing source card', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Installed sources' });
  const member = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const name = 'installed-guide';
  const install = async (body: string, options: object = {}) => {
    const content = `---\nname: ${name}\ndescription: Example\n---\n\n${body}\n`;
    await request(t, '/api/skills/install', 'POST', { source: { kind: 'upload', filename: 'SKILL.md', content }, ...options });
    return content;
  };
  const link = join(topic.dir, '.plain', 'skills', name);
  const before = await turn(t, topic, member);
  const upstream = await install('First global version');
  const global = await turn(t, topic, member);
  assert.equal(global.sessionId, before.sessionId);
  assert.notEqual(global.startedAt, before.startedAt);
  assert.equal(readlinkSync(link), join(t.home, 'skills', name));
  assert.equal((await skillRead(t, topic, member, name)).text, upstream);

  const local = await install('Local version', { scope: 'topic', topicId: topic.id, replace: true });
  const localInstance = await turn(t, topic, member);
  assert.equal(localInstance.sessionId, before.sessionId);
  assert.notEqual(localInstance.startedAt, global.startedAt);
  assert.equal(readlinkSync(link), join(topic.dir, 'skills', name));
  assert.equal((await skillRead(t, topic, member, name)).text, local);
  const [first] = await skillCards(t, topic);
  assert.ok(first);
  await answerSkill(t, first, 'keep-local');
  await until(() => !!outcome(t, first), 'keep-local answer to apply');
  assert.equal(outcome(t, first)?.ok, true);

  const changed = await install('Next global version', { replace: true });
  await turn(t, topic, member);
  const [next] = await skillCards(t, topic);
  assert.ok(next);
  assert.notEqual(next.id, first.id);
  assert.notEqual(question(next).data?.upstreamVersion, question(first).data?.upstreamVersion);
  await answerSkill(t, next, 'use-upstream');
  await until(() => !!outcome(t, next), 'use-upstream answer to apply');
  assert.equal(outcome(t, next)?.ok, true);
  assert.equal((await turn(t, topic, member)).sessionId, before.sessionId);
  assert.equal(readlinkSync(link), join(t.home, 'skills', name));
  assert.equal((await skillRead(t, topic, member, name)).text, changed);
  await t.close();
});

test('a stale source card answer is refused and a current card is issued', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Stale answer' });
  const name = 'stale-guide';
  writeSkill(join(t.home, 'skills', name), name, 'Upstream first version');
  writeSkill(join(topic.dir, 'skills', name), name, 'Topic-local version');
  await request(t, at(topic, 'skills/conflicts'));
  const [stale] = await skillCards(t, topic);
  assert.ok(stale);
  writeSkill(join(t.home, 'skills', name), name, 'Upstream changed version');
  t.host.runtime.get('cards').answer(stale.id, 'owner', { rev: question(stale).rev, picked: ['keep-local'] });
  await until(() => !!outcome(t, stale), 'the stale answer outcome');
  assert.equal(outcome(t, stale)?.ok, false);
  assert.equal(outcome(t, stale)?.text, 'Skill 来源已更新，请查看当前来源后再选');
  const current = (await skillCards(t, topic)).find((message) => message.id !== stale.id);
  assert.ok(current);
  assert.notEqual(question(current).data?.upstreamVersion, question(stale).data?.upstreamVersion);
  await t.close();
});

test('source cards close when a conflict disappears or their topic is archived', async () => {
  const t = await testHost();
  const name = 'archive-source';
  const skillTopic = t.topics.create({ title: 'Archived skill source' });
  writeSkill(join(t.home, 'skills', name), name, 'Global skill');
  writeSkill(join(skillTopic.dir, 'skills', name), name, 'Topic skill');
  await request(t, at(skillTopic, 'skills/conflicts'));
  const [skillCard] = await skillCards(t, skillTopic);
  assert.ok(skillCard);

  const mcpTopic = t.topics.create({ title: 'Archived MCP source' });
  await request(t, '/api/mcp', 'POST', { name, target: 'https://example.test/global' });
  await request(t, at(mcpTopic, 'mcp'), 'POST', { name, target: 'https://example.test/topic' });
  const [mcpCard] = await mcpCards(t, mcpTopic);
  assert.ok(mcpCard);

  const gone = t.topics.create({ title: 'Resolved MCP source' });
  await request(t, at(gone, 'mcp'), 'POST', { name, target: 'https://example.test/gone' });
  const [goneCard] = await mcpCards(t, gone);
  assert.ok(goneCard);
  await request(t, at(gone, 'mcp'), 'POST', { name, remove: true });
  assert.equal(question(t.messages.get(goneCard.id)!).state, 'closed');
  assert.equal(question(t.messages.get(goneCard.id)!).note, 'MCP 来源冲突已消失');

  t.topics.archive(skillTopic.id);
  t.topics.archive(mcpTopic.id);
  for (const card of [skillCard, mcpCard]) {
    assert.equal(question(t.messages.get(card.id)!).state, 'closed');
    assert.equal(question(t.messages.get(card.id)!).note, '主题已归档');
  }
  assert.deepEqual(await skillCards(t, skillTopic), []);
  assert.deepEqual(await mcpCards(t, mcpTopic), []);
  assert.deepEqual(t.host.runtime.get('notices').list().filter((notice) => notice.key?.startsWith('skills:') || notice.key?.startsWith('mcp-conflict:')), []);
  await t.close();
});

test('MCP ignores follow the upstream definition and credential version without exposing credentials', async () => {
  const { plugin, servers } = recorder();
  let t = await testHost(undefined, [plugin]);
  const topic = t.topics.create({ title: 'Versioned service' });
  const member = t.members.save({ name: 'Sample', handle: 'sample', adapter: 'recording-sources' });
  const name = 'versioned-service';
  const upstream = 'https://example.test/v1';
  const path = join(topic.dir, 'mcp-sources.json');
  const save = (target: string, env?: string, description?: string) =>
    request(t, '/api/mcp', 'POST', { name, target, env, description });
  const pending = () => mcpCards(t, topic);
  const handed = () => servers(topic).find((s) => s.name === name);
  await save(upstream, 'TOKEN=fixture-key-one\nOTHER=fixture-other');
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'local-fixture --stdio', env: 'TOKEN=fixture-local-key' });
  const opened = await turn(t, topic, member);
  const [initial] = await pending();
  assert.ok(initial);
  assert.equal(question(initial).kind, 'choice');
  assert.equal(question(initial).data?.key, name);
  assert.deepEqual(question(initial).options?.map((option) => option.id), ['keep-local', 'use-upstream']);
  assert.match(question(initial).body!, /上游版本 sha256:[a-f0-9]+/);
  const initialVersion = question(initial).data?.upstreamVersion as string;
  assert.equal((await answerAndWait(t, initial, 'keep-local')).ok, true);
  assert.match(JSON.parse(readFileSync(path, 'utf8'))[name].upstreamVersion, /^sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /fixture-key|fixture-local|fixture-other/);
  assert.deepEqual(await pending(), []);
  assert.deepEqual(await notices(t, `mcp-conflict:${topic.id}:`), []);
  await request(t, '/api/plugins/mcp/reload', 'POST');
  assert.equal((await turn(t, topic, member)).startedAt, opened.startedAt);
  assert.deepEqual(await pending(), []);
  const home = t.home;
  await t.close(true);
  t = await testHost(home, [plugin]);
  assert.equal((await turn(t, topic, member)).sessionId, opened.sessionId);
  assert.deepEqual(await pending(), []);

  await save(upstream, 'OTHER=fixture-other\nTOKEN=fixture-key-one', 'Description updated');
  await turn(t, topic, member);
  assert.deepEqual(await pending(), [], 'switching the order of headers or editing description leaves the version alone');

  await save(upstream, 'OTHER=fixture-other\nTOKEN=fixture-key-two');
  const before = instanceFor(t, topic, member);
  assert.equal((await turn(t, topic, member)).startedAt, before.startedAt);
  assert.equal(handed()?.env?.TOKEN, 'fixture-local-key');
  const [rotated] = await pending();
  assert.ok(rotated);
  assert.notEqual(question(rotated).data?.upstreamVersion, initialVersion);
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: 'keep-local', upstreamVersion: initialVersion }, 409);
  assert.equal((await answerAndWait(t, rotated, 'keep-local')).ok, true);

  await save('https://example.test/v2');
  await turn(t, topic, member);
  const [updated] = await pending();
  assert.ok(updated);
  assert.notEqual(question(updated).data?.upstreamVersion, question(rotated).data?.upstreamVersion);
  assert.equal(handed()?.env?.TOKEN, 'fixture-local-key');
  assert.equal((await answerAndWait(t, updated, 'use-upstream')).ok, true);
  assert.equal((await turn(t, topic, member)).sessionId, opened.sessionId);
  assert.equal(handed()?.url, 'https://example.test/v2');
  assert.equal(handed()?.headers?.TOKEN, 'fixture-key-two');

  await save('https://example.test/v3', 'TOKEN=fixture-key-three');
  assert.equal((await turn(t, topic, member)).sessionId, opened.sessionId);
  assert.equal(handed()?.url, 'https://example.test/v3');
  assert.equal(handed()?.headers?.TOKEN, 'fixture-key-three');
  assert.deepEqual(await pending(), []);
  const visible = await request(t, at(topic, 'mcp/sources'));
  assert.doesNotMatch(readFileSync(path, 'utf8') + JSON.stringify([visible, rotated, updated]), /fixture-key|fixture-local|fixture-other/);
  await t.close();
});

test('MCP source versions include nonempty eagerTools', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Eager source decision' });
  const member = t.members.save({ name: 'Sample', handle: 'sample', adapter: 'echo' });
  const name = 'priority-fixture';
  const saveUpstream = (eagerTools: string[]) => request(t, '/api/mcp', 'POST', { name, target: 'https://example.test/upstream', eagerTools });
  const pending = () => mcpCards(t, topic);
  await saveUpstream(['old_priority']);
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://example.test/local' });
  const [initial] = await pending();
  assert.ok(initial);
  const initialVersion = question(initial).data?.upstreamVersion;
  assert.equal((await answerAndWait(t, initial, 'keep-local')).ok, true);
  assert.deepEqual(await pending(), []);
  await turn(t, topic, member);
  await saveUpstream(['new_priority']);
  await turn(t, topic, member);
  const [changed] = await pending();
  assert.ok(changed);
  assert.notEqual(question(changed).data?.upstreamVersion, initialVersion);
  const visible = await request<{ sources: { name: string; choice: string | null; effective: { kind: string } }[] }>(t, at(topic, 'mcp/sources'));
  const current = visible.sources.find((source) => source.name === name);
  assert.equal(current?.choice, null);
  assert.equal(current?.effective.kind, 'topic');
  await t.close();
});

const recorder = () => {
  const inputs = new Map<string, StartInput>();
  const plugin: Plugin = {
    name: 'adapter-recording-sources',
    start(ctx) {
      ctx.implement('adapter', { name: 'recording-sources', adapter: {
        ...echoAdapter,
        open(channel) {
          const client = echoAdapter.open(channel);
          return { ...client, start(input) { inputs.set(channel.topicId, input); return client.start(input); } };
        },
      } });
    },
  };
  return { plugin, servers: (topic: Topic) => inputs.get(topic.id)!.mcpServers };
};

test('topic MCP definitions use separate credentials and choices, and children resolve the nearest source', async () => {
  const { plugin, servers } = recorder();
  let t = await testHost(undefined, [plugin]);
  const project = testDirectory('shared-mcp-project-');
  const parent = t.topics.create({ title: 'parent' });
  const one = t.topics.create({ title: 'one', parentId: parent.id, refs: [{ path: project }] });
  const two = t.topics.create({ title: 'two', refs: [{ path: project }] });
  const member = t.members.save({ name: 'Sample', handle: 'sample', adapter: 'recording-sources' });
  const name = 'catalog';
  const save = (t: Host, topic: Topic | undefined, target: string, env: string) =>
    request(t, topic ? at(topic, 'mcp') : '/api/mcp', 'POST', { name, target, env });
  const server = (topic: Topic) => servers(topic).find((s) => s.name === name);
  const prefix = (topic: Topic) => `mcp-conflict:${topic.id}:`;
  const global = { name, external: true, url: 'https://example.test/global', headers: { Authorization: 'global-secret' } };
  const inherited = { name, external: true, command: 'C:\\Program Files\\catalog-parent.exe', args: ['--stdio', 'catalog path\\', ''], env: { TOKEN: 'parent-secret' } };
  const parentTarget = '"C:\\Program Files\\catalog-parent.exe" --stdio "catalog path\\" ""';
  const local = { name, external: true, url: 'https://example.test/one', headers: { Authorization: 'one-secret' } };
  const other = { name, external: true, command: 'catalog-two', args: ['--stdio'], env: { TOKEN: 'two-secret' } };
  await save(t, undefined, global.url, 'Authorization=global-secret');
  await save(t, parent, parentTarget, 'TOKEN=parent-secret');
  await save(t, one, local.url, 'Authorization=one-secret');
  await save(t, two, 'catalog-two --stdio', 'TOKEN=two-secret');
  const initial = await turn(t, one, member);
  const sibling = await turn(t, two, member);
  assert.deepEqual(server(one), local);
  assert.deepEqual(server(two), other);
  const sources = await request<{ sources: { name: string; effective: { kind: string }; upstream: { kind: string; path: string; target: string } }[] }>(t, at(one, 'mcp/sources'));
  assert.equal(sources.sources.find((s) => s.name === name)?.effective.kind, 'topic');
  const upstream = sources.sources.find((s) => s.name === name)!.upstream;
  assert.equal(upstream.path, join(parent.dir, 'mcp.json'));
  assert.equal(upstream.target, parentTarget);
  await request(t, at(parent, 'mcp'), 'POST', { name, target: upstream.target });
  const pdl = Object.fromEntries((await request<{ plugin: string; inserts?: { anchor: string }[] }[]>(t, '/api/console/pdl')).map((row) => [row.plugin, row]));
  assert.equal(pdl.mcp?.inserts?.[0]?.anchor, 'topic.config.sections');
  const oneSource = (await request<{ sources: { name: string; text?: string }[] }>(t, at(one, 'mcp/sources'))).sources.find((s) => s.name === name);
  assert.match(oneSource?.text ?? '', /example\.test\/one[\s\S]*catalog-parent/);
  const secretFile = join(t.home, 'secrets', 'mcp.json');
  assertPrivateFile(secretFile);
  const persisted = () => JSON.parse(readFileSync(secretFile, 'utf8'));
  assert.deepEqual(persisted(), {
    [name]: { headers: global.headers },
    [`topic:${parent.id}:${name}`]: { env: inherited.env },
    [`topic:${one.id}:${name}`]: { headers: local.headers },
    [`topic:${two.id}:${name}`]: { env: other.env },
  });
  const publicState = await Promise.all(['/api/mcp', at(one, 'mcp/sources'), at(two, 'mcp/sources'), '/api/notices'].map((path) => request(t, path)));
  for (const topic of [one, two, parent]) assert.doesNotMatch(readFileSync(join(topic.dir, 'mcp.json'), 'utf8'), /-secret/);
  assert.doesNotMatch(JSON.stringify(publicState), /-secret/);
  assert.equal(existsSync(join(project, 'mcp.json')), false);

  const [oneCard] = await mcpCards(t, one);
  const [twoCard] = await mcpCards(t, two);
  assert.ok(oneCard && twoCard);
  assert.equal(question(oneCard).data?.key, name);
  assert.deepEqual(question(oneCard).options?.map((option) => option.id), ['keep-local', 'use-upstream']);
  assert.equal((await answerAndWait(t, oneCard, 'use-upstream')).ok, true);
  assert.equal((await answerAndWait(t, twoCard, 'keep-local')).ok, true);
  assert.deepEqual(await notices(t, prefix(one)), []);
  assert.deepEqual(await notices(t, prefix(two)), []);
  const switched = await turn(t, one, member);
  assert.notEqual(switched.startedAt, initial.startedAt);
  assert.equal(switched.sessionId, initial.sessionId);
  assert.deepEqual(server(one), inherited);
  assert.equal((await turn(t, two, member)).startedAt, sibling.startedAt);
  assert.deepEqual(server(two), other);

  await t.host.runtime.disable('mcp');
  await t.host.runtime.enable('mcp');
  assert.equal((await turn(t, one, member)).startedAt, switched.startedAt);
  assert.deepEqual(await mcpCards(t, one), []);
  assert.deepEqual(await mcpCards(t, two), []);
  assert.deepEqual(await notices(t, prefix(one)), []);
  assert.deepEqual(await notices(t, prefix(two)), []);
  const home = t.home;
  await t.close(true);
  t = await testHost(home, [plugin]);
  assert.equal((await turn(t, one, member)).sessionId, switched.sessionId);
  await turn(t, two, member);
  assert.deepEqual(server(one), inherited);
  assert.deepEqual(server(two), other);
  assert.deepEqual(await mcpCards(t, one), []);
  assert.deepEqual(await mcpCards(t, two), []);
  assert.deepEqual(await notices(t, prefix(one)), []);
  assert.deepEqual(await notices(t, prefix(two)), []);

  await request(t, at(one, 'mcp/conflict'), 'POST', { name, choice: 'keep-local' });
  const kept = await turn(t, one, member);
  assert.equal(kept.sessionId, initial.sessionId);
  assert.deepEqual(server(one), local);
  await request(t, at(one, 'mcp'), 'POST', { name, remove: true });
  await turn(t, one, member);
  assert.deepEqual(server(one), inherited);
  assert.equal(existsSync(join(one.dir, 'mcp-sources.json')), false);
  assert.equal(Object.hasOwn(persisted(), `topic:${one.id}:${name}`), false);
  await request(t, `/api/topics/${two.id}`, 'DELETE');
  assert.equal(Object.hasOwn(persisted(), `topic:${two.id}:${name}`), false);
  assert.deepEqual(persisted()[name], { headers: global.headers });
  assert.deepEqual(persisted()[`topic:${parent.id}:${name}`], { env: inherited.env });

  const linked = t.topics.create({ title: 'shared file', refs: [{ path: project }] });
  const projectFile = join(project, 'mcp.json');
  writeFileSync(projectFile, '[]');
  symlinkSync(projectFile, join(linked.dir, 'mcp.json'));
  await request(t, at(linked, 'mcp'), 'POST', { name, target: local.url, env: 'Authorization=unused' }, 409);
  assert.equal(readFileSync(projectFile, 'utf8'), '[]');
  assert.equal(Object.hasOwn(persisted(), `topic:${linked.id}:${name}`), false);
  await t.close();
});

test('the native MCP choice suppresses only its same-named external service and restores it when the native entry goes away', async () => {
  const { plugin, servers } = recorder();
  const t = await testHost(undefined, [plugin]);
  const topic = t.topics.create({ title: 'native' });
  const member = t.members.save({ name: 'Sample', handle: 'sample', adapter: 'recording-sources' });
  const path = join(topic.dir, '.mcp.json');
  const name = 'shared';
  const native = { command: 'native-client', args: [], env: { TOKEN: 'native-value' } };
  const disk = (definition: object) => JSON.stringify({ mcpServers: { [name]: definition, hostlet: native, plans: native, 'native-only': native } });
  writeFileSync(path, disk(native));
  await request(t, '/api/mcp', 'POST', { name, target: 'https://example.test/upstream', env: 'TOKEN=upstream-secret' });
  for (const scope of ['/api/mcp', at(topic, 'mcp')]) {
    for (const reserved of ['hostlet', 'plans']) await request(t, scope, 'POST', { name: reserved, target: 'invalid-shadow' }, 400);
  }
  const first = await turn(t, topic, member);
  assert.deepEqual(servers(topic).map((s) => s.name).sort(), ['hostlet', 'plans']);
  assert.equal(servers(topic).find((s) => s.name === 'hostlet')?.url, t.host.url + '/mcp/hostlet');
  assert.match(servers(topic).find((s) => s.name === 'hostlet')?.headers?.Authorization ?? '', /^Bearer /);
  const prefix = `mcp-conflict:${topic.id}:`;
  const [conflict] = await mcpCards(t, topic);
  assert.ok(conflict);
  assert.equal(question(conflict).data?.key, name);
  assert.equal(question(conflict).data?.kind, 'native');
  assert.ok(question(conflict).body!.includes(path));
  assert.match(question(conflict).body!, /native-client[\s\S]*upstream/);
  assert.deepEqual(question(conflict).options?.map((option) => option.id), ['keep-local', 'use-upstream']);
  assert.doesNotMatch(JSON.stringify(await request(t, at(topic, 'mcp/sources'))), /native-value|native-only/);

  assert.equal((await answerAndWait(t, conflict, 'use-upstream')).ok, true);
  assert.deepEqual(await notices(t, prefix), []);
  const upstream = await turn(t, topic, member);
  assert.equal(upstream.sessionId, first.sessionId);
  assert.notEqual(upstream.startedAt, first.startedAt);
  assert.deepEqual(servers(topic).find((s) => s.name === name), { name, external: true, url: 'https://example.test/upstream', headers: { TOKEN: 'upstream-secret' } });
  assert.equal(readFileSync(path, 'utf8'), disk(native));
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: 'keep-local' });
  const local = await turn(t, topic, member);
  assert.equal(local.sessionId, first.sessionId);
  assert.equal(servers(topic).some((s) => s.name === name), false);
  writeFileSync(path, disk({ ...native, args: ['changed'] }));
  const edited = await turn(t, topic, member);
  assert.notEqual(edited.startedAt, local.startedAt, 'selected native file changes are picked up even without an injected server');
  assert.equal(edited.sessionId, local.sessionId);
  assert.deepEqual(await mcpCards(t, topic), []);
  assert.deepEqual(await notices(t, prefix), []);
  await renamePath(path, join(topic.dir, 'tmp', 'native.json'));
  assert.equal((await turn(t, topic, member)).sessionId, first.sessionId);
  assert.equal(servers(topic).find((s) => s.name === name)?.url, 'https://example.test/upstream');
  assert.equal(existsSync(join(topic.dir, 'mcp-sources.json')), false);
  assert.deepEqual(await notices(t, prefix), []);
  await t.close();
});

function sourceChoiceFixture(read: (topic: Topic) => unknown) {
  const topic = { id: 'top_test', dir: '/tmp/topic', title: 't', archivedAt: null, deletedAt: null } as Topic;
  const sent: Message[] = [];
  const closed: [string, string | undefined][] = [];
  let answering: ((arg: { message: Message; card: Card; answer: { picked: string[] } }) => Promise<{ ok: boolean; text?: string }>) | undefined;
  let answeringListener: ((arg: { message: Message; accept: (consume: typeof answering) => void }) => void) | undefined;
  const cards = {
    onRefresh: () => () => undefined,
    pending: () => sent.filter((message) => question(message).state === 'pending'),
    send: ({ card }: { card: Record<string, unknown> }) => {
      const message = { id: `card-${sent.length + 1}`, topicId: topic.id, from: { kind: 'member', id: 'test' }, parts: [{ type: 'card', rev: 0, state: 'pending', ...card }] } as Message;
      sent.push(message);
      return message;
    },
    update: (id: string, patch: Record<string, unknown>) => {
      const message = sent.find((item) => item.id === id)!;
      message.parts[0] = { ...message.parts[0], ...patch, rev: question(message).rev + 1 } as Message['parts'][number];
    },
    close: (id: string, note?: string) => {
      const message = sent.find((item) => item.id === id)!;
      question(message).state = 'closed';
      question(message).note = note;
      closed.push([id, note]);
    },
  };
  const ctx = {
    runtime: { ready: true, onError: () => undefined },
    get: () => ({ get: () => topic }),
    when: (name: string, use?: (value: typeof cards) => unknown) => name === 'cards' ? (use ? use(cards) : cards) : undefined,
    onReady: (fn: () => unknown) => { void fn(); return () => undefined; },
    on: (event: string, listener: (arg: { message: Message; accept: (consume: typeof answering) => void }) => void) => {
      if (event === 'card.answering') answeringListener = listener;
    },
  };
  const sender = { kind: 'member', id: 'test' } as const;
  const helper = sourceChoices(ctx as never, {
    sender, label: 'Test', read: read as never,
    store: (_topic, decisions) => { fixture.stored = structuredClone(decisions); },
    chosen: () => undefined,
  });
  const fixture = {
    topic, sent, closed, helper,
    answering: (message: Message) => {
      answeringListener!({ message, accept: (consume) => { answering = consume; } });
      return answering!;
    },
    stored: {} as Record<string, { upstreamVersion: string }>,
  };
  return fixture;
}

test('a source answer cannot bind a version read by a later request', async () => {
  const name = 'version-race';
  const versions = ['v1', 'v1', 'v2'];
  let reads = 0;
  const fixture = sourceChoiceFixture(() => {
    const upstreamVersion = versions[Math.min(reads++, versions.length - 1)]!;
    return { conflicts: [{ key: name, kind: 'topic', name, localPath: 'local', upstream: 'up', upstreamVersion, choices: ['keep-local'], title: 't', body: 'b' }], decisions: structuredClone(fixture.stored) };
  });
  const { topic, sent, helper } = fixture;
  await helper.refresh(topic);
  const message = sent[0]!;
  const consume = fixture.answering(message);
  assert.ok(consume);
  const result = await consume({ message, card: question(message), answer: { picked: ['keep-local'] } });
  assert.equal(result.ok, true);
  await helper.refresh(topic);
  assert.notEqual(fixture.stored[name]?.upstreamVersion, 'v2');
  const current = sent.at(-1)!;
  assert.equal(question(current).state, 'pending');
  assert.equal(question(current).data?.upstreamVersion, 'v2');
});

test('concurrent source choices for one topic keep every decision', async () => {
  const conflicts = ['one', 'two'].map((name) => ({ key: name, kind: 'topic', name, localPath: 'local', upstream: 'up', upstreamVersion: 'v1', choices: ['keep-local'], title: 't', body: 'b' }));
  const fixture = sourceChoiceFixture(() => ({ conflicts, decisions: structuredClone(fixture.stored) }));
  await Promise.all(conflicts.map(({ key }) => fixture.helper.choose(fixture.topic, key, 'keep-local')));
  assert.deepEqual(Object.keys(fixture.stored).sort(), ['one', 'two']);
  assert.equal(fixture.sent.some((message) => question(message).state === 'pending'), false);
});

test('archiving a topic while sources are read refuses the write', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fixture = sourceChoiceFixture(async () => {
    await gate;
    return { conflicts: [{ key: 'one', kind: 'topic', name: 'one', localPath: 'local', upstream: 'up', upstreamVersion: 'v1', choices: ['keep-local'], title: 't', body: 'b' }], decisions: {} };
  });
  const choosing = fixture.helper.choose(fixture.topic, 'one', 'keep-local');
  fixture.topic.archivedAt = Date.now();
  release();
  await assert.rejects(choosing, { status: 409, message: '主题已归档' });
  assert.deepEqual(fixture.stored, {});
});

test('parallel MCP source selections through the operation keep both decisions', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Parallel MCP source choices' });
  const names = ['parallel-alpha', 'parallel-beta'];
  for (const name of names) {
    await request(t, '/api/mcp', 'POST', { name, target: 'https://upstream.example.test/mcp' });
    await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://local.example.test/mcp' });
  }
  await Promise.all(names.map((name) => request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: 'keep-local' })));
  const decisions = JSON.parse(readFileSync(join(topic.dir, 'mcp-sources.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(decisions).sort(), [...names].sort());
  assert.deepEqual(await mcpCards(t, topic), []);
  await t.close();
});

test('an MCP source choice for the name __proto__ is saved as its own decision', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Prototype-named MCP source' });
  await request(t, '/api/mcp', 'POST', { name: '__proto__', target: 'https://upstream.example.test/mcp' });
  await request(t, at(topic, 'mcp'), 'POST', { name: '__proto__', target: 'https://local.example.test/mcp' });
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name: '__proto__', choice: 'keep-local' });
  const decisions = JSON.parse(readFileSync(join(topic.dir, 'mcp-sources.json'), 'utf8')) as Record<string, { choice: string }>;
  assert.ok(Object.hasOwn(decisions, '__proto__'));
  assert.equal(decisions['__proto__'].choice, 'keep-local');
  assert.deepEqual(await mcpCards(t, topic), []);
  await t.close();
});

test('topic storage inventory and cleanup treat mcp.json, mcp-sources.json and .mcp.json as protected records', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'MCP record protection' });
  const name = 'protected-mcp';
  await request(t, '/api/mcp', 'POST', { name, target: 'https://upstream.example.test/mcp' });
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://local.example.test/mcp', env: 'Authorization=Bearer keep-me' });
  await request(t, at(topic, 'mcp/conflict'), 'POST', { name, choice: 'keep-local' });
  writeFileSync(join(topic.dir, '.mcp.json'), JSON.stringify({ mcpServers: { nativeOnly: { url: 'https://native.example.test/mcp' } } }));
  writeFileSync(join(topic.dir, 'scratch.txt'), 'disposable');

  const report = await request<{
    topics: { id: string; categories: Record<string, { revision?: string }>; items: { path: string }[] }[];
  }>(t, '/api/host/storage');
  const row = report.topics.find((entry) => entry.id === topic.id)!;
  assert.deepEqual(row.items.map((item) => item.path), ['scratch.txt']);

  const cleanJob = await request<{ id: string }>(t, '/api/host/storage/clean', 'POST', {
    topics: [{ topicId: topic.id, category: 'file', revision: row.categories.file!.revision }],
  });
  let cleanDone = false;
  const offClean = t.watchPush('storage.clean', (event) => {
    const job = (event as { items?: { id: string; status: string }[] }).items?.[0];
    if (job?.id === cleanJob.id && job.status === 'done') cleanDone = true;
  });
  try {
    const current = await request<{ job: { id: string; status: string } | null }>(t, '/api/host/storage/clean');
    if (current.job?.id === cleanJob.id && current.job.status === 'done') cleanDone = true;
    await until(() => cleanDone, 'background storage cleanup to finish');
  } finally {
    offClean();
  }
  assert.equal(existsSync(join(topic.dir, 'scratch.txt')), false);
  assert.equal(existsSync(join(topic.dir, 'mcp.json')), true);
  assert.equal(existsSync(join(topic.dir, 'mcp-sources.json')), true);
  assert.equal(existsSync(join(topic.dir, '.mcp.json')), true);
  const kept = JSON.parse(readFileSync(join(t.home, 'secrets', 'mcp.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(kept[`topic:${topic.id}:${name}`], { headers: { Authorization: 'Bearer keep-me' } });
  await t.close();
});

test('missing topic mcp.json on session start does not wipe secrets/mcp.json until explicit removal or topic deletion', async () => {
  const { plugin } = recorder();
  const t = await testHost(undefined, [plugin]);
  const member = t.members.save({ name: 'Echo', handle: 'echo', adapter: 'recording-sources' });
  const topic = t.topics.create({ title: 'Secret resilience' });
  const name = 'resilient-mcp';
  await request(t, at(topic, 'mcp'), 'POST', { name, target: 'https://local.example.test/mcp', env: 'Authorization=Bearer preserve-me' });
  const secretFile = join(t.home, 'secrets', 'mcp.json');
  const secretKey = `topic:${topic.id}:${name}`;
  const persisted = () => JSON.parse(readFileSync(secretFile, 'utf8')) as Record<string, unknown>;

  unlinkSync(join(topic.dir, 'mcp.json'));
  await turn(t, topic, member);
  assert.deepEqual(persisted()[secretKey], { headers: { Authorization: 'Bearer preserve-me' } });

  await request(t, at(topic, 'mcp'), 'POST', { name, remove: true });
  assert.equal(Object.hasOwn(persisted(), secretKey), false);
  await t.close();
});

test('saving or removing a topic MCP service with missing mcp.json only touches the target secret while topic deletion still sweeps the topic', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Target-scoped topic MCP secrets' });
  const key = (name: string) => `topic:${topic.id}:${name}`;
  const secretFile = join(t.home, 'secrets', 'mcp.json');
  const persisted = () => JSON.parse(readFileSync(secretFile, 'utf8')) as Record<string, unknown>;

  await request(t, at(topic, 'mcp'), 'POST', { name: 'svc-one', target: 'https://one.example.test/mcp', env: 'Authorization=Bearer one-secret' });
  await request(t, at(topic, 'mcp'), 'POST', { name: 'svc-two', target: 'https://two.example.test/mcp', env: 'Authorization=Bearer two-secret' });
  unlinkSync(join(topic.dir, 'mcp.json'));

  // Saving a third service while mcp.json is missing must keep the two earlier secrets intact.
  await request(t, at(topic, 'mcp'), 'POST', { name: 'svc-three', target: 'https://three.example.test/mcp', env: 'Authorization=Bearer three-secret' });
  assert.deepEqual(persisted()[key('svc-one')], { headers: { Authorization: 'Bearer one-secret' } });
  assert.deepEqual(persisted()[key('svc-two')], { headers: { Authorization: 'Bearer two-secret' } });
  assert.deepEqual(persisted()[key('svc-three')], { headers: { Authorization: 'Bearer three-secret' } });

  // Removing only svc-one while mcp.json is still missing svc-two must remove only svc-one.
  await request(t, at(topic, 'mcp'), 'POST', { name: 'svc-one', remove: true });
  assert.equal(Object.hasOwn(persisted(), key('svc-one')), false);
  assert.deepEqual(persisted()[key('svc-two')], { headers: { Authorization: 'Bearer two-secret' } });
  assert.deepEqual(persisted()[key('svc-three')], { headers: { Authorization: 'Bearer three-secret' } });

  // Deleting the topic still sweeps every remaining secret belonging to that topic.
  await request(t, `/api/topics/${topic.id}`, 'DELETE');
  assert.equal(Object.hasOwn(persisted(), key('svc-two')), false);
  assert.equal(Object.hasOwn(persisted(), key('svc-three')), false);
  await t.close();
});
