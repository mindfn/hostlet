import { mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { HttpError, log, onPath, readJson, startChild, writeDocuments, type Child, type Home } from 'hostlet/sdk';
import { credentials, hostname, plan, tunnels, unroute, uuid, zones } from './cloudflare-zone.ts';
import * as server from './server.ts';

type Named = { kind: 'named'; id: string; hostname: string; needsDns: boolean };
type Lan = { kind: 'lan'; address: string };
// A server prepared by deploy(): the user's SSH command, the HTTPS name Caddy serves and its loopback port there.
// managed: the plugin deployed Caddy there and removes its site on undeploy. Otherwise the server's own proxy forwards
// the hostname to remotePort, and the plugin only keeps the SSH forward.
type Server = { kind: 'server'; command: string; hostname: string; remotePort: number; managed?: boolean };
type Channel = Named | Lan | Server;
type State = { port?: number; channel?: Channel; server?: Server; enabled: boolean };
type Gateway = {
  listen(port: number, beforeSwitch?: () => void, bind?: string): Promise<string>; publish(origin?: string): void; unlisten(): void;
};
type Selection = { kind?: 'named' | 'lan' | 'server'; hostname?: string; address?: string };
// A channel without its own process (the LAN) still needs something to stop.
type Running = Pick<Child, 'stop' | 'exited'>;

/** IPv4 addresses of this computer that another device on the same network can reach. */
export function lanAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) => (list ?? [])
    // Link-local addresses and the 198.18.0.0/15 range that proxy TUN adapters use are not reachable from a phone.
    .filter(a => a.family === 'IPv4' && !a.internal && !/^(169\.254|198\.1[89])\./.test(a.address))
    .map(a => ({ name, address: a.address })));
}

export function channels(home: Home, dir: string, gateway: Gateway, changed: () => void) {
  const stateFile = join(dir, 'channel.json');
  const config = join(dir, 'ingress.yml');
  const empty = join(dir, 'empty.yml');
  const state = readJson<State>(stateFile, { enabled: false });
  const port = () => state.port ?? 4180;
  const persist = () => writeDocuments(home, [{ path: stateFile, value: state, mode: 0o600 }]);
  const args = (file: string) => ['tunnel', '--config', file, '--no-autoupdate'];
  let task: Child | undefined;
  let running: Running | undefined;
  let deploying: { step: string; error: string; diagnostic: string } | undefined;
  let deployAbort: AbortController | undefined;
  let busy = false;
  let disposed = false;
  let lastError = { detail: '', diagnostic: '' };
  const setError = (detail: string, diagnostic = detail) => { lastError = { detail, diagnostic }; };
  const clearError = () => { lastError = { detail: '', diagnostic: '' }; };

  const diagnosticOf = (cause: unknown, fallback: string) =>
    server.diagnosticOf(cause) ?? (cause instanceof HttpError ? cause.message : fallback);

  function assertActive() {
    if (disposed) throw new HttpError(409, '网关正在关闭');
  }
  // Do not pass a shell command or expose the CLI output in the console: it can include credentials.
  async function command(action: string, cert: string, argv: string[]) {
    assertActive();
    let output = '';
    const child = task = startChild('cloudflared', [...args(empty), '--origincert', cert, ...argv], {
      cwd: dir, env: { TUNNEL_FORCE_PROVISIONING_DNS: undefined, TUNNEL_CRED_FILE: undefined },
      onLine(line) { if (output.length < 65536) output += line; },
    });
    const timeout = setTimeout(() => child.kill(), 60_000);
    try {
      const result = await child.exited;
      assertActive();
      if (result.code !== 0) throw new HttpError(502, action + '失败，请检查 Cloudflare 登录、域名和隧道状态');
      return output;
    } finally {
      clearTimeout(timeout);
      task = undefined;
    }
  }

  async function overview() {
    const found = await zones(dir);
    if (found.status !== 'ready') return { status: found.status, zones: [], tunnels: [] };
    return { status: 'ready', zones: found.zones.map(z => z.name), tunnels: await tunnels(dir, found.zones) };
  }

  async function select(input: Selection): Promise<Channel> {
    if (input.kind === 'lan') {
      if (!lanAddresses().some(a => a.address === input.address)) throw new HttpError(409, '这台电脑上没有这个局域网地址，请刷新后重选');
      return { kind: 'lan', address: input.address! };
    }
    if (input.kind === 'server') {
      if (!state.server) throw new HttpError(409, '请先部署公网服务器');
      return state.server;
    }
    if (!await onPath('cloudflared')) throw new HttpError(409, '未找到 cloudflared，请先安装并加入 PATH');
    const domain = hostname(input.hostname);
    const saved = state.channel?.kind === 'named' ? state.channel : undefined;
    const result = await plan(dir, domain, saved?.hostname === domain ? saved.id : undefined);
    assertActive();
    let id = result.id;
    if (!id) {
      const name = domain.length <= 63 ? domain : 'hostlet-' + createHash('sha256').update(domain).digest('hex').slice(0, 24);
      const created = await command('创建隧道', result.cert, ['create', '--output', 'json', name]);
      try { id = JSON.parse(created)?.id; } catch { /* A successful create may already have reserved the name. */ }
      if (typeof id !== 'string' || !uuid.test(id)) throw new HttpError(502, '未取得新隧道 UUID，请检查 Cloudflare 中的隧道');
    }
    const channel: Named = { kind: 'named', id, hostname: domain, needsDns: result.needsDns };
    if (channel.needsDns) {
      // A failed DNS change can be retried without creating another tunnel.
      state.channel = channel;
      state.enabled = false;
      persist();
      await command('添加 DNS 路由', result.cert, ['route', 'dns', id, domain]);
      channel.needsDns = false;
    }
    return channel;
  }

  // Remove a subdomain: its DNS record, and the tunnel itself once nothing else routes to it.
  async function remove(input: Selection) {
    const domain = hostname(input.hostname);
    const named = () => state.channel?.kind === 'named' ? state.channel : undefined;
    if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && named()?.hostname === domain) throw new HttpError(409, '这个子域正在使用，请先断开隧道');
    busy = true;
    try {
      const { id, cert, shared } = await unroute(dir, domain);
      if (named()?.hostname === domain) { state.channel = undefined; state.enabled = false; persist(); }
      if (shared || (running && named()?.id === id)) return { tunnelDeleted: false };
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      await command('删除隧道', cert, ['delete', '-f', id]);
      const file = credentials(dir, id);
      if (file) rmSync(file, { force: true });
      return { tunnelDeleted: true };
    } finally { busy = false; changed(); }
  }

  const bind = (channel?: Channel) => channel?.kind === 'lan' ? channel.address : '127.0.0.1';
  function exitedWith(child: Running, reason: (code: number | string | null) => string) {
    void child.exited.then(result => {
      if (child !== running) return;
      running = undefined;
      gateway.unlisten();
      setError(reason(result.code ?? result.signal));
      log('remote-access', `Channel exited: ${lastError.diagnostic}`);
      changed();
    });
  }
  function launch(channel: Channel, target: string) {
    assertActive();
    if (channel.kind === 'lan') {
      // Nothing to run: the gateway itself listens on the LAN address.
      const idle: Running = { stop: async () => {}, exited: new Promise(() => {}) };
      running = idle;
      // The default port is not part of an origin; the gateway compares the exact origin a browser sends.
      gateway.publish(new URL('http://' + channel.address + ':' + port()).origin);
      return;
    }
    if (channel.kind === 'server') {
      const child = running = server.forward(server.sshCommand(channel.command), dir, channel.remotePort, target);
      gateway.publish('https://' + channel.hostname);
      exitedWith(child, code => 'SSH 连接已断开（' + code + '），请检查网络或服务器后重新连接');
      return;
    }
    hostname(channel.hostname);
    const file = credentials(dir, channel.id);
    if (!file) throw new HttpError(409, '本机缺少该隧道的凭据文件');
    // JSON is valid YAML. Use a private config, independent of any existing cloudflared service.
    writeDocuments(home, [{ path: config, mode: 0o600, value: {
      tunnel: channel.id, 'credentials-file': file,
      ingress: [{ hostname: channel.hostname, service: target }, { service: 'http_status:404' }],
    } }]);
    const child = running = startChild('cloudflared', [...args(config), 'run', channel.id], {
      cwd: dir, onLine: () => {}, onStderrLine: () => true,
    });
    gateway.publish('https://' + channel.hostname);
    exitedWith(child, code => 'cloudflared 已退出（' + code + '），请检查隧道凭据与网络后重新启动');
  }

  async function start(input?: Selection) {
    if (busy || running) throw new HttpError(409, '请先停止当前通道');
    if (deployInProgress()) throw new HttpError(409, '公网服务器还在部署，请稍候');
    assertActive();
    busy = true;
    clearError();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      // Restore from the saved channel, and its local credentials, even when a provider API is unavailable.
      const channel = input ? await select(input) : state.channel;
      if (!channel) throw new HttpError(409, '没有可恢复的通道');
      assertActive();
      const target = await gateway.listen(port(), assertActive, bind(channel));
      assertActive();
      state.channel = channel;
      state.enabled = true;
      persist();
      launch(channel, target);
    } catch (cause) {
      gateway.unlisten();
      setError(cause instanceof Error ? cause.message : '启动通道失败', diagnosticOf(cause, '启动通道失败'));
      log('remote-access', `Channel start failed: ${lastError.diagnostic}`);
      throw cause;
    } finally {
      busy = false;
      changed();
    }
  }

  async function configure(next: number) {
    if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (next === port()) return;
    const save = () => {
      assertActive();
      writeDocuments(home, [{ path: stateFile, value: { ...state, port: next }, mode: 0o600 }]);
      state.port = next;
    };
    if (!running || !state.channel) { save(); changed(); return; }
    busy = true;
    try {
      const target = await gateway.listen(next, save, bind(state.channel));
      const previous = running;
      running = undefined;
      await previous?.stop();
      assertActive();
      launch(state.channel, target);
      clearError();
    } catch (cause) {
      if (!running) gateway.unlisten();
      const message = cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE'
        ? '该网关端口已被占用，请换一个端口' : '未能切换网关端口，请检查通道状态';
      setError(message);
      throw new HttpError(409, message);
    } finally { busy = false; changed(); }
  }

  // Prepare a blank Linux server through the user's SSH command: Caddy with an sslip.io certificate in front of a
  // loopback port, which the reverse forward then connects to this gateway. Runs in the background with visible steps.
  function deploy(line: string) {
    const args = server.sshCommand(line);
    if (busy || deploying && !deploying.error) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    // ssh runs in the plugin's data directory, which a fresh install has not created yet.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    deploying = { step: 'probe', error: '', diagnostic: '' };
    deployAbort = new AbortController();
    changed();
    void prepare(line, args, deployAbort.signal);
  }
  const deployInProgress = () => !!deploying && !deploying.error;
  async function prepare(line: string, args: string[], signal: AbortSignal) {
    try {
      await server.probe(args, dir, signal);
      const ip = await server.publicAddress(args, dir);
      const previous = state.server?.command === line.trim() ? state.server : undefined;
      const next: Server = { kind: 'server', command: line.trim(), hostname: previous?.hostname ?? server.sslipName(ip),
        remotePort: previous?.remotePort ?? server.remotePort(), managed: true };
      await server.deploy(args, dir, next.hostname, next.remotePort, step => { deploying = { step, error: '', diagnostic: '' }; changed(); }, signal);
      assertActive();
      state.server = next;
      persist();
      deploying = undefined;
    } catch (cause) {
      if (disposed || signal.aborted) return;
      const step = deploying?.step ?? 'probe';
      const detail = cause instanceof Error ? cause.message : '部署失败';
      const diagnostic = diagnosticOf(cause, '部署失败');
      deploying = { step, error: detail, diagnostic };
      log('remote-access', `Server deploy failed at ${step}: ${diagnostic}`);
    }
    changed();
  }
  // What the server's own proxy already serves: the first HTTPS site forwarding to a loopback port nobody listens on is
  // the one waiting for this gateway. A site answering any name uses the address the SSH configuration resolves to.
  async function suggest(args: string[], signal?: AbortSignal) {
    const [found, ip] = await Promise.all([server.inspect(args, dir, signal),
      server.publicAddress(args, dir).catch(() => '')]);
    const address = (site: server.ProxySite) => {
      const host = site.host || ip;
      try { return host ? server.publicHost(site.port === 443 ? host : host + ':' + site.port, hostname) : ''; } catch { return ''; }
    };
    const sites = found.sites.filter(site => !found.listening.has(site.upstream))
      .map(site => ({ hostname: address(site), remotePort: site.upstream })).filter(site => site.hostname);
    let spare = server.remotePort();
    for (let n = 0; n < 50 && found.listening.has(spare); n++) spare = server.remotePort();
    return { sites, ip, spare };
  }
  async function inspect(command: string) {
    const args = server.sshCommand(command);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await server.probe(args, dir);
    const { sites, ip, spare } = await suggest(args);
    const site = sites[0];
    return { hostname: site?.hostname ?? (ip ? server.publicHost(ip, hostname) : ''), remotePort: site?.remotePort ?? spare,
      detected: !!site, sites };
  }
  // A server whose own reverse proxy already forwards a hostname (or public IP / custom HTTPS port) to a loopback port:
  // check login and that port, then remember it. Nothing on the server is changed. A blank address or port is filled
  // from the proxy configuration; with no matching site the port is a free one the proxy still has to forward to.
  async function attach(input: { command: string; hostname?: string; remotePort?: number }) {
    const args = server.sshCommand(input.command);
    let host = input.hostname?.trim() ? server.publicHost(input.hostname, hostname) : '';
    let port = input.remotePort;
    if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
      throw new HttpError(400, '回环端口请填 1024–65535 之间的整数');
    }
    if (busy || deployInProgress()) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    busy = true;
    changed();
    // The same abort as a deployment: stopping the plugin ends the SSH check instead of waiting it out.
    deployAbort = new AbortController();
    const signal = deployAbort.signal;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      await server.probe(args, dir, signal);
      let detected = true;
      if (!host || port === undefined) {
        const { sites, ip, spare } = await suggest(args, signal);
        const site = sites.find(s => (!host || s.hostname === host) && (port === undefined || s.remotePort === port));
        detected = !!site;
        host ||= site?.hostname ?? (ip ? server.publicHost(ip, hostname) : '');
        port ??= site?.remotePort ?? spare;
        if (!host) throw new HttpError(409, '没能从服务器读出对外地址，请手动填写反代使用的域名或公网 IP');
      }
      await server.portFree(args, dir, port, signal);
      assertActive();
      state.server = { kind: 'server', command: input.command.trim(), hostname: host, remotePort: port, managed: false };
      persist();
      deploying = undefined;
      return { hostname: host, remotePort: port, detected };
    } finally { busy = false; if (!disposed) changed(); }
  }
  async function undeploy() {
    const saved = state.server;
    if (!saved) return;
    if (busy || deployInProgress()) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    busy = true;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (saved.managed !== false) await server.undeploy(server.sshCommand(saved.command), dir);
      assertActive();
      state.server = undefined;
      if (state.channel?.kind === 'server') { state.channel = undefined; state.enabled = false; }
      persist();
      deploying = undefined;
    } finally { busy = false; changed(); }
  }

  async function stop(unload = false) {
    if (!unload) {
      if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
      state.enabled = false;
      persist();
    } else {
      disposed = true;
      deployAbort?.abort();
    }
    busy = true;
    const process = running;
    running = undefined;
    if (unload) gateway.publish();
    else gateway.unlisten();
    try { await Promise.all([task?.stop(), process?.stop()]); }
    finally { busy = false; clearError(); if (!unload) changed(); }
  }
  return {
    start, stop, overview, configure, remove,
    deploy, attach, inspect,
    undeploy,
    lan: () => lanAddresses(),
    restore: () => state.enabled && !home.checkOnly ? start() : Promise.resolve(),
    status: () => ({ channel: state.channel, active: !!running, busy, error: lastError.detail, port: port(),
      server: state.server && { command: state.server.command, hostname: state.server.hostname,
        remotePort: state.server.remotePort, managed: state.server.managed !== false },
      deploying: deploying && { step: deploying.step, error: deploying.error } }),
    // Bounded diagnostic view for Hostlet members: never exposes SSH commands, tunnel IDs or raw process stderr.
    memberStatus: () => ({
      channel: state.channel ? {
        kind: state.channel.kind,
        ...(state.channel.kind === 'named' ? { hostname: state.channel.hostname } : {}),
        ...(state.channel.kind === 'lan' ? { address: state.channel.address } : {}),
        ...(state.channel.kind === 'server' ? {
          hostname: state.channel.hostname,
          remotePort: state.channel.remotePort,
          managed: state.channel.managed !== false,
        } : {}),
      } : undefined,
      active: !!running,
      busy,
      error: lastError.diagnostic,
      port: port(),
      server: state.server && {
        hostname: state.server.hostname,
        remotePort: state.server.remotePort,
        managed: state.server.managed !== false,
      },
      deploying: deploying && { step: deploying.step, error: deploying.diagnostic },
    }),
  };
}
