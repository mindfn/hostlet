import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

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
