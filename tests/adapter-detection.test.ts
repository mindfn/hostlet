import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testHost, until } from './helpers.ts';

test('each built-in quick-add template has an English name and colour, and its members are shown with the client mark', async () => {
  const t = await testHost();
  const expected = { agy: 'Pollux', claude: 'Clay', codex: 'Dex', kimi: 'Umbra', opencode: 'Tilde', echo: 'Echo' };
  const adapters = new Map(t.instances.adapters().map(({ name, adapter }) => [name, adapter]));
  const productMarks = { agy: '/clients/agy.svg', claude: '/clients/claude.svg', codex: '/clients/codex.svg', kimi: '/clients/kimi.svg', opencode: '/clients/opencode.svg' };
  const builtin = JSON.parse(readFileSync(new URL('../src/plugins/builtin.json', import.meta.url), 'utf8')) as { installed: { id: string }[] };
  assert.equal(builtin.installed.some((p) => p.id === 'adapter-devin' || p.id === 'adapter-echo'), false, 'Devin and Echo ship as external plugins');
  assert.equal(adapters.has('devin'), false, 'Devin is not bundled as a built-in adapter');
  for (const [id, icon] of Object.entries(productMarks)) {
    assert.equal(adapters.get(id)?.icon, icon, id);
    assert.ok(existsSync(new URL('../console' + icon, import.meta.url)), icon);
  }
  assert.equal(adapters.get('echo')?.icon, undefined, 'a client without a declared product mark keeps the initial avatar');
  for (const [id, name] of Object.entries(expected)) {
    const template = adapters.get(id)?.memberTemplate;
    assert.ok(template && typeof template.color === 'object', id);
    assert.equal('avatarPath' in template, false, `${id} brings no picture of its own`);
    assert.equal(template.name, name);
    assert.equal(template.options?.handoffAt, 0.85, id);
  }
  const draft = { ...adapters.get('echo')!.memberTemplate, adapter: 'echo', handle: 'echo' };
  const save = (body: object) => fetch(t.host.url + '/api/members', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const created = await save(draft);
  assert.equal(created.status, 200);
  const member = await created.json();
  const renamed = await save({ id: member.id, adapter: 'echo', handle: 'echo', name: 'Renamed' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(t.members.get(member.id)?.color, draft.color);
  type Row = { id: string; icon?: string; avatarPath?: string };
  const rows = async () => new Map((await (await fetch(t.host.url + '/api/members')).json() as Row[]).map((row) => [row.id, row]));
  const codex = t.members.save({ name: 'Dex', adapter: 'codex' }), gone = t.members.save({ name: 'Gone', adapter: 'not-installed' });
  const listed = await rows();
  assert.deepEqual([listed.get(codex.id)?.icon, listed.get(codex.id)?.avatarPath], ['/clients/codex.svg', '/clients/codex.svg']);
  assert.equal(t.members.get(codex.id)?.avatarPath, undefined, 'only the rows given out name the mark');
  assert.equal((await fetch(t.host.url + '/clients/codex.svg')).status, 200);
  assert.equal((await (await fetch(t.host.url + '/api/members/' + codex.id)).json()).icon, '/clients/codex.svg');
  for (const id of [member.id, gone.id]) assert.equal('icon' in listed.get(id)! || 'avatarPath' in listed.get(id)!, false, 'a client without a mark, or one that is not there, leaves the initial');
  assert.doesNotMatch(readFileSync(join(t.home, 'members.json'), 'utf8'), /clients\/codex/, 'the mark is looked up, not stored with the member');
  await t.close();
});

test('client detection shares in-flight probes and lets topic drafts be read', { skip: process.platform === 'win32' }, async () => {
  const t = await testHost();
  const path = process.env.PATH;
  try {
    const { url } = t.host;
    const topic = t.topics.create({ title: 'draft during client detection' });
    t.topics.saveDraft(topic.id, 0, 'unsent draft');
    const bin = join(t.home, 'bin');
    mkdirSync(bin);
    const fixture = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fixture('which', '[ -x "${0%/*}/$1" ]');
    fixture('agy', [
      'echo started >> "$0.started"',
      'while [ ! -f "$0.release" ]; do /bin/sleep 0.01; done',
      'printf "\\n  fixture-1  \\r\\nother line\\n"',
    ].join('\n'));
    fixture('codex', 'echo ignored-version; exit 1');
    fixture('kimi', 'echo warning >&2');
    fixture('opencode', 'echo partial-version; exec /bin/sleep 20');
    process.env.PATH = bin;

    let lists = 0;
    const echo = t.instances.adapters().find(({ name }) => name === 'echo')!.adapter;
    t.registerAdapter('list-observer', {
      ...echo,
      async detect() {
        lists++;
        return { installed: true };
      },
    });
    const listAdapters = async () => {
      const response = await fetch(`${url}/api/adapters`);
      assert.equal(response.status, 200);
      const adapters = await response.json() as { name: string; detected: unknown }[];
      return Object.fromEntries(adapters.map((adapter) => [adapter.name, adapter.detected]));
    };
    const readDraft = async () => {
      try {
        await until(() => lists === 2 && existsSync(join(bin, 'agy.started')), 'both listings and the version process to start');
        const response = await fetch(`${url}/api/topics/${topic.id}/draft`);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).text, 'unsent draft');
      } finally {
        // The version command can only succeed after the host has answered the draft request.
        writeFileSync(join(bin, 'agy.release'), '');
      }
    };
    const [detected, alsoDetected] = await Promise.all([listAdapters(), listAdapters(), readDraft()]);
    assert.deepEqual(alsoDetected, detected);
    assert.equal(readFileSync(join(bin, 'agy.started'), 'utf8'), 'started\n');
    assert.deepEqual(detected.agy, { installed: true, version: 'fixture-1' });
    assert.deepEqual(detected.claude, { installed: false, note: '没有找到 claude 命令' });
    assert.deepEqual(detected.codex, { installed: true });
    assert.deepEqual(detected.kimi, { installed: true });
    assert.deepEqual(detected.opencode, { installed: true });

    fixture('claude', 'echo new-install');
    fixture('opencode', 'echo fresh-version');
    const fresh = await listAdapters();
    assert.deepEqual(fresh.claude, { installed: true, version: 'new-install' });
    assert.deepEqual(fresh.opencode, { installed: true, version: 'fresh-version' });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await t.close();
  }
});
