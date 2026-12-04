'use strict';
const WEB_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function webLocalConsole() {
  return window.top === window && WEB_LOOPBACK.has(location.hostname);
}

function webLinkTarget(url) {
  if (url.origin === location.origin) return url.pathname.startsWith('/p/') ? 'preview' : 'host';
  return WEB_LOOPBACK.has(url.hostname) ? 'preview' : 'browser';
}

async function webOpenExternal(url) {
  if (!webLocalConsole()) {
    window.open(url.href, '_blank', 'noopener,noreferrer');
    return;
  }
  if (!navigator.userActivation.isActive) return;
  const response = await fetch('/api/console/browser/open', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: url.href }),
  });
  if (!response.ok) {
    const data = await response.json();
    throw Object.assign(new Error(data.error), { i18n: data.i18n });
  }
}
