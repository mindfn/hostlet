export default function (ui) {
  const t = ui.t;
  let status, list, pairing, visible = false, working = false;
  let expiry, revision = 0;
  let portDraft, keyDraft = '';
  // Cloudflare: authorized zones and existing tunnel hostnames, read only while its setup is open (not the connected method).
  let cloud, zone, sub, cloudRead = 0, pairClose, replacing;
  // The method shown while idle; a running channel shows its own. LAN addresses are read when that method is shown.
  let method, lan, sshDraft, serverMode = 'deploy', proxy = { host: '', port: '' };
  // What the attach form read from the server's own proxy (or the fallback it offers), for the line under the fields.
  let proxyRead, inspection;
  const randomSub = () => 'h-' + Array.from(crypto.getRandomValues(new Uint8Array(3)), b => b.toString(16).padStart(2, '0')).join('');

  function clearPair() {
    clearTimeout(expiry);
    pairing = null;
  }
  function closePair() {
    const close = pairClose;
    pairClose = undefined;
    clearPair();
    close?.();
  }
  async function readCloud() {
    const reading = ++cloudRead;
    try {
      const next = await ui.request('GET', '/api/remote/cloudflare');
      if (reading !== cloudRead || ui.signal.aborted) return;
      cloud = next;
      if (!next.zones.includes(zone)) zone = next.zones[0];
      sub ??= randomSub();
    } catch (error) {
      if (reading === cloudRead && !ui.signal.aborted) { cloud = { status: 'unavailable', zones: [], tunnels: [] }; ui.fail(error); }
    }
    ui.drawSoon();
  }
  async function refresh() {
    if (ui.signal.aborted || !ui.shown('remote-access')) return;
    const reading = ++revision;
    try {
      const [next, devices] = await Promise.all([ui.request('GET', '/api/remote'), ui.request('GET', '/api/devices')]);
      if (reading !== revision || ui.signal.aborted) return;
      if (next.origin !== status?.origin) closePair();
      if (next.port !== status?.port) portDraft = undefined;
      // A channel that just started is what the page shows; another method can still be opened to look at it.
      if (next.active && (!status?.active || kindOf(next) !== kindOf(status))) method = undefined;
      const view = shownOf(next);
      // Only a method whose setup is open reads its provider; the connected one shows its status instead.
      const setup = !next.busy && !(next.active && view === kindOf(next));
      if (setup && view === 'cloudflare' && (!cloud || (status?.active && !next.active))) void readCloud();
      if (setup && view === 'lan' && !lan) void readLan();
      status = next;
      list = devices;
      ui.render();
    } catch (error) {
      if (!ui.signal.aborted && reading === revision) ui.fail(error);
    }
  }
  function isBusy() {
    return !status || working || status.busy;
  }
  // goField handles submission and cancellation but doesn't forward native input options.
  function syncFields() {
    for (const [id, max] of [['remote-port', 5], ['remote-key', 512], ['remote-sub', 63], ['remote-ssh', 512], ['remote-attach-ssh', 512]]) {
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
    }
  }
  const kindOf = s => ({ named: 'cloudflare', lan: 'lan', server: 'server' })[s?.channel?.kind];
  const shownOf = s => method ?? kindOf(s) ?? 'cloudflare';
  function main() {
    const busy = isBusy();
    const proxyReading = !!inspection;
    const active = !!status?.active;
    const kind = kindOf(status);
    const shown = shownOf(status);
    // A method's setup is open unless it is the one already connected.
    const idle = !!status && !(active && shown === kind);
    const cf = idle && shown === 'cloudflare';
    const ready = cf && cloud?.status === 'ready';
    const tunnels = ready ? cloud.tunnels : [];
    const deploying = status?.deploying, deployed = status?.server;
    return {
      method: shown,
      methods: [['cloudflare', 'Cloudflare'], ['lan', t('lan')], ['server', t('server')]].map(([v, label]) =>
        ({ v, label, why: busy && v !== shown ? t('busy') : undefined })),
      busy, active, idle, cf,
      lanShown: idle && shown === 'lan', lanReading: idle && shown === 'lan' && !lan,
      lanRows: (lan || []).map(a => ({ address: a.address, detail: a.name })), lanEmpty: !!lan && !lan.length,
      serverShown: idle && shown === 'server',
      canDeploy: idle && shown === 'server' && !deployed && !(deploying && !deploying.error) && serverMode === 'deploy',
      canAttach: idle && shown === 'server' && !deployed && !(deploying && !deploying.error) && serverMode === 'attach',
      serverModes: idle && shown === 'server' && !deployed ? [{ v: 'deploy', label: t('modeDeploy'), why: proxyReading ? t('proxyReading') : undefined }, { v: 'attach', label: t('modeAttach') }] : null,
      serverMode, proxyHost: proxy.host, proxyPort: proxy.port, proxyReading, attachBusy: busy || proxyReading,
      inspectLabel: t(proxyReading ? 'proxyReading' : 'proxyInspect'),
      proxyNote: !(idle && shown === 'server' && !deployed && serverMode === 'attach') ? '' : proxyReading ? t('proxyReading') : proxyRead
        ? proxyText(proxyRead) : '',
      serverKind: deployed ? t(deployed.managed !== false ? 'modeDeploy' : 'modeAttach') : '',
      ssh: sshDraft ?? '',
      deployStep: deploying && !deploying.error ? t('step.' + deploying.step) : '',
      deployError: idle && shown === 'server' ? deploying?.error || '' : '',
      deployed: idle && shown === 'server' && !!deployed, serverCommand: deployed?.command, serverHost: deployed?.hostname,
      port: portDraft ?? status?.port,
      protected: status?.protected, keyLabel: t(status?.protected ? 'modify' : 'set'),
      reading: cf && !cloud, ready,
      problem: cf && cloud && cloud.status !== 'ready' ? t(cloud.status) : '',
      login: cf && cloud?.status !== 'install' && !!cloud, loginLabel: t(ready ? 'grantMore' : 'signIn'),
      zones: ready ? cloud.zones.join(t('sep')) : '',
      zoneChoices: ready && cloud.zones.length > 1 ? cloud.zones.map(z => ({ v: z, label: z })) : null, zone,
      tunnels: tunnels.map(x => ({ hostname: x.hostname, usable: x.usable,
        note: x.usable ? '' : t(x.hostname === x.zone ? 'apexNote' : 'foreignNote') })),
      hasTunnels: tunnels.length > 0,
      sub, subLabel: zone ? t('newSubIn', '.' + zone) : t('newSub'),
      status: t(!status || working || status.busy ? 'busy' : !active ? 'off' : 'on'),
      address: status?.origin, error: status?.error,
      rows: (list?.devices || []).map(d => ({
        id: d.id, name: d.name + (list.current === d.id ? t('here') : ''),
        detail: t('lastSeen', new Date(d.lastSeenAt).toLocaleString()) + ' · ' + d.origin,
      })),
    };
  }
  function pairModel() {
    const code = pairing?.expiresAt > Date.now() ? pairing : null;
    return {
      code: code?.code, qr: code?.qr, url: code?.url, busy: working,
      expires: code && t('expires', new Date(code.expiresAt).toLocaleTimeString()),
      expired: !code,
    };
  }
  async function channel(action, body, verb = 'POST') {
    if (working) return;
    working = true;
    ui.drawSoon();
    try { await ui.request(verb, '/api/remote/' + action, body); }
    finally { working = false; cloud = undefined; await refresh(); }
  }
  // Connecting while another channel runs replaces it: say so once, then stop the old one and start the new one.
  function switching(text) {
    if (!status?.active) return text;
    return t('switchNote', status.origin || '') + text;
  }
  async function begin(body) {
    if (working) return;
    if (status?.active) {
      working = true;
      ui.drawSoon();
      try { await ui.request('POST', '/api/remote/stop', {}); }
      finally { working = false; }
    }
    return channel('start', body);
  }
  function connect(hostname, created) {
    if (working || !hostname) return;
    const title = t(created ? 'create' : 'reuse');
    ui.dialog({ title, text: switching(t(created ? 'confirmCreate' : 'confirmReuse', hostname)), ok: title,
      on: () => begin({ hostname }) });
  }
  function createSub({ v }) {
    const label = String(v).trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return ui.fail(t('badSub'));
    sub = label;
    connect(label + '.' + zone, true);
  }
  function cancelSub(_, input) { input.value = sub ?? ''; }
  async function readLan() {
    try { lan = (await ui.request('GET', '/api/remote/lan')).addresses; }
    catch (error) { lan = []; ui.fail(error); }
    ui.drawSoon();
  }
  function choose(e) {
    method = e.v ?? e.target?.value;
    const setup = !(status?.active && method === kindOf(status));
    if (setup && method === 'lan') { lan = undefined; void readLan(); }
    if (setup && method === 'cloudflare' && !cloud) void readCloud();
    ui.drawSoon();
  }
  function useLan({ address }) {
    if (working || !address) return;
    ui.dialog({ title: t('lanConnect'), text: switching(t('lanConfirm', address + ':' + status.port)), ok: t('connect'),
      on: () => begin({ kind: 'lan', address }) });
  }
  function deploy({ v }) {
    const command = String(v).trim();
    sshDraft = command;
    if (!/^ssh\s+\S/.test(command)) return ui.fail(t('sshHint'));
    ui.dialog({ title: t('deploy'), text: t('deployConfirm', command), ok: t('deploy'),
      on: () => ui.request('POST', '/api/remote/server', { command }).then(refresh) });
  }
  function cancelSsh(_, input) { input.value = sshDraft ?? ''; }
  // An existing reverse proxy: checking the SSH command (✓) signs in, reads the proxy configuration (read only) and
  // fills the public address and a free loopback port, saying whether the proxy already forwards there.
  // What the reading found: the matching proxy site, what to forward, or (no site and no public IP) what to fill in.
  const proxyText = found => !found.hostname ? t('proxyNoHost', '', found.remotePort)
    : t(found.detected ? 'proxyFound' : 'proxyMissing', found.hostname, found.remotePort);
  async function inspectProxy({ v }) {
    if (inspection || isBusy()) return;
    const command = String(v ?? '').trim();
    sshDraft = command;
    if (!/^ssh\s+\S/.test(command)) return ui.fail(t('sshHint'));
    const current = { command };
    inspection = current;
    proxyRead = undefined;
    ui.render();
    try {
      const found = await ui.request('POST', '/api/remote/server/inspect', current);
      if (inspection !== current) return;
      proxyRead = found;
      proxy = { host: found.hostname || proxy.host, port: String(found.remotePort) };
      ui.toast(t('proxyChecked') + proxyText(found));
    } catch (error) {
      if (inspection === current) ui.fail(error);
    } finally {
      if (inspection === current) { inspection = undefined; ui.render(); }
    }
  }
  // Blank fields are filled on the server from the same reading.
  async function attach() {
    if (inspection || isBusy()) return;
    const command = (document.getElementById('remote-attach-ssh')?.value ?? sshDraft ?? '').trim();
    const hostname = (document.getElementById('remote-attach-host')?.value ?? proxy.host).trim();
    const raw = String(document.getElementById('remote-attach-port')?.value ?? proxy.port).trim();
    sshDraft = command; proxy = { host: hostname, port: raw };
    if (!/^ssh\s+\S/.test(command)) return ui.fail(t('sshHint'));
    const port = Number(raw);
    if (raw && (!/^\d+$/.test(raw) || port < 1024 || port > 65535)) return ui.fail(t('proxyPortHint'));
    working = true;
    ui.drawSoon();
    try {
      const saved = await ui.request('POST', '/api/remote/server/attach',
        { command, ...(hostname ? { hostname } : {}), ...(raw ? { remotePort: port } : {}) });
      proxy = { host: saved.hostname, port: String(saved.remotePort) };
      // No site of the proxy forwards here yet: say exactly what to add before connecting.
      if (!saved.detected) ui.dialog({ title: t('attach'), text: switching(t('proxyMissing', saved.hostname, saved.remotePort)), ok: t('connect'),
        on: () => begin({ kind: 'server' }) });
    } catch (error) { ui.fail(error); }
    finally { working = false; cloud = undefined; await refresh(); }
  }
  function undeploy() {
    ui.dialog({ title: t('undeploy'), text: t('undeployConfirm', status?.server?.hostname), ok: t('undeploy'), danger: true,
      on: () => channel('server', undefined, 'DELETE') });
  }
  function remove({ hostname }) {
    if (working || !hostname) return;
    ui.dialog({ title: t('remove'), text: t('confirmRemove', hostname), ok: t('remove'), danger: true,
      on: () => channel('remove', { hostname }) });
  }
  async function login() {
    const result = await ui.request('POST', '/api/remote/login', {});
    if (!visible || ui.signal.aborted) return;
    const title = t('loginTitle');
    const command = { path: result.path, title, async onExit(frame) {
      if (frame.code !== 0 || frame.signal || ui.dialogState()?.commandTerminal !== command || ui.signal.aborted) return;
      ui.closeDialog();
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
  function cancelKey() {
    keyDraft = '';
    const input = document.getElementById('remote-key');
    if (input) input.value = '';
  }
  function setKey({ v }) {
    cancelKey();
    return configure('PUT', 'key', { key: v }).catch(ui.fail);
  }
  async function newCode() {
    if (working) return;
    working = true;
    // The host ends the code being replaced before it answers. That event must not close the dialog.
    replacing = pairing?.id;
    ui.drawSoon();
    try {
      const next = await ui.request('POST', '/api/devices/pair-start', {});
      if (!visible || ui.signal.aborted) return;
      clearPair();
      pairing = next;
      expiry = setTimeout(() => { clearTimeout(expiry); ui.drawSoon(); }, Math.max(0, next.expiresAt - Date.now()));
    } finally { working = false; replacing = undefined; ui.drawSoon(); }
  }
  async function pair() {
    if (working) return;
    await newCode();
    if (!pairing) return;
    pairClose = ui.dialog({ title: t('pairTitle'), wide: true, body: { type: 'view', id: 'remote.pairing' } });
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
    cloudRead++;
    cancelKey();
    portDraft = cloud = lan = method = sshDraft = undefined;
    serverMode = 'deploy';
    proxy = { host: '', port: '' };
    inspection = proxyRead = undefined;
    closePair();
    list = status = null;
  }
  return {
    models: { main, pairing: pairModel },
    changes: {
      zone(e) { zone = e.target.value; ui.drawSoon(); },
    },
    inputs: {
      port(e) { portDraft = e.target.value; },
      key(e) { keyDraft = e.target.value; },
      ssh(e) { sshDraft = e.target.value; proxyRead = undefined; },
      proxyHost(e) { proxy = { ...proxy, host: e.target.value }; },
      proxyPort(e) { proxy = { ...proxy, port: e.target.value }; },
    },
    actions: {
      login, refresh, pair, newCode, revoke, savePort, setKey, createSub, cancelSub,
      cancelPort, cancelKey,
      use: ({ hostname }) => connect(hostname, false),
      remove,
      clearKey: () => ui.dialog({ title: t('clear'), text: t('clearHint'), ok: t('clear'), danger: true, on: () => configure('DELETE', 'key') }),
      method: choose, useLan, deploy, cancelSsh, undeploy, attach, inspectSsh: inspectProxy,
      serverMode: e => { serverMode = e.v ?? e.target?.value ?? serverMode; ui.drawSoon(); },
      serverStart: () => status?.active
        ? ui.dialog({ title: t('connect'), text: switching(''), ok: t('connect'), on: () => begin({ kind: 'server' }) })
        : begin({ kind: 'server' })?.catch(ui.fail),
      stop: () => ui.dialog({ title: t('stop'), text: t('stopHint'), ok: t('stop'), danger: true, on: () => channel('stop', {}) }),
    },
    events: { 'remote.changed': function (change) {
      if (pairing && change.pairingEnded === pairing.id && change.pairingEnded !== replacing) {
        // The phone finished pairing, or the code ran out of attempts.
        closePair();
        ui.toast(t(change.paired ? 'paired' : 'codeEnded'));
      }
      // A saved Cloudflare login changes the authorized domains.
      if (change.cloud) cloud = undefined;
      return refresh();
    } },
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
