import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { removePathSync, renamePathSync } from '#platform';
import type { Notice, NoticeMute } from '../src/core/notices.ts';
import type { CollectionChange } from '../src/core/push.ts';
import { testHost } from './helpers.ts';

const sysSender = { kind: 'system' as const, id: 'system' };

/**
 * Replaces a JSON file path with a directory so `writeJson` fails across macOS, Linux, and Windows
 * without depending on POSIX file mode bits or non-root execution.
 */
function withBlockedWrite(file: string, fn: () => void): void {
  const backup = `${file}.bak`;
  const existed = existsSync(file);
  mkdirSync(dirname(file), { recursive: true });
  if (existed) renamePathSync(file, backup);
  mkdirSync(file);
  try {
    fn();
  } finally {
    removePathSync(file, { recursive: true, force: true });
    if (existed) renamePathSync(backup, file);
  }
}

test('notice add, update, and removeKey write failures keep the previously committed list and stay retryable', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const file = join(t.home, 'plugins', 'notices', 'notices.json');
  const pushes: CollectionChange<Notice>[] = [];
  t.watchPush('notices', (payload) => pushes.push(payload as CollectionChange<Notice>));
  const takePushes = () => pushes.splice(0);

  const readApi = async () => await (await fetch(`${t.host.url}/api/notices`)).json() as Notice[];
  const readDisk = () => JSON.parse(readFileSync(file, 'utf8')) as Notice[];

  // 1. New add fails to persist: memory, HTTP query, and pushes stay empty, so a caller deduplicating by key retries.
  withBlockedWrite(file, () => {
    assert.throws(() => notices.add({ key: 'plugin-update:alpha', from: sysSender, text: 'Alpha 1.2.0 available' }));
  });
  assert.deepEqual(notices.list(), []);
  assert.deepEqual(await readApi(), []);
  assert.deepEqual(takePushes(), []);

  // Retry after storage recovers: commits to disk, updates memory, pushes upsert.
  const added = notices.add({ key: 'plugin-update:alpha', from: sysSender, text: 'Alpha 1.2.0 available' });
  assert.deepEqual(notices.list().map((n) => n.key), ['plugin-update:alpha']);
  assert.deepEqual((await readApi()).map((n) => n.id), [added.id]);
  assert.deepEqual(readDisk().map((n) => n.id), [added.id]);
  const addedPushes = takePushes();
  assert.equal(addedPushes.length, 1);
  assert.equal(addedPushes[0].op, 'upsert');
  assert.deepEqual(addedPushes[0].items.map((n) => n.id), [added.id]);

  // 2. Same-key update fails to persist: previously committed version stays intact without push.
  withBlockedWrite(file, () => {
    assert.throws(() => notices.add({ key: 'plugin-update:alpha', from: sysSender, text: 'Alpha 1.3.0 available' }));
  });
  assert.deepEqual(notices.list(), [added]);
  assert.equal((await readApi())[0]?.text, 'Alpha 1.2.0 available');
  assert.equal(readDisk()[0]?.text, 'Alpha 1.2.0 available');
  assert.deepEqual(takePushes(), []);

  // Retry same-key update after recovery succeeds and persists across restart.
  const updated = notices.add({ key: 'plugin-update:alpha', from: sysSender, text: 'Alpha 1.3.0 available' });
  assert.equal(updated.id, added.id);
  assert.equal(updated.text, 'Alpha 1.3.0 available');
  const updatedPushes = takePushes();
  assert.equal(updatedPushes.length, 1);
  assert.equal(updatedPushes[0].op, 'upsert');

  // 3. Actionable notice action-only refresh failure keeps previous actions and stays retryable.
  const actionable = notices.add({
    key: 'task:job',
    from: sysSender,
    text: 'Job failed',
    actions: [{ label: 'Retry', method: 'POST', path: '/api/retry/1' }],
  });
  takePushes();
  withBlockedWrite(file, () => {
    assert.throws(() => notices.add({
      key: 'task:job',
      from: sysSender,
      text: 'Job failed',
      actions: [{ label: 'Retry v2', method: 'POST', path: '/api/retry/2' }],
    }));
  });
  assert.equal(notices.list().find((n) => n.id === actionable.id)?.actions?.[0]?.label, 'Retry');
  assert.deepEqual(takePushes(), []);
  const refreshed = notices.add({
    key: 'task:job',
    from: sysSender,
    text: 'Job failed',
    actions: [{ label: 'Retry v2', method: 'POST', path: '/api/retry/2' }],
  });
  assert.equal(refreshed.at, actionable.at);
  assert.equal(notices.list().find((n) => n.id === actionable.id)?.actions?.[0]?.label, 'Retry v2');
  assert.equal(takePushes().length, 1);

  // 4. Producer withdraw (`removeKey`) fails to persist: notice stays in memory and API so retry still removes it.
  withBlockedWrite(file, () => {
    assert.throws(() => notices.removeKey('plugin-update:alpha'));
  });
  assert.equal(notices.list().some((n) => n.key === 'plugin-update:alpha'), true);
  assert.equal((await readApi()).some((n) => n.key === 'plugin-update:alpha'), true);
  assert.equal(readDisk().some((n) => n.key === 'plugin-update:alpha'), true);
  assert.deepEqual(takePushes(), []);

  // Retry removeKey after recovery: actually removes, pushes remove, and stays gone across restart.
  notices.removeKey('plugin-update:alpha');
  assert.equal(notices.list().some((n) => n.key === 'plugin-update:alpha'), false);
  assert.equal(readDisk().some((n) => n.key === 'plugin-update:alpha'), false);
  assert.deepEqual(takePushes(), [{ op: 'remove', ids: [updated.id] }]);

  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  assert.deepEqual(t.host.runtime.get('notices').list().map((n) => n.key), ['task:job']);
});

test('notice remove, clear, mute, and unmute write failures leave uncommitted state intact and emit no events until retry succeeds', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());

  const notices = t.host.runtime.get('notices');
  const noticesFile = join(t.home, 'plugins', 'notices', 'notices.json');
  const mutedFile = join(t.home, 'plugins', 'notices', 'muted.json');
  const noticePushes: CollectionChange<Notice>[] = [];
  const mutedPushes: CollectionChange<NoticeMute>[] = [];
  const dismissed: string[][] = [];
  t.watchPush('notices', (payload) => noticePushes.push(payload as CollectionChange<Notice>));
  t.watchPush('notices.muted', (payload) => mutedPushes.push(payload as CollectionChange<NoticeMute>));
  t.host.runtime._listen('notice.dismissed', (event) => {
    dismissed.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id));
  });

  const n1 = notices.add({ key: 'sample:one', group: { key: 'grp:a', title: 'Group A' }, from: sysSender, text: 'One' });
  const n2 = notices.add({ key: 'sample:two', group: { key: 'grp:a', title: 'Group A' }, from: sysSender, text: 'Two' });
  const n3 = notices.add({ key: 'other:three', group: { key: 'grp:b', title: 'Group B' }, from: sysSender, text: 'Three' });
  noticePushes.length = 0;

  // remove() write failure: notice remains, no push, no notice.dismissed; retry succeeds.
  withBlockedWrite(noticesFile, () => {
    assert.throws(() => notices.remove(n1.id, n1.at));
  });
  assert.deepEqual(notices.list().map((n) => n.id), [n1.id, n2.id, n3.id]);
  assert.deepEqual(noticePushes, []);
  assert.deepEqual(dismissed, []);

  notices.remove(n1.id, n1.at);
  assert.deepEqual(notices.list().map((n) => n.id), [n2.id, n3.id]);
  assert.deepEqual(noticePushes, [{ op: 'remove', ids: [n1.id] }]);
  assert.deepEqual(dismissed, [[n1.id]]);

  // clear(group) write failure: notices remain, no push, no notice.dismissed; retry succeeds.
  noticePushes.length = 0;
  dismissed.length = 0;
  withBlockedWrite(noticesFile, () => {
    assert.throws(() => notices.clear('grp:a'));
  });
  assert.deepEqual(notices.list().map((n) => n.id), [n2.id, n3.id]);
  assert.deepEqual(noticePushes, []);
  assert.deepEqual(dismissed, []);

  notices.clear('grp:a');
  assert.deepEqual(notices.list().map((n) => n.id), [n3.id]);
  assert.deepEqual(noticePushes, [{ op: 'remove', ids: [n2.id] }]);
  assert.deepEqual(dismissed, [[n2.id]]);

  // mute() when muted.json write fails: muted list and notices stay intact, no pushes, no dismissal.
  noticePushes.length = 0;
  mutedPushes.length = 0;
  dismissed.length = 0;
  withBlockedWrite(mutedFile, () => {
    assert.throws(() => notices.mute(n3.id, 'category'));
  });
  assert.deepEqual(notices.muted(), []);
  assert.equal(notices.hides('other:three'), false);
  assert.deepEqual(notices.list().map((n) => n.id), [n3.id]);
  assert.deepEqual(mutedPushes, []);
  assert.deepEqual(noticePushes, []);
  assert.deepEqual(dismissed, []);

  // mute() when muted.json succeeds but notices.json write fails: muted rule commits & pushes, notices stay until retry.
  withBlockedWrite(noticesFile, () => {
    assert.throws(() => notices.mute(n3.id, 'category'));
  });
  assert.equal(notices.muted().length, 1);
  assert.equal(notices.hides('other:three'), true);
  assert.equal(mutedPushes.length, 1);
  assert.deepEqual(notices.list().map((n) => n.id), [n3.id]);
  assert.deepEqual(noticePushes, []);
  assert.deepEqual(dismissed, []);

  // Retry mute() after notices.json recovers: clears notice without duplicating rule.
  const rule = notices.mute(n3.id, 'category');
  assert.equal(notices.muted().length, 1);
  assert.equal(notices.muted()[0].id, rule.id);
  assert.deepEqual(notices.list(), []);
  assert.deepEqual(noticePushes, [{ op: 'remove', ids: [n3.id] }]);
  assert.deepEqual(dismissed, [[n3.id]]);

  // unmute() write failure: muted rule stays intact, no push; retry succeeds.
  mutedPushes.length = 0;
  withBlockedWrite(mutedFile, () => {
    assert.throws(() => notices.unmute(rule.id));
  });
  assert.equal(notices.muted().length, 1);
  assert.equal(notices.hides('other:three'), true);
  assert.deepEqual(mutedPushes, []);

  notices.unmute(rule.id);
  assert.deepEqual(notices.muted(), []);
  assert.equal(notices.hides('other:three'), false);
  assert.equal(mutedPushes.length, 1);
});
