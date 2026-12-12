/* Also runs in the offline preamble, where the rest of the console is deliberately absent. */
'use strict';
document.addEventListener('DOMContentLoaded', function () {
  // A connection can also fail after the navigation succeeds but before the app scripts arrive.
  if (typeof hlLoadShared === 'function' && navigator.onLine) return;
  const status = document.getElementById('offline');
  status.hidden = false;
  if (!navigator.language.startsWith('zh')) status.querySelector('strong').textContent = 'Reconnecting…';
  let checking = false, retry;
  async function reconnect() {
    if (checking) return;
    clearTimeout(retry);
    checking = true;
    try {
      const res = await fetch('/api/console/about', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (res.status === 401) return location.replace('/pair');
      if (res.ok) {
        if (!document.querySelector('#app .app')) return location.reload();
        status.hidden = true;
        window.removeEventListener('online', reconnect);
        return;
      }
    } catch { /* Still offline. */ }
    checking = false;
    retry = setTimeout(reconnect, 5000);
  }
  window.addEventListener('online', reconnect);
  reconnect();
});

async function hlInstallShell() {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', function () {
    if (controlled) toast(tc('hl.devices.updated'), { label: tc('hl.devices.refresh'), act: 'hlRefreshShell' });
    controlled = true;
  });
  const info = await hlFetch('GET', '/api/console/about');
  await sw.register('/sw.js?v=' + encodeURIComponent(info.commit || info.version), { scope: '/', updateViaCache: 'none' });
}
