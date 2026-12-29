'use strict';
const WEB_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/* The desktop shell's bridge (its preload): its pages are this machine's console, on hostlet://app. */
function webDesktop() {
  return window.top === window && typeof window.hostletDesktop === 'object' && window.hostletDesktop ? window.hostletDesktop : null;
}

function webLocalConsole() {
  return window.top === window && (WEB_LOOPBACK.has(location.hostname) || !!webDesktop());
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
  /* Capture the originating topic synchronously at click time so switching topics before fetch returns never leaks the tab into another topic. */
  const originTopicId = typeof webBuiltinTopic === 'function' ? webBuiltinTopic() : null;
  const response = await fetch('/api/console/browser/open', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: url.href }),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { i18n: data.i18n });
  /* The owner chose the built-in browser: open inside the originating topic's workbench (never a later-switched topic), else standalone window. */
  if (data && data.open === 'builtin' && webDesktop()?.browser) {
    const handled = originTopicId && typeof webOpenBuiltin === 'function'
      ? await webOpenBuiltin(url.href, originTopicId)
      : false;
    if (!handled) await webDesktop().browser.open({ url: url.href, topicId: null });
  }
}
