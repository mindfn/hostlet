import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MemoryNote, MemoryService, NoteRead } from 'hostlet/sdk';
import { plainFetch, testDirectory, testHost } from './helpers.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/migrate-global-notes.mjs', import.meta.url));

async function waitReady(memory: MemoryService, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await memory.status()).sync.state === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('memory did not become ready in time');
}

function runMigrate(home: string, ...extra: string[]) {
  return JSON.parse(execFileSync(process.execPath, [SCRIPT, '--home', home, ...extra], { encoding: 'utf8' })) as {
    home: string;
    dryRun: boolean;
    status: string;
    files: { name: string; action: string; lines: number; sha256: string }[];
  };
}

async function req(t: Awaited<ReturnType<typeof testHost>>, path: string, method = 'GET', body?: unknown) {
  return plainFetch(t.host.url + path, {
    method,
    headers: { origin: t.host.url, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(t: Awaited<ReturnType<typeof testHost>>, topicId: string, memberId: string, name: string, args: object = {}) {
  const member = t.members.get(memberId)!;
  const servers = (await t.host.runtime.serial('session.mcp', { topicId, member })).flat();
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const res = await plainFetch(url!, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const payload = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: payload.result.content[0]!.text, isError: payload.result.isError === true };
}

test('notes plugin is standalone foundation storage with CRUD, listing, events, and home-root global file', async (t) => {
  const h = await testHost();
  t.after(() => h.close());

  const info = await (await req(h, '/api/plugins/notes')).json() as { foundation?: true; state: string };
  assert.equal(info.foundation, true);
  assert.equal(info.state, 'started');

  const notes = h.host.runtime.get('notes');
  const ann = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = h.topics.create({ title: 'Parent' });
  const child = h.topics.create({ title: 'Child', parentId: parent.id });

  const changed: { id: string; version: number; state: string }[] = [];
  const removed: string[] = [];
  await h.host.runtime.load({
    name: 'test-note-observer',
    start(ctx) {
      ctx.on('note.changed', ({ note }) => changed.push({ id: note.id, version: note.version, state: note.state }));
      ctx.on('note.removed', ({ note }) => removed.push(note.id));
    },
  });

  // Global notes live at <home>/notes.jsonl, never <home>/plugins/memory/notes.jsonl.
  const addGlobal = await req(h, '/api/notes', 'POST', { text: 'Global rule', title: 'Rule', tags: ['policy'] });
  assert.equal(addGlobal.status, 200);
  const globalNote = await addGlobal.json() as MemoryNote;
  assert.equal(globalNote.topicId, null);
  assert.equal(existsSync(join(h.home, 'notes.jsonl')), true);
  assert.equal(existsSync(join(h.home, 'plugins', 'memory', 'notes.jsonl')), false);
  assert.match(readFileSync(join(h.home, 'notes.jsonl'), 'utf8'), /Global rule/);

  // Topic note lives at topics/<id>/notes.jsonl.
  const addChild = await req(h, '/api/notes', 'POST', { topicId: child.id, text: 'Child finding', tags: ['obs'] });
  assert.equal(addChild.status, 200);
  const childNote = await addChild.json() as MemoryNote;
  assert.equal(existsSync(join(child.dir, 'notes.jsonl')), true);

  // Scoped listing via HTTP and member host_invoke.
  assert.equal((await (await req(h, '/api/notes?scope=all')).json() as NoteRead[]).length, 2);
  assert.deepEqual(
    (await (await req(h, `/api/notes?scope=topic&topicId=${child.id}`)).json() as NoteRead[]).map((n) => n.id),
    [childNote.id],
  );
  assert.deepEqual(
    (await (await req(h, `/api/notes?scope=subtree&topicId=${parent.id}`)).json() as NoteRead[]).map((n) => n.id),
    [childNote.id],
  );
  assert.deepEqual(await (await req(h, `/api/notes?scope=topic&topicId=${parent.id}`)).json(), []);

  // Update emits note.changed only when version advances; no-op and baseVersion conflict do not emit.
  const beforeNoop = changed.length;
  const noop = await (await req(h, `/api/notes/${globalNote.id}`, 'PATCH', {})).json() as { conflict: boolean; note: MemoryNote };
  assert.equal(noop.conflict, false);
  assert.equal(noop.note.version, 1);
  assert.equal(changed.length, beforeNoop);

  const conflict = await (await req(h, `/api/notes/${globalNote.id}`, 'PATCH', { text: 'Stale', baseVersion: 99 })).json() as { conflict: boolean; note: MemoryNote };
  assert.equal(conflict.conflict, true);
  assert.equal(changed.length, beforeNoop);

  const updated = await (await req(h, `/api/notes/${globalNote.id}`, 'PATCH', {
    text: 'Global rule v2', state: 'retired', reason: 'superseded', replacedBy: childNote.id, baseVersion: 1,
  })).json() as { conflict: boolean; note: MemoryNote };
  assert.equal(updated.conflict, false);
  assert.equal(updated.note.version, 2);
  assert.equal(updated.note.state, 'retired');
  assert.equal(updated.note.replacedBy, childNote.id);
  assert.equal(changed.length, beforeNoop + 1);
  assert.deepEqual(changed.at(-1), { id: globalNote.id, version: 2, state: 'retired' });

  // notes.get returns note + optional history; accessible to members via host_invoke.
  const readHist = await mcpCall(h, child.id, ann.id, 'host_invoke', { name: 'notes.get', args: { id: globalNote.id, history: true } });
  assert.equal(readHist.isError, false);
  const parsedRead = JSON.parse(readHist.text) as NoteRead;
  assert.equal(parsedRead.version, 2);
  assert.equal(parsedRead.replacedBy, childNote.id);
  assert.deepEqual(parsedRead.history?.map((v) => v.version), [1, 2]);

  // Remove emits note.removed and returns 404 on subsequent notes.get.
  const del = await req(h, `/api/notes/${globalNote.id}`, 'DELETE');
  assert.equal(del.status, 200);
  assert.deepEqual(removed, [globalNote.id]);
  assert.equal((await req(h, `/api/notes/${globalNote.id}`)).status, 404);
  assert.equal(notes.get(globalNote.id), undefined);
});

test('notes keeps working while memory plugin is disabled and memory reconciles + tracks events once enabled', async (t) => {
  const h = await testHost();
  t.after(() => h.close());

  const ann = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = h.topics.create({ title: 'Standalone Notes' });

  // Disable memory plugin completely.
  await h.host.runtime.disable('fts-tree');
  assert.equal(h.host.runtime.implementations('memory').length, 0);
  assert.equal(h.host.runtime.has('notes'), true);

  // Member can still write, update, read, and list notes through the standalone notes module.
  const added = await mcpCall(h, topic.id, ann.id, 'memory_note', { text: 'offline_note_marker', title: 'Offline' });
  assert.equal(added.isError, false);
  const id = added.text.match(/note_[\w-]+/)![0];

  const edited = await mcpCall(h, topic.id, ann.id, 'memory_update', { id, text: 'offline_note_marker_v2', baseVersion: 1 });
  assert.equal(edited.isError, false);
  assert.equal((JSON.parse(edited.text) as { note: MemoryNote }).note.version, 2);

  const got = await mcpCall(h, topic.id, ann.id, 'host_invoke', { name: 'notes.get', args: { id, history: true } });
  assert.equal(got.isError, false);
  assert.equal((JSON.parse(got.text) as NoteRead).history?.length, 2);

  const listed = await mcpCall(h, topic.id, ann.id, 'host_invoke', { name: 'notes.list', args: { scope: 'topic' } });
  assert.equal(listed.isError, false);
  assert.deepEqual((JSON.parse(listed.text) as NoteRead[]).map((n) => n.id), [id]);

  // Re-enable memory plugin: it reconciles the offline note and tracks live note.changed / note.removed events.
  await h.host.runtime.enable('fts-tree');
  const memory = h.host.runtime.implementations('memory')[0]!.value;
  await waitReady(memory);
  assert.equal((await memory.search('offline_note_marker_v2')).hits[0]?.id, id);

  // Live update via notes service propagates to memory via note.changed event.
  h.host.runtime.get('notes').update(id, { text: 'live_event_marker_v3', baseVersion: 2 });
  assert.equal((await memory.search('live_event_marker_v3')).hits[0]?.id, id);

  // Live remove via notes service propagates to memory via note.removed event.
  assert.equal(h.host.runtime.get('notes').remove(id), true);
  assert.equal((await memory.search('live_event_marker_v3')).total, 0);
});

test('runtime does not read legacy plugins/memory/notes.jsonl; migration script moves file + archives safely', async (t) => {
  const home = testDirectory('notes-migrate-');
  const legacyDir = join(home, 'plugins', 'memory');
  mkdirSync(legacyDir, { recursive: true });
  const v1 = JSON.stringify({ id: 'note_legacy1', text: 'old version', tags: ['mig'], who: 'Owner', at: 1000, updatedAt: 1000, version: 1, state: 'active' }) + '\n';
  const v2 = JSON.stringify({ id: 'note_legacy1', text: 'migrated global note', tags: ['mig'], who: 'Owner', at: 1000, updatedAt: 2000, version: 2, state: 'active' }) + '\n';
  writeFileSync(join(legacyDir, 'notes.archive-1000-a.jsonl'), v1, 'utf8');
  writeFileSync(join(legacyDir, 'notes.jsonl'), v2, 'utf8');

  // Before migration: runtime ignores legacy plugins/memory/notes.jsonl (no fallback branch).
  const before = await testHost(home);
  try {
    assert.equal(before.host.runtime.get('notes').get('note_legacy1'), undefined);
    assert.deepEqual(before.host.runtime.get('notes').list({ scope: 'all' }), []);
  } finally {
    await before.host.stop();
  }

  // --dry-run does not modify disk.
  const dryOut = runMigrate(home, '--dry-run');
  assert.equal(dryOut.status, 'dry_run');
  assert.deepEqual(dryOut.files.map((f) => [f.name, f.action, f.lines]), [
    ['notes.archive-1000-a.jsonl', 'move', 1],
    ['notes.jsonl', 'move', 1],
  ]);
  assert.equal(existsSync(join(home, 'notes.jsonl')), false);
  assert.equal(existsSync(join(legacyDir, 'notes.jsonl')), true);

  // Real migration moves notes.jsonl and archive files with SHA-256 verification.
  const migrated = runMigrate(home);
  assert.equal(migrated.status, 'migrated');
  assert.equal(existsSync(join(home, 'notes.jsonl')), true);
  assert.equal(existsSync(join(home, 'notes.archive-1000-a.jsonl')), true);
  assert.equal(existsSync(join(legacyDir, 'notes.jsonl')), false);
  assert.equal(existsSync(join(legacyDir, 'notes.archive-1000-a.jsonl')), false);

  // Re-running is idempotent.
  const rerun = runMigrate(home);
  assert.equal(rerun.status, 'already_migrated');
  assert.deepEqual(rerun.files, []);

  // Conflict: if both legacy and new exist with different contents, script refuses cleanly.
  writeFileSync(join(legacyDir, 'notes.jsonl'), v1, 'utf8');
  assert.throws(() => runMigrate(home), /Conflict:/);
  // Restore clean state before booting host.
  writeFileSync(join(legacyDir, 'notes.jsonl'), v2, 'utf8');
  assert.equal(runMigrate(home).files[0]?.action, 'remove_duplicate_source');
  assert.equal(existsSync(join(legacyDir, 'notes.jsonl')), false);

  // After migration: host boots, reads migrated global note + archived history, and indexes it in memory.
  const after = await testHost(home);
  t.after(() => after.close());
  const read = after.host.runtime.get('notes').read('note_legacy1', { history: true });
  assert.equal(read?.text, 'migrated global note');
  assert.deepEqual(read?.history?.map((n) => n.version), [1, 2]);
  const memory = after.host.runtime.implementations('memory')[0]!.value;
  await waitReady(memory);
  assert.equal((await memory.search('migrated global note')).hits[0]?.id, 'note_legacy1');
});
