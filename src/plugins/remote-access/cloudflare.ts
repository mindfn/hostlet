import { mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { HttpError, onPath, readJson, startChild, writeDocuments, type Child, type Home } from 'hostlet/sdk';
import { credentials, hostname, plan, tunnels, unroute, uuid, zones } from './cloudflare-zone.ts';

type Named = { kind: 'named'; id: string; hostname: string; needsDns: boolean };
type Channel = Named;
type State = { port?: number; channel?: Channel; enabled: boolean };
type Gateway = { listen(port: number, beforeSwitch?: () => void): Promise<string>; publish(origin?: string): void; unlisten(): void };
type Selection = { hostname: string };

export function cloudflare(home: Home, dir: string, gateway: Gateway, changed: () => void) {
  const stateFile = join(dir, 'channel.json');
  const config = join(dir, 'ingress.yml');
  const empty = join(dir, 'empty.yml');
  const state = readJson<State>(stateFile, { enabled: false });
  const port = () => state.port ?? 4180;
  const persist = () => writeDocuments(home, [{ path: stateFile, value: state, mode: 0o600 }]);
  const args = (file: string) => ['tunnel', '--config', file, '--no-autoupdate'];
  let task: Child | undefined;
  let running: Child | undefined;
  let busy = false;
  let disposed = false;
  let error = '';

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
    const domain = hostname(input.hostname);
    const saved = state.channel;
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
    if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.hostname === domain) throw new HttpError(409, '这个子域正在使用，请先断开隧道');
    busy = true;
    try {
      const { id, cert, shared } = await unroute(dir, domain);
      if (state.channel?.hostname === domain) { state.channel = undefined; state.enabled = false; persist(); }
      if (shared || (running && state.channel?.id === id)) return { tunnelDeleted: false };
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      await command('删除隧道', cert, ['delete', '-f', id]);
      const file = credentials(dir, id);
      if (file) rmSync(file, { force: true });
      return { tunnelDeleted: true };
    } finally { busy = false; changed(); }
  }

  function launch(channel: Channel, target: string) {
    assertActive();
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
    void child.exited.then(result => {
      if (child !== running) return;
      running = undefined;
      gateway.unlisten();
      error = 'cloudflared 已退出（' + (result.code ?? result.signal) + '），请检查隧道凭据与网络后重新启动';
      changed();
    });
  }

  async function start(input?: Selection) {
    if (busy || running) throw new HttpError(409, '请先停止当前通道');
    assertActive();
    busy = true;
    error = '';
    try {
      if (!await onPath('cloudflared')) throw new HttpError(409, '未找到 cloudflared，请先安装并加入 PATH');
      assertActive();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = await gateway.listen(port(), assertActive);
      assertActive();
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      // Restore from the known local credentials even when the management API is unavailable.
      const channel = input ? await select(input) : state.channel;
      if (!channel) throw new HttpError(409, '没有可恢复的通道');
      assertActive();
      state.channel = channel;
      state.enabled = true;
      persist();
      launch(channel, target);
    } catch (cause) {
      gateway.unlisten();
      error = cause instanceof Error ? cause.message : '启动通道失败';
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
      const target = await gateway.listen(next, save);
      const previous = running;
      running = undefined;
      await previous?.stop();
      assertActive();
      launch(state.channel, target);
      error = '';
    } catch (cause) {
      if (!running) gateway.unlisten();
      error = cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE'
        ? '该网关端口已被占用，请换一个端口' : '未能切换网关端口，请检查通道状态';
      throw new HttpError(409, error);
    } finally { busy = false; changed(); }
  }

  async function stop(unload = false) {
    if (!unload) {
      if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
      state.enabled = false;
      persist();
    } else disposed = true;
    busy = true;
    const process = running;
    running = undefined;
    if (unload) gateway.publish();
    else gateway.unlisten();
    try { await Promise.all([task?.stop(), process?.stop()]); }
    finally { busy = false; error = ''; if (!unload) changed(); }
  }
  return {
    start, stop, overview, configure, remove,
    restore: () => state.enabled && !home.checkOnly ? start() : Promise.resolve(),
    status: () => ({ channel: state.channel, active: !!running, busy, error, port: port() }),
  };
}
