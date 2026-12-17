/* The worker serves just the public preamble when offline. The template keeps the browser's
   preload scanner from opening all of the console's authenticated requests at once. */
'use strict';

async function hlLoadAssets(manifest) {
  const assets = Array.from(manifest.content.children);
  let next = 0, failed;
  async function load() {
    while (!failed && next < assets.length) {
      const source = assets[next++];
      await new Promise(function (resolve) {
        const el = document.createElement(source.localName);
        for (const attr of source.attributes) el.setAttribute(attr.name, attr.value);
        // Dynamic classic scripts download concurrently but must execute in insertion order.
        if (el.localName === 'script') el.async = false;
        el.onload = resolve;
        el.onerror = function () {
          failed = new Error('Could not load ' + (el.src || el.href));
          resolve();
        };
        document.head.append(el);
      });
    }
  }
  // Drain the in-flight requests before a retry can start another navigation.
  await Promise.all(Array.from({ length: 8 }, load));
  if (failed) throw failed;
}

document.addEventListener('DOMContentLoaded', async function () {
  const status = document.getElementById('offline');
  const label = status.querySelector('strong'), button = status.querySelector('button');
  // The app's language packs have not loaded yet. All startup copy ships in the public preamble.
  const en = !navigator.language.startsWith('zh');
  const message = key => { label.textContent = label.dataset[key + (en ? 'En' : '')]; };
  const retryKey = 'pdl:startup-reload';
  const manifest = document.getElementById('console-assets');
  if (en) {
    status.lang = 'en';
    button.textContent = button.dataset.en;
    message('opening');
  }
  button.form.onsubmit = function (event) { event.preventDefault(); location.reload(); };

  let checking = false, timer, delay = 2000, observer;
  const events = new AbortController();
  function stop() {
    clearTimeout(timer);
    events.abort();
  }
  function ready() {
    if (!document.querySelector('#app .app')) return false;
    observer?.disconnect();
    stop();
    status.hidden = true;
    try { sessionStorage.removeItem(retryKey); } catch { /* Storage may be disabled. */ }
    return true;
  }
  if (manifest) {
    button.hidden = true;
    timer = setTimeout(function () {
      message('slow');
      button.hidden = false;
    }, 12000);
    try {
      await hlLoadAssets(manifest);
      await pdlStart();
      if (ready()) return;
      // Deep links may still be resolving. A slow first render is not a broken connection.
      observer = new MutationObserver(ready);
      observer.observe(document.getElementById('app'), { childList: true });
      return;
    } catch (error) {
      console.error(error);
    }
  }

  // A working API alone doesn't mean that scripts and styles reached the browser.
  // Allow one automatic reload per tab until an actual first render clears the marker.
  clearTimeout(timer);
  button.hidden = false;
  message('offline');
  async function reconnect() {
    if (checking || document.visibilityState === 'hidden') return;
    clearTimeout(timer);
    checking = true;
    try {
      const res = await fetch('/api/console/about', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (res.status === 401) { stop(); location.replace('/'); return; }
      if (res.ok) {
        stop();
        let automatic = false;
        try {
          if (!sessionStorage.getItem(retryKey)) {
            sessionStorage.setItem(retryKey, '1');
            automatic = true;
          }
        } catch { /* Without a durable counter only offer a manual reload. */ }
        if (automatic) location.reload();
        else message('failed');
        return;
      }
    } catch { /* Keep the offline preamble visible. */ }
    checking = false;
    timer = setTimeout(reconnect, delay);
    delay = Math.min(delay * 2, 30000);
  }
  for (const name of ['online', 'pageshow', 'visibilitychange']) {
    window.addEventListener(name, reconnect, { signal: events.signal });
  }
  await reconnect();
});

async function hlInstallShell() {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', function () {
    if (controlled) toast(tc('hl.shell.updated'), { label: tc('hl.shell.refresh'), act: 'hlRefreshShell' });
    controlled = true;
  });
  const info = await hlFetch('GET', '/api/console/about');
  await sw.register('/sw.js?v=' + encodeURIComponent(info.commit || info.version), { scope: '/', updateViaCache: 'none' });
}
