import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../src/plugins/remote-access/public/pair.js', import.meta.url), 'utf8');

function openPage(standalone: boolean, hash = '') {
  const calls: unknown[] = [];
  let copied = '', cleared = false, home = false;
  let submit: () => Promise<void>;
  function element() {
    return {
      value: '', hidden: false, disabled: false, dataset: { key: 'false' },
      querySelector: find, onclick() {},
      addEventListener(event: string, fn: (event: { preventDefault(): void }) => Promise<void>) {
        if (event === 'submit') submit = () => fn({ preventDefault() {} });
      },
    };
  }
  const nodes = new Map<string, ReturnType<typeof element>>();
  function find(selector: string): ReturnType<typeof element> {
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector)!;
  }
  runInNewContext(script, {
    navigator: { standalone, language: 'zh-CN', userAgent: 'iPhone', clipboard: { writeText(value: string) { copied = value; } } },
    document: { querySelector: find }, matchMedia: () => ({ matches: false }),
    history: { replaceState(_s: unknown, _t: string, value: string) { cleared = value === '/pair'; } },
    location: { hash, origin: 'https://pair.test', pathname: '/pair', replace(value: string) { home = value === '/'; } },
    async fetch(url: string, options: { body: string }) {
      calls.push([url, JSON.parse(options.body)]);
      return { ok: true };
    },
  });
  return { find, calls, submit: () => submit(), copied: () => copied, cleared: () => cleared, home: () => home };
}

test('Safari installs before redemption and standalone accepts the original code once', async () => {
  const safari = openPage(false, '#ABCDEFGH');
  assert.ok(safari.find('#redeem').hidden && safari.cleared());
  await safari.find('#copy').onclick();
  await safari.submit();
  assert.equal(safari.copied(), 'ABCDEFGH');
  assert.deepEqual(safari.calls, []);
  const app = openPage(true);
  assert.equal(app.find('#code').disabled, false);
  app.find('#code').value = safari.copied();
  await Promise.all([app.submit(), app.submit()]);
  assert.deepEqual(app.calls, [['/api/pair', { code: 'ABCDEFGH', key: '' }]]);
  assert.ok(app.home());
});

test('Safari can explicitly use this browser, including a manually entered code', async () => {
  const safari = openPage(false);
  safari.find('#browser').onclick();
  assert.ok(!safari.find('#redeem').hidden && !safari.find('#code').disabled);
  safari.find('#code').value = 'abcdefgh';
  await safari.submit();
  assert.deepEqual(safari.calls, [['/api/pair', { code: 'ABCDEFGH', key: '' }]]);
});
