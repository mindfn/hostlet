/* Start: the theme pack comes from two JSON files, the data from the host, then the first screen opens. */
'use strict';
referenceLabelFallback = () => tc('host.reference.open');
referenceLabelResourceLookup = (kind) => (typeof HL_RESOURCE_KINDS !== 'undefined' ? HL_RESOURCE_KINDS.get(kind) || null : null);
MD_REF.label = function (href, text) {
  const address = referenceLabelTarget(href, text);
  return address ? { address, text: referenceLabelFallback() } : null;
};
OWN['reference-label'] = referenceLabelMount;
treeMatch(REFERENCE_LABEL_SELECTOR, referenceLabelMount);
let hlThemeWriteInFlight = null, hlThemeWritePending = null;
function hlThemeWriteFlush() {
  if (hlThemeWriteInFlight) return hlThemeWriteInFlight;
  const run = async function () {
    while (hlThemeWritePending) {
      const next = hlThemeWritePending;
      hlThemeWritePending = null;
      await hlFetch('PUT', '/api/console/themes', next);
    }
  };
  hlThemeWriteInFlight = run().catch(hlFail).finally(function () {
    hlThemeWriteInFlight = null;
    if (hlThemeWritePending) hlThemeWriteFlush();
  });
  return hlThemeWriteInFlight;
}
if (typeof THEME_DOCS !== 'undefined') {
  THEME_DOCS = {
    read: function () {
      return hlFetch('GET', '/api/console/themes').then(function (r) {
        // Only an explicit empty record authorizes migration from this browser.
        if (r?.themes !== null) return r?.themes ?? null;
        const local = store.get('pdl-themes-v1', null);
        if (!local || typeof local.active !== 'string' || !Array.isArray(local.customs)) return null;
        const customs = local.customs.filter(function (c) { return c && c.id && c.name && c.base && c.full && !c.full.place; });
        const active = customs.some(function (c) { return c.id === local.active; }) || !/^c\d/.test(local.active) ? local.active : 'sys:1';
        const migrated = { active: active, customs: customs };
        return hlFetch('PUT', '/api/console/themes', migrated).then(function () {
          try { localStorage.removeItem(PDL_PREF_PREFIX + 'pdl-themes-v1'); } catch (e) { /* ignore */ }
          return migrated;
        }).catch(function () { return migrated; });
      }).catch(function () { return null; });
    },
    write: function (t) { hlThemeWritePending = pdlClone(t); return hlThemeWriteFlush(); }
  };
}
const HL_DEFAULT_PACK_META = { id: 'default', name: 'hostlet', version: '1', contractVersion: '0.4.0', builtin: true };
async function hlThemeJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
  return response.json();
}
THEME_PACKS = {
  read: async function (id) {
    if (!id || id === 'default') {
      const [tokens, theme] = await Promise.all([hlThemeJson('/theme/tokens.json'), hlThemeJson('/theme/theme.json')]);
      if (!tokens?.sysThemes?.length || !tokens.tokens || !theme?.pdl?.layout?.tree || !theme.pdl.views) {
        throw new Error('Incomplete built-in theme');
      }
      return { ...HL_DEFAULT_PACK_META, uses: [], components: {}, assets: {}, i18n: theme.i18n, pdl: { ...tokens, ...theme.pdl } };
    }
    const pack = await hlFetch('GET', '/api/console/theme-packs/' + encodeURIComponent(id));
    if (!pack?.pdl || !pack.components || !pack.i18n) throw new Error('Incomplete theme pack ' + id);
    return pack;
  },
  list: async function () {
    const list = await hlFetch('GET', '/api/console/theme-packs').catch(() => null);
    return Array.isArray(list) ? list : [HL_DEFAULT_PACK_META];
  },
  install: function (file) {
    return file.arrayBuffer().then(function (buf) {
      return fetch('/api/console/theme-packs/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(file.name || '') },
        body: buf
      }).then(async function (res) {
        const text = await res.text();
        const data = text ? JSON.parse(text) : {};
        if (!res.ok) throw new Error(data.error || res.statusText);
        return data;
      });
    });
  },
  remove: function (id) { return hlFetch('DELETE', '/api/console/theme-packs/' + encodeURIComponent(id)); },
  export: function (id) {
    const a = document.createElement('a');
    a.href = '/api/console/theme-packs/' + encodeURIComponent(id) + '/export';
    a.download = id + '.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return Promise.resolve(id + '.zip');
  },
  exportCustom: function (pack) {
    const name = pack.name + '.hostlet-theme.json';
    PLATFORM.download(name, JSON.stringify(pack, null, 1), 'application/json');
    return Promise.resolve(name);
  }
};
A.hlRefreshShell = function () { location.reload(); };
let hlMentionSyntax;
onStart('data', hlLoadShared, { required: true });
onStart('data', function () {
  return import('/sdk-browser/mentions.mjs').then(function (syntax) { hlMentionSyntax = syntax; });
});
onStart('boot', function () {
  applyThemeVals();
  applyAssets();
  openAddress(location.hash.slice(1), hlTakeViewerQuote());
  hlListen();
  if (typeof hlInstallShell === 'function') hlInstallShell().catch(hlFail);
}, { required: true });
/* Everything that can be referred to has an address, and it is what the address bar shows after `#`:
     chat-<topic>              a topic
     chat-<topic>/<message>    a message in it
     chat-<topic>?turn=<id>    a turn heading, optionally &step=in, p<index> or c for a record
     chat-<topic>?preview=<url>  a local development service or mounted file
     member-<id>               a member's details
     <route>/<item>            an item in a plugin page that declares one
     plugins/<name>            one extension
     trash                    the trash page
     res:<kind>/<owner>/<path>  a file or a work, in the topic that is open
     share:<owner>/topic/<topic>[/<path>]  a topic kept on another host, a message, an item or a file in it
   Going to one never opens another browser page. A notice, an inbox entry and a row of a section all
   carry an address and nothing else; typing or pasting one in the address bar goes to the same place. */
let HL_TOPIC_QUERY_SEQ = 0;
function hlOpen(address, after) {
  const at = webReadAddress(address), t = at.text;
  const chat = at.topicId && /^(?:([a-zA-Z][\w-]*)=([\w.%~-]+)(?:&step=(in|p\d+|c))?)?$/.exec(at.query ?? '');
  if (chat) {
    const [, asks, value, step] = chat;
    if (step && asks !== 'turn') return false;
    if (asks === 'source') {
      const source = hlSelectionFromAddress(value);
      if (!source) { toast(tc('hl.boot.linkCannotOpen')); return false; }
      HL_TOPIC_QUERY_SEQ++;
      hlOpenSelectionSource(at.topicId, source, { after: after });
      return true;
    }
    let opened = after;
    let querySeq = 0;
    if (asks === 'turn') {
      HL_TOPIC_QUERY_SEQ++;
      opened = function () { hlOpenTurnAddress(HL.topic, value, after, step); };
    } else if (asks === 'tab') {
      let tabId;
      try { tabId = decodeURIComponent(value); } catch (e) { return false; }
      HL_TOPIC_QUERY_SEQ++;
      opened = function () {
        if (HL.topic && hlPanelViewAllowed(tabId) && tabId !== hlEffectiveMain()) ENGINE_PARTS.openTab('panel', tabId);
        after?.();
      };
    } else if (asks === 'preview') {
      const url = URL.parse(new URLSearchParams('preview=' + value).get('preview'));
      if (!url || !['preview', 'file'].includes(webLinkTarget(url))) return false;
      HL_TOPIC_QUERY_SEQ++;
      opened = function () { hlOpenWebLink(url); after?.(); };
    } else if (asks) {
      let given;
      try { given = decodeURIComponent(value); } catch (e) { return false; }
      querySeq = ++HL_TOPIC_QUERY_SEQ;
      const handler = typeof hlTopicQueryHandler === 'function' ? hlTopicQueryHandler(asks) : null;
      if (handler) {
        opened = function () {
          const topic = HL.topic;
          if (!topic || topic.id !== at.topicId || S.route !== 'chat' || HL_TOPIC_QUERY_SEQ !== querySeq) return;
          const active = function () { return S.route === 'chat' && HL.topic === topic && HL_TOPIC_QUERY_SEQ === querySeq; };
          Promise.resolve(handler({ topicId: topic.id, mid: at.mid, value: given, after: after, active: active })).catch(hlFail);
        };
      }
    } else {
      HL_TOPIC_QUERY_SEQ++;
    }
    A.hlTopic({ id: at.topicId, mid: at.mid, after: opened });
    return true;
  }
  const member = /^member[-/]([^/?]+)(\?edit)?$/.exec(t);
  if (member) {
    HL_TOPIC_QUERY_SEQ++;
    const finish = function () {
      after?.();
      if (member[2] && hlMember(member[1])) A.hlMemberEdit({ id: member[1] });
    };
    go('member-' + member[1], { address: true, after: (after || member[2]) && hlIdentity(member[1]) ? finish : undefined });
    return true;
  }
  const item = /^(plugins)\/(.+)$/.exec(t);
  const pluginRoute = at.page && PLUG_ROUTES.get(at.page);
  if (pluginRoute?.item) {
    let id;
    try { id = decodeURIComponent(at.item); } catch (e) { return false; }
    HL_TOPIC_QUERY_SEQ++;
    /* Beside a conversation, an item address opens the workbench panel that owns it and locates it there. One kept on
       another host is only shown beside the topic it is in. */
    const away = webAway(id), beside = S.route === 'chat' && HL.topic && (!away || HL.topic.id === away);
    if (pluginRoute.panel && (beside || away)) {
      const show = function () {
        if (pluginRoute.panel !== hlEffectiveMain()) ENGINE_PARTS.openTab('panel', pluginRoute.panel);
        hlPluginSelect(pluginRoute.panel, { item: id, after: after });
      };
      if (beside) show(); else A.hlTopic({ id: away, after: show });
      return true;
    }
    /* From a conversation, a global page in the same space keeps a way back to where it was opened. */
    pagesOpen(at.page, { p: id }, ACT_FROM, { address: true, exit: S.route === 'chat' && HL.topic && pluginRoute.space === space() ? 'back' : undefined, after: function () {
      if (pluginRoute.panel) hlPluginSelect(pluginRoute.panel, { item: id, after: after });
      else hlPluginRouteSelect(at.page, { item: id, after: after });
    } });
    return true;
  }
  const file = at.resource && hlParseResourceLink(at.resource);
  if (file) {
    const topicId = S.route === 'chat' && HL.topic?.id || file.topicId;
    if (!topicId) { toast(tc('hl.selection.noTopic')); return false; }
    HL_TOPIC_QUERY_SEQ++;
    hlOpenSelectionSource(topicId, { resource: file.resource }, { after: after });
    return true;
  }
  /* An item address whose route is not registered names the plugin only when that plugin is known. */
  if (at.page && !PAGES[at.page]) {
    const name = at.page, known = (HLP.plugins || []).some(function (p) { return p.name === name; });
    if (known) toast(tc('hl.boot.pluginForLink', name), { label: tc('hl.boot.openPlugin'), act: 'hlGo', data: { a: 'plugins/' + name } });
    else toast(tc('hl.boot.linkCannotOpen'));
    return true;
  }
  const viewItem = at.page && PDL_PAGES[at.page]?.routeItem;
  const route = item ? item[1] : viewItem ? at.page : t || startRoute();
  if (!PAGES[route]) {
    if ((HLP.plugins || []).some(function (p) { return p.name === route; })) { HL_TOPIC_QUERY_SEQ++; go(startRoute(), { address: true, after: after }); return true; }
    toast(tc('hl.boot.pageMissing')); return false;
  }
  let name;
  if (item || viewItem) {
    try { name = decodeURIComponent(item ? item[2] : at.item); } catch (e) { toast(tc('hl.boot.linkCannotOpen')); return false; }
  }
  HL_TOPIC_QUERY_SEQ++;
  go(viewItem ? route + '-' + name : route, { address: true, after: function () {
    if (viewItem) return after?.();
    if (!item) return after?.();
    const key = 'p:' + name;
    if (!after) return A.hlExtPick({ k: key });
    const nav = NAV.seq;
    hlReload('settings').then(function () {
      if (NAV.seq !== nav || S.route !== route) return;
      const target = hlExtItems('plugins').find(function (row) { return row.key === key || row.name === name; });
      if (target) A.hlExtPick({ k: target.key, after: after });
      else toast(tc('hl.boot.linkCannotOpen'));
    }, hlFail);
  } });
  return true;
}

async function hlOpenTurnAddress(topic, encoded, after, step) {
  try {
    const turnId = decodeURIComponent(encoded);
    const [turn] = await hlFetch('GET', '/api/topics/' + encodeURIComponent(topic.id) + '/turns?detail=true&turnId=' + encodeURIComponent(turnId));
    if (HL.topic !== topic) return;
    if (!turn) { toast(tc('hl.run.sessNoneShown')); return; }
    (topic.runTurns ??= {})[turn.id] = turn;
    A.hlRunTurnOpen({ mid: turn.replyId, turnId: turn.id, step: step, m: turn.memberId, s: hlRunSessionKey(turn.sessionId) });
    after?.();
  } catch (error) { if (HL.topic === topic) hlFail(error); }
}

function openAddress(t, after) { if (!hlOpen(t, after)) go(startRoute(), { address: true }); }
onStart('boot', function () {
  window.addEventListener('hashchange', function (e) {
    const t = location.hash.slice(1);
    if (!t) return;
    /* Commit the address with the page, after any leave check. */
    history.replaceState(null, '', e.oldURL);
    openAddress(t);
  });
});
