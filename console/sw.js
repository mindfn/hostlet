/* Public shell only. Nothing a user navigates to or a plugin mounts enters this cache. */
const PREFIX = 'hostlet-shell-';
const CACHE = PREFIX + new URL(self.location.href).searchParams.get('v');
const ASSETS = ['/app/pwa.js', '/pdl/library/css/access.css', '/apple-touch-icon.png'];
const PAGES = ['/', '/index.html'];
// Explicit pass-through for content-hashed console bundles lets iOS Safari reuse its HTTP disk cache
// without ever storing authenticated assets in Cache Storage.
const BUNDLE = /^\/assets\/console\.[0-9a-f]{12}\.(?:css|js)$/;

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(['/index.html', ...ASSETS].map(path => new Request(path, { cache: 'reload', credentials: 'omit', redirect: 'error' })));
  await self.skipWaiting();
})()));

self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
  await self.clients.claim();
})()));

async function shell(request, page) {
  try {
    const response = await fetch(request);
    if (response.status < 500) return response;
  } catch { /* Try the public shell from the last successful install. */ }
  const cache = await caches.open(CACHE);
  if (!page) return await cache.match(request) || Response.error();
  // Stop before the authenticated app starts. A cold offline launch must not try to fetch private data.
  const index = await cache.match('/index.html');
  if (!index) return Response.error();
  const [offline] = (await index.text()).split('<!-- online console -->');
  return new Response(offline, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const page = req.mode === 'navigate' && PAGES.includes(url.pathname);
  if (page || (!url.search && ASSETS.includes(url.pathname))) event.respondWith(shell(req, page));
  else if (!url.search && BUNDLE.test(url.pathname)) event.respondWith(fetch(req));
});
