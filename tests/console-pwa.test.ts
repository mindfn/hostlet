import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext, Script } from 'node:vm';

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
      open(key: string) { assert.equal(key, 'hostlet-shell-candidate'); return cache; },
      delete(key: string) { removed.push(key); },
    },
    fetch() {
      if (!online) throw new Error('offline');
      return new Response('network');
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
  assert.equal(await (await request('/'))!.text(), 'network');
  online = false;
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
