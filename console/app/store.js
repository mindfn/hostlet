/* What the library's identity components read: members, the owner. */
'use strict';
/* A member's chosen colour overrides its slot in the theme's palette. */
function hlIdentities(topicId = HL.topic?.id) {
  return HL.members.concat(HL.owner, topicId && HL_RECIPIENTS.ready(topicId) ? HL_RECIPIENTS.list(topicId).filter(function (m) { return m.kind === 'external' && m.handle; }) : []);
}
function hlIdentity(id, topicId) { return id === HL.owner.id ? HL.owner : hlMember(id) || hlExternal(id, topicId); }
function hlHasMemberSettings(member) { return member === HL.owner || !!member?.adapter; }
function hlWho(m) {
  /* External hex colours supply a hue. Local colour strings are explicit text overrides. */
  const raw = typeof m.color === 'string' ? m.color : '';
  const primary = m.kind === 'external' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw : m.color?.primary;
  let color;
  if (primary) color = 'oklch(from var(--name-1) l c ' + senderHue(primary) + ')';
  else if (raw && !raw.includes('"') && CSS.supports('color', raw)) color = raw;
  return { id: m.id, kind: m.kind, persona: m.persona, icon: m.icon, name: m.name || (m.id === 'owner' ? tc('hl.common.you') : ''), handle: m.handle ? '@' + m.handle : '', avatarPath: m.avatarPath || m.avatar, color: color, tint: m === HL.owner ? 6 : HL.members.indexOf(m) % 6 + 1 };
}
Object.assign(WHO_DATA, {
  member: function (id) {
    const m = hlIdentity(id);
    return m ? { ...hlWho(m), profile: hlHasMemberSettings(m) } : { id: id, name: tc('hl.common.removedMember'), handle: '' };
  },
  members: function () { return hlIdentities().map(hlWho); },
  me: function () { return hlWho(HL.owner); },
  /* Is this member at work in the topic that is open (`turn`: on this reply of it)? Every avatar of it drawn there pulses, on one beat. */
  live: function (id, turn) {
    if (typeof HL_CHAT !== 'undefined') HL_CHAT.get('topic');
    if (typeof HL_LIVE !== 'undefined') {
      if (turn != null) HL_LIVE.get('t:' + turn);
      else HL_LIVE.get('m:' + id);
    }
    const t = HL.topic;
    if (!t) return '';
    return (turn != null ? !!t.live[turn] && t.live[turn].memberId === id : Object.keys(t.live).some(function (k) { return t.live[k].memberId === id; })) ? 'streaming' : '';
  },
  handleWho: function (handle) { const q = handle.replace(/^@/, '').toLowerCase(), m = hlIdentities().find(function (x) { return x.handle?.toLowerCase() === q; }); return m ? { kind: 'member', id: m.id } : null; }
});
ENGINE_PARTS.addressParam = function (route, args) {
  const t = HL.topic;
  if (route !== 'chat' || !t) return args.p;
  return t.id + (t.addressMid ? '/' + t.addressMid : '');
};
ENGINE_PARTS.navState = function () { return {}; };
ENGINE_PARTS.navRestore = function () {};
/* Width of the side column: kept on this device, dragged at its edge. */
S.navW = store.get('navW', null);
(function () {
  const tokCache = new Map();
  const tokPx = function (n) {
    const de = typeof document !== 'undefined' ? document.documentElement : null;
    const cs = de && typeof getComputedStyle === 'function' ? getComputedStyle(de) : null;
    const raw = cs ? cs.getPropertyValue(n).trim() : '';
    if (/^\d+(?:\.\d+)?px$/i.test(raw)) return parseFloat(raw);
    let m = /^calc\(\s*(\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)px\s*\)$/i.exec(raw)
      || /^calc\(\s*(\d+(?:\.\d+)?)px\s*\*\s*(\d+(?:\.\d+)?)\s*\)$/i.exec(raw);
    if (m) return parseFloat(m[1]) * parseFloat(m[2]);
    const unit = cs ? cs.getPropertyValue('--unit').trim() : '';
    if ((m = /^calc\(\s*(\d+(?:\.\d+)?)\s*\*\s*var\(--unit\)\s*\)$/i.exec(raw)) && /^\d+(?:\.\d+)?px$/i.test(unit)) {
      return parseFloat(m[1]) * parseFloat(unit);
    }
    const fs = cs ? cs.fontSize : '';
    const bfs = cs && document.body ? getComputedStyle(document.body)?.fontSize || '' : '';
    const vp = typeof window !== 'undefined' ? window.innerWidth + 'x' + window.innerHeight : '';
    const key = raw + '|' + unit + '|' + fs + '|' + bfs + '|' + vp;
    const hit = raw && tokCache.get(n);
    if (hit && hit.key === key) return hit.px;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:var(' + n + ')';
    document.body.appendChild(el);
    const w = el.getBoundingClientRect().width;
    el.remove();
    if (raw) tokCache.set(n, { key: key, px: w });
    return w;
  };
  const setW = function (w) {
    S.navW = w;
    const app = document.querySelector('.app');
    if (app) app.style.setProperty('--nav-w', w ? w + 'px' : '');
    const handle = document.querySelector('[data-resize="nav"]');
    if (handle) handle.setAttribute('aria-valuenow', String(Math.round(w || tokPx('--nav-w0'))));
  };
  RESIZERS.nav = {
    get min() { return tokPx('--nav-min'); },
    max: function () { const lo = tokPx('--nav-min'); return Math.max(lo, Math.min(tokPx('--nav-max'), Math.round(window.innerWidth * 0.45))); },
    width: function () { return S.navW || document.querySelector('.nav')?.getBoundingClientRect().width || tokPx('--nav-w0'); },
    preview: setW,
    commit: function (w) { setW(w); store.set('navW', w); },
    reset: function () { setW(null); store.set('navW', null); }
  };
})();
