import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { refResource, topicResource, workResource } from '../src/core/resource.ts';
import type { ResourceView } from 'hostlet/sdk';

const html = readFileSync(new URL('../src/plugins/works/web/view.html', import.meta.url), 'utf8');
const parser = html.slice(html.indexOf('const mdTokens ='), html.indexOf('const pageControls ='));
const origin = 'http://127.0.0.1:4305';

class Element {
  readonly tag: string;
  children: (string | Element)[] = [];
  textContent = '';
  href = '';
  src = '';
  alt = '';
  onclick?: (event: { preventDefault(): void }) => void;
  constructor(tag: string) { this.tag = tag; }
  append(node: string | Element) { this.children.push(node); }
  find(tag: string): Element[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => typeof child === 'string' ? [] : child.find(tag)),
    ];
  }
}

function markdown(source: string, view: Pick<ResourceView, 'resource' | 'url'> = { resource: topicResource('top_reader', 'chapter.md') }, standalone = true) {
  const messages: unknown[] = [], root = new Element('article');
  runInNewContext(parser + '\nmdBlocks(root, source.split("\\n"), view);', {
    root, source, view, URL, URLSearchParams,
    topic: 'top_reader', location: new URL('/works/view.html?topic=top_reader', origin),
    standalone, canQuote: true, document: { createElement: (tag: string) => new Element(tag) },
    window: { parent: { postMessage: (message: unknown) => messages.push(JSON.parse(JSON.stringify(message))) } },
    referenceLabelTarget: () => undefined, webLinkTarget: () => 'browser',
  });
  return { root, messages };
}

test('Markdown images read the original mount and reject paths outside the mount or with unsafe schemes', () => {
  const view = { resource: refResource('ref_images', 'guide/chapter.md'), url: '/p/top_origin/ref_images/guide/chapter.md' };
  const { root } = markdown([
    '![diagram](<../assets/图%20%231.png>)',
    '![web](https://example.test/x.png)',
    '![host route](/api/topics)',
    '![outside](../../../outside.png)',
    '![scheme](javascript:bad)',
    '![encoded separator](../assets/encoded%2Ffile.png)',
  ].join('\n\n'), view);
  assert.deepEqual(root.find('img').map(({ src, alt }) => [src, alt]), [
    [origin + '/p/top_origin/ref_images/assets/%E5%9B%BE%20%231.png', 'diagram'],
    ['https://example.test/x.png', 'web'],
  ]);
  assert.ok(root.find('p')[3]!.children.includes('![outside](../../../outside.png)'));
  assert.equal(markdown('![no mount](assets/a.png)').root.find('img').length, 0);
});

test('Markdown file links keep the original topic or directory reference across viewer modes', () => {
  const original = { resource: topicResource('top_origin', '阅读 notes/drafts/chapter.md') };
  const standalone = markdown('[video](.././assets/demo.mp4?download=1#L2)', original).root.find('a')[0]!;
  const url = new URL(standalone.href, origin);
  assert.equal(url.pathname, '/works/view.html');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    topic: 'top_origin', resource: topicResource('top_origin', '阅读 notes/assets/demo.mp4'),
  });

  const project = { resource: refResource('ref_project', 'notes/chapter.md'), url: '/p/top_origin/ref_project/notes/chapter.md' };
  const { root, messages } = markdown('[video](<../assets/演示 (1)%20%23%3F.mp4#L2>)', project, false);
  const link = root.find('a')[0]!;
  let prevented = false;
  link.onclick!({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  const href = link.href.slice(1);
  assert.match(href, /^#chat-top_reader\?source=[\w.%~-]+$/);
  assert.deepEqual(JSON.parse(decodeURIComponent(href.split('=')[1]!)), { resource: refResource('ref_project', 'assets/演示 (1) #?.mp4') });
  assert.deepEqual(messages, [{ channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href }]);
});

test('Markdown rejects relative file links without a file resource root or with invalid path segments', () => {
  const original = { resource: topicResource('top_origin', 'notes/chapter.md') };
  const links = [
    '[outside](../../../artifacts/assets/demo.mp4)',
    '[encoded outside](../../%2e%2e/files/assets/demo.mp4)',
    '[empty](../assets//demo.mp4)',
    '[trailing slash](../assets/)',
    '[malformed](../assets/demo%ZZ.mp4)',
    '[encoded slash](../assets/demo%2Fclip.mp4)',
    '[encoded backslash](../assets/demo%5Cclip.mp4)',
    '[encoded NUL](../assets/demo%00clip.mp4)',
  ];
  const { root } = markdown(links.join('\n\n'), original);
  assert.equal(root.find('a').length, 0);
  assert.deepEqual(root.find('p').map((p) => p.children.join('')), links);

  const work = { resource: workResource('top_origin', 'manual'), url: '/p/top_origin/0/artifacts/chapter.md' };
  assert.equal(markdown('[video](assets/demo.mp4)', work).root.find('a').length, 0);
  assert.doesNotMatch(html, /\broot\s*===\s*['"]0['"]/);
});

test('Markdown breaks work in tables and paragraphs while code and escaped markup are literal', () => {
  const { root } = markdown([
    'First<br>Second', '',
    '| One | Two |', '| --- | --- |', '| A<br/>B<br />C | `<br />` |', '',
    '\\<br/>', '', '```html', '<br/>', '```',
  ].join('\n'));
  assert.equal(root.find('br').length, 3);
  assert.deepEqual(root.find('code').map((node) => node.textContent), ['<br />', '<br/>']);
});

test('Markdown canonical resource links open via viewer routes across standalone and embedded modes', () => {
  const researchDoc = 'res:topic/top_research/artifacts/sample-%E6%A3%80%E7%B4%A2%E7%A4%BA%E4%BE%8B.md';
  const unencoded = 'res:topic/top_research/artifacts/sample-检索示例.md#L12';
  const ref = refResource('ref_docs', 'guide/索引.md');
  const work = workResource('top_other', 'manual');

  const standaloneRoot = markdown([
    `[研究文档](${researchDoc})`,
    `[中文原文](${unencoded})`,
    `[引用文档](${ref})`,
    `[产物条目](${work})`,
  ].join('\n\n')).root;
  const standaloneLinks = standaloneRoot.find('a');
  assert.equal(standaloneLinks.length, 4);
  const params = standaloneLinks.map((a) => Object.fromEntries(new URL(a.href, origin).searchParams));
  assert.deepEqual(params, [
    { topic: 'top_research', resource: researchDoc },
    { topic: 'top_research', resource: researchDoc },
    { topic: 'top_reader', resource: ref },
    { topic: 'top_other', resource: work },
  ]);

  const { root: embeddedRoot, messages } = markdown([
    `[研究文档](${researchDoc})`,
    `[引用文档](${ref})`,
    `[产物条目](${work})`,
  ].join('\n\n'), undefined, false);
  const embeddedLinks = embeddedRoot.find('a');
  assert.equal(embeddedLinks.length, 3);
  for (const link of embeddedLinks) {
    let prevented = false;
    link.onclick!({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  }
  const decoded = embeddedLinks.map((link) => {
    const href = link.href.slice(1);
    const [chatPart, query] = href.split('?source=');
    return { chatPart, source: JSON.parse(decodeURIComponent(query!)), href };
  });
  assert.deepEqual(decoded.map(({ chatPart, source }) => [chatPart, source]), [
    ['#chat-top_research', { resource: researchDoc }],
    ['#chat-top_reader', { resource: ref }],
    ['#chat-top_other', { resource: work }],
  ]);
  assert.deepEqual(messages, decoded.map(({ href }) => ({
    channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href,
  })));
});

test('Markdown rejects malformed, traversing, unknown-kind, and image res: links', () => {
  const rejected = [
    '[traversal](res:topic/top_1/artifacts/../secret.md)',
    '[encoded traversal](res:topic/top_1/artifacts/%2e%2e/secret.md)',
    '[encoded slash](res:topic/top_1/artifacts/a%2Fb.md)',
    '[encoded nul](res:topic/top_1/artifacts/a%00b.md)',
    '[malformed](res:topic/top_1/artifacts/a%ZZ.md)',
    '[trailing slash](res:topic/top_1/artifacts/)',
    '[work nested](res:work/top_1/a/b)',
    '[unknown](res:other/top_1/a.md)',
    '![img](res:topic/top_1/artifacts/a.png)',
  ];
  const { root } = markdown(rejected.join('\n\n'));
  assert.equal(root.find('a').length, 0);
  assert.equal(root.find('img').length, 0);
  assert.deepEqual(root.find('p').map((p) => p.children.join('')), rejected);
});
