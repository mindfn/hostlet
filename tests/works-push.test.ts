import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { queryScope } from 'hostlet/sdk';
import { testHost, until } from './helpers.ts';

type Change = { op: string; scope: string; items: { name?: string; title?: string; root?: string }[] };

/* The overview, the roots and the folder listings a console holds are pushed in the shapes their queries return,
   only for the scopes a change can touch; resource.changed stays the fact of what was made, changed or moved. */
test('works pushes the overview, roots and folder listings a console read, only where a change shows', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const here = t.topics.create({ title: 'Here' });
  const other = t.topics.create({ title: 'Other' });
  const url = (id: string, path: string) => `${t.host.url}/api/topics/${id}/${path}`;
  const read = async (id: string, path: string) => (await (await fetch(url(id, path))).json()) as unknown;
  const post = (id: string, path: string, body: unknown) =>
    fetch(url(id, path), { method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify(body) });
  const pushed = new Map<string, Change[]>();
  for (const name of ['works', 'works.roots', 'works.files']) {
    pushed.set(name, []);
    test.after(t.watchPush(name, (change) => pushed.get(name)!.push(change as Change)));
  }
  const last = (name: string, scope: string) => pushed.get(name)!.filter((change) => change.scope === scope).at(-1);

  const hereFolder = queryScope({ id: here.id, root: '0', dir: 'artifacts' });
  const otherFolder = queryScope({ id: other.id, root: '0', dir: 'artifacts' });
  for (const [id, scope] of [[here.id, hereFolder], [other.id, otherFolder]] as const) {
    await read(id, 'works');
    await read(id, 'roots');
    await read(id, 'files?' + new URLSearchParams(Object.fromEntries(new URLSearchParams(scope))));
  }

  // A folder made in one topic: that topic's listing comes pushed as GET /files returns it; the other's does not.
  const dir = realpathSync(here.dir);
  assert.equal((await post(here.id, 'files/mkdir', { root: '0', path: join(dir, 'artifacts'), name: 'drafts' })).status, 200);
  await until(() => !!last('works.files', hereFolder)?.items.some((entry) => entry.name === 'drafts'), 'the new folder in the pushed listing');
  assert.deepEqual(last('works.files', hereFolder)!.items, await read(here.id, 'files?root=0&dir=artifacts'));
  assert.equal(last('works.files', otherFolder), undefined, 'another topic\'s folder is not listed again');

  // A note added: the overview of the topic comes pushed; the other topic's overview does not.
  await t.host.runtime.get('entry').invoke('works.add', { id: here.id, title: 'Findings', text: 'Key points' });
  await until(() => !!last('works', here.id)?.items.some((work) => work.title === 'Findings'), 'the note in the pushed overview');
  assert.equal(last('works', other.id), undefined);

  // A directory reference added: the roots of that topic come pushed.
  const project = join(dir, 'artifacts', 'drafts', 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'a.txt'), 'a');
  t.topics.update(here.id, { refs: [{ path: project }] });
  await until(() => (last('works.roots', here.id)?.items.length ?? 0) === 2, 'the referenced folder among the pushed roots');
  assert.deepEqual(last('works.roots', here.id)!.items, await read(here.id, 'roots'));

  // A topic in the trash: what was pushed for it is emptied, without a sync failure.
  t.topics.remove(here.id);
  await until(() => last('works', here.id)?.items.length === 0 && last('works.files', hereFolder)?.items.length === 0, 'the trashed topic emptied');
});
