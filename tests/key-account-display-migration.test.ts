import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { migrateKeyAccountDisplay } from '../scripts/migrate-key-account-display.ts';
import { assertPrivateFile } from './file-permissions.ts';

test('account display migration previews and backs up metadata, preserving the selected method, keys, and custom directory', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-key-display-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'plugins', 'keys', 'keys.json');
  const secret = join(home, 'secrets', 'keys.json');
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(dirname(secret), { recursive: true });
  writeFileSync(secret, '{"account_custom":"never touch this"}\n', { mode: 0o600 });
  const items = [
    { id: 'key_api', name: 'API key', protocol: 'openai', endpoint: 'https://example.test' },
    { id: 'account_custom', name: 'Named account', adapter: 'example', method: 'plan', dir: home },
    { id: 'account_gone', name: 'Uninstalled account', adapter: 'missing', method: 'login' },
  ];
  const before = JSON.stringify(items);
  writeFileSync(file, before);
  const catalog = [{ name: 'example', title: 'Example client', icon: '/clients/example.svg', memberTemplate: { color: { primary: 'blue' } },
    capabilities: { accountMethods: [{ id: 'login', name: 'Wrong method' }, { id: 'plan', name: 'Plan login' }] } }];
  const changes = [
    { id: 'account_custom', adapter: 'example', fallback: [] },
    { id: 'account_gone', adapter: 'missing', fallback: ['adapterTitle', 'methodName'] },
  ];
  assert.deepEqual(migrateKeyAccountDisplay(home, catalog), { changes });
  assert.equal(readFileSync(file, 'utf8'), before);

  const result = migrateKeyAccountDisplay(home, catalog, true);
  assert.deepEqual(result.changes, changes);
  assert.equal(readFileSync(result.backup!, 'utf8'), before);
  for (const path of [file, result.backup!]) assertPrivateFile(path);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [
    items[0],
    { ...items[1], adapterTitle: 'Example client', methodName: 'Plan login', icon: '/clients/example.svg', color: 'blue' },
    { ...items[2], adapterTitle: 'missing', methodName: 'login', dir: join('secrets', 'accounts', 'account_gone') },
  ]);
  assert.equal(readFileSync(secret, 'utf8'), '{"account_custom":"never touch this"}\n');
  assert.deepEqual(migrateKeyAccountDisplay(home, catalog, true), { changes: [] });
});

test('display migration does not fill the optional method and does not guess an ambiguous label', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-key-display-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'plugins', 'keys', 'keys.json');
  mkdirSync(dirname(file), { recursive: true });
  const items = [{ id: 'account_single', adapter: 'single' }, { id: 'account_multiple', adapter: 'multiple' }];
  writeFileSync(file, JSON.stringify(items));
  const login = { id: 'login', name: 'Client login' };
  const catalog = [
    { name: 'single', title: 'Single', capabilities: { accountMethods: [login] } },
    { name: 'multiple', title: 'Multiple', capabilities: { accountMethods: [login, { id: 'token', name: 'Token' }] } },
  ];
  assert.equal(migrateKeyAccountDisplay(home, catalog, true).changes.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [
    { ...items[0], adapterTitle: 'Single', methodName: 'Client login', dir: join('secrets', 'accounts', 'account_single') },
    { ...items[1], adapterTitle: 'Multiple', dir: join('secrets', 'accounts', 'account_multiple') },
  ]);
  assert.deepEqual(migrateKeyAccountDisplay(home, catalog, true), { changes: [] });
});
