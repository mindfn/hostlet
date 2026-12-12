import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, onPath, readJson, startChild, writeDocuments, type Child, type Home } from 'hostlet/sdk';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const hostname = (text: string) => text.length <= 253 && text.includes('.') && text.split('.').every(label => hostLabel.test(label));
type Named = { kind: 'named'; id: string; hostname: string; needsDns: boolean };
type Channel = Named | { kind: 'quick' };
type State = { channel?: Channel; enabled: boolean };
type Gateway = { listen(port: number): Promise<string>; publish(origin?: string): void; unlisten(): void };
type Selection = { mode: string; name?: string; hostname?: string; id?: string };

export function cloudflare(home: Home, dir: string, gateway: Gateway, port: number, changed: () => void) {
  const stateFile = join(dir, 'channel.json');
  const config = join(dir, 'ingress.yml');
  const empty = join(dir, 'empty.yml');
  const state = readJson<State>(stateFile, { enabled: false });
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
  async function command(action: string, argv: string[]) {
    assertActive();
    let output = '';
    const child = task = startChild('cloudflared', [...args(empty), ...argv], {
      cwd: dir, onLine(line) { if (output.length < 65536) output += line; },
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

  async function select(input: Selection): Promise<Channel> {
    if (input.mode === 'resume' && state.channel) return state.channel;
    if (input.mode === 'quick') return { kind: 'quick' };
    const domain = input.hostname?.trim().toLowerCase() ?? '';
    if (!hostname(domain)) throw new HttpError(400, '请输入完整域名，不含协议、端口或路径');
    if (input.mode === 'adopt') {
      const id = input.id?.trim() ?? '';
      if (!uuid.test(id)) throw new HttpError(400, '请输入已有隧道的完整 UUID');
      return { kind: 'named', id, hostname: domain, needsDns: false };
    }
    const name = input.name?.trim() ?? '';
    if (input.mode !== 'create' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(name)) {
      throw new HttpError(400, '请输入隧道名');
    }
    const created = await command('创建隧道', ['create', '--output', 'json', name]);
    let id: unknown;
    try { id = JSON.parse(created)?.id; } catch { /* A successful create may have already reserved the name. */ }
    if (typeof id !== 'string' || !uuid.test(id)) throw new HttpError(502, '未取得新隧道 UUID。请检查 Cloudflare 中的隧道后选择接管。');
    return { kind: 'named', id, hostname: domain, needsDns: true };
  }

  function launch(channel: Channel, target: string) {
    assertActive();
    if (channel.kind === 'named') {
      if (!uuid.test(channel.id) || !hostname(channel.hostname)) throw new HttpError(400, '无效的隧道配置');
      // JSON is valid YAML. Use a private config, independent of any existing cloudflared service.
      writeDocuments(home, [{ path: config, mode: 0o600, value: {
        tunnel: channel.id, 'credentials-file': join(homedir(), '.cloudflared', channel.id + '.json'),
        ingress: [{ hostname: channel.hostname, service: target }, { service: 'http_status:404' }],
      } }]);
    }
    const argv = channel.kind === 'named' ? [...args(config), 'run', channel.id] : [...args(empty), '--url', target];
    let quickAddress = false;
    const observe = (line: string) => {
      if (running !== child || channel.kind !== 'quick') return;
      const address = /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s/|"]|$)/i.exec(line)?.[0];
      if (address && !quickAddress) { quickAddress = true; gateway.publish(address.toLowerCase()); changed(); }
    };
    const child = running = startChild('cloudflared', argv, {
      cwd: dir, onLine: observe, onStderrLine(line) { observe(line); return true; },
    });
    if (channel.kind === 'named') gateway.publish('https://' + channel.hostname);
    const quickDeadline = channel.kind === 'quick' ? setTimeout(() => {
      if (running === child && !quickAddress) child.kill();
    }, 60_000) : undefined;
    void child.exited.then(result => {
      clearTimeout(quickDeadline);
      if (child !== running) return;
      running = undefined;
      gateway.unlisten();
      error = 'cloudflared 已退出（' + (result.code ?? result.signal) + '），请检查隧道凭据与网络后重新启动';
      changed();
    });
  }

  async function start(input: Selection) {
    if (busy || running) throw new HttpError(409, '请先停止当前通道');
    assertActive();
    busy = true;
    error = '';
    try {
      if (!await onPath('cloudflared')) throw new HttpError(409, '未找到 cloudflared，请先安装并加入 PATH');
      assertActive();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = await gateway.listen(port);
      assertActive();
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      const channel = await select(input);
      assertActive();
      state.channel = channel;
      if (channel.kind === 'named' && channel.needsDns) {
        // Persist the created UUID first. A DNS failure can be retried without another create.
        state.enabled = false;
        persist();
        await command('添加 DNS 路由', ['route', 'dns', channel.id, channel.hostname]);
        channel.needsDns = false;
      }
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
    start, stop,
    restore: () => state.enabled && !home.checkOnly ? start({ mode: 'resume' }) : Promise.resolve(),
    status: () => ({ channel: state.channel, active: !!running, busy, error, port }),
  };
}
