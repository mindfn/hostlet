'use strict';
const WEB_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function webLocalConsole() {
  return window.top === window && WEB_LOOPBACK.has(location.hostname);
}

function webPreviewAddress(input) {
  if (!/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?=[/?#]|$)/i.test(input)) return null;
  return URL.parse(/^https?:/i.test(input) ? input : 'http://' + input);
}

function webFileMount(value) {
  const url = URL.parse(value, location.origin);
  const match = url?.origin === location.origin && /^\/p\/([\w-]+)\/([\w-]+)\/(.*)$/.exec(url.pathname);
  if (!match) return null;
  const [, topicId, root, path] = match;
  const file = !path || path.endsWith('/') ? path + 'index.html' : path;
  const resource = root === '0' ? `res:topic/${topicId}/${file}` : `res:ref/${root}/${file}`;
  return { url, topicId, resource };
}

function webLinkTarget(url) {
  if (url.origin === location.origin) return url.pathname.startsWith('/p/') ? 'file' : 'host';
  return webPreviewAddress(url.href) ? 'preview' : 'browser';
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
