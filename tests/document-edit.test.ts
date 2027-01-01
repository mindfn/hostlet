import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import readXlsxFile from 'read-excel-file/node';
import { revealCommand } from '#platform';
import { apiPath } from '../src/core/address.ts';
import type { Entry } from '../src/core/entry.ts';
import { refResource, topicPathResource, topicResource } from '../src/core/resource.ts';
import type { ResourceChange, ResourceRef } from '../src/core/resource.ts';
import type { Member } from '../src/core/types.ts';
import { testDirectory, testHost } from './helpers.ts';

function documentApi(url: string, topicId: string) {
  const base = url + '/api/topics/' + topicId;
  const query = (resource: ResourceRef, extra?: Record<string, string>) => '?' + new URLSearchParams({ resource, ...extra });
  return {
    read: (resource: ResourceRef, extra?: Record<string, string>) => fetch(base + '/files/edit' + query(resource, extra)),
    view: (resource: ResourceRef) => fetch(base + '/works/resource' + query(resource)).then((response) => response.json()),
    save: (input: object) => fetch(base + '/files/edit', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }),
  };
}

test('closing a reader flushes the last observed scroll instead of saving the reflow during teardown', () => {
  const window = new EventTarget(), records = new Map<string, string>();
  const rect = { left: 0, right: 600, top: 0, bottom: 800 };
  const root = { children: [], getBoundingClientRect: () => rect };
  const scroll = Object.assign(new EventTarget(), { clientHeight: 800, scrollTop: 0, getBoundingClientRect: () => rect });
  const code = readFileSync(new URL('../src/plugins/works/web/reading-position.js', import.meta.url), 'utf8')
    .replace(/^import .*\r?\n/, '').replace('export function', 'function');
  const keep = runInNewContext(code + '\nkeepReadingPosition', {
    window, document: {}, setTimeout, clearTimeout, readingPoint: () => undefined,
    localStorage: { setItem: (key: string, value: string) => records.set(key, value) },
  });
  keep(scroll, () => ({ resource: 'res:topic/top_here/artifacts/notes.md', mode: 'rendered', root }), false);
  const position = () => [...records.values()].map(value => JSON.parse(value).top);
  scroll.scrollTop = 1843;
  scroll.dispatchEvent(new Event('scroll'));
  scroll.dispatchEvent(new Event('scrollend'));
  assert.deepEqual(position(), [1843]);
  scroll.scrollTop = 1799; // expanded layout of an iframe being detached
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(position(), [1843]);
  scroll.scrollTop = 2025;
  scroll.dispatchEvent(new Event('scroll'));
  scroll.scrollTop = 1981;
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(position(), [2025]);
});

test('file and directory moves relocate closed and memory-only drafts by canonical resource', () => {
  const records = new Map<string, string>();
  const sessionStorage = {
    get length() { return records.size; },
    key: (index: number) => [...records.keys()][index] ?? null,
    getItem: (key: string) => records.get(key) ?? null,
    setItem(key: string, value: string) {
      if (value.includes('memory only')) throw new DOMException('Storage full', 'QuotaExceededError');
      records.set(key, value);
    },
    removeItem: (key: string) => records.delete(key),
  };
  type Draft = { text: string; revision: string };
  type DocumentDraft = { read(): Draft | null; write(draft: Draft): boolean; persisted(): boolean };
  const script = readFileSync(new URL('../console/app/document-drafts.js', import.meta.url), 'utf8');
  const create = runInNewContext(script + '\ndocumentDraftStore') as (owner: { sessionStorage: typeof sessionStorage }) => {
    forDocument(topic: string, resource: string): DocumentDraft;
    move(change: ResourceChange): void;
  };
  const address = (path: string) => refResource('ref_project', path);
  const original = address('入库/样例 #.md'), renamed = address('入库/已改名.md');
  const closed = create({ sessionStorage });
  closed.forDocument('top_parent', original).write({ text: 'closed', revision: 'on-disk revision' });
  closed.forDocument('top_child', original).write({ text: 'inherited view', revision: 'on-disk revision' });
  const current = create({ sessionStorage });
  const nested = address('入库/子目录/内稿.md');
  const neighbor = address('入库旁/笔记.md');
  assert.equal(current.forDocument('top_parent', nested).write({ text: 'memory only', revision: 'nested revision' }), false);
  current.forDocument('top_parent', neighbor).write({ text: 'neighbor', revision: 'neighbor revision' });
  current.move({ kind: 'moved', topicId: 'top_parent', resource: original, nextResource: renamed });
  assert.equal(current.forDocument('top_parent', original).read(), null);
  assert.equal(current.forDocument('top_child', original).read(), null);
  assert.equal(current.forDocument('top_parent', renamed).read()?.text, 'closed');
  assert.equal(current.forDocument('top_child', renamed).read()?.text, 'inherited view');

  current.move({ kind: 'moved', topicId: 'top_parent', resource: address('入库'), nextResource: address('归档 编校') });
  assert.equal(current.forDocument('top_parent', renamed).read(), null);
  assert.equal(current.forDocument('top_parent', nested).read(), null);
  const moved = current.forDocument('top_parent', address('归档 编校/已改名.md'));
  const movedNested = current.forDocument('top_parent', address('归档 编校/子目录/内稿.md'));
  assert.equal(moved.read()?.revision, 'on-disk revision');
  assert.equal(moved.persisted(), true);
  assert.equal(movedNested.read()?.text, 'memory only');
  assert.equal(movedNested.persisted(), false);
  assert.equal(current.forDocument('top_parent', neighbor).read()?.text, 'neighbor');
  const reopened = create({ sessionStorage });
  assert.equal(reopened.forDocument('top_parent', address('归档 编校/已改名.md')).read()?.text, 'closed');
  assert.equal(reopened.forDocument('top_parent', renamed).read(), null);
});

test('a long Markdown source saves in full and concurrent saves cannot overwrite the first edit', async () => {
  const changes: ResourceChange[] = [];
  const t = await testHost(undefined, [{
    name: 'edit-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  const topic = t.topics.create({ title: 'Long Markdown' });
  const path = join(topic.dir, 'artifacts', 'notes.md'), resource = topicResource(topic.id, 'notes.md');
  const original = '# Original\r\n\r\n' + 'body '.repeat(82_000) + '\r\n\r\nFinal line.\r\n';
  writeFileSync(path, '\uFEFF' + original);
  const api = documentApi(t.host.url, topic.id);
  const preview = await fetch(t.host.url + '/api/topics/' + topic.id + '/file?path=artifacts/notes.md').then((r) => r.json());
  assert.equal(preview.truncated, true);
  const { text, revision } = await api.read(resource).then((r) => r.json());
  assert.equal(text, original);
  const edits = ['Draft A', 'Draft B'].map((title) => text.replace('Original', title).replaceAll('\r\n', '\n'));
  const saves = await Promise.all(edits.map((text) => api.save({ resource, revision, text })));
  assert.deepEqual(saves.map((r) => r.status).sort(), [200, 409]);
  const winner = edits[saves.findIndex((r) => r.ok)]!;
  assert.equal(readFileSync(path, 'utf8'), '\uFEFF' + winner.replaceAll('\n', '\r\n'));
  assert.deepEqual(changes, [{ topicId: topic.id, resource, kind: 'updated' }]);
  const works = await fetch(t.host.url + '/api/topics/' + topic.id + '/works?scope=own').then((r) => r.json());
  assert.deepEqual([works[0].resource, works[0].updatedBy, works[0].updatedByBasis], [resource, 'owner', 'write']);
  const current = await api.read(resource).then((r) => r.json());
  writeFileSync(path, '# Independently updated');
  assert.equal((await api.save({ resource, revision: current.revision, text: winner })).status, 409);
  assert.equal(readFileSync(path, 'utf8'), '# Independently updated');
  await t.close();
});

test('Office previews expose PPTX read-only and only the local console can hand an Office original to the OS', async (test) => {
  let entry!: Entry;
  const t = await testHost(undefined, [{ name: 'test-dispatch', start(ctx) { entry = ctx.get('entry'); } }]);
  test.after(() => t.close());
  const gateway = createServer((req, res) => { void entry.dispatch(req, res); }).listen(0, '127.0.0.1');
  test.after(() => gateway.close());
  await once(gateway, 'listening');
  const address = gateway.address();
  assert.ok(address && typeof address !== 'string');
  const gatewayUrl = `http://127.0.0.1:${address.port}`;

  const launch = test.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    (args.at(-1) as (error: null) => void)(null);
  });
  const project = testDirectory('office-project-');
  const topic = t.topics.create({ title: 'Office', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const api = documentApi(t.host.url, topic.id);
  const open = (origin: string, resource: ResourceRef, headers?: Record<string, string>) => fetch(`${origin}/api/topics/${topic.id}/open`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ resource }),
  });
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    const name = `会议记录, final.${ext}`, file = join(project, name), resource = refResource(ref.refId, name);
    writeFileSync(file, bytes);
    const view = await api.view(resource);
    assert.equal(view.open.renderer, ext);
    assert.equal(view.capabilities.annotatable, true);
    assert.equal(view.capabilities.editable, ext !== 'pptx');
    assert.equal(view.launch, true);
    // Stub ZIP lacks Word/Excel main parts (and PPTX has no editor), so read/save stay 415.
    assert.equal((await api.read(resource)).status, 415);
    assert.equal((await api.save({ resource, revision: 'unused', text: 'Overwrite' })).status, ext === 'pptx' ? 415 : 409);
    const before = launch.mock.callCount();
    assert.equal((await open(t.host.url, resource, { origin: gatewayUrl })).status, 403);
    assert.equal((await open(gatewayUrl, resource)).status, 403);
    assert.equal(launch.mock.callCount(), before);
    assert.equal((await open(t.host.url, resource)).status, 200);
    const { command, args, options } = revealCommand(process.platform, realpathSync.native(file), true);
    assert.deepEqual(launch.mock.calls.at(-1)!.arguments.slice(0, 3), [command, args, options]);
    assert.deepEqual(readFileSync(file), bytes);
  }
  const before = launch.mock.callCount();
  for (const name of ['readable.md', 'foreign.exe', 'macros.docm', 'renamed.docx']) {
    const resource = refResource(ref.refId, name);
    writeFileSync(join(project, name), 'Plain text');
    if (name !== 'renamed.docx') assert.equal((await api.view(resource)).launch, false);
    assert.equal((await open(t.host.url, resource)).status, 415);
  }
  assert.equal((await open(t.host.url, refResource(ref.refId, 'missing.docx'))).status, 404);
  assert.equal(launch.mock.callCount(), before);
});

test('DOCX in-place editor merges identical runs, preserves hint/lang and read-only structures, and saves losslessly', async (tCtx) => {
  const t = await testHost(), project = testDirectory('docx-edit-');
  tCtx.after(() => t.close());
  const topic = t.topics.create({ title: 'DOCX edit', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const resource = refResource(ref.refId, 'sample.docx'), path = join(project, 'sample.docx');
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${word}" xmlns:m="${math}" xmlns:r="${office}">
<w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
    <w:r w:rsidR="001"><w:rPr><w:rFonts w:ascii="Times New Roman"/><w:b/></w:rPr><w:t>Hello </w:t></w:r>
    <w:proofErr w:type="spellStart"/>
    <w:r w:rsidR="002"><w:rPr><w:rFonts w:ascii="Times New Roman"/><w:b/><w:noProof/></w:rPr><w:lastRenderedPageBreak/><w:t>World</w:t></w:r>
    <w:proofErr w:type="spellEnd"/>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hint="eastAsia"/><w:b/></w:rPr><w:t>中文</w:t></w:r>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman"/><w:b/><w:lang w:val="en-US"/></w:rPr><w:t>Lang</w:t></w:r>
  </w:p>
  <w:p>
    <w:r><w:rPr><w:b/></w:rPr><w:t>Line 1</w:t><w:br/><w:t>Line 2</w:t></w:r>
    <w:hyperlink r:id="rId1"><w:r><w:t>ReadOnlyLink</w:t></w:r></w:hyperlink>
    <w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>7</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>
    <w:ins w:id="1" w:author="A"><w:r><w:t>TrackedIns</w:t></w:r></w:ins>
    <w:del w:id="2" w:author="A"><w:r><w:delText>TrackedDel</w:delText></w:r></w:del>
    <w:r><w:rPr><w:vanish/></w:rPr><w:t>HiddenText</w:t></w:r>
    <m:oMath><m:r><m:t>x+y</m:t></m:r></m:oMath>
  </w:p>
  <w:sdt><w:sdtContent><w:p><w:r><w:t>SdtReadOnly</w:t></w:r></w:p></w:sdtContent></w:sdt>
  <w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>TextboxReadOnly</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:pPr><w:rPr><w:color w:val="0055AA"/></w:rPr></w:pPr></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>
</w:body>
</w:document>`;
  const zip = new JSZip();
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${rels}"><Relationship Id="doc" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': documentXml,
    'word/header1.xml': `<w:hdr xmlns:w="${word}"><w:p><w:r><w:t>HeaderText</w:t></w:r></w:p></w:hdr>`,
    'word/styles.xml': `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Heading1"/></w:styles>`,
    'word/media/sample.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADElEQVQIHWP4z8DwHwAFgAI/8wWqVQAAAABJRU5ErkJggg==', 'base64'),
  };
  for (const [name, bytes] of Object.entries(entries)) zip.file(name, bytes, { createFolders: false });
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }));

  const api = documentApi(t.host.url, topic.id);
  const view = await api.view(resource);
  assert.equal(view.capabilities.editable, true);

  const editData = await api.read(resource).then((r) => r.json());
  assert.equal(editData.format, 'docx');
  assert.equal(editData.part, 'word/document.xml');
  // Runs differing in w:hint or w:lang are NOT merged; identical rPr across proofErr/lastRenderedPageBreak ARE merged.
  assert.deepEqual(editData.segments, [
    { index: 0, text: 'Hello World' },
    { index: 1, text: '中文' },
    { index: 2, text: 'Lang' },
    { index: 3, text: 'Line 1' },
    { index: 4, text: 'Line 2' },
    { index: 5, text: '' },
    { index: 6, text: '' },
  ]);
  assert.equal(editData.marks[0].kind, 'run');
  assert.equal(editData.marks[0].firstText, 'Hello ');
  assert.equal(editData.marks[3].kind, 'split');
  assert.equal(editData.marks[4].kind, 'split-part');
  assert.equal(editData.marks[5].kind, 'empty-p');

  // Payload validation: must supply exactly one matching payload.
  assert.equal((await api.save({ resource, revision: editData.revision, text: 'wrong' })).status, 400);
  assert.equal((await api.save({ resource, revision: editData.revision, text: 'a', segments: [] })).status, 400);
  assert.equal((await api.save({ resource, revision: editData.revision, segments: [{ index: 99, text: 'oob' }] })).status, 400);

  // Apply edits across merged run, split-br run, and styled/empty table cells.
  const saveRes = await api.save({
    resource,
    revision: editData.revision,
    segments: [
      { index: 0, text: '  🙂 Updated & <Title>  ' },
      { index: 4, text: 'Line 2 edited' },
      { index: 5, text: 'Styled cell' },
      { index: 6, text: 'Plain empty cell' },
    ],
  });
  assert.equal(saveRes.status, 200);

  // Verify every non-document ZIP part is byte-identical.
  const savedZip = await JSZip.loadAsync(readFileSync(path));
  assert.deepEqual(Object.keys(savedZip.files).sort(), Object.keys(entries).sort());
  for (const [name, bytes] of Object.entries(entries)) {
    if (name === 'word/document.xml') continue;
    assert.deepEqual(await savedZip.file(name)!.async('nodebuffer'), Buffer.from(bytes));
  }
  const savedXml = await savedZip.file('word/document.xml')!.async('string');
  assert(savedXml.includes('<w:t xml:space="preserve">  🙂 Updated &amp; &lt;Title&gt;  </w:t>'));
  assert(savedXml.includes('<w:t>Line 1</w:t><w:br/><w:t>Line 2 edited</w:t>'));
  assert(savedXml.includes('<w:r><w:rPr><w:color w:val="0055AA"/></w:rPr><w:t xml:space="preserve">Styled cell</w:t></w:r>'));
  assert(savedXml.includes('<w:p><w:r><w:t xml:space="preserve">Plain empty cell</w:t></w:r></w:p>'));
  // Read-only elements untouched verbatim.
  for (const intact of ['ReadOnlyLink', '<w:t>7</w:t>', 'TrackedIns', 'TrackedDel', 'HiddenText', 'x+y', 'SdtReadOnly', 'TextboxReadOnly']) {
    assert(savedXml.includes(intact), `Expected read-only token preserved: ${intact}`);
  }
  // Stale revision rejected with 409.
  assert.equal((await api.save({ resource, revision: editData.revision, segments: [{ index: 1, text: 'stale' }] })).status, 409);

  // Re-read updated segments cleanly.
  const reread = await api.read(resource).then((r) => r.json());
  assert.equal(reread.segments[0].text, '  🙂 Updated & <Title>  ');
  assert.equal(reread.segments[4].text, 'Line 2 edited');
  assert.equal(reread.segments[5].text, 'Styled cell');
  assert.equal(reread.segments[6].text, 'Plain empty cell');
});

test('DOCX editor locks runs hidden via inherited styles, cycles, or broken styles.xml across read and apply', async (tCtx) => {
  const t = await testHost(), project = testDirectory('docx-styles-');
  tCtx.after(() => t.close());
  const topic = t.topics.create({ title: 'DOCX styles', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const api = documentApi(t.host.url, topic.id);
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  // 1. Character style with w:vanish, derived style with w:vanish w:val="0" (stays hidden per toggle rules),
  //    direct run w:vanish w:val="0" override (visible), paragraph style with basedOn w:webHidden, and cyclic basedOn.
  const styledPath = join(project, 'inherited-hidden.docx');
  const styledRes = refResource(ref.refId, 'inherited-hidden.docx');
  const styledZip = new JSZip();
  styledZip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>');
  styledZip.file('_rels/.rels', `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`);
  styledZip.file('word/_rels/document.xml.rels', `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/styles" Target="styles.xml"/></Relationships>`);
  styledZip.file('word/styles.xml', `<w:styles xmlns:w="${word}">
    <w:style w:type="character" w:styleId="HiddenChar"><w:rPr><w:vanish/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="DerivedCharFalse"><w:basedOn w:val="HiddenChar"/><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="HiddenParaBase"><w:rPr><w:webHidden/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="HiddenParaChild"><w:basedOn w:val="HiddenParaBase"/></w:style>
    <w:style w:type="paragraph" w:styleId="DerivedParaFalse"><w:basedOn w:val="HiddenParaBase"/><w:rPr><w:webHidden w:val="0"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="SepStyle"><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="CycleA"><w:basedOn w:val="CycleB"/></w:style>
    <w:style w:type="paragraph" w:styleId="CycleB"><w:basedOn w:val="CycleA"/></w:style>
  </w:styles>`);
  styledZip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body>
    <w:p>
      <w:r><w:rPr><w:rStyle w:val="HiddenChar"/></w:rPr><w:t>CharHidden</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="DerivedCharFalse"/></w:rPr><w:t>DerivedStyleFalseStillHidden</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="DerivedCharFalse"/><w:vanish w:val="0"/></w:rPr><w:t>DirectFalseOverridesDerived</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="HiddenChar"/><w:vanish w:val="0"/></w:rPr><w:t>ExplicitVisible</w:t></w:r>
      <w:r><w:t>PlainVisible</w:t></w:r>
    </w:p>
    <w:p><w:pPr><w:pStyle w:val="SepStyle"/></w:pPr><w:r><w:t>ParaMarkVanishOnly</w:t></w:r></w:p>
    <w:p><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr></w:p>
    <w:p><w:pPr><w:pStyle w:val="HiddenParaChild"/></w:pPr><w:r><w:t>InheritedParaHidden</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="DerivedParaFalse"/></w:pPr><w:r><w:t>DerivedParaFalseStillHidden</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="CycleA"/></w:pPr><w:r><w:t>CyclicStylePara</w:t></w:r></w:p>
  </w:body></w:document>`);
  writeFileSync(styledPath, await styledZip.generateAsync({ type: 'nodebuffer' }));

  const data = await api.read(styledRes).then((r) => r.json());
  assert.deepEqual(data.segments, [
    { index: 0, text: 'DirectFalseOverridesDerived' },
    { index: 1, text: 'ExplicitVisible' },
    { index: 2, text: 'PlainVisible' },
    { index: 3, text: 'ParaMarkVanishOnly' },
  ]);
  // Applying out-of-range segment (trying to touch hidden text) is rejected; editing visible text leaves all hidden runs intact.
  assert.equal((await api.save({ resource: styledRes, revision: data.revision, segments: [{ index: 4, text: 'Nope' }] })).status, 400);
  assert.equal((await api.save({ resource: styledRes, revision: data.revision, segments: [{ index: 2, text: 'EditedVisible' }] })).status, 200);
  const savedXml = await (await JSZip.loadAsync(readFileSync(styledPath))).file('word/document.xml')!.async('string');
  assert(savedXml.includes('<w:t>CharHidden</w:t>'));
  assert(savedXml.includes('<w:t>DerivedStyleFalseStillHidden</w:t>'));
  assert(savedXml.includes('<w:t>InheritedParaHidden</w:t>'));
  assert(savedXml.includes('<w:t>DerivedParaFalseStillHidden</w:t>'));
  assert(savedXml.includes('<w:t>CyclicStylePara</w:t>'));
  assert(savedXml.includes('<w:t>EditedVisible</w:t>'));

  // 2. Declared styles.xml missing from package -> indeterminate styles keep all runs read-only.
  const brokenPath = join(project, 'broken-styles.docx');
  const brokenRes = refResource(ref.refId, 'broken-styles.docx');
  const brokenZip = new JSZip();
  brokenZip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  brokenZip.file('word/_rels/document.xml.rels', `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/styles" Target="missing-styles.xml"/></Relationships>`);
  brokenZip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>Uncertain</w:t></w:r></w:p></w:body></w:document>`);
  writeFileSync(brokenPath, await brokenZip.generateAsync({ type: 'nodebuffer' }));
  const brokenData = await api.read(brokenRes).then((r) => r.json());
  assert.deepEqual(brokenData.segments, []);

  // 3. Absent styles.xml with styled run -> styled run locked, plain unstyled run editable; docDefaults vanish locks unstyled runs.
  const noStylesPath = join(project, 'no-styles.docx');
  const noStylesRes = refResource(ref.refId, 'no-styles.docx');
  const noStylesZip = new JSZip();
  noStylesZip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  noStylesZip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:rPr><w:rStyle w:val="Unknown"/></w:rPr><w:t>StyledNoPart</w:t></w:r><w:r><w:t>PlainNoPart</w:t></w:r></w:p></w:body></w:document>`);
  writeFileSync(noStylesPath, await noStylesZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual((await api.read(noStylesRes).then((r) => r.json())).segments, [{ index: 0, text: 'PlainNoPart' }]);

  const defaultsPath = join(project, 'defaults-hidden.docx');
  const defaultsRes = refResource(ref.refId, 'defaults-hidden.docx');
  const defaultsZip = new JSZip();
  defaultsZip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>');
  defaultsZip.file('word/_rels/document.xml.rels', `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/styles" Target="styles.xml"/></Relationships>`);
  defaultsZip.file('word/styles.xml', `<w:styles xmlns:w="${word}"><w:docDefaults><w:rPrDefault><w:rPr><w:b></w:b><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`);
  defaultsZip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>DefaultHidden</w:t></w:r><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>ShownOverride</w:t></w:r></w:p></w:body></w:document>`);
  writeFileSync(defaultsPath, await defaultsZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual((await api.read(defaultsRes).then((r) => r.json())).segments, [{ index: 0, text: 'ShownOverride' }]);
});

test('XLSX in-place editor loads per sheet, locks formulas/array-ranges/merges/dates/rich-text/protected sheets, and writes losslessly', async (tCtx) => {
  const t = await testHost(), project = testDirectory('xlsx-edit-');
  tCtx.after(() => t.close());
  const topic = t.topics.create({ title: 'XLSX edit', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const resource = refResource(ref.refId, 'sheet.xlsx'), path = join(project, 'sheet.xlsx');
  const ss = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relPkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const relOffice = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  const entries: Record<string, string> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': `<Relationships xmlns="${relPkg}"><Relationship Id="rId1" Type="${relOffice}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relPkg}">
      <Relationship Id="rId1" Type="${relOffice}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${relOffice}/worksheet" Target="worksheets/sheet2.xml"/>
      <Relationship Id="rId3" Type="${relOffice}/worksheet" Target="worksheets/sheet3.xml"/>
      <Relationship Id="rId4" Type="${relOffice}/styles" Target="styles.xml"/>
      <Relationship Id="rId5" Type="${relOffice}/sharedStrings" Target="sharedStrings.xml"/>
    </Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${ss}" xmlns:r="${relOffice}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Locked" sheetId="2" r:id="rId2"/><sheet name="PrefsOnly" sheetId="3" r:id="rId3"/></sheets><calcPr calcId="144525"/></workbook>`,
    'xl/styles.xml': `<styleSheet xmlns="${ss}">
      <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>
      <cellXfs count="4">
        <xf numFmtId="0"/>
        <xf numFmtId="14"/>
        <xf numFmtId="164"/>
        <xf numFmtId="49"/>
      </cellXfs>
    </styleSheet>`,
    'xl/sharedStrings.xml': `<sst xmlns="${ss}" count="2" uniqueCount="2"><si><t>PlainShared</t></si><si><r><rPr><b/></rPr><t>Rich</t></r><r><t>Text</t></r></si></sst>`,
    // Sheet 1: merged A1:B1, direct formula D2, array formula E2:E4 where E3/E4 have NO <f> tag (only cached <v>),
    // date cells F2 (built-in) & G2 (custom), rich-text H2, error I2, cm metadata J2, @ text K2, plain cells A2/B2/C2.
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${ss}"><dimension ref="A1:K4"/><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c></row>
      <row r="2">
        <c r="A2" t="s"><v>0</v></c>
        <c r="B2"><v>10</v></c>
        <c r="C2" t="b"><v>1</v></c>
        <c r="D2"><f>SUM(B2:B4)</f><v>10</v></c>
        <c r="E2"><f t="array" ref="E2:E4">B2:B4*2</f><v>20</v></c>
        <c r="F2" s="1"><v>46000</v></c>
        <c r="G2" s="2"><v>46000</v></c>
        <c r="H2" t="s"><v>1</v></c>
        <c r="I2" t="e"><v>#DIV/0!</v></c>
        <c r="J2" cm="1"><v>5</v></c>
        <c r="K2" s="3" t="inlineStr"><is><t>00123</t></is></c>
      </row>
      <row r="3"><c r="B3" s="3"><v>99</v></c><c r="E3"><v>0</v></c></row>
      <row r="4"><c r="E4"><v>0</v></c></row>
    </sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${ss}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><sheetProtection sheet="1"/></worksheet>`,
    'xl/worksheets/sheet3.xml': `<worksheet xmlns="${ss}"><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData><sheetProtection formatCells="0" autoFilter="0"/></worksheet>`,
    'customXml/item1.xml': '<custom>untouched</custom>',
  };
  const zip = new JSZip();
  for (const [name, xml] of Object.entries(entries)) zip.file(name, xml, { createFolders: false });
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }));

  const api = documentApi(t.host.url, topic.id);
  assert.equal((await api.view(resource)).capabilities.editable, true);

  // Per-sheet read returns ONLY the requested sheet.
  const s0 = await api.read(resource, { sheet: '0' }).then((r) => r.json());
  assert.equal(s0.format, 'xlsx');
  assert.equal(s0.sheetCount, 3);
  assert.equal(s0.sheet.index, 0);
  assert.equal(s0.sheet.name, 'Data');
  assert.equal(s0.sheet.protected, false);
  assert.equal(s0.sheet.hasFormulas, true);
  assert.deepEqual(s0.sheet.merges, ['A1:B1']);
  assert.deepEqual(s0.sheet.formulaRanges, ['E2:E4']);
  assert.equal(s0.sheet.locked.D2, 'formula');
  assert.equal(s0.sheet.locked.F2, 'date');
  assert.equal(s0.sheet.locked.G2, 'date');
  assert.equal(s0.sheet.locked.H2, 'richText');
  assert.equal(s0.sheet.locked.I2, 'error');
  assert.equal(s0.sheet.locked.J2, 'complex');
  assert(s0.sheet.textFormatRefs.includes('K2'));
  assert.equal(s0.sheet.rawValues.A2, 'PlainShared');
  assert.equal(s0.sheet.rawValues.B2, 10);
  assert.equal(s0.sheet.rawValues.C2, true);
  assert.equal(s0.sheet.rawValues.E3, undefined); // covered by array formula range E2:E4

  const s1 = await api.read(resource, { sheet: '1' }).then((r) => r.json());
  assert.equal(s1.sheet.protected, true);
  const s2 = await api.read(resource, { sheet: '2' }).then((r) => r.json());
  assert.equal(s2.sheet.protected, false);
  assert.equal((await api.read(resource, { sheet: '9' })).status, 400);

  // Server strictly rejects every read-only boundary, including slave cell E3 without <f>!
  for (const blocked of [
    { sheet: 0, ref: 'A1', value: 'x' }, // merged anchor
    { sheet: 0, ref: 'B1', value: 'x' }, // merged covered
    { sheet: 0, ref: 'D2', value: 1 },   // direct formula
    { sheet: 0, ref: 'E2', value: 1 },   // array formula master
    { sheet: 0, ref: 'E3', value: 1 },   // array formula slave WITHOUT <f>!
    { sheet: 0, ref: 'F2', value: 1 },   // built-in date style
    { sheet: 0, ref: 'G2', value: 1 },   // custom date style
    { sheet: 0, ref: 'H2', value: 'x' }, // rich-text sharedString
    { sheet: 0, ref: 'I2', value: 'x' }, // error cell
    { sheet: 0, ref: 'J2', value: 1 },   // cm metadata cell
    { sheet: 1, ref: 'A1', value: 2 },   // sheetProtection sheet="1"
  ]) {
    assert.equal((await api.save({ resource, revision: s0.revision, cells: [blocked] })).status, 400,
      `Expected read-only rejection for ${blocked.sheet}:${blocked.ref}`);
  }
  // Payload validation.
  assert.equal((await api.save({ resource, revision: s0.revision, text: 'wrong' })).status, 400);
  assert.equal((await api.save({ resource, revision: s0.revision, cells: [{ sheet: 0, ref: 'A2', value: '1' }, { sheet: 0, ref: 'A2', value: '2' }] })).status, 400);

  // Save atomic multi-sheet edits across Sheet 0 and Sheet 2 (unprotected preference tag).
  const saveRes = await api.save({
    resource,
    revision: s0.revision,
    cells: [
      { sheet: 0, ref: 'A2', value: '  新文本 & <值> _x0041_\n第二行  ' },
      { sheet: 0, ref: 'B2', value: 42.5 },
      { sheet: 0, ref: 'C2', value: false },
      { sheet: 0, ref: 'K2', value: '00456' },
      { sheet: 0, ref: 'B3', value: null }, // clear styled cell -> keep s="3"
      { sheet: 0, ref: 'L2', value: '同行新格' },
      { sheet: 0, ref: 'B7', value: 123 },
      { sheet: 2, ref: 'A1', value: 88 },
    ],
  });
  assert.equal(saveRes.status, 200);

  // Verify untouched ZIP entries byte-identical + fullCalcOnLoad="1" set + style kept on cleared cell.
  const outBuf = readFileSync(path);
  const outZip = await JSZip.loadAsync(outBuf);
  assert.deepEqual(Object.keys(outZip.files).sort(), Object.keys(entries).sort());
  for (const name of ['xl/styles.xml', 'xl/sharedStrings.xml', 'xl/worksheets/sheet2.xml', 'customXml/item1.xml']) {
    assert.equal(await outZip.file(name)!.async('string'), entries[name]);
  }
  const outWb = await outZip.file('xl/workbook.xml')!.async('string');
  assert(outWb.includes('fullCalcOnLoad="1"'));
  const outS1 = await outZip.file('xl/worksheets/sheet1.xml')!.async('string');
  assert(outS1.includes('<c r="B3" s="3"/>'));
  assert(outS1.includes('ref="A1:L7"'));
  assert(outS1.includes('<c r="E3"><v>0</v></c>'));

  // Round-trip via read-excel-file AND files.edit.
  const parsedSheets = await readXlsxFile(outBuf, { trim: false });
  assert.equal(parsedSheets[0]!.data[1]![0], '  新文本 & <值> _x0041_\n第二行  ');
  assert.equal(parsedSheets[0]!.data[1]![1], 42.5);
  assert.equal(parsedSheets[0]!.data[1]![2], false);
  assert.equal(parsedSheets[0]!.data[1]![10], '00456');
  assert.equal(parsedSheets[0]!.data[1]![11], '同行新格');
  assert.equal(parsedSheets[0]!.data[2]![1], null);
  assert.equal(parsedSheets[0]!.data[6]![1], 123);
  assert.equal(parsedSheets[2]!.data[0]![0], 88);

  const reread0 = await api.read(resource, { sheet: '0' }).then((r) => r.json());
  assert.equal(reread0.sheet.rawValues.A2, '  新文本 & <值> _x0041_\n第二行  ');
  assert.equal(reread0.sheet.rawValues.B2, 42.5);
  assert.equal(reread0.sheet.rawValues.K2, '00456');
  assert.equal(reread0.sheet.rawValues.B3, undefined);
  assert.equal((await api.save({ resource, revision: s0.revision, cells: [{ sheet: 0, ref: 'B2', value: 1 }] })).status, 409);
});

test('office-edit browser helpers match Node SHA-256 fallback and enforce XLSX value typing rules', async () => {
  const { sha256Hex, parseXlsxInputValue } = await import(new URL('../src/plugins/works/web/office-edit.js', import.meta.url).href) as {
    sha256Hex: (buf: Buffer | ArrayBuffer) => Promise<string>;
    parseXlsxInputValue: (raw: string, opts: { origValue: string | number | boolean | null; textFormat: boolean }) =>
      { error: 'formula' } | { value: string | number | boolean | null };
  };
  const sample = Buffer.from('Hostlet Office in-place edit — 测试 2026');
  const expected = hash('sha256', sample);
  assert.equal(await sha256Hex(sample), expected);
  // Exercise pure-JS fallback when crypto.subtle is unavailable (HTTP LAN context).
  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    assert.equal(await sha256Hex(sample), expected);
  } finally {
    if (origCrypto) Object.defineProperty(globalThis, 'crypto', origCrypto);
  }
  assert.deepEqual(parseXlsxInputValue('=SUM(A1:A5)', { origValue: 1, textFormat: false }), { error: 'formula' });
  assert.deepEqual(parseXlsxInputValue('', { origValue: 1, textFormat: false }), { value: null });
  // Existing text keeps string type even when edited to digits.
  assert.deepEqual(parseXlsxInputValue('2027', { origValue: '2026', textFormat: false }), { value: '2027' });
  // '@' text-formatted empty cell keeps string type.
  assert.deepEqual(parseXlsxInputValue('42', { origValue: null, textFormat: true }), { value: '42' });
  // Leading-zero codes stay strings; plain numbers within 15 significant digits become numbers; >15 sig digits (int or decimal) stay strings.
  assert.deepEqual(parseXlsxInputValue('00123', { origValue: null, textFormat: false }), { value: '00123' });
  assert.deepEqual(parseXlsxInputValue('-88.5', { origValue: 10, textFormat: false }), { value: -88.5 });
  assert.deepEqual(parseXlsxInputValue('0.123456789012345', { origValue: 0, textFormat: false }), { value: 0.123456789012345 });
  assert.deepEqual(parseXlsxInputValue('0.1234567890123456', { origValue: 0, textFormat: false }), { value: '0.1234567890123456' });
  assert.deepEqual(parseXlsxInputValue('0.123456789012345678', { origValue: 0, textFormat: false }), { value: '0.123456789012345678' });
  assert.deepEqual(parseXlsxInputValue('-1234567890.123456', { origValue: 0, textFormat: false }), { value: '-1234567890.123456' });
  assert.deepEqual(parseXlsxInputValue('12345678901234567', { origValue: null, textFormat: false }), { value: '12345678901234567' });
  // Ordinary zeros remain numeric 0; non-zero decimals that underflow to 0 or subnormal stay exact text.
  for (const zeroText of ['0', '-0', '0.0', '0.00']) {
    const out = parseXlsxInputValue(zeroText, { origValue: 1, textFormat: false });
    assert.deepEqual(out, { value: 0 });
    assert.equal(Object.is((out as { value: number }).value, 0), true);
  }
  const underflowTiny = '0.' + '0'.repeat(330) + '1';
  const negUnderflowTiny = '-' + underflowTiny;
  const subnormalTiny = '0.' + '0'.repeat(315) + '12345';
  assert.deepEqual(parseXlsxInputValue(underflowTiny, { origValue: 0, textFormat: false }), { value: underflowTiny });
  assert.deepEqual(parseXlsxInputValue(negUnderflowTiny, { origValue: 0, textFormat: false }), { value: negUnderflowTiny });
  assert.deepEqual(parseXlsxInputValue(subnormalTiny, { origValue: 0, textFormat: false }), { value: subnormalTiny });
  assert.deepEqual(parseXlsxInputValue('0.00000123456789012345', { origValue: 0, textFormat: false }), { value: 1.23456789012345e-6 });
  assert.deepEqual(parseXlsxInputValue('false', { origValue: true, textFormat: false }), { value: false });
});

test('XLSX sheet-switch race (First -> delayed Second -> cached First) keeps First bound and saves to sheet 0', async (tCtx) => {
  const t = await testHost(), project = testDirectory('xlsx-race-');
  tCtx.after(() => t.close());
  const topic = t.topics.create({ title: 'XLSX race', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const path = join(project, 'race.xlsx');
  const resource = refResource(ref.refId, 'race.xlsx');
  const ss = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relPkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const relOffice = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('_rels/.rels', `<Relationships xmlns="${relPkg}"><Relationship Id="rId1" Type="${relOffice}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<workbook xmlns="${ss}" xmlns:r="${relOffice}"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${relPkg}"><Relationship Id="rId1" Type="${relOffice}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relOffice}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`);
  zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="${ss}"><sheetData><row r="1"><c r="A1"><v>11</v></c></row></sheetData></worksheet>`);
  zip.file('xl/worksheets/sheet2.xml', `<worksheet xmlns="${ss}"><sheetData><row r="1"><c r="A1"><v>22</v></c></row></sheetData></worksheet>`);
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }));

  const { documentEdit } = await import(new URL('../src/plugins/works/web/document-edit.js', import.meta.url).href) as {
    documentEdit: (opts: Record<string, unknown>) => {
      beforeSheetChange(): boolean;
      onSheetChanged(index: number): Promise<void>;
    };
  };

  type Listener = (ev: Record<string, unknown>) => void;
  const makeEl = (tag = 'div') => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<Listener>>();
    const el: Record<string, unknown> = {
      tag,
      hidden: false,
      disabled: false,
      inert: false,
      open: false,
      isConnected: true,
      textContent: '',
      value: '',
      title: '',
      tabIndex: -1,
      dataset: {} as Record<string, string>,
      children: [] as unknown[],
      classList: {
        add: (...names: string[]) => names.forEach((n) => classes.add(n)),
        remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
        toggle: (n: string, force?: boolean) => (force === undefined ? (classes.has(n) ? (classes.delete(n), false) : (classes.add(n), true)) : (force ? classes.add(n) : classes.delete(n), force)),
        contains: (n: string) => classes.has(n),
      },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: (name: string, fn: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(fn);
      },
      removeEventListener: (name: string, fn: Listener) => listeners.get(name)?.delete(fn),
      dispatch: (name: string, ev: Record<string, unknown> = {}) => {
        for (const fn of [...(listeners.get(name) ?? [])]) fn(ev);
      },
      contains: (node: unknown) => node === el || (el.children as unknown[]).includes(node),
      closest: (sel: string) => {
        if (sel === 'td[data-editable="1"]' && el.tag === 'td' && (el.dataset as Record<string, string>).editable === '1') return el;
        return null;
      },
      replaceChildren: (...kids: unknown[]) => { el.children = kids; },
      querySelector: (sel: string) => {
        if (sel === 'table.sheet') return (el.children as Record<string, unknown>[]).find((c) => c.tag === 'table') ?? null;
        return null;
      },
      querySelectorAll: (sel: string) => (sel === 'tbody td[data-ref]' ? (el.children as unknown[]) : []),
      focus: () => {},
      select: () => {},
    };
    return el;
  };

  const ids = new Map<string, ReturnType<typeof makeEl>>();
  for (const id of [
    'stage', 'file-status', 'file-status-text', 'file-status-save', 'file-actions', 'file-editor',
    'file-reload', 'file-reveal', 'file-save', 'file-discard', 'file-launch', 'document-modes',
    'file-read-mode', 'file-edit-mode', 'file-more', 'document-tools',
  ]) ids.set(id, makeEl());

  const stage = ids.get('stage')!;
  let activeSheet = 0;
  let currentTd!: ReturnType<typeof makeEl>;
  let currentTable!: ReturnType<typeof makeEl>;
  const renderSheetDom = (sheetIndex: number, initialValue: string) => {
    if (currentTable) currentTable.isConnected = false;
    const td = makeEl('td');
    td.dataset = { ref: 'A1', row: '1', col: '1' };
    td.textContent = initialValue;
    const table = makeEl('table');
    table.dataset = { sheetIndex: String(sheetIndex) };
    table.children = [td];
    stage.children = [table];
    currentTable = table;
    currentTd = td;
  };
  renderSheetDom(0, '11');

  const records = new Map<string, string>();
  const mockSessionStorage = {
    get length() { return records.size; },
    key: (i: number) => [...records.keys()][i] ?? null,
    getItem: (k: string) => records.get(k) ?? null,
    setItem: (k: string, v: string) => records.set(k, v),
    removeItem: (k: string) => records.delete(k),
  };
  const draftFactory = runInNewContext(readFileSync(new URL('../console/app/document-drafts.js', import.meta.url), 'utf8') + '\ndocumentDraftStore') as unknown;
  const mockWindow = { sessionStorage: mockSessionStorage, top: {}, addEventListener: () => {} };
  const mockDocument = {
    getElementById: (id: string) => ids.get(id) ?? null,
    createElement: (tag: string) => makeEl(tag),
    addEventListener: () => {},
  };

  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const putPayloads: { cells?: { sheet: number; ref: string; value: unknown }[] }[] = [];
  let reloaded = false;
  const origFetch = globalThis.fetch;
  const savedGlobals = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    documentDraftStore: Object.getOwnPropertyDescriptor(globalThis, 'documentDraftStore'),
    webApiPath: Object.getOwnPropertyDescriptor(globalThis, 'webApiPath'),
  };

  Object.defineProperty(globalThis, 'document', { value: mockDocument, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: mockWindow, configurable: true });
  Object.defineProperty(globalThis, 'location', { value: { reload: () => { reloaded = true; } }, configurable: true });
  Object.defineProperty(globalThis, 'documentDraftStore', { value: draftFactory, configurable: true });
  Object.defineProperty(globalThis, 'webApiPath', { value: apiPath, configurable: true });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const fullUrl = rawUrl.startsWith('/') ? t.host.url + rawUrl : rawUrl;
    const parsed = new URL(fullUrl);
    if (init?.method === 'PUT' && parsed.pathname.endsWith('/files/edit')) {
      putPayloads.push(JSON.parse(String(init.body)));
    }
    if ((!init?.method || init.method === 'GET') && parsed.pathname.endsWith('/files/edit') && parsed.searchParams.get('sheet') === '1') {
      waiting.resolve();
      await release.promise;
    }
    return origFetch(fullUrl, init);
  }) as typeof fetch;

  try {
    const words = new Proxy({}, { get: (_t, k) => String(k) });
    const editor = documentEdit({
      topic: topic.id,
      resource,
      view: { capabilities: { editable: true }, open: { renderer: 'xlsx' }, reveal: false, launch: false },
      words,
      windowWithDrafts: mockWindow,
      onMode: () => {},
      refreshReading: async () => {},
      office: { activeSheetIndex: () => activeSheet },
    });

    // Enter edit mode on Sheet 0 (First)
    await (ids.get('file-edit-mode')!.onclick as () => Promise<void>)();
    assert.equal(currentTd!.textContent, '11');

    // Switch to Sheet 1 (delayed), then immediately back to cached Sheet 0
    editor.beforeSheetChange();
    activeSheet = 1;
    renderSheetDom(1, '22');
    const staleLoad = editor.onSheetChanged(1);
    await waiting.promise;

    editor.beforeSheetChange();
    activeSheet = 0;
    renderSheetDom(0, '11');
    await editor.onSheetChanged(0);
    assert.equal(currentTd!.textContent, '11');

    // Release delayed Sheet 1 response: Sheet 0 DOM & binding must stay intact
    release.resolve();
    await staleLoad;
    assert.equal(activeSheet, 0);
    assert.equal((currentTable.dataset as Record<string, string>).sheetIndex, '0');
    assert.equal(currentTd.textContent, '11');

    // Edit A1 -> 55 on Sheet 0 and save via quick Save button
    (currentTable.dispatch as (n: string, e: Record<string, unknown>) => void)('dblclick', { target: currentTd });
    const input = (currentTd.children as ReturnType<typeof makeEl>[])[0]!;
    input.value = '55';
    (input.dispatch as (n: string, e: Record<string, unknown>) => void)('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.equal(currentTd.textContent, '55');

    await (ids.get('file-status-save')!.onclick as () => Promise<void>)();
    assert.equal(reloaded, true);
    assert.deepEqual(putPayloads.at(-1)?.cells, [{ sheet: 0, ref: 'A1', value: 55 }]);

    const updated = await JSZip.loadAsync(readFileSync(path));
    assert.match(await updated.file('xl/worksheets/sheet1.xml')!.async('string'), /<v>55<\/v>/);
    assert.match(await updated.file('xl/worksheets/sheet2.xml')!.async('string'), /<v>22<\/v>/);
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test('archived, shared, internal and unsupported resources stay read-only', async () => {
  const t = await testHost();
  const source = t.topics.create({ title: 'Original topic' });
  const reader = t.topics.create({ title: 'Shared reader', refs: [{ topicId: source.id }, { path: t.home }] });
  const topicFile = topicResource(source.id, 'shared.md');
  const sourceApi = documentApi(t.host.url, source.id), readerApi = documentApi(t.host.url, reader.id);
  writeFileSync(join(source.dir, 'artifacts', 'shared.md'), '# Shared original');
  writeFileSync(join(source.dir, 'artifacts', 'paper.pdf'), '%PDF-1.7');
  writeFileSync(join(t.home, 'internal.md'), '# Host datum');
  const internal = refResource(t.topics.refsOf(reader.id)[0]!.refId, 'internal.md');
  const summary = topicPathResource(reader.id, 'summary.md');
  const pdf = topicResource(source.id, 'paper.pdf');
  const revision = (await sourceApi.read(topicFile).then((r) => r.json())).revision;
  for (const [api, resource, status] of [
    [readerApi, topicFile, 403], [readerApi, internal, 403], [readerApi, summary, 403], [sourceApi, pdf, 415],
  ] as const) {
    assert.equal((await api.view(resource)).capabilities.editable, false);
    assert.equal((await api.read(resource)).status, status);
    assert.equal((await api.save({ resource, revision, text: 'Overwrite' })).status, status);
  }
  t.topics.archive(source.id);
  assert.equal((await sourceApi.view(topicFile)).capabilities.editable, false);
  assert.equal((await sourceApi.read(topicFile)).status, 409);
  assert.equal((await sourceApi.save({ resource: topicFile, revision, text: 'Overwrite' })).status, 409);
  assert.equal(readFileSync(join(source.dir, 'artifacts', 'shared.md'), 'utf8'), '# Shared original');
  assert.equal(readFileSync(join(t.home, 'internal.md'), 'utf8'), '# Host datum');
  await t.close();
});

test('an agent writes an artifact by the version it read, so nobody\'s change is lost', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: 'Report' }), folder = join(topic.dir, 'artifacts');
  const [ann, bob] = ['Ann', 'Bob'].map((name) => t.members.save({ name, handle: name.toLowerCase(), adapter: 'echo' })) as [Member, Member];
  type Written = { resource: ResourceRef; revision: string };
  const write = (content: string, revision?: string, path = 'plan/draft.md') =>
    entry.invoke('works.write', { path, content, ...(revision === undefined ? {} : { revision }) }, { member: ann, topicId: topic.id }) as Promise<Written>;
  const text = () => readFileSync(join(folder, 'plan', 'draft.md'), 'utf8');

  await assert.rejects(write('late', 'a-version', 'gone/none.md'), { status: 409 });
  assert.equal(existsSync(join(folder, 'gone')), false, 'nothing is made for a write that is refused');
  // Two that both believe it is new: one of them makes it.
  const both = await Promise.allSettled([write('# One', ''), write('# Two', '')]);
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  const { resource, revision } = (both.find((one) => one.status === 'fulfilled') as PromiseFulfilledResult<Written>).value;

  const read = await entry.invoke('files.edit', { resource }, { member: bob, topicId: topic.id }) as { text: string; revision: string };
  assert.deepEqual([read.text, read.revision], [text(), revision]);
  const next = await write('# Three', revision);
  assert.notEqual(next.revision, revision);
  await assert.rejects(write('# Lost', revision), (error: Error & { status: number }) => error.status === 409 && /files\.edit/.test(error.message));
  assert.equal(text(), '# Three');
  const raced = await Promise.allSettled([write('# Four', next.revision), write('# Five', next.revision)]);
  assert.equal(raced.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(text(), raced[0]!.status === 'fulfilled' ? '# Four' : '# Five');

  // Without a version it goes on as before, and the page's own editor sees that.
  await write('# Six');
  const stale = await documentApi(t.host.url, topic.id).save({ resource, revision: next.revision, text: '# From the page' });
  assert.equal(stale.status, 409);
  assert.equal(text(), '# Six');
  assert.match(await entry.say('works.write', { path: 'plan/draft.md', content: '# Seven' }, { member: ann, topicId: topic.id }) as string, /plan\/draft\.md.*版本 [0-9a-f]{64}/);
  assert.deepEqual(readdirSync(join(folder, 'plan')), ['draft.md'], 'no staged file stays behind');
});

test('an agent reads the text of its own topic\'s files alone', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const mine = t.topics.create({ title: 'Mine' }), other = t.topics.create({ title: 'Private' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  for (const topic of [mine, other]) writeFileSync(join(topic.dir, 'artifacts', 'a.md'), topic.title);
  const as = (op: string, args: object) => entry.say(op, args, { member: ann, topicId: mine.id });
  const own = topicResource(mine.id, 'a.md'), theirs = topicResource(other.id, 'a.md');
  for (const op of ['files.edit', 'files.read']) {
    assert.match(String(await as(op, { resource: own })), /Mine/, op);
    await assert.rejects(as(op, { id: other.id, resource: theirs }), op);
    await assert.rejects(as(op, { resource: theirs }), op);
  }
  const roots = JSON.parse(String(await as('files.roots', {}))) as { dir: string }[];
  assert.deepEqual(roots.map(root => root.dir), [realpathSync.native(mine.dir)]);
  assert.match(String(await as('files.list', { dir: 'artifacts' })), /a\.md/);
  for (const [op, args] of [['files.roots', {}], ['files.list', { dir: 'artifacts' }]] as const) await assert.rejects(as(op, { id: other.id, ...args }), op);
  const { revision } = await entry.invoke('files.edit', { id: other.id, resource: theirs }) as { revision: string };
  for (const args of [{ id: other.id, resource: theirs }, { resource: theirs }]) await assert.rejects(as('files.save', { ...args, revision, text: 'taken' }));
  assert.equal(readFileSync(join(other.dir, 'artifacts', 'a.md'), 'utf8'), 'Private');
});

test('what somebody from outside changed is listed under their name, marked as from outside', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: 'Shared' });
  await t.host.runtime.load({ name: 'chat', start(plugin) {
    plugin.get('members').register(plugin, { namespace: 'bo', name: 'Bo', handle: 'bo', persona: true, receive() {} });
  } });
  const bo = t.members.get('chat:bo') as Member;
  writeFileSync(join(topic.dir, 'artifacts', 'a.md'), 'one');
  const resource = topicResource(topic.id, 'a.md'), caller = { member: bo, topicId: topic.id };
  const { revision } = await entry.invoke('files.edit', { resource }, caller) as { revision: string };
  await entry.invoke('files.save', { resource, revision, text: 'two' }, caller);
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'a.md'), 'utf8'), 'two');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  assert.match(String(await entry.say('works.list', { scope: 'own' }, { member: ann, topicId: topic.id })), /最近修改者 Bo（外部）/);
});
