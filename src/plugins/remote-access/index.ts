import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, log, object, type CommandTerminal, type ExternalPluginContext, type Home, type Plugin } from 'hostlet/sdk';
import { accessKey } from './access-key.ts';
import { certDir, certificate } from './cloudflare-zone.ts';
import { channels } from './channels.ts';
import { createGateway } from './gateway.ts';

const portField = { type: 'integer', minimum: 1, maximum: 65535 } as const;

export default (home: Home, ext: ExternalPluginContext): Plugin => ({
  name: ext.id,
  title: '远程接入',
  about: '为手机和其他远程设备提供本机 Hostlet 接入与主屏 PWA 入口。支持 Cloudflare 隧道（自有域名 HTTPS）、局域网直连（同网 HTTP）和自备公网服务器（空服务器 SSH 自动安装 Caddy 与证书，或对接已有 nginx/Caddy 反代只做 SSH 反向转发）。设备通过扫码和 5 分钟一次性配对码（可选接入口令）接入，随时可撤销；已配对设备与本机控制台具有完整机主权限。',
  group: '界面',
  icon: 'phone',
  caution: '关掉后会立刻停止当前远程通道（Cloudflare 隧道、局域网监听或公网服务器 SSH 转发），并断开所有已配对设备的连接；本机控制台与已保存的设备记录不受影响。',
  async start(ctx) {
    const entry = ctx.get('entry');
    const dir = home.path('data', ext.id);
    const changed = (pairingEnded?: string, paired?: string) => ctx.get('push').send('remote.changed', { pairingEnded, paired });
    const key = accessKey(home, join(dir, 'access-key.json'));
    const gateway = createGateway(home, ext.dir, entry, {
      key, changed, deviceFile: join(dir, 'devices.json'),
    });
    const driver = channels(home, dir, gateway, changed);
    const { devices } = gateway;
    let login: CommandTerminal | undefined;
    const flush = setInterval(() => {
      try { devices.flush(); } catch (error) { log(ext.id, 'Cannot save device activity', error); }
    }, 60_000);
    flush.unref();
    ctx.effect(async () => {
      clearInterval(flush);
      try { await Promise.all([login?.close(), driver.stop(true)]); }
      finally { await gateway.close(); }
    });
    async function changeKey(value?: string) {
      await key.update(value);
      devices.cancel();
      changed();
    }

    ctx.effect(entry.group('remote', '远程接入通道'));
    ctx.effect(entry.group('devices', '远程设备与一次性配对码'));
    ctx.effect(entry.op({
      name: 'remote.status', about: '查看接入通道（Cloudflare、局域网或公网服务器）、入口、网关和服务器部署进度与脱敏诊断原因（只读；成员调用不返回 SSH 命令、原始工具输出、设备凭据或口令）。',
      http: ['GET', '/api/remote'], agent: true,
      run: (_args, caller) => ({
        ...(caller.member ? driver.memberStatus() : driver.status()),
        origin: gateway.origin(),
        protected: key.enabled(),
      }),
    }));
    ctx.effect(entry.op({
      name: 'remote.configure', about: '设置回环端口，已启动时切换网关和隧道并作废配对码。',
      input: object({ port: portField }, ['port']),
      http: ['PUT', '/api/remote/port'], localPage: true,
      run({ port }) {
        // entry.op validates the integer type. The plugin enforces its declared bounds.
        if (port < portField.minimum || port > portField.maximum) throw new HttpError(400, '端口范围是 1–65535');
        return driver.configure(port);
      },
    }));
    ctx.effect(entry.op({
      name: 'remote.set_key', about: '设置或更换接入口令，作废进行中的配对码。',
      input: object({ key: { type: 'string', secret: true, minLength: 1, maxLength: 512 } }, ['key']),
      http: ['PUT', '/api/remote/key'], localPage: true,
      run: ({ key }) => changeKey(key),
    }));
    ctx.effect(entry.op({
      name: 'remote.clear_key', about: '清除接入口令，作废进行中的配对码。',
      http: ['DELETE', '/api/remote/key'], localPage: true,
      run: () => changeKey(),
    }));
    ctx.effect(entry.op({
      name: 'remote.cloudflare', about: '列出已授权的 Cloudflare 域名，以及本机可直接沿用的隧道子域。只读。',
      http: ['GET', '/api/remote/cloudflare'], workload: 'external',
      run: () => driver.overview(),
    }));
    ctx.effect(entry.op({
      name: 'remote.login', about: '在工作台终端登录 Cloudflare。',
      http: ['POST', '/api/remote/login'], localPage: true,
      run() {
        const service = ctx.when('terminal');
        if (!service) throw new HttpError(409, '请先启用工作台终端插件');
        if (!login) {
          // cloudflared login refuses to overwrite a cert. Keep the user's default account untouched.
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const staging = mkdtempSync(join(dir, 'login-'));
          const command = login = service.command(['cloudflared', 'tunnel', 'login'], staging,
            { HOME: staging, USERPROFILE: staging, TUNNEL_ORIGIN_CERT: undefined });
          void command.exited.then(() => {
            if (login === command) login = undefined;
            const file = join(staging, '.cloudflared', 'cert.pem');
            const account = existsSync(file) && certificate(file);
            if (account) {
              // One certificate per zone, so authorizing another domain keeps the earlier ones.
              chmodSync(file, 0o600);
              mkdirSync(certDir(dir), { recursive: true, mode: 0o700 });
              renameSync(file, join(certDir(dir), account.zoneID.toLowerCase() + '.pem'));
              // Tell consoles to reread the authorized domains, whenever this arrives relative to the terminal exit.
              ctx.get('push').send('remote.changed', { cloud: true });
            }
          }).finally(() => rmSync(staging, { recursive: true, force: true }))
            .catch(() => log(ext.id, 'Cloudflare 登录结果保存或清理失败'));
        }
        return { path: login.path };
      },
    }));
    ctx.effect(entry.op({
      name: 'remote.start', about: '启动接入通道：Cloudflare 子域（已有隧道就沿用，没有就新建并添加 DNS，不改写已有 DNS）、局域网地址，或已部署的公网服务器。',
      input: object({
        kind: { type: 'string', enum: ['named', 'lan', 'server'] }, hostname: { type: 'string' }, address: { type: 'string' },
      }, []),
      http: ['POST', '/api/remote/start'], localPage: true, workload: 'external',
      run: args => driver.start(args),
    }));
    ctx.effect(entry.op({
      name: 'remote.remove', about: '删除一个指向 Cloudflare 隧道的子域：删 DNS 记录；没有别的子域再用这条隧道时一并删除隧道和本机凭据。正在使用的子域不能删。',
      input: object({ hostname: { type: 'string' } }, ['hostname']),
      http: ['POST', '/api/remote/remove'], localPage: true, workload: 'external',
      run: args => driver.remove(args),
    }));
    ctx.effect(entry.op({
      name: 'remote.lan', about: '列出这台电脑可供同一局域网设备访问的 IPv4 地址。',
      http: ['GET', '/api/remote/lan'],
      run: () => ({ addresses: driver.lan() }),
    }));
    ctx.effect(entry.op({
      name: 'remote.server_deploy', about: '用一行 SSH 连接命令在空白 Linux 服务器上安装 Caddy、申请 HTTPS 证书并配置反向代理。后台运行，进度见 remote.status。',
      input: object({ command: { type: 'string', maxLength: 512 } }, ['command']),
      http: ['POST', '/api/remote/server'], localPage: true,
      run: ({ command }) => driver.deploy(command),
    }));
    ctx.effect(entry.op({
      name: 'remote.server_attach', about: '登记一台已有反向代理的服务器。反代已把一个 HTTPS 域名或公网 IP（可带端口）转到服务器的回环端口，插件检查 SSH 能否在后台登录、该端口是否空闲，之后保持 SSH 反向转发。对外地址或端口留空时按反代配置回填。找不到对应站点时选一个空闲端口，返回 detected:false，需在反代里把地址转到该端口。不改服务器上的任何配置。',
      input: object({
        command: { type: 'string', maxLength: 512 }, hostname: { type: 'string' }, remotePort: { type: 'integer' },
      }, ['command']),
      http: ['POST', '/api/remote/server/attach'], localPage: true, workload: 'external',
      run: args => driver.attach(args),
    }));
    ctx.effect(entry.op({
      name: 'remote.server_inspect', about: '只读查看一台已有反向代理的服务器：读出 nginx / Caddy 里转到空闲回环端口的 HTTPS 站点，给出建议的对外地址和回环端口；没有这样的站点时给公网 IP 和一个空闲端口。不改服务器上的任何配置。',
      input: object({ command: { type: 'string', maxLength: 512 } }, ['command']),
      http: ['POST', '/api/remote/server/inspect'], localPage: true, workload: 'external',
      run: ({ command }) => driver.inspect(command),
    }));
    ctx.effect(entry.op({
      name: 'remote.server_remove', about: '忘记这台服务器；若是插件部署的 Caddy 站点，一并删除该站点配置（Caddy 本身保留）。已有反代的服务器不做任何改动。',
      http: ['DELETE', '/api/remote/server'], localPage: true, workload: 'external',
      run: () => driver.undeploy(),
    }));
    ctx.effect(entry.op({
      name: 'remote.stop', about: '断开当前通道并关闭接入。Cloudflare 隧道与 DNS、服务器上的配置都保留。',
      http: ['POST', '/api/remote/stop'], localPage: true,
      run: () => driver.stop(),
    }));
    ctx.effect(entry.op({
      name: 'devices.pair_start', about: '为正在使用的入口生成一次性配对码，替换上一枚。',
      http: ['POST', '/api/devices/pair-start'], localPage: true,
      run() {
        const origin = gateway.origin();
        if (!origin) throw new HttpError(409, '请先启动远程接入通道');
        return devices.start(origin);
      },
    }));
    ctx.effect(entry.op({
      name: 'devices.list', about: '列出已配对设备和当前设备编号。',
      http: ['GET', '/api/devices'],
      run: () => ({ devices: devices.list(), current: gateway.current() }),
    }));
    ctx.effect(entry.op({
      name: 'devices.revoke', about: '吊销指定设备，断开它的事件流。',
      input: object({ id: { type: 'string' } }, ['id']),
      http: ['DELETE', '/api/devices/:id'], localPage: true,
      run: ({ id }) => devices.revoke(id),
    }));
    // Failure to restore a channel must leave its management page available.
    try { await driver.restore(); } catch (error) { log(ext.id, 'Cannot restore channel', error); }
  },
});
