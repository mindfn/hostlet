import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { address } from '../src/core/address.ts';
import { HttpError } from '../src/core/entry.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import type { Plan } from '../src/plugins/plans/index.ts';
import { planRefs, withPrerequisites } from '../src/plugins/plans/dependencies.ts';
import { planProgress } from '../src/plugins/plans/progress.ts';
import { directoryDigest, directoryDigestAsync, directoryDigestCached } from '../src/plugins/plans/acceptance.ts';
import { topicPathResource, topicResource } from '../src/core/resource.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { captureRegistrations, pauseTurnInput, runSessionInit, runSessionMcp, runTurnInit, testDirectory, testHost, until, writePluginSettings, topicContext } from './helpers.ts';
import type { MemorySource } from '../src/sdk/contracts.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

test('the plans page and workbench share search, counted states, lineage and rows with hover actions', () => {
  const { views, rows, inserts } = JSON.parse(readFileSync(new URL('../src/plugins/plans/console/pdl.json', import.meta.url), 'utf8'));
  assert.equal(views['page.plans'].blocks[1].id, 'hl.plans');
  assert.equal(views['ws.plans'].blocks[0].id, 'hl.plans');
  const [sections, search, states, , , graph, open, closed, settings] = views['hl.plans'].blocks;
  assert.deepEqual([sections.items[0].type, settings.id, settings.when], ['seg', 'config.group', '$.settingsShown']);
  assert.equal(search.type, 'toolbar');
  assert.equal(search.items[0].use, 'labelSearch');
  assert.deepEqual([search.items[1].type, search.items[1].change, search.items[1].when],
    ['select', 'plugin:plans/hlPlansGroupBy', '$.list']);
  assert.equal(search.items[2].act, 'plugin:plans/hlPlansToggleView');
  assert.deepEqual([states.type, states.items.map((item: { type: string }) => item.type)], ['toolbar', ['seg']]);
  assert.deepEqual([graph.use, graph.when, open.when, closed.when], ['graph', '$.graph', '$.list', '$.historyList']);
  assert.deepEqual([open.id, open.row, closed.id, closed.row], ['hl-plans', 'plans.row', 'hl-plans', 'plans.row'], 'the board and the overview share one row template');
  assert.deepEqual([open.pagination, open.next], [{ resetOn: '$.filterKey' }, undefined], 'the open plans are all at hand');
  assert.deepEqual([closed.from, closed.next.act, closed.next.when], ['$.history', 'plugin:plans/hlPlansMore', '$.more.is'], 'the closed ones come a page at a time');
  const row = rows['plans.row'];
  assert.equal(row.cols, undefined, 'the plan actions use the standard hover area');
  assert.deepEqual(row.acts.map((action: { act: string }) => action.act), [
    'plugin:plans/hlPlanEdit', 'plugin:plans/hlPlanGo', 'plugin:plans/hlPlanDone', 'plugin:plans/hlPlanDefer', 'plugin:plans/hlPlanDrop',
  ]);
  assert.deepEqual([row.acts[1].icon, row.acts[1].label], ['@goIcon', '@goLabel']);
  assert.deepEqual([row.acts[0].when, row.acts[4].when], ['@canEdit', '@canEdit'], 'a plan on another host has neither');
  assert.equal(row.acts[2].when, '@canDone');
  assert.equal(row.acts[3].when, '@canDefer');
  assert.equal(row.acts[4].why.of, '@dropped');
  // The overview gets an "in progress" section from the plugin, with the same rows, and none when nothing is in progress.
  const overview = inserts.find((insert: { anchor: string }) => insert.anchor === 'overview.sections');
  assert.equal(overview.node.blocks[0].id, 'hl.plans.overview');
  const section = views['hl.plans.overview'].blocks[0];
  assert.deepEqual([section.type, section.when], ['section', '$.visible']);
  assert.ok(JSON.stringify(section).includes('"row":"plans.row"'));
});

/** A member's tool, called at the MCP address the host would hand to its CLI. */
async function tool(t: Host, topicId: string, memberId: string, server: string, name: string, args: unknown = {}) {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member: t.members.get(memberId)! });
  const { url, headers } = servers.find((s) => s.name === server)!;
  const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
}
const invoke = (t: Host, topicId: string, memberId: string, name: string, args: unknown = {}) => tool(t, topicId, memberId, 'hostlet', 'host_invoke', { name, args });
async function api(t: Host, method: string, path: string, body?: unknown) {
  const res = await fetch(`${t.host.runtime.get('entry').url}${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}
const kept = (t: Host, topicId: string): Plan[] => {
  const file = join(t.topics.get(topicId)!.dir, 'plans.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).items : [];
};
const idle = (t: Host, topicId: string) => until(() => t.a2a.live(topicId).length === 0, 'the turn to end');
const said = (t: Host, topicId: string) => t.history(topicId).filter((line) => line.startsWith('plans: '));
const planLink = (id: string, title: string) => `[「${title}」](#plans/${id})`;
const summaryDoc = (topic: { id: string }) => ({ resource: topicPathResource(topic.id, 'summary.md') });
const sourceAt = (url: string) => JSON.parse(decodeURIComponent(url.split('?source=')[1]!));

test('a member asks for the plans of one topic or of all, wherever it is', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const here = t.topics.create({ title: 'Here' }), there = t.topics.create({ title: 'There' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  for (const topic of [here, there]) {
    const { message } = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'later', targets: [] });
    await entry.invoke('plans.note', { topic: topic.id, title: topic.title, message: message.id }, {});
  }
  const titles = async (args: object) => (await entry.invoke('plans.list', args, { member: ann, topicId: here.id }) as { title: string }[]).map(({ title }) => title).sort();
  assert.deepEqual(await titles({}), ['Here', 'There'], 'no topic is taken for granted');
  assert.deepEqual(await titles({ topic: there.id }), ['There']);
});

test('a member notes what is put off in its topic, from the message it answers; the plans list and the member’s topic context show it', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const [above, other] = [t.topics.create({ title: '上面' }), t.topics.create({ title: '别处' })];
  const here = t.topics.create({ title: '接口', parentId: above.id });
  const asked = t.say(here.id, '晋升这个现在没必要做，可以 mark 一下\n!slow 40').message;
  await until(() => t.a2a.live(here.id).length === 1, 'the member to start');
  const answer = await tool(t, here.id, ann.id, 'plans', 'plan_note', { title: '接口按调用量晋升成工具' });
  assert.match(answer, /^记下了：「接口按调用量晋升成工具」，编号 plan_\w+，在主题「上面 › 接口」里。$/);
  const id = /plan_\w+/.exec(answer)![0];
  assert.match(await tool(t, here.id, ann.id, 'plans', 'plan_note', { title: ' ' }), /要有一句话的标题/);
  assert.match(await invoke(t, here.id, ann.id, 'plans.note', { topic: other.id, title: '别处的事' }), /做的是你所在的主题，不带 topic/);
  await idle(t, here.id);

  const [plan] = kept(t, here.id);
  assert.deepEqual([plan!.id, plan!.title, plan!.state, plan!.from], [id, '接口按调用量晋升成工具', 'later', { message: `chat-${here.id}/${asked.id}` }], 'kept in the folder of the topic that raised it');
  assert.deepEqual(plan!.trail.map((step) => [step.what, step.by]), [['noted', ann.id]]);

  // A person notes one too, and has to say where it comes from: there is no turn to read it off.
  assert.equal((await api(t, 'POST', `/api/topics/${here.id}/plans`, { title: '没有出处' })).status, 400);
  assert.equal((await api(t, 'POST', `/api/topics/${here.id}/plans`, { title: 'x', message: 'msg_none' })).status, 400);
  assert.equal((await api(t, 'POST', `/api/topics/${here.id}/plans`, { title: 'x', doc: 'artifacts/rfc-宿主接口.md' })).status, 400);
  const doc = { resource: topicResource(here.id, 'rfc-宿主接口.md'), section: '没做的' };
  const mine = await api(t, 'POST', `/api/topics/${here.id}/plans`, { title: '控制台要有接口页', doc });
  assert.deepEqual([mine.status, mine.body.from, mine.body.trail[0].by], [200, { doc }, 'owner']);

  const aboutHere = String(await t.host.runtime.get('entry').say('topics.about', { id: here.id }, {}));
  assert.match(aboutHere, new RegExp(`规划：[\\s\\S]*- 接口按调用量晋升成工具（${id}）：记着　· 出处：用户：「晋升这个现在没必要做，可以 mark 一下 !slow 40」　· Ann 记的`));
  assert.match(aboutHere, new RegExp(`- 控制台要有接口页（${mine.body.id}）：记着　· 出处：接口 › artifacts/rfc-宿主接口\\.md「没做的」（原件不可用）`));
  const aboutOther = String(await t.host.runtime.get('entry').say('topics.about', { id: other.id }, {}));
  assert.match(aboutOther, /规划：（还没有）/, 'another topic has none');

  const all = (await api(t, 'GET', '/api/plans')).body;
  assert.deepEqual(all.map((p: { id: string; topicId: string }) => [p.id, p.topicId]), [[id, here.id], [mine.body.id, here.id]]);
  assert.equal('topic' in all[0], false, 'the page names the home topic from topicId');
  assert.equal((await api(t, 'GET', `/api/plans?topic=${other.id}`)).body.length, 0);
  const listed = await invoke(t, other.id, ann.id, 'plans.list');
  assert.match(listed, new RegExp(`^「上面 › 接口」（${here.id}）\n- \\[记着\\] 接口按调用量晋升成工具（${id}） · 出处：#chat-${here.id}/${asked.id} 用户：`), 'a member anywhere sees every topic\'s');
  await t.close();
});

test('done or dropped, a plan stays, with who decided, where and why; a change made from elsewhere leaves a line in the topic that raised it', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const [home, other] = [t.topics.create({ title: '提的地方' }), t.topics.create({ title: '别处' })];
  const id = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '做个按钮', doc: summaryDoc(home) })).body.id as string;

  const dropped = await api(t, 'PATCH', `/api/plans/${id}`, { state: 'dropped', why: '用不上' });
  assert.deepEqual([dropped.status, dropped.body.state], [200, 'dropped']);
  assert.deepEqual(kept(t, home.id)[0]!.trail.map((step) => [step.what, step.by, step.why]), [['noted', 'owner', undefined], ['dropped', 'owner', '用不上']], 'it is still there');
  assert.deepEqual(said(t, home.id), [`plans: 用户 把规划${planLink(id, '做个按钮')}标成了不做了：用不上。`]);
  assert.deepEqual((await api(t, 'GET', '/api/plans')).body, [], 'what is listed without asking is what is still open');
  assert.deepEqual((await api(t, 'GET', `/api/plans?topic=${home.id}&closed=true`)).body.map((p: Plan) => [p.id, p.state]), [[id, 'dropped']]);
  const aboutHome = String(await t.host.runtime.get('entry').say('topics.about', { id: home.id }, {}));
  assert.match(aboutHome, /规划：（还没有）/);
  assert.match(aboutHome, new RegExp(`已了结的规划：1 条（需要时用 plan_list\\(topic: "${home.id}", closed: true\\) 查看）`));
  assert.doesNotMatch(aboutHome, new RegExp(`做个按钮（${id}）`), 'closed plans stay collapsed in topic context');

  // The member in that topic changes it while it answers: nothing is added to the channel beside its own reply, and the reply is where it was decided.
  t.say(home.id, '还是要做\n!slow 40');
  await until(() => t.a2a.live(home.id).length === 1, 'the member to start');
  const reply = t.a2a.live(home.id)[0]!.messageId;
  assert.match(await invoke(t, home.id, ann.id, 'plans.set', { id, state: 'later', title: '做个大按钮' }), /现在是记着/);
  await idle(t, home.id);
  assert.equal(said(t, home.id).length, 1);
  assert.deepEqual(kept(t, home.id)[0]!.trail.slice(2).map((step) => [step.what, step.by, step.where, step.why]), [['reopened', ann.id, `chat-${home.id}/${reply}`, undefined]]);

  // A member elsewhere marks it done: the topic that raised it is told, and where it was done is kept.
  assert.match(await invoke(t, other.id, ann.id, 'plans.set', { id, state: 'done', pinned: true }), /现在是做完/);
  assert.deepEqual([kept(t, home.id)[0]!.state, kept(t, home.id)[0]!.at, kept(t, home.id)[0]!.pinned], ['done', other.id, true]);
  assert.equal(said(t, home.id)[1], `plans: Ann 把规划${planLink(id, '做个大按钮')}标成了做完。`);
  assert.equal(said(t, other.id).length, 0);

  // Moved: it is kept in the other topic's folder from now on, and both are told.
  const moved = await api(t, 'PATCH', `/api/plans/${id}`, { topic: other.id });
  assert.deepEqual([moved.body.topicId, kept(t, home.id).length, kept(t, other.id).map((p) => p.id)], [other.id, 0, [id]]);
  assert.equal(said(t, home.id)[2], `plans: 用户 把规划${planLink(id, '做个大按钮')}挪到了主题 [别处](#chat-${other.id})。`);
  assert.equal(said(t, other.id)[0], `plans: 用户 把规划${planLink(id, '做个大按钮')}从主题 [提的地方](#chat-${home.id}) 挪到了这里。`);
  assert.equal(kept(t, other.id)[0]!.trail.at(-1)!.what, 'done', 'moving storage preserves the decision history');

  assert.equal((await api(t, 'PATCH', '/api/plans/plan_none', { state: 'done' })).status, 404);
  assert.equal((await api(t, 'PATCH', `/api/plans/${id}`, { state: 'doing' })).status, 400, 'doing is what starting it makes it');
  await t.close();
});

test('a plan is given to a member of another host, and handed on by it, as by any member of the topic', async () => {
  const got: string[] = [];
  const far = { id: 'link:far', name: 'Far', handle: 'far', kind: 'external' as const, canReceive: true };
  let shared: string;
  const link: Plugin = {
    name: 'link',
    start(ctx) {
      const members = ctx.get('members');
      members.registerChannel(ctx, {
        members: (id) => id === shared ? [far] : [],
        resolve: (id) => id === far.id ? far : undefined,
        may: (_id, { topics }) => topics.length === 1 && topics[0] === shared ? undefined : 'Only in this topic',
        async invoke({ message }) { got.push(message.content); },
      });
      members.register(ctx, { namespace: 'feed', name: 'Feed', handle: 'feed', receive: () => {} });
    },
  };
  const t = await testHost(undefined, [link]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }), home = t.topics.create({ title: 'Home' });
  shared = home.id;
  const raised = t.messages.publish({ topicId: home.id, from: { kind: 'member', id: 'owner' }, content: 'Look into it' });
  const { id } = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'It', message: raised.id })).body;
  assert.equal((await api(t, 'POST', `/api/plans/${id}/start`, { topic: home.id, member: 'link:feed' })).status, 400, 'what only passes messages on does no work');
  const started = await api(t, 'POST', `/api/plans/${id}/start`, { topic: home.id, member: 'link:far' });
  assert.deepEqual([started.body.assignee, started.body.woke], ['link:far', ['Far']]);
  await until(() => got.length === 1, 'it to be told');

  const entry = t.host.runtime.get('entry'), as = { member: t.members.actor('link:far', home.id)!, topicId: home.id };
  assert.equal((await entry.invoke('plans.set', { id, member: ann.id }, as) as { assignee: string }).assignee, ann.id);
  const line = t.messages.page(home.id).filter(({ to }) => to.includes(ann.id)).at(-1)!;
  assert.deepEqual([line.from.id, line.content.split('\n')[1]], ['plans', `- 交办人：${t.members.toldName('link:far')}`]);
  await idle(t, home.id);
  await entry.invoke('plans.set', { id, state: 'later' }, as);
  assert.equal((await entry.invoke('plans.set', { id, state: 'doing', at: home.id }, as) as { assignee: string }).assignee, 'link:far', 'it takes it on by itself');
  assert.equal(far.id, 'link:far');
  await t.close();
});

test('starting a plan hands it to a topic: a new one under its own, or one that is there; whoever is there is told what it is, where it comes from and how to mark it done', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const [home, desk] = [t.topics.create({ title: '提的地方', summary: '## 没做\n\n后续任务' }), t.topics.create({ title: '调度' })];
  const raised = t.messages.publish({ topicId: home.id, from: { kind: 'member', id: 'owner' }, content: '这个以后再做' });
  const first = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '第一件', message: raised.id })).body.id as string;
  const doc = { ...summaryDoc(home), section: '没做' };
  const second = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '第二件', doc })).body.id as string;

  // A person starts it without saying where: a topic of its own, under the one that raised it.
  const started = await api(t, 'POST', `/api/plans/${first}/start`, { member: pat.id });
  assert.deepEqual([started.status, started.body.state, started.body.woke], [200, 'doing', ['Pat']]);
  const child = t.topics.get(started.body.at)!;
  assert.deepEqual([child.title, child.parentId, child.routing], ['第一件', home.id, undefined]);
  await until(() => t.history(child.id).length === 2 && t.a2a.live(child.id).length === 0, 'the member there to answer');
  assert.equal(t.history(child.id)[0], [
    `plans: 开始做一条规划：「第一件」（${first}）`, `- 它记在主题「提的地方」（${home.id}）里。`,
    `- 出处：[用户：「这个以后再做」](#chat-${home.id}/${raised.id})，消息编号 ${raised.id}，用 message_get 读全文`,
    '- 等别人复核或答复时用 plan_set 的 waiting: { on, why } 声明，恢复时填 waiting: null；中途需机主确认或做选择时，自行发 ask_choice / 审批卡并用 where 绑到该卡（职责仍在负责人，不发结项卡）；仅交付全部完成、前后一致且无待机主选择事项时，才传 waiting: { on, why, accept: true } 交验结项（仅剩结构化机主验收项时自动发验收卡）。',
    `- 合入或上线验收后，用 plan_set 回写同一条 #plans/${first} 为 done，where 填验收回执消息编号。先不做就改回 later 并写原因；放弃用 dropped 写原因。`,
  ].join('\n'));
  assert.match(t.history(child.id)[1]!, /^pat: /);
  const kickoff = t.messages.page(child.id)[0]!;
  const answer = t.messages.page(child.id)[1]!;
  assert.equal(kickoff.threadable, true, 'plans handoff opens a floor');
  assert.deepEqual(kickoff.parts, [{ type: 'text', text: '', answerTo: pat.id }]);
  assert.equal(answer.thread, kickoff.id, 'assignee reply joins the plans handoff floor');
  assert.deepEqual(answer.to, [], 'replying to a plans handoff floor never auto-addresses owner');
  assert.deepEqual(kept(t, home.id)[0]!.trail.map((step) => [step.what, step.by, step.where]), [['noted', 'owner', undefined], ['started', 'owner', `chat-${child.id}/${kickoff.id}`], ['mentioned', pat.id, `chat-${child.id}/${answer.id}`]], 'the message that hands it over is where it started, not a mention besides; the answer that names it is one');
  assert.deepEqual(said(t, home.id), [`plans: 用户 开始做规划${planLink(first, '第一件')}：在主题 [第一件](#chat-${child.id}/${kickoff.id})。`]);
  assert.equal((await api(t, 'POST', `/api/plans/${first}/start`, {})).status, 400, 'it is being done already');
  const doing = (await api(t, 'GET', '/api/plans?state=doing')).body;
  assert.deepEqual(doing.map((p: { id: string; at: string }) => [p.id, p.at]), [[first, child.id]]);
  assert.match(String(await t.host.runtime.get('entry').say('topics.about', { id: child.id }, {})), new RegExp(`规划：[\\s\\S]*${first}`), 'the topic that does it shows it too');

  // The member that did it marks it done from where it worked.
  assert.match(await invoke(t, child.id, pat.id, 'plans.set', { id: first, state: 'done' }), /现在是做完/);
  assert.deepEqual([kept(t, home.id)[0]!.state, kept(t, home.id)[0]!.at], ['done', child.id]);
  assert.equal(said(t, home.id)[1], `plans: Pat 把规划${planLink(first, '第一件')}标成了做完。`);

  t.topics.archive(child.id);
  assert.deepEqual(await api(t, 'POST', `/api/plans/${second}/start`, { topic: child.id }), { status: 409, body: { error: '主题已归档' } });
  assert.equal(kept(t, home.id)[1]!.state, 'later');

  // A member in a topic kept for arranging the work hands one to a topic that is there: the hand-over is its own, said from where it is.
  const handed = await invoke(t, desk.id, ann.id, 'plans.start', { id: second, topic: home.id, member: 'pat' });
  assert.equal(handed, `开始了：「第二件」（${second}）在主题「提的地方」（${home.id}）里做，叫了 Pat。已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。`);
  await until(() => t.a2a.live(home.id).length === 0 && t.history(home.id).some((line) => line.startsWith('pat: ')), 'the member there to answer');
  const delivered = t.history(home.id).find((line) => line.startsWith(`ann: 开始做一条规划：「第二件」（${second}）`))!;
  const source = delivered.match(/- 出处：\[提的地方 › summary\.md「没做」\]\(#([^)]*)\)/)?.[1];
  assert.ok(source && delivered.includes(doc.resource));
  assert.deepEqual(sourceAt(source), { resource: doc.resource, locator: { text: '没做' } });
  const link = t.messages.page(desk.id)[0]!.parts[0];
  assert.ok(link?.type === 'reference' && link.dir === 'out');
  assert.equal(link.address, `chat-${home.id}/${t.messages.page(home.id).find((m) => m.from.id === ann.id)!.id}`);
  assert.deepEqual([kept(t, home.id)[1]!.state, kept(t, home.id)[1]!.at], ['doing', home.id]);
  assert.equal(said(t, home.id).length, 2, 'it is done where it is kept: the message that hands it over is there already');

  // A member that starts one in the topic it is in does it itself: nothing is said.
  const third = (await api(t, 'POST', `/api/topics/${desk.id}/plans`, { title: '第三件', doc: summaryDoc(desk) })).body.id as string;
  const before = t.history(desk.id).length;
  assert.match(await invoke(t, desk.id, ann.id, 'plans.start', { id: third, topic: desk.id }), /在主题「调度」/);
  assert.deepEqual([kept(t, desk.id)[0]!.state, kept(t, desk.id)[0]!.at, t.history(desk.id).length], ['doing', desk.id, before]);
  assert.match(await invoke(t, desk.id, ann.id, 'plans.start', { id: first }), /这条已经做完。要重新做/);
  await t.close();
});

test('noting, changing, starting or mentioning a plan emits internal plans.changed and pushes incremental summary rows', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.a2a.hold(true);
  const [home, other] = [t.topics.create({ title: '提的地方' }), t.topics.create({ title: '别处', routing: { mode: 'fix', target: ann.id } })];
  const changed: string[][] = [];
  const legacyPushes: string[] = [];
  const planPushes: { op: string; items?: { id: string; pinned?: boolean; state?: string; at?: string }[]; ids?: string[] }[] = [];
  const offInternal = t.host.runtime._listen('plans.changed', (event) => changed.push((event as { topicIds: string[] }).topicIds.slice().sort()));
  const offLegacyChanged = t.watchPush('plans.changed', () => legacyPushes.push('plans.changed'));
  const offLegacyProgress = t.watchPush('plans.progress', () => legacyPushes.push('plans.progress'));
  const offPlans = t.watchPush('plans', (event) => planPushes.push(event as typeof planPushes[number]));
  const id = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '一件事', doc: summaryDoc(home) })).body.id as string;
  assert.equal(address.item('plans', id), `plans/${id}`);
  assert.equal(address.page('plans'), 'plans');
  assert.deepEqual(changed.splice(0), [[home.id]], 'noting');
  await until(() => planPushes.some((p) => (p.op === 'replace' || p.op === 'upsert') && p.items?.some((item) => item.id === id)), 'noting pushes initial snapshot');
  planPushes.length = 0;

  assert.equal((await api(t, 'PATCH', `/api/plans/${id}`, { pinned: true })).status, 200);
  assert.deepEqual(changed.splice(0), [[home.id]], 'changing');
  await until(() => planPushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === id && item.pinned)), 'changing pushes upsert');
  planPushes.length = 0;

  assert.equal((await api(t, 'POST', `/api/plans/${id}/start`, { topic: other.id })).status, 200);
  assert.deepEqual(changed.splice(0), [[home.id, other.id].sort()], 'starting, without counting the hand-off or the plugin line as mentions');
  await until(() => planPushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === id && item.state === 'doing' && item.at === other.id)), 'starting pushes upsert');
  planPushes.length = 0;

  const talk = t.messages.publish({ topicId: other.id, from: { kind: 'member', id: 'owner' }, content: `${id} 这条现在做合适吗？另外 plan_nothing 是什么` });
  assert.deepEqual(changed.splice(0), [[home.id, other.id].sort()], 'a mention changes the plan where it is kept');
  t.messages.publish({ topicId: other.id, from: { kind: 'member', id: 'owner' }, content: `和规划无关的一句，别人的 #far:0123456789abcdef/topic/top_far/plans/${id} 也不算` });
  assert.deepEqual(changed, [], 'an unrelated message has no effect, nor has a plan of another host under the same number');
  assert.deepEqual(kept(t, home.id)[0]!.trail.filter((step) => step.what === 'mentioned').map((step) => [step.by, step.where]), [['owner', `chat-${other.id}/${talk.id}`]]);
  assert.deepEqual(legacyPushes, [], 'legacy plans.changed and plans.progress are not sent to consoles');
  offInternal();
  offLegacyChanged();
  offLegacyProgress();
  offPlans();
  await t.close();
});

test('saving an arrangement is quiet; starting in an existing topic delivers the task to the selected member', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: '需求' });
  const work = t.topics.create({ title: '承接', routing: { mode: 'fix', target: ann.id } });
  const original = t.messages.publish({ topicId: home.id, from: { kind: 'member', id: 'owner' }, content: '正文的需求原话' });
  const topicIdsBefore = t.topics.list().map((topic) => topic.id);
  const noted = await tool(t, home.id, ann.id, 'plans', 'plan_note', {
    title: '补正文', message: original.id, dispatch: { mode: 'existing', topic: work.id, member: 'ann' },
  });
  const id = /plan_\w+/.exec(noted)![0];
  assert.deepEqual(kept(t, home.id)[0]!.dispatch, { mode: 'existing', topic: work.id, member: ann.id });
  const events: string[][] = [];
  ctx.after(t.host.runtime._listen('plans.changed', (event) => {
    if (kept(t, home.id)[0]!.trail.at(-1)!.what !== 'mentioned') events.push((event as { topicIds: string[] }).topicIds.slice().sort());
  }));
  const dispatch = { mode: 'existing', topic: work.id, member: pat.id };
  const saved = await api(t, 'PATCH', `/api/plans/${id}`, { dispatch, description: `保存目标、交付和已知条件。\n!say 接手处理 ${id}` });
  assert.deepEqual([saved.status, saved.body.state, saved.body.at, saved.body.dispatch], [200, 'later', undefined, dispatch]);
  assert.deepEqual(t.topics.list().map((topic) => topic.id), topicIdsBefore);
  assert.deepEqual([t.history(home.id).length, t.history(work.id).length, t.a2a.live(work.id).length], [1, 0, 0]);
  assert.deepEqual(events.splice(0), [[home.id]]);

  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_start', { id }), /叫了 Pat/);
  await until(() => t.history(work.id).some((line) => line.startsWith('pat: ')), 'the selected member to answer');
  const [handoff] = t.messages.page(work.id);
  assert.deepEqual(handoff!.to, [pat.id]);
  assert.match(handoff!.content, /保存目标、交付和已知条件/);
  assert.ok(handoff!.content.includes(id) && handoff!.content.includes(address.message(home.id, original.id)));
  const [started] = (await api(t, 'GET', '/api/plans')).body;
  const answer = t.messages.page(work.id).findLast((message) => message.from.id === pat.id)!;
  assert.deepEqual([started.id, started.state, started.at, started.jump], [id, 'doing', work.id, { kind: 'current', url: address.message(work.id, answer.id) }],
    'the row jumps to where the assignee last spoke on it; the handoff stays in the trail');
  assert.equal(started.assignee, pat.id);
  assert.equal(started.handler, pat.id);
  assert.equal(started.createdBy, ann.id);
  assert.deepEqual(events, [[home.id, work.id].sort()]);
});

test('a saved new-topic arrangement creates one child under its chosen parent when started', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const home = t.topics.create({ title: '需求' });
  const parent = t.topics.create({ title: '项目' });
  const { body: plan } = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: '子题的任务', doc: summaryDoc(home), dispatch: { mode: 'new', parent: parent.id, member: ann.id },
  });
  const start = () => api(t, 'POST', `/api/plans/${plan.id}/start`, {});
  const children = () => t.topics.list().filter((topic) => topic.parentId === parent.id);
  assert.equal(children().length, 0);
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  t.config.set('settings', 'a2a.autoAllow', false);
  t.config.set('settings', 'a2a.maxDepth', 1);
  t.a2a.send({ topicId: home.id, from: { kind: 'member', id: bob.id }, targets: [ann.id], content: '!ask' });
  await until(() => t.a2a.live(home.id).some((turn) => turn.memberId === ann.id), 'ann running a depth-1 turn');
  const snapshot = () => ({
    topics: t.topics.all().map(({ id, parentId }) => [id, parentId]), trash: t.topics.trash(), treeLog: t.topics.log(),
    messages: t.topics.list().map(({ id }) => [id, t.history(id)]), plans: kept(t, home.id),
  });
  const before = snapshot();
  assert.match(await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: plan.id }), /接力深度已达上限/);
  assert.deepEqual(snapshot(), before);
  t.a2a.stop(home.id, ann.id);
  await until(() => t.a2a.live(home.id).length === 0, 'ann turn stopped');
  t.config.set('settings', 'a2a.autoAllow', true);
  t.config.set('settings', 'a2a.maxDepth', 0);
  const archived = t.topics.create({ title: '已归档的交办来源' });
  t.topics.archive(archived.id);
  const archivedBefore = snapshot();
  assert.match(await tool(t, archived.id, ann.id, 'plans', 'plan_start', { id: plan.id }), /主题已归档/);
  assert.deepEqual(snapshot(), archivedBefore);
  const results = await Promise.all([start(), start()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  const [child] = children(), result = results.find((r) => r.status === 200)!.body;
  assert.equal(children().length, 1);
  assert.deepEqual([child!.title, child!.routing, result.id, result.at, result.woke], ['子题的任务', undefined, plan.id, child!.id, ['Ann']]);
  assert.deepEqual(t.messages.page(child!.id)[0]!.to, [ann.id]);
});

test('noting a plan in progress and explicitly assigning it use the chosen recipient and topic', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: '需求' });
  const work = t.topics.create({ title: '承接' });
  const parent = t.topics.create({ title: '子题归属' });
  const topicCount = t.topics.list().length;
  const note = async (title: string, args: object) => /plan_\w+/.exec(await tool(t, home.id, ann.id, 'plans', 'plan_note', { title, doc: summaryDoc(home), ...args }))![0];
  const delivery = async (id: string) => {
    const plan = (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === id);
    const message = t.messages.get(plan.jump.url.split('/')[1])!;
    assert.equal(plan.jump.kind, 'handoff');
    return [plan.at, message.to];
  };
  const existing = { mode: 'existing', topic: work.id, member: 'pat' };
  const first = await note('直接交给已有主题', { state: 'doing', dispatch: existing });
  assert.deepEqual(await delivery(first), [work.id, [pat.id]]);
  const second = await note('直接开子题', { state: 'doing', dispatch: { mode: 'new', parent: parent.id, member: 'pat' } });
  const [child, recipients] = await delivery(second);
  assert.deepEqual([t.topics.get(child)!.parentId, recipients], [parent.id, [pat.id]]);

  const third = await note('只换成员开工', { dispatch: existing });
  assert.match(await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: third, member: 'ann' }), /叫了 Ann/);
  assert.deepEqual(await delivery(third), [work.id, [ann.id]]);
  // A start that names a title or another destination still goes to the arranged member, unless it names one itself.
  const newChild = { mode: 'new', parent: parent.id, member: 'pat' };
  const titled = await note('带标题开工', { dispatch: newChild });
  await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: titled, title: '另起的标题' });
  const [titledAt, titledTo] = await delivery(titled);
  assert.deepEqual([t.topics.get(titledAt)!.title, t.topics.get(titledAt)!.parentId, titledTo],
    ['另起的标题', parent.id, [pat.id]]);
  const reparented = await note('换父题开工', { dispatch: newChild });
  await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: reparented, parent: home.id });
  const [reparentedAt, reparentedTo] = await delivery(reparented);
  assert.deepEqual([t.topics.get(reparentedAt)!.parentId, reparentedTo], [home.id, [pat.id]]);
  const retopic = await note('换主题开工', { dispatch: newChild });
  await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: retopic, topic: work.id });
  assert.deepEqual(await delivery(retopic), [work.id, [pat.id]]);
  // A title on an arrangement for an existing topic still opens a new topic under the plan's home, for the arranged member.
  const titledExisting = await note('已有主题安排带标题', { dispatch: existing });
  await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: titledExisting, title: '另开子题' });
  const [titledExistingAt, titledExistingTo] = await delivery(titledExisting);
  assert.deepEqual([t.topics.get(titledExistingAt)!.title, t.topics.get(titledExistingAt)!.parentId, titledExistingTo],
    ['另开子题', home.id, [pat.id]]);
  const overridden = await note('标题和成员都指定', { dispatch: newChild });
  await tool(t, home.id, ann.id, 'plans', 'plan_start', { id: overridden, title: '指定成员', member: 'ann' });
  const [overriddenAt, overriddenTo] = await delivery(overridden);
  assert.deepEqual([t.topics.get(overriddenAt)!.parentId, overriddenTo], [parent.id, [ann.id]]);
  const fourth = await note('编辑时改派', { dispatch: existing });
  const path = `/api/plans/${fourth}`;
  assert.equal((await api(t, 'PATCH', path, { state: 'doing', at: work.id })).status, 200);
  assert.deepEqual(await delivery(fourth), [work.id, [pat.id]]);
  assert.equal((await api(t, 'PATCH', path, { at: home.id, dispatch: { mode: 'existing', topic: home.id, member: ann.id } })).status, 200);
  assert.deepEqual(await delivery(fourth), [home.id, [ann.id]]);
  assert.equal(t.topics.list().length, topicCount + 5);
});

test('one edit starts a plan on the selected arrangement and a new child links back to the plan', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const home = t.topics.create({ title: '需求' });
  const work = t.topics.create({ title: '已有承接' });
  const parent = t.topics.create({ title: '新承接的父题' });
  const note = (title: string) => api(t, 'POST', `/api/topics/${home.id}/plans`, { title, doc: summaryDoc(home) });
  const first = (await note('已有主题执行')).body.id;
  const second = (await note('新建子题执行')).body.id;
  const changes: string[][] = [];
  t.a2a.hold(true);
  ctx.after(t.host.runtime._listen('plans.changed', (event) => changes.push((event as { topicIds: string[] }).topicIds.slice().sort())));
  const count = t.topics.list().length;

  const startExisting = await api(t, 'PATCH', `/api/plans/${first}`, {
    state: 'doing', description: '本次编辑的任务', dispatch: { mode: 'existing', topic: work.id, member: ann.id },
  });
  assert.deepEqual([startExisting.status, startExisting.body.id, startExisting.body.state, startExisting.body.at], [200, first, 'doing', work.id]);
  const [handoff] = t.messages.page(work.id);
  assert.deepEqual(handoff!.to, [ann.id]);
  assert.match(handoff!.content, /本次编辑的任务/);
  assert.deepEqual(startExisting.body.jump, { kind: 'handoff', url: address.message(work.id, handoff!.id) });
  assert.equal(t.topics.list().length, count);
  assert.deepEqual(changes.splice(0), [[home.id, work.id].sort()]);

  const startChild = () => api(t, 'PATCH', `/api/plans/${second}`, {
    state: 'doing', title: '这次定的新标题', dispatch: { mode: 'new', parent: parent.id, member: ann.id },
  });
  const results = await Promise.all([startChild(), startChild()]);
  const child = t.topics.children(parent.id);
  assert.equal(child.length, 1);
  assert.equal(t.topics.list().length, count + 1);
  assert.deepEqual(results.map(({ status, body }) => [status, body.id, body.at]), [[200, second, child[0]!.id], [200, second, child[0]!.id]]);
  assert.equal(t.topics.summary(child[0]!.id), `承接规划 ${planLink(second, '这次定的新标题')}。`);
  assert.deepEqual(t.messages.page(child[0]!.id).map((message) => message.to), [[ann.id]]);
  assert.deepEqual(changes, [[home.id, child[0]!.id].sort()]);
});

test('a corrected message and a locatable document remain references without changing who noted the plan', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: '需求' });
  const moved = t.topics.create({ title: '新归属' });
  const byOwner = { kind: 'member' as const, id: 'owner' };
  const wrong = t.messages.publish({ topicId: home.id, from: byOwner, content: '跟进记录' });
  const original = t.messages.publish({ topicId: moved.id, from: byOwner, content: '需求原话' });
  writeFileSync(join(home.dir, 'artifacts', '规划一节.md'), '# 规划\n\n## 下一步\n\n细节');
  const doc = { resource: topicResource(home.id, '规划一节.md'), section: '下一步' };
  const when = '2026-12-03T23:30:00.000Z';
  const noted = await tool(t, home.id, ann.id, 'plans', 'plan_note', { title: '查出处', doc, message: wrong.id, when });
  const id = /plan_\w+/.exec(noted)![0];
  const first = kept(t, home.id)[0]!.trail[0]!;
  const path = `/api/plans/${id}`;
  assert.equal((await api(t, 'PATCH', path, { message: 'msg_missing' })).status, 400);
  const corrected = await api(t, 'PATCH', path, { message: original.id, topic: moved.id });
  assert.equal(corrected.status, 200);
  const plan = corrected.body;
  assert.deepEqual([plan.id, plan.when, plan.from.doc], [id, when, doc]);
  assert.deepEqual(plan.messageSource, { from: { kind: 'member', id: 'owner' }, excerpt: '需求原话', url: address.message(moved.id, original.id) });
  assert.deepEqual(plan.trail[0], { ...first, where: address.message(home.id, wrong.id) });
  assert.deepEqual([plan.trail[1].by, plan.trail[1].what, plan.trail[1].where], ['owner', 'sourceCorrected', address.message(moved.id, original.id)]);
  assert.deepEqual(sourceAt(plan.documentSource.url), { resource: doc.resource, locator: { text: '下一步' } });
  assert.match(plan.documentSource.url, new RegExp(`^chat-${home.id}\\?source=`));
  await api(t, 'DELETE', '/api/messages/' + original.id);
  const [listed] = (await api(t, 'GET', '/api/plans')).body;
  assert.deepEqual([listed.sourceDeleted, listed.messageSource, listed.documentSource], [true, undefined, plan.documentSource]);
  const hit = await t.host.runtime.implementations('memory')[0]!.value.search(id, { kinds: ['page'], scope: 'topic', topicId: moved.id });
  assert.equal(hit.hits[0]?.where.url, '#' + address.item('plans', id));
  assert.match(hit.hits[0]?.text ?? '', /原消息已删除/);
  assert.equal((await api(t, 'PATCH', path, { when: '' })).body.when, undefined);
});

test('members get public plan details by id with the same source and receipt visibility as their full list', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const reader = t.members.save({ name: 'Reader', handle: 'reader', adapter: 'echo' });
  const guest = t.members.save({ name: 'Guest', handle: 'guest', adapter: 'echo' });
  const home = t.topics.create({ title: 'Public ledger', summary: 'Published plan' });
  const room = t.topics.create({ title: 'Source room' });
  t.topics.update(room.id, { members: [reader.id] });
  const author = { kind: 'member' as const, id: 'owner' };
  const publicReceipt = t.messages.publish({ topicId: home.id, from: author, content: 'Public receipt' });
  const origin = t.messages.publish({ topicId: room.id, from: author, content: 'Scoped origin excerpt' });
  const receipt = t.messages.publish({ topicId: home.id, from: author, content: 'Check details', visibility: ['owner', reader.id] });
  const doc = { resource: topicPathResource(room.id, 'summary.md'), section: 'Scoped section' };
  const statement = topicPathResource(room.id, 'tmp/statement.md');
  mkdirSync(join(room.dir, 'tmp'), { recursive: true });
  writeFileSync(join(room.dir, 'tmp', 'statement.md'), 'Acceptance steps');
  const criterion = { entry: 'Details', action: 'Open by id', result: 'Read the ledger', by: 'member' };
  const { body: plan } = await api(t, 'POST', '/api/topics/' + home.id + '/plans', {
    title: 'Public goal', description: 'Full public body', message: origin.id, doc, statement, acceptance: [criterion],
  });
  const path = '/api/plans/' + plan.id;
  const publicLink = '#' + address.message(home.id, publicReceipt.id);
  const scopedLink = '#' + address.message(home.id, receipt.id);
  const docLink = (resource: string) => '#' + address.topic(home.id) + '?source=' + encodeURIComponent(JSON.stringify({ resource }));
  const local = new URL(t.host.url);
  local.hostname = 'localhost';
  const publicEvidence = ['Build passed', '#' + address.topic(home.id), publicLink, docLink(topicPathResource(home.id, 'summary.md')), local.origin + '/' + publicLink];
  const scopedOrigins = [docLink(doc.resource), `[Review](${t.host.url}/api/topics/${home.id}/messages/${receipt.id})`, local.origin + '/' + scopedLink];
  const checkId = plan.acceptance[0].id;
  assert.equal((await api(t, 'PATCH', path, { where: publicReceipt.id, check: { id: checkId, state: 'passed', evidence: [...publicEvidence, ...scopedOrigins] } })).status, 200);
  const scopedEvidence = ['Scoped result', '#' + address.topic(room.id), scopedLink, doc.resource];
  const check = { id: checkId, state: 'passed', note: 'Scoped observation', evidence: [publicLink, ...scopedEvidence] };
  assert.equal((await api(t, 'PATCH', path, { where: receipt.id, check })).status, 200);

  for (const member of [reader, guest]) {
    const caller = { topicId: home.id, member };
    const entry = t.host.runtime.get('entry');
    const full = await entry.invoke('plans.get', { id: plan.id }, caller);
    const listed = await entry.invoke('plans.list', { topic: home.id, closed: true }, caller) as Plan[];
    assert.deepEqual(full, listed.find((item) => item.id === plan.id));
  }
  const get = async (member: typeof reader) => JSON.parse(await invoke(t, home.id, member.id, 'plans.get', { id: plan.id }));
  const asOwner = (await api(t, 'GET', path)).body;
  const asReader = await get(reader);
  const asGuest = await get(guest);
  assert.equal(asOwner.description, asGuest.description);
  assert.equal(asGuest.description, 'Full public body');
  assert.equal(asReader.source, asOwner.source);
  assert.deepEqual(asReader.from.doc, doc);
  assert.deepEqual(asReader.documentSource, asOwner.documentSource);
  assert.deepEqual(asReader.statementSource, asOwner.statementSource);
  assert.deepEqual(asReader.acceptance[0].evidence, [...publicEvidence, ...scopedOrigins, ...scopedEvidence]);
  assert.equal(asReader.acceptance[0].checked.note, check.note);
  assert.deepEqual(asGuest.from, {});
  assert.deepEqual(asGuest.acceptance[0].evidence, publicEvidence);
  assert.equal(asGuest.acceptance[0].effective, 'passed');
  assert.ok(asGuest.acceptance[0].checked.at);
  for (const hidden of [origin.id, receipt.id, doc.resource, doc.section, statement, origin.content, check.note]) {
    assert.ok(!JSON.stringify(asGuest).includes(hidden), hidden);
  }
  const summary = await tool(t, home.id, guest.id, 'plans', 'plan_list');
  assert.ok(summary.includes(plan.id));
  assert.ok(!summary.includes(asGuest.description) && !summary.includes(doc.section));
  assert.ok(!summary.includes('出处：'));
  assert.match(await invoke(t, home.id, guest.id, 'plans.get', { id: 'plan_missing' }), /没有这条规划/);

  await api(t, 'PATCH', path, { state: 'done' });
  t.topics.archive(home.id);
  const archived = JSON.parse(await invoke(t, room.id, reader.id, 'plans.get', { id: plan.id }));
  assert.equal(archived.state, 'done');
  assert.equal(archived.description, 'Full public body');
  assert.equal(archived.acceptance[0].checked.note, check.note);
  assert.equal(archived.activity, undefined);
});

test('each check grants access only to its own evidence, including a repeated value and a later public check', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Checks' });
  const author = { kind: 'member' as const, id: 'owner' };
  const at = (member: string) => t.messages.publish({ topicId: topic.id, from: author, content: 'Review', visibility: ['owner', member] }).id;
  const first = at(ann.id), second = at(bob.id);
  const { body: plan } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Ledger', doc: summaryDoc(topic), acceptance: [{ entry: 'E', action: 'A', result: 'R', by: 'member' }],
  });
  const check = async (where: string | undefined, values: string[], note: string) => assert.equal((await api(t, 'PATCH', '/api/plans/' + plan.id, {
    where, check: { id: plan.acceptance[0].id, state: 'passed', evidence: values, note },
  })).status, 200);
  const get = async (m: typeof ann) => JSON.parse(await invoke(t, topic.id, m.id, 'plans.get', { id: plan.id })).acceptance[0];
  await check(first, ['A only', 'Same'], 'First note');
  await check(second, ['B only', 'Same'], 'Second note');
  assert.deepEqual((await get(ann)).evidence, ['A only', 'Same']);
  assert.equal((await get(ann)).checked.note, undefined);
  assert.deepEqual((await get(bob)).evidence, ['Same', 'B only']);
  assert.equal((await get(bob)).checked.note, 'Second note');
  const publicText = 'Final public result';
  await check(undefined, [publicText], 'Public note');
  assert.deepEqual((await get(ann)).evidence, ['A only', 'Same', publicText]);
  assert.deepEqual((await get(bob)).evidence, ['Same', 'B only', publicText]);
  assert.equal((await get(ann)).checked.note, 'Public note');
});

test('a document reference follows its resource across topic and file changes and opens its section in works', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', adapter: 'echo' });
  const source = t.topics.create({ title: '同名主题', summary: '# 摘要\n\n## 历史约定\n\n原主题的历史摘要' });
  const home = t.topics.create({ title: '同名主题', summary: '# 另一个摘要' });
  const moved = t.topics.create({ title: '新归属' });
  const file = '阶段 材料/规划 一节.md';
  for (const topic of [home, source]) {
    mkdirSync(join(topic.dir, 'artifacts', '阶段 材料'));
    writeFileSync(join(topic.dir, 'artifacts', file), `# 计划\n\n## 交付条件\n\n${topic.id}`);
  }
  const doc = { resource: topicResource(source.id, file), section: '交付条件' };
  const start = `/api/topics/${home.id}/plans`;
  assert.equal((await api(t, 'POST', start, { title: '错误出处', doc: { resource: 'artifacts/规划 一节.md' } })).status, 400);
  const noted = await api(t, 'POST', start, { title: '按文档交付', doc });
  assert.equal(noted.status, 200);
  const id = noted.body.id as string, path = '/api/plans/' + id;
  assert.deepEqual(noted.body.from.doc, doc);
  assert.deepEqual(noted.body.jump, { kind: 'document', url: noted.body.documentSource.url });
  assert.deepEqual([noted.body.documentSource.path, noted.body.documentSource.section], ['artifacts/阶段 材料/规划 一节.md', '交付条件']);
  assert.equal((await api(t, 'PATCH', path, { doc: null })).status, 400);
  assert.match(await tool(t, home.id, ann.id, 'plans', 'plan_list'), /res:topic\//);
  const openDoc = async (url: string) => {
    const [topic] = url.split('?source=');
    const { resource, locator } = sourceAt(url);
    const query = new URLSearchParams({ resource, ...(locator ? { locator: JSON.stringify(locator) } : {}) });
    const view = await api(t, 'GET', `/api/topics/${topic!.slice(5)}/works/resource?${query}`);
    assert.equal(view.status, 200);
    return view.body;
  };
  const originalView = await openDoc(noted.body.documentSource.url);
  assert.deepEqual(originalView.resource, doc.resource);
  assert.deepEqual(JSON.parse(new URL(originalView.open.initialUrl, 'http://localhost').searchParams.get('locator')!), { text: '交付条件' });
  const contents = await fetch(t.host.url + originalView.content);
  assert.match(await contents.text(), new RegExp(source.id));

  t.topics.update(source.id, { title: '文档改名', parentId: moved.id });
  const updated = await api(t, 'PATCH', path, { topic: moved.id });
  assert.deepEqual(updated.body.from.doc, doc);
  assert.deepEqual([updated.body.documentSource.topicId, updated.body.documentSource.path], [source.id, 'artifacts/阶段 材料/规划 一节.md']);
  assert.match(String(await t.host.runtime.get('entry').say('topics.about', { id: moved.id }, {})), /文档改名 › artifacts\/阶段 材料\/规划 一节\.md「交付条件」/);

  const call = t.host.runtime.get('entry').invoke;
  const directory = realpathSync(source.dir);
  const rename = (path: string, name: string) => call('files.rename', { id: source.id, path: join(directory, path), name });
  await rename('artifacts/' + file, '新的 原件.md');
  await rename('artifacts/阶段 材料', '归档 材料');
  const renamed = topicResource(source.id, '归档 材料/新的 原件.md');
  await until(() => kept(t, moved.id)[0]?.from.doc?.resource === renamed, 'the reference to follow the file');
  const [listed] = (await api(t, 'GET', '/api/plans')).body;
  assert.deepEqual(sourceAt(listed.documentSource.url), { resource: renamed, locator: { text: '交付条件' } });
  assert.equal((await openDoc(listed.documentSource.url)).resource, renamed);

  await call('files.remove', { id: source.id, path: join(directory, 'artifacts', '归档 材料', '新的 原件.md') });
  const [missing] = (await api(t, 'GET', '/api/plans')).body;
  assert.deepEqual(missing.from.doc, { ...doc, resource: renamed });
  assert.deepEqual(missing.documentSource, { resource: renamed, section: '交付条件', topicId: source.id, path: 'artifacts/归档 材料/新的 原件.md', unavailable: true });
  assert.match(String(await t.host.runtime.get('entry').say('plans.list', { topic: moved.id }, {})), /文档改名 › artifacts\/归档 材料\/新的 原件\.md「交付条件」（原件不可用）/);
  const summary = { ...summaryDoc(source), section: '历史约定' };
  assert.match(await tool(t, moved.id, ann.id, 'plans', 'plan_set', { id, doc: summary }), /现在是记着/);
  const [historical] = (await api(t, 'GET', '/api/plans')).body;
  const summaryView = await openDoc(historical.documentSource.url);
  assert.equal(summaryView.resource, summary.resource);
  assert.deepEqual(sourceAt(historical.documentSource.url).locator, { text: '历史约定' });
  assert.match(await (await fetch(t.host.url + summaryView.content)).text(), /原主题的历史摘要/);
});

test('an accepted request opens and closes on the same plan with a receipt; editing and moving update every affected page once', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const [home, work, moved] = ['request', 'worker', 'new home'].map((title) => t.topics.create({ title }));
  const byOwner = { kind: 'member' as const, id: 'owner' };
  const original = t.messages.publish({ topicId: home!.id, from: byOwner, content: 'Please implement EvidenceQuasar' });
  const receipt = t.messages.publish({ topicId: work!.id, from: byOwner, content: 'Merged and accepted' });
  const changes: string[][] = [];
  ctx.after(t.host.runtime._listen('plans.changed', (event) => changes.push((event as { topicIds: string[] }).topicIds.slice().sort())));
  const noted = await tool(t, home!.id, ann.id, 'plans', 'plan_note', { title: 'EvidenceQuasar', message: original.id, state: 'doing', trigger: 'approved' });
  const id = /plan_\w+/.exec(noted)![0];
  const path = '/api/plans/' + id;
  const first = kept(t, home!.id)[0]!;
  assert.deepEqual([first.state, first.at, first.trigger, first.from.message], ['doing', home!.id, 'approved', address.message(home!.id, original.id)]);
  const pages = async () => (await t.host.runtime.implementations('memory')[0]!.value.search('EvidenceQuasar', { kinds: ['page'] })).hits.filter((hit) => /:plans(?:-closed)?$/.test(hit.id) && hit.text.includes('EvidenceQuasar')).map((hit) => hit.id).sort();
  assert.deepEqual(await pages(), ['page:' + home!.id + ':plans']);
  const edited = await api(t, 'PATCH', path, { at: work!.id, topic: moved!.id, description: 'Details', dependencies: 'CI', when: 'Friday', why: 'waiting' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.at, work!.id);
  assert.deepEqual(changes.splice(0), [[home!.id], [home!.id, work!.id, moved!.id].sort()]);
  assert.deepEqual(await pages(), [work, moved].map((topic) => 'page:' + topic!.id + ':plans').sort());
  assert.equal((await api(t, 'PATCH', path, { state: 'dropped', why: '  ' })).status, 400);
  assert.deepEqual(changes, []);
  assert.match(await tool(t, work!.id, ann.id, 'plans', 'plan_set', { id, state: 'done', where: receipt.id }), /做完/);
  const closed = (await api(t, 'GET', `/api/plans?topic=${moved!.id}&state=done`)).body;
  assert.deepEqual(closed.map((p: Plan) => [p.id, p.from.message, p.trail.findLast((s) => s.what === 'done')?.where]),
    [[id, address.message(home!.id, original.id), address.message(work!.id, receipt.id)]]);
  assert.deepEqual(await pages(), [work, moved].map((topic) => 'page:' + topic!.id + ':plans-closed').sort());
  changes.length = 0;
  const memory = t.host.runtime.implementations('memory')[0]!.value;
  const inPages = (q: string) => memory.search(q, { kinds: ['page'], mode: 'lexical' });
  t.messages.revise(original.id, { content: 'CorrectedSource', parts: [] });
  assert.deepEqual((await inPages('CorrectedSource')).hits.map((hit) => hit.topicId).sort(), [moved!.id, work!.id].sort());
  assert.equal((await api(t, 'DELETE', '/api/messages/' + original.id)).status, 200);
  assert.deepEqual(changes, [], 'deleting a source does not write a plan');
  assert.equal((await inPages('CorrectedSource')).total, 0);
  assert.deepEqual((await inPages(id)).hits.map((hit) => hit.where.url), ['#plans/' + id, '#plans/' + id]);
  assert.equal((await api(t, 'GET', path)).body.sourceDeleted, true);
  assert.equal((await api(t, 'PATCH', path, { state: 'later', trigger: '' })).body.trigger, undefined);
  assert.deepEqual(await pages(), ['page:' + moved!.id + ':plans']);
  const prompts = (await runSessionInit(t.host.runtime, { topicId: home!.id, member: ann })).systemPrompt.snapshot();
  const segment = prompts.find(({ source }) => source === 'plans')?.content;
  assert.ok(segment);
  const lines = segment.split('\n');
  assert.equal(lines.length, 2);
  assert.ok(segment.length < 200, `expected concise session.init (< 200 chars), got ${segment.length}`);
  assert.match(lines[0]!, /延后要做.*当轮接下的机主改动请求.*原消息出处.*登记规划/);
  assert.match(lines[1]!, /沿用原规划编号.*结项附回执.*需要验收时.*工具说明/);
  assert.doesNotMatch(segment, /plan_note|plan_start|plan_set|waiting:|statement/, 'tool parameter details stay in MCP schemas');
});

test('a plan completed without a handoff links to its receipt, then its surviving source or working topic', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Requirements' });
  const work = t.topics.create({ title: 'Delivery' });
  const owner = { kind: 'member' as const, id: 'owner' };
  const source = t.messages.publish({ topicId: home.id, from: owner, content: 'Add navigation' });
  const receipt = t.messages.publish({ topicId: work.id, from: owner, content: 'Navigation accepted' });
  const { id } = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Navigation', message: source.id })).body;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id, state: 'done', where: receipt.id });
  const completed = async () => (await api(t, 'GET', '/api/plans/history')).body.items[0];
  assert.deepEqual((await completed()).jump, { kind: 'receipt', url: address.message(work.id, receipt.id) });
  await api(t, 'DELETE', '/api/messages/' + receipt.id);
  assert.deepEqual((await completed()).jump, { kind: 'source', url: address.message(home.id, source.id) });
  await api(t, 'DELETE', '/api/messages/' + source.id);
  assert.deepEqual((await completed()).jump, { kind: 'work', url: address.topic(work.id) });
});

test('dropping an active plan records why and reopening to later preserves its history and assignee', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.a2a.hold(true);
  const home = t.topics.create({ title: 'Work' });
  const { id } = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Waiting', doc: summaryDoc(home) })).body;
  await api(t, 'POST', '/api/plans/' + id + '/start', { topic: home.id, member: ann.id });
  const path = '/api/plans/' + id;
  const dropped = await api(t, 'PATCH', path, { state: 'dropped', why: 'Superseded' });
  assert.equal(dropped.status, 200);
  assert.deepEqual(dropped.body.trail.map((s: Plan['trail'][number]) => s.what), ['noted', 'started', 'dropped']);
  const reopened = (await api(t, 'PATCH', path, { state: 'later' })).body;
  assert.deepEqual([reopened.state, reopened.at, reopened.assignee], ['later', undefined, ann.id]);
  assert.equal(reopened.trail.at(-2).why, 'Superseded');
});

test('dependency references follow their plans, both prerequisites and when must be met, and an elapsed date maintains one per-plan due action card', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const home = t.topics.create({ title: 'Work' }), other = t.topics.create({ title: 'Dependencies' });
  const note = async (topic: typeof home, title: string, info: Record<string, unknown> = {}) =>
    (await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title, doc: summaryDoc(topic), ...info })).body;
  const set = (id: string, patch: Record<string, unknown>) => api(t, 'PATCH', '/api/plans/' + id, patch);
  const read = async (id: string) => (await api(t, 'GET', '/api/plans?topic=' + home.id)).body.find((item: Plan) => item.id === id);
  const cards = t.host.runtime.get('cards');
  const dueCard = (id: string) => cards.pending({ topicId: home.id }).find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === id && p.data?.kind === 'due';
  });
  const prereq = await note(other, 'Finish the prerequisite');
  const legacy = await note(home, 'Manual timing', { dependencies: 'coordinate with the team', when: 'after 2026-11-01' });
  const dated = await note(home, 'Start after prerequisite', {
    dependencies: 'Wait for ' + planLink(prereq.id, 'prerequisite') + ' and #plans/' + prereq.id,
    when: new Date(Date.now() + 3_600_000).toISOString(),
  });
  assert.equal((await read(dated.id)).ready, undefined);
  assert.deepEqual((await read(dated.id)).prerequisites, [prereq.id]);
  assert.equal((await read(dated.id)).due, undefined);
  assert.equal((await read(dated.id)).laterBucket, 'conditions');
  assert.equal((await read(legacy.id)).due, undefined);
  assert.equal((await read(legacy.id)).ready, undefined);
  assert.equal((await read(legacy.id)).laterBucket, 'conditions');
  await set(prereq.id, { state: 'done' });
  assert.equal((await read(dated.id)).ready, undefined, 'when is still in the future so unified readiness waits for both');
  assert.equal((await read(dated.id)).laterBucket, 'conditions');
  assert.equal(dueCard(dated.id), undefined, 'dependency readiness is a board signal');
  await set(dated.id, { when: new Date(Date.now() + 1200).toISOString() });
  await until(() => !!dueCard(dated.id), 'the due timer to publish a per-plan due action card without a write or a browser');
  const card = dueCard(dated.id)!;
  const part = card.parts[0]!;
  assert.ok(part.type === 'card');
  assert.match(part.title, /规划到期/);
  assert.deepEqual(part.to, ['owner']);
  assert.equal((await read(dated.id)).due, true);
  assert.equal((await read(dated.id)).ready, true, 'both prerequisite and due time are now met');
  assert.equal((await read(dated.id)).laterBucket, 'ready');
  assert.deepEqual((await read(dated.id)).jump, { kind: 'card', url: address.message(home.id, card.id) });
  const alsoDue = await note(home, 'A second date', { when: '2020-01-01T00:00:00Z' });
  await until(() => !!dueCard(alsoDue.id), 'each due plan gets its own due action card');
  assert.notEqual(dueCard(alsoDue.id)?.id, card.id);
  // Rejecting ("暂不处理，忽略本次到期") settles the card for this `when` and unrelated edits do not recreate it.
  assert.equal((await api(t, 'POST', `/api/cards/${card.id}/answer`, { rev: part.rev, approved: false })).status, 200);
  await set(legacy.id, { title: 'Keep manual timing' });
  assert.equal(dueCard(dated.id), undefined, 'ignoring a due action card does not recreate it on unrelated edits');
  await set(dated.id, { dependencies: 'plan_missing' });
  assert.deepEqual([(await read(dated.id)).ready, (await read(dated.id)).dependencies], [undefined, '#plans/plan_missing'], 'a plan can be named by its number alone');
  await set(dated.id, { when: '' });
  assert.equal(dueCard(dated.id), undefined);
  await set(alsoDue.id, { state: 'done' });
  await until(() => !dueCard(alsoDue.id), 'completing the plan supersedes and closes its pending due card');
});

test('plans can share prerequisites across topics and reject newly introduced cycles', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const home = t.topics.create({ title: 'Release' }), side = t.topics.create({ title: 'Implement' });
  const note = async (topic: typeof home, title: string, details: Record<string, unknown> = {}) => {
    const response = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title, doc: summaryDoc(topic), ...details });
    assert.equal(response.status, 200);
    return response.body;
  };
  const set = (p: Plan, patch: Record<string, unknown>) => api(t, 'PATCH', '/api/plans/' + p.id, patch);
  const read = async (p: Plan) => (await api(t, 'GET', `/api/plans/${p.id}`)).body;
  const a = await note(home, 'A');
  const b = await note(side, 'B', { prerequisites: [a.id] });
  const c = await note(side, 'C', { dependencies: 'Coordinate the rollout\n' + planLink(a.id, 'A') });
  const d = await note(home, 'D', { prerequisites: [b.id, c.id, b.id] });
  assert.deepEqual((await read(d)).prerequisites, [b.id, c.id]);
  assert.ok(!('prerequisites' in kept(t, home.id).find(p => p.id === d.id)!));
  assert.equal((await read(d)).ready, undefined);
  const cycle = await set(a, { prerequisites: [d.id], title: 'Must roll back' });
  assert.equal(cycle.status, 409);
  assert.match(JSON.stringify(cycle.body), /A → D → [BC] → A/);
  assert.equal((await read(a)).title, 'A');
  assert.deepEqual((await read(a)).prerequisites, []);
  assert.equal((await set(a, { dependencies: '#plans/' + a.id })).status, 409);
  assert.equal((await set(a, { prerequisites: ['plan_missing'] })).status, 400);

  await set(a, { state: 'done' });
  assert.equal((await read(b)).ready, true);
  assert.equal((await read(c)).ready, true);
  await set(b, { state: 'done' });
  assert.equal((await read(d)).ready, undefined);
  await set(c, { state: 'done' });
  assert.equal((await read(d)).ready, true);

  const edited = await set(c, { prerequisites: [] });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.dependencies, 'Coordinate the rollout');
  assert.deepEqual(edited.body.prerequisites, []);
  assert.equal((await read(c)).dependencies, 'Coordinate the rollout');
});

test('clearing plan addresses removes only their own lines and ignores embedded fragments', () => {
  const nonPlans = 'https://example.test/#plans/plan_url foo#plans/plan_word #plans/plan_child/path #plans/plan_dash-tail';
  const details = 'First\r\n#plans/plan_a\r\n\r\n[Named](#plans/plan_b)\r\nSecond\r\n' + nonPlans;
  assert.deepEqual(planRefs(details), ['plan_a', 'plan_b']);
  assert.equal(withPrerequisites(details, []), 'First\r\n\r\nSecond\r\n' + nonPlans);
  assert.equal(withPrerequisites(details, ['plan_b', 'plan_c']), 'First\r\n\r\n[Named](#plans/plan_b)\r\nSecond\r\n' + nonPlans + '\n#plans/plan_c');
});

test('work is attributed to its assignment, with a new recipient and a hold recorded through the same plan', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { runtime } = t.host;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Requirements' }), work = t.topics.create({ title: 'Delivery' });
  const { id } = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', {
    title: 'Tracked work', doc: summaryDoc(home), description: 'Do the work\n!say NO_REPLY',
  })).body;
  const get = async () => (await api(t, 'GET', '/api/plans')).body.find((plan: Plan) => plan.id === id);
  const set = (details: Record<string, unknown>) => api(t, 'PATCH', '/api/plans/' + id, details);
  const attention = () => runtime.get('cards').pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === id && (p.to ?? []).includes('owner');
  });

  t.a2a.hold(true);
  const kickoff = (await api(t, 'POST', '/api/plans/' + id + '/start', { topic: work.id, member: ann.id })).body;
  const handoff = kickoff.jump.url.split('/')[1];
  assert.deepEqual([(await get()).assignee, (await get()).activity.kind, (await get()).activity.reason], [ann.id, 'advancing', 'unread']);
  t.a2a.hold(false);
  await until(() => t.a2a.turns(work.id, 1)[0]?.status === 'completed', 'the first turn to close quietly');
  assert.deepEqual((await get()).activity, { kind: 'stalled', reason: 'silent' });
  assert.equal(attention(), undefined);

  const release = pauseTurnInput(t);
  ctx.after(release);
  t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: 'Another discussion' });
  await until(() => t.a2a.live(work.id).length === 1, 'an unrelated live turn');
  assert.deepEqual((await get()).activity, { kind: 'waiting', reason: 'busy' });
  const job = runtime.get('background').start({ topicId: work.id, memberId: ann.id, thread: handoff,
    command: 'node -e "setTimeout(() => {}, 1800)"' });
  assert.deepEqual((await get()).activity, { kind: 'advancing', reason: 'background' });
  assert.ok(runtime.get('background').get(job));

  t.members.save({ ...ann, enabled: false });
  assert.deepEqual((await get()).activity, { kind: 'blocked', reason: 'unavailable', detail: '这个成员不存在或已停用' });
  assert.match(attention()!.content, /已停用/);
  const moved = (await set({ member: pat.id })).body;
  assert.equal(moved.at, work.id);
  assert.equal(moved.dispatch, undefined, 'reassignment never rewrites the preset');
  const nextDelivery = moved.jump.url.split('/')[1];
  assert.deepEqual(t.messages.get(nextDelivery)?.to, [pat.id]);
  assert.equal((await get()).assignee, pat.id);
  assert.equal(kept(t, home.id)[0]!.trail.findLast(({ what }) => what === 'started')?.assignee, pat.id);
  assert.equal(attention(), undefined, 'the previous member no longer blocks this plan');
  await set({ member: pat.id });
  assert.equal((await get()).jump.url, moved.jump.url, 'repeating the request sends nothing');
  t.topics.update(work.id, { members: [ann.id] });
  assert.deepEqual((await get()).activity, { kind: 'blocked', reason: 'unavailable', detail: '这个成员不在这个主题的成员名单里' });
  await set({ state: 'later', why: '等待 Pat 回到承接主题' });
  assert.equal((await get()).state, 'later');
  assert.equal((await get()).activity, undefined);
  assert.equal(kept(t, home.id)[0]!.trail.at(-1)?.why, '等待 Pat 回到承接主题');
  assert.equal(attention(), undefined);
  assert.equal((await set({ member: ann.id })).status, 409);
  release();
});

test('a dispatch acknowledgment marks work active, and an explicit wait overrides until returned', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Requirements' }), work = t.topics.create({ title: 'Delivery' });
  const { id } = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', {
    title: 'Track the fix', doc: summaryDoc(home), description: 'Start work\n!say 已确认，接着做。',
  })).body;
  const read = async () => (await api(t, 'GET', '/api/plans')).body.find((plan: Plan) => plan.id === id);

  t.a2a.hold(true);
  await tool(t, home.id, pat.id, 'plans', 'plan_start', { id, topic: work.id, member: '@ann' });
  const queued = await read();
  const handoff = queued.jump.url.split('/')[1];
  assert.equal(t.messages.get(handoff)?.from.id, pat.id);
  assert.deepEqual([queued.activity, queued.handler], [{ kind: 'advancing', reason: 'unread' }, ann.id]);

  const release = pauseTurnInput(t);
  ctx.after(release);
  t.a2a.hold(false);
  await until(() => t.a2a.live(work.id).some((turn) => turn.memberId === ann.id), 'the assigned member to start');
  const live = await read();
  assert.deepEqual([live.activity, live.handler], [{ kind: 'advancing', reason: 'turn' }, ann.id]);
  release();
  await idle(t, work.id);

  const ack = await read();
  assert.ok(ack.lastWorkAt);
  assert.deepEqual([ack.activity, ack.handler], [undefined, ann.id]);

  // Casual chatter in the floor does not infer a wait; only explicit waiting changes handler.
  const review = t.a2a.send({ topicId: work.id, fromTopic: work.id, from: { kind: 'member', id: pat.id }, targets: [ann.id],
    replyTo: handoff, content: 'Is it ready for review?\n!say 已交付，请复核。' }).message;
  await until(() => t.a2a.turns(work.id, 2).some((turn) => t.messages.get(turn.replyId)?.replyTo === review.id && turn.status === 'completed'), 'the review reply');
  const afterChatter = await read();
  assert.deepEqual([afterChatter.activity, afterChatter.handler], [undefined, ann.id]);

  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id, waiting: { on: '@pat', why: '待复核' } });
  const declared = await read();
  assert.deepEqual([declared.activity, declared.handler], [{ kind: 'waiting', reason: 'declared' }, pat.id]);

  await tool(t, work.id, pat.id, 'plans', 'plan_set', { id, waiting: null });
  const returned = await read();
  assert.deepEqual([returned.waiting, returned.handler], [undefined, ann.id]);
});

test('an in-place retry keeps the original reply timestamp and clears failure on completion', async (ctx) => {
  let attempts = 0;
  const t = await testHost(undefined, [{
    name: 'plans-retry-fixture',
    start(plugin) {
      plugin.implement('adapter', { name: 'plans-retry-fixture', adapter: {
        ...echoAdapter,
        open(context) {
          const echo = echoAdapter.open(context);
          return {
            ...echo,
            send(input) {
              const text = ++attempts === 1 ? '!say 处理中断\n!fail' : '!say (at)me 请复核。';
              return echo.send({ ...input, text });
            },
          };
        },
      } });
    },
  }]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plans-retry-fixture' });
  const work = t.topics.create({ title: 'Delivery' });
  const { id } = (await api(t, 'POST', '/api/topics/' + work.id + '/plans', { title: 'Reviewed fix', doc: summaryDoc(work) })).body;
  await api(t, 'POST', '/api/plans/' + id + '/start', { topic: work.id, member: ann.id });
  await until(() => t.a2a.turns(work.id, 1)[0]?.status === 'failed', 'the first attempt to fail');
  const failed = t.a2a.turns(work.id, 1)[0]!;
  const initial = t.messages.get(failed.replyId)!;

  const retry = await api(t, 'POST', `/api/topics/${work.id}/turns/${initial.id}/retry`, { turnId: failed.id });
  assert.deepEqual([retry.status, retry.body.mode], [200, 'continue']);
  await until(() => t.a2a.turns(work.id, 1)[0]?.status === 'completed', 'the original reply to finish on retry');
  const turn = t.a2a.turns(work.id, 1)[0]!;
  const reply = t.messages.get(turn.replyId)!;
  assert.deepEqual([reply.id, reply.createdAt, reply.to], [initial.id, initial.createdAt, ['owner']]);
  assert.ok(reply.createdAt < turn.startedAt, 'the reply keeps its old timestamp');
  t.a2a.markRead(work.id, 'owner', reply.id);
  const plan = (await api(t, 'GET', '/api/plans')).body.find((item: Plan) => item.id === id);
  assert.equal(plan.activity, undefined, 'retry clears the failed state without inventing an inferred wait');
  assert.equal(plan.handler, ann.id);
});

test('a plan marked as started without work is flagged after stallMinutes, and explicit wait is not cleared by system/plugin lines', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Requirements' }), work = t.topics.create({ title: 'Delivery' });
  const owner = { kind: 'member' as const, id: 'owner' };
  const create = async (body: Record<string, unknown>) => (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { doc: summaryDoc(home), ...body })).body.id as string;
  const list = async () => (await api(t, 'GET', '/api/plans')).body as Plan[];
  const read = async (id: string, later = 0) => {
    const plans = await list();
    return planProgress(t.pluginContext, plans, 30 * 60_000, Date.now() + later)(plans.find((plan) => plan.id === id)!).signals;
  };
  const minutes = (n: number) => n * 60 * 1000;

  const review = await create({ title: 'Reviewed work', description: 'Build it' });
  const handoff = (await api(t, 'POST', '/api/plans/' + review + '/start', { topic: work.id, member: ann.id })).body.jump.url.split('/')[1];
  await until(() => t.a2a.live(work.id).length === 0 && !!t.a2a.turns(work.id, 1)[0]?.replyId, 'the delivery reply');
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: review, waiting: { on: '@me', why: '已交付，请验收' } });
  assert.deepEqual((await read(review)).activity, { kind: 'waiting', reason: 'declared' });
  const late = await read(review, minutes(61));
  assert.deepEqual(late.activity, { kind: 'stalled', reason: 'declared' });
  t.messages.publish({ topicId: work.id, from: { kind: 'system', id: 'restart' }, content: '宿主要重启', replyTo: handoff });
  assert.equal((await list()).find((p) => p.id === review)?.waiting?.on, 'owner', 'a host notice on the floor is not an answer');
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: 'plans' }, content: '规划提醒', replyTo: handoff });
  assert.equal((await list()).find((p) => p.id === review)?.waiting?.on, 'owner', 'nor is a plugin member posting there');

  const ask = t.messages.publish({ topicId: work.id, from: owner, content: 'Tidy up later' });
  await tool(t, work.id, ann.id, 'plans', 'plan_note', { title: 'Marked only', state: 'doing', message: ask.id });
  const unstarted = (await list()).find((plan) => plan.title === 'Marked only')!.id;
  assert.equal((await read(unstarted, minutes(29))).activity, undefined);
  assert.deepEqual((await read(unstarted, minutes(31))).activity, { kind: 'stalled', reason: 'unstarted' });
  t.a2a.send({ topicId: work.id, from: owner, targets: [ann.id], content: 'Begin #plans/' + unstarted });
  await until(() => t.a2a.live(work.id).length === 0 && t.a2a.turns(work.id, 5).length === 2, 'a turn on the plan');
  const begun = await read(unstarted, minutes(31));
  assert.equal(begun.activity?.reason === 'unstarted', false, 'a turn after the start counts as beginning');
});

test('an assignee can declare the wait, and member action cards settle only via cards.answer or plan_set', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { mock } = ctx;
  const { body: config, status } = await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  assert.equal(status, 200, JSON.stringify(config));
  t.a2a.hold(true);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Request' }), work = t.topics.create({ title: 'Implementation' });
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Reviewed change', doc: summaryDoc(home) })).body;
  const path = '/api/plans/' + noted.id;
  const { body: started } = await api(t, 'POST', path + '/start', { topic: work.id, member: ann.id });
  const root = started.jump.url.split('/')[1];
  const cards = t.host.runtime.get('cards');
  const list = async () => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === noted.id);
  const actionCardsFor = (targetId: string, planId = noted.id) => t.messages.page(work.id, { limit: 50 }).filter((m) => {
    const p = m.parts[0];
    return m.from.id === 'plans' && p?.type === 'card' && p.kind === 'approval.plan-action'
      && p.data?.plan === planId && (p.to ?? []).includes(targetId);
  });
  const declare = (member: string, why: string) => tool(t, work.id, member, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@pat', why } });
  assert.match(await tool(t, home.id, pat.id, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@pat', why: '不能在承接主题以外填写' } }), /承接主题/);
  assert.equal((await list()).waiting, undefined);
  assert.match(await declare(ann.id, '待复核合入'), /待复核合入/);
  const first = (await list()).waiting;
  assert.deepEqual(first, { on: pat.id, why: '待复核合入', since: Date.now(), seq: 1 });
  assert.deepEqual((await list()).activity, { kind: 'waiting', reason: 'declared' });
  const oldAssignment = structuredClone(kept(t, home.id)[0]!);
  oldAssignment.trail.find((s) => s.what === 'started')!.at -= 2 * 86_400_000;
  const readAt = (elapsed: number) => planProgress(t.pluginContext, [oldAssignment], 60_000, first.since + elapsed)(oldAssignment);
  assert.equal(readAt(59_000).actionCard, undefined, 'an old assignment does not age a new declared wait');
  assert.equal(readAt(60_000).actionCard?.tier, 1);
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: 'owner' }, content: 'Reading along', replyTo: root });
  mock.timers.tick(59_999);
  await list();
  assert.equal(actionCardsFor(pat.id).length, 0);
  mock.timers.tick(1);
  const overdue = await list();
  assert.equal(overdue.escalation?.level, 1);
  const [nudge] = actionCardsFor(pat.id);
  assert.ok(nudge);
  const nudgePart = nudge.parts[0]!;
  assert.ok(nudgePart.type === 'card' && nudgePart.kind === 'approval.plan-action');
  assert.equal(nudgePart.by, ann.id);
  assert.deepEqual(nudgePart.to, [pat.id]);
  assert.match(nudgePart.body!, /待复核合入/);
  assert.ok(!t.inbox('owner').some((m) => m.messageId === nudge.id), 'member action card never leaks to owner inbox');
  assert.ok(!t.host.runtime.get('notices').list().some((n) => n.key === `plans.item:${noted.id}`));
  await declare(ann.id, '待复核合入');
  assert.deepEqual((await list()).waiting, first);
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  mock.timers.tick(30_000);
  await list();
  assert.equal(actionCardsFor(pat.id).length, 1, 'pending action card survives plugin reload without duplicate send');

  // Explicit plan_set(waiting: null) supersedes and closes the pending action card.
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: noted.id, waiting: null });
  const continued = await list();
  assert.equal(continued.waiting, undefined);
  assert.equal(continued.trail.at(-1).what, 'continued');
  assert.notEqual(continued.activity?.kind, 'stalled');
  const closedFirst = t.messages.get(nudge.id)!.parts[0]!;
  assert.ok(closedFirst.type === 'card' && closedFirst.state === 'closed' && closedFirst.closeReason === 'superseded');

  // New wait round -> new action card; plain text reply does NOT settle wait; cards.answer(handoff) settles it!
  await declare(ann.id, '待第二轮复核');
  mock.timers.tick(60_000);
  await list();
  assert.equal(actionCardsFor(pat.id).length, 2, 'a new reason starts its own wait');
  const secondCard = actionCardsFor(pat.id).at(-1)!;
  t.messages.publish({
    topicId: work.id, from: { kind: 'member', id: pat.id }, content: '纯文字回复不关推进卡', replyTo: secondCard.id,
  });
  assert.equal((await list()).waiting?.on, pat.id, 'plain text reply alone does NOT close a pending member action card');
  cards.answer(secondCard.id, pat.id, { rev: 0, approved: true, picked: ['handoff'], text: '复核通过' });
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(kept(t, home.id)[0]?.waiting, undefined, 'cards.answer handoff clears wait');
  const replied = await list();
  assert.equal(replied.waiting, undefined);
  assert.equal(replied.trail.at(-1).where, address.message(work.id, secondCard.id));

  // Disabled reviewer skips straight to Tier 2 (assignee Ann), then after expiry escalates to Tier 4 (owner card).
  await declare(ann.id, '待发布复核');
  assert.equal((await list()).waiting.why, '待发布复核');
  t.members.save({ ...pat, enabled: false });
  mock.timers.tick(60_000);
  await list();
  assert.equal(actionCardsFor(pat.id).length, 2, 'disabled reviewer is skipped to assignee escalation first');
  assert.equal(actionCardsFor(ann.id).length, 1, 'Tier 2 sends action card to assignee Ann');
  mock.timers.tick(60_000);
  await list();
  const ownerCards = actionCardsFor('owner');
  assert.equal(ownerCards.length, 1, 'Tier 4 escalates to owner intervention card');
  assert.match(ownerCards[0]!.content, /待发布复核/);
  t.members.save({ ...pat, enabled: true });
  const reassigned = (await api(t, 'PATCH', path, { member: pat.id })).body;
  assert.equal(reassigned.waiting, undefined);
  const closedOwner = t.messages.get(ownerCards[0]!.id)!.parts[0];
  assert.ok(closedOwner?.type === 'card' && closedOwner.state === 'closed' && closedOwner.closeReason === 'superseded',
    'reassigning supersedes pending owner intervention card');
  await api(t, 'PATCH', path, { state: 'done' });
});

test('declared review reminders stay with the actual request and its audience, including across topics', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const third = t.members.save({ name: 'Kim', handle: 'kim', adapter: 'echo' });
  const work = t.topics.create({ title: 'Implementation' }), review = t.topics.create({ title: 'Review' });
  const from = { kind: 'member' as const, id: ann.id }, visibility = [ann.id, pat.id];
  const { body: plan } = await api(t, 'POST', '/api/topics/' + work.id + '/plans', { title: 'Candidate review', doc: summaryDoc(work) });
  const started = (await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: work.id, member: ann.id })).body.jump.url.split('/')[1];
  const floor = t.messages.publish({ topicId: review.id, from, content: 'Release candidate' });
  const request = t.messages.publish({ topicId: review.id, replyTo: floor.id, from, visibility, content: 'Review candidate 11c272f' });
  const where = address.message(review.id, request.id);
  const seen = (id: string) => t.messages.forMember(id).page(review.id).filter((m) => m.from.id === 'plans');
  const book = () => kept(t, work.id)[0]!;
  const declare = (on: string) => tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: plan.id, where: request.id, waiting: { on, why: 'Review candidate 11c272f' },
  });
  const speak = (topicId: string, thread: string, content: string) => t.messages.publish({
    topicId, replyTo: thread, from: { kind: 'member', id: pat.id }, visibility, content,
  });
  speak(review.id, floor.id, 'Feedback on an older candidate');
  await declare('@pat');
  speak(work.id, started, 'An unrelated reply on the original assignment');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(book().waiting?.on, pat.id);
  ctx.mock.timers.tick(60_000);
  await Promise.resolve();
  const [nudge] = seen(pat.id);
  assert.ok(nudge);
  assert.deepEqual([nudge.thread, nudge.to, nudge.visibility], [null, [pat.id], visibility]);
  assert.ok(nudge.parts.some((part) => part.type === 'card' && part.kind === 'approval.plan-action'));
  assert.ok(nudge.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === address.message(review.id, floor.id)));
  assert.ok(nudge.content.includes('11c272f') && nudge.content.includes('](#' + where + ')'));
  assert.deepEqual(seen('owner'), []);
  assert.deepEqual(seen(third.id), []);
  assert.ok(t.a2a.unread(review.id).some((item) => item.messageId === nudge.id && item.memberId === pat.id));
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  ctx.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(seen(pat.id).length, 1);
  assert.ok(!t.host.runtime.get('notices').list().some((n) => n.text.includes('11c272f')));
  const ownerView = (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === plan.id);
  assert.ok(!JSON.stringify(ownerView).includes(request.id) && !JSON.stringify(ownerView).includes('11c272f'));
  // Casual reply in the review floor does not clear the wait; answering the action card with handoff does.
  speak(review.id, floor.id, 'Casual note in the floor');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(book().waiting?.on, pat.id);
  t.host.runtime.get('cards').answer(nudge.id, pat.id, { rev: 0, approved: true, picked: ['handoff'], text: 'Candidate reviewed' });
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(book().waiting, undefined, 'card answer clears private review wait');
  assert.equal(book().trail.at(-1)?.where, address.message(review.id, nudge.id));
  await declare('@kim');
  ctx.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(seen(third.id).length, 0, 'a recipient outside the request scope is never nudged elsewhere');
  assert.ok(!t.messages.page(work.id).some((m) => m.from.id === 'plans' && m.to.includes(third.id)));
  const result = 'ReviewReceiptParticipantsOnly';
  await tool(t, review.id, ann.id, 'plans', 'plan_set', { id: plan.id, state: 'done', where: request.id, why: result });
  assert.ok(t.messages.forMember(ann.id).page(work.id).some((m) => m.content.includes(result)));
  assert.ok(!t.messages.forMember('owner').page(work.id).some((m) => m.content.includes(result)));
  const context = (member: typeof ann) => topicContext(t.host.runtime, { topicId: work.id, member });
  assert.match((await context(ann)).join('\n'), new RegExp(`已了结的规划：1 条（需要时用 plan_list\\(topic: "${work.id}", closed: true\\) 查看）`));
  assert.ok(!(await context(ann)).join('\n').includes(result));
  assert.ok(!(await context(third)).join('\n').includes(result));
  const listFor = (member: typeof ann) => t.host.runtime.get('entry').invoke('plans.list', { topic: work.id, closed: true }, { member, topicId: work.id });
  assert.ok(JSON.stringify(await listFor(ann)).includes(result));
  assert.ok(!JSON.stringify(await listFor(third)).includes(result));
  const [memory] = (await captureRegistrations(t.host.runtime, 'memory.sources', 'register')).registered.get('plans') as MemorySource[];
  assert.ok(memory && !JSON.stringify(await memory.docs(work.id)).includes(result));
  t.topics.remove(review.id);
  t.topics.purge(review.id);
  const afterPurge = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.ok(!JSON.stringify(afterPurge).includes(request.id) && !JSON.stringify(afterPurge).includes(result));
});

test('the travel review at hop eleven reaches Dex once in its own floor through the declared plan', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 10);
  const pollux = t.members.save({ name: 'Pollux', handle: 'pollux', adapter: 'echo' });
  const dex = t.members.save({ name: 'Dex', handle: 'dex', adapter: 'echo' });
  const work = t.topics.create({ title: 'Travel plugin' });
  const { body: plan } = await api(t, 'POST', '/api/topics/' + work.id + '/plans', { title: 'Travel 0.3.0', doc: summaryDoc(work) });
  const start = (await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: work.id, member: pollux.id })).body.jump.url;
  t.a2a.markRead(work.id, pollux.id, start.split('/')[1]);
  const floor = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [pollux.id], content: 'Review the travel plugin' }).message;
  let last = floor;
  for (let i = 1; i <= 10; i++) {
    const [from, to] = i % 2 ? [pollux, dex] : [dex, pollux];
    t.a2a.markRead(work.id, from!.id, last.id);
    last = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: from!.id }, targets: [to!.id], replyTo: last.id,
      content: i === 10 ? 'Prepare the candidate\n!slow 100\n!say (at)dex 请复核候选 11c272f 的旅行插件' : 'Revision ' + i }).message;
  }
  t.a2a.hold(false);
  await until(() => t.a2a.live(work.id).some((turn) => turn.memberId === pollux.id && turn.read.includes(last.id)), 'Pollux to prepare the eleventh handoff');
  t.a2a.hold(true);  // Finish the current turn, keeping the real inbox available for inspection.
  const request = t.a2a.live(work.id).find((turn) => turn.memberId === pollux.id)!.messageId;
  await tool(t, work.id, pollux.id, 'plans', 'plan_set', { id: plan.id, where: request, waiting: { on: '@dex', why: '请复核旅行插件候选 11c272f' } });
  assert.equal(kept(t, work.id)[0]?.waiting?.on, dex.id);
  const facts = () => t.a2a.blockedHandoffs(work.id, pollux.id);
  const nudges = () => t.messages.page(work.id).filter((m) => m.from.id === 'plans' && m.to.includes(dex.id));
  await until(() => nudges().length === 1, 'the plan to receive a real bounded delivery');
  const h = facts().find((item) => item.sourceMessageId === request)!;
  const [nudge] = nudges();
  assert.ok(nudge && h.authority);
  assert.deepEqual([h.depth, h.blocked, h.delivered, h.remaining], [11, [dex.id], [], []]);
  assert.deepEqual(t.messages.get(request)?.to, []);
  assert.deepEqual([nudge.thread, nudge.replyTo, nudge.to], [floor.id, request, [dex.id]]);
  assert.ok(nudge.content.includes(plan.id) && nudge.content.includes('11c272f') && nudge.content.includes(request));
  assert.equal(kept(t, work.id)[0]?.trail.findLast((s) => s.what === 'reminded')?.where, address.message(work.id, nudge.id));
  assert.ok(t.a2a.unread(work.id).some((item) => item.memberId === dex.id && item.messageId === nudge.id));
  assert.equal(t.inbox('owner').length, 0);
  t.host.runtime.emitPhase(Phase.HANDOFF_BLOCKED, { id: h.id, sourceTopicId: work.id, topicId: work.id, hold() {} });
  assert.equal(nudges().length, 1);
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  await until(() => !kept(t, work.id)[0]?.waiting, 'the real receiver reply to update the same plan after restarting');
  const reply = kept(t, work.id)[0]!.trail.findLast((s) => s.what === 'continued')!;
  const receiver = t.a2a.turns(work.id).find((turn) => turn.memberId === dex.id && turn.trace?.read.includes(nudge.id));
  assert.ok(receiver && t.turnInput(receiver).includes('11c272f'));
  assert.equal(receiver.depth, h.depth);
  assert.deepEqual([reply.by, reply.where], [dex.id, address.message(work.id, receiver.replyId)]);
  assert.equal(nudges().length, 1);
  assert.equal(kept(t, work.id)[0]!.trail.filter((s) => s.what === 'reminded').length, 1);
  ctx.diagnostic(JSON.stringify({ plan: plan.id, depth: h.depth, original: request, originalRecipients: h.delivered,
    reviewFloor: floor.id, start, reminder: nudge.id, addressed: nudge.to, receiverTurn: receiver.id, reply: reply.where, remindersAfterRestart: nudges().length }));
});

test('a held cross-topic handoff follows its existing wait and records the real destination reply privately', async (ctx) => {
  const realNow = Date.now.bind(Date), resetAt = realNow() + 86_400_000;
  let used = 93;
  const t = await testHost(undefined, [{
    name: 'test-review-quota', start(ctx) {
      ctx.implement('adapter', { name: 'review-quota', adapter: {
        ...echoAdapter, quota: async () => [{ label: 'week', usedPercent: used, resetsAt: resetAt }],
      } });
    },
  }]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'review-quota' });
  const work = t.topics.create({ title: 'Travel' }), review = t.topics.create({ title: 'Review' });
  const { body: plan } = await api(t, 'POST', '/api/topics/' + work.id + '/plans', { title: 'Review a candidate', doc: summaryDoc(work) });
  const start = (await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: work.id, member: ann.id })).body.jump.url;
  t.a2a.markRead(work.id, ann.id, start.split('/')[1]);
  const scope = [ann.id, bob.id, pat.id];
  const root = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], visibility: scope, content: 'Prepare review' }).message;
  t.a2a.markRead(work.id, ann.id, root.id);
  const source = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: ann.id }, targets: [bob.id],
    replyTo: root.id, content: 'Review candidate only the participants may read' }).message;
  const release = pauseTurnInput(t);
  ctx.after(release);
  t.a2a.hold(false);
  await until(() => t.a2a.live(work.id).some((turn) => turn.memberId === bob.id), 'Bob to receive the private handoff');
  t.a2a.hold(true);
  const why = 'Please review candidate 11c272f';
  const set = (fields: object) => tool(t, work.id, bob.id, 'plans', 'plan_set', { id: plan.id, ...fields });
  await set({ where: source.id, waiting: { on: '@pat', why } });
  await until(() => kept(t, work.id)[0]?.waiting?.until === resetAt, 'the provider reset to be saved on the declared wait');
  const refused = await tool(t, work.id, bob.id, 'hostlet', 'post_to_topic', {
    topicId: review.id, targets: ['@pat'], content: '@pat Please review 11c272f for #plans/' + plan.id, messageIds: [source.id],
  });
  assert.match(refused, /接力深度/);
  const facts = () => t.a2a.blockedHandoffs(work.id, bob.id);
  const sent = () => t.messages.forMember(pat.id).page(review.id).filter((m) => m.from.id === 'plans' && m.to.includes(pat.id));
  release();
  await idle(t, work.id);
  assert.equal(facts()[0]?.state, 'pending');
  assert.equal(sent().length, 0);
  assert.equal(kept(t, work.id)[0]?.waiting?.until, resetAt);
  assert.equal(sent().length, 0);
  used = 6;
  ctx.mock.method(Date, 'now', () => realNow() + 86_401_000);
  t.host.runtime.emit('plans.changed', { topicIds: [work.id] });
  await until(() => sent().length === 1, 'one private plan reminder in the destination main channel');
  const [nudge] = sent();
  assert.ok(nudge);
  assert.deepEqual([nudge.thread, nudge.to, nudge.visibility], [null, [pat.id], scope]);
  assert.ok(nudge.content.includes(plan.id) && nudge.content.includes(source.id));
  assert.ok(nudge.parts.some((part) => part.type === 'reference' && part.address === address.message(work.id, source.id)));
  assert.equal(kept(t, work.id)[0]?.trail.findLast((s) => s.what === 'reminded')?.where, address.message(review.id, nudge.id));
  assert.deepEqual(t.messages.forMember('owner').page(review.id), []);
  assert.deepEqual(t.inbox('owner'), []);
  t.a2a.hold(false);
  await until(() => !kept(t, work.id)[0]?.waiting, 'a real reply at the cross-topic destination');
  const receiver = t.a2a.turns(review.id).find((turn) => turn.memberId === pat.id && turn.trace?.read.includes(nudge.id));
  assert.ok(receiver);
  assert.equal(kept(t, work.id)[0]?.trail.at(-1)?.where, address.message(review.id, receiver.replyId));
  assert.equal(sent().length, 1);
});

test('a blocked post under a deferred wait stays held and a superseding owner decision settles just that work', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Owner approval' });
  const { body: plan } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Private review', doc: summaryDoc(topic) });
  await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: topic.id, member: ann.id });
  const origin = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: 'Prepare' }).message;
  const handoff = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, targets: [bob.id], replyTo: origin.id, content: 'Coordinate review' }).message;
  const setWait = (waiting: object) => tool(t, topic.id, bob.id, 'plans', 'plan_set', { id: plan.id, where: handoff.id, waiting });
  await setWait({ on: '@pat', why: 'Review', until: new Date(Date.now() + 86_400_000).toISOString() });
  const refused = await tool(t, topic.id, bob.id, 'hostlet', 'post_message', {
    replyTo: handoff.id, targets: ['@pat'], content: 'Review #plans/' + plan.id,
  });
  assert.match(refused, /接力深度/);
  const fact = () => t.a2a.blockedHandoffs(topic.id, bob.id)[0]!;
  assert.deepEqual([fact().kind, fact().state, fact().remaining], ['post', 'pending', [pat.id]]);
  await setWait({ on: '@me', accept: true, why: 'Approve the revised scope' });
  await until(() => fact().state === 'handled', 'superseded review to leave the queue');
  assert.ok(!t.a2a.unread(topic.id).some((item) => item.memberId === pat.id));
  assert.equal(kept(t, topic.id)[0]!.waiting?.on, 'owner');
  // The owner is asked once, on the plan's own card: no blocked-handoff item.
  await until(() => t.inbox('owner').length === 1, 'the owner card');
  const [only] = t.inbox('owner');
  assert.equal(only!.from.id, 'plans');
  const card = t.messages.get(only!.messageId)!.parts[0];
  assert.ok(card?.type === 'card' && card.title.startsWith('确认结项'));
});

for (const linked of [true, false]) {
  test('a declared plan respects a manual ' + (linked ? 'delivery receipt on another floor' : 'contact without discharging its handoff'), async (ctx) => {
    const t = await testHost();
    ctx.after(() => t.close());
    t.a2a.hold(true);
    t.config.set('settings', 'a2a.maxDepth', 1);
    const assignee = t.members.save({ name: 'Pollux', handle: 'pollux', adapter: 'echo' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
    const dex = t.members.save({ name: 'Dex', handle: 'dex', adapter: 'echo' });
    const topic = t.topics.create({ title: 'Manual travel review' });
    const { body: plan } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Review travel', doc: summaryDoc(topic) });
    await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: topic.id, member: assignee.id });
    const owner = { kind: 'member' as const, id: 'owner' };
    const root = t.a2a.send({ topicId: topic.id, from: owner, targets: [assignee.id], content: 'Prepare the candidate' }).message;
    const task = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: assignee.id }, replyTo: root.id,
      targets: [bob.id], content: 'Organize the travel review' }).message;
    const setDeadline = (time: number) => tool(t, topic.id, bob.id, 'plans', 'plan_set', { id: plan.id, where: task.id,
      waiting: { on: dex.id, why: 'Review candidate 11c272f', until: new Date(time).toISOString() } });
    await setDeadline(Date.now() + 86_400_000);
    const result = await tool(t, topic.id, bob.id, 'hostlet', 'post_message', { replyTo: task.id, targets: ['@dex'],
      content: 'Review 11c272f for #plans/' + plan.id });
    assert.match(result, /接力深度/);
    const fact = () => t.a2a.blockedHandoffs(topic.id, bob.id)[0]!;
    assert.equal(fact().state, 'pending');
    const content = linked ? '请复核这版候选 [原交单](#' + address.message(topic.id, task.id) + ')' : '请看一下接下来的安排';
    const manual = t.a2a.send({ topicId: topic.id, from: owner, targets: [dex.id], content }).message;
    await setDeadline(Date.now() - 1_000);
    const book = () => kept(t, topic.id)[0]!;
    if (linked) {
      await until(() => book().trail.findLast((s) => s.what === 'reminded')?.where === address.message(topic.id, manual.id), 'the plan to record the actual human delivery');
      assert.deepEqual([fact().remaining, fact().receipts?.[dex.id]?.messageId, book().trail.at(-1)?.by], [[], manual.id, 'owner']);
      const reply = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: dex.id }, replyTo: manual.id, targets: [], content: '已复核这版候选' }).message;
      await until(() => !book().waiting, 'the manual handoff’s receiver to answer on its actual floor');
      assert.equal(book().trail.at(-1)?.where, address.message(topic.id, reply.id));
    } else {
      await until(() => fact().state === 'returned', 'unconfirmed work to go back to its original assignee');
      assert.deepEqual([fact().remaining, fact().contacts?.[dex.id]?.messageId, fact().receipts?.[dex.id]], [[dex.id], manual.id, undefined]);
      assert.deepEqual(t.messages.get(fact().receipt!.messageId)?.to, [assignee.id]);
      assert.deepEqual([book().waiting, book().trail.at(-1)?.where],
        [undefined, address.message(topic.id, fact().receipt!.messageId)]);
    }
    assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
    assert.deepEqual(t.messages.page(topic.id).filter((m) => m.to.includes(dex.id)).map((m) => m.id), [manual.id]);
    assert.deepEqual(t.inbox('owner'), []);
    ctx.diagnostic(JSON.stringify({ plan: plan.id, manual: manual.id, receipts: fact().receipts, contacts: fact().contacts,
      remaining: fact().remaining, state: fact().state, automaticNudges: 0 }));
  });
}

test('a declared wait shows the named reviewer working on its floor', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Review' });
  const { body: noted } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Prepare a release', doc: summaryDoc(topic) });
  const path = '/api/plans/' + noted.id;
  const { body: started } = await api(t, 'POST', path + '/start', { topic: topic.id, member: ann.id });
  const root = started.jump.url.split('/')[1];
  assert.equal((await api(t, 'PATCH', path, { waiting: { on: pat.id, why: '待复核合入' } })).status, 200);
  t.a2a.markRead(topic.id, ann.id, root);
  t.a2a.hold(false);
  const checkLive = async (replyTo: string | undefined, kind: 'waiting' | 'advancing') => {
    const release = pauseTurnInput(t);
    try {
      t.a2a.send({
        topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [pat.id],
        content: 'Please review\n!say Reviewed', replyTo,
      });
      await until(() => t.a2a.live(topic.id).some((turn) => turn.memberId === pat.id), 'the reviewer to start');
      const { body } = await api(t, 'GET', '/api/plans');
      assert.equal(body[0].waiting.on, pat.id);
      assert.equal(body[0].activity.kind, kind);
      if (kind === 'advancing') {
        const plans = kept(t, topic.id);
        const overdue = planProgress(t.pluginContext, plans, 1, Date.now() + 1_000)(plans[0]!);
        assert.deepEqual(overdue.signals.activity, { kind: 'advancing', reason: 'turn' });
        assert.equal(overdue.actionCard, undefined, 'the running review postpones an overdue nudge');
      }
    } finally {
      release();
    }
    await idle(t, topic.id);
  };
  await checkLive(undefined, 'waiting');
  await checkLive(root, 'advancing');
  // A live turn pauses escalation without silently clearing the wait; explicit return clears it.
  assert.equal((await api(t, 'GET', '/api/plans')).body[0].waiting.on, pat.id);
  await tool(t, topic.id, pat.id, 'plans', 'plan_set', { id: noted.id, waiting: null });
  assert.equal((await api(t, 'GET', '/api/plans')).body[0].waiting, undefined);
});

test('each owner wait gets its own card in the work topic, while a stalled assignment reminds its own member once', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { mock } = ctx;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Delivery' });
  const start = async (title: string) => {
    const { body: note } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title, doc: summaryDoc(topic) });
    const { body } = await api(t, 'POST', '/api/plans/' + note.id + '/start', { topic: topic.id, member: ann.id });
    return body;
  };
  const waits = [await start('Scan code'), await start('Confirm changes')];
  const idle = await start('No active work');
  const patch = (p: Plan, body: unknown) => api(t, 'PATCH', '/api/plans/' + p.id, body);
  for (const plan of waits) {
    const { status, body } = await patch(plan, { waiting: { on: 'owner', accept: true, why: '待机主验收' } });
    assert.equal(status, 200, JSON.stringify(body));
  }
  const list = () => api(t, 'GET', '/api/plans');
  const cards = () => t.host.runtime.get('notices').list().filter((n) => n.key?.startsWith('plans.item:'));
  const actionCards = () => t.messages.page(topic.id, { limit: 30 }).filter((m) => {
    const part = m.parts[0];
    return m.from.id === 'plans' && part?.type === 'card' && part.kind === 'approval.plan-action' && part.state === 'pending';
  });
  const confirmCards = () => t.messages.page(topic.id, { limit: 30 }).flatMap((m) => {
    const part = m.parts[0];
    return m.from.id === 'plans' && part?.type === 'card' && part.kind === 'approval.plan-acceptance' && part.state === 'pending' ? [{ m, part }] : [];
  });
  await until(() => confirmCards().length === 2, 'each owner wait gets its own card in the work topic at once');
  assert.match(confirmCards().map(({ part }) => part.title + part.body).join('\n'), /确认结项 · Scan code[\s\S]*要你确认：待机主验收/);
  assert.ok(confirmCards().every(({ m }) => m.to.includes('owner')));
  mock.timers.tick(30 * 60_000);
  const { body } = await list();
  assert.equal(cards().length, 0, 'no legacy plans.item notice is created');
  assert.equal(actionCards().length, 1);
  assert.deepEqual(actionCards()[0]!.to, [ann.id]);
  assert.equal(actionCards()[0]!.thread, null);
  assert.ok(actionCards()[0]!.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === idle.jump.url));
  assert.match(actionCards()[0]!.content, /无人推进/);
  assert.equal(body.find((p: Plan) => p.id === idle.id).activity.kind, 'stalled');
  mock.timers.tick(60_000);
  await list();
  assert.equal(actionCards().length, 1);
  await patch(waits[0], { state: 'done' });
  await until(() => confirmCards().length === 1, 'closing a plan closes its card');
  await patch(waits[1], { state: 'later', why: '先不做' });
  await until(() => confirmCards().length === 0, 'deferring a plan closes its card');
  assert.equal(cards().length, 0);
});

test('a plan waiting on the owner without acceptance items gets a confirmation card: approve closes, send back returns with the note', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Delivery' });
  const cards = t.host.runtime.get('cards');
  const start = async (title: string) => {
    const { body } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title, doc: summaryDoc(topic) });
    await api(t, 'POST', '/api/plans/' + body.id + '/start', { topic: topic.id, member: ann.id });
    return body.id as string;
  };
  const cardOf = (id: string) => cards.pending({ topicId: topic.id }).find((m) => {
    const part = m.parts[0];
    return part?.type === 'card' && (part.data as { plan?: string } | undefined)?.plan === id;
  });
  const answer = (messageId: string, approved: boolean, text?: string) => {
    const part = t.messages.get(messageId)!.parts[0];
    assert.ok(part?.type === 'card');
    return api(t, 'POST', '/api/cards/' + messageId + '/answer', { rev: part.rev, approved, ...(text ? { text } : {}) });
  };
  const stored = (id: string) => kept(t, topic.id).find((p) => p.id === id)!;

  const accepted = await start('Phone check');
  await api(t, 'PATCH', '/api/plans/' + accepted, { waiting: { on: 'owner', accept: true, why: '在 iPhone 上刷新 PWA，主屏图标应是新图标' } });
  await until(() => !!cardOf(accepted), 'the confirmation card');
  const card = cardOf(accepted)!;
  const part = card.parts[0]!;
  assert.ok(part.type === 'card');
  assert.equal(part.title, '确认结项 · Phone check');
  assert.match(part.body!, /要你确认：在 iPhone 上刷新 PWA/);
  assert.deepEqual(card.to, ['owner']);
  assert.equal((await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === accepted).jump.url, address.message(topic.id, card.id));
  assert.equal((await answer(card.id, true)).status, 200);
  await until(() => stored(accepted).state === 'done', 'approving closes the plan');
  assert.equal(stored(accepted).trail.at(-1)!.why, '机主确认结项');

  const returned = await start('Unclear check');
  await api(t, 'PATCH', '/api/plans/' + returned, { waiting: { on: 'owner', accept: true, why: '待机主验收' } });
  await until(() => !!cardOf(returned), 'the second card');
  assert.equal((await answer(cardOf(returned)!.id, false, '不清楚要验什么，写清入口和步骤')).status, 200);
  await until(() => !stored(returned).waiting, 'sending back clears the wait');
  assert.equal(stored(returned).state, 'doing');
  assert.equal(stored(returned).trail.at(-1)!.why, '机主答复并交回：不清楚要验什么，写清入口和步骤');
  assert.equal(stored(returned).acceptance, undefined, 'a confirmation records no acceptance items');
});

test('a confirmation card lists every open item, takes a new revision when one changes, and says what it released', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Delivery' });
  const cards = t.host.runtime.get('cards');
  const { body } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Mixed checks', doc: summaryDoc(topic), acceptance: [
    { entry: 'tests', action: 'run', result: 'green', by: 'self' },
    { entry: 'console', action: 'open', result: 'looks right', by: 'owner' },
  ] });
  const id = body.id as string;
  await api(t, 'POST', '/api/plans/' + id + '/start', { topic: topic.id, member: ann.id });
  await api(t, 'PATCH', '/api/plans/' + id, { waiting: { on: 'owner', accept: true, why: '看一下控制台' } });
  const card = () => cards.pending({ topicId: topic.id }).find((m) => m.parts[0]?.type === 'card');
  await until(() => !!card(), 'the confirmation card');
  const first = card()!, part = first.parts[0]!;
  assert.ok(part.type === 'card');
  assert.match(part.body!, /还有 2 项验收未通过[\s\S]*green[\s\S]*looks right/);
  // Editing an open item gives the card a new revision; the earlier one cannot close the plan.
  const items = (await api(t, 'GET', '/api/plans/' + id)).body.acceptance;
  await api(t, 'PATCH', '/api/plans/' + id, { acceptance: [{ ...items[0], result: 'all green' }, items[1]].map(({ id: itemId, entry, action, result, by }) => ({ id: itemId, entry, action, result, by })) });
  await until(() => { const now = card()?.parts[0]; return now?.type === 'card' && now.rev > part.rev; }, 'a new revision');
  assert.equal((await api(t, 'POST', '/api/cards/' + first.id + '/answer', { rev: part.rev, approved: true })).status, 409);
  const current = card()!.parts[0]!;
  assert.ok(current.type === 'card');
  assert.match(current.body!, /all green/);
  const answered = await api(t, 'POST', '/api/cards/' + first.id + '/answer', { rev: current.rev, approved: true });
  assert.equal(answered.status, 200);
  const plan = () => kept(t, topic.id).find((p) => p.id === id)!;
  await until(() => plan().state === 'done', 'closed');
  assert.equal(plan().trail.at(-1)!.why, '机主确认结项（放行 2 项未通过验收项）');
  await until(() => { const p = t.messages.get(first.id)!.parts[0]; return p?.type === 'card' && !!p.outcome; }, 'the card receipt');
  const done = t.messages.get(first.id)!.parts[0]!;
  assert.ok(done.type === 'card');
  assert.equal(done.outcome?.text, '已确认结项，放行 2 项未通过验收项');
});

test('a failed idle action card backs off and retries cleanly after new work stalls', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Delivery' });
  const owner = { kind: 'member' as const, id: 'owner' };
  const { body: noted } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Recover a reminder', doc: summaryDoc(topic) });
  const { body: started } = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  const root = started.jump.url.split('/')[1];
  const send = t.a2a.send;
  let attempts = 0;
  ctx.mock.method(t.a2a, 'send', (input: Parameters<typeof send>[0]) => {
    if (input.from.id === 'plans' && ++attempts === 1) throw new Error('temporary delivery failure');
    return send(input);
  });
  const actionCards = () => t.messages.page(topic.id, { limit: 30 }).filter((m) =>
    m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'));
  const refresh = async (advanceMs = 31 * 60_000) => {
    ctx.mock.timers.setTime(Date.now() + advanceMs);
    t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: 'test' }, content: 'Channel refresh' });
    return (await api(t, 'GET', '/api/plans')).body[0];
  };
  const work = async () => {
    ctx.mock.timers.setTime(Date.now() + 1_000);
    t.a2a.markRead(topic.id, ann.id);
    t.a2a.hold(false);
    const { message } = t.a2a.send({
      topicId: topic.id, from: owner, targets: [ann.id], replyTo: root, content: 'Please continue\n!say Published a revision',
    });
    await until(() => {
      const turn = t.a2a.turns(topic.id, 1)[0];
      return !!turn?.replyId && turn.endedAt !== null && t.messages.get(turn.replyId)?.replyTo === message.id;
    }, 'new related work to finish');
    t.a2a.hold(true);
  };

  await refresh(31 * 60_000);
  assert.equal(attempts, 1);
  assert.equal(actionCards().length, 0);
  await refresh(5 * 60_000);
  assert.equal(attempts, 1, 'failed send backs off within attentionMs without spinning');

  await work();
  await refresh(31 * 60_000);
  assert.equal(attempts, 2);
  assert.equal(actionCards().length, 1);
  const firstCardId = actionCards()[0]!.id;

  await work();
  await refresh(31 * 60_000);
  assert.equal(attempts, 3);
  assert.equal(actionCards().length, 2);
  assert.notEqual(actionCards().at(-1)!.id, firstCardId);
});

test('plain text reply to an idle action card keeps it pending until explicit plan_set or cards.answer', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Delivery' });
  const { body: noted } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Needs a reviewer', doc: summaryDoc(topic) });
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  const read = async () => (await api(t, 'GET', '/api/plans')).body[0];
  ctx.mock.timers.tick(31 * 60_000);
  const stalled = await read();
  const cardMsg = t.messages.page(topic.id, { limit: 20 }).find((m) =>
    m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'))!;
  assert.ok(cardMsg);
  const reply = (content: string, targets: string[]) => t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, content, targets, replyTo: cardMsg.id,
  }).message;
  reply('收到', []);
  assert.deepEqual((await read()).activity, stalled.activity);
  assert.equal((await read()).lastWorkAt, stalled.lastWorkAt);
  const stillPending = t.messages.get(cardMsg.id)!.parts[0]!;
  assert.ok(stillPending.type === 'card' && stillPending.state === 'pending', 'plain text reply keeps member action card pending');

  const handoff = reply('@pat 请复核修订', [pat.id]);
  t.a2a.markRead(topic.id, pat.id, handoff.id);
  assert.equal((await read()).handler, ann.id, 'no inferred wait without explicit declaration');
  await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: noted.id, where: handoff.id, waiting: { on: '@pat', why: '请复核修订' } });
  const reviewing = await read();
  assert.deepEqual(reviewing.activity, { kind: 'waiting', reason: 'declared' });
  assert.equal(reviewing.handler, pat.id);
  const superseded = t.messages.get(cardMsg.id)!.parts[0]!;
  assert.ok(superseded.type === 'card' && superseded.state === 'closed' && superseded.closeReason === 'superseded');
});

test('a member working in the plan topic can say it waits for the owner; the row names who holds it and jumps where it was asked', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Request' }), work = t.topics.create({ title: 'Voice' }), elsewhere = t.topics.create({ title: 'Elsewhere' });
  const { body: noted } = await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Voice plugin', doc: summaryDoc(home) });
  const { body: started } = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  const root = started.jump.url.split('/')[1];
  const get = async () => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === noted.id);
  assert.deepEqual([(await get()).handler, (await get()).jump.kind], [ann.id, 'handoff']);

  const progress = t.messages.publish({ topicId: work.id, from: { kind: 'member', id: ann.id }, content: '接口通了 #plans/' + noted.id, replyTo: root });
  t.messages.publish({ topicId: elsewhere.id, from: { kind: 'member', id: ann.id }, content: '顺带提一句 #plans/' + noted.id });
  assert.deepEqual((await get()).jump, { kind: 'current', url: address.message(work.id, progress.id) }, 'a word in another topic does not move the jump');

  const question = t.messages.publish({ topicId: work.id, from: { kind: 'member', id: pat.id }, content: '@me 用哪家 ASR？#plans/' + noted.id });
  assert.match(await tool(t, work.id, pat.id, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@me', why: '等 lang 选 ASR 服务' }, where: question.id }), /选 ASR 服务/);
  const plan = await get();
  // Mid-task wait on owner keeps handler as assignee and emits no confirmation card.
  assert.deepEqual([plan.handler, plan.assignee, plan.waiting.on], [ann.id, ann.id, 'owner']);
  assert.deepEqual(plan.jump, { kind: 'current', url: address.message(work.id, question.id) });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(!t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card')),
    'mid-task owner wait does not emit a confirmation card');
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: ann.id }, content: '先做别的 #plans/' + noted.id, replyTo: root });
  assert.equal((await get()).jump.url, address.message(work.id, question.id), 'a later word in passing does not move it');

  // Plain chatter on the floor does not clear the wait; explicit accept: true switches handler to owner and emits the closeout card.
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: 'owner' }, content: '还在看', replyTo: question.id });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await get()).waiting.on, 'owner');
  assert.match(await tool(t, work.id, pat.id, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@me', accept: true, why: 'ASR 方案已全部落地，请确认结项' }, where: question.id }), /已提交机主确认结项/);
  assert.equal((await get()).handler, 'owner');
  let cardUrl = '';
  for (let i = 0; i < 100 && !cardUrl; i++) {
    const now = await get();
    if (now.jump.kind === 'acceptance') cardUrl = now.jump.url;
    else await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(cardUrl, 'explicit accept: true jumps to the owner confirmation card');
  const cardPart = t.messages.get(cardUrl.split('/')[1])!.parts[0];
  assert.ok(cardPart?.type === 'card' && cardPart.body!.includes('ASR 方案已全部落地') && cardPart.body!.includes(question.id));
  await api(t, 'PATCH', `/api/plans/${noted.id}`, { waiting: null });
  assert.equal((await get()).waiting, undefined);
  assert.equal((await get()).handler, ann.id);
});

test('a noted plan with an arrangement starts by itself when its prerequisites are done, queued per member', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals' }), work = t.topics.create({ title: 'Delivery' });
  const note = async (title: string, body: Record<string, unknown> = {}) =>
    (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title, doc: summaryDoc(home), ...body })).body.id as string;
  const get = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const dispatch = { mode: 'existing', topic: work.id, member: ann.id };
  const first = await note('Prerequisite');
  const next = await note('Follows the prerequisite', { dependencies: '#plans/' + first, dispatch });
  const later = await note('Follows, but not before its date', { dependencies: '#plans/' + first, dispatch, when: '2999-01-01T00:00' });
  const queued = await note('Also follows', { dependencies: '#plans/' + first, dispatch });
  const manual = await note('Follows, without an arrangement', { dependencies: '#plans/' + first });
  writePluginSettings(t.home, 'plans', { autoStartPerMember: 1 });

  await api(t, 'PATCH', '/api/plans/' + first, { state: 'done' });
  await until(() => t.messages.page(work.id).some((m) => m.from.id === 'plans'), 'the automatic handoff');
  const started = await get(next);
  assert.equal(started.state, 'doing');
  assert.deepEqual([started.trail.at(-1).what, started.trail.at(-1).by, started.trail.at(-1).why, started.trail.at(-1).assignee],
    ['started', 'plans', '自动开工：前置规划都已完成', ann.id]);
  assert.deepEqual(t.messages.page(work.id).find((m) => m.from.id === 'plans')!.to, [ann.id]);
  assert.match(t.history(home.id).join('\n'), /自动开工：前置规划都已完成，规划.*交给主题/);
  assert.equal((await get(later)).state, 'later', 'a date still ahead holds it');
  assert.equal((await get(manual)).state, 'later', 'without an arrangement it waits for someone to start it');
  assert.equal((await get(queued)).state, 'later', 'the member already has as many plans as allowed');
  assert.deepEqual((await get(queued)).autoHold, { reason: 'busy', member: ann.id }, 'the board says why it is held');
  assert.equal((await get(later)).autoHold, undefined, 'a plan whose date is ahead is not held, just not due');
  assert.equal((await get(manual)).autoHold, undefined);

  writePluginSettings(t.home, 'plans', { autoStart: false, autoStartPerMember: 3 });
  await api(t, 'PATCH', '/api/plans/' + manual, { title: 'Follows, without an arrangement (renamed)' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await get(queued)).state, 'later', 'switched off');
  assert.equal((await get(queued)).autoHold, undefined, 'with automatic starts off nothing is held');

  writePluginSettings(t.home, 'plans', { autoStart: true });
  await api(t, 'PATCH', '/api/plans/' + manual, { title: 'Follows, without an arrangement' });
  for (let i = 0; i < 40 && (await get(queued)).state !== 'doing'; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await get(queued)).state, 'doing', 'it starts once the member has room');
  assert.equal((await get(queued)).autoHold, undefined);
});

test('an automatic start goes to the default member of the topic it goes to, and is judged again after the quota read', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals', routing: { mode: 'fix', target: ann.id } });
  const work = t.topics.create({ title: 'Delivery', routing: { mode: 'fix', target: ann.id } });
  const note = async (title: string, body: Record<string, unknown> = {}) =>
    (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title, doc: summaryDoc(home), ...body })).body.id as string;
  const get = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const sent = (topicId: string) => t.messages.page(topicId).filter((m) => m.from.id === 'plans' && m.to.length);

  // No member in the arrangement: the default member of the existing topic, or of the parent of a new one.
  const existing = await note('Into the existing topic', { when: '2020-01-01T00:00', dispatch: { mode: 'existing', topic: work.id } });
  const fresh = await note('Into a new topic', { when: '2020-01-01T00:00', dispatch: { mode: 'new' } });
  await until(() => sent(work.id).length === 1, 'the existing topic handoff');
  assert.deepEqual(sent(work.id)[0]!.to, [ann.id]);
  assert.equal((await get(existing)).assignee, ann.id);
  await until(() => !!t.topics.list().find((topic) => topic.title === 'Into a new topic'), 'the new topic');
  const child = t.topics.list().find((topic) => topic.title === 'Into a new topic')!;
  await until(() => sent(child.id).length === 1, 'the new topic handoff');
  assert.deepEqual([sent(child.id)[0]!.to, (await get(fresh)).assignee], [[ann.id], ann.id]);
  await api(t, 'PATCH', '/api/plans/' + existing, { state: 'done' });
  await api(t, 'PATCH', '/api/plans/' + fresh, { state: 'done' });

  // The quota read is held. Meanwhile the first plan's date moves ahead and a second plan comes due.
  const entry = t.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  let release: (value: unknown) => void = () => {};
  let reads = 0;
  ctx.mock.method(entry, 'invoke', (name: string, args: unknown, caller?: unknown) => {
    if (name !== 'keys.quota') return invoke(name, args, caller as never);
    reads++;
    return reads === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve([{ label: '5h', usedPercent: 10 }]);
  });
  const moved = await note('Due, then moved ahead', { when: '2020-01-01T00:00', dispatch: { mode: 'existing', topic: work.id } });
  await until(() => reads === 1, 'the first quota read');
  await api(t, 'PATCH', '/api/plans/' + moved, { when: '2999-01-01T00:00' });
  const arrived = await note('Comes due during the read', { when: '2020-01-01T00:00', dispatch: { mode: 'existing', topic: work.id } });
  release([{ label: '5h', usedPercent: 10 }]);
  for (let i = 0; i < 40 && (await get(arrived)).state !== 'doing'; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await get(moved)).state, 'later', 'the date moved during the read is honoured');
  assert.equal((await get(arrived)).state, 'doing', 'a plan that came due during the read starts in the next pass');
});

test('a plan carries acceptance items: who checks each, where it was checked, and done waits for all of them', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals' }), work = t.topics.create({ title: 'Delivery' });
  const host = t.host.runtime.get('entry').url;
  const acceptance = [
    { entry: 'npm test', action: 'run the full suite', result: 'all pass', by: 'self' },
    { entry: 'plans page', action: 'edit and start the plan', result: 'one handoff in the floor', by: 'member', target: { host } },
    { entry: '4170 plans page', action: 'open the overview', result: 'the section lists it', by: 'owner', target: { host } },
  ];
  assert.equal((await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Elsewhere', doc: summaryDoc(home),
    acceptance: [{ ...acceptance[2], target: { host: 'http://127.0.0.1:4366' } }] })).status, 400, 'a target is this host for now');
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Accepted work', doc: summaryDoc(home), acceptance })).body;
  assert.deepEqual(noted.acceptance.map((item: { by: string; state: string }) => [item.by, item.state]), [['self', 'pending'], ['member', 'pending'], ['owner', 'pending']]);
  const [self, member, owner] = noted.acceptance.map((item: { id: string }) => item.id);
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  const handoff = t.messages.page(work.id).find((m) => m.content.startsWith('开始做一条规划'))!;
  assert.match(handoff.content, /验收项.*\n.*\[自验·待验\] npm test → run the full suite → all pass/);
  const turn = (await runTurnInit(t.host.runtime, { topicId: work.id, turnId: 'turn_plans_prompt', member: ann, messages: [], append: false, addressed: [] })).input.join('\n');
  assert.match(turn, /「Accepted work」.*还有验收项没通过[\s\S]*\[机主验·待验\] 4170 plans page/);
  const get = async () => (await api(t, 'GET', `/api/plans/${noted.id}`)).body;
  const check = (memberId: string, body: Record<string, unknown>) => tool(t, work.id, memberId, 'plans', 'plan_set', { id: noted.id, ...body });

  assert.equal((await api(t, 'PATCH', '/api/plans/' + noted.id, { statement: 'not a resource' })).status, 400);
  const statement = 'res:topic/' + work.id + '/tmp/验收声明-accepted.md';
  const withStatement = await api(t, 'PATCH', '/api/plans/' + noted.id, { statement });
  assert.equal(withStatement.body.statement, 'res:topic/' + work.id + '/tmp/' + encodeURIComponent('验收声明-accepted.md'), 'kept in its canonical form');
  assert.equal(withStatement.body.statementSource.path, 'tmp/验收声明-accepted.md');
  assert.match(t.messages.page(work.id).at(-1)?.content ?? '', /./);
  assert.match(await check(ann.id, { check: { id: owner, state: 'passed' } }), /只有机主/);
  assert.match(await check(ann.id, { check: { id: member, state: 'passed' } }), /跟进成员以外/);
  await check(ann.id, { check: { id: self, state: 'passed', evidence: ['chat-' + work.id + '/msg_x'], note: '863/863' } });
  // An explicit check environment that is not what the target runs is rejected, with the expected value spelled out.
  const wrongOn = await check(pat.id, { check: { id: member, state: 'passed', on: { host: 'http://127.0.0.1:4366', commit: 'other' } } });
  assert.match(wrongOn, /验收环境与 .* 当前运行版本不符。期望 on 为 \{.*"host"/);
  assert.equal(((await get()).acceptance.find((item: { id: string }) => item.id === member) as { state: string }).state, 'pending', 'a rejected check records nothing');
  const turnNow = (await runTurnInit(t.host.runtime, { topicId: work.id, turnId: 'turn_plans_prompt_now', member: ann, messages: [], append: false, addressed: [] })).input.join('\n');
  assert.match(turnNow, /\[成员验·待验\] plans page/, 'the turn lists it as not passed');
  await check(pat.id, { check: { id: member, state: 'passed' } });
  const checked = (await get()).acceptance.find((item: { id: string }) => item.id === self)!;
  assert.deepEqual([checked.state, checked.checked!.by, typeof checked.checked!.host], ['passed', ann.id, 'string']);
  assert.match(await check(ann.id, { state: 'done' }), /没在目标当前运行的版本上通过.*机主验/s);
  // The owner changes a criterion: it goes back to pending, and the trail says so.
  const changed = await api(t, 'PATCH', '/api/plans/' + noted.id, { acceptance: acceptance.map((item, i) => ({ ...item, id: [self, member, owner][i], ...(i === 0 ? { result: 'all pass, 0 skipped' } : {}) })) });
  assert.equal(changed.body.acceptance[0].state, 'pending');
  assert.match(changed.body.trail.at(-1).why, /改了标准，退回待验.*0 skipped/);
  await check(ann.id, { check: { id: self, state: 'passed' } });
  const done = await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id: owner, state: 'passed' }, state: 'done' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual((await get()).trail.filter((step: { what: string }) => step.what === 'checked').length, 5);
  assert.equal((await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id: owner, state: 'failed' } })).status, 409, 'a closed plan is reopened before it is checked again');
  assert.equal((await api(t, 'PATCH', '/api/plans/' + noted.id, { acceptance: [...acceptance.map((item, i) => ({ ...item, id: [self, member, owner][i], ...(i === 0 ? { result: 'all pass, 0 skipped' } : {}) })), { entry: 'x', action: 'y', result: 'z', by: 'self' }] })).status, 409, 'nor its list edited');
});

test('the closeout card carries the statement, returns work to the assignee and closes the same plan after acceptance', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Requirements' }), work = t.topics.create({ title: 'Delivery' });
  const statement = topicPathResource(work.id, 'tmp/验收声明 规划.md');
  mkdirSync(join(work.dir, 'tmp'), { recursive: true });
  writeFileSync(join(work.dir, 'tmp', '验收声明 规划.md'), '# 主流程');
  const acceptance = [
    { entry: 'tests', action: 'run the suite', result: 'green', by: 'self' },
    { entry: 'workbench', action: 'open this plan', result: 'shows the assignee', by: 'owner',
      target: { host: t.host.runtime.get('entry').url } },
  ];
  const noted = await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Tracked work', doc: summaryDoc(home), acceptance, statement });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  const { id } = noted.body, path = '/api/plans/' + id;
  const [self, owner] = noted.body.acceptance.map((item: { id: string }) => item.id);
  const set = (details: Record<string, unknown>) => api(t, 'PATCH', path, details);
  const saved = () => kept(t, home.id).find((plan) => plan.id === id)!;
  const cards = t.host.runtime.get('cards');
  const pending = () => cards.pending({ topicId: work.id }).filter((message) => message.parts[0]?.type === 'card' && message.parts[0].kind === 'approval.plan-acceptance');
  const currentCard = () => {
    const message = pending()[0]!;
    const part = message.parts[0];
    assert.ok(part?.type === 'card');
    return { message, part };
  };
  const handoff = await api(t, 'POST', path + '/start', { topic: work.id, member: ann.id });
  const transferred = await set({ member: pat.id });
  assert.equal(transferred.body.assignee, pat.id);
  assert.equal(transferred.body.id, id);
  assert.deepEqual(t.messages.get(transferred.body.jump.url.split('/')[1])?.to, [pat.id]);
  const notices = () => t.messages.page(work.id).filter((message) => message.content.includes('已转派'));
  assert.equal(notices().length, 1);
  assert.deepEqual(notices()[0]?.to, [ann.id]);
  await set({ member: pat.id });
  assert.equal(notices().length, 1, 'repeating a transfer does not notify the previous assignee');

  await set({ waiting: { on: 'owner', accept: true, why: '请验工作台' }, where: handoff.body.jump.url.split('/')[1] });
  await until(() => pending().length === 1, 'the owner gets a confirmation card at once');
  const early = currentCard();
  assert.ok(early.part.title?.startsWith('确认结项'));
  assert.match(early.part.body!, /还有 2 项验收未通过/, 'every open item is on the card, the owner one included');
  await set({ check: { id: self, state: 'passed' } });
  assert.equal(t.host.home.codeId, t.host.home.codeCommit);
  if (!t.host.home.codeCommit) {
    // An unpacked source tree without Git has no verifiable deployment. Check that gate, then test the card without a target.
    await until(() => currentCard().part.rev > early.part.rev, 'self check reflected on the card');
    assert.match(currentCard().part.title!, /^确认结项/);
    assert.match(currentCard().part.body!, /还有 1 项验收未通过/);
    delete acceptance[1]!.target;
    await set({ acceptance: [{ ...acceptance[0], id: self }, { ...acceptance[1], id: owner }] });
  }
  await until(() => currentCard().part.title?.startsWith('结项验收'), 'the same card turns into the closeout card');
  const first = currentCard();
  assert.equal(first.message.id, early.message.id);
  assert.deepEqual(first.part.data?.versions, [t.host.home.codeId ?? null]);
  assert.deepEqual(first.message.to, ['owner']);
  assert.equal(first.message.thread, null);
  assert.ok(first.message.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === handoff.body.jump.url));
  assert.match(first.part.body!, /打开验收声明/);
  assert.ok(decodeURIComponent(first.part.body!).includes(statement));
  assert.equal(first.part.items?.[0]?.title, 'shows the assignee');
  const list = async () => (await api(t, 'GET', `/api/plans/${id}`)).body;
  assert.deepEqual((await list()).jump, { kind: 'acceptance', url: address.message(work.id, first.message.id) });

  await set({ acceptance: [{ ...acceptance[0], id: self }, { ...acceptance[1], id: owner, result: 'shows the new assignee' }] });
  await until(() => currentCard().part.rev > first.part.rev, 'updated acceptance criterion');
  assert.equal(currentCard().message.id, first.message.id, 'editing the criteria refreshes the same card');
  const answer = (messageId: string, rev: number, approved: boolean) =>
    api(t, 'POST', '/api/cards/' + messageId + '/answer', { rev, approved, ...(!approved ? { text: '补一条操作步骤' } : {}) });
  assert.equal((await answer(first.message.id, first.part.rev, true)).status, 409, 'the previous revision cannot close the plan');
  const revised = currentCard();
  assert.equal(revised.part.items?.[0]?.title, 'shows the new assignee');
  assert.equal((await answer(revised.message.id, revised.part.rev, false)).status, 200);
  await until(() => saved().acceptance?.[1]?.state === 'failed', 'rejection written to the same plan');
  assert.equal(saved().state, 'doing');
  assert.equal(saved().waiting, undefined);
  assert.equal(saved().acceptance?.[1]?.checked?.note, '补一条操作步骤');
  assert.ok(cards.get(revised.message.id)?.to.includes(pat.id), 'the assignee receives the answered card');
  assert.equal((await list()).jump.url, address.message(work.id, revised.message.id));

  await set({ waiting: { on: 'owner', why: '请重验工作台' } });
  await until(() => pending().length === 1, 'the next acceptance card');
  const followUp = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'After approval', doc: summaryDoc(home),
    prerequisites: [id], dispatch: { mode: 'existing', topic: work.id, member: ann.id } })).body.id;
  const dependent = () => kept(t, home.id).find((plan) => plan.id === followUp);
  assert.equal(dependent()?.state, 'later');
  const final = currentCard();
  assert.notEqual(final.message.id, revised.message.id);
  assert.equal((await answer(final.message.id, final.part.rev, true)).status, 200);
  await until(() => saved().state === 'done', 'acceptance closes the plan');
  assert.equal(saved().acceptance?.[1]?.checked?.by, 'owner');
  assert.equal(saved().trail.at(-1)?.where, address.message(work.id, final.message.id));
  assert.deepEqual((await list()).jump, { kind: 'acceptance', url: address.message(work.id, final.message.id) });
  assert.equal(pending().length, 0);
  await until(() => dependent()?.state === 'doing', 'the dependent plan is handed off after approval');
});

test('acceptance items keep their result while unchanged, and a pass on another version than the target runs goes back to pending', async () => {
  const { withAcceptance, staleChecks, checkAcceptance, unmet } = await import('../src/plugins/plans/acceptance.ts');
  const at = (commit: string, plugins: Record<string, string> = {}) => ({ host: 'h', commit, plugins });
  let n = 0;
  const first = withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'self', target: { host: 'h' } }], () => 'acc_' + ++n, at('aaa')).items;
  const { items } = checkAcceptance(first, { id: 'acc_1', state: 'passed' }, { id: 'mem', owner: false }, at('aaa'));
  assert.equal(withAcceptance(items, [{ id: 'acc_1', entry: 'a', action: 'b', result: 'c', by: 'self', target: { host: 'h' } }], () => 'x').items[0]!.state, 'passed');
  assert.equal(withAcceptance(items, [{ id: 'acc_1', entry: 'a', action: 'b', result: 'changed', by: 'self', target: { host: 'h' } }], () => 'x').items[0]!.state, 'pending');
  assert.throws(() => withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'owner', target: { host: 'other' } }], () => 'x', at('aaa')), /只支持本宿主/);
  assert.throws(() => withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'owner', target: { host: 'h', plugin: 'missing' } }], () => 'x', at('aaa')), /没有在运行的插件/);
  assert.deepEqual(staleChecks(items, at('aaa')), []);
  assert.deepEqual(staleChecks(items, at('bbb')).map((item) => item.id), ['acc_1'], 'a deployment item on this host goes back when the host runs other code');
  assert.deepEqual(staleChecks(items, { host: 'other', commit: 'bbb', plugins: {} }), [], 'another host changing says nothing about this target');

  // A plugin target: the plugin's running version counts, not the host's commit.
  const plugin = withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'owner', target: { host: 'h', plugin: 'sample' } }], () => 'acc_p', at('aaa', { sample: '1.0.0' })).items;
  const passed = checkAcceptance(plugin, { id: 'acc_p', state: 'passed' }, { id: 'owner', owner: true }, at('aaa', { sample: '1.0.0' })).items;
  assert.deepEqual([passed[0]!.checked!.component, passed[0]!.checked!.plugin], ['sample', '1.0.0']);
  assert.equal(unmet(passed, at('zzz', { sample: '1.0.0' })).length, 0, 'the host moving on does not touch a plugin target');
  assert.deepEqual([unmet(passed, at('aaa', { sample: '2.0.0' })).length, staleChecks(passed, at('aaa', { sample: '2.0.0' })).length], [1, 1], 'an updated plugin makes its pass stale');

  const build = withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'self' }], () => 'acc_b').items;
  const built = checkAcceptance(build, { id: 'acc_b', state: 'passed', on: { host: 'worktree', commit: 'aaa' } }, { id: 'mem', owner: false }, at('bbb')).items;
  assert.deepEqual([staleChecks(built, at('ccc')).length, unmet(built, at('ccc')).length], [0, 0], 'a build item stands by the commit it was checked at');
});

test('package passes require the exact build, even with Git ancestry available', async () => {
  const { withAcceptance, checkAcceptance, staleChecks, unmet } = await import('../src/plugins/plans/acceptance.ts');
  const a = 'build-' + 'a'.repeat(32), b = 'build-' + 'b'.repeat(32);
  const at = (commit?: string) => ({ host: 'h', commit, plugins: { plans: commit && `host@${commit}` },
    isAncestor: () => assert.fail('a package build is never a Git revision') });
  for (const target of [{ host: 'h' }, { host: 'h', plugin: 'plans' }]) {
    const { items } = withAcceptance([], [{ entry: 'app', action: 'open', result: 'ready', by: 'owner', target }], () => 'acc_1', at(a));
    const who = { id: 'owner', owner: true };
    const check = { id: 'acc_1', state: 'passed' } as const;
    const passed = checkAcceptance(items, check, who, at(a));
    assert.equal(unmet(passed.items, at(a)).length, 0);
    for (const current of [at(b), at('abcdef01'), at()]) {
      assert.deepEqual(staleChecks(passed.items, current), [passed.item]);
      assert.equal(unmet(passed.items, current).length, 1);
      assert.throws(() => checkAcceptance(items, { ...check, on: passed.item.checked }, who, current), /当前运行版本不符/);
    }
  }
});

test('an owner pass survives a stale reset as protected, and a wrong manual on is rejected for failed too', async () => {
  const { withAcceptance, checkAcceptance, guardOwnerItems, staleChecks } = await import('../src/plugins/plans/acceptance.ts');
  const at = (commit: string, plugins: Record<string, string> = {}) => ({ host: 'h', commit, plugins });
  const items = withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'owner', target: { host: 'h' } }], () => 'acc_1', at('aaa')).items;
  const passed = checkAcceptance(items, { id: 'acc_1', state: 'passed' }, { id: 'owner', owner: true }, at('aaa')).items;
  // The deployment version moves on: the automatic reset keeps the owner's check record and only flips the state.
  const stale = staleChecks(passed, at('bbb'));
  assert.equal(stale.length, 1);
  const reset = passed.map((item) => stale.some((one) => one.id === item.id) ? { ...item, state: 'pending' as const } : item);
  assert.equal(reset[0]!.checked?.by, 'owner', 'the reset keeps the owner pass record');
  // The follower may neither edit nor drop it, and no member check result sticks on it.
  assert.throws(() => guardOwnerItems(reset, [{ ...reset[0]!, result: 'changed' }], { owner: false, follower: true }), /机主已验通过的项只有机主能改动/);
  assert.throws(() => guardOwnerItems(reset, [], { owner: false, follower: true }), /机主已验通过的项只有机主能改动/);
  assert.throws(() => checkAcceptance(reset, { id: 'acc_1', state: 'pending' }, { id: 'mem', owner: false }, at('bbb')), /机主已验通过的项只有机主能改动/);
  assert.throws(() => checkAcceptance(reset, { id: 'acc_1', state: 'failed' }, { id: 'mem', owner: false }, at('bbb')), /机主已验通过的项只有机主能改动/);

  // A manual on that does not match the target's running version is rejected with the expected value, for failed as for passed.
  const plain = withAcceptance([], [{ entry: 'a', action: 'b', result: 'c', by: 'self', target: { host: 'h' } }], () => 'acc_9', at('aaa')).items;
  for (const state of ['failed', 'passed'] as const) {
    let message = '';
    try {
      checkAcceptance(plain, { id: 'acc_9', state, on: { host: 'h', commit: 'zzz' } }, { id: 'mem', owner: false }, at('aaa'));
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, /期望 on 为 .*"commit":"aaa"/, `${state} with a wrong manual on is rejected with the expected value`);
  }
  const fine = checkAcceptance(plain, { id: 'acc_9', state: 'failed', on: { host: 'h', commit: 'aaa' } }, { id: 'mem', owner: false }, at('aaa')).items;
  assert.equal(fine[0]!.state, 'failed', 'a correct manual on is accepted');
});

test('a failed reply to an idle reminder marks the plan blocked and never infers waiting on the caller', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  let failNext = false;
  t.registerAdapter('flaky-nudge', {
    title: 'Flaky Nudge',
    applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
    detect: async () => ({ installed: true }),
    open: (adapterCtx) => ({
      start: async () => 'sess_flaky',
      send(input) {
        if (failNext) {
          adapterCtx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: 'model rate limit' });
          return;
        }
        adapterCtx.emit({ type: 'text', turn: input.turnId, delta: '收到' });
        adapterCtx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
      },
      answer() {},
      interrupt: async () => {},
      stop: async () => {},
    }),
  });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'flaky-nudge' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Failed reminder' });
  const { body: noted } = await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Fails on nudge', doc: summaryDoc(topic) });
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'completed', 'initial turn');
  const read = async () => (await api(t, 'GET', '/api/plans')).body[0];

  // Next wake-up (from the stall action card itself) fails with no text.
  failNext = true;
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  ctx.mock.timers.tick(31 * 60_000);
  await read();
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'action card turn to fail');
  const afterReminderFail = await read();
  const reminderMsg = t.messages.page(topic.id, { limit: 20 }).find((m) =>
    m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'))!;
  assert.ok(reminderMsg);
  const reminderId = reminderMsg.id;
  const failedTurn = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const failedReply = t.messages.get(failedTurn.replyId)!;
  assert.equal(failedReply.replyTo, reminderId);
  assert.equal(failedTurn.trace?.delivered[0], reminderId, 'failed turn was triggered by the reminder');
  assert.equal(afterReminderFail.activity.kind, 'blocked', 'failed reminder turn must not be skipped');
  assert.equal(afterReminderFail.activity.reason, 'failure');
  assert.equal(afterReminderFail.activity.detail, 'model rate limit');

  // Even when a failed reply notifies another agent in `to`, awaited() must not infer waiting on that agent.
  const floor = t.messages.get(reminderId)!.thread ?? reminderId;
  const patAsk = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: pat.id }, content: '@ann 再看看', replyTo: floor, targets: [ann.id] }).message;
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).filter((turn) => turn.status === 'failed').length === 2, 'second failure');
  const secondFailed = t.messages.get(t.a2a.turns(topic.id, { memberId: ann.id })[0]!.replyId)!;
  assert.equal(secondFailed.replyTo, patAsk.id);
  assert.deepEqual(secondFailed.to, [pat.id]);
  const afterCallerFail = await read();
  assert.equal(afterCallerFail.activity.kind, 'blocked');
  assert.equal(afterCallerFail.waitingOn, undefined, 'failed reply to pat must not be inferred as waiting on pat');

  // A failed reply from a declared waiter must not clear plan.waiting either.
  await api(t, 'PATCH', '/api/plans/' + noted.id, { waiting: { on: pat.id, why: '待复核' } });
  const failedWait = t.messages.openReply({ topicId: topic.id, memberId: pat.id, replyTo: reminderId, turnId: 'turn_pat_fail' });
  t.messages.closeReply(failedWait.id, { content: '部分输出', parts: [], status: 'failed', reason: 'rate limit' });
  const stillWaiting = await read();
  assert.equal(stillWaiting.waiting?.on, pat.id, 'a failed reply must not resolve a declared wait');
});

test('a plugin target counts by the version the plugin runs: an update on the host makes an earlier pass pending', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const { runtime } = t.host;
  const entry = runtime.get('entry');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Deploy' });
  const probe = 'acceptance-deploy-fixture', source = join(t.home, 'deploy-fixture-source');
  mkdirSync(source);
  const writePlugin = (version: string) => {
    writeFileSync(join(source, 'plugin.yaml'), `pluginId: ${probe}\nversion: ${version}\nruntime: { entrypoint: index.mjs }\n`);
    writeFileSync(join(source, 'index.mjs'), `export default { name: '${probe}', start() {} };\n`);
  };
  writePlugin('1.0.0');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: source } });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const noted = (await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Deployed sample', doc: summaryDoc(topic),
    acceptance: [{ entry: 'sample', action: 'run it', result: 'works', by: 'owner', target: { host: entry.url, plugin: probe } }] })).body;
  assert.equal(noted.acceptance?.length, 1, JSON.stringify(noted));
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  const id = noted.acceptance[0].id;
  await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id, state: 'passed' } });
  const checked = (await read(noted.id)).acceptance[0];
  assert.deepEqual([checked.checked.component, checked.checked.plugin, checked.effective], [probe, '1.0.0', 'passed']);

  writePlugin('2.0.0');
  await entry.invoke('host.plugin_update', { name: probe });
  let after;
  for (let i = 0; i < 40; i++) {
    after = (await read(noted.id)).acceptance[0];
    if (after.state === 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual([after.state, after.effective], ['pending', 'pending'], 'the update makes the 1.0.0 pass stale');
  assert.match((await read(noted.id)).trail.at(-1).why, /acceptance-deploy-fixture 现在运行的版本是 2\.0\.0.*1\.0\.0/);
  assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: noted.id, state: 'done' }), /没在目标当前运行的版本上通过/);
});

test('a built-in plugin target counts by the code the host process started from, and a stopped plugin cannot be verified', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Schedule' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const noted = (await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Scheduled work', doc: summaryDoc(topic),
    acceptance: [{ entry: 'schedule page', action: 'add a task', result: 'it runs', by: 'owner', target: { host: entry.url, plugin: 'schedule' } }] })).body;
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id: noted.acceptance[0].id, state: 'passed' } });
  const checked = (await read(noted.id)).acceptance[0];
  const boot = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return undefined; } })();
  if (boot) assert.equal(checked.checked.plugin, 'host@' + boot, 'a built-in plugin is the code the process started from');
  assert.equal(checked.effective, boot ? 'passed' : 'pending', 'without a known code version it cannot be verified');

  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  let after;
  for (let i = 0; i < 40; i++) {
    after = (await read(noted.id)).acceptance[0];
    if (after.effective === 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(after.effective, 'pending', 'a stopped plugin cannot be verified');
  assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: noted.id, state: 'done' }), /没在目标当前运行的版本上通过/);
});

test('a built-in plugin read again in the same process counts by the code it was read from', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Tools' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const noted = (await api(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Topic tools', doc: summaryDoc(topic),
    acceptance: [{ entry: 'topic tools', action: 'use them', result: 'they work', by: 'owner', target: { host: entry.url, plugin: 'schedule' } }] })).body;
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: topic.id, member: ann.id });
  await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id: noted.acceptance[0].id, state: 'passed' } });
  const before = (await read(noted.id)).acceptance[0];
  // Other code on disk (here: an uncommitted change) and the plugin read again in this process: the old pass no longer holds.
  const marker = new URL('../plans-acceptance-reload-marker.tmp', import.meta.url);
  writeFileSync(marker, 'changed');
  ctx.after(() => rmSync(marker, { force: true }));
  await entry.invoke('host.plugin_reload', { name: 'schedule' });
  let after;
  for (let i = 0; i < 40; i++) {
    after = (await read(noted.id)).acceptance[0];
    if (after.effective === 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (before.effective === 'passed') {
    assert.equal(after.effective, 'pending', 'the reloaded plugin is other code than what was checked');
    assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: noted.id, state: 'done' }), /没在目标当前运行的版本上通过/);
  }
});

test('enabling a plugin that already runs reads nothing, and its earlier pass still holds', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const code = async () => ((await entry.invoke('host.plugins', {})) as { name: string; code?: string }[]).find((one) => one.name === 'schedule')?.code;
  const before = await code();
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'enable' });
  assert.equal(await code(), before, 'the running instance keeps the code it was read from');
});

test('a declared wait accepts a disabled or quota-limited member, wakes on re-enable or reset, and returns to the assignee if still unavailable', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo', enabled: false, options: { model: 'pat-model' } });
  const excluded = t.members.save({ name: 'Out', handle: 'out', adapter: 'echo', enabled: false });
  const home = t.topics.create({ title: 'Goals' });
  const work = t.topics.create({ title: 'Review' });
  t.topics.update(work.id, { members: [ann.id, pat.id] });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const stored = (id: string) => kept(t, home.id).find((p) => p.id === id);
  const nudges = () => t.messages.page(work.id).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划'));

  // 1. Declaring a wait on a disabled member succeeds; an excluded member is still rejected.
  const noted = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Wait disabled', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${noted.id}/start`, { topic: work.id, member: ann.id });
  const rejected = await api(t, 'PATCH', `/api/plans/${noted.id}`, { waiting: { on: excluded.id, why: '不在主题白名单里' } });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /不在这个主题的成员里/);
  const declaredText = await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: noted.id, waiting: { on: '@pat', why: '等 Pat 重新启用后复核' },
  });
  assert.match(declaredText, /等 Pat：等 Pat 重新启用后复核/);
  assert.equal((await read(noted.id)).waiting?.on, pat.id);

  // Re-enabling Pat wakes them in the working floor immediately with a tier 1 action card, without needing stallMinutes.
  t.members.save({ ...pat, enabled: true });
  await until(() => nudges().some((m) => m.to.includes(pat.id) && m.content.includes(`#plans/${noted.id}`)), 're-enable wake action card');
  const wakeCard = nudges().find((m) => m.to.includes(pat.id) && m.content.includes(`#plans/${noted.id}`))!;
  assert.ok(wakeCard.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'), 're-enable wake uses approval.plan-action card');

  // 2. Waiting on a quota-limited member reads keys.quota resetsAt automatically,
  // defers quietly before reset, extends if still limited at reset, and wakes once quota clears.
  const entry = t.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const resetAt = Date.now() + 60_000;
  let quotaState: () => { usedPercent: number; resetsAt?: number; models?: string[] }[] = () => [{ usedPercent: 100, resetsAt: resetAt }];
  ctx.mock.method(entry, 'invoke', (name: string, args: unknown, caller?: unknown) => {
    if (name !== 'keys.quota') return invoke(name, args, caller as never);
    return Promise.resolve(quotaState());
  });
  const limited = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Wait quota', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${limited.id}/start`, { topic: work.id, member: ann.id });
  const setLimited = await api(t, 'PATCH', `/api/plans/${limited.id}`, { waiting: { on: pat.id, why: '等 5h 额度重置后复核' } });
  assert.equal(setLimited.status, 200);
  const beforeReset = await read(limited.id);
  assert.equal(stored(limited.id)?.waiting?.until, resetAt, 'quota reset time filled into waiting.until');
  assert.equal(beforeReset.activity?.kind, 'waiting', 'quietly waiting until reset');
  assert.equal(nudges().some((m) => m.content.includes(`#plans/${limited.id}`)), false, 'no early nudge before reset');

  // Switch Pat's pool to healthy before the reset fires so the reset wake delivers to Pat: another pool of the same
  // account staying full does not limit Pat's model.
  quotaState = () => [{ usedPercent: 12, models: ['pat-model'] }, { usedPercent: 100, resetsAt: resetAt + 86_400_000, models: ['other-model'] }];
  ctx.mock.timers.tick(60_000);
  await read(limited.id);
  assert.ok(nudges().some((m) => m.to.includes(pat.id) && m.content.includes(`#plans/${limited.id}`)), 'quota reset wake to Pat');
  ctx.mock.timers.reset();

  // 3. Explicit waiting.until on a still-disabled member returns the plan to the original assignee when due.
  t.members.save({ ...pat, enabled: false });
  const returning = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Return to assignee', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${returning.id}/start`, { topic: work.id, member: ann.id });
  const badUntil = await api(t, 'PATCH', `/api/plans/${returning.id}`, { waiting: { on: pat.id, why: '坏时间', until: 'soon' } });
  assert.equal(badUntil.status, 400);
  const dueSoon = new Date(Date.now() + 180).toISOString();
  const withUntil = await api(t, 'PATCH', `/api/plans/${returning.id}`, { waiting: { on: pat.id, why: '等 08:20 恢复', until: dueSoon } });
  assert.equal(withUntil.status, 200);
  await until(() => nudges().some((m) => m.to.includes(ann.id) && m.content.includes(`#plans/${returning.id}`)), 'wait due returned to assignee');
  const returned = await read(returning.id);
  assert.equal(returned.waiting, undefined, 'waiting cleared after handback to assignee');
  assert.equal(returned.trail.at(-1).what, 'continued');
  assert.match(returned.trail.at(-1).why, /交还 Ann 接续/);

  // 4. If both the awaited member and the assignee are disabled when due, an owner intervention card surfaces it.
  const stuck = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Both unavailable', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${stuck.id}/start`, { topic: work.id, member: ann.id });
  t.members.save({ ...ann, enabled: false });
  await api(t, 'PATCH', `/api/plans/${stuck.id}`, { waiting: { on: pat.id, why: '双方都停用', until: new Date(Date.now() + 150).toISOString() } });
  await until(() => t.host.runtime.get('cards').pending().some((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === stuck.id && (p.to ?? []).includes('owner');
  }), 'owner intervention card when neither target nor assignee is deliverable');
});

test('deferring a doing plan to later either schedules auto-restart via when+dispatch or parks cleanly with dispatch cleared', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals' }), work = t.topics.create({ title: 'Delivery' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const stored = (id: string) => kept(t, home.id).find((p) => p.id === id);

  // 1. Deferring a doing plan with a future ISO `when` auto-fills `dispatch` to its existing work topic & assignee and auto-starts on time.
  const scheduled = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Scheduled defer', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${scheduled.id}/start`, { topic: work.id, member: ann.id });
  const resumeAt = new Date(Date.now() + 200).toISOString();
  const deferredScheduled = await api(t, 'PATCH', `/api/plans/${scheduled.id}`, { state: 'later', why: '等 200ms 后继续', when: resumeAt });
  assert.equal(deferredScheduled.status, 200);
  assert.equal(deferredScheduled.body.state, 'later');
  assert.deepEqual(deferredScheduled.body.dispatch, { mode: 'existing', topic: work.id, member: ann.id });
  assert.equal(deferredScheduled.body.laterBucket, 'conditions');
  await until(() => stored(scheduled.id)?.state === 'doing', 'scheduled deferred plan auto-starts when `when` arrives');
  const restarted = await read(scheduled.id);
  assert.equal(restarted.state, 'doing');
  assert.equal(restarted.at, work.id);
  assert.equal(restarted.assignee, ann.id);
  assert.equal(restarted.trail.at(-1).what, 'started');
  assert.equal(restarted.trail.at(-1).by, 'plans');

  // 2. Deferring a doing plan without a future `when` clears `dispatch` and expired `when` so it does not auto-restart immediately.
  const parked = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Parked defer', doc: summaryDoc(home),
    dispatch: { mode: 'existing', topic: work.id, member: ann.id },
    when: '2020-01-01T00:00:00Z',
  })).body;
  await until(() => stored(parked.id)?.state === 'doing', 'initially auto-started');
  const deferredParked = await api(t, 'PATCH', `/api/plans/${parked.id}`, { state: 'later', why: '先不做，后续再决定' });
  assert.equal(deferredParked.status, 200);
  assert.equal(deferredParked.body.state, 'later');
  assert.equal(deferredParked.body.dispatch, undefined, 'manual defer without future when clears dispatch');
  assert.equal(deferredParked.body.when, undefined, 'manual defer clears expired when so it will not bounce back');
  assert.equal(deferredParked.body.assignee, ann.id, 'previous assignee is preserved as history');
  assert.equal(deferredParked.body.laterBucket, 'parked');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stored(parked.id)?.state, 'later', 'parked plan stays in later');

  // 3. Explicit dispatch: null clears an existing arrangement on a later plan.
  const withArr = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Clear arrangement', doc: summaryDoc(home),
    dispatch: { mode: 'existing', topic: work.id, member: ann.id },
  })).body;
  const cleared = await api(t, 'PATCH', `/api/plans/${withArr.id}`, { dispatch: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.dispatch, undefined);
});

test('auto-start schedules a wake at the adapter quota reset time and retries once quota resets', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals' }), work = t.topics.create({ title: 'Delivery' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;
  const stored = (id: string) => kept(t, home.id).find((p) => p.id === id);

  const entry = t.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  let calls = 0;
  ctx.mock.method(entry, 'invoke', (name: string, args: unknown, caller?: unknown) => {
    if (name !== 'keys.quota') return invoke(name, args, caller as never);
    calls++;
    return Promise.resolve(calls === 1 ? [{ usedPercent: 100, resetsAt: Date.now() + 350 }] : [{ usedPercent: 5 }]);
  });

  const plan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Deferred by quota reset', doc: summaryDoc(home),
    when: '2020-01-01T00:00',
    dispatch: { mode: 'existing', topic: work.id, member: ann.id },
  })).body;
  await until(() => calls >= 1, 'initial quota check');
  assert.equal((await read(plan.id)).state, 'later', 'held back while quota is at 100%');
  await until(() => stored(plan.id)?.state === 'doing', 'auto-starts automatically after quota reset time');
  assert.ok(calls >= 2, 'quota was rechecked after resetAt');
});

test('auto-start holds only at the quota threshold, ignores measured pace, and shows why a ready plan waits', async (ctx) => {
  const now = Date.now();
  const hour = 3_600_000;
  const accounts: Record<string, { windows: { label: string; usedPercent?: number; resetsAt?: number }[] }> = {
    // A busy hour would run these out before their reset if extrapolated. That is for people to read, not a gate.
    'weekly busy hour': { windows: [{ label: '5h', usedPercent: 1, resetsAt: now + 3 * hour }, { label: '7d', usedPercent: 37, resetsAt: now + 108 * hour }] },
    'fast short window': { windows: [{ label: '5h', usedPercent: 65, resetsAt: now + 2 * hour }] },
    'reset only': { windows: [{ label: '5h', resetsAt: now + 3 * hour }] },
    'over threshold': { windows: [{ label: '5h', usedPercent: 94, resetsAt: now + hour }, { label: '7d', usedPercent: 40, resetsAt: now + 50 * hour }] },
    'over without reset': { windows: [{ label: '7d', usedPercent: 92 }] },
  };
  const t = await testHost(undefined, [{
    name: 'adapter-threshold-fixture',
    start(plugin) {
      plugin.implement('adapter', { name: 'threshold', adapter: {
        ...echoAdapter, command: 'threshold',
        async quota(context) { return accounts[context?.options?.command as string]!.windows; },
      } });
    },
  }]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const home = t.topics.create({ title: 'Goals' }), work = t.topics.create({ title: 'Delivery' });
  const ids: Record<string, string> = {}, memberIds: Record<string, string> = {};
  for (const command of Object.keys(accounts)) {
    const member = t.members.save({ name: command, adapter: 'threshold', options: { command } });
    memberIds[command] = member.id;
    const note = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
      title: command, doc: summaryDoc(home), when: '2020-01-01T00:00',
      dispatch: { mode: 'existing', topic: work.id, member: member.id },
    });
    assert.equal(note.status, 200);
    ids[command] = note.body.id;
  }
  const state = (command: string) => kept(t, home.id).find((p) => p.id === ids[command])?.state;
  const starts = ['weekly busy hour', 'fast short window', 'reset only'];
  await until(() => starts.every((command) => state(command) === 'doing'), 'plans below the threshold dispatched');
  const listed = (await api(t, 'GET', '/api/plans')).body as (Plan & { autoHold?: { reason: string; member?: string; until?: number } })[];
  const hold = (command: string) => listed.find((p) => p.id === ids[command])?.autoHold;
  assert.equal(state('over threshold'), 'later');
  assert.deepEqual(hold('over threshold'), { reason: 'quota', member: memberIds['over threshold'], until: now + hour }, 'held until the full window resets');
  assert.equal(state('over without reset'), 'later');
  assert.equal(hold('over without reset')?.reason, 'quota');
  assert.ok(hold('over without reset')!.until! > now + hour / 2, 'an unknown reset is checked again in about an hour');
  for (const command of starts) assert.equal(hold(command), undefined, 'a started plan carries no hold');
});

test('console acceptance hashes static files without git and decouples passes from hostHome.codeCommit', async (ctx) => {
  const { consoleVersion, directoryDigest, runningFor, withAcceptance, checkAcceptance, staleChecks, unmet } = await import('../src/plugins/plans/acceptance.ts');
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-console-digest-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(directoryDigest(join(dir, 'missing')), undefined);
  assert.equal(directoryDigest(dir), undefined, 'empty directory has no digest');
  mkdirSync(join(dir, 'js'));
  writeFileSync(join(dir, 'index.html'), '<h1>v1</h1>');
  writeFileSync(join(dir, 'js', 'app.js'), 'export const v = 1;');
  const first = directoryDigest(dir);
  assert.match(first!, /^[0-9a-f]{12}$/);
  writeFileSync(join(dir, '.DS_Store'), 'finder metadata');
  assert.equal(directoryDigest(dir), first, '.DS_Store does not affect the console digest');
  writeFileSync(join(dir, 'js', 'app.js'), 'export const v = 2;');
  const second = directoryDigest(dir);
  assert.notEqual(second, first, 'modifying a static asset updates the digest');

  assert.equal(consoleVersion(undefined, '11223344'), undefined);
  assert.equal(consoleVersion(first), `assets@${first}`);
  assert.equal(consoleVersion(first, '11223344'), `console@11223344+${first}`);

  const v1 = consoleVersion(first, '11223344')!;
  const v2 = consoleVersion(second, '11223344')!;
  const runningV1 = { host: 'h', commit: 'aaa', plugins: { console: v1 } };
  assert.deepEqual(runningFor(runningV1, { host: 'h', plugin: 'console' }), { host: 'h', component: 'console', plugin: v1 },
    'console target omits host boot commit');

  const items = withAcceptance([], [{ entry: 'console', action: 'refresh', result: 'updated', by: 'member', target: { host: 'h', plugin: 'console' } }], () => 'acc_c', runningV1).items;
  const passed = checkAcceptance(items, { id: 'acc_c', state: 'passed' }, { id: 'pat', owner: false, assignee: 'ann' }, runningV1).items;
  assert.equal(passed[0]!.checked?.commit, undefined);
  assert.equal(passed[0]!.checked?.plugin, v1);
  // Host core commit moving on (or absent on non-Git npm installs) must not invalidate a console pass.
  assert.deepEqual(staleChecks(passed, { host: 'h', commit: 'zzz', plugins: { console: v1 } }), []);
  assert.deepEqual(unmet(passed, { host: 'h', plugins: { console: v1 } }), []);
  // Static asset change or console server reload invalidates the old console pass without touching host commit.
  assert.equal(staleChecks(passed, { host: 'h', commit: 'aaa', plugins: { console: v2 } }).length, 1);
  assert.equal(unmet(passed, { host: 'h', commit: 'aaa', plugins: { console: consoleVersion(first, '99887766') } }).length, 1);
});

test('a built-in plans host watches the console assets only while a saved open plan has a console target', async (ctx) => {
  // Count the console folder's watcher directly: how many handles a recursive watch uses differs by platform.
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const consoleDir = realpathSync(join(import.meta.dirname, '..', 'console'));
  let open = 0;
  const original = fs.watch;
  ctx.mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    const watcher = original(...args);
    // Only plans' own recursive watch of the folder: a platform's recursive implementation may watch more paths inside.
    const options = args[1] as { recursive?: boolean } | string | undefined;
    if (typeof options !== 'object' || !options.recursive || realpathSync(String(args[0])) !== consoleDir) return watcher;
    open++;
    const close = watcher.close.bind(watcher);
    watcher.close = () => { open--; close(); };
    return watcher;
  });
  syncBuiltinESMExports();
  ctx.after(() => { ctx.mock.restoreAll(); syncBuiltinESMExports(); });
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const book = t.topics.create({ title: 'Console watch' });
  const target = (plugin: string) => [{ entry: 'Console', action: 'Refresh', result: 'Ready', by: 'self', target: { host: entry.url, plugin } }];
  assert.equal(open, 0, 'an empty host does not watch the console folder');
  // A write that fails validation saves nothing and leaves nothing watching.
  const invalid = await api(t, 'POST', `/api/topics/${book.id}/plans`, { title: 'Blank result', doc: summaryDoc(book), acceptance: [{ ...target('console')[0], result: ' ' }] });
  assert.equal(invalid.status, 400);
  assert.equal(kept(t, book.id).length, 0);
  assert.equal(open, 0, 'a rejected first target starts no watcher');
  const plain = await api(t, 'POST', `/api/topics/${book.id}/plans`, { title: 'No target yet', doc: summaryDoc(book) });
  const invalidEdit = await api(t, 'PATCH', `/api/plans/${plain.body.id}`, { acceptance: [{ ...target('console')[0], result: ' ' }] });
  assert.equal(invalidEdit.status, 400);
  assert.equal(kept(t, book.id).find((p) => p.id === plain.body.id)?.acceptance, undefined);
  assert.equal(open, 0, 'a rejected edit starts no watcher either');
  // The target is saved trimmed, and is recognized the same way when it arrives.
  const created = await api(t, 'POST', `/api/topics/${book.id}/plans`, { title: 'Spaced target', doc: summaryDoc(book), acceptance: target(' console ') });
  assert.equal(created.status, 200, created.body.error);
  assert.equal(created.body.acceptance[0].target.plugin, 'console');
  const checked = await api(t, 'PATCH', `/api/plans/${created.body.id}`, { check: { id: created.body.acceptance[0].id, state: 'passed' } });
  assert.match(checked.body.acceptance[0].checked.plugin, /^console@/);
  assert.equal(open, 1, 'a saved open console target is watched');
  assert.equal((await api(t, 'PATCH', `/api/plans/${created.body.id}`, { acceptance: null })).status, 200);
  assert.equal(open, 0, 'removing the last open target stops watching at once');
});

test('a plans install without the console folder beside it reads the served console version over HTTP for its first target', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const path = join(import.meta.dirname, '..', 'src', 'plugins', 'plans');
  const installed = await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path }, replace: true }) as { overrides?: string; state: string };
  assert.deepEqual([installed.overrides, installed.state], ['builtin', 'started']);
  const book = t.topics.create({ title: 'External console target' });
  const target = { host: entry.url, plugin: 'console' };
  const acceptance = [{ entry: 'Console', action: 'Refresh', result: 'Ready', by: 'self', target }];
  const request = async (method: string, url: string, body?: object) => {
    const response = await fetch(entry.url + url, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  // As before the change, the version is read over HTTP once the reinstalled plugin starts.
  let created = await request('POST', `/api/topics/${book.id}/plans`, { title: 'First target', doc: summaryDoc(book), acceptance });
  for (let i = 0; i < 100 && created.status !== 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    created = await request('POST', `/api/topics/${book.id}/plans`, { title: 'First target', doc: summaryDoc(book), acceptance });
  }
  assert.equal(created.status, 200, created.body.error);
  const plain = await request('POST', `/api/topics/${book.id}/plans`, { title: 'Edited to add one', doc: summaryDoc(book) });
  const edited = await request('PATCH', `/api/plans/${plain.body.id}`, { acceptance });
  assert.equal(edited.status, 200, edited.body.error);
  const checked = await request('PATCH', `/api/plans/${created.body.id}`, { check: { id: created.body.acceptance[0].id, state: 'passed' } });
  // Read over HTTP: the served assets alone, not the local `console@<server>+<assets>` form.
  assert.match(checked.body.acceptance[0].checked.plugin, /^assets@[0-9a-f]{12}$/);
  assert.equal(checked.body.acceptance[0].effective, 'passed');
  for (const id of [created.body.id, plain.body.id]) assert.equal((await request('PATCH', `/api/plans/${id}`, { state: 'done' })).status, 200);
  const closed = (await request('GET', `/api/plans/${created.body.id}`)).body;
  assert.equal(closed.acceptance[0].effective, 'passed', 'with no open console target left, the closed pass still holds');
});

test('a console target tracks live served static assets without host restart and blocks done if console changes or stops', async (ctx) => {
  const { fetchConsoleAssetsDigest } = await import('../src/plugins/plans/acceptance.ts');
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Console UI' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;

  const fetched = await fetchConsoleAssetsDigest(entry.url);
  assert.match(fetched!, /^[0-9a-f]{12}$/, 'HTTP fallback computes a live console assets digest');

  const noted = (await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
    title: 'Pure console tweak', doc: summaryDoc(topic),
    acceptance: [
      { entry: 'plans page', action: 'refresh browser', result: 'button aligns', by: 'member', target: { host: entry.url, plugin: 'console' } },
      { entry: 'plans page', action: 'owner confirms layout', result: 'looks right', by: 'owner', target: { host: entry.url, plugin: 'console' } },
    ],
  })).body;
  await api(t, 'POST', `/api/plans/${noted.id}/start`, { topic: topic.id, member: ann.id });
  const memberAcc = noted.acceptance[0].id;
  await tool(t, topic.id, pat.id, 'plans', 'plan_set', { id: noted.id, check: { id: memberAcc, state: 'passed', note: '已刷新复现' } });

  const initial = (await read(noted.id)).acceptance[0];
  assert.equal(initial.effective, 'passed');
  assert.equal(initial.checked.component, 'console');
  assert.equal(initial.checked.commit, undefined, 'console check is decoupled from hostHome.codeCommit');
  assert.match(initial.checked.plugin, /^console@[0-9a-f]{8}\+[0-9a-f]{12}$/);
  const initialVersion: string = initial.checked.plugin;

  // Send closeout card to owner while console is at initialVersion.
  await api(t, 'PATCH', `/api/plans/${noted.id}`, { waiting: { on: 'owner', why: '请验收控制台改动' } });
  const pendingCards = () => cards.pending({ topicId: topic.id }).flatMap((message) => {
    const part = message.parts.find((item) => item.type === 'card' && item.kind === 'approval.plan-acceptance');
    return part && part.type === 'card' && part.data?.plan === noted.id ? [{ message, part }] : [];
  });
  const envField = (part: { items?: { fields?: { label: string; value: string }[] }[] }) =>
    part.items?.[0]?.fields?.find((field) => field.label === '验收环境')?.value ?? '';
  await until(() => pendingCards().length === 1, 'console closeout card sent');
  const firstCard = pendingCards()[0]!;
  assert.ok(envField(firstCard.part).includes(`的 console · ${initialVersion}`), 'closeout card displays console asset version');

  // Mutate a static file under console/ with NO host restart and NO plugin reload.
  const marker = new URL('../console/.plans-console-acceptance-test.tmp', import.meta.url);
  ctx.after(() => rmSync(marker, { force: true }));
  try {
    writeFileSync(marker, 'v2');
    // Answering the stale card must fail because console/ changed on disk.
    const staleAnswer = await api(t, 'POST', `/api/cards/${firstCard.message.id}/answer`, { rev: firstCard.part.rev, approved: true });
    assert.equal(staleAnswer.status, 409);

    // Listing plans reflects the live console asset digest and resets the old pass to pending without restart.
    const afterChange = await read(noted.id);
    assert.equal(afterChange.acceptance[0].state, 'pending');
    assert.equal(afterChange.acceptance[0].effective, 'pending');
    assert.match(afterChange.trail.at(-1).why, /console 现在运行的版本是 console@[0-9a-f]{8}\+[0-9a-f]{12}/);
    assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: noted.id, state: 'done' }), /没在目标当前运行的版本上通过/);

    // Re-verify member check on the live console assets (same server hash, updated assets hash), then owner approves card.
    await tool(t, topic.id, pat.id, 'plans', 'plan_set', { id: noted.id, check: { id: memberAcc, state: 'passed', note: '新资源已复现' } });
    const updated = (await read(noted.id)).acceptance[0];
    assert.equal(updated.effective, 'passed');
    assert.notEqual(updated.checked.plugin, initialVersion);
    assert.equal(updated.checked.plugin.split('+')[0], initialVersion.split('+')[0], 'server digest stays unchanged without reload');

    await until(() => pendingCards().length === 1 && envField(pendingCards()[0]!.part).includes(updated.checked.plugin), 'fresh closeout card with updated console digest');
    const freshCard = pendingCards()[0]!;
    assert.equal((await api(t, 'POST', `/api/cards/${freshCard.message.id}/answer`, { rev: freshCard.part.rev, approved: true })).status, 200);
    await until(() => kept(t, topic.id).find((p) => p.id === noted.id)?.state === 'done', 'console plan closes cleanly without restart');
  } finally {
    rmSync(marker, { force: true });
  }

  // Disabling console resets an open console pass and blocks done.
  const second = (await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
    title: 'Disabled console check', doc: summaryDoc(topic),
    acceptance: [{ entry: 'console', action: 'open', result: 'loads', by: 'owner', target: { host: entry.url, plugin: 'console' } }],
  })).body;
  await api(t, 'POST', `/api/plans/${second.id}/start`, { topic: topic.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${second.id}`, { check: { id: second.acceptance[0].id, state: 'passed' } });
  assert.equal((await read(second.id)).acceptance[0].effective, 'passed');
  await entry.invoke('host.plugin_switch', { name: 'console', action: 'disable' });
  let afterDisable;
  for (let i = 0; i < 40; i++) {
    afterDisable = (await read(second.id)).acceptance[0];
    if (afterDisable.effective === 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(afterDisable.effective, 'pending', 'disabling console invalidates pass');
  assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: second.id, state: 'done' }), /没在目标当前运行的版本上通过/);
});

test('topic.context keeps open plans and collapses closed plans into a count line while plan_list and memory keep full closed records', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Compact Context' });
  const note = async (title: string, extra: Record<string, unknown> = {}) =>
    (await api(t, 'POST', `/api/topics/${topic.id}/plans`, { title, doc: summaryDoc(topic), ...extra })).body.id as string;

  const laterId = await note('KeepLaterVisible');
  const doingId = await note('KeepDoingVisible', { state: 'doing', at: topic.id });
  const aboutOpenOnly = String(await t.host.runtime.get('entry').say('topics.about', { id: topic.id }, {}));
  assert.match(aboutOpenOnly, new RegExp(`KeepLaterVisible（${laterId}）`));
  assert.match(aboutOpenOnly, new RegExp(`KeepDoingVisible（${doingId}）`));
  assert.doesNotMatch(aboutOpenOnly, /已了结的规划/, 'no closed-plan summary line when none are closed');

  const doneId = await note('ClosedDoneHidden');
  const droppedId = await note('ClosedDroppedHidden');
  await api(t, 'PATCH', `/api/plans/${doneId}`, { state: 'done' });
  await api(t, 'PATCH', `/api/plans/${droppedId}`, { state: 'dropped', why: '不再需要' });

  const about = String(await t.host.runtime.get('entry').say('topics.about', { id: topic.id }, {}));
  assert.match(about, new RegExp(`KeepLaterVisible（${laterId}）`));
  assert.match(about, new RegExp(`KeepDoingVisible（${doingId}）`));
  assert.match(about, new RegExp(`已了结的规划：2 条（需要时用 plan_list\\(topic: "${topic.id}", closed: true\\) 查看）`));
  assert.doesNotMatch(about, /ClosedDoneHidden|ClosedDroppedHidden/, 'closed plan rows are not expanded in opening context');

  const listed = await tool(t, topic.id, ann.id, 'plans', 'plan_list', { topic: topic.id, closed: true });
  assert.match(listed, new RegExp(`ClosedDoneHidden（${doneId}）`));
  assert.match(listed, new RegExp(`ClosedDroppedHidden（${droppedId}）`));

  const [source] = (await captureRegistrations(t.host.runtime, 'memory.sources', 'register')).registered.get('plans') as MemorySource[];
  const closedDoc = (await source!.docs(topic.id)).find((doc: { id: string }) => doc.id === 'plans-closed');
  assert.ok(closedDoc, 'memory.sources still indexes closed plans');
  assert.deepEqual([...(closedDoc.rowIds ?? [])].sort(), [doneId, droppedId].sort());
});

test('clean ancestor commits preserve host and built-in plugin passes while rollbacks, diverged branches and dirty trees still invalidate', async () => {
  const { withAcceptance, checkAcceptance, staleChecks, unmet } = await import('../src/plugins/plans/acceptance.ts');
  const older = 'ef70a104', newer = '99501187', diverged = '1234abcd';
  const isAncestor = (a: string, b: string) => a === older && b === newer;
  const at = (commit: string, plugins: Record<string, string> = {}) => ({ host: 'h', commit, plugins, isAncestor });

  const coreItem = withAcceptance([], [{ entry: 'core', action: 'run', result: 'ok', by: 'member', target: { host: 'h' } }], () => 'acc_core', at(older)).items;
  const corePassed = checkAcceptance(coreItem, { id: 'acc_core', state: 'passed' }, { id: 'pat', owner: false, assignee: 'ann' }, at(older)).items;
  assert.deepEqual([staleChecks(corePassed, at(newer)).length, unmet(corePassed, at(newer)).length], [0, 0], 'advancing to a clean descendant keeps core pass valid');
  assert.deepEqual([staleChecks(corePassed, at(diverged)).length, unmet(corePassed, at(diverged)).length], [1, 1], 'diverged commit invalidates core pass');
  assert.deepEqual([staleChecks(corePassed, at(`${newer}-dirty`)).length, unmet(corePassed, at(`${newer}-dirty`)).length], [1, 1], 'dirty running tree invalidates core pass');

  // Checking with an explicit environment that is not what the target runs is rejected outright, naming the expected value.
  assert.throws(() => checkAcceptance(coreItem, { id: 'acc_core', state: 'passed', on: { host: 'h', commit: newer } }, { id: 'pat', owner: false, assignee: 'ann' }, at(older)),
    /验收环境与 h 当前运行版本不符。期望 on 为 .*省略 on 会自动填写/, 'an explicit mismatching on is an error, not a record');

  // Checking on a dirty commit does not count once target runs a clean descendant.
  const dirtyPassed = checkAcceptance(coreItem, { id: 'acc_core', state: 'passed' }, { id: 'pat', owner: false, assignee: 'ann' }, at(`${older}-dirty`)).items;
  assert.equal(unmet(dirtyPassed, at(newer)).length, 1, 'dirty pass does not carry forward to clean descendant');

  // Built-in plugin (`host@<sha>`) follows the same clean-ancestor rule; external semver stays exact.
  const builtinItem = withAcceptance([], [{ entry: 'plans', action: 'open', result: 'works', by: 'member', target: { host: 'h', plugin: 'plans' } }], () => 'acc_plans', at(older, { plans: `host@${older}` })).items;
  const builtinPassed = checkAcceptance(builtinItem, { id: 'acc_plans', state: 'passed' }, { id: 'pat', owner: false, assignee: 'ann' }, at(older, { plans: `host@${older}` })).items;
  assert.deepEqual([staleChecks(builtinPassed, at(newer, { plans: `host@${newer}` })).length, unmet(builtinPassed, at(newer, { plans: `host@${newer}` })).length], [0, 0],
    'built-in plugin pass on ancestor commit stays valid after subsequent commits');
  assert.equal(staleChecks(builtinPassed, at(newer, { plans: `host@${newer}-dirty` })).length, 1, 'dirty built-in reload still invalidates');
  assert.equal(staleChecks(builtinPassed, at(diverged, { plans: `host@${diverged}` })).length, 1, 'diverged built-in commit invalidates');
});

test('built-in ancestor passes survive plugin reload, members stay gated, and the owner can close directly with an audit note', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Acceptance Gate' });
  const read = async (id: string) => (await api(t, 'GET', `/api/plans/${id}`)).body;

  // 1. A pass recorded on an ancestor commit of HEAD stays passed across plans plugin reload and keeps the closeout card eligible.
  const parentCommit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD~1'], { encoding: 'utf8' }).trim(); } catch { return undefined; } })();
  if (parentCommit) {
    const ancestorPlan = (await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
      title: 'Ancestor pass survives evolution', doc: summaryDoc(topic),
      acceptance: [
        { entry: 'plans api', action: 'verify on ancestor', result: 'works', by: 'member', target: { host: entry.url, plugin: 'plans' } },
        { entry: 'plans board', action: 'owner confirms', result: 'looks good', by: 'owner', target: { host: entry.url, plugin: 'plans' } },
      ],
    })).body;
    await api(t, 'POST', `/api/plans/${ancestorPlan.id}/start`, { topic: topic.id, member: ann.id });
    const [memberId] = ancestorPlan.acceptance.map((a: { id: string }) => a.id);
    await tool(t, topic.id, pat.id, 'plans', 'plan_set', {
      id: ancestorPlan.id,
      check: { id: memberId, state: 'passed', on: { host: entry.url, commit: parentCommit, component: 'plans', plugin: `host@${parentCommit}` }, note: '在祖先提交上已验' },
    });
    const beforeReload = await read(ancestorPlan.id);
    assert.deepEqual([beforeReload.acceptance[0].state, beforeReload.acceptance[0].effective], ['passed', 'passed'],
      'a clean ancestor commit counts as passed on the current HEAD');
    const cleanWorktree = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() === '';
    if (cleanWorktree) {
      await entry.invoke('host.plugin_reload', { name: 'plans' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const afterReload = await read(ancestorPlan.id);
      assert.deepEqual([afterReload.acceptance[0].state, afterReload.acceptance[0].effective], ['passed', 'passed'],
        'reloading plans on a clean descendant commit must not reset the ancestor pass to pending');
    }
    // Closeout card still fires because member check remains valid.
    await api(t, 'PATCH', `/api/plans/${ancestorPlan.id}`, { waiting: { on: 'owner', why: '请验收' } });
    const pendingFor = (planId: string) => cards.pending({ topicId: topic.id }).filter((m) =>
      m.parts.some((part) => part.type === 'card' && part.kind === 'approval.plan-acceptance' && part.data?.plan === planId));
    await until(() => pendingFor(ancestorPlan.id).length === 1, 'closeout card opens when member pass is on an ancestor commit');

    // Member is still blocked from closing while the owner item is unmet.
    assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: ancestorPlan.id, state: 'done' }), /没在目标当前运行的版本上通过/);

    // Owner directly marking done succeeds (200), leaves an audit trail, preserves acceptance records, and closes the pending card.
    const ownerDone = await api(t, 'PATCH', `/api/plans/${ancestorPlan.id}`, { state: 'done' });
    assert.equal(ownerDone.status, 200, JSON.stringify(ownerDone.body));
    assert.equal(ownerDone.body.state, 'done');
    assert.equal(ownerDone.body.waiting, undefined);
    assert.equal(ownerDone.body.acceptance[0].checked.plugin, `host@${parentCommit}`, 'original member verification evidence is preserved');
    assert.equal(ownerDone.body.acceptance[1].state, 'pending', 'unverified item is not forged as passed');
    assert.match(ownerDone.body.trail.at(-1).why, /机主直接确认结项（放行 1 项未通过验收项）/);
    await until(() => pendingFor(ancestorPlan.id).length === 0, 'owner direct closeout closes the pending acceptance card');
  }

  // 2. Owner direct closeout also works when all items are pending/failed and appends custom why.
  const unverified = (await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
    title: 'Owner override closeout', doc: summaryDoc(topic),
    acceptance: [
      { entry: 'check A', action: 'run', result: 'ok', by: 'member', target: { host: entry.url, plugin: 'plans' } },
      { entry: 'check B', action: 'confirm', result: 'ok', by: 'owner', target: { host: entry.url, plugin: 'plans' } },
    ],
  })).body;
  await api(t, 'POST', `/api/plans/${unverified.id}/start`, { topic: topic.id, member: ann.id });
  assert.match(await tool(t, topic.id, ann.id, 'plans', 'plan_set', { id: unverified.id, state: 'done' }), /没在目标当前运行的版本上通过/);
  const forced = await api(t, 'PATCH', `/api/plans/${unverified.id}`, { state: 'done', why: '已上线且人工确认' });
  assert.equal(forced.status, 200);
  assert.equal(forced.body.state, 'done');
  assert.match(forced.body.trail.at(-1).why, /已上线且人工确认；机主直接确认结项（放行 2 项未通过验收项）/);
});

test('starting a plan with a parent opens the child under it, and topic rules out parent', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' });
  const elsewhere = t.topics.create({ title: 'Elsewhere' });
  const note = (title: string) => api(t, 'POST', '/api/topics/' + home.id + '/plans', { title, doc: summaryDoc(home) }).then((res) => res.body.id as string);
  const first = await note('Child work');
  const started = await api(t, 'POST', '/api/plans/' + first + '/start', { parent: elsewhere.id });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const child = t.topics.get(started.body.at)!;
  assert.equal(child.parentId, elsewhere.id, 'the new topic is a child of the explicit parent, not of the home topic');
  const second = await note('Both given');
  const both = await api(t, 'POST', '/api/plans/' + second + '/start', { topic: home.id, parent: elsewhere.id });
  assert.deepEqual([both.status, both.body.error], [400, 'topic 与 parent 只能选一个']);
  const third = await note('Textual');
  const text = await invoke(t, home.id, ann.id, 'plans.start', { id: third, parent: elsewhere.id });
  assert.match(text, /新开子主题「Textual」（top_\w+），父主题「Elsewhere」/);
});

test('a re-assignment names the earlier follow-up so the new assignee does not redo it', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Raised' }), work = t.topics.create({ title: 'Done here' });
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Handed over twice', doc: summaryDoc(home) })).body;
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  const first = t.messages.page(work.id).find((m) => m.content.startsWith('开始做一条规划'))!;
  assert.ok(!first.content.includes('此前跟进'), 'the first handoff has no earlier round');
  const transferred = await api(t, 'PATCH', '/api/plans/' + noted.id, { member: pat.id });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  const second = t.messages.page(work.id).filter((m) => m.content.startsWith('开始做一条规划')).at(-1)!;
  assert.notEqual(second.id, first.id);
  assert.match(second.content, /- 此前跟进：Ann，最近交办 \[交办\]\(#chat-.*\)；先读原楼和最近交单再动手，避免重做。/);
});

test('a re-assignment links the follower’s latest reply only when the new assignee can see it', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' }), work = t.topics.create({ title: 'Work' });
  const handoffs = () => t.messages.page(work.id).filter((m) => m.content.startsWith('开始做一条规划'));
  const start = async (title: string) => {
    const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title, doc: summaryDoc(home) })).body;
    const res = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // The handoff itself is never answered: the one work reply below is the follower's only turn.
    t.a2a.markRead(work.id, ann.id, res.body.jump.url.split('/')[1]);
    return noted.id as string;
  };
  const oneReply = async (planId: string, visibility?: string[]) => {
    t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: `把 #plans/${planId} 的进展整理一下`, ...(visibility ? { visibility } : {}) });
    const before = t.a2a.turns(work.id).filter((turn) => turn.memberId === ann.id).length;
    t.a2a.hold(false);
    await until(() => t.a2a.turns(work.id).filter((turn) => turn.memberId === ann.id).length > before, 'Ann to answer');
    await idle(t, work.id);
    t.a2a.hold(true);
  };

  // A reply the recipient can read: the transfer handoff links it as the latest progress.
  const first = await start('Visible progress');
  await oneReply(first);
  const transferred = await api(t, 'PATCH', '/api/plans/' + first, { member: pat.id });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  const reply = t.messages.page(work.id).find((m) => m.from.id === ann.id)!;
  assert.ok(reply, 'Ann’s echo reply is there');
  assert.match(handoffs().at(-1)!.content, new RegExp(`最近进展 \\[进展\\]\\(#chat-${work.id}/${reply.id}\\)`), handoffs().at(-1)!.content);

  // The same kind of reply invisible to the recipient: the line stays but no link is attached.
  const second = await start('Hidden progress');
  await oneReply(second, [ann.id]);
  const hidden = t.messages.forMember(ann.id).page(work.id).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.ok(hidden.content.includes(second), 'the reply is about the second plan');
  assert.deepEqual(hidden.visibility, [ann.id], 'the reply keeps the restricted visibility');
  const transferred2 = await api(t, 'PATCH', '/api/plans/' + second, { member: pat.id });
  assert.equal(transferred2.status, 200, JSON.stringify(transferred2.body));
  const line = handoffs().at(-1)!.content;
  assert.match(line, /此前跟进/);
  assert.ok(!line.includes('最近进展'), line);
});

test('a re-assignment links an independent public progress message the board already jumps to', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' }), work = t.topics.create({ title: 'Work' });
  const handoffs = () => t.messages.page(work.id).filter((m) => m.content.startsWith('开始做一条规划'));
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Independent progress', doc: summaryDoc(home) })).body;
  const started = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  // The follower posts the progress as a plain message of its own, not as a turn reply in the handoff floor.
  const progress = t.messages.publish({ topicId: work.id, from: { kind: 'member', id: ann.id }, content: `进展：#plans/${noted.id} 的初稿已经整理完` });
  await until(() => kept(t, home.id)[0]?.trail.some((s) => s.what === 'mentioned' && s.where?.endsWith(progress.id)), 'the mention to be recorded');
  // The board already jumps to it.
  const row = (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === noted.id);
  assert.deepEqual([row.jump.kind, row.jump.url.endsWith(progress.id)], ['current', true], 'the board jump targets the progress message');
  // So the re-assignment handoff links it too.
  const transferred = await api(t, 'PATCH', '/api/plans/' + noted.id, { member: pat.id });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  assert.match(handoffs().at(-1)!.content, new RegExp(`最近进展 \\[进展\\]\\(#chat-${work.id}/${progress.id}\\)`), handoffs().at(-1)!.content);
});

test('a handoff to the topic’s default member attaches only progress they can read', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const sam = t.members.save({ name: 'Sam', handle: 'sam', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' });
  // One pair of topics per scenario: no unread handoffs leak into the next scenario's batch.
  const handoffs = (topicId: string) => t.messages.page(topicId).filter((m) => m.content.startsWith('开始做一条规划'));
  const move = async (title: string, visibility?: string[]) => {
    const workA = t.topics.create({ title: `${title} upstream` }), workB = t.topics.create({ title, routing: { mode: 'fix', target: sam.id } });
    const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title, doc: summaryDoc(home) })).body;
    const res = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: workA.id, member: ann.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    t.a2a.markRead(workA.id, ann.id, res.body.jump.url.split('/')[1]);
    // The follower's one work reply, restricted or public.
    t.a2a.send({ topicId: workA.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: `把 #plans/${noted.id} 的进展整理一下`, ...(visibility ? { visibility } : {}) });
    const before = t.a2a.turns(workA.id).filter((turn) => turn.memberId === ann.id).length;
    t.a2a.hold(false);
    await until(() => t.a2a.turns(workA.id).filter((turn) => turn.memberId === ann.id).length > before, 'Ann to answer');
    await idle(t, workA.id);
    t.a2a.hold(true);
    await until(() => kept(t, home.id).some((p) => p.id === noted.id && p.trail.some((s) => s.what === 'mentioned')), 'the mention to be recorded');
    // Moved to another topic without naming a member: that topic's default member takes it.
    const moved = await api(t, 'PATCH', '/api/plans/' + noted.id, { at: workB.id });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    return { id: noted.id as string, workA, workB };
  };

  // A reply the default member cannot read: no link, not even though the owner can read it.
  const hidden = await move('Hidden from default', [ann.id, 'owner', sam.id]);
  const restricted = t.messages.forMember(ann.id).page(hidden.workA.id).filter((m) => m.from.id === ann.id && m.content.includes(hidden.id)).at(-1)!;
  assert.deepEqual(restricted.visibility, [ann.id, 'owner', sam.id], 'the owner and even the default member can read it, but it is not public');
  const lineHidden = handoffs(hidden.workB.id).at(-1)!.content;
  assert.match(lineHidden, /此前跟进/);
  assert.ok(!lineHidden.includes('最近进展'), lineHidden);

  // A public reply: the link is there.
  const open = await move('Visible to default');
  const lineOpen = handoffs(open.workB.id).at(-1)!.content;
  const reply = t.messages.page(open.workA.id).filter((m) => m.from.id === ann.id && m.content.includes(open.id)).at(-1)!;
  assert.ok(reply, 'Ann’s public reply is there');
  assert.match(lineOpen, new RegExp(`最近进展 \\[进展\\]\\(#chat-${open.workA.id}/${reply.id}\\)`), lineOpen);
});

test('an unnamed handoff never links progress that is not public, even when the topic’s default member could read it', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const sam = t.members.save({ name: 'Sam', handle: 'sam', adapter: 'echo' });
  const ren = t.members.save({ name: 'Ren', handle: 'ren', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' });
  const workA = t.topics.create({ title: 'Upstream' }), workB = t.topics.create({ title: 'Destination', routing: { mode: 'fix', target: sam.id } });
  // Ren, not the default member, is the one who last spoke in the destination: delivery would prefer him.
  t.messages.publish({ topicId: workB.id, from: { kind: 'member', id: ren.id }, content: '我最近在跟进这里的事' });
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Private to default', doc: summaryDoc(home) })).body;
  const res = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: workA.id, member: ann.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  t.a2a.markRead(workA.id, ann.id, res.body.jump.url.split('/')[1]);
  // The follower's reply is readable by the owner and the destination's default member — but it is not public.
  t.a2a.send({ topicId: workA.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: `把 #plans/${noted.id} 的进展整理一下`, visibility: [ann.id, 'owner', sam.id] });
  t.a2a.hold(false);
  await until(() => t.a2a.turns(workA.id).some((turn) => turn.memberId === ann.id), 'Ann to answer');
  await idle(t, workA.id);
  t.a2a.hold(true);
  await until(() => kept(t, home.id).some((p) => p.id === noted.id && p.trail.some((s) => s.what === 'mentioned')), 'the mention to be recorded');
  const reply = t.messages.forMember(sam.id).page(workA.id).filter((m) => m.from.id === ann.id && m.content.includes(noted.id)).at(-1)!;
  assert.ok(reply, 'the default member can read the reply');
  // Moved without naming a member: the link must not go in, because whoever picks it up is not known.
  const moved = await api(t, 'PATCH', '/api/plans/' + noted.id, { at: workB.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const line = t.messages.page(workB.id).filter((m) => m.content.startsWith('开始做一条规划')).at(-1)!.content;
  assert.match(line, /此前跟进：Ann，最近交办 \[交办\]/);
  assert.ok(!line.includes('最近进展'), line);
});

test('an unnamed handoff drops links into a members-only topic even when the message itself is public', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const sam = t.members.save({ name: 'Sam', handle: 'sam', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' });
  const workA = t.topics.create({ title: 'Upstream' }), workB = t.topics.create({ title: 'Destination', routing: { mode: 'fix', target: sam.id } });
  // The upstream topic names its members: whoever picks the plan up in the destination may not work there.
  t.topics.update(workA.id, { members: [ann.id] });
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Public in a closed topic', doc: summaryDoc(home) })).body;
  const res = await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: workA.id, member: ann.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  t.a2a.markRead(workA.id, ann.id, res.body.jump.url.split('/')[1]);
  // The reply itself carries no visibility restriction — it is public, but only inside a members-only topic.
  t.a2a.send({ topicId: workA.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: `把 #plans/${noted.id} 的进展整理一下` });
  t.a2a.hold(false);
  await until(() => t.a2a.turns(workA.id).some((turn) => turn.memberId === ann.id), 'Ann to answer');
  await idle(t, workA.id);
  t.a2a.hold(true);
  await until(() => kept(t, home.id).some((p) => p.id === noted.id && p.trail.some((s) => s.what === 'mentioned')), 'the mention to be recorded');
  const reply = t.messages.page(workA.id).filter((m) => m.from.id === ann.id && m.content.includes(noted.id)).at(-1)!;
  assert.ok(reply && !reply.visibility, 'the reply itself is public');
  const moved = await api(t, 'PATCH', '/api/plans/' + noted.id, { at: workB.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const line = t.messages.page(workB.id).filter((m) => m.content.startsWith('开始做一条规划')).at(-1)!.content;
  assert.match(line, /此前跟进：Ann/);
  assert.ok(!line.includes('最近进展'), line);
});

test('members can correct or drop owner acceptance items the owner has not passed, but passed ones stay protected', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' }), work = t.topics.create({ title: 'Work' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const items = [
    { entry: 'one', action: 'open', result: 'first', by: 'owner' },
    { entry: 'two', action: 'open', result: 'second', by: 'owner' },
  ];
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Owned checks', doc: summaryDoc(home), acceptance: items })).body;
  const [one, two] = noted.acceptance.map((item: { id: string }) => item.id);
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  const set = (body: Record<string, unknown>) => tool(t, work.id, ann.id, 'plans', 'plan_set', { id: noted.id, ...body });
  const get = async () => (await api(t, 'GET', `/api/plans/${noted.id}`)).body;
  const wholeList = (change?: { result?: string; dropSecond?: boolean }) => [
    { ...items[0], id: one, ...(change?.result ? { result: change.result } : {}) },
    ...(change?.dropSecond ? [] : [{ ...items[1], id: two }]),
  ];
  // A member who does not follow the plan may neither correct nor drop even an unpassed owner item.
  const asPat = (body: Record<string, unknown>) => tool(t, work.id, pat.id, 'plans', 'plan_set', { id: noted.id, ...body });
  assert.match(await asPat({ acceptance: wholeList({ result: 'pat edit' }) }), /机主验的项只有机主能删除或修改/);
  assert.match(await asPat({ acceptance: wholeList({ dropSecond: true }) }), /机主验的项只有机主能删除或修改/);
  // An unpassed owner item may be corrected by the following member: it goes back to pending and the trail says who.
  const corrected = await set({ acceptance: wholeList({ result: 'first, exactly' }) });
  assert.ok(!/只有机主/.test(corrected), corrected);
  const afterEdit = await get();
  assert.equal(afterEdit.acceptance[0].result, 'first, exactly');
  assert.equal(afterEdit.acceptance[0].state, 'pending');
  const editStep = afterEdit.trail.at(-1);
  assert.deepEqual([editStep.what, editStep.by], ['checked', ann.id]);
  assert.match(editStep.why, /改了标准，退回待验/);
  // Once the owner passes it, a member may neither change nor drop it.
  assert.equal((await api(t, 'PATCH', '/api/plans/' + noted.id, { check: { id: one, state: 'passed' } })).status, 200);
  assert.match(await set({ acceptance: wholeList({ result: 'first, differently' }) }), /机主已验通过的项只有机主能改动/);
  assert.match(await set({ acceptance: [{ ...items[1], id: two }] }), /机主已验通过的项只有机主能改动/);
  // Nor may a member record any check result on it: sending it back to pending or marking it failed are both rejected.
  assert.match(await set({ check: { id: one, state: 'pending' } }), /机主已验通过的项只有机主能改动/);
  assert.match(await set({ check: { id: one, state: 'failed' } }), /机主已验通过的项只有机主能改动/);
  // The still-unpassed second item may be dropped, and the trail says who dropped it.
  const dropped = await set({ acceptance: wholeList({ dropSecond: true }).map((item) => ({ ...item, result: 'first, exactly' })) });
  assert.ok(!/只有机主/.test(dropped), dropped);
  const afterDrop = await get();
  assert.deepEqual(afterDrop.acceptance.map((item: { id: string }) => item.id), [one]);
  const dropStep = afterDrop.trail.at(-1);
  assert.deepEqual([dropStep.what, dropStep.by], ['checked', ann.id]);
  assert.match(dropStep.why, /删除验收项：\[机主验·待验\] two → open → second/);
});

test('marking a waited plan done clears the waiting declaration', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' }), work = t.topics.create({ title: 'Work' });
  const noted = (await api(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Waited then done', doc: summaryDoc(home) })).body;
  await api(t, 'POST', '/api/plans/' + noted.id + '/start', { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@pat', why: '待复核' } });
  const list = async () => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === noted.id);
  assert.ok((await list()).waiting, 'the wait is declared');
  const done = await api(t, 'PATCH', '/api/plans/' + noted.id, { state: 'done' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.waiting, undefined, 'done clears the declared wait');
  assert.equal((await api(t, 'GET', `/api/plans/${noted.id}`)).body.waiting, undefined);
});

test('the member-facing plan_note and plan_set schemas stay small', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'x' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: t.members.get(ann.id)! });
  const { url, headers } = servers.find((s) => s.name === 'plans')!;
  const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const { result } = (await res.json()) as { result: { tools: { name: string; inputSchema: unknown }[] } };
  const size = (name: string) => JSON.stringify(result.tools.find((one) => one.name === name)!.inputSchema).length;
  const combined = size('plan_note') + size('plan_set');
  assert.ok(combined < 6750, `plan_note + plan_set member schemas stay within 10% of the measured 6139 (down from 7010), got ${combined}`);
});

test('archiving a plan home or work topic stops reminders, inbox attention and auto-resume, keeps history, and restores evaluation on unarchive', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo', enabled: false });
  const home = t.topics.create({ title: 'Parent Program' });
  const work = t.topics.create({ title: 'Subtask Work', parentId: home.id });
  const externalWork = t.topics.create({ title: 'Separate Branch Work' });
  const push = t.host.runtime.get('push');
  const origSend = push.send.bind(push);
  let planPushes = 0;
  ctx.mock.method(push, 'send', (event: string, data: unknown, client?: string) => {
    if (event === 'plans') planPushes++;
    assert.notEqual(event, 'plans.progress', 'legacy plans.progress must not be pushed');
    return origSend(event, data, client);
  });
  const cards = t.host.runtime.get('cards');
  const attentionFor = (id: string) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === id && (p.to ?? []).includes('owner');
  });
  const list = async (query = '') => (await api(t, 'GET', '/api/plans' + query)).body as (Plan & { activity?: { kind: string; reason: string } })[];
  const read = async (id: string, query = '') => (await list(query)).find((p) => p.id === id);

  // Plan A: filed in unarchived home, working in child work, waiting on disabled Pat (due soon -> triggers owner action card).
  const planA = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Work-archived wait', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${planA.id}/start`, { topic: work.id, member: ann.id });
  t.members.save({ ...ann, enabled: false });
  await api(t, 'PATCH', `/api/plans/${planA.id}`, {
    waiting: { on: pat.id, why: '待复核', until: new Date(Date.now() + 80).toISOString() },
  });
  await until(() => !!attentionFor(planA.id)?.content.includes('Work-archived wait'), 'initial owner action card before archiving work');

  // Plan B: filed in unarchived home, deferred to later with scheduled `when` targeting child work.
  const planB = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Work-archived resume', doc: summaryDoc(home) })).body;
  t.members.save({ ...ann, enabled: true });
  await api(t, 'POST', `/api/plans/${planB.id}/start`, { topic: work.id, member: ann.id });
  const resumeAt = new Date(Date.now() + 180).toISOString();
  await api(t, 'PATCH', `/api/plans/${planB.id}`, { state: 'later', why: '暂缓', when: resumeAt });

  const workMsgsBefore = t.messages.page(work.id, { limit: 50 }).length;
  const pushesBefore = planPushes;

  // Archive ONLY the work topic while home remains active.
  t.topics.archive(work.id);
  await until(() => planPushes > pushesBefore && !attentionFor(planA.id),
    'archiving work topic immediately pushes plans update and closes pending owner action card');

  // History remains readable from both home and archived work, without false blocked/unavailable signal.
  const archivedAFromHome = await read(planA.id, `?topic=${home.id}`);
  const archivedAFromWork = await read(planA.id, `?topic=${work.id}`);
  assert.ok(archivedAFromHome && archivedAFromWork, 'plan history remains queryable from home and archived work');
  assert.equal(archivedAFromHome.activity, undefined, 'archived work topic does not surface as blocked/unavailable');
  assert.ok(archivedAFromHome.trail.length >= 2, 'plan trail is preserved');

  // Wait past `when` and re-enable Pat while work is still archived: nothing wakes, nudges, auto-starts, or alerts.
  t.members.save({ ...pat, enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(t.messages.page(work.id, { limit: 50 }).length, workMsgsBefore, 'no reminder or auto-start sent while work is archived');
  assert.equal(kept(t, home.id).find((p) => p.id === planB.id)?.state, 'later', 'scheduled when does not auto-start while work is archived');
  assert.equal(kept(t, home.id).find((p) => p.id === planB.id)?.when, resumeAt, 'when stays intact while archived');
  assert.equal(attentionFor(planA.id), undefined, 'no inbox attention recreated while work is archived');

  // Unarchiving work restores normal evaluation: Plan B auto-starts and notifies Ann.
  const pushesBeforeUnarchive = planPushes;
  t.topics.unarchive(work.id);
  await until(() => planPushes > pushesBeforeUnarchive, 'unarchiving pushes plans update');
  await until(() => kept(t, home.id).find((p) => p.id === planB.id)?.state === 'doing', 'scheduled plan auto-starts after work is unarchived');
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.to.includes(ann.id) && m.content.includes(planB.id)),
    'restarted plan hands off to assignee after work is unarchived');

  // Now archive home while a plan works in an unarchived separate-branch topic (externalWork): home archive also silences it.
  const planC = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Home-archived plan', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${planC.id}/start`, { topic: externalWork.id, member: ann.id });
  t.members.save({ ...ann, enabled: false });
  await until(() => !!attentionFor(planC.id)?.content.includes('Home-archived plan'), 'owner action card shown while home is active');
  const pushesBeforeHomeArchive = planPushes;
  t.topics.archive(home.id);
  await until(() => planPushes > pushesBeforeHomeArchive && !attentionFor(planC.id),
    'archiving home silences plan working in another active topic and closes pending owner action card');
  const archivedC = await read(planC.id, `?topic=${externalWork.id}`);
  assert.ok(archivedC, 'plan history remains readable when home is archived');
  assert.equal(archivedC.activity, undefined, 'archived home suppresses live signals');

  t.topics.unarchive(home.id);
  await until(() => !!attentionFor(planC.id)?.content.includes('Home-archived plan'), 'unarchiving home restores owner action card');
});

test('archiving a work topic stops pending stalled reminders and unarchiving resumes stalled nudges', async (ctx) => {
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 7, 5, 0, 0) });
  ctx.after(() => mock.timers.reset());
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Parent' });
  const work = t.topics.create({ title: 'Stalled Work', parentId: home.id });
  const plan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Idle task', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });
  // The initial handoff also links to the plan. Count only subsequent reminders.
  const handed = t.messages.page(work.id, { limit: 1 })[0]!.id;
  const nudges = () => t.messages.page(work.id, { limit: 30 }).filter((m) => m.id !== handed && m.from.id === 'plans' && m.to.includes(ann.id) && m.content.includes(`#plans/${plan.id}`));
  assert.equal(nudges().length, 0);

  // Archive work before stallMinutes elapses, then advance well past 30 minutes + 24 hours.
  t.topics.archive(work.id);
  await Promise.resolve();
  mock.timers.tick(35 * 60_000);
  await Promise.resolve();
  assert.equal(nudges().length, 0, 'archived work topic receives zero stalled nudges');
  assert.equal(t.host.runtime.get('notices').list().find((n) => n.key === 'plans.attention'), undefined, 'archived work topic creates zero attention notices');

  // Unarchive work: now the overdue stalled reminder fires cleanly.
  t.topics.unarchive(work.id);
  await api(t, 'GET', '/api/plans');
  assert.equal(nudges().length, 1, 'unarchiving resumes stalled reminder evaluation');
});

test('archiving home or dispatch target stops auto-start and clears quota retries; archived doing plans do not consume concurrency slots', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  writePluginSettings(t.home, 'plans', { autoStartPerMember: 1 });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Goals' });
  const archivedHome = t.topics.create({ title: 'Archived Goals' });
  const targetWork = t.topics.create({ title: 'Existing Target' });
  const targetParent = t.topics.create({ title: 'Parent Target' });
  const oldWork = t.topics.create({ title: 'Old Archived Work' });

  const entry = t.host.runtime.get('entry');
  const invoke = entry.invoke.bind(entry);
  let quotaChecks = 0;
  ctx.mock.method(entry, 'invoke', (name: string, args: unknown, caller?: unknown) => {
    if (name !== 'keys.quota') return invoke(name, args, caller as never);
    quotaChecks++;
    if (quotaChecks === 1) return Promise.resolve([{ usedPercent: 100, resetsAt: Date.now() + 250 }]);
    return Promise.resolve([{ usedPercent: 5 }]);
  });

  // 1. A quota-deferred plan in archivedHome does not auto-start once archivedHome is archived, even after quota resets; unarchiving starts it.
  const homePlan = (await api(t, 'POST', `/api/topics/${archivedHome.id}/plans`, {
    title: 'Archived home auto-start', doc: summaryDoc(archivedHome),
    when: '2020-01-01T00:00',
    dispatch: { mode: 'existing', topic: archivedHome.id, member: ann.id },
  })).body;
  await until(() => quotaChecks >= 1, 'initial quota probe ran');
  t.topics.archive(archivedHome.id);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(kept(t, archivedHome.id).find((p) => p.id === homePlan.id)?.state, 'later', 'archived home does not auto-start after quota reset');

  // 2. An active doing plan occupies Ann's autoStartPerMember=1 slot while we create dispatch plans targeting active topics.
  const oldDoing = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Old doing', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${oldDoing.id}/start`, { topic: oldWork.id, member: ann.id });

  // 3. Create plans whose dispatch targets are active, then archive both dispatch targets AND oldWork (freeing the slot).
  const existingRes = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Archived existing target', doc: summaryDoc(home),
    when: '2020-01-01T00:00',
    dispatch: { mode: 'existing', topic: targetWork.id, member: ann.id },
  });
  assert.equal(existingRes.status, 200, JSON.stringify(existingRes.body));
  const existingPlan = existingRes.body;
  const parentRes = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Archived parent target', doc: summaryDoc(home),
    when: '2020-01-01T00:00',
    dispatch: { mode: 'new', parent: targetParent.id, member: ann.id },
  });
  assert.equal(parentRes.status, 200, JSON.stringify(parentRes.body));
  const parentPlan = parentRes.body;
  t.topics.archive(targetWork.id);
  t.topics.archive(targetParent.id);
  t.topics.archive(oldWork.id);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(kept(t, home.id).find((p) => p.id === existingPlan.id)?.state, 'later', 'archived existing target skips auto-start');
  assert.equal(kept(t, home.id).find((p) => p.id === parentPlan.id)?.state, 'later', 'archived parent target skips auto-start');

  // Unarchive targetWork: despite oldDoing still being 'doing' in archived oldWork, slot is free so existingPlan auto-starts immediately.
  t.topics.unarchive(targetWork.id);
  await until(() => kept(t, home.id).find((p) => p.id === existingPlan.id)?.state === 'doing',
    'unarchiving dispatch target triggers auto-start and archived doing plan does not block concurrency slot');

  // Complete existingPlan to free the slot, then unarchive targetParent and verify parentPlan auto-starts.
  await api(t, 'PATCH', `/api/plans/${existingPlan.id}`, { state: 'done' });
  t.topics.unarchive(targetParent.id);
  await until(() => kept(t, home.id).find((p) => p.id === parentPlan.id)?.state === 'doing',
    'unarchiving parent target triggers auto-start');

  // Complete parentPlan, then unarchive archivedHome and verify homePlan auto-starts.
  await api(t, 'PATCH', `/api/plans/${parentPlan.id}`, { state: 'done' });
  t.topics.unarchive(archivedHome.id);
  await until(() => kept(t, archivedHome.id).find((p) => p.id === homePlan.id)?.state === 'doing',
    'unarchiving home restores auto-start');
});

test('summary listing compacts closed/detail payloads while GET /api/plans/:id serves full detail and default listing stays intact', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: '主控主题' });
  const moved = t.topics.create({ title: '迁移目标' });
  const byOwner = { kind: 'member' as const, id: 'owner' };
  const msg = t.messages.publish({ topicId: home.id, from: byOwner, content: '需求原文' });

  // Open plan with description, acceptance and multiple mentions.
  const openRes = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: '进行中规划',
    message: msg.id,
    description: '完整交付说明：第一阶段与第二阶段验收条件',
    acceptance: [{ entry: 'cli', action: 'run', result: 'ok', by: 'self' }],
  });
  assert.equal(openRes.status, 200);
  const openId = openRes.body.id as string;
  await api(t, 'POST', `/api/plans/${openId}/start`, { topic: home.id, member: ann.id });
  t.messages.publish({ topicId: home.id, from: byOwner, content: `第一次提到 ${openId}` });
  t.messages.publish({ topicId: home.id, from: byOwner, content: `第二次提到 ${openId}` });

  // Closed plan with description, acceptance, mentions, and moved home topic.
  const closedRes = await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: '已结项规划',
    message: msg.id,
    description: '历史结项正文，不应出现在摘要列表',
    acceptance: [{ entry: 'ui', action: 'click', result: 'done', by: 'owner' }],
  });
  assert.equal(closedRes.status, 200);
  const closedId = closedRes.body.id as string;
  t.messages.publish({ topicId: home.id, from: byOwner, content: `提及已结项 ${closedId}` });
  await api(t, 'PATCH', `/api/plans/${closedId}`, { topic: moved.id, state: 'done', why: '验收完成' });

  // Trash & restore moved topic to verify ledger projection stays synchronized across trash lifecycle.
  t.topics.remove(moved.id);
  const history = async () => (await api(t, 'GET', '/api/plans/history')).body.items as Record<string, unknown>[];
  const whileTrashed = await history();
  assert.equal(whileTrashed.some((p) => p.id === closedId), false);
  t.topics.restore(moved.id);

  // Summary listing omits description & closed acceptance, compacts trail, keeps open acceptance & exact jump.
  const summaryList = [...(await api(t, 'GET', '/api/plans?summary=true')).body, ...await history()] as Record<string, unknown>[];
  const fullList = [...(await api(t, 'GET', '/api/plans')).body, ...(await api(t, 'GET', `/api/plans?topic=${moved.id}&closed=true`)).body] as Record<string, unknown>[];
  const openSummary = summaryList.find((p) => p.id === openId) as {
    summary?: boolean; description?: string; acceptance?: unknown[]; trail: { what: string }[]; jump: unknown;
  };
  const openFull = fullList.find((p) => p.id === openId) as {
    summary?: boolean; description?: string; acceptance?: unknown[]; trail: { what: string }[]; jump: unknown;
  };
  const closedSummary = summaryList.find((p) => p.id === closedId) as {
    summary?: boolean; description?: string; acceptance?: unknown[]; trail: { what: string }[]; jump: unknown; topicId: string;
  };
  const closedFull = fullList.find((p) => p.id === closedId) as {
    summary?: boolean; description?: string; acceptance?: unknown[]; trail: { what: string }[]; jump: unknown; topicId: string;
  };

  assert.equal(openSummary.summary, true);
  assert.equal(openSummary.description, undefined);
  assert.equal(openSummary.acceptance?.length, 1, 'open plans retain acceptance in summary mode');
  assert.equal(openSummary.trail.some((s) => s.what === 'mentioned'), false, 'mentions are compacted out of summary trail');
  assert.deepEqual(openSummary.jump, openFull.jump, 'summary jump matches full jump');

  assert.equal(closedSummary.summary, true);
  assert.equal(closedSummary.topicId, moved.id);
  assert.equal(closedSummary.description, undefined);
  assert.equal(closedSummary.acceptance, undefined, 'closed plans omit acceptance in summary mode');
  assert.equal(closedSummary.trail.some((s) => s.what === 'mentioned'), false);
  assert.equal(closedSummary.trail.at(-1)?.what, 'done');
  assert.deepEqual(closedSummary.jump, closedFull.jump);

  // Default listing stays unchanged (full description, full trail, no summary flag).
  assert.equal(openFull.summary, undefined);
  assert.equal(openFull.description, '完整交付说明：第一阶段与第二阶段验收条件');
  assert.equal(openFull.trail.filter((s) => s.what === 'mentioned').length, 2);
  assert.equal(closedFull.description, '历史结项正文，不应出现在摘要列表');
  assert.equal(closedFull.acceptance?.length, 1);

  // GET /api/plans/:id returns the full plan detail (matching full listing).
  const detailOpen = await api(t, 'GET', `/api/plans/${openId}`);
  assert.equal(detailOpen.status, 200);
  assert.equal(detailOpen.body.summary, undefined);
  assert.equal(detailOpen.body.description, openFull.description);
  assert.equal(detailOpen.body.trail.length, openFull.trail.length);

  const detailClosed = await api(t, 'GET', `/api/plans/${closedId}`);
  assert.equal(detailClosed.status, 200);
  assert.equal(detailClosed.body.description, closedFull.description);
  assert.equal(detailClosed.body.acceptance?.length, 1);
  assert.equal(detailClosed.body.trail.some((s: { what: string }) => s.what === 'mentioned'), true);
});

test('closed plans are read a page at a time, last closed first, under filters the server answers over all of them', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }), pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const parent = t.topics.create({ title: '上级' }), child = t.topics.create({ title: '下级', parentId: parent.id }), work = t.topics.create({ title: '承接' });
  const secret = t.messages.publish({ topicId: child.id, from: { kind: 'member', id: ann.id }, visibility: ['owner', ann.id], content: '只给 Ann 的话' });
  await t.close(true);
  // Twelve closed plans, some within the same millisecond, and an open one.
  const plan = (n: number, topicId: string, state: string, at: number, extra: object = {}): Plan => ({
    id: 'plan_h' + String(n).padStart(2, '0'), title: '规划 ' + n, from: {}, state, trail: [{ at: 1000 + n, by: ann.id, what: 'noted' }, { at, by: ann.id, what: state }], ...extra,
  } as Plan);
  const home = Array.from({ length: 10 }, (_, i) => plan(i, child.id, i % 5 === 4 ? 'dropped' : 'done', 5000 + Math.floor(i / 4)));
  home[3] = { ...home[3]!, at: work.id, from: { message: address.message(child.id, secret.id) } };
  const open = plan(20, child.id, 'later', 1);
  open.trail.length = 1;
  writeFileSync(join(child.dir, 'plans.json'), JSON.stringify({ items: [...home, open] }));
  writeFileSync(join(parent.dir, 'plans.json'), JSON.stringify({ items: [plan(10, parent.id, 'done', 9000), plan(11, parent.id, 'done', 10)] }));
  t = await testHost(t.home);

  const history = async (query = '') => (await api(t, 'GET', '/api/plans/history' + (query && '?' + query))).body as { items: (Plan & { summary?: boolean })[]; total: number; nextCursor?: string };
  const walk = async (query: string, between?: () => Promise<unknown>) => {
    const ids: string[] = [];
    for (let before = ''; ;) {
      const page = await history(query + (before && '&before=' + encodeURIComponent(before)));
      ids.push(...page.items.map(({ id }) => id));
      if (!page.nextCursor) return ids;
      before = page.nextCursor;
      await between?.();
      between = undefined;
    }
  };
  const order = ['h10', 'h09', 'h08', 'h07', 'h06', 'h05', 'h04', 'h03', 'h02', 'h01', 'h00', 'h11'].map((id) => 'plan_' + id);
  const all = await history();
  assert.deepEqual([all.items.map(({ id }) => id), all.total, all.nextCursor], [order, 12, undefined]);
  assert.ok(all.items.every((item) => item.summary));
  assert.deepEqual(await walk('limit=5'), order);
  assert.deepEqual(await walk('limit=1'), order, 'plans closed within the same millisecond are each listed once');
  assert.equal((await history('limit=5')).total, 12);

  // What changes while someone reads on moves nothing across the place a page ended at.
  assert.deepEqual(await walk('limit=4', async () => {
    assert.equal((await api(t, 'PATCH', '/api/plans/plan_h07', { state: 'later' })).status, 200);   // the one the page ended at
    assert.equal((await api(t, 'PATCH', '/api/plans/plan_h02', { pinned: true, title: '改名' })).status, 200);
    assert.equal((await api(t, 'PATCH', '/api/plans/plan_h20', { state: 'dropped', why: '不做' })).status, 200);
  }), order);
  assert.equal((await history('limit=1')).items[0]!.id, 'plan_h20', 'the one closed meanwhile is first on a new read');

  assert.deepEqual((await history('topic=' + work.id)).items.map(({ id }) => id), ['plan_h03'], 'what is done in a topic counts as its own');
  assert.equal((await history('topic=' + child.id)).total, 10);
  assert.equal((await history(`topic=${child.id}&lineage=true`)).total, 12, 'with the topics above it');
  assert.deepEqual((await history('state=dropped')).items.map(({ id }) => id), ['plan_h20', 'plan_h09', 'plan_h04']);
  const found = async (q: string) => (await history('q=' + encodeURIComponent(q))).items.map(({ id }) => id);
  assert.deepEqual([await found(' 改名 '), await found('上级 › 下级').then((ids) => ids.length), await found('没有的')], [['plan_h02'], 10, []]);

  // A source someone may not read neither shows nor answers a search.
  assert.deepEqual(await found('只给 ann'), ['plan_h03']);
  const asked = async (member: typeof ann) => await t.host.runtime.get('entry').invoke('plans.history', { q: '只给 Ann' }, { member, topicId: child.id }) as { total: number };
  assert.deepEqual([(await asked(ann)).total, (await asked(pat)).total], [1, 0]);

  // Lists that would grow without end are refused, and say where to read them.
  for (const path of ['/api/plans?closed=true', '/api/plans?state=done', '/api/plans?state=dropped&summary=true']) {
    const refused = await api(t, 'GET', path);
    assert.deepEqual([refused.status, /plans\.history/.test(refused.body.error)], [400, true], path);
  }
  assert.match(await tool(t, child.id, ann.id, 'plans', 'plan_list', { closed: true }), /要带 topic.*plans\.history/);
  for (const query of ['before=plan_h07', 'before=', 'limit=0', 'limit=101', 'state=later']) assert.equal((await api(t, 'GET', '/api/plans/history?' + query)).status, 400, query);
});

test('the lineage lists only the plans linked by prerequisites, closed ones too', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const home = t.topics.create({ title: '归属' });
  const note = async (title: string, prerequisites?: string[]) => (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title, doc: summaryDoc(home), ...(prerequisites && { prerequisites }) })).body.id as string;
  const first = await note('第一步'), second = await note('第二步', [first]);
  await note('不相关');
  await api(t, 'PATCH', '/api/plans/' + first, { state: 'done' });
  const nodes = (await api(t, 'GET', '/api/plans/lineage')).body as Record<string, unknown>[];
  assert.deepEqual(nodes.map((node) => [node.id, node.state, node.prerequisites]).toSorted(), [[first, 'done', []], [second, 'later', [first]]].toSorted());
  assert.equal(nodes.some((node) => 'trail' in node), false);
  assert.equal((nodes[0]!.documentSource as { path: string }).path, 'summary.md');
});

test('scoped progress evaluation ignores unrelated topic read/touch churn and async directory digest matches sync digest', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: '有规划的主题' });
  const unrelated = t.topics.create({ title: '无规划的聊天主题' });
  const byOwner = { kind: 'member' as const, id: 'owner' };

  const created = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '增量进度跟踪', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${created.id}/start`, { topic: home.id, member: ann.id });

  // Wait for initial progress observation to settle.
  await new Promise((resolve) => setTimeout(resolve, 30));
  const initial = (await api(t, 'GET', `/api/plans/${created.id}`)).body;
  assert.equal(initial.activity?.kind, 'advancing');
  assert.equal(initial.activity?.reason, 'unread');

  let planBroadcasts = 0;
  let lastUpsert: { id: string; activity?: { kind?: string; reason?: string } } | undefined;
  const origSend = t.host.runtime.get('push').send.bind(t.host.runtime.get('push'));
  t.host.runtime.get('push').send = ((event: string, payload: unknown) => {
    assert.notEqual(event, 'plans.progress', 'legacy plans.progress must not be pushed');
    if (event === 'plans') {
      planBroadcasts++;
      const change = payload as { op?: string; items?: { id: string; activity?: { kind?: string; reason?: string } }[] };
      if (change.op === 'upsert') lastUpsert = change.items?.find((item) => item.id === created.id);
    }
    return origSend(event, payload);
  }) as typeof origSend;

  // Unrelated topic message, mark-read, and touch must not broadcast plans updates.
  const chat = t.messages.publish({ topicId: unrelated.id, from: byOwner, content: '普通消息' });
  assert.ok(chat.id);
  const readRes = await api(t, 'POST', `/api/topics/${unrelated.id}/read`, {});
  assert.equal(readRes.status, 200);
  t.topics.touch(unrelated.id);
  t.topics.touch(home.id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(planBroadcasts, 0, 'unrelated channel/touch events must not emit redundant plans pushes');

  // Marking the work topic message read by Ann changes the work topic's unread state -> incremental evaluation pushes updated summary row immediately.
  t.a2a.markRead(home.id, ann.id);
  await until(() => planBroadcasts >= 1, 'work topic unread change broadcasts plans upsert incrementally');
  assert.equal(lastUpsert?.id, created.id);
  assert.notEqual(lastUpsert?.activity?.reason, 'unread', 'pushed summary row reflects updated live signals');
  const updated = (await api(t, 'GET', `/api/plans/${created.id}`)).body;
  assert.notEqual(updated.activity?.reason, 'unread', 'GET /api/plans/:id reflects updated live signals');

  // directoryDigestAsync produces the exact same digest as directoryDigest.
  const sampleDir = join(t.home, 'digest-parity');
  mkdirSync(join(sampleDir, 'sub'), { recursive: true });
  writeFileSync(join(sampleDir, 'a.txt'), 'alpha');
  writeFileSync(join(sampleDir, 'sub', 'b.txt'), 'beta');
  writeFileSync(join(sampleDir, '.DS_Store'), 'ignored');
  assert.equal(await directoryDigestAsync(sampleDir, 12), directoryDigest(sampleDir, 12));
  assert.equal(await directoryDigestAsync(join(t.home, 'does-not-exist'), 12), undefined);
});

test('dispatch, start, and reassignment reject plugin identities and non-receiving or disabled members', async (ctx) => {
  let receivingPluginId = '';
  const bridgePlugin = {
    name: 'plans-bridge-probe',
    needs: ['members'],
    start(pluginCtx: import('../src/runtime/runtime.ts').Ctx) {
      const reg = pluginCtx.get('members').register(pluginCtx, {
        namespace: 'bridge-probe',
        name: '桥接插件',
        handle: 'bridge-probe',
        async receive() {},
      });
      receivingPluginId = reg.id;
    },
  };
  const t = await testHost(undefined, [bridgePlugin]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const disabled = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo', enabled: false });
  const topic = t.topics.create({ title: '承接校验' });
  const msg = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '测试承接成员校验' });

  // Built-in plugin identities (e.g. plans, host-api/approval) have kind='plugin', canReceive=false.
  const pluginIds = ['plans', 'host-api'].filter((id) => t.members.get(id)?.kind === 'plugin');
  assert.ok(pluginIds.includes('plans'), 'plans plugin identity exists');

  // Receiving plugin identity (like weixin/feishu bridge: kind='plugin', enabled=true, canReceive=true).
  assert.equal(t.members.get(receivingPluginId)?.kind, 'plugin');
  assert.equal(t.members.canReceive(receivingPluginId), true);

  const rejected = [...pluginIds, receivingPluginId, disabled.id];

  // 1. plans.note dispatch.member rejects plugin identities and disabled agents (both new and existing modes).
  for (const member of rejected) {
    const newRes = await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
      title: `拒绝预设 ${member}`,
      message: msg.id,
      dispatch: { mode: 'new', member },
    });
    assert.equal(newRes.status, 400, `note(new) should reject ${member}: ${JSON.stringify(newRes.body)}`);
    assert.match(String(newRes.body.error ?? ''), /没有可承接的成员/);

    const existingRes = await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
      title: `拒绝已有主题预设 ${member}`,
      message: msg.id,
      dispatch: { mode: 'existing', topic: topic.id, member },
    });
    assert.equal(existingRes.status, 400, `note(existing) should reject ${member}: ${JSON.stringify(existingRes.body)}`);
    assert.match(String(existingRes.body.error ?? ''), /没有可承接的成员/);
  }

  // Valid enabled agent succeeds.
  const created = await api(t, 'POST', `/api/topics/${topic.id}/plans`, {
    title: '有效承接成员',
    message: msg.id,
    dispatch: { mode: 'existing', topic: topic.id, member: ann.id },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const planId = created.body.id as string;

  // 2. plans.set dispatch.member and plans.start member reject plugin identities and disabled agents.
  for (const member of rejected) {
    const patchDispatch = await api(t, 'PATCH', `/api/plans/${planId}`, {
      dispatch: { mode: 'existing', topic: topic.id, member },
    });
    assert.equal(patchDispatch.status, 400, `set(dispatch) should reject ${member}`);

    const startRes = await api(t, 'POST', `/api/plans/${planId}/start`, { topic: topic.id, member });
    assert.equal(startRes.status, 400, `start should reject ${member}`);
  }

  // 3. Start with valid agent, then verify reassignment rejects plugin identities.
  const started = await api(t, 'POST', `/api/plans/${planId}/start`, { topic: topic.id, member: ann.id });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  for (const member of rejected) {
    const reassign = await api(t, 'PATCH', `/api/plans/${planId}`, { member });
    assert.equal(reassign.status, 400, `reassign should reject ${member}`);
  }
});

test('materialized owner view cache avoids repeated per-plan rebuilds while invalidating on real edits and isolating viewers', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: '原归属主题' });
  const work = t.topics.create({ title: '承接主题' });
  const srcMsg = t.messages.publish({ topicId: home.id, from: { kind: 'member', id: ann.id }, content: '初始出处内容' });
  const secretMsg = t.messages.publish({ topicId: home.id, from: { kind: 'member', id: ann.id }, visibility: ['owner', ann.id], content: '仅机主与 Ann 可见的回执消息' });

  const closedPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '已结项缓存验证', message: srcMsg.id })).body;
  await api(t, 'POST', `/api/plans/${closedPlan.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${closedPlan.id}`, { state: 'done', why: '完成' });

  const secretPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '受限回执规划', doc: summaryDoc(home) })).body;
  await api(t, 'PATCH', `/api/plans/${secretPlan.id}`, { state: 'done', where: secretMsg.id, why: '仅机主与 Ann 可见的秘密回执' });

  // Warm summary & full owner caches and let background memory indexing settle.
  const inHome = `/api/plans?topic=${home.id}&closed=true`;
  const firstSummary = (await api(t, 'GET', inHome + '&summary=true')).body as Record<string, unknown>[];
  const firstFull = (await api(t, 'GET', inHome)).body as Record<string, unknown>[];
  assert.equal(firstSummary.length, 2);
  assert.equal(firstFull.length, 2);
  await new Promise((r) => setTimeout(r, 60));

  // Spy on topics.path (ignoring background memory corpus sync) to prove warm reads hit the materialized view cache.
  let pathCalls = 0;
  const origPath = t.topics.path.bind(t.topics);
  t.topics.path = ((id: string, includeTrashed?: boolean) => {
    const stack = new Error().stack ?? '';
    if (!stack.includes('memory-corpus') && !stack.includes('memory-plugin')) pathCalls++;
    return origPath(id, includeTrashed);
  }) as typeof origPath;

  // Plain topics.touch does not invalidate cached views.
  t.topics.touch(work.id);
  pathCalls = 0;
  await api(t, 'GET', inHome + '&summary=true');
  await api(t, 'GET', inHome);
  assert.equal(pathCalls, 0, 'warm summary/full reads after topics.touch must reuse materialized view cache');

  // 1. Source message revision invalidates affected plan view immediately.
  t.messages.revise(srcMsg.id, { content: '修订后的出处文本', parts: [] });
  const afterRevise = (await api(t, 'GET', inHome + '&summary=true')).body as { id: string; messageSource: { excerpt: string } }[];
  assert.match(afterRevise.find((p) => p.id === closedPlan.id)!.messageSource.excerpt, /修订后的出处文本/);

  // 2. Member and topic renames leave the rows as they are (the page names them) while members' text follows.
  t.members.save({ id: ann.id, name: 'AnnRenamed' });
  t.topics.update(home.id, { title: '改名后归属主题' });
  const afterRename = (await api(t, 'GET', inHome + '&summary=true')).body as { id: string; messageSource: { from: { id: string } } }[];
  assert.equal(afterRename.find((p) => p.id === closedPlan.id)!.messageSource.from.id, ann.id);
  assert.match(String(await t.host.runtime.get('entry').say('plans.list', { topic: home.id, closed: true }, {})), /「改名后归属主题」[\s\S]*AnnRenamed：/);

  // 4. Source message deletion invalidates and sets sourceDeleted immediately.
  const delRes = await api(t, 'DELETE', `/api/messages/${srcMsg.id}`);
  assert.equal(delRes.status, 200);
  const afterDelete = (await api(t, 'GET', inHome + '&summary=true')).body as { id: string; sourceDeleted?: boolean }[];
  assert.equal(afterDelete.find((p) => p.id === closedPlan.id)!.sourceDeleted, true);

  // 5. Non-owner viewers never inherit owner's cached view and keep visibility isolation.
  const ownerSecret = firstFull.find((p) => p.id === secretPlan.id)!;
  assert.match(JSON.stringify(ownerSecret), /仅机主与 Ann 可见的秘密回执/);
  const patList = await t.host.runtime.get('entry').invoke('plans.list', { topic: home.id, closed: true }, { member: pat, topicId: home.id }) as Record<string, unknown>[];
  const patSecret = patList.find((p) => p.id === secretPlan.id)!;
  assert.doesNotMatch(JSON.stringify(patSecret), /仅机主与 Ann 可见的秘密回执/);
  const annList = await t.host.runtime.get('entry').invoke('plans.list', { topic: home.id, closed: true }, { member: ann, topicId: home.id }) as Record<string, unknown>[];
  const annSecret = annList.find((p) => p.id === secretPlan.id)!;
  assert.match(JSON.stringify(annSecret), /仅机主与 Ann 可见的秘密回执/);
});

test('scoped progress invalidation, setImmediate deferral, lazy turnSummaries and cached directory digest avoid main-thread stalls', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const workA = t.topics.create({ title: '工作题 A' });
  const workB = t.topics.create({ title: '工作题 B' });

  const planA = (await api(t, 'POST', `/api/topics/${workA.id}/plans`, { title: '任务 A', doc: summaryDoc(workA) })).body;
  const planB = (await api(t, 'POST', `/api/topics/${workB.id}/plans`, { title: '任务 B', doc: summaryDoc(workB) })).body;
  await api(t, 'POST', `/api/plans/${planA.id}/start`, { topic: workA.id, member: ann.id });
  await api(t, 'POST', `/api/plans/${planB.id}/start`, { topic: workB.id, member: pat.id });

  // Settle initial progress evaluation.
  await api(t, 'GET', '/api/plans?summary=true');

  // Spy on a2a.turnSummaries to verify scoped invalidation & deferred microtask scheduling.
  let turnSummaryCalls = 0;
  let yieldedTurns = 0;
  const origTurnSummaries = t.a2a.turnSummaries.bind(t.a2a);
  t.a2a.turnSummaries = (function* (topicId: string) {
    turnSummaryCalls++;
    for (const item of origTurnSummaries(topicId)) {
      yieldedTurns++;
      yield item;
    }
  }) as typeof origTurnSummaries;

  // 1. Unrelated plugin.changed, unchanged members.changed, and recovery.changed with no failed plans trigger ZERO full rescans.
  t.host.runtime.emit('plugin.changed', { name: 'ops', kind: 'reloaded' });
  t.host.runtime.emit('members.changed', { id: ann.id });
  t.host.runtime.emit('recovery.changed', {});
  await new Promise((resolve) => setImmediate(resolve));
  await api(t, 'GET', '/api/plans?summary=true');
  assert.equal(turnSummaryCalls, 0, 'unrelated plugin/member/recovery events must not rescan all open plans');

  // 2. memberHealth.changed is completely decoupled from plans and triggers ZERO rescans.
  t.host.runtime.emit('memberHealth.changed', { memberId: ann.id });
  await new Promise((resolve) => setImmediate(resolve));
  await api(t, 'GET', '/api/plans?summary=true');
  assert.equal(turnSummaryCalls, 0, 'plans is completely decoupled from memberHealth.changed');

  // 2b. Re-enabling Ann via members.changed only re-evaluates Ann's topic (workA), NOT Pat's topic (workB).
  t.members.save({ ...ann, enabled: false });
  await new Promise((resolve) => setImmediate(resolve));
  await api(t, 'GET', '/api/plans?summary=true');
  t.members.save({ ...ann, enabled: true });
  await new Promise((resolve) => setImmediate(resolve));
  await api(t, 'GET', '/api/plans?summary=true');
  assert.equal(turnSummaryCalls, 1, 'members.changed only evaluates plans assigned to or waiting on that member');

  // 3. message.appended in workA does NOT synchronously block the microtask queue; it defers to setImmediate.
  turnSummaryCalls = 0;
  t.messages.publish({ topicId: workA.id, from: { kind: 'member', id: 'owner' }, content: '普通跟进消息' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(turnSummaryCalls, 0, 'watchPlanProgress must not run synchronously inside message.appended microtask queue');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(turnSummaryCalls, 1, 'deferred setImmediate evaluates the dirty work topic once');

  // 4. directoryDigestCached matches directoryDigest and updates immediately when content changes.
  const dir = join(t.home, 'cached-digest');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'app.js');
  writeFileSync(file, 'console.log(1);');
  const oldTime = new Date(Date.now() - 10_000);
  utimesSync(file, oldTime, oldTime);
  const d1 = directoryDigestCached(dir, 12);
  assert.equal(d1, directoryDigest(dir, 12));
  assert.equal(directoryDigestCached(dir, 12), d1);
  writeFileSync(file, 'console.log(22);');
  const d2 = directoryDigestCached(dir, 12);
  assert.notEqual(d2, d1);
  assert.equal(d2, directoryDigest(dir, 12));
  assert.equal(yieldedTurns >= 0, true);

  // The runtime can cycle providers without emitting the package manager's plugin.changed event.
  const runtime = t.host.runtime;
  for (const service of ['background', 'cards'] as const) {
    turnSummaryCalls = 0;
    await runtime.disable(service);
    await api(t, 'GET', '/api/plans?summary=true');
    assert.equal(turnSummaryCalls, 2, `withdrawal of ${service} refreshes both plans`);

    turnSummaryCalls = 0;
    await runtime.enable(service);
    await api(t, 'GET', '/api/plans?summary=true');
    assert.equal(turnSummaryCalls, 2, `availability of ${service} refreshes both plans`);
  }
});

test('v2 handoff isolation: same topic and same waited person never cross-clear, late replies to old seq are ignored, and handback wakes assignee', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Shared Work Topic' });
  const planA = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Sibling Plan A', doc: summaryDoc(work) })).body;
  const planB = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Sibling Plan B', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${planA.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'POST', `/api/plans/${planB.id}/start`, { topic: work.id, member: bob.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: planA.id, waiting: { on: '@pat', why: '复核 A' } });
  await tool(t, work.id, bob.id, 'plans', 'plan_set', { id: planB.id, waiting: { on: '@pat', why: '复核 B' } });

  const read = async (id: string) => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === id);

  // Plain message from Pat in the same topic clears NEITHER plan.
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: pat.id }, content: '还在看，稍等' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await read(planA.id)).waiting?.on, pat.id);
  assert.equal((await read(planB.id)).waiting?.on, pat.id);

  // Trigger Tier 1 action cards for both plans.
  ctx.mock.timers.tick(60_000);
  await read(planA.id);
  await read(planB.id);
  const cards = t.host.runtime.get('cards');
  const cardFor = (planId: string) => cards.pending({ topicId: work.id }).find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId;
  });
  const cardA1 = cardFor(planA.id)!;
  const cardB1 = cardFor(planB.id)!;
  assert.ok(cardA1 && cardB1 && cardA1.id !== cardB1.id);

  // Answer specifically Plan A's action card with handoff -> clears ONLY Plan A and wakes Ann (not Bob); Plan B stays waiting!
  cards.answer(cardA1.id, pat.id, { rev: 0, approved: true, picked: ['handoff'], text: 'A 已看，请继续' });
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(kept(t, work.id).find((p) => p.id === planA.id)?.waiting, undefined, 'answering A card clears Plan A');
  const aAfter = await read(planA.id);
  const bAfter = await read(planB.id);
  assert.equal(aAfter.waiting, undefined, 'answering A card clears Plan A');
  assert.equal(aAfter.handler, ann.id);
  assert.equal(bAfter.waiting?.on, pat.id, 'Plan B stays waiting untouched');
  const wakeAnn = t.messages.page(work.id, { limit: 50 }).find((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(planA.id));
  assert.ok(wakeAnn, 'clearing wait wakes Plan A assignee');

  // Re-declare a newer wait (seq 2) on Plan A; the already-answered old card cannot be re-answered or clear seq 2!
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: planA.id, waiting: { on: '@pat', why: '第二轮复核 A' } });
  assert.equal((await read(planA.id)).waiting?.seq, 2);
  t.messages.publish({ topicId: work.id, from: { kind: 'member', id: pat.id }, content: '补一句旧轮次的意见', replyTo: cardA1.id });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await read(planA.id)).waiting?.seq, 2, 'late reply on old action card cannot clear a newer wait seq');

  // Explicit waiting: null from Pat on Plan B clears Plan B, supersedes cardB1, and wakes Bob.
  await tool(t, work.id, pat.id, 'plans', 'plan_set', { id: planB.id, waiting: null });
  assert.equal((await read(planB.id)).waiting, undefined);
  assert.equal(cardFor(planB.id), undefined, 'explicit waiting: null closes pending action card');
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(bob.id) && m.content.includes(planB.id)),
    'explicit waiting: null wakes Plan B assignee');
});

test('v2 404 resilience: NO_REPLY never binds ghost message, and missing waiting.where or started.where still surfaces and nudges cleanly', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Ghost Resilience' });

  // 1. Live turn that ends with NO_REPLY declares waiting without explicit `where` -> must NOT store ghost messageId.
  const noReplyPlan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'NoReply wait', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${noReplyPlan.id}/start`, { topic: work.id, member: ann.id });
  await idle(t, work.id);
  const release = pauseTurnInput(t);
  t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: '交审后静默\n!say NO_REPLY' });
  await until(() => t.a2a.live(work.id).some((turn) => turn.memberId === ann.id), 'ann turn live');
  const ghostMsgId = t.a2a.live(work.id).find((turn) => turn.memberId === ann.id)!.messageId;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: noReplyPlan.id, waiting: { on: '@pat', why: '待 Pat 复核' } });
  release();
  await idle(t, work.id);
  const storedNoReply = kept(t, work.id).find((p) => p.id === noReplyPlan.id);
  assert.equal(storedNoReply?.waiting?.where, undefined, 'waiting.where never binds unpublished live turn placeholder');
  assert.notEqual(storedNoReply?.waiting?.where, address.message(work.id, ghostMsgId));

  // 2. Simulate legacy 404 waiting.where AND 404 started.where directly on disk, then reload plans.
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const brokenWait = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Broken wait 404', doc: summaryDoc(work) })).body;
  const brokenStart = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Broken start 404', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${brokenWait.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'POST', `/api/plans/${brokenStart.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${brokenWait.id}`, { waiting: { on: pat.id, why: '404 原消息等待' } });
  await api(t, 'PATCH', `/api/plans/${brokenStart.id}`, { waiting: { on: pat.id, why: '404 开工消息等待' } });

  const bookFile = join(t.topics.get(work.id)!.dir, 'plans.json');
  const book = JSON.parse(readFileSync(bookFile, 'utf8'));
  const bw = book.items.find((p: Plan) => p.id === brokenWait.id);
  bw.waiting.where = `chat-${work.id}/msg_deleted_ghost_wait`;
  const bs = book.items.find((p: Plan) => p.id === brokenStart.id);
  bs.trail.find((s: Plan['trail'][number]) => s.what === 'started').where = `chat-${work.id}/msg_deleted_ghost_start`;
  writeFileSync(bookFile, JSON.stringify(book, null, 2));
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);

  // Both plans MUST remain visible with waiting intact in owner's GET /api/plans!
  const visible = (await api(t, 'GET', '/api/plans')).body as Plan[];
  assert.equal(visible.find((p) => p.id === brokenWait.id)?.waiting?.why, '404 原消息等待');
  assert.equal(visible.find((p) => p.id === brokenStart.id)?.waiting?.why, '404 开工消息等待');

  // After stallMinutes, BOTH nudge Pat cleanly in work topic without crashing or silencing!
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  const nudges = t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && m.to.includes(pat.id));
  assert.ok(nudges.some((m) => m.content.includes(brokenWait.id)), '404 waiting.where plan still nudges Pat in work topic');
  assert.ok(nudges.some((m) => m.content.includes(brokenStart.id)), '404 started.where plan still nudges Pat in work topic');
});

test('v2 4-tier escalation ladder, reload persistence, deleted creator skipping, and non-reassignment', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const creator = t.members.save({ name: 'Cre', handle: 'cre', adapter: 'echo' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Escalation Ladder' });

  // Creator notes plan, Ann is assigned, Ann waits on Pat -> distinct 4 tiers: Pat(1) -> Ann(2) -> Cre(3) -> Owner(4).
  const notedText = await tool(t, work.id, creator.id, 'plans', 'plan_note', { title: 'Four tier ladder', doc: summaryDoc(work) });
  const id = /plan_\w+/.exec(notedText)![0];
  await api(t, 'POST', `/api/plans/${id}/start`, { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id, waiting: { on: '@pat', why: '需要 Pat 复核' } });

  const read = async () => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === id);
  const cards = t.host.runtime.get('cards');
  const plansMsgs = () => t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.content.includes(id));
  const ownerActionCard = (planId = id) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId && (p.to ?? []).includes('owner');
  });

  // Tier 1: member action card to handler Pat (expires in 1m).
  ctx.mock.timers.tick(60_000);
  const t1 = await read();
  assert.equal(t1.escalation?.level, 1);
  assert.equal(t1.assignee, ann.id, 'escalation never mutates assignee');
  assert.equal(plansMsgs().filter((m) => m.to.includes(pat.id)).length, 1);

  // Reload plans mid-round: card state in channel persists without patrol.json and does NOT re-send Tier 1!
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  assert.equal(existsSync(join(t.home, 'data', 'plans', 'patrol.json')), false, 'patrol.json is retired');
  ctx.mock.timers.tick(30_000);
  await read();
  assert.equal(plansMsgs().filter((m) => m.to.includes(pat.id)).length, 1, 'reload preserves card state without duplicate Tier 1');

  // Tier 2: Tier 1 card expires -> closes as expired and escalates to assignee Ann.
  ctx.mock.timers.tick(30_000);
  const t2 = await read();
  assert.equal(t2.escalation?.level, 2);
  assert.equal(t2.assignee, ann.id);
  assert.equal(plansMsgs().filter((m) => m.to.includes(ann.id)).length, 1);
  assert.equal(ownerActionCard(), undefined);

  // Tier 3: Tier 2 card expires -> escalates to creator Cre.
  ctx.mock.timers.tick(60_000);
  const t3 = await read();
  assert.equal(t3.escalation?.level, 3);
  assert.equal(plansMsgs().filter((m) => m.to.includes(creator.id)).length, 1);
  assert.equal(ownerActionCard(), undefined);

  // Tier 4: Tier 3 card expires -> escalates to Owner intervention card (straight to owner inbox).
  ctx.mock.timers.tick(60_000);
  const t4 = await read();
  assert.equal(t4.escalation?.level, 4);
  const ownerCard = ownerActionCard();
  assert.ok(ownerCard, 'Tier 4 creates owner intervention card');
  assert.equal(t4.jump.kind, 'card');
  assert.equal(t4.jump.url, address.message(work.id, ownerCard.id));
  assert.match(ownerCard.content, /Four tier ladder/);
  assert.equal(t4.assignee, ann.id, 'still preserves original assignee');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === `plans.item:${id}`), false, 'no legacy plans.item notice');

  // Closing the plan supersedes and closes its pending owner intervention card immediately.
  await api(t, 'PATCH', `/api/plans/${id}`, { state: 'done' });
  assert.equal(ownerActionCard(), undefined, 'closing supersedes owner intervention card');

  // Now verify deleted creator is preserved on createdBy and skipped straight to Tier 4 owner card!
  const noted2 = await tool(t, work.id, creator.id, 'plans', 'plan_note', { title: 'Deleted creator skip', doc: summaryDoc(work) });
  const id2 = /plan_\w+/.exec(noted2)![0];
  await api(t, 'POST', `/api/plans/${id2}/start`, { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: id2, waiting: { on: '@pat', why: '复核 2' } });
  t.members.remove(creator.id);
  const view2 = (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === id2);
  assert.equal(view2.createdBy, creator.id, 'createdBy stays immutable even after member deletion');
  ctx.mock.timers.tick(60_000); // Tier 1 -> Pat
  await api(t, 'GET', '/api/plans');
  ctx.mock.timers.tick(60_000); // Tier 2 -> Ann
  await api(t, 'GET', '/api/plans');
  ctx.mock.timers.tick(60_000); // Tier 3 Cre deleted -> skips directly to Tier 4 Owner card!
  const escalated2 = (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === id2);
  assert.equal(escalated2.escalation?.level, 4);
  assert.ok(ownerActionCard(id2), 'deleted creator skips cleanly to owner intervention card');
});

test('v2 card answer on waiting.where clears waiting and wakes assignee', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'Decision Topic' });
  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Needs owner choice', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });

  // Ann asks a choice card and binds plan waiting.where to that card message.
  await tool(t, work.id, ann.id, 'hostlet', 'ask_choice', {
    title: '选哪个方案？',
    options: [{ label: '方案 A' }, { label: '方案 B' }],
  });
  const cardMsg = t.messages.page(work.id, { limit: 20 }).find((m) => m.parts.some((p) => p.type === 'card'))!;
  assert.ok(cardMsg);
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: plan.id, where: cardMsg.id, waiting: { on: '@me', why: '请选方案 A/B' },
  });
  assert.equal((await api(t, 'GET', '/api/plans')).body[0].waiting?.on, 'owner');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card')),
    'a wait asked on a pending card keeps that card as the only entry: no confirmation card on top');
  const listedCardWait = (await api(t, 'GET', '/api/plans')).body[0];
  assert.equal(listedCardWait.handler, ann.id, 'mid-task choice card wait keeps handler as assignee');
  assert.deepEqual(listedCardWait.jump, { kind: 'card', url: address.message(work.id, cardMsg.id) }, 'the row jumps directly to the pending question card');

  // Owner answers the choice card -> waiting clears automatically and wakes Ann!
  const cardPart = cardMsg.parts.find((p) => p.type === 'card');
  assert.ok(cardPart && cardPart.type === 'card' && cardPart.options?.[0]);
  const answered = await api(t, 'POST', `/api/cards/${cardMsg.id}/answer`, { rev: cardPart.rev, picked: [cardPart.options[0].id] });
  assert.equal(answered.status, 200);
  await until(() => !kept(t, work.id).find((p) => p.id === plan.id)?.waiting, 'card answer clears waiting');
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(plan.id)),
    'answering the waited card wakes the assignee');
});

test('a wait bound to an approval ends when it has been carried out, also when a restart cut it off, and at once when rejected', async (ctx) => {
  const gate = { done: Promise.withResolvers<void>() };
  const slow: Plugin = {
    name: 'demo-slow',
    start(ctx) {
      ctx.effect(ctx.get('entry').group('demo', 'demo'));
      ctx.effect(ctx.get('entry').op({
        name: 'demo.send', about: 'send', http: ['POST', '/api/demo/send'], agent: 'approve', tellWhen: ['failed', 'rejected'],
        run: () => gate.done.promise,
      }));
    },
  };
  const home = testDirectory('hostlet-plans-approval-');
  let t = await testHost(home, [slow]);
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'Send' });
  const bound = async (title: string) => {
    const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title, doc: summaryDoc(work) })).body;
    await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });
    await tool(t, work.id, ann.id, 'hostlet', 'host_invoke', { name: 'demo.send', why: '发出去' });
    const card = t.host.runtime.get('cards').pending({ topicId: work.id }).at(-1)!;
    const bind = () => tool(t, work.id, ann.id, 'plans', 'plan_set', { id: plan.id, where: card.id, waiting: { on: '@me', why: '等批准' } });
    const answer = async (approved: boolean) => assert.equal((await api(t, 'POST', `/api/cards/${card.id}/answer`, { rev: 0, approved })).status, 200);
    const waits = () => !!kept(t, work.id).find((one) => one.id === plan.id)!.waiting;
    const woken = () => t.messages.page(work.id, { limit: 100 }).filter((one) => one.from.id === 'plans' && one.to.includes(ann.id) && one.content.includes(plan.id) && one.content.includes('的等待已由')).length;
    return { card, bind, answer, waits, woken };
  };

  const first = await bound('Ends with the outcome');
  await first.bind();
  await first.answer(true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual([first.waits(), first.woken()], [true, 0], 'approved and still being sent');
  await t.host.runtime.reload('host-api');
  assert.deepEqual([first.waits(), first.woken()], [true, 0], 'also once the approval plugin is reloaded');
  gate.done.resolve();
  await until(() => !first.waits(), 'the wait to end');
  assert.equal(first.woken(), 1);
  assert.ok(!t.messages.get(first.card.id)!.to.includes(ann.id), 'the plan wakes its member although the card does not');

  gate.done = Promise.withResolvers();
  const late = await bound('Bound while it runs');
  await late.answer(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await late.bind();
  assert.equal(late.waits(), true);
  gate.done.resolve();
  await until(() => !late.waits(), 'a wait declared after the answer to end as well');

  const turnedDown = await bound('Rejected');
  await turnedDown.bind();
  await turnedDown.answer(false);
  await until(() => !turnedDown.waits(), 'the wait on a rejected card to end');

  gate.done = Promise.withResolvers();
  const cut = await bound('Cut off');
  await cut.bind();
  await cut.answer(true);
  await t.close(true);
  t = await testHost(home, [slow]);
  await until(() => !cut.waits(), 'the wait to end on the unconfirmed outcome');
  assert.equal(cut.woken(), 1);
});

test('a wait asked on a pending choice card is never bypassed by a closeout card, even once only owner items remain', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Decision with checks' });
  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Pick then ship', doc: summaryDoc(work), acceptance: [
    { entry: 'tests', action: 'run', result: 'green', by: 'self' },
    { entry: 'console', action: 'open', result: 'looks right', by: 'owner' },
  ] })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'hostlet', 'ask_choice', { title: '选哪个方案？', options: [{ label: 'A' }, { label: 'B' }] });
  const choice = t.messages.page(work.id, { limit: 20 }).find((m) => m.parts.some((p) => p.type === 'card'))!;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: plan.id, where: choice.id, waiting: { on: '@me', why: '请选方案' } });
  const self = (await api(t, 'GET', `/api/plans/${plan.id}`)).body.acceptance[0].id;
  await tool(t, work.id, pat.id, 'plans', 'plan_set', { id: plan.id, check: { id: self, state: 'passed' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const planCards = () => t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card'));
  assert.equal(planCards().length, 0, 'only owner items remain, yet the open choice card stays the only entry');
  const listedChoice = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.equal(listedChoice.handler, ann.id, 'open choice card keeps handler as assignee even when only owner items remain');
  assert.deepEqual(listedChoice.jump, { kind: 'card', url: address.message(work.id, choice.id) });
  const part = choice.parts.find((p) => p.type === 'card');
  assert.ok(part?.type === 'card' && part.options?.[0]);
  assert.equal((await api(t, 'POST', `/api/cards/${choice.id}/answer`, { rev: part.rev, picked: [part.options[0].id] })).status, 200);
  await until(() => !kept(t, work.id)[0]?.waiting, 'answering the choice hands the plan back');
  assert.equal(kept(t, work.id)[0]!.state, 'doing');
  assert.equal(kept(t, work.id)[0]!.acceptance?.[1]?.state, 'pending', 'the owner item is still to be checked');
});

test('v2 startup migration runs atomically on plugin reload with backups, clears live notices, and seeds patrol baselines', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Home' });
  const work = t.topics.create({ title: 'Work' });
  const realMsg = t.messages.publish({ topicId: work.id, from: { kind: 'member', id: 'owner' }, content: 'Real kickoff' });

  // Inject legacy aggregate `plans.attention` into live in-memory notices service (and a sibling notice).
  const notices = t.host.runtime.get('notices');
  notices.add({ key: 'plans.attention', from: { kind: 'member', id: 'plans' }, text: '旧聚合卡', open: 'plans/attention' });
  notices.add({ key: 'other.notice', from: { kind: 'system', id: 'test' }, text: '保留通知', open: 'other' });
  assert.ok(notices.list().some((n) => n.key === 'plans.attention'));

  const now = Date.now();
  const futureIso = new Date(now + 3_600_000).toISOString();
  const initialPlans = {
    items: [
      // 1. doing + suspended + resumeAt (scheduled -> later with when + dispatch)
      {
        id: 'plan_sched', title: 'Scheduled hold', state: 'doing', at: work.id,
        suspended: true, resumeAt: futureIso, from: { doc: summaryDoc(home) },
        trail: [
          { at: now - 10000, what: 'noted', by: 'owner' },
          { at: now - 9000, what: 'started', by: 'owner', assignee: ann.id, where: address.message(work.id, realMsg.id) },
          { at: now - 5000, what: 'suspended', by: 'owner', why: '等定时恢复' },
        ],
      },
      // 2. doing + suspended indefinite (-> later, dispatch cleared, assignee preserved)
      {
        id: 'plan_indef', title: 'Indefinite hold', state: 'doing', at: work.id,
        suspended: true, dispatch: { mode: 'existing', topic: work.id, member: ann.id },
        from: { doc: summaryDoc(home) },
        trail: [
          { at: now - 10000, what: 'noted', by: 'owner' },
          { at: now - 9000, what: 'started', by: 'owner', assignee: ann.id, where: address.message(work.id, realMsg.id) },
          { at: now - 5000, what: 'suspended', by: 'owner', why: '先不做' },
        ],
      },
      // 3. later + suspended + dispatch (-> later, suspended & dispatch cleared)
      {
        id: 'plan_later_susp', title: 'Later suspended', state: 'later', suspended: true,
        dispatch: { mode: 'existing', topic: work.id, member: ann.id },
        from: { doc: summaryDoc(home) },
        trail: [{ at: now - 10000, what: 'noted', by: 'owner' }],
      },
      // 4. doing + waiting with 404 ghost message (-> waiting preserved, where stripped, seq: 1, assignee backfilled, patrol baseline seeded)
      {
        id: 'plan_ghost', title: 'Ghost wait', state: 'doing', at: work.id,
        waiting: { on: pat.id, why: '等复核', since: now - 7_200_000, where: `chat-${work.id}/msg_ghost_404` },
        from: { doc: summaryDoc(home) },
        trail: [
          { at: now - 10000, what: 'noted', by: 'owner' },
          { at: now - 9000, what: 'started', by: 'owner', assignee: ann.id, where: address.message(work.id, realMsg.id) },
          { at: now - 8000, what: 'waiting', by: ann.id, waitingOn: pat.id, where: `chat-${work.id}/msg_ghost_404` },
        ],
      },
    ],
  };
  const bookPath = join(home.dir, 'plans.json');
  const rawBefore = `${JSON.stringify(initialPlans, null, 2)}\n`;
  writeFileSync(bookPath, rawBefore);

  // 1. Hot-reloading plans runs atomic in-plugin migration with pre-migration backup and live notices cleanup.
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);

  // Verify pre-migration backup exists verbatim.
  const backupsRoot = join(t.home, 'data', 'plans', 'backups');
  const backupDirs = readdirSync(backupsRoot);
  assert.equal(backupDirs.length, 1, 'one timestamped backup directory created');
  assert.equal(readFileSync(join(backupsRoot, backupDirs[0]!, `${home.id}.plans.json`), 'utf8'), rawBefore);

  // Verify legacy `plans.attention` was removed in memory AND stays gone after a subsequent notice write.
  assert.equal(notices.list().some((n) => n.key === 'plans.attention'), false);
  notices.add({ key: 'third.notice', from: { kind: 'system', id: 'test' }, text: '新通知', open: 'third' });
  assert.equal(notices.list().some((n) => n.key === 'plans.attention'), false, 'subsequent notice write must not resurrect plans.attention');
  assert.ok(notices.list().some((n) => n.key === 'other.notice'));

  // Verify migrated plans on disk and through live API (zero plans auto-closed).
  const after = JSON.parse(readFileSync(bookPath, 'utf8')).items as any[];
  assert.equal(after.length, 4, 'zero plans dropped or deleted');
  assert.ok(after.every((p) => p.state !== 'done' && p.state !== 'dropped'), 'zero plans auto-closed');
  assert.ok(after.every((p) => p.suspended === undefined && p.resumeAt === undefined), 'no suspended/resumeAt left');

  const sched = after.find((p) => p.id === 'plan_sched');
  assert.equal(sched.state, 'later');
  assert.equal(sched.when, futureIso);
  assert.deepEqual(sched.dispatch, { mode: 'existing', topic: work.id, member: ann.id });
  assert.equal(sched.assignee, ann.id);

  const indef = after.find((p) => p.id === 'plan_indef');
  assert.equal(indef.state, 'later');
  assert.equal(indef.dispatch, undefined);
  assert.equal(indef.assignee, ann.id);

  const ls = after.find((p) => p.id === 'plan_later_susp');
  assert.equal(ls.state, 'later');
  assert.equal(ls.dispatch, undefined);

  const ghost = after.find((p) => p.id === 'plan_ghost');
  assert.equal(ghost.state, 'doing');
  assert.equal(ghost.assignee, ann.id);
  assert.equal(ghost.waiting.on, pat.id);
  assert.equal(ghost.waiting.why, '等复核');
  assert.equal(ghost.waiting.seq, 1);
  assert.equal(ghost.waiting.where, undefined, '404 ghost waiting.where stripped');
  assert.equal(ghost.waiting.since, now - 7_200_000, 'original waiting.since preserved');

  // Verify live API exposes the restored ghost wait and startup baseline suppresses startup burst cards without patrol.json.
  const listed = (await api(t, 'GET', '/api/plans')).body as any[];
  assert.equal(listed.find((p) => p.id === 'plan_ghost')?.waiting?.why, '等复核');
  assert.equal(existsSync(join(t.home, 'data', 'plans', 'patrol.json')), false, 'patrol.json is removed/never created');
  assert.equal(t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans').length, 0, 'zero startup burst action cards');

  // 2. A second hot-reload finds nothing left to do.
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  assert.equal(readdirSync(backupsRoot).length, 1, 'second reload writes no new backup');
});

test('startup baseline suppresses immediate tier-1 card bursts after deleting patrol.json on stock overdue doing plans', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Migrated Work' });
  const planWork = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Previously active work', doc: summaryDoc(work) })).body;
  const planWait = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Previously waiting', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${planWork.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'POST', `/api/plans/${planWait.id}/start`, { topic: work.id, member: ann.id });
  await idle(t, work.id);
  await api(t, 'PATCH', `/api/plans/${planWait.id}`, { waiting: { on: pat.id, why: '很久前就在等复核' } });

  // Jump clock 2 hours ahead, plant a legacy patrol.json, and reload plans (simulating upgrade/restart switching off patrol.json).
  const now = Date.now() + 7_200_000;
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const patrolDir = join(t.home, 'data', 'plans');
  mkdirSync(patrolDir, { recursive: true });
  writeFileSync(join(patrolDir, 'patrol.json'), JSON.stringify({ version: 1, entries: {} }, null, 2));
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  t.a2a.hold(true);
  assert.equal(existsSync(join(patrolDir, 'patrol.json')), false, 'legacy patrol.json removed on startup');

  const actionCards = () => t.messages.page(work.id, { limit: 50 }).filter((m) =>
    m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'));
  await api(t, 'GET', '/api/plans');
  assert.equal(actionCards().length, 0, 'stock overdue doing plans must NOT burst tier-1 cards on startup');

  // After stallMinutes elapses from the new startup baseline, tier-1 cards fire cleanly.
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  assert.equal(actionCards().length, 2, 'after startup baseline + stallMinutes elapses, both tier-1 cards fire cleanly');
});

test('waiting.check polls read-only op with condition, suppresses owner confirmation card & stall nudges, frees autoStart slot, and auto-closes on match', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1', autoStartPerMember: '1' } });
  const entry = t.host.runtime.get('entry');
  let prState: 'open' | 'merged' | 'closed' = 'open';
  let pollCount = 0;
  const offOp = entry.op({
    name: 'demo.pr_get',
    about: 'Read simulated PR state',
    input: { type: 'object', properties: { subjectKey: { type: 'string' } }, required: ['subjectKey'], additionalProperties: false },
    http: ['GET', '/api/demo/pr'],
    agent: true,
    run: ({ subjectKey }: { subjectKey: string }) => {
      pollCount++;
      return { item: { subjectKey, state: prState, url: 'https://github.com/org/repo/pull/2453' } };
    },
  });
  ctx.after(offOp);

  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'PR Feature' });
  const nextTopic = t.topics.create({ title: 'Follow-up' });

  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Ship PR #2453', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });

  // A downstream plan waiting on `plan` + another ready plan for the same member (autoStartPerMember=1).
  const downstream = (await api(t, 'POST', `/api/topics/${work.id}/plans`, {
    title: 'After PR merged', doc: summaryDoc(work), prerequisites: [plan.id],
    dispatch: { mode: 'existing', topic: nextTopic.id, member: ann.id },
  })).body;
  const siblingReady = (await api(t, 'POST', `/api/topics/${work.id}/plans`, {
    title: 'Sibling task', doc: summaryDoc(work), when: new Date(Date.now() - 1000).toISOString(),
    dispatch: { mode: 'existing', topic: nextTopic.id, member: ann.id },
  })).body;

  // Bind external check as Ann via plan_set tool.
  const bindText = await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: plan.id,
    waiting: {
      check: {
        op: 'demo.pr_get',
        args: { subjectKey: 'pr:org/repo#2453' },
        when: { path: 'item.state', equals: 'merged' },
        failWhen: { path: 'item.state', equals: 'closed' },
        urlPath: 'item.url',
        label: 'PR org/repo#2453',
        everyMinutes: 2,
      },
      why: 'PR #2453 已开，等上游合入后结项',
    },
  });
  assert.match(bindText, /等外部条件（PR org\/repo#2453）/);
  assert.equal(pollCount, 1, 'initial bind runs one validation probe');

  const waitingView = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.equal(waitingView.handler, undefined, 'external wait leaves handler empty (not owner, not member)');
  assert.equal(waitingView.waiting.check.url, 'https://github.com/org/repo/pull/2453');
  assert.deepEqual(waitingView.activity, { kind: 'waiting', reason: 'external', detail: 'PR org/repo#2453' });

  // Zero confirmation cards sent to owner, zero inbox notices.
  const cards = t.messages.page(work.id, { limit: 50 }).filter((m) =>
    m.parts.some((p) => p.type === 'card' && (p.data as Record<string, unknown> | undefined)?.plan === plan.id));
  assert.equal(cards.length, 0, 'external wait must NOT send an owner confirmation card');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === `plans.item:${plan.id}`), false);

  // Even after stallMinutes passes, no stall nudge fires AND siblingReady auto-started because external wait freed the concurrency slot!
  ctx.mock.timers.tick(90_000);
  await Promise.resolve();
  const nudges = t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id));
  assert.equal(nudges.length, 0, 'external wait without until must NOT stall-nudge');
  const siblingNow = (await api(t, 'GET', `/api/plans/${siblingReady.id}`)).body;
  assert.equal(siblingNow.state, 'doing', 'external wait releases assignee autoStartPerMember slot');

  // At 2 minutes, PR is still open -> poll runs and stays doing.
  ctx.mock.timers.tick(30_000);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(pollCount, 2);
  assert.equal((await api(t, 'GET', `/api/plans/${plan.id}`)).body.state, 'doing');

  // Merge PR -> next tick at +2 min auto-closes plan with a quiet receipt and triggers downstream plan!
  prState = 'merged';
  ctx.mock.timers.tick(120_000);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const closed = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.equal(closed.state, 'done');
  assert.equal(closed.waiting, undefined);
  const doneStep = closed.trail.at(-1);
  assert.equal(doneStep.what, 'done');
  assert.ok(doneStep.where?.startsWith(`chat-${work.id}/`));
  assert.match(doneStep.why, /外部条件满足，自动结项/);
  const receiptMsg = t.messages.get(doneStep.where.split('/')[1])!;
  assert.deepEqual(receiptMsg.to, [], 'auto-close receipt is quiet and does not wake anyone');
  assert.match(receiptMsg.content, /https:\/\/github\.com\/org\/repo\/pull\/2453/);

  // Downstream plan becomes ready (and would auto-start once slot is available).
  const downView = (await api(t, 'GET', `/api/plans/${downstream.id}`)).body;
  assert.equal(downView.ready, true);
});

test('waiting.check handles failWhen, onMet=wake, acceptance gate preservation, G1 permissions, and error limits', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  let mode: 'open' | 'closed' | 'merged' | 'transient_err' | 'perm_err' = 'open';
  const offRead = entry.op({
    name: 'demo.check_read',
    about: 'Read external status',
    input: { type: 'object', properties: {}, additionalProperties: false },
    http: ['GET', '/api/demo/check-read'],
    agent: true,
    run: () => {
      if (mode === 'transient_err') throw new Error('network timeout');
      if (mode === 'perm_err') throw new HttpError(403, 'forbidden');
      return { state: mode, url: 'https://example.com/pr/1' };
    },
  });
  const offWrite = entry.op({
    name: 'demo.check_write',
    about: 'Write op',
    input: { type: 'object', properties: {}, additionalProperties: false },
    http: ['POST', '/api/demo/check-write'],
    agent: true,
    run: () => ({ ok: true }),
  });
  const offApprove = entry.op({
    name: 'demo.check_approve',
    about: 'Approve-only read op',
    input: { type: 'object', properties: {}, additionalProperties: false },
    http: ['GET', '/api/demo/check-approve'],
    agent: 'approve',
    run: () => ({ ok: true }),
  });
  ctx.after(() => { offRead(); offWrite(); offApprove(); });

  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'Edge Cases' });
  const mkStarted = async (title: string, extra: Record<string, unknown> = {}) => {
    const p = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title, doc: summaryDoc(work), ...extra })).body;
    await api(t, 'POST', `/api/plans/${p.id}/start`, { topic: work.id, member: ann.id });
    return p.id as string;
  };

  // 1. Validation & G1 security guards.
  const p1 = await mkStarted('Guards');
  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1, waiting: { on: '@me', check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' } }, why: 'both' },
  }), /二选一/);
  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1, waiting: { check: { op: 'demo.check_write', when: { path: 'ok', equals: true } }, why: 'write op' },
  }), /仅支持只读查询操作/);
  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1, waiting: { check: { op: 'demo.check_approve', when: { path: 'ok', equals: true } }, why: 'approve op' },
  }), /不支持成员免审批调用/);

  // 2. Rejects already-met condition at bind time.
  mode = 'merged';
  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1, waiting: { check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' } }, why: 'already merged' },
  }), /当前已满足/);
  mode = 'open';

  // 3. failWhen clears wait and wakes assignee.
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1,
    waiting: {
      check: {
        op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, failWhen: { path: 'state', equals: 'closed' },
        everyMinutes: 1, urlPath: 'url', label: 'PR #1',
      },
      why: '等 PR #1 合入',
    },
  });
  mode = 'closed';
  ctx.mock.timers.tick(60_000);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const p1After = (await api(t, 'GET', `/api/plans/${p1}`)).body;
  assert.equal(p1After.state, 'doing');
  assert.equal(p1After.waiting, undefined);
  assert.match(p1After.trail.at(-1).why, /外部条件未满足/);
  assert.ok(t.messages.page(work.id, { limit: 30 }).some((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(p1)));

  // 4. onMet: "wake" clears wait and wakes assignee without closing.
  mode = 'open';
  const p2 = await mkStarted('Wake on met');
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p2,
    waiting: {
      check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, onMet: 'wake', everyMinutes: 1, label: 'PR #2' },
      why: '合入后需要部署',
    },
  });
  mode = 'merged';
  ctx.mock.timers.tick(60_000);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const p2After = (await api(t, 'GET', `/api/plans/${p2}`)).body;
  assert.equal(p2After.state, 'doing');
  assert.equal(p2After.waiting, undefined);
  assert.match(p2After.trail.at(-1).why, /交回负责人继续推进/);

  // 5. Acceptance gate: blocks onMet=done when unmet at bind time, and never bypasses if invalidated later.
  mode = 'open';
  const p3 = await mkStarted('With acceptance', {
    acceptance: [{ entry: '页面', action: '检查', result: '正常', by: 'self' }],
  });
  assert.match(await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p3,
    waiting: { check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, everyMinutes: 1 }, why: '等合入' },
  }), /未通过的验收项/);
  const accId = (await api(t, 'GET', `/api/plans/${p3}`)).body.acceptance[0].id;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: p3, check: { id: accId, state: 'passed' } });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p3,
    waiting: { check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, everyMinutes: 1 }, why: '等合入' },
  });
  // Invalidate acceptance back to pending before PR merges.
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: p3, check: { id: accId, state: 'pending' } });
  mode = 'merged';
  ctx.mock.timers.tick(60_000);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const p3After = (await api(t, 'GET', `/api/plans/${p3}`)).body;
  assert.equal(p3After.state, 'doing', 'must NOT auto-close when acceptance items are unmet');
  assert.equal(p3After.waiting, undefined);
  assert.match(p3After.trail.at(-1).why, /未通过/);

  // 6. Permanent check error immediately wakes assignee; transient errors retry up to 5 times then wake.
  mode = 'open';
  const p4 = await mkStarted('Perm error');
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p4,
    waiting: { check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, everyMinutes: 1 }, why: '等合入' },
  });
  mode = 'perm_err';
  ctx.mock.timers.tick(60_000);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const p4After = (await api(t, 'GET', `/api/plans/${p4}`)).body;
  assert.equal(p4After.waiting, undefined);
  assert.match(p4After.trail.at(-1).why, /外部条件检查失败/);

  mode = 'open';
  const p5 = await mkStarted('Transient error');
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p5,
    waiting: { check: { op: 'demo.check_read', when: { path: 'state', equals: 'merged' }, everyMinutes: 1 }, why: '等合入' },
  });
  mode = 'transient_err';
  // Failures 1..4 back off by 1, 2, 3, 4 minutes; failure 5 clears wait.
  for (const mins of [1, 1, 2, 3, 4]) {
    ctx.mock.timers.tick(mins * 60_000);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
  const p5After = (await api(t, 'GET', `/api/plans/${p5}`)).body;
  assert.equal(p5After.waiting, undefined);
  assert.match(p5After.trail.at(-1).why, /连续失败 5 次/);
});

test('waiting.check composes with background instances.job_get and reconciles across plans reload', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'Watch Composition' });
  const marker = join(work.dir, 'ready.ok');

  const entry = t.host.runtime.get('entry');
  const { id: jobId } = (await entry.invoke('instances.job_start', {
    watch: true, checkEvery: 60,
    command: `node -e "process.exit(require('node:fs').existsSync(${JSON.stringify(marker)}) ? 0 : 1)"`,
  }, { topicId: work.id, member: t.members.get(ann.id)! })) as { id: string };

  t.a2a.hold(true);
  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Wait for watch job', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });

  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: plan.id,
    waiting: {
      check: {
        op: 'instances.job_get',
        args: { id: jobId },
        when: { path: 'status', equals: 'completed' },
        failWhen: { any: [{ path: 'status', equals: 'failed' }, { path: 'status', equals: 'canceled' }] },
        label: `watch ${jobId}`,
        everyMinutes: 10,
      },
      why: '等外部探测命令成功',
    },
  });

  // Complete the watch job while plans is reloaded (simulating restart/reload reconciliation).
  writeFileSync(marker, 'ok');
  await api(t, 'POST', `/api/jobs/${jobId}/stop`, {});
  await new Promise((r) => setTimeout(r, 150));

  // Reload plans: migration must preserve waiting.check intact, and 2s reconcile timer sees status === 'canceled' -> wakes assignee!
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  const immediatelyAfterReload = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.equal(immediatelyAfterReload.waiting?.check?.op, 'instances.job_get', 'reload migration preserves waiting.check');

  await new Promise((r) => setTimeout(r, 2300));
  const reconciled = (await api(t, 'GET', `/api/plans/${plan.id}`)).body;
  assert.equal(reconciled.state, 'doing');
  assert.equal(reconciled.waiting, undefined, 'reconcile clears wait when job canceled during reload');
  assert.match(reconciled.trail.at(-1).why, /外部条件未满足/);
});

test('mid-task owner check-in ("出了一版请看看") emits no confirm card, keeps handler on assignee, stays calm while choice card is pending, and never nudges assignee', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: '形象与物理动作' });
  const p1 = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: '形象与物理动作第一版', doc: summaryDoc(work) })).body.id as string;
  const p2 = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: '纯文字中途确认', doc: summaryDoc(work) })).body.id as string;
  await api(t, 'POST', `/api/plans/${p1}/start`, { topic: work.id, member: ann.id });
  await api(t, 'POST', `/api/plans/${p2}/start`, { topic: work.id, member: ann.id });

  // Scenario 1: Ann sends a choice card ("做好一版请看看") and binds waiting.where to it.
  await tool(t, work.id, ann.id, 'hostlet', 'ask_choice', {
    title: '第一版动作预览效果如何？',
    options: [{ label: '方向 OK，继续细化' }, { label: '调整物理参数' }],
  });
  const choiceMsg = t.messages.page(work.id, { limit: 20 }).find((m) => m.parts.some((p) => p.type === 'card'))!;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p1, where: choiceMsg.id, waiting: { on: '@me', why: '出了一版效果请看看方向是否合适' },
  });

  // Scenario 2: Ann sets a plain-text mid-task wait on owner without accept: true and without a card.
  await tool(t, work.id, ann.id, 'plans', 'plan_set', {
    id: p2, waiting: { on: '@me', why: '先看看这版文案风格' },
  });

  await Promise.resolve();
  const planCards = () => t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card'));
  assert.equal(planCards().length, 0, 'neither mid-task owner wait emits a confirmation card');

  const initial = (await api(t, 'GET', '/api/plans')).body as Array<{ id: string; handler?: string; assignee?: string; jump: { kind: string; url: string }; activity?: { kind: string; reason: string } }>;
  const r1 = initial.find((p) => p.id === p1)!;
  const r2 = initial.find((p) => p.id === p2)!;
  assert.equal(r1.handler, ann.id, 'handler stays assignee for mid-task choice-card wait');
  assert.deepEqual(r1.jump, { kind: 'card', url: address.message(work.id, choiceMsg.id) });
  assert.equal(r2.handler, ann.id, 'handler stays assignee for plain-text mid-task wait');

  // Advance past stallMinutes (35m): neither plan nudges Ann, p1 stays waiting (not stalled, no duplicate card),
  // while plain-text p2 emits a tier 4 owner-wait intervention card (NOT an acceptance/confirm card, and no legacy notice).
  ctx.mock.timers.tick(35 * 60_000);
  const afterStall = (await api(t, 'GET', '/api/plans')).body as typeof initial;
  const r1After = afterStall.find((p) => p.id === p1)!;
  const r2After = afterStall.find((p) => p.id === p2)!;
  assert.deepEqual(r1After.activity, { kind: 'waiting', reason: 'declared' }, 'bound choice card stays calm rather than flipping to stalled');
  assert.equal(r1After.handler, ann.id);
  assert.equal(r2After.handler, ann.id);
  const confirmCards = () => t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-acceptance'));
  const actionCards = () => t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-action'));
  assert.equal(confirmCards().length, 0, 'still zero confirmation cards after stallMinutes');
  const nudgesToAnn = t.messages.page(work.id, { limit: 50 }).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id));
  assert.equal(nudgesToAnn.length, 0, 'mid-task owner waits never nudge assignee');
  assert.equal(actionCards().some((m) => m.parts[0]?.type === 'card' && m.parts[0].data?.plan === p1), false, 'bound choice card suppresses duplicate action card');
  assert.equal(actionCards().some((m) => m.parts[0]?.type === 'card' && m.parts[0].data?.plan === p2 && m.parts[0].data?.kind === 'owner-wait'), true, 'plain-text owner wait without card emits owner-wait intervention card');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key?.startsWith('plans.item:')), false, 'no legacy plans.item notices created');

  // Answering the choice card clears p1 waiting, keeps state doing, and wakes Ann.
  const choicePart = choiceMsg.parts.find((p) => p.type === 'card')!;
  assert.ok(choicePart.type === 'card' && choicePart.options?.[0]);
  assert.equal((await api(t, 'POST', `/api/cards/${choiceMsg.id}/answer`, { rev: choicePart.rev, picked: [choicePart.options[0].id] })).status, 200);
  await until(() => !kept(t, work.id).find((p) => p.id === p1)?.waiting, 'choice answer clears mid-task wait');
  assert.equal(kept(t, work.id).find((p) => p.id === p1)?.state, 'doing');
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(p1)));
});

test('waiting.accept validation rejects non-owner, external checks, and pending choice cards, and accepts explicit closeout confirmation', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Accept Validation' });
  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Validate accept flag', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });

  // 1. Rejects accept: true on non-owner member.
  const nonOwner = await api(t, 'PATCH', `/api/plans/${plan.id}`, { waiting: { on: pat.id, accept: true, why: '请复核' } });
  assert.equal(nonOwner.status, 400);
  assert.match(String(nonOwner.body.error), /机主/);

  // 2. Rejects accept: true combined with waiting.check.
  const withCheck = await api(t, 'PATCH', `/api/plans/${plan.id}`, {
    waiting: { accept: true, check: { op: 'plans.list', when: { path: 'length', equals: 99 } }, why: 'bad' },
  });
  assert.equal(withCheck.status, 400);
  assert.match(String(withCheck.body.error), /accept/);

  // 3. Rejects accept: true when where points to a pending choice card.
  await tool(t, work.id, ann.id, 'hostlet', 'ask_choice', { title: '先选方案', options: [{ label: 'A' }, { label: 'B' }] });
  const choice = t.messages.page(work.id, { limit: 20 }).find((m) => m.parts.some((p) => p.type === 'card'))!;
  const withCard = await api(t, 'PATCH', `/api/plans/${plan.id}`, {
    where: choice.id, waiting: { on: 'owner', accept: true, why: '顺便结项' },
  });
  assert.equal(withCard.status, 400);
  assert.match(String(withCard.body.error), /待答提问卡/);

  // 4. Upgrading a mid-task owner wait to accept: true (same why) transitions handler to owner and emits the confirm card.
  assert.equal((await api(t, 'PATCH', `/api/plans/${plan.id}`, { waiting: { on: 'owner', why: '全部完成请确认' } })).status, 200);
  assert.equal((await api(t, 'GET', `/api/plans/${plan.id}`)).body.handler, ann.id);
  const upgraded = await api(t, 'PATCH', `/api/plans/${plan.id}`, { waiting: { on: 'owner', accept: true, why: '全部完成请确认' } });
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.body.handler, 'owner');
  assert.equal(upgraded.body.waiting.accept, true);
  await until(() => t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.parts.some((p) => p.type === 'card' && p.state === 'pending')),
    'upgraded accept: true emits confirmation card');
});

test('legacy pending confirmation card without waiting.accept is auto-closed on plans reload, clears waiting, and wakes assignee while structured owner acceptance card survives', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const work = t.topics.create({ title: 'Legacy Confirm Cleanup' });
  const cards = t.host.runtime.get('cards');

  // Plan 1: create with accept: true so a real pending confirm card is issued, then strip `accept` on disk to simulate a pre-upgrade legacy confirm card.
  const legacyId = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: '旧规则中途确认卡', doc: summaryDoc(work) })).body.id as string;
  await api(t, 'POST', `/api/plans/${legacyId}/start`, { topic: work.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${legacyId}`, { waiting: { on: 'owner', accept: true, why: '做好一版请看看' } });
  const pendingConfirmOf = (planId: string) => cards.pending({ topicId: work.id }).find((m) =>
    m.parts.some((p) => p.type === 'card' && p.kind === 'approval.plan-acceptance' && (p.data as { plan?: string })?.plan === planId));
  await until(() => !!pendingConfirmOf(legacyId), 'initial confirm card created');
  const legacyCardId = pendingConfirmOf(legacyId)!.id;

  // Plan 2: structured owner-only acceptance card (no `accept: true` needed) must survive reload untouched.
  const structuredId = (await api(t, 'POST', `/api/topics/${work.id}/plans`, {
    title: '结构化机主验收项', doc: summaryDoc(work),
    acceptance: [{ entry: 'console', action: 'check', result: 'ok', by: 'owner' }],
  })).body.id as string;
  await api(t, 'POST', `/api/plans/${structuredId}/start`, { topic: work.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${structuredId}`, { waiting: { on: 'owner', why: '请按项验收' } });
  await until(() => !!pendingConfirmOf(structuredId), 'structured acceptance card created');
  const structuredCardId = pendingConfirmOf(structuredId)!.id;

  // Strip `waiting.accept` on disk for legacyId to simulate a legacy pre-upgrade plans.json book.
  const bookPath = join(work.dir, 'plans.json');
  const raw = JSON.parse(readFileSync(bookPath, 'utf8')) as { items: Plan[] };
  const legacyPlan = raw.items.find((p) => p.id === legacyId)!;
  assert.ok(legacyPlan.waiting && 'on' in legacyPlan.waiting && typeof legacyPlan.waiting.on === 'string');
  delete legacyPlan.waiting.accept;
  writeFileSync(bookPath, JSON.stringify(raw, null, 2));

  // Reload plans: legacy confirm card auto-closes, clears waiting, appends continued, wakes Ann; structured card stays pending!
  assert.equal((await api(t, 'POST', '/api/plugins/plans/reload', {})).status, 200);
  await until(() => {
    const part = cards.get(legacyCardId)?.parts.find((p) => p.type === 'card');
    return part?.type === 'card' && part.state === 'closed';
  }, 'legacy confirm card auto-closed on reload');

  const afterLegacy = (await api(t, 'GET', `/api/plans/${legacyId}`)).body;
  assert.equal(afterLegacy.state, 'doing');
  assert.equal(afterLegacy.waiting, undefined, 'legacy confirm cleanup clears waiting so it does not linger in owner bucket');
  assert.equal(afterLegacy.handler, ann.id);
  assert.equal(afterLegacy.trail.at(-1).what, 'continued');
  assert.equal(afterLegacy.trail.at(-1).where, address.message(work.id, legacyCardId));
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(legacyId)),
    'legacy confirm cleanup wakes assignee');

  const structuredPart = cards.get(structuredCardId)?.parts.find((p) => p.type === 'card');
  assert.ok(structuredPart?.type === 'card' && structuredPart.state === 'pending', 'structured owner acceptance card remains pending');
  const afterStructured = (await api(t, 'GET', `/api/plans/${structuredId}`)).body;
  assert.equal(afterStructured.handler, 'owner');
  assert.equal(afterStructured.waiting?.on, 'owner');
});

test('plans push sends the open plans GET /api/plans?summary=true lists, row by row, without whole-board replace or legacy signals', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = t.topics.create({ title: '父主题' });
  const child = t.topics.create({ title: '子主题', parentId: parent.id });
  const emptyTopic = t.topics.create({ title: '无规划主题' });
  const srcMsg = t.messages.publish({ topicId: child.id, from: { kind: 'member', id: ann.id }, content: '原始需求消息' });

  type PlanPush = { op: 'replace' | 'upsert' | 'remove'; items?: Record<string, unknown>[]; ids?: string[] };
  const pushes: PlanPush[] = [];
  const legacy: string[] = [];
  ctx.after(t.watchPush('plans', (event) => pushes.push(JSON.parse(JSON.stringify(event)) as PlanPush)));
  ctx.after(t.watchPush('plans.changed', () => legacy.push('plans.changed')));
  ctx.after(t.watchPush('plans.progress', () => legacy.push('plans.progress')));
  const summaryRows = async () => (await api(t, 'GET', '/api/plans?summary=true')).body as Record<string, unknown>[];
  const drain = () => pushes.splice(0, pushes.length);

  // Creating preId pushes its summary row (upsert once baseline is already synced, or replace on first sync) matching GET /api/plans?summary=true.
  const preId = (await api(t, 'POST', `/api/topics/${child.id}/plans`, { title: '前置任务', message: srcMsg.id })).body.id as string;
  await until(() => pushes.some((p) => (p.op === 'upsert' || p.op === 'replace') && p.items?.some((item) => item.id === preId)), 'preId pushed');
  const firstPush = drain().findLast((p) => p.op === 'upsert' || p.op === 'replace')!;
  assert.deepEqual(firstPush.items, (await summaryRows()).filter((r) => r.id === preId));

  const depId = (await api(t, 'POST', `/api/topics/${parent.id}/plans`, {
    title: '后置任务', doc: summaryDoc(parent), prerequisites: [preId],
  })).body.id as string;
  await until(() => pushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === depId)), 'depId upsert');
  const depPush = drain();
  assert.equal(depPush.some((p) => p.op === 'replace'), false, 'subsequent sync uses upsert, never replace');
  assert.deepEqual(depPush.flatMap((p) => p.items ?? []).map((item) => item.id), [depId], 'only newly added plan is upserted');

  // Completing a prerequisite takes it off the board and pushes the dependent plan whose ready flag and named title flipped.
  assert.deepEqual((await summaryRows()).find((r) => r.id === depId)!.linked, [{ id: preId, title: '前置任务', state: 'later' }]);
  assert.equal((await api(t, 'PATCH', `/api/plans/${preId}`, { state: 'done', why: '完成前置' })).status, 200);
  await until(() => pushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === depId && item.ready === true)),
    'completing prerequisite pushes ready dependent plan');
  const doneBatch = drain();
  assert.deepEqual(doneBatch.flatMap((p) => p.ids ?? []), [preId]);
  assert.ok(doneBatch.every((p) => p.op !== 'replace' && !p.items?.some((item) => item.id === preId)), 'a closed plan is not pushed');
  const [dependent] = await summaryRows();
  assert.deepEqual(dependent!.linked, [{ id: preId, title: '前置任务', state: 'done' }]);
  assert.deepEqual(doneBatch.flatMap((p) => p.items ?? []).findLast((item) => item.id === depId), dependent);

  // What happens to a closed plan is pushed only as far as an open one shows it; reopened, it is on the board again.
  assert.equal((await api(t, 'PATCH', `/api/plans/${preId}`, { why: '补一句' , state: 'done' })).status, 200);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(drain(), []);
  assert.equal((await api(t, 'PATCH', `/api/plans/${preId}`, { title: '前置任务（改名）' })).status, 200);
  await until(() => pushes.some((p) => p.op === 'upsert'), 'the plan that names it follows its title');
  assert.deepEqual(drain().flatMap((p) => p.items ?? []).map((item) => [item.id, (item.linked as { title: string }[])[0]!.title]), [[depId, '前置任务（改名）']]);
  assert.equal((await api(t, 'PATCH', `/api/plans/${preId}`, { state: 'later' })).status, 200);
  await until(() => pushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === preId)), 'a reopened plan comes back');
  drain();

  // Rows name topics by id: renaming a topic, with or without plans, pushes no plan rows.
  t.topics.update(emptyTopic.id, { title: '无规划主题改名' });
  t.topics.update(parent.id, { title: '父主题改名' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(drain(), [], 'renaming topics emits zero plan pushes');

  // Deleting a plan's source message pushes an upsert with sourceDeleted: true.
  assert.equal((await api(t, 'DELETE', `/api/messages/${srcMsg.id}`)).status, 200);
  await until(() => pushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === preId && item.sourceDeleted === true)),
    'deleting source message pushes updated plan row');
  drain();

  // Trashing child removes preId; restoring child upserts preId back (never whole-board replace).
  t.topics.remove(child.id);
  await until(() => pushes.some((p) => p.op === 'remove' && p.ids?.includes(preId)), 'trashing home topic removes its plans');
  drain();

  t.topics.restore(child.id);
  await until(() => pushes.some((p) => p.op === 'upsert' && p.items?.some((item) => item.id === preId)), 'restoring home topic upserts its plans');
  const restoreBatch = drain();
  assert.equal(restoreBatch.some((p) => p.op === 'replace'), false, 'never pushes whole-board replace');
  assert.deepEqual(legacy, [], 'no legacy plans.changed or plans.progress sent to consoles');
});

test('plan nudges and escalations include original floor, verifiable state, latest visible receipt and recheck prompt while keeping restricted floors isolated', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-19T06:00:00Z') });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const home = t.topics.create({ title: '催办上下文归属' });
  const work = t.topics.create({ title: '催办上下文承接' });
  const plansMsgs = () => t.messages.page(work.id, { limit: 100 }).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划'));

  // 1) Still pending + processing-window closeout (#432 scenario): waiting.where omitted, teammate replied in handoff floor.
  const noted = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '跨系列复核任务', doc: summaryDoc(home) })).body;
  const started = (await api(t, 'POST', `/api/plans/${noted.id}/start`, { topic: work.id, member: ann.id })).body;
  const startWhere = started.trail.findLast((s: { what: string; where?: string }) => s.what === 'started')?.where as string;
  const startMsgId = startWhere.split('/')[1]!;

  // Ann declares waiting on Pat without `where`, then a teammate posts a public progress receipt in the handoff floor,
  // plus a failed empty reply and a restricted reply (both must NOT appear in a public nudge).
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: noted.id, waiting: { on: '@pat', why: '待跨系列复核合入 416c78e 并热载 prompt' } });
  const publicReceipt = t.messages.publish({
    topicId: work.id, replyTo: startMsgId, from: { kind: 'member', id: bob.id },
    content: '已跑完门禁准备合入 416c78e',
  });
  const failedReply = t.messages.openReply({ topicId: work.id, memberId: bob.id, replyTo: startMsgId, turnId: 'turn_bob_fail' });
  t.messages.closeReply(failedReply.id, { content: '失败输出不应做回执', parts: [], status: 'failed', reason: 'rate limit' });
  const secretReply = t.messages.publish({
    topicId: work.id, replyTo: startMsgId, from: { kind: 'member', id: pat.id },
    visibility: ['owner', pat.id], content: 'SECRET-FLOOR-REPLY 绝不能进公开催办',
  });

  // Stall timer ticks while plan is still doing -> Tier 1 nudge fires normally (does not auto-settle).
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${noted.id}`);
  const nudge1 = plansMsgs().find((m) => m.to.includes(pat.id) && m.content.includes(noted.id));
  assert.ok(nudge1, 'Tier 1 nudge is sent while plan is still doing');
  assert.match(nudge1.content, /待跨系列复核合入 416c78e 并热载 prompt/, 'preserves original waiting reason');
  assert.match(nudge1.content, new RegExp(`原楼：#${startWhere}`), 'links original handoff floor when waiting.where is omitted');
  assert.match(nudge1.content, /当前状态：在做（最近经过：Ann 声明等待）/, 'includes verifiable current status and latest trail step');
  assert.match(nudge1.content, new RegExp(`最近可见回执：#chat-${work.id}/${publicReceipt.id}（Bob：「已跑完门禁准备合入 416c78e」）`), 'includes latest visible receipt');
  assert.match(nudge1.content, new RegExp(`plans\\.get（id: "${noted.id}"）`), 'prompts recipient to verify current state before acting');
  assert.equal(nudge1.content.includes('SECRET-FLOOR-REPLY'), false, 'never leaks restricted reply into public nudge');
  assert.equal(nudge1.content.includes(secretReply.id), false, 'never leaks restricted reply id into public nudge');

  // Plan completes right after nudge was sent (processing-window completion): member rechecking plans.get immediately sees `done`.
  const doneReceipt = t.messages.publish({
    topicId: work.id, replyTo: startMsgId, from: { kind: 'member', id: bob.id },
    content: '已合入 416c78e 并热载 prompt 生效',
  });
  assert.equal((await api(t, 'PATCH', `/api/plans/${noted.id}`, { state: 'done', where: doneReceipt.id })).status, 200);
  const rechecked = JSON.parse(await invoke(t, work.id, pat.id, 'plans.get', { id: noted.id }));
  assert.equal(rechecked.state, 'done', 'member following recheck prompt immediately sees closed state');

  // 2) Already done BEFORE stall timer fires -> zero stale nudge emitted.
  const notedDone = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '发出前已完成', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${notedDone.id}/start`, { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: notedDone.id, waiting: { on: '@pat', why: '原等待原因' } });
  assert.equal((await api(t, 'PATCH', `/api/plans/${notedDone.id}`, { state: 'done' })).status, 200);
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${notedDone.id}`);
  assert.equal(plansMsgs().filter((m) => m.content.includes(notedDone.id)).length, 0, 'already-done plan emits zero stale nudges');

  // 3) Restricted waiting origin & restricted floor isolation across Tier 1 (restricted) and Tier 2 (wider escalation).
  const privMsg = t.messages.publish({
    topicId: work.id, from: { kind: 'member', id: 'owner' },
    visibility: ['owner', pat.id], content: 'PRIVATE-WAIT-ORIGIN 仅 Pat 与机主可见',
  });
  const privReply = t.messages.publish({
    topicId: work.id, replyTo: privMsg.id, from: { kind: 'member', id: pat.id },
    visibility: ['owner', pat.id], content: 'PRIVATE-RECEIPT 仅 Pat 与机主可见回执',
  });
  const notedPriv = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '受限等待对照', doc: summaryDoc(home) })).body;
  const startedPriv = (await api(t, 'POST', `/api/plans/${notedPriv.id}/start`, { topic: work.id, member: ann.id })).body;
  const startedPrivWhere = startedPriv.trail.findLast((s: { what: string; where?: string }) => s.what === 'started')?.where as string;
  // Owner sets waiting anchored at privMsg (visibility ['owner', pat.id]).
  assert.equal((await api(t, 'PATCH', `/api/plans/${notedPriv.id}`, {
    waiting: { on: pat.id, why: 'SECRET-WAIT-WHY 受限待办原因' },
    where: privMsg.id,
  })).status, 200);

  // Tier 1 to Pat: delivered inside the restricted floor with restricted visibility ['owner', pat.id].
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${notedPriv.id}`);
  const patMsgs = t.messages.forMember(pat.id).page(work.id, { limit: 100 }).filter((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.content.includes(notedPriv.id));
  assert.equal(patMsgs.length, 1);
  assert.deepEqual(patMsgs[0]!.visibility, ['owner', pat.id]);
  assert.match(patMsgs[0]!.content, /SECRET-WAIT-WHY/);
  assert.match(patMsgs[0]!.content, new RegExp(`\\[原交办\\]\\(#chat-${work.id}/${privMsg.id}\\)`));
  assert.match(patMsgs[0]!.content, new RegExp(`最近可见回执：#chat-${work.id}/${privReply.id}`));

  // Tier 2 escalation to Ann (NOT in ['owner', pat.id]): posted publicly in work, MUST redact restricted why/floor/receipt!
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${notedPriv.id}`);
  const annEsc = t.messages.forMember(ann.id).page(work.id, { limit: 100 }).find((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(notedPriv.id));
  assert.ok(annEsc, 'Tier 2 escalation reaches assignee Ann');
  assert.match(annEsc.content, /存在受限可见的等待交办/);
  assert.match(annEsc.content, new RegExp(`原楼：#${startedPrivWhere}`), 'still links public handoff floor when safe');
  assert.match(annEsc.content, /当前状态：在做（最近经过：.*声明等待）/);
  assert.equal(annEsc.content.includes('SECRET-WAIT-WHY'), false, 'redacts restricted waiting reason from Tier 2');
  assert.equal(annEsc.content.includes('PRIVATE-RECEIPT'), false, 'never exposes restricted receipt to Tier 2');
  assert.equal(annEsc.content.includes(privMsg.id), false, 'never exposes restricted waiting message id to Tier 2');
  assert.equal(annEsc.content.includes(privReply.id), false, 'never exposes restricted reply id to Tier 2');

  // 3b) Members-only topic waiting origin: when escalated to a wider public topic for Ann (outside Room), Room's floor & reply never leak!
  const room = t.topics.create({ title: '仅 Pat 可见私密评审室' });
  t.topics.update(room.id, { members: [pat.id] });
  const roomMsg = t.messages.publish({
    topicId: room.id, from: { kind: 'member', id: 'owner' },
    content: 'ROOM-ORIGIN 私密评审室原交办',
  });
  const roomReply = t.messages.publish({
    topicId: room.id, replyTo: roomMsg.id, from: { kind: 'member', id: pat.id },
    content: 'ROOM-SECRET-RECEIPT 私密评审室回执',
  });
  const notedRoom = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '私密房间等待对照', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${notedRoom.id}/start`, { topic: work.id, member: ann.id });
  assert.equal((await api(t, 'PATCH', `/api/plans/${notedRoom.id}`, {
    waiting: { on: pat.id, why: 'ROOM-WAIT-WHY 私密等待理由' },
    where: roomMsg.id,
  })).status, 200);
  ctx.mock.timers.tick(60_000); // Tier 1 -> Pat in Room
  await api(t, 'GET', `/api/plans/${notedRoom.id}`);
  ctx.mock.timers.tick(60_000); // Tier 2 -> Ann in public work
  await api(t, 'GET', `/api/plans/${notedRoom.id}`);
  const annRoomEsc = t.messages.forMember(ann.id).page(work.id, { limit: 100 }).find((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(notedRoom.id));
  assert.ok(annRoomEsc, 'Tier 2 escalation reaches Ann in public work');
  assert.equal(annRoomEsc.content.includes(room.id), false, 'never exposes restricted-room topic id');
  assert.equal(annRoomEsc.content.includes(roomMsg.id), false, 'never exposes restricted-room floor message id');
  assert.equal(annRoomEsc.content.includes(roomReply.id), false, 'never exposes restricted-room reply id');
  assert.equal(annRoomEsc.content.includes('ROOM-SECRET-RECEIPT'), false, 'never exposes restricted-room receipt text');
  assert.equal(annRoomEsc.content.includes('ROOM-WAIT-WHY'), false, 'never exposes restricted-room wait reason');

  // 3c) Assignee CAN see restricted waiting origin (`['owner', ann, pat]`), but Tier 2 escalation posts publicly in `work`
  // where third-party Bob also reads: Tier 2 body, links & excerpts must still redact `waiting.why` and origin id.
  const sharedPrivReq = t.messages.publish({
    topicId: work.id, from: { kind: 'member', id: ann.id },
    visibility: ['owner', ann.id, pat.id], content: 'SHARED-PRIV-REQ 仅 Ann/Pat/机主可见',
  });
  const notedSharedPriv = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '负责人可见但升级受众更宽', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${notedSharedPriv.id}/start`, { topic: work.id, member: ann.id });
  assert.equal((await api(t, 'PATCH', `/api/plans/${notedSharedPriv.id}`, {
    waiting: { on: pat.id, why: 'SHARED-PRIV-WHY 绝不能进公开升级正文' },
    where: sharedPrivReq.id,
  })).status, 200);
  ctx.mock.timers.tick(60_000); // Tier 1 -> Pat inside restricted visibility ['owner', ann, pat]
  await api(t, 'GET', `/api/plans/${notedSharedPriv.id}`);
  const patSharedNudge = t.messages.forMember(pat.id).page(work.id, { limit: 100 }).find((m) => m.from.id === 'plans' && m.to.includes(pat.id) && m.content.includes(notedSharedPriv.id));
  assert.ok(patSharedNudge && patSharedNudge.content.includes('SHARED-PRIV-WHY'), 'Tier 1 restricted nudge preserves wait reason');
  ctx.mock.timers.tick(60_000); // Tier 2 -> Ann posted publicly in work
  await api(t, 'GET', `/api/plans/${notedSharedPriv.id}`);
  const bobSeesAnnEsc = t.messages.forMember(bob.id).page(work.id, { limit: 100 }).find((m) => m.from.id === 'plans' && !m.content.startsWith('开始做一条规划') && m.to.includes(ann.id) && m.content.includes(notedSharedPriv.id));
  assert.ok(bobSeesAnnEsc, 'public Tier 2 escalation is delivered in work');
  assert.match(bobSeesAnnEsc.content, /存在受限可见的等待交办/);
  assert.equal(bobSeesAnnEsc.content.includes('SHARED-PRIV-WHY'), false, 'Tier 2 body redacts wait reason when delivery place is wider than origin');
  assert.equal(bobSeesAnnEsc.content.includes(sharedPrivReq.id), false, 'Tier 2 never exposes restricted origin id to third-party audience');

  // 3d) Backward floor pagination: when >50 newer replies in the floor are audience-restricted, public nudge still finds earlier public receipt.
  const notedPaged = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '跨页查找公开回执', doc: summaryDoc(home) })).body;
  const startedPaged = (await api(t, 'POST', `/api/plans/${notedPaged.id}/start`, { topic: work.id, member: ann.id })).body;
  const pagedRootId = startedPaged.trail.findLast((s: { what: string; where?: string }) => s.what === 'started')?.where.split('/')[1]!;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: notedPaged.id, waiting: { on: '@pat', why: '跨页等待原因' } });
  const earlierPublicProgress = t.messages.publish({
    topicId: work.id, replyTo: pagedRootId, from: { kind: 'member', id: ann.id },
    content: '跨页前的公开进展回执 EARLIER-PUBLIC-RECEIPT',
  });
  for (let i = 0; i < 55; i++) {
    t.messages.publish({
      topicId: work.id, replyTo: pagedRootId, from: { kind: 'member', id: ann.id },
      visibility: ['owner', ann.id, pat.id], content: `受限过程记录 ${i}`,
    });
  }
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${notedPaged.id}`);
  const pagedNudge = t.messages.forMember(bob.id).page(work.id, { limit: 200 }).find((m) => m.from.id === 'plans' && m.to.includes(pat.id) && m.content.includes(notedPaged.id));
  assert.ok(pagedNudge, 'public nudge is sent for paged floor');
  assert.match(pagedNudge.content, new RegExp(`最近可见回执：#chat-${work.id}/${earlierPublicProgress.id}`), 'pages backward past >50 restricted replies to find earlier public receipt');
  assert.equal(pagedNudge.content.includes('受限过程记录'), false, 'never leaks restricted replies from newer page');

  // 4) English i18n check: no hardcoded Chinese in nudge context when host lang is 'en'.
  assert.equal((await api(t, 'PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': 'en' } })).status, 200);
  const notedEn = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'English Nudge Check', doc: summaryDoc(home) })).body;
  const startedEn = (await api(t, 'POST', `/api/plans/${notedEn.id}/start`, { topic: work.id, member: ann.id })).body;
  const enStartWhere = startedEn.trail.findLast((s: { what: string; where?: string }) => s.what === 'started')?.where as string;
  const enStartId = enStartWhere.split('/')[1]!;
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: notedEn.id, waiting: { on: '@pat', why: 'Review PR #42' } });
  const enReceipt = t.messages.publish({
    topicId: work.id, replyTo: enStartId, from: { kind: 'member', id: bob.id },
    content: 'CI passed on PR #42',
  });
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', `/api/plans/${notedEn.id}`);
  const nudgeEn = plansMsgs().find((m) => m.to.includes(pat.id) && m.content.includes(notedEn.id));
  assert.ok(nudgeEn, 'English action card is sent');
  const enCard = nudgeEn.parts[0]!;
  assert.ok(enCard.type === 'card' && enCard.kind === 'approval.plan-action');
  assert.match(enCard.body!, /Please follow up on #plans\//);
  assert.match(enCard.body!, /Review PR #42/);
  assert.match(enCard.body!, new RegExp(`Original thread: #${enStartWhere}`));
  assert.match(enCard.body!, /Current status: In progress \(latest trail: Ann declared waiting\)/);
  assert.match(enCard.body!, new RegExp(`Latest visible receipt: #chat-${work.id}/${enReceipt.id} \\(Bob: "CI passed on PR #42"\\)`));
  assert.match(enCard.body!, new RegExp(`Before acting, check plans\\.get \\(id: "${notedEn.id}"\\)`));
  assert.equal(/[\u4e00-\u9fff]/.test([enCard.title, enCard.body ?? '', ...(enCard.options ?? []).map((o) => o.label + (o.detail ?? ''))].join('\n')), false, 'English action card contains no hardcoded Chinese');
});

test('cross-topic plan handoffs and external wait declarations remind the caller to wrap up without polling', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const review = t.topics.create({ title: '审查主题' });
  const impl = t.topics.create({ title: '实施主题' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });

  // 1) plan_note staying in the same topic has no cross-topic polling reminder.
  const localNote = await tool(t, review.id, ann.id, 'plans', 'plan_note', {
    title: '本主题自建自做', state: 'doing', doc: summaryDoc(review),
  });
  assert.doesNotMatch(localNote, /已在目标主题触发新回合/);
  const planId = /plan_\w+/.exec(localNote)![0];

  // 2) plan_set(at) handing a doing plan to another topic (including to self) appends the anti-polling reminder.
  const selfHandoff = await tool(t, review.id, ann.id, 'plans', 'plan_set', {
    id: planId, at: impl.id, member: '@ann',
  });
  assert.match(selfHandoff, /已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。/);
  await until(() => t.a2a.live(impl.id).length === 0 && t.history(impl.id).some((line) => line.startsWith('ann: ')), 'ann turn in impl');

  // 3) Metadata-only plan_set from another topic does not claim a new turn was triggered.
  const metaOnly = await tool(t, review.id, ann.id, 'plans', 'plan_set', {
    id: planId, description: '补充一段描述',
  });
  assert.doesNotMatch(metaOnly, /已在目标主题触发新回合/);

  // 4) plan_set(at, member) handing to another member across topics appends the reminder.
  const peerHandoff = await tool(t, impl.id, ann.id, 'plans', 'plan_set', {
    id: planId, at: review.id, member: '@pat',
  });
  assert.match(peerHandoff, /已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。/);
  await until(() => t.a2a.live(review.id).length === 0 && t.history(review.id).some((line) => line.startsWith('pat: ')), 'pat turn in review');

  // 5) plan_note(state: 'doing', at: otherTopic) also appends the reminder.
  const remoteNote = await tool(t, review.id, ann.id, 'plans', 'plan_note', {
    title: '直接跨题开工', state: 'doing', at: impl.id, doc: summaryDoc(review),
  });
  assert.match(remoteNote, /已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。/);
  await until(() => t.a2a.live(impl.id).length === 0, 'remote note handoff settled');

  // 6) plan_set(waiting: { check }) appends the waiting wrap-up reminder.
  const { id: watchJob } = await t.host.runtime.get('entry').invoke('instances.job_start', {
    topicId: review.id, memberId: pat.id, watch: true, checkEvery: 60, command: 'exit 1',
  }) as { id: string };
  await until(() => t.host.runtime.get('background').get(watchJob)?.child === undefined, 'watch probe settled');
  const waitText = await tool(t, review.id, pat.id, 'plans', 'plan_set', {
    id: planId,
    waiting: {
      check: {
        op: 'instances.job_get',
        args: { id: watchJob },
        when: { path: 'status', equals: 'completed' },
        onMet: 'wake',
      },
      why: '等待外部任务结束',
    },
  });
  assert.match(waitText, /已登记等待，本轮请直接收尾，勿重复轮询。/);
  await t.host.runtime.get('entry').invoke('instances.job_stop', { id: watchJob });
});

test('member action card caps consecutive "continue" clicks at 2 per roundKey, never wakes upstream on continue, and escalates on 3rd stall', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const work = t.topics.create({ title: 'Continue Cap' });
  const cards = t.host.runtime.get('cards');

  const plan = (await api(t, 'POST', `/api/topics/${work.id}/plans`, { title: 'Cap continue clicks', doc: summaryDoc(work) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: plan.id, waiting: { on: '@pat', why: '需要复核' } });

  const pendingAction = () => cards.pending({ topicId: work.id }).find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === plan.id;
  });

  // 1st stall -> Tier 1 card to Pat. Pat clicks "continue" (1/2) -> refreshes clock, does NOT wake Ann.
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  const c1 = pendingAction()!;
  assert.ok(c1 && c1.parts[0]?.type === 'card' && c1.parts[0].data?.tier === 1);
  assert.deepEqual(c1.parts[0].to, [pat.id]);
  cards.answer(c1.id, pat.id, { rev: 0, approved: true, picked: ['continue'] });
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  const c1After = t.messages.get(c1.id)!.parts[0];
  assert.ok(c1After?.type === 'card' && c1After.outcome?.ok, '1st continue outcome');
  assert.ok(!t.messages.get(c1.id)!.to.includes(ann.id), 'continue suppresses upstream wake (tell: false)');

  // 2nd stall (no substantive plan change) -> 2nd Tier 1 card to Pat. Pat clicks "continue" (2/2).
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  const c2 = pendingAction()!;
  assert.ok(c2 && c2.id !== c1.id && c2.parts[0]?.type === 'card' && c2.parts[0].data?.tier === 1);
  assert.match(c2.parts[0].body!, /1\/2/);
  cards.answer(c2.id, pat.id, { rev: 0, approved: true, picked: ['continue'] });
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  const c2After = t.messages.get(c2.id)!.parts[0];
  assert.ok(c2After?.type === 'card' && c2After.outcome?.ok, '2nd continue outcome');

  // 3rd stall (still no substantive plan change after 2 consecutive continues) -> escalates straight to Tier 2 (Ann)!
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  const c3 = pendingAction()!;
  assert.ok(c3 && c3.parts[0]?.type === 'card' && c3.parts[0].data?.tier === 2, 'exhausting 2 continues escalates to Tier 2');
  assert.deepEqual(c3.parts[0].to, [ann.id]);
});

test('owner intervention cards execute due/reassign/reopen/done/drop/owner-wait actions in place and reject stale disabled reassign targets', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Intervention Home' });
  const work = t.topics.create({ title: 'Intervention Work' });
  const cards = t.host.runtime.get('cards');
  const pendingActionFor = (planId: string) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId;
  });

  const drain = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

  // 1. Due card: "clear-when" clears when; "start" launches plan to doing.
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { autoStart: 'false' } });
  const dueClear = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Due Clear', doc: summaryDoc(home), when: '2020-01-01T00:00:00Z' })).body;
  const dueStart = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Due Start', doc: summaryDoc(home), when: '2020-01-01T00:00:00Z', dispatch: { mode: 'existing', topic: work.id, member: ann.id } })).body;
  await api(t, 'GET', '/api/plans');
  const cClear = pendingActionFor(dueClear.id)!;
  assert.ok(cClear);
  assert.equal((await api(t, 'POST', `/api/cards/${cClear.id}/answer`, { rev: 0, approved: true, picked: ['clear-when'] })).status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === dueClear.id)?.when, undefined, 'clear-when executed');

  const cStart = pendingActionFor(dueStart.id)!;
  assert.ok(cStart);
  assert.equal((await api(t, 'POST', `/api/cards/${cStart.id}/answer`, { rev: 0, approved: true, picked: ['start'] })).status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === dueStart.id)?.state, 'doing', 'due start executed');

  // 2. Blocked card with ApprovalInput.options member dropdown:
  //    disable Bob mid-flight -> submitting Bob is rejected with 409 (card stays pending) -> selecting Cat succeeds!
  const blockedPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Blocked Reassign', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${blockedPlan.id}/start`, { topic: work.id, member: ann.id });
  t.members.save({ ...ann, enabled: false });
  await api(t, 'GET', '/api/plans');
  const cBlocked = pendingActionFor(blockedPlan.id)!;
  assert.ok(cBlocked);
  const blockedPart = cBlocked.parts[0]!;
  assert.ok(blockedPart.type === 'card' && blockedPart.data?.kind === 'blocked');
  const reassignItem = blockedPart.items?.find((i) => i.option === 'reassign');
  assert.ok(reassignItem?.inputs?.[0]?.options?.some((o) => o.value === bob.id));
  assert.ok(reassignItem?.inputs?.[0]?.options?.some((o) => o.value === cat.id));

  // Disable Bob mid-flight after card was issued (options on card stay fixed per contract).
  t.members.save({ ...bob, enabled: false });
  const staleRes = await api(t, 'POST', `/api/cards/${cBlocked.id}/answer`, {
    rev: blockedPart.rev, approved: true, picked: ['reassign'], inputs: { reassign: { '/member': bob.id } },
  });
  assert.equal(staleRes.status, 409, 'mid-flight disabled candidate rejected before settling card');
  assert.match(String(staleRes.body?.error ?? ''), /已不可用/);
  assert.equal(pendingActionFor(blockedPlan.id)?.id, cBlocked.id, 'card stays pending after failed pre-check');

  // Selecting Cat succeeds and reassigns the plan!
  const okRes = await api(t, 'POST', `/api/cards/${cBlocked.id}/answer`, {
    rev: blockedPart.rev, approved: true, picked: ['reassign'], inputs: { reassign: { '/member': cat.id } },
  });
  assert.equal(okRes.status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === blockedPlan.id)?.assignee, cat.id, 'plan reassigned to Cat');
  const blockedOutcome = t.messages.get(cBlocked.id)!.parts[0];
  assert.ok(blockedOutcome?.type === 'card' && blockedOutcome.outcome?.ok === true && !!blockedOutcome.outcome.text?.includes('Cat'), 'reassign outcome written');
  assert.ok(
    t.messages.page(home.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.content.includes(blockedPlan.id) && m.content.includes('交给主题')),
    'reassign via card routes through plans.set and leaves tell audit line in home topic',
  );

  // 2b. Reopen on intervention card with future `when` preserves/restores `dispatch` (plans.set parity) and leaves tell in home.
  const futureWhen = new Date(Date.now() + 86_400_000).toISOString();
  const reopenPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Reopen Future When', doc: summaryDoc(home), when: futureWhen })).body;
  await api(t, 'POST', `/api/plans/${reopenPlan.id}/start`, { topic: work.id, member: cat.id });
  t.members.save({ ...cat, enabled: false });
  await api(t, 'GET', '/api/plans');
  const cReopen = pendingActionFor(reopenPlan.id)!;
  assert.ok(cReopen);
  assert.equal((await api(t, 'POST', `/api/cards/${cReopen.id}/answer`, { rev: 0, approved: true, picked: ['reopen'], text: '明早续办' })).status, 200);
  await drain();
  const reopened = kept(t, home.id).find((p) => p.id === reopenPlan.id)!;
  assert.equal(reopened.state, 'later');
  assert.equal(reopened.when, futureWhen, 'future when preserved on reopen');
  assert.deepEqual(reopened.dispatch, { mode: 'existing', topic: work.id }, 'future when restores existing topic dispatch via plans.set');
  assert.ok(
    t.messages.page(home.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.content.includes(reopenPlan.id) && m.content.includes('改回了记着')),
    'reopen via card leaves tell audit line in home topic',
  );

  // 2c. Done & drop on intervention cards route through plans.set and leave tell audit lines in home topic.
  t.members.save({ ...cat, enabled: true });
  const donePlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Card Done Parity', doc: summaryDoc(home) })).body;
  const dropPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Card Drop Parity', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${donePlan.id}/start`, { topic: work.id, member: cat.id });
  await api(t, 'POST', `/api/plans/${dropPlan.id}/start`, { topic: work.id, member: cat.id });
  t.members.save({ ...cat, enabled: false });
  await api(t, 'GET', '/api/plans');
  const cDone = pendingActionFor(donePlan.id)!;
  const cDrop = pendingActionFor(dropPlan.id)!;
  assert.ok(cDone && cDrop);
  assert.equal((await api(t, 'POST', `/api/cards/${cDone.id}/answer`, { rev: 0, approved: true, picked: ['done'], text: '手工核验通过' })).status, 200);
  assert.equal((await api(t, 'POST', `/api/cards/${cDrop.id}/answer`, { rev: 0, approved: true, picked: ['drop'], text: '需求已取消' })).status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === donePlan.id)?.state, 'done');
  assert.equal(kept(t, home.id).find((p) => p.id === dropPlan.id)?.state, 'dropped');
  assert.ok(t.messages.page(home.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.content.includes(donePlan.id) && m.content.includes('标成了做完')), 'done leaves tell in home');
  assert.ok(t.messages.page(home.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.content.includes(dropPlan.id) && m.content.includes('标成了不做了')), 'drop leaves tell in home');
  t.members.save({ ...cat, enabled: true });

  // 3. Owner-wait card: approving sends owner's answer and wakes assignee.
  const waitPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Owner Wait Card', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${waitPlan.id}/start`, { topic: work.id, member: cat.id });
  await api(t, 'PATCH', `/api/plans/${waitPlan.id}`, { waiting: { on: 'owner', why: '请确认文案方向' } });
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');
  const cWait = pendingActionFor(waitPlan.id)!;
  assert.ok(cWait && cWait.parts[0]?.type === 'card' && cWait.parts[0].data?.kind === 'owner-wait');
  assert.equal((await api(t, 'POST', `/api/cards/${cWait.id}/answer`, { rev: 0, approved: true, text: '按第二版走' })).status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === waitPlan.id)?.waiting, undefined, 'owner-wait cleared');
  assert.ok(t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.to.includes(cat.id) && m.content.includes('按第二版走')));

  // 4. Closing/withdrawing a non-plans choice card bound on `waiting.where` clears the dangling wait and wakes assignee.
  const boundPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Bound Choice Withdrawn', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${boundPlan.id}/start`, { topic: work.id, member: cat.id });
  await tool(t, work.id, cat.id, 'hostlet', 'ask_choice', { title: '选路线', options: [{ label: 'A' }, { label: 'B' }] });
  const choiceMsg = t.messages.page(work.id, { limit: 20 }).find((m) => m.from.id === cat.id && m.parts.some((p) => p.type === 'card'))!;
  await tool(t, work.id, cat.id, 'plans', 'plan_set', { id: boundPlan.id, where: choiceMsg.id, waiting: { on: '@me', why: '请选路线' } });
  cards.close(choiceMsg.id, '改走新方案', { reason: 'withdrawn' });
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === boundPlan.id)?.waiting, undefined, 'card.closed clears dangling waiting.where');
  assert.match(kept(t, home.id).find((p) => p.id === boundPlan.id)!.trail.at(-1)!.why!, /绑定的卡片已关闭/);

  // 5. Tier 4 intervention cards render symmetrically in English via i18n keys (zero hardcoded Chinese).
  assert.equal((await api(t, 'PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': 'en' } })).status, 200);
  const enDue = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'English Due', doc: summaryDoc(home), when: '2020-01-01T00:00:00Z' })).body;
  const enWait = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'English Owner Wait', doc: summaryDoc(home) })).body;
  const enBlocked = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'English Blocked', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${enWait.id}/start`, { topic: work.id, member: cat.id });
  await api(t, 'PATCH', `/api/plans/${enWait.id}`, { waiting: { on: 'owner', why: 'Need sign-off' } });
  await api(t, 'POST', `/api/plans/${enBlocked.id}/start`, { topic: work.id, member: cat.id });
  t.members.save({ ...bob, enabled: true });
  t.members.save({ ...cat, enabled: false });
  ctx.mock.timers.tick(60_000);
  await api(t, 'GET', '/api/plans');

  const cardStrings = (msg: ReturnType<typeof pendingActionFor>) => {
    const p = msg?.parts[0];
    assert.ok(p && p.type === 'card');
    return [
      p.title, p.body ?? '', p.approve ?? '', p.reject ?? '',
      ...(p.options ?? []).flatMap((o) => [o.label, o.detail ?? '']),
      ...(p.items ?? []).flatMap((it) => [
        it.title,
        ...(it.fields ?? []).map((f) => f.label),
        ...(it.inputs ?? []).flatMap((inp) => [inp.label, inp.description ?? '']),
      ]),
    ].join('\n');
  };
  for (const [label, id] of [['due', enDue.id], ['owner-wait', enWait.id], ['blocked', enBlocked.id]] as const) {
    const c = pendingActionFor(id)!;
    assert.ok(c, `English tier 4 ${label} card emitted`);
    assert.equal(/[\u4e00-\u9fff]/.test(cardStrings(c)), false, `English tier 4 ${label} card has no hardcoded Chinese`);
  }
  const cEnDue = pendingActionFor(enDue.id)!;
  assert.equal((await api(t, 'POST', `/api/cards/${cEnDue.id}/answer`, { rev: 0, approved: true, picked: ['clear-when'] })).status, 200);
  await drain();
  const enDueOut = t.messages.get(cEnDue.id)!.parts[0];
  assert.ok(enDueOut?.type === 'card' && enDueOut.outcome?.ok && !/[\u4e00-\u9fff]/.test(enDueOut.outcome.text ?? ''), 'English outcome has no hardcoded Chinese');
});

test('assignee busy on another floor in the work topic reports waiting/busy and pauses escalation until turn ends', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: 'Busy Home' });
  const work = t.topics.create({ title: 'Busy Work' });
  const cards = t.host.runtime.get('cards');
  const pendingActionFor = (planId: string) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId;
  });
  const getPlan = async (planId: string) => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === planId);

  // Start direct-work plan and let Ann's initial turn complete.
  const p1 = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Busy Direct Plan', doc: summaryDoc(home), description: 'Initial work\n!say 收到',
  })).body;
  await api(t, 'POST', `/api/plans/${p1.id}/start`, { topic: work.id, member: ann.id });
  await until(() => t.a2a.turns(work.id, 1)[0]?.status === 'completed', 'initial turn completes');

  // Also create a waiting plan where Ann is waiting on Pat in the same topic.
  const pWait = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Busy Wait Plan', doc: summaryDoc(home), description: 'Wait work\n!say 收到',
  })).body;
  await api(t, 'POST', `/api/plans/${pWait.id}/start`, { topic: work.id, member: ann.id });
  await until(() => t.a2a.turns(work.id, 5).filter((x) => x.status === 'completed').length >= 2, 'second initial turn completes');
  await tool(t, work.id, ann.id, 'plans', 'plan_set', { id: pWait.id, waiting: { on: '@pat', why: '请复核' } });

  // Also create a second direct-work plan where the other-floor turn's reply WILL mention `#plans/<id>`.
  const pMentioned = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Busy Mentioned Plan', doc: summaryDoc(home), description: 'Mention work\n!say 收到',
  })).body;
  await api(t, 'POST', `/api/plans/${pMentioned.id}/start`, { topic: work.id, member: ann.id });
  await until(() => t.a2a.turns(work.id, 10).filter((x) => x.status === 'completed').length >= 3, 'third initial turn completes');

  // Pause both Ann and Pat in unrelated threads inside `work`.
  const release = pauseTurnInput(t);
  let released = false;
  ctx.after(() => { if (!released) release(); });
  t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: `Unrelated review thread\n!say 审完了，顺便同步 #plans/${pMentioned.id} 进展` });
  t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [pat.id], content: 'Another thread for Pat\n!say 忙完了' });
  await until(() => t.a2a.live(work.id).length === 2, 'both members have active turns on other floors');

  // Advance clock past 2 * attentionMs while both live turns are running.
  const fakeNow = Date.now() + 3 * 60_000;
  ctx.mock.timers.enable({ apis: ['Date'], now: fakeNow });

  const view1 = await getPlan(p1.id);
  const viewMentioned = await getPlan(pMentioned.id);
  const viewWait = await getPlan(pWait.id);
  assert.deepEqual(view1.activity, { kind: 'waiting', reason: 'busy' }, 'unrelated sibling plan shows waiting/busy (not advancing, not stalled)');
  assert.deepEqual(viewMentioned.activity, { kind: 'advancing', reason: 'turn' }, 'mentioned plan actively advances while sibling shows waiting/busy');
  assert.deepEqual(viewWait.activity, { kind: 'waiting', reason: 'busy' }, 'unrelated live turn marks member-wait plan waiting/busy');
  assert.equal(pendingActionFor(p1.id), undefined, 'no tier 1 or tier 4 action card emitted while assignee is busy in topic');
  assert.equal(pendingActionFor(pMentioned.id), undefined, 'no action card emitted on mentioned plan while busy');
  assert.equal(pendingActionFor(pWait.id), undefined, 'no wait escalation emitted while waiting.on member is busy in topic');
  const textList = await tool(t, work.id, pat.id, 'plans', 'plan_list', { topic: work.id });
  assert.match(textList, /正忙于本主题其他回合/);
  assert.doesNotMatch(textList, /无人推进/);

  // Once the unrelated live turns finish:
  // - p1 (not mentioned) emits Tier 1 nudge to assignee (NOT jumping straight to owner Tier 4);
  // - pMentioned (mentioned in the reply) resets its progress clock and emits ZERO cards!
  released = true;
  release();
  await until(() => t.a2a.live(work.id).length === 0, 'both unrelated turns finish');

  const viewAfter = await getPlan(p1.id);
  assert.equal(viewAfter.activity.kind, 'stalled');
  const nudge1 = pendingActionFor(p1.id);
  assert.ok(nudge1, 'Tier 1 nudge fires after busy turn ends');
  const part1 = nudge1.parts[0]!;
  assert.ok(part1.type === 'card' && part1.data?.tier === 1 && (part1.to ?? []).includes(ann.id), 'emits Tier 1 to assignee rather than Tier 4 to owner');

  const viewMentionedAfter = await getPlan(pMentioned.id);
  assert.equal(viewMentionedAfter.activity, undefined, 'mentioning the plan in the finishing turn resets stall clock');
  assert.equal(pendingActionFor(pMentioned.id), undefined, 'no action card emitted when finishing turn mentioned the plan');
});

test('busy live turns also pause escalation after a failed turn and during an active turn woken by a continued nudge', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.topics.create({ title: 'Busy Edge Home' });
  const work = t.topics.create({ title: 'Busy Edge Work' });
  const cards = t.host.runtime.get('cards');
  const pend = (planId: string) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId;
  });
  const getPlan = async (planId: string) => (await api(t, 'GET', '/api/plans')).body.find((p: Plan) => p.id === planId);
  const drain = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

  // Case A: Latest turn on the plan FAILED, then assignee is running a live turn on another floor in `work`.
  const pFail = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Failed Then Busy', doc: summaryDoc(home), description: 'Try once\n!fail',
  })).body;
  await api(t, 'POST', `/api/plans/${pFail.id}/start`, { topic: work.id, member: ann.id });
  await until(() => t.a2a.turns(work.id, 1)[0]?.status === 'failed', 'initial turn fails');

  const releaseA = pauseTurnInput(t);
  let releasedA = false;
  ctx.after(() => { if (!releasedA) releaseA(); });
  t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content: 'Other floor work\n!say done' });
  await until(() => t.a2a.live(work.id).length === 1, 'other floor turn live');

  const base = Date.now();
  ctx.mock.timers.enable({ apis: ['Date'], now: base + 3 * 60_000 });
  const failViewBusy = await getPlan(pFail.id);
  assert.equal(failViewBusy.activity?.kind, 'blocked', 'failure status remains visible while busy');
  assert.equal(failViewBusy.activity?.reason, 'failure');
  assert.equal(pend(pFail.id), undefined, 'no tier 1 or tier 4 escalation emitted while assignee is live in topic');

  releasedA = true;
  releaseA();
  await until(() => t.a2a.live(work.id).length === 0, 'other floor turn ends');
  await until(() => !!pend(pFail.id), 'escalation resumes once the busy turn ends');
  const failNudge = pend(pFail.id);
  assert.ok(failNudge, 'escalation resumes with Tier 1 once busy turn ends');
  assert.equal(failNudge.parts[0]?.type === 'card' ? failNudge.parts[0].data?.tier : undefined, 1);

  // Case B: Member woken by Tier 1 nudge answers "continue" and keeps working in THAT SAME live turn past stallMinutes.
  const workB = t.topics.create({ title: 'Busy Continue Work' });
  const pCont = (await api(t, 'POST', `/api/topics/${home.id}/plans`, {
    title: 'Continued In Same Turn', doc: summaryDoc(home), description: 'Start\n!say 收到',
  })).body;
  await api(t, 'POST', `/api/plans/${pCont.id}/start`, { topic: workB.id, member: ann.id });
  await until(() => t.a2a.turns(workB.id, 1)[0]?.status === 'completed', 'initial turn completes');

  const releaseB = pauseTurnInput(t);
  let releasedB = false;
  ctx.after(() => { if (!releasedB) releaseB(); });
  ctx.mock.timers.setTime(base + 6 * 60_000);
  await getPlan(pCont.id);
  await until(() => t.a2a.live(workB.id).length === 1, 'turn woken by Tier 1 card is live');
  const c1 = pend(pCont.id)!;
  assert.ok(c1 && c1.parts[0]?.type === 'card' && c1.parts[0].data?.tier === 1);

  cards.answer(c1.id, ann.id, { rev: c1.parts[0].rev, approved: true, picked: ['continue'] });
  await drain();
  ctx.mock.timers.setTime(base + 9 * 60_000);
  const contViewBusy = await getPlan(pCont.id);
  assert.deepEqual(contViewBusy.activity, { kind: 'waiting', reason: 'busy' }, 'active turn woken by nudge pauses further escalation after continue');
  assert.equal(pend(pCont.id), undefined, 'no second tier 1 or tier 4 emitted while the continued turn is still running');

  // Once that continued turn finishes without touching the plan, escalation resumes with Tier 1 (NOT Tier 4).
  releasedB = true;
  releaseB();
  await until(() => t.a2a.live(workB.id).length === 0, 'continued turn ends');
  await until(() => !!pend(pCont.id), 'escalation resumes once the continued turn ends');
  const c2 = pend(pCont.id);
  assert.ok(c2 && c2.parts[0]?.type === 'card' && c2.parts[0].data?.tier === 1, 'after continued turn ends, emits next Tier 1 (respecting 2-continue cap)');
});

test('tier 4 owner intervention card offers redeliver to available assignee as first option and omits it when unavailable', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const home = t.topics.create({ title: 'Redeliver Home' });
  const work = t.topics.create({ title: 'Redeliver Work' });
  const cards = t.host.runtime.get('cards');
  const pendingActionFor = (planId: string) => cards.pending().find((m) => {
    const p = m.parts[0];
    return p?.type === 'card' && p.kind === 'approval.plan-action' && p.data?.plan === planId;
  });
  const drain = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

  // 1. Stall a plan assigned to available Ann -> Tier 1 -> expire -> Tier 4 owner-escalate card.
  const plan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Redeliver Me', doc: summaryDoc(home) })).body;
  const started = (await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id })).body;
  const firstHandoffId = started.jump.url.split('/')[1];

  // Trigger Tier 1 to Ann, then expire Tier 1 so Tier 4 owner card is emitted while Ann is still available.
  ctx.mock.timers.tick(61_000);
  await api(t, 'GET', '/api/plans');
  const tier1 = pendingActionFor(plan.id)!;
  assert.ok(tier1 && tier1.parts[0]?.type === 'card' && tier1.parts[0].data?.tier === 1);
  cards.close(tier1.id, 'expired', { reason: 'expired' });
  await drain();
  await api(t, 'GET', '/api/plans');

  const tier4 = pendingActionFor(plan.id)!;
  assert.ok(tier4, 'Tier 4 owner intervention card emitted');
  const part = tier4.parts[0]!;
  assert.ok(part.type === 'card' && part.data?.tier === 4 && part.data?.kind === 'owner-escalate');
  assert.equal(part.options?.[0]?.id, 'redeliver', 'redeliver is the first option when assignee is available');
  assert.match(part.options?.[0]?.label ?? '', /Ann/);
  assert.equal(part.options?.[1]?.id, 'reassign', 'reassign remains the second option');
  const reassignItem = part.items?.find((i) => i.option === 'reassign');
  assert.deepEqual(reassignItem?.inputs?.[0]?.options?.map((o) => o.value), [bob.id], 'reassign dropdown still excludes current assignee');

  // Execute redeliver with an owner note.
  const msgCountBefore = t.messages.page(work.id, { limit: 100 }).length;
  const ans = await api(t, 'POST', `/api/cards/${tier4.id}/answer`, {
    rev: part.rev, approved: true, picked: ['redeliver'], text: '请先跑通单测再回执',
  });
  assert.equal(ans.status, 200);
  await drain();

  const updated = kept(t, home.id).find((p) => p.id === plan.id)!;
  assert.equal(updated.assignee, ann.id, 'assignee remains Ann');
  const latestStart = updated.trail.findLast((s) => s.what === 'started')!;
  const newHandoffId = latestStart.where?.split('/')[1];
  assert.ok(newHandoffId && newHandoffId !== firstHandoffId, 'redeliver sends a fresh handoff message');
  assert.equal(latestStart.why, '请先跑通单测再回执');
  const handoffMsg = t.messages.get(newHandoffId)!;
  assert.deepEqual(handoffMsg.to, [ann.id]);
  assert.match(handoffMsg.content, /补充说明：请先跑通单测再回执/);
  assert.equal(
    t.messages.page(work.id, { limit: 100 }).slice(msgCountBefore).some((m) => m.content.includes('已转派')),
    false,
    'redeliver does not emit a self-reassignment handoff notice',
  );
  const outcomePart = t.messages.get(tier4.id)!.parts[0];
  assert.ok(outcomePart?.type === 'card' && outcomePart.outcome?.ok === true && /Ann/.test(outcomePart.outcome.text ?? ''));
  assert.ok(
    t.messages.page(home.id, { limit: 50 }).some((m) => m.from.id === 'plans' && m.content.includes(plan.id) && m.content.includes('重新投递给 Ann')),
    'redeliver leaves tell audit line in home topic',
  );

  // 2. Single-agent topic (only Ann): redeliver is shown, reassign is omitted, and noCandidates warning is NOT shown.
  const soloTopic = t.topics.create({ title: 'Solo Topic' });
  t.topics.update(soloTopic.id, { members: [ann.id] });
  const soloPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Solo Redeliver', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${soloPlan.id}/start`, { topic: soloTopic.id, member: ann.id });
  ctx.mock.timers.tick(61_000);
  await api(t, 'GET', '/api/plans');
  const soloT1 = pendingActionFor(soloPlan.id)!;
  cards.close(soloT1.id, 'expired', { reason: 'expired' });
  await drain();
  await api(t, 'GET', '/api/plans');
  const soloT4 = pendingActionFor(soloPlan.id)!.parts[0]!;
  assert.ok(soloT4.type === 'card');
  assert.equal(soloT4.options?.[0]?.id, 'redeliver');
  assert.equal(soloT4.options?.some((o) => o.id === 'reassign'), false);
  assert.doesNotMatch(soloT4.body ?? '', /暂无可改派/);

  // 3. English mode: redeliver option and outcome have zero hardcoded Chinese.
  assert.equal((await api(t, 'PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': 'en' } })).status, 200);
  const enPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'English Redeliver', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${enPlan.id}/start`, { topic: work.id, member: ann.id });
  ctx.mock.timers.tick(61_000);
  await api(t, 'GET', '/api/plans');
  const enT1 = pendingActionFor(enPlan.id)!;
  cards.close(enT1.id, 'expired', { reason: 'expired' });
  await drain();
  await api(t, 'GET', '/api/plans');
  const enT4Msg = pendingActionFor(enPlan.id)!;
  const enT4 = enT4Msg.parts[0]!;
  assert.ok(enT4.type === 'card' && enT4.options?.[0]?.id === 'redeliver');
  assert.equal(/[\u4e00-\u9fff]/.test([enT4.body ?? '', ...(enT4.options ?? []).flatMap((o) => [o.label, o.detail ?? ''])].join('\n')), false);
  assert.equal((await api(t, 'POST', `/api/cards/${enT4Msg.id}/answer`, { rev: enT4.rev, approved: true, picked: ['redeliver'] })).status, 200);
  await drain();
  const enOut = t.messages.get(enT4Msg.id)!.parts[0];
  assert.ok(enOut?.type === 'card' && enOut.outcome?.ok === true && !/[\u4e00-\u9fff]/.test(enOut.outcome.text ?? ''));

  // 4. Waiting on another member -> Tier 4 redeliver option explicitly notes it clears the current wait, and executing it clears waiting.
  assert.equal((await api(t, 'PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': 'zh' } })).status, 200);
  const waitPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Redeliver Clear Wait', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${waitPlan.id}/start`, { topic: work.id, member: ann.id });
  await api(t, 'PATCH', `/api/plans/${waitPlan.id}`, { waiting: { on: bob.id, why: '请复核' } });
  ctx.mock.timers.tick(61_000);
  await api(t, 'GET', '/api/plans');
  const waitT1 = pendingActionFor(waitPlan.id)!;
  cards.close(waitT1.id, 'expired', { reason: 'expired' });
  await drain();
  await api(t, 'GET', '/api/plans');
  const waitT2 = pendingActionFor(waitPlan.id)!;
  cards.close(waitT2.id, 'expired', { reason: 'expired' });
  await drain();
  await api(t, 'GET', '/api/plans');
  const waitT4Msg = pendingActionFor(waitPlan.id)!;
  const waitT4 = waitT4Msg.parts[0]!;
  assert.ok(waitT4.type === 'card' && waitT4.data?.tier === 4 && waitT4.options?.[0]?.id === 'redeliver');
  assert.match(waitT4.options[0].detail ?? '', /结束当前等待/, 'redeliver detail notes clearing current wait when waiting is active');
  assert.equal((await api(t, 'POST', `/api/cards/${waitT4Msg.id}/answer`, { rev: waitT4.rev, approved: true, picked: ['redeliver'] })).status, 200);
  await drain();
  assert.equal(kept(t, home.id).find((p) => p.id === waitPlan.id)?.waiting, undefined, 'redeliver clears active waiting');

  // 5. Disabled assignee -> blocked card omits redeliver option and starts with reassign.
  const disabledPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: 'Disabled Assignee', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${disabledPlan.id}/start`, { topic: work.id, member: ann.id });
  t.members.save({ ...ann, enabled: false });
  await api(t, 'GET', '/api/plans');
  const disT4 = pendingActionFor(disabledPlan.id)!.parts[0]!;
  assert.ok(disT4.type === 'card' && disT4.data?.kind === 'blocked');
  assert.equal(disT4.options?.some((o) => o.id === 'redeliver'), false, 'unavailable assignee has no redeliver option');
  assert.equal(disT4.options?.[0]?.id, 'reassign');
});

test('non-member plan handoffs speak as plans with threadable floor and answerTo, keep background loops out of owner inbox, preserve main-line recent contact, and reject ambiguous unnamed starts with 409', async (ctx) => {
  let bgNotify!: (input: { topicId: string; replyTo: string; targets: string[]; content: string }) => { message: { id: string } };
  const bgProbe: Plugin = {
    name: 'plans-bg-probe',
    start(c) {
      const reg = c.get('members').register(c, { name: 'BgProbe', handle: 'bgprobe' });
      bgNotify = (input) => reg.send(input);
    },
  };
  const t = await testHost(undefined, [bgProbe]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:plans', updates: { stallMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const home = t.topics.create({ title: '总控' });
  const work = t.topics.create({ title: '执行子题', routing: { mode: 'fix', target: ann.id } });
  const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const cards = t.host.runtime.get('cards');

  // 1. Ambiguous unnamed start (2 agents, no topic/global default): returns 409 without creating an orphan topic or empty message.
  const noDefaultHome = t.topics.create({ title: '无默认成员主题' });
  const ambiguous = (await api(t, 'POST', `/api/topics/${noDefaultHome.id}/plans`, { title: '缺省成员测试', doc: summaryDoc(noDefaultHome) })).body;
  const topicsBefore = t.topics.list().length;
  const msgsBefore = t.messages.page(noDefaultHome.id).length;
  const failChild = await api(t, 'POST', `/api/plans/${ambiguous.id}/start`, {});
  assert.equal(failChild.status, 409);
  assert.equal(t.topics.list().length, topicsBefore, 'failed unnamed new-topic start must not create an orphan child topic');
  const failExisting = await api(t, 'POST', `/api/plans/${ambiguous.id}/start`, { topic: noDefaultHome.id });
  assert.equal(failExisting.status, 409);
  assert.equal(t.messages.page(noDefaultHome.id).length, msgsBefore, 'failed unnamed existing-topic start must not publish an empty message');

  // 2. Tier 4 action card reassign (owner clicks card): handoff speaks as `plans` (not `owner`), opens a threadable floor,
  // carries `answerTo: pat.id`, and subsequent operational background replies inside that floor never enter owner's inbox.
  t.a2a.hold(true);
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-26T00:00:00Z') });
  const plan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '算子打榜子任务', doc: summaryDoc(home) })).body;
  await api(t, 'POST', `/api/plans/${plan.id}/start`, { topic: work.id, member: ann.id });
  // Trigger Tier 4 blocked card by disabling Ann (leaving Pat as reassign candidate).
  t.members.save({ ...ann, enabled: false });
  await api(t, 'GET', '/api/plans');
  const t4Msg = cards.pending().find((m) => m.parts[0]?.type === 'card' && m.parts[0].kind === 'approval.plan-action' && m.parts[0].data?.plan === plan.id)!;
  const t4Card = t4Msg.parts[0]!;
  assert.ok(t4Card.type === 'card' && t4Card.options?.some((o) => o.id === 'reassign'));
  ctx.mock.timers.reset();
  t.a2a.hold(false);

  const ans = await api(t, 'POST', `/api/cards/${t4Msg.id}/answer`, {
    rev: t4Card.rev, approved: true, picked: ['reassign'],
    inputs: { reassign: { '/member': pat.id } },
  });
  assert.equal(ans.status, 200);
  await until(() => t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === pat.id), 'pat replies to reassigned handoff');
  await idle(t, work.id);
  // Re-enable Ann (work's defaultMember) for the subsequent main-line routing check.
  t.members.save({ ...ann, enabled: true });

  const handoffs = t.messages.page(work.id, { limit: 50 }).filter((m) => m.content.startsWith('开始做一条规划'));
  const reassignedHead = handoffs.at(-1)!;
  assert.deepEqual(reassignedHead.from, { kind: 'member', id: 'plans' }, 'Tier 4 reassign handoff speaks as plans, not owner');
  assert.equal(reassignedHead.threadable, true, 'plans handoff opens a floor');
  assert.deepEqual(reassignedHead.parts, [{ type: 'text', text: '', answerTo: pat.id }]);
  const patFirst = t.messages.page(work.id, { limit: 50 }).find((m) => m.from.id === pat.id && m.replyTo === reassignedHead.id)!;
  assert.equal(patFirst.thread, reassignedHead.id, 'assignee reply threads under the plans handoff head');
  assert.deepEqual(patFirst.to, [], 'assignee reply to plans handoff never enters owner inbox');
  assert.equal(kept(t, home.id).find((p) => p.id === plan.id)!.trail.findLast((s) => s.what === 'started')?.by, 'owner', 'trail still attributes card action to owner');

  // Simulate multi-turn background execution loop inside the reassigned floor.
  for (let i = 1; i <= 3; i++) {
    const notice = bgNotify({ topicId: work.id, replyTo: reassignedHead.id, targets: [pat.id], content: `后台切片 ${i} 完成\n!say 切片 ${i} 跑完，继续下一片` }).message;
    await until(() => t.messages.page(work.id, { limit: 50 }).some((m) => m.from.id === pat.id && m.replyTo === notice.id), `pat reply ${i}`);
    await idle(t, work.id);
  }
  assert.deepEqual(t.inbox('owner').filter((item) => item.topicId === work.id), [], 'multi-turn background loop inside plans floor pushes zero messages to owner inbox');

  // 3. Pin behavior 2b: plans handoff to non-default Pat does NOT hijack main-line recentHostTurnMembers (still routes to work.defaultMember Ann).
  const unmarkedMain = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, content: '主线随便问一句' });
  assert.deepEqual(unmarkedMain.targets, [ann.id], 'plans handoff does not replace main-line conversation recipient');
  await idle(t, work.id);

  // 4. Behavior 2a: owner replying directly to the `from: plans` handoff head routes to Pat via `answerTo` (even though work.defaultMember is Ann).
  const directReply = t.a2a.send({ topicId: work.id, from: { kind: 'member', id: 'owner' }, replyTo: reassignedHead.id, content: '这一单顺便看下日志' });
  assert.deepEqual(directReply.targets, [pat.id], 'direct owner reply on plans handoff head routes to assignee via answerTo');
  await idle(t, work.id);

  // 5. Unnamed start into an existing topic uses core handoffRecipient (topic defaultMember Ann), not recent contacts.
  const unnamedPlan = (await api(t, 'POST', `/api/topics/${home.id}/plans`, { title: '按主题默认成员交办', doc: summaryDoc(home) })).body;
  t.a2a.hold(true);
  const unnamedRes = await api(t, 'POST', `/api/plans/${unnamedPlan.id}/start`, { topic: work.id });
  assert.equal(unnamedRes.status, 200);
  const unnamedHead = t.messages.page(work.id, { limit: 100 }).findLast((m) => m.content.includes(unnamedPlan.id))!;
  assert.deepEqual(unnamedHead.from, { kind: 'member', id: 'plans' });
  assert.deepEqual(unnamedHead.to, [ann.id]);
  assert.equal(unnamedHead.threadable, true);
  assert.deepEqual(unnamedHead.parts, [{ type: 'text', text: '', answerTo: ann.id }]);
  await drain();
});
