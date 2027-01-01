import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { commandShim, npmShim } from './fixtures/command-shim.ts';
import { plainFetch, testHost, until } from './helpers.ts';

function post(path: string, args = {}) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
}

async function attach(path: string) {
  const response = await post(`${path}/stream`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  const next = async () => {
    while (!pending.includes('\n')) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      pending += value;
    }
    const end = pending.indexOf('\n');
    const frame = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return frame;
  };
  const ready = await next();
  assert.equal(ready.type, 'ready');
  const { attachment } = ready as { attachment: string };
  const view = { attachment, output: ready.output as string, exit: undefined as { code: number; signal?: number } | undefined };
  const drained = (async () => {
    for (let frame = await next(); frame; frame = await next()) {
      if (frame.type === 'output') view.output += frame.data;
      if (frame.type === 'exit') view.exit = frame;
    }
  })();
  return Object.assign(view, {
    drained,
    async detach() { await reader.cancel(); await drained; },
    async input(data: string) { assert.equal((await post(`${path}/input`, { attachment, data })).status, 200); },
    async pid() {
      // A newly started shell can print its prompt after the PTY echoes our input.
      const offset = view.output.length;
      await this.input('printf "\\nSHELL_PID=%s\\n" "$$"\r');
      const match = () => /(?:^|\n)SHELL_PID=(\d+)\r?\n/.exec(view.output.slice(offset));
      await until(() => !!match(), 'shell PID');
      return Number(match()![1]);
    },
  });
}

function gone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; throw error; }
}

test('only the loopback console can open, attach or send input, and topic files have an opaque origin', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Private terminal' });
  const path = `${t.host.url}/api/topics/${topic.id}`;
  const shell = `${path}/terminal`;
  const origin = t.host.url;
  const other = origin.replace('127.0.0.1', 'localhost');
  for (const action of ['open', 'stream', 'input', 'resize', 'close']) {
    for (const headers of [{}, { origin: 'null' }, { origin: 'http://elsewhere.example' }, { origin: other }] as Record<string, string>[]) {
      assert.equal((await plainFetch(`${shell}/${action}`, { method: 'POST', headers })).status, 403, action);
    }
  }
  assert.equal((await fetch(`${shell}/stream`)).status, 404);
  assert.equal((await post(`${shell}/stream`)).status, 204);
  const member = t.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
  await assert.rejects(t.host.runtime.get('entry').invoke('terminal.open', { id: topic.id }, { member, topicId: topic.id }), { status: 403 });

  assert.equal((await post(`${shell}/open`, { cwd: '/' })).status, 400);
  assert.equal((await post(`${shell}/open`, { data: 'x'.repeat(128 * 1024) })).status, 413);

  writeFileSync(join(topic.dir, 'index.html'), '<p>Project page</p>');
  await fetch(`${path}/files`);
  const project = await fetch(`${t.host.url}/p/${topic.id}/0/index.html`);
  assert.match(await project.text(), /^<p>Project page<\/p>\n<script>/);
  assert.equal(project.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms allow-downloads');
  assert.equal(project.headers.get('x-content-type-options'), 'nosniff');
  await t.close();
});

test('a topic keeps its PTY through detach and cleans it up on exit, deletion, plugin stop and host shutdown', { skip: process.platform === 'win32' }, async () => {
  process.env.SHELL = '/bin/sh';
  const t = await testHost();
  const a = t.topics.create({ title: 'Terminal A' });
  const b = t.topics.create({ title: 'Terminal B' });
  const path = (id: string) => `${t.host.url}/api/topics/${id}/terminal`;
  const one = path(a.id), two = path(b.id);
  assert.equal((await post(`${one}/stream`)).status, 204);
  assert.equal((await post(`${one}/open`)).status, 200);
  const first = await attach(one);
  const pid = await first.pid();
  assert.equal((await post(`${one}/open`)).status, 200);
  assert.equal((await post(`${one}/resize`, { attachment: first.attachment, cols: 101, rows: 32 })).status, 200);
  assert.equal((await post(`${one}/resize`, { attachment: first.attachment, cols: 1, rows: 32 })).status, 400);
  assert.equal((await post(`${one}/input`, { attachment: first.attachment, data: 'x'.repeat(65537) })).status, 413);
  await first.input('test -t 0 && printf "\\nPTY_A:%s\\n" "$(pwd -P)"; stty size\r');
  await until(() => first.output.includes(`\nPTY_A:${realpathSync(a.dir)}\r\n32 101\r\n`), 'PTY directory and size');

  await first.input("sh -c 'printf \"\\nCHILD_PID=%s\\n\" \"$$\"; exec sleep 30'\r");
  const childPid = () => /\nCHILD_PID=(\d+)\r?\n/.exec(first.output);
  await until(() => !!childPid(), 'foreground sleep');
  await first.input('\x03');
  await until(() => gone(Number(childPid()![1])), 'Ctrl+C reaps the foreground job');
  await first.detach();
  assert.equal((await post(`${two}/stream`)).status, 204);
  assert.equal((await post(`${two}/open`)).status, 200);
  const second = await attach(two);
  const secondPid = await second.pid();
  assert.notEqual(secondPid, pid);
  assert.ok(!second.output.includes(`PTY_A:${realpathSync(a.dir)}`));
  assert.equal((await post(`${two}/input`, { attachment: first.attachment, data: 'exit\r' })).status, 409);

  const resumed = await attach(one);
  assert.notEqual(resumed.attachment, first.attachment);
  assert.equal((await post(`${one}/input`, { attachment: first.attachment, data: 'exit\r' })).status, 409);
  assert.equal(await resumed.pid(), pid);
  await resumed.input('exit 7\r');
  await resumed.drained;
  assert.equal(resumed.exit?.code, 7);
  assert.ok(gone(pid));
  assert.equal((await post(`${one}/stream`)).status, 204);
  assert.deepEqual(t.history(a.id), []);
  assert.deepEqual(t.history(b.id), []);

  t.topics.remove(b.id);
  await second.drained;
  assert.ok(gone(secondPid));
  assert.equal((await post(`${two}/stream`)).status, 404);
  assert.equal((await post(`${one}/open`)).status, 200);
  const reopened = await attach(one);
  const reopenedPid = await reopened.pid();
  assert.notEqual(reopenedPid, pid);
  await t.host.runtime.disable('terminal');
  await reopened.drained;
  assert.ok(gone(reopenedPid));
  assert.equal((await post(`${one}/stream`)).status, 404);
  await t.host.runtime.enable('terminal');
  assert.equal((await post(`${one}/open`)).status, 200);
  const final = await attach(one);
  const finalPid = await final.pid();
  await t.close();
  await final.drained;
  assert.ok(gone(finalPid));
});

test('command terminal resolves exited with exit code and ANSI-stripped tail output even after viewer detaches', { skip: process.platform === 'win32' }, async () => {
  const t = await testHost();
  try {
    const svc = t.host.runtime.get('terminal');
    const cmd = svc.command(
      [process.execPath, '-e', 'console.log("\\x1b[31mLINE_ONE\\x1b[0m"); setTimeout(() => { console.error("LINE_TWO"); process.exit(5); }, 150);'],
      tmpdir(),
      {},
    );
    const view = await attach(`${t.host.url}${cmd.path}`);
    await until(() => view.output.includes('LINE_ONE'), 'first output before detach');
    await view.detach();
    const exit = await cmd.exited;
    assert.equal(exit.code, 5);
    assert.match(exit.tail, /LINE_ONE/);
    assert.match(exit.tail, /LINE_TWO/);
    assert.doesNotMatch(exit.tail, /\x1b\[/);
  } finally {
    await t.close();
  }
});

test('a command terminal finds a command by name as a shell does, a Windows launcher included', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet terminal command-'));
  writeFileSync(join(dir, 'cli.mjs'), 'console.log(`GOT:${JSON.stringify(process.argv.slice(2))}`); process.exit(4);');
  if (process.platform === 'win32') writeFileSync(join(dir, 'npm-cli.cmd'), npmShim('cli.mjs', 'node'));
  else commandShim(dir, 'npm-cli', [join(dir, 'cli.mjs')]);
  commandShim(dir, 'plain-cli', [join(dir, 'cli.mjs')]);
  const host = await testHost();
  t.after(async () => { await host.close(); rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: `${dir}${delimiter}${process.env.PATH}` };
  const held = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort').length;
  const before = held();
  for (const [name, args] of [['npm-cli', ['a="b"', 'c d']], ['plain-cli', ['install', '@demo/cli@latest']]] as const) {
    const command = host.host.runtime.get('terminal').command([name, ...args], dir, env);
    await attach(`${host.host.url}${command.path}`);
    const exit = await command.exited;
    assert.equal(exit.code, 4, exit.tail);
    assert.ok(exit.tail.includes(`GOT:${JSON.stringify(args)}`), exit.tail);
  }
  await until(() => held() <= before, 'finished terminals leave no worker thread behind');
});
