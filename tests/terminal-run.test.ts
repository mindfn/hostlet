import assert from 'node:assert/strict';
import { realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Message } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import type { RestartBusyCheck } from '../src/sdk/contracts.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { captureRegistrations, plainFetch, runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

process.env.SHELL = '/bin/sh';

function post(path: string, args = {}) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
}

/** The owner's local page opening a command's terminal: what it shows, and typing into it. */
async function open(path: string) {
  const response = await post(`${path}/stream`);
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  const view = { attachment: '', output: '', exit: undefined as { code: number; signal?: number } | undefined };
  const ready = Promise.withResolvers<void>();
  const drained = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += value;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type === 'ready') { view.attachment = frame.attachment; view.output = frame.output; ready.resolve(); }
        if (frame.type === 'output') view.output += frame.data;
        if (frame.type === 'exit') view.exit = frame;
      }
    }
  })();
  await ready.promise;
  return Object.assign(view, {
    drained,
    async input(data: string) { assert.equal((await post(`${path}/input`, { attachment: view.attachment, data })).status, 200); },
  });
}

async function runHost(home?: string, extra: Plugin[] = []) {
  const t = await testHost(home, extra);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Release' });
  const cards = t.host.runtime.get('cards');
  const entry = t.host.runtime.get('entry');
  const { url, headers } = (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann })).find((one) => one.name === 'hostlet')!;
  const call = async (name: string, args: object) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  };
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  /** Ann asks; the owner sees it on a card. */
  const ask = async (command: string, extra: { cwd?: string } = {}) => {
    const receipt = await call('host_invoke', { name: 'terminal.run', args: { command, ...extra }, why: '要你本人登录' });
    const id = /消息 (msg_\w+)/.exec(receipt)?.[1];
    assert.ok(id, receipt);
    return id;
  };
  /** The owner approves it, and the command's terminal is put on the card. */
  const approve = async (id: string) => {
    cards.answer(id, 'owner', { rev: card(id).rev, approved: true });
    await until(() => !!card(id).live, 'the running step on the card');
    return `${t.host.url}${card(id).live!.data.path as string}`;
  };
  const outcome = async (id: string) => {
    await until(() => !!card(id).outcome, 'the outcome');
    return card(id).outcome!;
  };
  const owners = () => entry.invoke('cards.pending', {}) as Promise<Message[]>;
  return { ...t, ann, topic, cards, entry, call, card, ask, approve, outcome, owners };
}

test('a member asks the owner to run one exact command; only the owner approves it, and only on its card', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());

  assert.match(await t.call('host_api_info', { name: 'terminal.run' }), /要批准/);
  assert.doesNotMatch(await t.call('host_api_info', { name: 'terminal.run' }), /会签/);
  for (const [command, said] of [
    ['', /不能是空的/], [' npm login', /首尾不能有空白/], ['npm login ', /首尾不能有空白/], ['npm login\nrm -rf ~', /换行/],
    ['echo ok\u200b', /看不见的字符/], ['echo \u202eok', /看不见的字符/], ['echo\u00a0ok', /看不见的字符/], ['x'.repeat(2001), /最长 2000/],
  ] as const) {
    assert.match(await t.call('host_invoke', { name: 'terminal.run', args: { command }, why: '试一下' }), said, JSON.stringify(command));
  }
  assert.match(await t.call('host_invoke', { name: 'terminal.run', args: { command: 'pwd', cwd: 'relative' }, why: '试' }), /绝对路径/);
  assert.match(await t.call('host_invoke', { name: 'terminal.run', args: { command: 'pwd', cwd: '/no/such/dir' }, why: '试' }), /没有这个目录/);
  assert.match(await t.call('host_invoke', { name: 'terminal.run', args: { command: 'pwd', cwd: '/tmp\u2028' }, why: '试' }), /看不见的字符/);
  assert.deepEqual(t.cards.pending({ topicId: t.topic.id }), [], 'none of them reached a card');

  await assert.rejects(t.entry.invoke('terminal.run', { topicId: t.topic.id, command: 'true' }), { status: 409 }, 'not without a card');
  assert.equal((await post(`${t.host.url}/api/terminal/run`, { topicId: t.topic.id, command: 'true' })).status, 409, 'nor by the owner directly');
  const elsewhere = await plainFetch(`${t.host.url}/api/terminal/run`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://elsewhere.example' }, body: JSON.stringify({ topicId: t.topic.id, command: 'true' }),
  });
  assert.equal(elsewhere.status, 403, 'and never from elsewhere');

  const command = `printf 'AT:%s\\n' "$(pwd -P)"; echo "it's \\"quoted\\""; exit 3`;
  const id = await t.ask(command);
  const asked = t.card(id);
  assert.equal(asked.remember, undefined, 'never allowed from now on');
  assert.equal(asked.quorum, undefined, 'never signed by members');
  assert.equal(asked.items![0]!.fields!.find((one) => one.label === '目标')!.value, command, 'the card shows what runs, to the letter');
  assert.match(asked.items![0]!.fields!.find((one) => one.label === '影响')!.value, new RegExp(t.topic.dir));

  const path = await t.approve(id);
  assert.equal(t.card(id).live!.render, 'terminal');
  assert.match(t.cards.get(id)!.content, /执行：进行中，第一次打开终端时开始执行/);
  assert.deepEqual((await t.owners()).map((one) => one.id), [id], 'it waits for the owner to open it');
  const view = await open(path);
  await view.drained;
  assert.equal(view.exit?.code, 3);
  const done = await t.outcome(id);
  assert.equal(done.ok, false);
  assert.match(done.text!, /^命令失败，退出码 3。最后几行输出：\n/);
  assert.match(done.text!, new RegExp(`AT:${realpathSync(t.topic.dir)}`), 'in the topic folder');
  assert.match(done.text!, /it's "quoted"/, 'run as written');
  assert.equal(t.card(id).live, undefined, 'no longer running');
  assert.deepEqual(await t.owners(), [], 'and no longer waiting for the owner');
  assert.ok(t.cards.get(id)!.to.includes(t.ann.id), 'the requester is told');
});

test('success is said as done, and nothing of the output is told once anything was typed', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());

  const quiet = await t.ask('echo fine');
  await (await open(await t.approve(quiet))).drained;
  assert.deepEqual(await t.outcome(quiet), { ok: true, text: '已执行' });

  const typed = await t.ask('read -r answer; echo "GOT:$answer"; exit 1');
  const view = await open(await t.approve(typed));
  await view.input('hunter2\r');
  await view.drained;
  assert.match(view.output, /GOT:hunter2/, 'the owner sees it');
  const failed = await t.outcome(typed);
  assert.equal(failed.text, '命令失败，退出码 1。运行期间终端收到过输入，不附输出');
  assert.doesNotMatch(JSON.stringify(t.cards.get(typed)), /hunter2/, 'nor is it kept anywhere on the card');

  // A terminal's answer to a query counts as input too.
  const queried = await t.ask(`printf '\\033[c'; sleep 0.2; echo SECRET-ISH; exit 2`);
  const reply = await open(await t.approve(queried));
  await reply.input('\x1b[?1;2c');
  await reply.drained;
  assert.doesNotMatch((await t.outcome(queried)).text!, /SECRET-ISH/);
});

test('what ends a command that is not its own doing is said, and a card that is gone gets nothing', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const busy = await captureRegistrations(t.host.runtime, 'restart', 'registerBusy');
  const holding = async () => (await Promise.all([...busy.registered.values()].flat().map((check) => (check as RestartBusyCheck)()))).flat().filter(Boolean);

  const waiting = await t.ask('sleep 30');
  const neverOpened = await t.approve(waiting);
  assert.deepEqual(await holding(), [], 'waiting to be opened holds no restart');
  const running = await t.ask('sleep 31');
  const view = await open(await t.approve(running));
  assert.deepEqual(await holding(), ['机主的终端里正在执行「sleep 31」']);

  t.topics.archive(t.topic.id);
  await view.drained;
  assert.equal((await t.outcome(waiting)).text, '主题已归档，命令没有执行');
  assert.match((await t.outcome(running)).text!, /^主题已归档，命令在运行中被结束（被信号 \d+ 结束），可能只执行了一部分$/);
  assert.equal((await post(`${neverOpened}/stream`)).status, 204, 'it never starts afterwards');
  assert.deepEqual(await holding(), []);

  // The card is deleted: the command ends, and nothing is written to a card that is not there.
  t.topics.unarchive(t.topic.id);
  const deleted = await t.ask('sleep 32');
  const gone = await open(await t.approve(deleted));
  t.messages.remove(deleted, 'owner');
  await gone.drained;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(t.cards.get(deleted), undefined);
  assert.deepEqual(await t.owners(), []);

  // A topic moved to the trash may come back: its card says what happened, and runs no more.
  const trashed = await t.ask('sleep 36');
  await t.approve(trashed);
  t.topics.remove(t.topic.id);
  assert.equal((await t.outcome(trashed)).text, '主题已删除，命令没有执行');
  assert.equal(t.card(trashed).live, undefined);
  await busy.restore();
});

test('a command that could not start says why, apart from one that never ran', async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const dir = testDirectory('hostlet-terminal-run-cwd-');
  const id = await t.ask('echo hi', { cwd: dir });
  const path = await t.approve(id);
  // The directory goes after the approval and before the owner opens the terminal.
  rmSync(dir, { recursive: true, force: true });
  const response = await post(`${path}/stream`);
  assert.equal(response.status, 409);
  assert.equal((await t.outcome(id)).text, `命令没能启动：工作目录不在了：${dir}`);
  assert.equal(t.card(id).live, undefined);
  assert.deepEqual(await t.owners(), []);
});

test('a step can say on its card that it is running, until what it did is written', async (ctx) => {
  const hold = Promise.withResolvers<void>();
  let step: { card?: string } = {};
  const demo: Plugin = {
    name: 'demo-live',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('demo', 'demo'));
      ctx.effect(entry.op({
        name: 'demo.long', about: 'long', http: ['POST', '/api/demo/long'], agent: 'approve',
        async run(_args, caller) {
          step = { card: caller.approvalCard };
          ctx.when('cards')!.report(caller.approvalCard!, { live: { render: 'demo', data: { note: 'running' } } });
          await hold.promise;
        },
      }));
    },
  };
  const t = await runHost(undefined, [demo]);
  ctx.after(() => t.close());
  const receipt = await t.call('host_invoke', { name: 'demo.long', why: '慢慢来' });
  const id = /消息 (msg_\w+)/.exec(receipt)![1]!;

  assert.throws(() => t.cards.report(id, { live: { render: 'demo', data: {} } }), /还没有答/, 'not before it is approved');
  t.cards.answer(id, 'owner', { rev: t.card(id).rev, approved: true });
  await until(() => !!t.card(id).live, 'running');
  assert.equal(step.card, id);
  assert.throws(() => t.cards.report(id, { outcome: { ok: true }, live: { render: 'demo', data: {} } }), /只有已批准/, 'not with an outcome');
  assert.throws(() => t.cards.report(id, { live: { render: '', data: {} } }), /render/);
  t.cards.report(id, { live: null });
  assert.equal(t.card(id).live, undefined, 'cleared');
  t.cards.report(id, { live: { render: 'demo', data: { note: 'again' } } });
  t.cards.report(id, { results: { [t.card(id).items![0]!.id]: { ok: true } } });
  assert.equal(t.card(id).live, undefined, 'a step result written ends it');
  t.cards.report(id, { live: { render: 'demo', data: { note: 'last' } } });

  await t.host.runtime.reload('cards');
  await t.host.runtime.reload('host-api');
  assert.deepEqual((await t.owners()).map((one) => one.id), [id], 'still waiting for the owner after the reloads');
  hold.resolve();
  assert.deepEqual(await t.outcome(id), { ok: true, text: '已执行' });
  assert.equal(t.card(id).live, undefined);
  await until(() => t.cards.get(id)!.to.includes(t.ann.id), 'the requester to be told');

  const rejected = /消息 (msg_\w+)/.exec(await t.call('host_invoke', { name: 'demo.long', why: '再来' }))![1]!;
  t.cards.answer(rejected, 'owner', { rev: t.card(rejected).rev, approved: false });
  assert.throws(() => t.cards.report(rejected, { live: { render: 'demo', data: {} } }), /只有已批准/, 'not on a rejected card');
});

test('a running step leaves the owner\'s cards while its topic is in the trash', async (ctx) => {
  const demo: Plugin = {
    name: 'demo-live',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('demo', 'demo'));
      ctx.effect(entry.op({
        name: 'demo.long', about: 'long', http: ['POST', '/api/demo/long'], agent: 'approve',
        async run(_args, caller) {
          ctx.when('cards')!.report(caller.approvalCard!, { live: { render: 'demo', data: { note: 'running' } } });
          await new Promise(() => {});
        },
      }));
    },
  };
  const t = await runHost(undefined, [demo]);
  ctx.after(() => t.close());
  const pushed: string[][] = [];
  t.watchPush('cards', (change) => pushed.push((change as { items: Message[] }).items.map((m) => m.id)));
  const id = /消息 (msg_\w+)/.exec(await t.call('host_invoke', { name: 'demo.long', why: '慢慢来' }))![1]!;
  t.cards.answer(id, 'owner', { rev: t.card(id).rev, approved: true });
  await until(() => !!t.card(id).live, 'running');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(pushed.at(-1), [id]);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  t.topics.remove(t.topic.id);
  await tick();
  assert.deepEqual(pushed.at(-1), [], 'moved to the trash');
  t.topics.restore(t.topic.id);
  await tick();
  assert.deepEqual(pushed.at(-1), [id], 'restored');
  t.topics.remove(t.topic.id);
  t.topics.purge(t.topic.id);
  await tick();
  assert.deepEqual(pushed.at(-1), []);
  assert.deepEqual(await t.owners(), []);
});

test('reloading the cards and approval plugins while a command runs still writes its outcome and tells the requester', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const id = await t.ask('read -r go; exit 0');
  const view = await open(await t.approve(id));
  await t.host.runtime.reload('cards');
  await t.host.runtime.reload('host-api');
  assert.deepEqual((await t.owners()).map((one) => one.id), [id]);
  await view.input('\r');
  await view.drained;
  assert.deepEqual(await t.outcome(id), { ok: true, text: '已执行' });
  await until(() => t.cards.get(id)!.to.includes(t.ann.id), 'the requester to be told');

  const stopped = await t.ask('sleep 33');
  const running = await open(await t.approve(stopped));
  await t.host.runtime.disable('terminal');
  await running.drained;
  assert.match((await t.outcome(stopped)).text!, /^终端插件已停用，命令在运行中被结束/);
  await t.host.runtime.enable('terminal');
});

test('a command the host stops with is left to the restart, which says its outcome is unconfirmed', { skip: process.platform === 'win32' }, async (ctx) => {
  const home = testDirectory('hostlet-terminal-run-');
  const t = await runHost(home);
  const started = await t.ask('sleep 34');
  const view = await open(await t.approve(started));
  const unopened = await t.ask('sleep 35');
  await t.approve(unopened);
  await t.close(true);
  await view.drained;

  const again = await testHost(home);
  ctx.after(() => again.close());
  const cards = again.host.runtime.get('cards');
  for (const id of [started, unopened]) {
    const card = cards.get(id)!.parts[0] as Card;
    assert.deepEqual([card.outcome?.ok, card.outcome?.unconfirmed, card.live], [false, true, undefined], id);
    assert.ok(cards.get(id)!.to.includes(t.ann.id), 'the requester is told');
  }
  assert.deepEqual(await again.host.runtime.get('entry').invoke('cards.pending', {}), []);
});

test('a paired remote console reaching the host through entry.dispatch can approve, stream, type and finish a command', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const gateway = createServer((req, res) => { void t.entry.dispatch(req, res); });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  ctx.after(() => new Promise<void>((resolve) => gateway.close(() => resolve())));
  const remoteBase = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  const remotePost = (path: string, args = {}) => plainFetch(`${remoteBase}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://pwa.example:8443' }, body: JSON.stringify(args),
  });

  const id = await t.ask('read -r secret; printf "LEN:%s\\n" "${#secret}"; exit 0');
  const answered = await remotePost(`/api/cards/${id}/answer`, { rev: t.card(id).rev, approved: true });
  assert.equal(answered.status, 200, await answered.text());
  await until(() => !!t.card(id).live, 'running live terminal on card');
  const livePath = t.card(id).live!.data.path as string;

  const stream = await remotePost(`${livePath}/stream`);
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('x-accel-buffering'), 'no');
  assert.equal(stream.headers.get('x-content-type-options'), 'nosniff');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  const view = { attachment: '', output: '', exit: undefined as { code: number; signal?: number } | undefined };
  const ready = Promise.withResolvers<void>();
  const drained = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += value;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type === 'ready') { view.attachment = frame.attachment; view.output = frame.output; ready.resolve(); }
        if (frame.type === 'output') view.output += frame.data;
        if (frame.type === 'exit') view.exit = frame;
      }
    }
  })();
  await ready.promise;
  assert.equal((await remotePost(`${livePath}/resize`, { attachment: view.attachment, cols: 48, rows: 16 })).status, 200);
  assert.equal((await remotePost(`${livePath}/input`, { attachment: view.attachment, data: 'p@ssword!\r' })).status, 200);
  await drained;
  assert.equal(view.exit?.code, 0);
  assert.match(view.output, /LEN:9/);
  assert.deepEqual(await t.outcome(id), { ok: true, text: '已执行' });
  assert.equal(t.card(id).live, undefined);
  assert.ok(t.cards.get(id)!.to.includes(t.ann.id), 'the requester is told');
});

test('a displaced terminal page stays manually reattached on foreground or SSE reopen so the active page keeps input', { skip: process.platform === 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const id = await t.ask('read -r line; printf "GOT:%s\\n" "$line"; exit 0');
  const liveUrl = await t.approve(id);
  const livePath = new URL(liveUrl).pathname;

  type TerminalView = {
    update(): void;
    dispose(): void;
    models: { hlTerminal(): { tone: string | null; canAttach: boolean; screen?: { id: string } } };
    actions: { hlTerminalAttach(): void };
    events?: { open?(): void };
  };
  const { default: terminalConsole } = await import(new URL('../src/plugins/terminal/console/view.mjs', import.meta.url).href) as {
    default: (ui: Record<string, unknown>) => TerminalView;
  };
  const originalFetch = globalThis.fetch;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const origin = t.host.url;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => originalFetch(
    typeof input === 'string' && input.startsWith('/') ? new URL(input, origin) : input,
    init,
  )) as typeof globalThis.fetch;
  const makePage = () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    (globalThis as { document?: unknown }).document = doc;
    const plugin = terminalConsole({
      dialogState: () => ({ result: { kind: 'terminal', data: { path: livePath }, title: 'Review' } }),
      io: () => () => {},
      registerTerminal: () => () => {},
      render: () => {},
      drawSoon: () => {},
      emit: () => {},
      tc: (key: string) => key,
    });
    return { doc, plugin };
  };
  const a = makePage();
  const b = makePage();
  ctx.after(() => {
    a.plugin.dispose();
    b.plugin.dispose();
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  });

  a.plugin.update();
  await until(() => a.plugin.models.hlTerminal().tone === 'ok', 'page A connected');
  b.plugin.update();
  await until(() => b.plugin.models.hlTerminal().tone === 'ok' && a.plugin.models.hlTerminal().canAttach, 'page B took over and page A got EOF');
  const bAttachment = b.plugin.models.hlTerminal().screen!.id;
  assert.equal((await post(`${liveUrl}/resize`, { attachment: bAttachment, cols: 70, rows: 20 })).status, 200);

  // Page A coming back to foreground or seeing an SSE reopen must not steal B's active attachment.
  a.doc.dispatchEvent(new Event('visibilitychange'));
  a.plugin.events?.open?.();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(a.plugin.models.hlTerminal().canAttach, true, 'page A remains disconnected until manually reattached');
  assert.equal(b.plugin.models.hlTerminal().tone, 'ok', 'page B remains connected');
  assert.equal((await post(`${liveUrl}/resize`, { attachment: bAttachment, cols: 72, rows: 22 })).status, 200, 'page B still owns resize');
  assert.equal((await post(`${liveUrl}/input`, { attachment: bAttachment, data: 'hello\r' })).status, 200, 'page B still owns input');
  assert.deepEqual(await t.outcome(id), { ok: true, text: '已执行' });
});

test('on Windows the command line reaches cmd.exe as it was written', { skip: process.platform !== 'win32' }, async (ctx) => {
  const t = await runHost();
  ctx.after(() => t.close());
  const id = await t.ask(`echo it's "quoted" & exit /b 3`);
  await (await open(await t.approve(id))).drained;
  const done = await t.outcome(id);
  assert.match(done.text!, /退出码 3/);
  assert.match(done.text!, /it's "quoted"/);
});
