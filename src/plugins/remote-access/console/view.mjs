export default function (ui) {
  const t = ui.t;
  let status, list, pairing, visible = false, working = false;
  let expiry, poll, revision = 0;

  function clearPair() {
    clearTimeout(expiry);
    pairing = null;
  }
  async function refresh() {
    if (ui.signal.aborted || !ui.shown('remote-access')) return;
    clearTimeout(poll);
    const reading = ++revision;
    try {
      const [next, devices] = await Promise.all([ui.request('GET', '/api/remote'), ui.request('GET', '/api/devices')]);
      if (reading !== revision || ui.signal.aborted) return;
      if (next.origin !== status?.origin || (list && devices.devices.some(d => !list.devices.some(old => old.id === d.id)))) clearPair();
      status = next;
      list = devices;
      ui.render();
    } catch (error) {
      if (!ui.signal.aborted && reading === revision) ui.fail(error);
    } finally {
      if (reading === revision && status?.channel?.kind === 'quick' && status.active) poll = setTimeout(refresh, 4000);
    }
  }
  function main() {
    const active = status?.active;
    const busy = working || status?.busy;
    const code = pairing?.expiresAt > Date.now() ? pairing : null;
    const channel = status?.channel;
    return {
      status: t(busy ? 'busy' : !active ? 'off' : status.origin ? 'on' : 'starting'),
      ready: status && !busy, active: active && !busy, canStart: status && !active && !busy, saved: channel && !active && !busy,
      quick: active && channel?.kind === 'quick', address: status?.origin,
      dns: channel?.needsDns, id: channel?.id, error: status?.error,
      gateway: status && '127.0.0.1:' + status.port,
      protected: status?.protected, keyStatus: t(status?.protected ? 'keyOn' : 'keyOff'),
      code: code?.code, qr: code?.qr,
      scan: code && t('scan', status.origin, new Date(code.expiresAt).toLocaleTimeString()),
      empty: list && !list.devices.length,
      rows: (list?.devices || []).map(d => ({
        id: d.id, name: d.name + (list.current === d.id ? t('here') : ''),
        detail: t('lastSeen', new Date(d.lastSeenAt).toLocaleString()) + ' · ' + d.origin,
      })),
    };
  }
  async function channel(action, body) {
    if (working) return;
    working = true;
    ui.drawSoon();
    try { await ui.request('POST', '/api/remote/' + action, body); }
    finally { working = false; await refresh(); }
  }
  function choose(mode) {
    const create = mode === 'create';
    ui.dialog({
      title: t(mode), text: t(create ? 'confirmCreate' : 'confirmAdopt'), ok: t('start'),
      fields: [{ id: 'remote-name', label: t(create ? 'name' : 'id'), mono: true, value: create ? '' : status?.channel?.id || '' },
        { id: 'remote-host', label: t('domain'), mono: true, placeholder: 'host.example.org', value: status?.channel?.hostname || '' }],
      on() {
        return channel('start', { mode, [create ? 'name' : 'id']: ui.val('remote-name').trim(), hostname: ui.val('remote-host').trim() });
      },
    });
  }
  async function login() {
    const result = await ui.request('POST', '/api/remote/login', {});
    const title = t('login');
    ui.dialog({ title, layout: 'viewport', commandTerminal: { path: result.path, title }, body: { type: 'view', id: 'ws.terminal' } });
  }
  function changeKey() {
    ui.dialog({ title: t('key'), text: t('secretHelp'), ok: t('save'), body: { type: 'view', id: 'remote.secret' },
      on() {
        const key = ui.val('remote-key');
        if (!key || !key.trim()) throw new Error(t('needKey'));
        return saveKey(key);
      } });
  }
  async function saveKey(accessKey) {
    await ui.request('PUT', '/api/config', { scope: 'plugin:remote-access', updates: { accessKey } });
    clearPair();
    await refresh();
  }
  async function pair() {
    if (working) return;
    working = true;
    clearPair();
    try {
      const next = await ui.request('POST', '/api/devices/pair-start', {});
      if (!visible || ui.signal.aborted) return;
      pairing = next;
      expiry = setTimeout(() => { clearPair(); ui.drawSoon(); }, Math.max(0, next.expiresAt - Date.now()));
    } finally { working = false; ui.drawSoon(); }
  }
  function revoke(d) {
    const device = list?.devices.find(one => one.id === d.id);
    if (!device) return;
    ui.dialog({ title: t('confirm', device.name), text: t('disconnect'), ok: t('revoke'), danger: true, async on() {
      await ui.request('DELETE', '/api/devices/' + encodeURIComponent(device.id));
      if (list.current === device.id) location.replace('/');
      else await refresh();
    } });
  }
  function leave() {
    revision++;
    clearTimeout(poll);
    clearPair();
    list = status = null;
  }
  return {
    models: { main },
    actions: {
      login, refresh, pair, replace: pair, revoke, set: changeKey, modify: changeKey,
      create: () => choose('create'), adopt: () => choose('adopt'),
      resume: () => channel('start', { mode: 'resume' }),
      quick: () => ui.dialog({ title: t('quick'), text: t('quickHint'), ok: t('start'), on: () => channel('start', { mode: 'quick' }) }),
      stop: () => ui.dialog({ title: t('stop'), text: t('stopHint'), ok: t('stop'), danger: true, on: () => channel('stop', {}) }),
      clear: () => ui.dialog({ title: t('clear'), text: t('keyInfo'), ok: t('clear'), danger: true, on: () => saveKey(null) }),
    },
    events: { 'remote.changed': function (change) { if (pairing && change.pairingEnded === pairing.id) clearPair(); return refresh(); } },
    update() {
      const shown = ui.shown('remote-access');
      if (shown === visible) return;
      visible = shown;
      if (shown) return refresh();
      leave();
    },
    dispose: leave,
  };
}
