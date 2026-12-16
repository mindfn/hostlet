import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { plainFetch, testHost } from './helpers.ts';

test('console serves Hostlet favicons and declares a two-tone workspace wordmark', async () => {
  const indexHtml = readFileSync(fileURLToPath(new URL('../console/index.html', import.meta.url)), 'utf8');
  assert.match(indexHtml, /<title>Hostlet<\/title>/);
  assert.match(indexHtml, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/favicon\.svg\?v=\d+">/);
  assert.match(indexHtml, /<link\s+rel="icon"\s+href="\/favicon\.ico\?v=\d+"\s+sizes="any">/);
  assert.match(indexHtml, /<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="\/apple-touch-icon\.png\?v=\d+">/);

  const theme = JSON.parse(readFileSync(fileURLToPath(new URL('../console/theme/theme.json', import.meta.url)), 'utf8'));
  const navProps = theme.pdl.views['nav.workspace.shell'].blocks[0].props;
  assert.deepEqual(navProps.title, { parts: ['Host', { text: 'let', tone: 'accent' }], sep: '' });
  assert.equal(navProps.mark, undefined);

  const t = await testHost();
  try {
    const aboutRes = await plainFetch(`${t.host.url}/api/console/about`);
    assert.equal(aboutRes.status, 200);
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.deepEqual(await aboutRes.json(), { version, ...(t.host.home.codeCommit ? { commit: t.host.home.codeCommit } : {}) });

    const svgRes = await plainFetch(`${t.host.url}/favicon.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type') ?? '', /^image\/svg\+xml\b/);
    const svg = await svgRes.text();
    assert.match(svg, /<svg\b[^>]*viewBox="0 0 64 64"/);
    assert.match(svg, /prefers-color-scheme:\s*dark/);

    const icoRes = await plainFetch(`${t.host.url}/favicon.ico`);
    assert.equal(icoRes.status, 200);
    assert.match(icoRes.headers.get('content-type') ?? '', /^image\/x-icon\b/);
    const ico = Buffer.from(await icoRes.arrayBuffer());
    assert.ok(ico.length > 100);
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1);

    const appleRes = await plainFetch(`${t.host.url}/apple-touch-icon.png`);
    assert.equal(appleRes.status, 200);
    assert.match(appleRes.headers.get('content-type') ?? '', /^image\/png\b/);
    const png = Buffer.from(await appleRes.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  } finally {
    await t.close();
  }
});
