export default function (ui) {
  const t = ui.t;
  let status, list, pairing, visible = false, working = false;
  let expiry, poll, revision = 0;
  let portDraft, domainDraft, keyDraft = '';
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
      if (next.active) { domainDraft = undefined; resetCheck(); }
      status = next;
      list = devices;
      ui.render();
    } catch (error) {
      if (!ui.signal.aborted && reading === revision) ui.fail(error);
    } finally {
      if (reading === revision && status?.channel?.kind === 'quick' && status.active) poll = setTimeout(refresh, 4000);
    }
  }
  function isBusy() {
    return !status || working || checking || status.busy;
  }
  // goField handles submission and cancellation but doesn't forward native input options.
  function syncFields() {
    const busy = isBusy();
    for (const [id, max] of [['remote-port', 5], ['remote-key', 512], ['remote-host', 253]]) {
      const input = document.getElementById(id);
      if (!input) continue;
      if (id === 'remote-key') {
        input.type = 'password';
        input.autocomplete = 'new-password';
        // Device events can redraw a focused field. Keep the draft out of PDL and HTML.
        if (keyDraft && input === document.activeElement && !input.value) input.value = keyDraft;
      }
      if (id === 'remote-port') input.inputMode = 'numeric';
      input.maxLength = max;
      input.disabled = busy;
      const submit = input.parentElement.querySelector('button');
      if (submit) submit.disabled = busy;
    }
  }
  function main() {
    const busy = isBusy();
    const active = !!status?.active;
    const canCheck = !!status && !active;
    const code = pairing?.expiresAt > Date.now() ? pairing : null;
    const result = domainDraft == null ? checked : null;
    const ready = result?.status === 'ready';
    const login = result?.status === 'login' || result?.status === 'authorize';
    const hint = ready ? ({ create: 'newTunnel', bind: 'retryDns', reuse: 'found' })[result.mode] : result?.status;
    return {
      method: 'cloudflare',
      methods: [
        { v: 'cloudflare', label: 'Cloudflare' },
        { v: 'lan', label: t('lan'), why: t('later') },
        { v: 'server', label: t('server'), why: t('later') },
      ],
      busy, active, canCheck, domain: domainDraft ?? domain, ready, login,
      port: portDraft ?? status?.port,
      protected: status?.protected, keyLabel: t(status?.protected ? 'modify' : 'set'),
      loginLabel: t(result?.status === 'authorize' ? 'grant' : 'signIn'),
      startLabel: t(result?.mode === 'create' ? 'create' : 'reuse'),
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
  async function check({ v = domain } = {}) {
    if (checking || working || status?.active) return;
    domain = v;
    domainDraft = undefined;
    const current = ++attempt;
    checked = null;
    checking = true;
    ui.drawSoon();
    try {
      const result = await ui.request('POST', '/api/remote/check', { hostname: domain.trim() });
      if (current !== attempt || ui.signal.aborted) return;
      checked = result;
      domain = result.hostname;
    } catch (error) {
      if (current === attempt) ui.fail(error);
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
  function cancelPort() {
    portDraft = undefined;
    const input = document.getElementById('remote-port');
    if (input) input.value = status?.port ?? '';
  }
  function savePort({ v }) {
    const port = Number(v);
    if (!/^\d+$/.test(v) || port < 1 || port > 65535) return ui.fail(t('badPort'));
    if (port === status?.port) return cancelPort();
    const on = () => configure('PUT', 'port', { port });
    if (!status?.active) return on().catch(ui.fail);
    cancelPort();
    ui.dialog({ title: t('port'), text: t('changePort'), ok: t('save'), on });
  }
  function cancelDomain(_, input) {
    domainDraft = undefined;
    input.value = domain ?? '';
    if (checked) ui.drawSoon();
  }
  function cancelKey() {
    keyDraft = '';
    const input = document.getElementById('remote-key');
    if (input) input.value = '';
  }
  function setKey({ v }) {
    cancelKey();
    return configure('PUT', 'key', { key: v }).catch(ui.fail);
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
    cancelKey();
    domain = domainDraft = portDraft = undefined;
    clearTimeout(poll);
    clearPair();
    list = status = null;
  }
  return {
    models: { main },
    inputs: {
      port(e) { portDraft = e.target.value; },
      key(e) { keyDraft = e.target.value; },
      domain(e) {
        domainDraft = e.target.value;
        if (checked) ui.drawSoon();
      },
    },
    actions: {
      login, refresh, pair, revoke, check, start, savePort, setKey,
      cancelPort, cancelDomain, cancelKey,
      clearKey: () => ui.dialog({ title: t('clear'), text: t('clearHint'), ok: t('clear'), danger: true, on: () => configure('DELETE', 'key') }),
      method: refresh,
      quick: () => ui.dialog({ title: t('quick'), text: t('quickHint'), ok: t('start'), on: () => channel('start', { mode: 'quick' }) }),
      stop: () => ui.dialog({ title: t('stop'), text: t('stopHint'), ok: t('stop'), danger: true, on: () => channel('stop', {}) }),
    },
    events: { 'remote.changed': function (change) { if (pairing && change.pairingEnded === pairing.id) clearPair(); return refresh(); } },
    update() {
      const shown = ui.shown('remote-access');
      if (shown) syncFields();
      if (shown === visible) return;
      visible = shown;
      if (shown) return refresh();
      leave();
    },
    dispose: leave,
  };
}
