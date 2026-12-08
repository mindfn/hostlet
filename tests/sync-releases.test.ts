import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

type SyncResult = {
  latest: string | null;
  releases: Array<{
    version: string;
    tag: string;
    date: string;
    url: string;
    npmUrl: string;
    title: { en: string; zh: string };
    summary: { en: string; zh: string };
    highlights: { en: string[]; zh: string[] };
  }>;
};

type SyncOptions = {
  curatedPath?: string;
  outputPath?: string;
  githubReleasesUrl?: string;
  npmRegistryUrl?: string;
  token?: string;
  fetchImpl?: (url: string | URL, init?: RequestInit) => Promise<Response>;
};

const moduleHref = new URL('../scripts/sync-releases.mjs', import.meta.url).href;
const { syncReleases } = (await import(moduleHref)) as {
  syncReleases: (options?: SyncOptions) => Promise<SyncResult>;
};

const curatedPath = fileURLToPath(new URL('../docs/release-notes.json', import.meta.url));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('syncReleases clears stale output on GitHub 404 or empty release list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-sync-rel-'));
  const outputPath = join(dir, 'releases.json');
  try {
    writeFileSync(outputPath, JSON.stringify({ latest: '0.1.0-alpha.6', releases: [{ tag: 'v0.1.0-alpha.6' }] }));
    const res404 = await syncReleases({
      curatedPath,
      outputPath,
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    assert.deepEqual(res404, { latest: null, releases: [] });
    assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')), { latest: null, releases: [] });

    writeFileSync(outputPath, JSON.stringify({ latest: '0.1.0-alpha.6', releases: [{ tag: 'v0.1.0-alpha.6' }] }));
    const resEmpty = await syncReleases({
      curatedPath,
      outputPath,
      fetchImpl: async () => jsonResponse([]),
    });
    assert.deepEqual(resEmpty, { latest: null, releases: [] });
    assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')), { latest: null, releases: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('syncReleases publishes only releases confirmed on both GitHub Releases and npm', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-sync-rel-'));
  const outputPath = join(dir, 'releases.json');
  try {
    const ghReleases = [
      {
        tag_name: 'v0.1.0-alpha.6',
        draft: false,
        published_at: '2026-12-08T01:00:00Z',
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.6',
        name: 'Hostlet v0.1.0-alpha.6',
        body: '',
      },
      {
        tag_name: 'v0.1.0-alpha.5',
        draft: false,
        published_at: '2026-12-05T19:00:00Z',
        html_url: 'https://github.com/mindfn/hostlet/releases/tag/v0.1.0-alpha.5',
        name: 'Hostlet v0.1.0-alpha.5',
        body: '',
      },
    ];

    // Before npm finishes publishing alpha.6, only alpha.5 is exposed.
    const beforeNpm = await syncReleases({
      curatedPath,
      outputPath,
      fetchImpl: async (url) => {
        if (String(url).includes('api.github.com')) return jsonResponse(ghReleases);
        return jsonResponse({
          'dist-tags': { latest: '0.1.0-alpha.5' },
          versions: { '0.1.0-alpha.5': { version: '0.1.0-alpha.5' } },
        });
      },
    });
    assert.equal(beforeNpm.latest, '0.1.0-alpha.5');
    assert.deepEqual(beforeNpm.releases.map((r) => r.version), ['0.1.0-alpha.5']);
    assert.match(beforeNpm.releases[0].title.zh, /FTS5/);

    // Once npm also serves alpha.6 as latest, curated bilingual notes for alpha.6 appear first.
    const afterNpm = await syncReleases({
      curatedPath,
      outputPath,
      fetchImpl: async (url) => {
        if (String(url).includes('api.github.com')) return jsonResponse(ghReleases);
        return jsonResponse({
          'dist-tags': { latest: '0.1.0-alpha.6' },
          versions: {
            '0.1.0-alpha.5': { version: '0.1.0-alpha.5' },
            '0.1.0-alpha.6': { version: '0.1.0-alpha.6' },
          },
        });
      },
    });
    assert.equal(afterNpm.latest, '0.1.0-alpha.6');
    assert.deepEqual(afterNpm.releases.map((r) => r.version), ['0.1.0-alpha.6', '0.1.0-alpha.5']);
    assert.match(afterNpm.releases[0].title.zh, /MCP/);

    // npm 404 clears output rather than leaking unpublished versions.
    const npm404 = await syncReleases({
      curatedPath,
      outputPath,
      fetchImpl: async (url) => {
        if (String(url).includes('api.github.com')) return jsonResponse(ghReleases);
        return new Response('not found', { status: 404 });
      },
    });
    assert.deepEqual(npm404, { latest: null, releases: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('site/index.html does not hardcode an unpublished release version before releases.json loads', () => {
  const indexHtml = readFileSync(fileURLToPath(new URL('../site/index.html', import.meta.url)), 'utf8');
  const stylesCss = readFileSync(fileURLToPath(new URL('../site/styles.css', import.meta.url)), 'utf8');

  assert.match(indexHtml, /<a class="release-pill" id="heroReleasePill" href="#releases" hidden><\/a>/);
  assert.doesNotMatch(indexHtml, /0\.1\.0-alpha\.\d+/);
  assert.match(indexHtml, /<noscript>[\s\S]*https:\/\/github\.com\/mindfn\/hostlet\/releases[\s\S]*<\/noscript>/);
  assert.match(stylesCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
});
