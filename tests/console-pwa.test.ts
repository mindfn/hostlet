import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext, Script } from 'node:vm';
import { plainFetch, testHost } from './helpers.ts';

const asset = (path: string) => readFileSync(new URL('../console/' + path, import.meta.url));
const origin = 'https://pair.test';

test('the standalone console has maskable icons at both advertised sizes', () => {
  const manifest = JSON.parse(asset('manifest.webmanifest').toString());
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.match(asset('index.html').toString(), /rel="manifest" href="\/manifest.webmanifest"/);
  assert.deepEqual(manifest.icons.map((icon: { sizes: string }) => icon.sizes), ['192x192', '512x512']);
  for (const { src, sizes, purpose } of manifest.icons) {
    assert.match(purpose, /\bmaskable\b/);
    const png = asset(src.slice(1));
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), sizes);
  }
});

test('worker caches only the public preamble, leaving API, project and plugin requests to the network', async () => {
  const events = new Map<string, (event: unknown) => void>();
  const cached = new Map<string, Buffer>(), removed: string[] = [];
  let online = true;
  const cache = {
    addAll(requests: Request[]) {
      for (const request of requests) {
        assert.equal(request.credentials, 'omit');
        const path = new URL(request.url).pathname;
        cached.set(path, asset(path.slice(1)));
      }
    },
    match(key: string | Request) {
      const bytes = cached.get(typeof key === 'string' ? key : new URL(key.url).pathname);
      return bytes && new Response(bytes.toString());
    },
  };
  let cacheOpens = 0;
  runInNewContext(asset('sw.js').toString(), {
    URL, Response, Request: class extends Request {
      constructor(path: string, init: RequestInit) { super(new URL(path, origin), init); }
    },
    self: {
      location: new URL(origin + '/sw.js?v=candidate'),
      addEventListener(name: string, fn: (e: unknown) => void) { events.set(name, fn); },
      skipWaiting() {}, clients: { claim() {} },
    },
    caches: {
      keys: () => ['hostlet-shell-old', 'other-app', 'hostlet-shell-candidate'],
      open(key: string) { assert.equal(key, 'hostlet-shell-candidate'); cacheOpens++; return cache; },
      delete(key: string) { removed.push(key); },
    },
    fetch(req: { url?: string }) {
      if (!online) return Promise.reject(new Error('offline'));
      return Promise.resolve(new Response(req?.url ? 'network:' + new URL(req.url).pathname : 'network'));
    },
  });
  async function lifecycle(name: string) {
    let finished: Promise<void> | undefined;
    events.get(name)!({ waitUntil(task: Promise<void>) { finished = task; } });
    assert.ok(finished);
    await finished;
  }
  function request(path: string, mode = 'navigate', method = 'GET') {
    let reply: Promise<Response> | undefined;
    events.get('fetch')!({ request: { url: new URL(path, origin).href, mode, method },
      respondWith(response: Promise<Response>) { reply = response; } });
    return reply;
  }
  await lifecycle('install');
  await lifecycle('activate');
  assert.deepEqual(removed, ['hostlet-shell-old']);
  assert.deepEqual([...cached.keys()].sort(), ['/app/pwa.js', '/apple-touch-icon.png', '/index.html', '/pdl/library/css/access.css']);
  assert.equal(await (await request('/'))!.text(), 'network:/');
  // Same-origin content-hashed console bundles pass straight through fetch() without touching Cache Storage,
  // preserving iOS Safari's HTTP disk cache reuse while keeping Cache Storage strictly public-shell-only.
  const opensBefore = cacheOpens;
  assert.equal(await (await request('/assets/console.0123456789ab.css', 'no-cors'))!.text(), 'network:/assets/console.0123456789ab.css');
  assert.equal(await (await request('/assets/console.abcdef012345.js', 'no-cors'))!.text(), 'network:/assets/console.abcdef012345.js');
  assert.equal(cacheOpens, opensBefore, 'bundle pass-through must never open or write Cache Storage');
  assert.deepEqual([...cached.keys()].sort(), ['/app/pwa.js', '/apple-touch-icon.png', '/index.html', '/pdl/library/css/access.css']);
  for (const skip of [
    '/assets/console.0123456789ab.js?v=1',
    '/assets/console.short.js',
    '/assets/console.0123456789ab.map',
    '/assets/other.js',
    'https://other.test/assets/console.0123456789ab.js',
  ]) {
    assert.equal(request(skip, 'no-cors'), undefined, skip);
  }
  assert.equal(request('/assets/console.0123456789ab.js', 'cors', 'POST'), undefined);
  online = false;
  await assert.rejects(request('/assets/console.0123456789ab.js', 'no-cors')!, /offline/);
  assert.equal(cacheOpens, opensBefore, 'offline bundle failure must not fall back to Cache Storage');
  for (const path of ['/api', '/api/pair', '/api/events', '/api/topics/topic/works/content', '/p/topic/0/', '/member-icons/x.png',
    '/plugin/', '/custom/index.html', 'https://other.test/', '/app/api.js', '/app/pwa.js?private']) {
    assert.equal(request(path), undefined, path);
    assert.equal(request(path, 'cors'), undefined, path);
  }
  assert.equal(request('/', 'navigate', 'POST'), undefined);
  for (const path of ['/', '/index.html']) {
    const html = await (await request(path))!.text();
    assert.match(html, /id="offline"/);
    assert.match(html, /app\/pwa.js/);
    assert.doesNotMatch(html, /id="app"|app\/api.js/);
  }
  assert.equal(await (await request('/app/pwa.js', 'no-cors'))!.text(), asset('app/pwa.js').toString());
});

const startup = asset('app/pwa.js').toString();
const index = asset('index.html').toString();
const online = index.split('<!-- online console -->')[1]!;

test('startup resources are inert in HTML and load in bounded parallelism with ordered scripts', async () => {
  assert.match(online, /<template id="console-assets">/);
  const files = Array.from(online.matchAll(/<(script|link) [^>]*?(src|href)="([^"]+)"/g), m =>
    ({ localName: m[1]!, attributes: [{ name: m[2]!, value: m[3]! }] }));
  const added: string[] = [];
  let inFlight = 0, peak = 0;
  const page = { addEventListener() {}, createElement(localName: string) {
    return { localName, url: '', async: true, setAttribute(_: string, path: string) { this.url = path; } };
  }, head: {
    append(el: { localName: string; url: string; async: boolean; onload(): void }) {
      if (el.localName === 'script') assert.equal(el.async, false);
      peak = Math.max(peak, ++inFlight);
      added.push(el.url);
      queueMicrotask(() => { inFlight--; el.onload(); });
    },
  } };
  await runInNewContext(startup + '\nhlLoadAssets({ content: { children: files } })', { document: page, files });
  assert.ok(peak > 1 && peak <= 8);
  assert.equal(inFlight, 0);
  assert.deepEqual(added, files.map(file => file.attributes[0]!.value));
  assert.ok(added.indexOf('/pdl/engine/core.js') >= 0);
  assert.equal(added.at(-1), '/app/boot.js');
});

function startPage({ mode, code = 200, storage = new Map<string, string>() }: {
  mode: 'offline' | 'missing' | 'late' | 'ready'; code?: number; storage?: Map<string, string>;
}) {
  const actions: string[] = [];
  const button = { hidden: false, form: { onsubmit(_: { preventDefault(): void }) {} } };
  const label = { textContent: '', dataset: { offline: 'offline', failed: 'failed' } };
  const status = { hidden: false, querySelector: (s: string) => s === 'strong' ? label : button };
  const window = new EventTarget();
  let launch!: () => Promise<void>, mounted = false, paint!: () => void;
  const document = {
    visibilityState: 'visible',
    addEventListener(name: string, cb: typeof launch) { if (name === 'DOMContentLoaded') launch = cb; },
    getElementById(id: string) {
      if (id === 'offline') return status;
      if (mode === 'offline') return null;
      return { content: { children: [{ localName: 'script', attributes: [] }] } };
    },
    querySelector: () => mounted,
    createElement: () => ({}),
    head: { append(el: { onload(): void; onerror(): void }) { mode === 'missing' ? el.onerror() : el.onload(); } },
  };
  const context = {
    document, window, navigator: { onLine: true, language: 'zh' }, AbortController, AbortSignal, console: { error() {} },
    // The presence of this function used to hide missing scripts.
    hlLoadShared() {}, pdlStart() { actions.push('boot'); mounted = mode === 'ready'; },
    MutationObserver: class { constructor(check: () => void) { paint = check; } observe() {} disconnect() {} },
    sessionStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) },
    location: { reload() { actions.push('reload'); }, replace(path: string) { actions.push(path); } },
    async fetch(path: string) { actions.push(path); return { status: code, ok: code === 200 }; },
    setTimeout() {}, clearTimeout() {},
  };
  runInNewContext(startup, context);
  return { launch, actions, status, button, label, window, render() { mounted = true; paint(); } };
}

test('startup recovery bounds reloads across navigations, keeps a manual retry and resets on first render', async () => {
  const storage = new Map<string, string>();
  const first = startPage({ mode: 'missing', storage });
  await first.launch();
  assert.deepEqual(first.actions, ['/api/console/about', 'reload']);
  const again = startPage({ mode: 'missing', storage });
  await again.launch();
  assert.deepEqual(again.actions, ['/api/console/about']);
  assert.equal(again.status.hidden || again.button.hidden, false);
  assert.equal(again.label.textContent, 'failed');
  again.button.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(again.actions, ['/api/console/about', 'reload']);
  const late = startPage({ mode: 'late', storage });
  await late.launch();
  assert.deepEqual(late.actions, ['boot']);
  assert.equal(late.status.hidden, false);
  assert.equal(storage.size, 1);
  late.render();
  assert.equal(late.status.hidden, true);
  assert.equal(storage.size, 0);
  const normal = startPage({ mode: 'ready' });
  await normal.launch();
  assert.deepEqual(normal.actions, ['boot']);
  assert.equal(normal.status.hidden, true);
});

test('startup recovery redirects an expired session and merges offline wakeups without starting the console', async () => {
  const expired = startPage({ mode: 'missing', code: 401 });
  await expired.launch();
  assert.deepEqual(expired.actions, ['/api/console/about', '/']);
  const offline = startPage({ mode: 'offline', code: 503 });
  await offline.launch();
  for (const name of ['online', 'pageshow', 'visibilitychange']) offline.window.dispatchEvent(new Event(name));
  assert.deepEqual(offline.actions, ['/api/console/about', '/api/console/about']);
  assert.equal(offline.status.hidden || offline.button.hidden, false);
});

test('the local console serves versioned private assets and a raw page without a gateway', async t => {
  const f = await testHost();
  t.after(() => f.close());
  const get = (path: string, headers?: Record<string, string>) => plainFetch(f.host.url + path, { headers });
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const paths = (await page.text()).match(/\/assets\/console\.[0-9a-f]{12}\.(?:css|js)/g);
  assert.equal(paths?.length, 2);
  for (const path of paths!) {
    const headers = { 'accept-encoding': 'br' };
    const response = await get(path, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), 'br');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const etag = response.headers.get('etag');
    assert.ok(etag);
    assert.ok((await response.text()).length > 0);
    assert.equal((await get(path, { ...headers, 'if-none-match': etag })).status, 304);
  }
  const raw = await get('/?raw=1');
  assert.equal(raw.status, 200);
  assert.match(await raw.text(), /\/pdl\/engine\/core\.js/);
});

test('console static bundle collapses template CSS and JS into content-hashed assets and preserves syntax and preamble', async () => {
  const { buildConsoleBundle } = await import('../src/plugins/console/bundle.ts');
  const consoleDir = fileURLToPath(new URL('../console', import.meta.url));
  const built = buildConsoleBundle(consoleDir);
  assert.ok(built);
  assert.ok(built.cssFiles.length >= 20, 'bundles all console stylesheets');
  assert.ok(built.jsFiles.length >= 50, 'bundles all console scripts');
  const html = built.html.toString('utf8');
  assert.equal(html.split('<!-- online console -->')[0], index.split('<!-- online console -->')[0], 'public offline preamble stays byte-for-byte identical');
  const tpl = html.match(/<template id="console-assets">([\s\S]*?)<\/template>/)?.[1] ?? '';
  const tags = tpl.trim().split('\n').map(line => line.trim()).filter(Boolean);
  assert.deepEqual(tags, [
    `<link rel="stylesheet" href="/assets/${built.cssAsset.file}">`,
    `<script src="/assets/${built.jsAsset.file}"></script>`,
  ]);
  assert.doesNotThrow(() => new Script(built.jsAsset.raw.toString('utf8'), { filename: built.jsAsset.file }));

  // Editing an included asset produces a new content hash cleanly.
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-bundle-'));
  try {
    writeFileSync(join(dir, 'a.css'), 'body{color:red}\n');
    writeFileSync(join(dir, 'a.js'), 'const a = 1\n// trailing comment');
    writeFileSync(join(dir, 'b.js'), '(function(){ return a; })()\n');
    writeFileSync(join(dir, 'index.html'), '<!doctype html><!-- online console --><template id="console-assets">\n<link rel="stylesheet" href="/a.css">\n<script src="/a.js"></script>\n<script src="/b.js"></script>\n</template>');
    const v1 = buildConsoleBundle(dir)!;
    assert.doesNotThrow(() => new Script(v1.jsAsset.raw.toString('utf8')));
    writeFileSync(join(dir, 'b.js'), '(function(){ return a + 1; })()\n');
    const v2 = buildConsoleBundle(dir)!;
    assert.equal(v2.cssAsset.hash, v1.cssAsset.hash);
    assert.notEqual(v2.jsAsset.hash, v1.jsAsset.hash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registerConsoleBundles fails closed to original HTML when an asset is temporarily missing and recovers cleanly on the same instance', async () => {
  const { registerConsoleBundles, negotiateEncoding } = await import('../src/plugins/console/bundle.ts');
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-bundle-recover-'));
  try {
    writeFileSync(join(dir, 'style.css'), 'body{margin:0}\n');
    writeFileSync(join(dir, 'first.js'), 'const buildName = "ok";\n');
    writeFileSync(join(dir, 'second.js'), 'globalThis.__bundleResult = buildName;\n');
    const rawHtml = [
      '<!doctype html>',
      '<!-- online console -->',
      '<template id="console-assets">',
      '<link rel="stylesheet" href="/style.css">',
      '<script src="/first.js"></script>',
      '<script src="/second.js"></script>',
      '</template>',
    ].join('\n');
    writeFileSync(join(dir, 'index.html'), rawHtml);

    type RouteHandler = (req: { params: Record<string, string>; query: URLSearchParams; raw: { headers: Record<string, string | undefined> }; res: unknown }) => unknown;
    const routes = new Map<string, RouteHandler>();
    const ctx = {
      get(name: string) {
        assert.equal(name, 'entry');
        return {
          route(method: string, pattern: string, handler: RouteHandler) {
            routes.set(`${method} ${pattern}`, handler);
            return () => routes.delete(`${method} ${pattern}`);
          },
        };
      },
      effect() {},
    };
    registerConsoleBundles(ctx as never, dir);

    const invoke = (method: string, pattern: string, params: Record<string, string> = {}, headers: Record<string, string> = {}) => {
      let status = 0;
      let outHeaders: Record<string, string> = {};
      let body: Buffer = Buffer.alloc(0);
      const res = {
        getHeader: () => undefined,
        writeHead(code: number, h: Record<string, string>) {
          status = code;
          outHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
          return res;
        },
        end(chunk?: Buffer | string) {
          if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        },
      };
      routes.get(`${method} ${pattern}`)!({ params, query: new URLSearchParams(), raw: { headers }, res });
      return { status, headers: outHeaders, body };
    };

    // 1. Complete manifest bundles into 1 CSS + 1 JS and runs cleanly.
    const r1 = invoke('GET', '/');
    assert.equal(r1.status, 200);
    const jsFile1 = r1.body.toString('utf8').match(/\/assets\/(console\.[0-9a-f]{12}\.js)/)?.[1];
    assert.ok(jsFile1);

    // 2. Temporarily move first.js away: must fall back to original HTML in exact original order (no partial bundle).
    renameSync(join(dir, 'first.js'), join(dir, 'first.js.away'));
    const rMissing = invoke('GET', '/');
    assert.equal(rMissing.status, 200);
    assert.equal(rMissing.body.toString('utf8'), rawHtml);
    assert.doesNotMatch(rMissing.body.toString('utf8'), /\/assets\/console\./);

    // 3. Restore first.js: consecutive requests on the same instance recover the full ordered bundle immediately.
    renameSync(join(dir, 'first.js.away'), join(dir, 'first.js'));
    for (let i = 0; i < 2; i++) {
      const rOk = invoke('GET', '/');
      assert.equal(rOk.status, 200);
      const jsFile = rOk.body.toString('utf8').match(/\/assets\/(console\.[0-9a-f]{12}\.js)/)?.[1];
      assert.equal(jsFile, jsFile1);
      const jsBody = invoke('GET', '/assets/:file', { file: jsFile! }, { 'accept-encoding': 'identity' }).body.toString('utf8');
      const sandbox: Record<string, unknown> = {};
      sandbox.globalThis = sandbox;
      runInNewContext(jsBody, sandbox);
      assert.equal(sandbox.__bundleResult, 'ok');
    }

    // 4. RFC 9110 §12.5.3 Accept-Encoding negotiation: weights, wildcards, exclusions, and 406.
    assert.equal(negotiateEncoding(undefined), 'identity');
    assert.equal(negotiateEncoding(''), 'identity');
    assert.equal(negotiateEncoding('gzip;q=1, br;q=0.1'), 'gzip');
    assert.equal(negotiateEncoding('identity;q=0, *;q=1'), 'br');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0, *;q=0.5'), 'identity');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), 'identity');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0, identity;q=0'), null);
    assert.equal(negotiateEncoding('*;q=0'), null);
    assert.equal(negotiateEncoding('deflate, identity;q=0'), null);

    assert.equal(invoke('GET', '/assets/:file', { file: jsFile1! }, { 'accept-encoding': 'gzip;q=1, br;q=0.1' }).headers['content-encoding'], 'gzip');
    assert.equal(invoke('GET', '/assets/:file', { file: jsFile1! }, { 'accept-encoding': 'identity;q=0, *;q=1' }).headers['content-encoding'], 'br');
    const r406 = invoke('GET', '/assets/:file', { file: jsFile1! }, { 'accept-encoding': 'br;q=0, gzip;q=0, identity;q=0' });
    assert.equal(r406.status, 406);
    assert.equal(r406.headers['vary'], 'accept-encoding');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('iOS PWA top edge paints root html, clears idle scrim backdrop-filter, and pins opaque top safe-area and chat header', () => {
  const baseCss = asset('pdl/library/css/base.css').toString();
  const controlsCss = asset('pdl/library/css/controls.css').toString();
  const responsiveCss = asset('pdl/library/css/responsive.css').toString();

  assert.match(baseCss, /html\s*\{\s*background:\s*var\(--bg-page\);\s*\}/);

  assert.match(controlsCss, /#scrim\s*\{[^}]*visibility:\s*hidden;/);
  assert.match(controlsCss, /#scrim:not\(\.on\)\s*\{[^}]*-webkit-backdrop-filter:\s*none;[^}]*backdrop-filter:\s*none;/);
  assert.match(controlsCss, /#scrim\.on\s*\{[^}]*visibility:\s*visible;/);

  const coarse = responsiveCss.slice(responsiveCss.indexOf('@media (pointer: coarse)'));
  assert.match(coarse, /\.app::before\s*\{[^}]*position:\s*fixed;[^}]*top:\s*var\(--visual-top,\s*0\);[^}]*height:\s*env\(safe-area-inset-top,\s*0px\);[^}]*z-index:\s*var\(--z-sticky\);[^}]*background:\s*var\(--bg-page\);/);
  assert.match(coarse, /\.main-col:has\(>\s*\.layer:not\(\.layer-covered\)\s*>\s*\.vw-view\[data-view="page\.topic"\]\s*>\s*\.chat-head\)\s*\{\s*padding-top:\s*0;\s*\}/);
  assert.match(coarse, /\.main-col\s*>\s*\.layer:not\(\.layer-covered\)\s*>\s*\.vw-view\[data-view="page\.topic"\]\s*>\s*\.chat-head\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*var\(--z-sticky\);[^}]*height:\s*calc\(var\(--row-h\)\s*\+\s*env\(safe-area-inset-top,\s*0px\)\);[^}]*padding-top:\s*env\(safe-area-inset-top,\s*0px\);[^}]*background:\s*var\(--bg-page\);/);
});
