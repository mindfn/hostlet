'use strict';
const WEB_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/* Single cross-runtime API path builder, shared with the host and SDK via /sdk-browser/api-path.mjs.
   Loaded during the `platform` start phase, before `theme` and first-screen data reads. */
let webApiPathImpl = null;
function webSetApiPath(fn) { webApiPathImpl = fn; }
function webApiPath(pattern, params, query) {
  if (!webApiPathImpl) throw new Error('apiPath encoder not loaded');
  return webApiPathImpl(pattern, params, query);
}
if (typeof onStart === 'function') {
  onStart('platform', function () {
    if (webApiPathImpl) return;
    return import('/sdk-browser/api-path.mjs').then(function (mod) { webApiPathImpl = mod.apiPath; });
  }, { required: true });
}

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
  const match = url?.origin === location.origin && /^\/p\/([^/]+)\/([^/]+)\/(.*)$/.exec(url.pathname);
  if (!match) return null;
  const [topicId, root] = match.slice(1, 3).map(decodeURIComponent), path = match[3];
  const file = !path || path.endsWith('/') ? path + 'index.html' : path, owner = root === '0' ? topicId : root;
  const resource = (owner.includes('/') ? '' : root === '0' ? 'res:topic/' : 'res:ref/') + owner + '/' + file;
  return { url, topicId, resource };
}

function webLinkTarget(url) {
  if (url.origin === location.origin) return url.pathname.startsWith('/p/') ? 'file' : 'host';
  return webPreviewAddress(url.href) ? 'preview' : 'browser';
}

/* What is kept on another host goes by a URI, which is its id and its address in one: `share:<owner>/topic/top_x` is a topic,
   and what is in it follows, `/chat/msg_y`, `/plans/plan_y`, `/artifacts/a.md`. This is the topic one is or is in, '' for what is
   of this host. The same rule as `elsewhere` in src/core/address.ts. */
function webAway(id) { return /^([a-z][a-z0-9]{0,15}:[a-z0-9]{1,32}\/topic\/top_[a-z0-9]{1,32})(?:[/?#]\S*)?$/.exec(id)?.[1] ?? ''; }

/* The address of a topic, or of a message in it. */
function webAddress(topicId, mid) {
  const away = webAway(topicId);
  return (away ? topicId : 'chat-' + topicId) + (mid ? (away ? '/chat/' : '/') + mid : '');
}

/* What an address leads to, of this host or of another: a conversation { topicId, mid, query }, an entry on a page
   { page, item }, a file or work { resource }. `text` is the address without what stood before it. */
function webReadAddress(address) {
  const given = String(address || ''), elsewhere = /^[a-z][a-z0-9]{0,15}:[a-z0-9]{1,32}\//;
  const text = /^res:/.test(given) || elsewhere.test(given) ? given : given.replace(/^[^#]*#/, '');
  if (text.startsWith('res:')) return { text, resource: text };
  const away = webAway(text);
  const chat = away ? /^(?:\/chat\/([^/?]+))?(?:\?(.*))?$/.exec(text.slice(away.length)) : /^chat-[^/?]+(?:\/([^?]+))?(?:\?(.*))?$/.exec(text);
  if (chat) return { text, topicId: away || /^chat-([^/?]+)/.exec(text)[1], mid: chat[1], query: chat[2] };
  if (!elsewhere.test(text)) {
    const [, page, item] = /^([^/]+)\/([^/]+)$/.exec(text) ?? [];
    return { text, page, item };
  }
  /* The files of a topic that go to another host are all in these two folders. */
  const [, page] = away && /^\/(?!(?:artifacts|attachments)\/)([a-z][a-z0-9_-]*)\/[a-z]+_[a-z0-9]+$/.exec(text.slice(away.length)) || [];
  return page ? { text, page, item: text } : /^[^/]+\/[a-z][a-z0-9_-]*\/[\w-]+\/./.test(text) ? { text, resource: text } : { text };
}

/* The link to the page that an address of another host leads to, '' when it leads to none: to a file, or it is of this host. */
function webPageLink(address) {
  const { text, resource } = webReadAddress(address);
  return webAway(text) && !resource ? '#' + text : '';
}

/* An address in a file is of the host the file is on, as a relative link is of the page it stands in. */
function webResolve(address, topicId) {
  const away = webAway(topicId), place = away.slice(0, away.indexOf('/') + 1);
  if (!away) return address;
  return address.replace(/^res:(?=[a-z])/, place)
    .replace(/^#chat-(top_[a-z0-9]+)(?:\/([\w-]+))?(?=\?|$)/, function (_, topic, mid) { return webAddress(place + 'topic/' + topic, mid); })
    .replace(/^#(?=[a-z][a-z0-9_-]*\/[a-z]+_[a-z0-9]+$)/, away + '/')
    .replace(/res%3A(?=[a-z]+%2F)/gi, encodeURIComponent(place));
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
