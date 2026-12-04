import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testHost } from './helpers.ts';

const black = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const white = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==';

test('owner photos can be replaced and cleared, and old profile edits keep the saved photo', async () => {
  let t = await testHost();
  const save = (body: object) => fetch(t.host.url + '/api/owner', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const identity = { name: 'Lang', handle: 'lang' };
  assert.equal(t.members.owner().avatarPath, undefined);
  const first = await (await save({ ...identity, avatarPng: black })).json();
  const image = await fetch(t.host.url + first.avatarPath);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(black, 'base64'));
  assert.equal(t.members.get('owner')?.avatarPath, first.avatarPath);
  assert.equal((await (await save(identity)).json()).avatarPath, first.avatarPath);
  assert.equal((await save({ ...identity, name: 'Invalid edit', avatarPng: 'not an image' })).status, 400);
  assert.deepEqual(t.members.owner(), first);
  const second = await (await save({ ...identity, avatarPng: white })).json();
  assert.notEqual(second.avatarPath, first.avatarPath);
  assert.equal((await fetch(t.host.url + first.avatarPath)).status, 404);
  await t.close(true);
  t = await testHost(t.home);
  assert.deepEqual(await (await fetch(t.host.url + '/api/owner')).json(), second);
  assert.deepEqual(await (await save({ ...identity, avatarPng: null })).json(), identity);
  assert.equal((await fetch(t.host.url + second.avatarPath)).status, 404);
  await t.close();
});

test('member avatars keep independent addresses and leave template avatars intact until edited', async () => {
  let t = await testHost();
  const save = (body: object) => fetch(t.host.url + '/api/members', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const readPicture = async (path: string, png: string) => {
    const res = await fetch(t.host.url + path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(png, 'base64'));
  };
  const template = '/avatars/codex.svg';
  const first = t.members.save({ name: 'First', adapter: 'echo', avatarPath: template });
  const second = t.members.save({ name: 'Second', adapter: 'echo', avatarPath: template });
  assert.equal((await (await save({ ...first, kind: undefined, name: 'First edited' })).json()).avatarPath, template);
  const changed = await (await save({ id: first.id, name: first.name, adapter: first.adapter, avatarPng: black, color: { primary: '#127869' } })).json();
  const other = await (await save({ id: second.id, name: second.name, adapter: second.adapter, avatarPng: white })).json();
  assert.equal(changed.avatarPng, undefined);
  assert.deepEqual(changed.color, { primary: '#127869' });
  await readPicture(changed.avatarPath, black);
  await readPicture(other.avatarPath, white);
  assert.equal((await fetch(t.host.url + changed.avatarPath.replace(first.id, second.id))).status, 404);
  assert.equal((await save({ id: first.id, name: 'Rejected', adapter: 'echo', avatarPng: 'wrong' })).status, 400);
  assert.deepEqual(t.members.get(first.id), changed);
  assert.equal((await (await save({ ...changed, kind: undefined, enabled: false })).json()).avatarPath, changed.avatarPath);

  await t.close(true);
  t = await testHost(t.home);
  const members = await (await fetch(t.host.url + '/api/members')).json();
  assert.equal(members.find((m: { id: string }) => m.id === first.id).avatarPath, changed.avatarPath);
  assert.ok(members.every((m: object) => !('avatarPng' in m)));
  const cleared = await (await save({ id: first.id, name: first.name, adapter: 'echo', avatarPng: null })).json();
  assert.equal(cleared.avatarPath, undefined);
  assert.equal((await fetch(t.host.url + changed.avatarPath)).status, 404);
  await readPicture(other.avatarPath, white);
  await fetch(t.host.url + '/api/members/' + other.id, { method: 'DELETE' });
  assert.equal((await fetch(t.host.url + other.avatarPath)).status, 404);
  await t.close();
});
