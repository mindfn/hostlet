import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { plainFetch, testDirectory, testHost } from './helpers.ts';

test('browser opening accepts only HTTP(S) from the same-origin loopback console', async () => {
  const t = await testHost();
  const origin = t.host.url, base = origin + '/api/console/browser', path = base + '/open';
  const post = (url: string, headers: Record<string, string> = { origin }) =>
    plainFetch(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  for (const headers of [{}, { origin: 'null' }, { origin: 'https://elsewhere.invalid' }, { origin: origin.replace('127.0.0.1', 'localhost') }]) {
    assert.equal((await post('https://example.invalid/', headers as Record<string, string>)).status, 403);
  }
  assert.equal((await plainFetch(base + '/options', { method: 'POST' })).status, 403);
  assert.equal((await plainFetch(base, { method: 'PUT' })).status, 403);
  for (const url of ['/p/example.html', 'file:///tmp/page.html', 'javascript:alert(1)', 'mailto:person@example.invalid']) {
    assert.equal((await post(url)).status, 400);
  }
  const member = t.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Browser boundary' });
  await assert.rejects(t.host.runtime.get('entry').invoke('console.open_browser', { url: 'https://example.invalid/' },
    { member, topicId: topic.id }), { status: 403 });
  await t.close();
});

test('macOS presents registered browser names and launches the stored choice with a single URL argument',
  { skip: process.platform !== 'darwin' }, async (test) => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const execFile = childProcess.execFile;
    const native = { id: 'org.example.browser', label: 'Registered browser', target: 'org.example.browser' };
    test.mock.method(childProcess, 'execFile', ((command: string, args: string[], options: childProcess.ExecFileOptionsWithStringEncoding,
      done: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) => {
      if (command === '/usr/bin/osascript') {
        queueMicrotask(() => done(null, JSON.stringify([native, native]), ''));
        return;
      }
      if (command === '/usr/bin/open') {
        calls.push({ command, args });
        queueMicrotask(() => done(null, '', ''));
        return;
      }
      return execFile(command, args, options, done);
    }) as typeof childProcess.execFile);
    const t = await testHost();
    const base = t.host.url + '/api/console/browser';
    const setting = await (await fetch(base + '/options', { method: 'POST' })).json();
    assert.deepEqual(setting, { value: 'system', options: [['system', '跟随系统'], [native.id, native.label]] });
    const url = 'https://example.invalid/a%20b?one=1&two=2#section';
    const json = { 'content-type': 'application/json' };
    const open = () => fetch(base + '/open', { method: 'POST', headers: json, body: JSON.stringify({ url }) });
    const select = (browser: string) => fetch(base, { method: 'PUT', headers: json, body: JSON.stringify({ browser }) });
    assert.equal((await open()).status, 200);
    assert.deepEqual(calls.pop(), { command: '/usr/bin/open', args: [url] });
    assert.equal((await select('/tmp/arbitrary.app')).status, 400);
    assert.equal((await select(native.id)).status, 200);
    const saved = join(t.home, 'plugins', 'console', 'settings.json');
    assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')), { browser: native.id });
    assert.equal((await open()).status, 200);
    assert.deepEqual(calls.pop(), { command: '/usr/bin/open', args: ['-b', native.id, url] });
    assert.equal((await select('system')).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')), {});
    assert.equal((await open()).status, 200);
    assert.deepEqual(calls.pop(), { command: '/usr/bin/open', args: [url] });
    await t.close();
  });

test('the built-in browser is a choice only on the desktop shell\'s local socket, where opening is left to the shell',
  { skip: process.platform === 'win32' }, async (suite) => {
    const previous = process.env.HOSTLET_LISTEN;
    suite.after(() => { if (previous === undefined) delete process.env.HOSTLET_LISTEN; else process.env.HOSTLET_LISTEN = previous; });
    const url = 'https://example.invalid/';

    process.env.HOSTLET_LISTEN = join(testDirectory('sock-'), 'h.sock');
    const shell = await testHost();
    const onShell = shell.host.runtime.get('entry');
    await onShell.invoke('console.browser_set', { browser: 'builtin' });
    assert.deepEqual(JSON.parse(readFileSync(join(shell.home, 'plugins', 'console', 'settings.json'), 'utf8')), { browser: 'builtin' });
    assert.deepEqual(await onShell.invoke('console.open_browser', { url }), { open: 'builtin' });
    await shell.close();

    delete process.env.HOSTLET_LISTEN;
    const web = await testHost();
    await assert.rejects(web.host.runtime.get('entry').invoke('console.browser_set', { browser: 'builtin' }), { status: 400 });
    await web.close();
  });
