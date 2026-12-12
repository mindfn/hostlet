export default function (ui) {
  const t = ui.t;
  let status, list, pairing, visible = false, working = false;
  let expiry, poll, revision = 0;
  let portDraft;
  let domain, checked, checking = false, attempt = 0;
  function resetCheck() {
    attempt++;
    checking = false;
    checked = null;
  }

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
      if (next.port !== status?.port) portDraft = undefined;
      if (domain == null) domain = next.channel?.hostname || '';
      if (next.active) resetCheck();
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
    const busy = working || checking || status?.busy;
    const active = !!status?.active;
    const canCheck = !!status && !active;
    const code = pairing?.expiresAt > Date.now() ? pairing : null;
    const ready = checked?.status === 'ready';
    const login = checked?.status === 'login' || checked?.status === 'authorize';
    const hint = ready ? ({ create: 'newTunnel', bind: 'retryDns', reuse: 'found' })[checked.mode] : checked?.status;
    return {
      method: 'cloudflare',
      methods: [
        { v: 'cloudflare', label: 'Cloudflare' },
        { v: 'lan', label: t('lan'), why: t('later') },
        { v: 'server', label: t('server'), why: t('later') },
      ],
      busy, active, canCheck, domain, ready, login,
      port: portDraft ?? status?.port, saveDisabled: busy || portDraft == null || String(status?.port) === portDraft,
      protected: status?.protected, keyLabel: t(status?.protected ? 'modify' : 'set'),
      loginLabel: t(checked?.status === 'authorize' ? 'grant' : 'signIn'),
      startLabel: t(checked?.mode === 'create' ? 'create' : 'reuse'),
      hint: checking ? t('checking') : hint && t(hint),
      status: t(!status || working || status.busy ? 'busy' : !active ? 'off' : status.origin ? 'on' : 'starting'),
      quick: active && status.channel?.kind === 'quick', address: status?.origin,
      error: status?.error,
      code: code?.code, qr: code?.qr, pairLabel: t(code ? 'replace' : 'generate'),
      scan: code && t('scan', code.url, new Date(code.expiresAt).toLocaleTimeString()),
      rows: (list?.devices || []).map(d => ({
        id: d.id, name: d.name + (list.current === d.id ? t('here') : ''),
        detail: t('lastSeen', new Date(d.lastSeenAt).toLocaleString()) + ' · ' + d.origin,
      })),
    };
  }
  async function channel(action, body) {
    if (working) return;
    resetCheck();
    working = true;
    ui.drawSoon();
    try { await ui.request('POST', '/api/remote/' + action, body); }
    finally { working = false; await refresh(); }
  }
  async function check() {
    if (checking || working || status?.active) return;
    const current = ++attempt;
    checked = null;
    checking = true;
    ui.drawSoon();
    try {
      const result = await ui.request('POST', '/api/remote/check', { hostname: domain.trim() });
      if (current !== attempt || ui.signal.aborted) return;
      checked = result;
      domain = result.hostname;
    } finally {
      if (current === attempt) { checking = false; ui.drawSoon(); }
    }
  }
  function start() {
    if (checked?.status !== 'ready' || working) return;
    const result = checked;
    const title = t(result.mode === 'create' ? 'create' : 'reuse');
    const prompt = { create: 'confirmCreate', bind: 'confirmDns', reuse: 'confirmReuse' }[result.mode];
    ui.dialog({
      title, text: t(prompt, result.hostname),
      ok: title, on() {
        if (result === checked) return channel('start', { mode: result.mode, hostname: result.hostname });
      },
    });
  }
  async function login() {
    const result = await ui.request('POST', '/api/remote/login', {});
    if (!visible || ui.signal.aborted) return;
    const title = t('loginTitle');
    const command = { path: result.path, title, async onExit(frame) {
      if (frame.code !== 0 || frame.signal || ui.dialogState()?.commandTerminal !== command || ui.signal.aborted) return;
      ui.closeDialog();
      await check();
    } };
    ui.dialog({ title, layout: 'viewport', commandTerminal: command, body: { type: 'view', id: 'ws.terminal' } });
  }
  async function configure(method, path, body) {
    if (working) return;
    working = true;
    ui.drawSoon();
    try {
      await ui.request(method, '/api/remote/' + path, body);
      if (path === 'port') portDraft = undefined;
      clearPair();
      ui.toast(t('saved'));
    } finally { working = false; await refresh(); }
  }
  function savePort() {
    if (!/^\d+$/.test(portDraft || '')) throw new Error(t('badPort'));
    const port = Number(portDraft);
    const on = () => configure('PUT', 'port', { port });
    if (!status?.active) return on();
    ui.dialog({ title: t('port'), text: t('changePort'), ok: t('save'), on });
  }
  function setKey() {
    ui.dialog({ title: t(status?.protected ? 'modify' : 'set'), text: t('keyHelp'), ok: t('save'),
      body: { type: 'view', id: 'remote.secret' }, on() {
        const key = ui.val('remote-key');
        if (!key.trim()) throw new Error(t('emptyKey'));
        return configure('PUT', 'key', { key });
      } });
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
    resetCheck();
    domain = portDraft = undefined;
    clearTimeout(poll);
    clearPair();
    list = status = null;
  }
  return {
    models: { main },
    inputs: {
      port(e) { portDraft = e.target.value; ui.drawSoon(); },
      domain(e) {
        domain = e.target.value;
        if (checked || checking) { resetCheck(); ui.drawSoon(); }
      },
    },
    actions: {
      login, refresh, pair, revoke, check, start, savePort, setKey,
      clearKey: () => ui.dialog({ title: t('clear'), text: t('clearHint'), ok: t('clear'), danger: true, on: () => configure('DELETE', 'key') }),
      method: refresh,
      quick: () => ui.dialog({ title: t('quick'), text: t('quickHint'), ok: t('start'), on: () => channel('start', { mode: 'quick' }) }),
      stop: () => ui.dialog({ title: t('stop'), text: t('stopHint'), ok: t('stop'), danger: true, on: () => channel('stop', {}) }),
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
