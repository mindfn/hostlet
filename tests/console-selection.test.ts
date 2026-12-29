import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';

const i18nScript = new Script(readFileSync(new URL('../console/pdl/engine/i18n.js', import.meta.url), 'utf8'));
const themeI18n = JSON.parse(readFileSync(new URL('../console/theme/theme.json', import.meta.url), 'utf8')).i18n;
const textAnchor = new Script(readFileSync(new URL('../console/app/text-anchor.js', import.meta.url), 'utf8'));
const script = new Script(readFileSync(new URL('../console/app/selection.js', import.meta.url), 'utf8'));
const webLinks = new Script(readFileSync(new URL('../console/pdl/platform/web-links.js', import.meta.url), 'utf8'));
const composer = new Script(readFileSync(new URL('../console/app/compose-quote.js', import.meta.url), 'utf8'));
function selection() {
  const context = createContext({
    S: { lang: 'zh' }, A: {}, VM: {}, NAV_RESET: [], document: { addEventListener() {} }, URL, onStart() {},
    location: { origin: 'http://localhost:4226' },
    hlStripMentionMarks: (value: string) => value.replaceAll('\u2063', ''),
  });
  i18nScript.runInContext(context);
  new Script(`defineI18n('zh', ${JSON.stringify(themeI18n.zh)}); defineI18n('en', ${JSON.stringify(themeI18n.en)});`).runInContext(context);
  webLinks.runInContext(context);
  textAnchor.runInContext(context);
  script.runInContext(context);
  composer.runInContext(context);
  return (source: string) => JSON.parse(new Script('JSON.stringify(' + source + ')').runInContext(context));
}

test('a source address round-trips the original resource and zero media time', () => {
  const read = selection();
  const result = read(`(() => {
    const source = { resource: 'res:topic/top_parent/artifacts/(%E5%8E%9F%E7%89%87).wav', locator: { time: 0, text: '原摘录' } };
    const address = hlSelectionAddress('top_current', source);
    return [address.split('?')[0], hlSelectionFromAddress(address.split('=')[1]), hlSelectionLocation(source.locator)];
  })()`);
  assert.deepEqual(result, [
    '#chat-top_current',
    { resource: 'res:topic/top_parent/artifacts/(%E5%8E%9F%E7%89%87).wav', locator: { time: 0, text: '原摘录' } },
    '0 秒',
  ]);
});

test('the composer keeps the resource and exact locator in the sent link', () => {
  const read = selection();
  const result = read(`(() => {
    const source = { resource: 'res:topic/top_parent/artifacts/%E5%A7%8B%E7%82%B9.wav',
      locator: { time: 0, text: '原文', range: { start: 2, end: 4, hash: 'textHash' } } };
    const href = hlSelectionAddress('top_current', source);
    const body = hlComposeBody('请解释。', [{ source, href, label: '声音', excerpt: '原文 @other\u2063' }]);
    return { body, href, source: hlSelectionFromAddress(href.split('=')[1]) };
  })()`);
  assert.deepEqual(result.source, {
    resource: 'res:topic/top_parent/artifacts/%E5%A7%8B%E7%82%B9.wav',
    locator: { time: 0, text: '原文', range: { start: 2, end: 4, hash: 'textHash' } },
  });
  assert.equal(result.body, '> 声音 · 0 秒 · [来源](' + result.href + ')\n> 原文 `@other`\n\n请解释。');
});

test('a project file source uses the directory ref resource and exact locator', () => {
  const read = selection();
  assert.deepEqual(read(`(() => {
    const source = { resource: 'res:ref/ref_example/%E6%AD%A3%E6%96%87/%E6%8A%A5%E5%91%8A%20%231.pdf', locator: { page: 2, text: '原摘录' } };
    return hlSelectionFromAddress(hlSelectionAddress('top_test', source).split('=')[1]);
  })()`), {
    resource: 'res:ref/ref_example/%E6%AD%A3%E6%96%87/%E6%8A%A5%E5%91%8A%20%231.pdf',
    locator: { page: 2, text: '原摘录' },
  });
});

test('reading list quotes retain the workbench row target', () => {
  const read = selection();
  assert.deepEqual(read(`(() => {
    const row = { id: 'row' };
    const stage = { querySelectorAll: selector => selector.startsWith('[data-row-key') ? [row] : [] };
    const source = { surface: 'reading', target: 'notes.md' };
    Object.assign(globalThis, { CSS: { escape: String } });
    return hlWorkbenchSourceRoot(stage, source).id;
  })()`), 'row');
});

test('an exact range distinguishes repeated text and never guesses when the saved occurrence is gone', () => {
  const read = selection();
  assert.deepEqual(read(`(() => {
    const text = '交付日期：周四，交付日期：周五';
    const start = text.lastIndexOf('交付日期');
    const locator = { text: '交付日期', range: {
      start, end: start + 4, fingerprint: hlSelectionFingerprint(text), repeated: true,
    } };
    const changed = '交付日期：周四';
    return [
      hlSelectionOffsets(text, locator, hlSelectionFingerprint(text)),
      hlSelectionOffsets(changed, locator, hlSelectionFingerprint(changed)),
      hlSelectionOffsets(changed, locator),
    ];
  })()`), [[8, 12], null, null]);
});

test('a changed range can recover a single surviving quote across DOM text nodes', () => {
  const read = selection();
  assert.deepEqual(read(`(() => {
    const locator = { text: '交付日期\\n周五' };
    return [
      hlSelectionOffsets('变更：交付日期周五', locator),
      hlSelectionOffsets('交付日期周五，交付日期周五', locator),
      hlSelectionOffsets('周四', locator),
    ];
  })()`), [[3, 9], null, null]);
});

test('prefix and suffix find one occurrence without including the surrounding text', () => {
  const read = selection();
  assert.deepEqual(read(`(() => {
    const text = '第一处术语（甲）；第二处术语（乙）；第二处术 语（丙）';
    const selected = text.lastIndexOf('术');
    const offsets = [
      hlSelectionOffsets(text, { text: '术语', prefix: '第一处' }),
      hlSelectionOffsets(text, { text: '术语', suffix: ' （乙）' }),
      hlSelectionOffsets(text, { text: '术语', prefix: '第二处', suffix: '\\n（丙）' }),
      hlSelectionOffsets(text, { text: '术语', prefix: '第二处' }),
      hlSelectionOffsets(text, { text: '术语', suffix: '（甲）', prefix: '第二处' }),
      hlSelectionOffsets(text, { text: '术语' }),
    ];
    const locator = { text: '术语', prefix: '第一处', range: { start: selected, end: selected + 3,
      fingerprint: hlSelectionFingerprint(text), repeated: true } };
    return [offsets.map(one => one && text.slice(...one)), offsets[2][0] === selected,
      hlSelectionOffsets(text, locator, hlSelectionFingerprint(text))];
  })()`), [['术语', '术语', '术 语', null, null, null], true, [21, 24]]);
});
