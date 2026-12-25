import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { refResource, topicResource, workResource } from '../src/core/resource.ts';
import type { ResourceView } from 'hostlet/sdk';

const html = readFileSync(new URL('../src/plugins/works/web/view.html', import.meta.url), 'utf8');
const markdownText = readFileSync(new URL('../console/pdl/library/markdown-text.js', import.meta.url), 'utf8');
const referenceLabels = readFileSync(new URL('../console/app/reference-labels.js', import.meta.url), 'utf8');
const webLinks = readFileSync(new URL('../console/pdl/platform/web-links.js', import.meta.url), 'utf8');
const parser = html.slice(html.indexOf('const mdTokens ='), html.indexOf('const pageControls ='));
const origin = 'http://127.0.0.1:4305';

class Element {
  readonly tag: string;
  children: (string | Element)[] = [];
  textContent = '';
  href = '';
  src = '';
  alt = '';
  title = '';
  target = '';
  rel = '';
  dataset: Record<string, string> = {};
  isConnected = true;
  onclick?: (event: { preventDefault(): void }) => void;
  constructor(tag: string) { this.tag = tag; }
  append(node: string | Element) { this.children.push(node); }
  replaceChildren() { this.children = []; }
  querySelectorAll(): Element[] { return []; }
  find(tag: string): Element[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => typeof child === 'string' ? [] : child.find(tag)),
    ];
  }
}

function markdown(
  source: string,
  view: Pick<ResourceView, 'resource' | 'url'> = { resource: topicResource('top_reader', 'chapter.md') },
  standalone = true,
  pdlIndex: Record<string, { views?: Record<string, { route?: string; item?: boolean }>; resources?: Record<string, Record<string, unknown>> }> = { plans: { views: { plans: { route: 'plans', item: true } } } },
  topic = 'top_reader',
) {
  const messages: unknown[] = [], root = new Element('article');
  const ctx: Record<string, unknown> = {
    root, source, view, pdlIndex, URL, URLSearchParams,
    topic, location: new URL('/works/view.html?topic=' + topic, origin),
    standalone, canQuote: true, document: { createElement: (tag: string) => new Element(tag), querySelectorAll: () => [] },
    window: { parent: { postMessage: (message: unknown) => messages.push(JSON.parse(JSON.stringify(message))) } },
  };
  runInNewContext(webLinks, ctx);
  if (!topic.includes('-')) ctx.webLinkTarget = () => 'browser';
  runInNewContext(markdownText + '\n' + referenceLabels + '\n' + parser + '\nmdSyncDocumentIndex(pdlIndex, false);\nmdBlocks(root, source.split("\\n"), view);\nmdArticleState = { article: root, text: source, view };', ctx);
  const syncIndex = (nextIndex: Record<string, unknown>) => (ctx.mdSyncDocumentIndex as (i: Record<string, unknown>, r: boolean) => boolean)(nextIndex, true);
  return { root, messages, syncIndex };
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
    ['#chat-top_reader', { resource: researchDoc }],
    ['#chat-top_reader', { resource: ref }],
    ['#chat-top_reader', { resource: work }],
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

test('Markdown auto-links bare canonical references and external URLs while keeping code and punctuation intact', () => {
  const topicDoc = 'res:topic/top_docs/artifacts/rfc-%E6%8E%A7%E5%88%B6%E5%8F%B0.md#L12';
  const refDoc = refResource('ref_docs', 'guide/索引.md');
  const workDoc = workResource('top_docs', 'wrk_42');
  const pdlIndex = {
    plans: { views: { plans: { route: 'plans', item: true } } },
    riga: { views: { riga: { route: 'riga', item: true } } },
  };
  const { root } = markdown([
    `详见（#chat-top_alpha）、#chat-top_alpha/msg_beta、#plans/plan_gamma、#riga/item-9，以及 ${topicDoc}、${refDoc}、${workDoc}。`,
    '外链 (https://example.test/a_(b)?x=1&y=2). 以及 [自定义 #chat-top_alpha](https://example.test/custom)。',
    '字面量：`见 #chat-top_alpha` `res:topic/<id>/summary.md` `https://example.test/code`、普通 #标签、未注册 #unknown/x 与非法 res:topic/top_docs/../secret.md、res:other/top_docs/a.md。',
  ].join('\n\n'), undefined, true, pdlIndex);

  const links = root.find('a');
  assert.equal(links.length, 9);
  assert.equal(links[0]!.href, '/#chat-top_alpha');
  assert.equal(links[0]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha');
  assert.equal(links[1]!.href, '/#chat-top_alpha/msg_beta');
  assert.equal(links[1]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha/msg_beta');
  assert.equal(links[2]!.href, '/#plans/plan_gamma');
  assert.equal(links[2]!.find('span')[0]?.dataset.referenceLabel, 'plans/plan_gamma');
  assert.equal(links[3]!.href, '/#riga/item-9');
  assert.equal(links[3]!.find('span')[0]?.dataset.referenceLabel, 'riga/item-9');
  assert.equal(links[4]!.textContent, 'artifacts/rfc-控制台.md#L12');
  assert.equal(links[5]!.textContent, 'guide/索引.md');
  assert.equal(links[6]!.find('span')[0]?.dataset.referenceLabel, workDoc);
  assert.equal(links[7]!.href, 'https://example.test/a_(b)?x=1&y=2');
  assert.equal(links[7]!.target, '_blank');
  assert.equal(links[7]!.rel, 'noopener noreferrer');
  assert.equal(links[8]!.href, 'https://example.test/custom');
  assert.equal(links[8]!.find('a').length, 1, 'must not nest bare links inside explicit link labels');

  const p0Text = root.find('p')[0]!.children.filter((c) => typeof c === 'string').join('');
  assert.equal(p0Text, '详见（）、、、，以及 、、。');
  const p1Text = root.find('p')[1]!.children.filter((c) => typeof c === 'string').join('');
  assert.equal(p1Text, '外链 (). 以及 。');
  assert.deepEqual(root.find('code').map((c) => c.textContent), [
    '见 #chat-top_alpha',
    'res:topic/<id>/summary.md',
    'https://example.test/code',
  ]);
  const p2Text = root.find('p')[2]!.children.filter((c) => typeof c === 'string').join('');
  assert.match(p2Text, /普通 #标签、未注册 #unknown\/x 与非法 res:topic\/top_docs\/\.\.\/secret\.md、res:other\/top_docs\/a\.md。/);

  // Bare registered page routes (#system), member routes (#member/owner), and host-generated ?source= selection URLs stay intact.
  const msgSource = encodeURIComponent(JSON.stringify({ surface: 'message', target: 'msg_beta', locator: { text: 'quoted phrase' } }));
  const docSource = encodeURIComponent(JSON.stringify({ resource: topicResource('top_docs', 'guide.md'), locator: { text: 'section' } }));
  const bareMsgSel = `#chat-top_alpha/msg_beta?source=${msgSource}`;
  const bareDocSel = `#chat-top_alpha?source=${docSource}`;
  const { root: routeRoot, messages: navEvents } = markdown(
    `入口 #system、#member/owner、#member-owner，选区 ${bareMsgSel} 与 ${bareDocSel}。普通 #todo 保持文本。`,
    undefined, false, pdlIndex,
  );
  const routeLinks = routeRoot.find('a');
  assert.equal(routeLinks.length, 5);
  assert.equal(routeLinks[0]!.href, '/#system');
  assert.equal(routeLinks[0]!.find('span').length, 0);
  assert.equal(routeLinks[1]!.href, '/#member/owner');
  assert.equal(routeLinks[1]!.find('span')[0]?.dataset.referenceLabel, 'member/owner');
  assert.equal(routeLinks[2]!.href, '/#member-owner');
  assert.equal(routeLinks[2]!.find('span')[0]?.dataset.referenceLabel, 'member-owner');
  assert.equal(routeLinks[3]!.href, '/' + bareMsgSel);
  assert.equal(routeLinks[3]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha/msg_beta');
  assert.equal(routeLinks[4]!.href, '/' + bareDocSel);
  assert.equal(routeLinks[4]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha');
  const routePlain = routeRoot.find('p')[0]!.children.filter((c) => typeof c === 'string').join('');
  assert.doesNotMatch(routePlain, /\?source=/, 'selection query must not dangle outside the link');
  assert.match(routePlain, /普通 #todo 保持文本。/);
  for (const link of [routeLinks[0]!, routeLinks[1]!, routeLinks[3]!, routeLinks[4]!]) {
    let prevented = false;
    link.onclick!({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  }
  assert.deepEqual(navEvents, [
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#system' },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#member/owner' },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: bareMsgSel },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: bareDocSel },
  ]);

  // Underscore and asterisk emphasis wrapping bare URLs (including internal underscores and balanced parens) stay consistent with Console.
  const emphSelSource = encodeURIComponent(JSON.stringify({ resource: topicResource('top_docs', 'artifacts/report_.md'), locator: { text: '目标原句', view: 'rendered' } }));
  const emphSelAddr = `#chat-top_alpha?source=${emphSelSource}`;
  const { root: emphRoot } = markdown([
    '强调 _https://example.test/italic_、__https://example.test/strong__、*https://example.test/star*、_https://example.test/a_b_c_、_https://example.test/Foo_(bar)_、(_https://example.test/a_(b)_c_)。',
    '普通 _提示_(待确认)、_one_(aside) and _two_、中文_斜体_文字；中文多下划线 _https://example.test/报告_内审_终稿.md_ 与 _res:topic/top_docs/artifacts/报告.md_内审_终稿.md_。',
    '相邻强调 *https://example.test/guide*的*发布说明*、**https://example.test/guide**的*发布说明*、*https://example.test/guide*的链接、_https://example.test/guide_ 的 _发布说明_、__https://example.test/guide__ 的 _发布说明_；无闭合保持字面 _https://example.test/guide_的链接 与 __https://example.test/guide__的_发布说明_。',
    `强调选区 _${emphSelAddr}_。`,
    '站内 _#chat-top_alpha_、__#system__、_res:topic/top_docs/artifacts/rfc.md_；不误伤 foo_https://example.test/word 与 [_https://example.test/inner_](https://example.test/outer)。',
  ].join('\n\n'), undefined, true, pdlIndex);
  const emphLinks = emphRoot.find('a');
  assert.equal(emphLinks.length, 18);
  assert.equal(emphLinks[0]!.href, 'https://example.test/italic');
  assert.equal(emphLinks[1]!.href, 'https://example.test/strong');
  assert.equal(emphLinks[2]!.href, 'https://example.test/star');
  assert.equal(emphLinks[3]!.href, 'https://example.test/a_b_c');
  assert.equal(emphLinks[4]!.href, 'https://example.test/Foo_(bar)');
  assert.equal(emphLinks[5]!.href, 'https://example.test/a_(b)_c');
  assert.equal(emphLinks[6]!.href, 'https://example.test/%E6%8A%A5%E5%91%8A_%E5%86%85%E5%AE%A1_%E7%BB%88%E7%A8%BF.md');
  assert.equal(emphLinks[6]!.textContent, 'https://example.test/报告_内审_终稿.md');
  assert.equal(emphLinks[6]!.find('em').length, 0, 'bare URL label text must stay literal without inner emphasis');
  assert.equal(emphLinks[7]!.textContent, 'artifacts/报告.md_内审_终稿.md');
  assert.deepEqual(emphRoot.find('p')[2]!.find('a').map((a) => a.href), [
    'https://example.test/guide',
    'https://example.test/guide',
    'https://example.test/guide',
    'https://example.test/guide',
    'https://example.test/guide',
  ]);
  assert.equal(emphRoot.find('p')[2]!.find('em').length, 8);
  assert.equal(emphRoot.find('p')[2]!.find('strong').length, 2);
  assert.equal(
    emphRoot.find('p')[2]!.children.filter((c) => typeof c === 'string').join(''),
    '相邻强调 的、的、的链接、 的 、 的 ；无闭合保持字面 _https://example.test/guide_的链接 与 __https://example.test/guide__的。',
  );
  assert.equal(emphLinks[13]!.href, '/' + emphSelAddr);
  assert.equal(emphLinks[13]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha');
  assert.equal(emphLinks[14]!.href, '/#chat-top_alpha');
  assert.equal(emphLinks[14]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha');
  assert.equal(emphLinks[15]!.href, '/#system');
  assert.equal(emphLinks[16]!.textContent, 'artifacts/rfc.md');
  assert.equal(emphLinks[17]!.href, 'https://example.test/outer');
  assert.equal(emphLinks[17]!.find('a').length, 1, 'must not nest bare link inside emphasized explicit link label');
  assert.deepEqual(emphRoot.find('p')[1]!.find('em').slice(0, 4).map((el) => el.children.join('')), ['提示', 'one', 'two', '斜体']);
  assert.equal(emphRoot.find('p')[1]!.children.filter((c) => typeof c === 'string').join(''), '普通 (待确认)、(aside) and 、中文文字；中文多下划线  与 。');
  assert.equal(emphRoot.find('p')[3]!.children.filter((c) => typeof c === 'string').join(''), '强调选区 。');
  assert.equal(emphRoot.find('em').length, 23);
  assert.equal(emphRoot.find('strong').length, 4);
  const emphP4Text = emphRoot.find('p')[4]!.children.filter((c) => typeof c === 'string').join('');
  assert.match(emphP4Text, /不误伤 foo_https:\/\/example\.test\/word 与 /);

  // Plugin-declared custom resource kinds in /api/console/pdl auto-link, resolve single & multi-segment address labels, and route via Console selection open.
  const datasetIndex = {
    dataset: { resources: { dataset: { owner: 'topic', singleSegment: true, label: 'address' } } },
    datasetMulti: { resources: { report: { owner: 'topic', label: 'address' } } },
  };
  const { root: dsStandalone } = markdown('样本 res:dataset/top_docs/ds_9、受限 res:dataset/top_docs/a/b、多段 res:report/top_docs/reports/run-9.json 与未知 res:other/top_docs/x。', undefined, true, datasetIndex);
  const dsStandaloneLinks = dsStandalone.find('a');
  assert.equal(dsStandaloneLinks.length, 2);
  assert.equal(dsStandaloneLinks[0]!.find('span')[0]?.dataset.referenceLabel, 'res:dataset/top_docs/ds_9');
  assert.match(dsStandaloneLinks[0]!.href, /^\/#chat-top_docs\?source=/);
  assert.equal(dsStandaloneLinks[1]!.find('span')[0]?.dataset.referenceLabel, 'res:report/top_docs/reports/run-9.json');
  assert.match(dsStandaloneLinks[1]!.href, /^\/#chat-top_docs\?source=/);

  // Duplicate resource kind declarations follow first-plugin-wins, and an already-open viewer re-renders live when PDL changes.
  const dupIndex = {
    alpha: { resources: { dataset: { owner: 'topic', label: 'address' } } },
    beta: { resources: { dataset: { owner: 'active', label: 'path' } } },
  };
  const { root: dupRoot, messages: dupMsgs, syncIndex: dupSync } = markdown('冲突 res:dataset/top_other/reports/run-9.json。', undefined, false, dupIndex);
  assert.equal(dupRoot.find('a')[0]!.find('span')[0]?.dataset.referenceLabel, 'res:dataset/top_other/reports/run-9.json');
  assert.match(dupRoot.find('a')[0]!.href, /^\/#chat-top_other\?source=/);
  // Simulate the console.pdl push after alpha is disabled without reloading the viewer: link hands over to beta (owner: active -> top_reader, label: path).
  assert.equal(dupSync({ beta: dupIndex.beta }), true);
  const handedLink = dupRoot.find('a')[0]!;
  assert.equal(handedLink.textContent, 'reports/run-9.json');
  assert.match(handedLink.href, /^\/#chat-top_reader\?source=/);
  let handedPrevented = false;
  handedLink.onclick!({ preventDefault: () => { handedPrevented = true; } });
  assert.equal(handedPrevented, true);
  assert.equal(dupMsgs.length, 1);
  assert.match((dupMsgs[0] as { href: string }).href, /^#chat-top_reader\?source=/);
  // Disabling beta too removes the link in place.
  assert.equal(dupSync({}), true);
  assert.equal(dupRoot.find('a').length, 0);

  // URL-encoded ?source= references to a changed resource kind also re-render in place so label keys switch from res:<kind>/... to chat-<topic>.
  const encodedSrc = encodeURIComponent(JSON.stringify({ resource: 'res:dataset/top_other/reports/run-9.json' }));
  const { root: encodedRoot, syncIndex: encodedSync } = markdown(`间接 #chat-top_reader?source=${encodedSrc}。`, undefined, false, dupIndex);
  assert.equal(encodedRoot.find('a')[0]!.find('span')[0]?.dataset.referenceLabel, 'res:dataset/top_other/reports/run-9.json');
  assert.equal(encodedSync({ beta: dupIndex.beta }), true);
  assert.equal(encodedRoot.find('a')[0]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_reader');

  // Unrelated Markdown documents must NOT re-render DOM nodes when an unrelated resource plugin changes (preserving active highlights/ranges).
  const { root: unrelatedRoot, syncIndex: unrelatedSync } = markdown('纯正文，不引用自定义资源。', undefined, false, dupIndex);
  const originalParagraph = unrelatedRoot.children[0];
  assert.equal(unrelatedSync({ beta: dupIndex.beta }), false);
  assert.equal(unrelatedRoot.children[0], originalParagraph, 'unrelated document DOM nodes must stay untouched');
  assert.equal(unrelatedSync({}), false);
  assert.equal(unrelatedRoot.children[0], originalParagraph);
  const { root: dsEmbedded, messages: dsMsgs } = markdown('样本 res:dataset/top_docs/ds_9。', undefined, false, datasetIndex);
  const dsLink = dsEmbedded.find('a')[0]!;
  let dsPrevented = false;
  dsLink.onclick!({ preventDefault: () => { dsPrevented = true; } });
  assert.equal(dsPrevented, true);
  assert.equal(dsMsgs.length, 1);
  const dsHref = (dsMsgs[0] as { href: string }).href;
  assert.deepEqual(JSON.parse(decodeURIComponent(dsHref.split('?source=')[1]!)), { resource: 'res:dataset/top_docs/ds_9' });
});


test('Markdown of another host reads the addresses in it as that host wrote them', () => {
  const pdlIndex = { plans: { views: { plans: { route: 'plans', item: true } } } }, topic = 'share:f1/topic/top_reader';
  const text = '#chat-top_reader/msg_1 [文档](res:topic/top_reader/artifacts/b.md) #plans/plan_1 [其他](#chat-top_mine) `#chat-top_reader`';
  const { root } = markdown(text, { resource: topicResource(topic, 'a.md') }, true, pdlIndex, topic);
  const links = root.find('a').map(({ href }) => decodeURIComponent(href));
  assert.deepEqual(links, [`/#${topic}/chat/msg_1`, `/works/view.html?topic=${topic}&resource=${topic}/artifacts/b.md`, `/#${topic}/plans/plan_1`, '/#share:f1/topic/top_mine', `/#${topic}`]);
});

test('Markdown viewer links only whole internal addresses in inline code', () => {
  const pdlIndex = {
    plans: { views: { plans: { route: 'plans', item: true } } },
  };
  const positive = [
    '`#chat-top_alpha`',
    '`#chat-top_alpha/msg_beta`',
    '`#plans/plan_gamma`',
    '`#member-owner`',
    '`res:work/top_alpha/wrk_42`',
    '`res:topic/top_alpha/artifacts/guide%20notes.md`',
  ].join('\n\n');

  const { root: standaloneRoot } = markdown(positive, undefined, true, pdlIndex);
  const standaloneLinks = standaloneRoot.find('a');
  assert.equal(standaloneLinks.length, 6);
  assert.equal(standaloneLinks[0]!.href, '/#chat-top_alpha');
  assert.equal(standaloneLinks[0]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha');
  assert.equal(standaloneLinks[1]!.href, '/#chat-top_alpha/msg_beta');
  assert.equal(standaloneLinks[1]!.find('span')[0]?.dataset.referenceLabel, 'chat-top_alpha/msg_beta');
  assert.equal(standaloneLinks[2]!.href, '/#plans/plan_gamma');
  assert.equal(standaloneLinks[2]!.find('span')[0]?.dataset.referenceLabel, 'plans/plan_gamma');
  assert.equal(standaloneLinks[3]!.href, '/#member-owner');
  assert.equal(standaloneLinks[3]!.find('span')[0]?.dataset.referenceLabel, 'member-owner');
  assert.equal(standaloneLinks[4]!.find('span')[0]?.dataset.referenceLabel, 'res:work/top_alpha/wrk_42');
  assert.deepEqual(Object.fromEntries(new URL(standaloneLinks[4]!.href, origin).searchParams), {
    topic: 'top_alpha', resource: 'res:work/top_alpha/wrk_42',
  });
  assert.equal(standaloneLinks[5]!.textContent, 'artifacts/guide notes.md');
  assert.deepEqual(Object.fromEntries(new URL(standaloneLinks[5]!.href, origin).searchParams), {
    topic: 'top_alpha', resource: 'res:topic/top_alpha/artifacts/guide%20notes.md',
  });
  assert.equal(standaloneRoot.find('code').length, 0);

  const { root: embeddedRoot, messages } = markdown(positive, undefined, false, pdlIndex);
  const embeddedLinks = embeddedRoot.find('a');
  assert.equal(embeddedLinks.length, 6);
  assert.equal(embeddedLinks[1]!.href, '/#chat-top_alpha/msg_beta');
  assert.equal(embeddedLinks[2]!.href, '/#plans/plan_gamma');
  assert.equal(embeddedLinks[4]!.find('span')[0]?.dataset.referenceLabel, 'res:work/top_alpha/wrk_42');
  assert.equal(embeddedLinks[5]!.textContent, 'artifacts/guide notes.md');
  for (const link of embeddedLinks) {
    let prevented = false;
    link.onclick!({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  }
  assert.deepEqual(messages.slice(0, 4), [
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#chat-top_alpha' },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#chat-top_alpha/msg_beta' },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#plans/plan_gamma' },
    { channel: 'hostlet-frame/v1', type: 'nav.open', topicId: 'top_reader', href: '#member-owner' },
  ]);
  assert.equal(messages.length, 6);
  const workHref = (messages[4] as { href: string }).href;
  assert.match(workHref, /^#chat-top_reader\?source=/);
  assert.deepEqual(JSON.parse(decodeURIComponent(workHref.split('?source=')[1]!)), { resource: 'res:work/top_alpha/wrk_42' });
  const docHref = (messages[5] as { href: string }).href;
  assert.deepEqual(JSON.parse(decodeURIComponent(docHref.split('?source=')[1]!)), { resource: 'res:topic/top_alpha/artifacts/guide%20notes.md' });

  const { root: explicitRoot } = markdown([
    '[自拟](#chat-top_alpha/msg_beta)',
    '[`#chat-top_alpha/msg_beta`](#chat-top_other/msg_other)',
  ].join('\n\n'), undefined, true, pdlIndex);
  const explicitLinks = explicitRoot.find('a');
  assert.equal(explicitLinks.length, 2);
  assert.equal(explicitLinks[0]!.href, '/#chat-top_alpha/msg_beta');
  assert.deepEqual(explicitLinks[0]!.children, ['自拟']);
  assert.equal(explicitLinks[0]!.find('span').length, 0);
  assert.equal(explicitLinks[1]!.href, '/#chat-top_other/msg_other');
  const nestedCodes = explicitLinks[1]!.find('code');
  assert.equal(nestedCodes.length, 1);
  assert.equal(nestedCodes[0]!.textContent, '#chat-top_alpha/msg_beta');
  assert.equal(explicitLinks[1]!.find('span').length, 0);

  const { root: literalRoot } = markdown([
    '`#chat-<topic>/<message>`',
    '`#plans/<plan>`',
    '`#unknown/item`',
    '`res:other/top_alpha/a.md`',
    '`res:topic/top_alpha/artifacts/%2e%2e/secret.md`',
    '`#chat-top_alpha/msg_beta extra`',
    '`#chat-top_alpha/msg_beta.`',
    '`https://example.test/a`',
    '`prefix #chat-top_alpha/msg_beta`',
    '``x`#chat-top_alpha/msg_beta`y``',
  ].join('\n\n') + '\n\n```text\n`#chat-top_alpha/msg_beta`\n```', undefined, true, pdlIndex);
  assert.equal(literalRoot.find('a').length, 0);
  assert.deepEqual(literalRoot.find('code').map((node) => node.textContent), [
    '#chat-<topic>/<message>',
    '#plans/<plan>',
    '#unknown/item',
    'res:other/top_alpha/a.md',
    'res:topic/top_alpha/artifacts/%2e%2e/secret.md',
    '#chat-top_alpha/msg_beta extra',
    '#chat-top_alpha/msg_beta.',
    'https://example.test/a',
    'prefix #chat-top_alpha/msg_beta',
    'x`#chat-top_alpha/msg_beta`y',
    '`#chat-top_alpha/msg_beta`',
  ]);
});

test('a path of a disk or of a host in a document of another one is only named', () => {
  const view = { resource: topicResource('share:f1/topic/top_reader', 'a.md'), url: '/p/share%3Af1%2Ftopic%2Ftop_reader/0/artifacts/a.md' };
  const { root } = markdown([
    '[next](b.md)', '[message](#chat-top_reader/msg_1)', '[web](https://example.test/x)',
    '[disk](file:///Users/someone/a.md)', '[path](/Users/someone/a.md)', '![route](/api/topics)', '[home](~/a.md)', '![beside](c.png)',
  ].join('\n\n'), view, false, undefined, 'share:f1/topic/top_reader');
  assert.deepEqual(root.find('a').map((link) => link.children[0]), ['next', 'message', 'web']);
  assert.deepEqual(root.find('img').map((image) => image.alt), ['beside']);
  for (const [at, words] of [[3, 'disk'], [4, 'path'], [5, 'route'], [6, 'home']] as const) assert.equal(root.find('p')[at]!.children.join(''), words);
});
