import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { HttpError, startChild, type Child } from 'hostlet/sdk';

/**
 * A public server reached with the user's own SSH command line (for example `ssh my-server`). The plugin never runs a
 * shell locally: the line is split into plain arguments, and only option-like tokens are accepted.
 */
export function sshCommand(line: unknown) {
  if (typeof line !== 'string') throw new HttpError(400, '请填写一行 SSH 连接命令，例如 ssh my-server');
  const argv = line.trim().split(/\s+/);
  if (argv[0] !== 'ssh' || argv.length < 2) throw new HttpError(400, '连接命令要以 ssh 开头，例如 ssh my-server 或 ssh -p 2222 root@1.2.3.4');
  if (!argv.slice(1).every(token => /^[\w@.:/=+,~%-]+$/.test(token))) {
    throw new HttpError(400, '连接命令只能包含 ssh 的参数和目标主机，不能有引号、分号、管道等符号');
  }
  // Forwards (-R/-L/-D with their value) and bare flag clusters that background, skip the command or print config.
  // Options that take a value attached, like -lfrank or -JGateway, are not flag clusters.
  const forbidden = (token: string) => /^-[RLD]/.test(token) || /^-[46AaCfGgKkMNnqsTtVvXxYy]*[NTfGW][46AaCfGgKkMNnqsTtVvXxYy]*$/.test(token);
  if (argv.some(forbidden)) throw new HttpError(400, '连接命令里不要带端口转发或后台参数，插件会自己加');
  return argv.slice(1);
}

const options = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3'];

// A deployment is cancelled with its signal when the plugin stops, so no ssh outlives it.
function run(argv: string[], cwd: string, timeout: number, signal?: AbortSignal, onLine: (line: string) => void = () => {}) {
  signal?.throwIfAborted();
  let output = '';
  const child = startChild('ssh', [...options, ...argv], {
    cwd, env: {}, onLine(line) { if (output.length < 1 << 20) output += line + '\n'; onLine(line); },
  });
  const kill = () => child.kill();
  const timer = setTimeout(kill, timeout);
  signal?.addEventListener('abort', kill, { once: true });
  return child.exited.then(result => {
    signal?.throwIfAborted();
    return { ...result, output };
  }).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', kill); });
}

const DIAGNOSTIC = new WeakMap<Error, string>();
function withDiagnostic(error: HttpError, diagnostic: string): HttpError {
  DIAGNOSTIC.set(error, diagnostic);
  return error;
}
/** Return the bounded, non-secret diagnostic summary for a server error, if attached. */
export const diagnosticOf = (cause: unknown): string | undefined =>
  cause instanceof Error ? DIAGNOSTIC.get(cause) : undefined;

function probeDiagnostic(reason: string, code: number | string | null): string {
  if (/Permission denied \([^)]+\)\.?$/i.test(reason)) return 'SSH 认证被拒（请检查用户名、密钥、证书或 ssh-agent）';
  if (/Host key verification failed/i.test(reason)) return 'SSH 主机密钥校验失败（请在本机终端核对主机指纹）';
  if (/Connection closed|Connection reset|Broken pipe/i.test(reason)) return 'SSH 连接被远端关闭';
  if (/Connection timed out|Operation timed out/i.test(reason)) return 'SSH 连接超时';
  if (/Could not resolve hostname/i.test(reason)) return '无法解析 SSH 目标主机';
  if (/Connection refused/i.test(reason)) return 'SSH 连接被拒绝';
  return 'SSH 连接失败（退出码 ' + (code ?? '未知') + '，请在本机终端运行同一条 SSH 命令排查）';
}

/** BatchMode suppresses prompts. Only give authentication advice when SSH reports an authentication failure. */
export async function probe(args: string[], cwd: string, signal?: AbortSignal) {
  const result = await run([...args, 'true'], cwd, 30_000, signal);
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n').at(-1) ?? '';
    const hint = /Permission denied \([^)]+\)\.?$/i.test(reason)
      ? '请检查用户名和 SSH 密钥或证书。私钥有口令时，可先用 ssh-agent 解锁。'
      : /Host key verification failed/i.test(reason)
        ? '请在本机终端核对服务器的主机密钥指纹。'
        : '请在本机终端运行同一条 SSH 命令，检查连接。';
    throw withDiagnostic(
      new HttpError(409, 'SSH 连接失败' + (reason ? '（' + reason + '）' : '') + '。' + hint),
      probeDiagnostic(reason, result.code ?? result.signal),
    );
  }
}

const PRIVATE_IPV4 = /^(0|10|127)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./;

/** The address the SSH configuration resolves to, as the IPv4 address an sslip.io name can encode. */
export async function publicAddress(args: string[], cwd: string) {
  let host = '';
  const child = startChild('ssh', ['-G', ...args], { cwd, env: {}, onLine(line) {
    const match = /^hostname\s+(\S+)$/.exec(line.trim());
    if (match) host = match[1]!;
  } });
  await child.exited;
  if (!host) throw new HttpError(409, '无法从 SSH 配置读出服务器地址');
  const ip = isIP(host) === 4 ? host : (await lookup(host, { family: 4 }).catch(() => undefined))?.address;
  if (!ip || PRIVATE_IPV4.test(ip)) {
    throw withDiagnostic(
      new HttpError(409, '服务器地址 ' + host + ' 不是公网 IPv4，无法自动生成 HTTPS 域名'),
      '服务器地址不是公网 IPv4，无法自动生成 HTTPS 域名',
    );
  }
  return ip;
}

/** Public HTTPS host (domain or public IPv4) with optional non-default port, for an existing reverse proxy. */
export function publicHost(value: unknown, checkDomain: (input: unknown) => string) {
  if (typeof value !== 'string') throw new HttpError(400, '请填写对外域名或公网 IP（可带端口，例如 hostlet.example.com 或 1.2.3.4:8443）');
  const raw = value.trim().toLowerCase();
  if (!raw || /[\s/?#@\\]/.test(raw) || raw.includes('://')) {
    throw new HttpError(400, '请填写对外域名或公网 IP（可带端口），不含协议或路径');
  }
  const parts = raw.split(':');
  if (parts.length > 2) throw new HttpError(400, '公开地址格式不对，请填写域名或公网 IP（可带端口）');
  const [hostPart, portPart] = parts;
  let port: number | undefined;
  if (portPart !== undefined) {
    if (!/^\d+$/.test(portPart)) throw new HttpError(400, '对外端口请填 1–65535 之间的整数');
    port = Number(portPart);
    if (port < 1 || port > 65535) throw new HttpError(400, '对外端口请填 1–65535 之间的整数');
  }
  let host: string;
  if (isIP(hostPart!) === 4) {
    if (PRIVATE_IPV4.test(hostPart!)) throw new HttpError(400, '公网服务器地址不能是内网或本机 IP');
    host = hostPart!;
  } else {
    host = checkDomain(hostPart);
  }
  return port && port !== 443 ? `${host}:${port}` : host;
}

export const sslipName = (ip: string) => 'h-' + randomBytes(3).toString('hex') + '.' + ip.replaceAll('.', '-') + '.sslip.io';
export const remotePort = () => 20000 + randomBytes(2).readUInt16BE(0) % 10000;

// POSIX shell, run on the server through the user's SSH command. Assumes nothing is installed: it installs Caddy, adds
// one site file that reverse-proxies the hostname to a loopback port, and waits for the certificate.
const DEPLOY = String.raw`set -eu
host="$1"; port="$2"
say() { echo "HOSTLET_$1"; }
SUDO=""
if [ "$(id -u)" != 0 ]; then
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO="sudo -n"; else say "ERROR root"; exit 10; fi
fi
# Check the ports before installing anything, so a busy server is left as it was.
command -v ss >/dev/null 2>&1 || { say "ERROR ss"; exit 16; }
others=$($SUDO ss -ltnp | awk '$4 ~ /:(80|443)$/' | grep -v '"caddy"' || true)
if [ -n "$others" ]; then say "ERROR ports"; echo "$others"; exit 12; fi
if ! command -v caddy >/dev/null 2>&1; then
  say "STEP install"
  if command -v apt-get >/dev/null 2>&1; then
    # sudo resets the environment, so pass the variable through env.
    apt() { $SUDO env DEBIAN_FRONTEND=noninteractive apt-get "$@"; }
    apt update -qq >/dev/null
    apt install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | $SUDO gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | $SUDO tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt update -qq >/dev/null
    apt install -y -qq caddy >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y -q 'dnf-command(copr)' >/dev/null && $SUDO dnf copr enable -y @caddy/caddy >/dev/null && $SUDO dnf install -y -q caddy >/dev/null
  elif command -v apk >/dev/null 2>&1; then
    $SUDO apk add -q caddy curl
  else say "ERROR package"; exit 11; fi
fi
say "STEP configure"
$SUDO mkdir -p /etc/caddy/hostlet.d
printf '%s {\n\treverse_proxy 127.0.0.1:%s {\n\t\tflush_interval -1\n\t}\n}\n' "$host" "$port" | $SUDO tee /etc/caddy/hostlet.d/hostlet.caddy >/dev/null
[ -f /etc/caddy/Caddyfile ] || $SUDO touch /etc/caddy/Caddyfile
$SUDO grep -qF 'import /etc/caddy/hostlet.d/*' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/hostlet.d/*\n' | $SUDO tee -a /etc/caddy/Caddyfile >/dev/null
$SUDO caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || { say "ERROR config"; exit 13; }
if command -v systemctl >/dev/null 2>&1; then
  $SUDO systemctl enable caddy >/dev/null 2>&1 || true
  $SUDO systemctl reload-or-restart caddy
elif command -v rc-service >/dev/null 2>&1; then
  $SUDO rc-update add caddy >/dev/null 2>&1 || true
  $SUDO rc-service caddy restart >/dev/null
else say "ERROR service"; exit 14; fi
say "STEP certificate"
i=0
while [ $i -lt 45 ]; do
  # Ask Caddy on this machine directly: many cloud networks cannot reach their own public address (no hairpin NAT).
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$host:443:127.0.0.1" "https://$host/" || true)
  [ "$code" != 000 ] && { say OK; exit 0; }
  i=$((i + 1)); sleep 2
done
say "ERROR certificate"; exit 15
`;

const UNDEPLOY = String.raw`set -eu
SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo -n"
$SUDO rm -f /etc/caddy/hostlet.d/hostlet.caddy
if command -v systemctl >/dev/null 2>&1; then $SUDO systemctl reload caddy 2>/dev/null || true
elif command -v rc-service >/dev/null 2>&1; then $SUDO rc-service caddy reload 2>/dev/null || true; fi
echo HOSTLET_OK
`;

// The script travels as base64 in the remote command, so no local or remote quoting is involved.
const remote = (script: string, ...params: string[]) =>
  ['printf', '%s', Buffer.from(script).toString('base64'), '|', 'base64', '-d', '|', 'sh', '-s', '--', ...params].join(' ');

const REASONS: Record<string, string> = {
  root: '当前账号没有自动部署所需的权限。自动部署需要 root 或能在后台运行 sudo 的账号。',
  package: '服务器上没有 apt、dnf 或 apk，无法自动安装 Caddy。',
  ports: '服务器的 80 或 443 端口已被{0}占用。服务器上已有网站时，请改用「已有反代」：让现有反代把一个子域转到回环端口，插件只负责转发。',
  config: 'Caddy 配置校验失败。',
  service: '服务器上没有 systemd 或 OpenRC，无法启动 Caddy。',
  ss: '服务器上没有 ss 命令（iproute2），无法检查 80、443 端口是否被占用。',
  certificate: 'HTTPS 证书在 90 秒内没有签下来。请确认服务器的 80 和 443 端口对公网开放，再重试。',
};

// ss -p names each listener as users:(("nginx",pid=…)); collect the safe program names holding 80 or 443.
export const holders = (output: string) =>
  [...new Set([...output.matchAll(/users:\(\("([^"]+)"/g)].map(m => m[1]!).filter(name => /^[a-zA-Z0-9._-]{1,64}$/.test(name)))].join('、');

export async function deploy(args: string[], cwd: string, host: string, port: number, step: (name: string) => void, signal?: AbortSignal) {
  let failure = '';
  const result = await run([...args, remote(DEPLOY, host, String(port))], cwd, 10 * 60_000, signal, line => {
    const match = /^HOSTLET_(STEP|ERROR) (\w+)/.exec(line);
    if (match?.[1] === 'STEP') step(match[2]!);
    if (match?.[1] === 'ERROR') failure = match[2]!;
  });
  if (result.code === 0 && result.output.includes('HOSTLET_OK')) return;
  const reason = REASONS[failure]?.replace('{0}', holders(result.output) || '其他程序');
  if (reason) throw withDiagnostic(new HttpError(409, reason), reason);
  throw withDiagnostic(
    new HttpError(409, '部署脚本失败：' + (result.stderr.trim().split('\n').at(-1) || '退出码 ' + (result.code ?? result.signal))),
    '部署脚本执行失败（退出码 ' + (result.code ?? result.signal ?? '未知') + '）',
  );
}

// The server already runs a reverse proxy: only make sure nothing else listens on the loopback port it will use.
const PORT_FREE = String.raw`set -u
command -v ss >/dev/null 2>&1 || { echo HOSTLET_OK; exit 0; }
if ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"; then echo "HOSTLET_ERROR busy"; exit 3; fi
echo HOSTLET_OK
`;
export async function portFree(args: string[], cwd: string, port: number, signal?: AbortSignal) {
  const result = await run([...args, remote(PORT_FREE, String(port))], cwd, 30_000, signal);
  if (result.output.includes('HOSTLET_ERROR busy')) throw new HttpError(409, '服务器上的端口 ' + port + ' 已被占用，请换一个回环端口');
  if (result.code !== 0 || !result.output.includes('HOSTLET_OK')) throw new HttpError(409, '无法在服务器上检查端口 ' + port + '，请检查 SSH 连接和远程命令执行权限。');
}

export async function undeploy(args: string[], cwd: string) {
  const result = await run([...args, remote(UNDEPLOY)], cwd, 60_000);
  if (result.code !== 0) throw new HttpError(409, '没能清除服务器上的配置，请检查 SSH 连接后重试');
}

/** Keep a reverse forward from the server's loopback port to the local gateway. */
export function forward(args: string[], cwd: string, port: number, target: string): Child {
  const { hostname: host, port: local } = new URL(target);
  return startChild('ssh', [...options, '-N', '-T', '-o', 'ExitOnForwardFailure=yes',
    '-R', '127.0.0.1:' + port + ':' + host + ':' + local, ...args], { cwd, env: {}, onLine: () => {} });
}

// Read-only look at an existing reverse proxy: which TCP ports listen, and the nginx / Caddy configuration as the
// programs themselves print it. Nothing is written; without root or sudo the parts that need it are simply missing.
const INSPECT = String.raw`set -u
SUDO=""
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi
echo "HOSTLET_SECTION listen"
command -v ss >/dev/null 2>&1 && ss -ltnH 2>/dev/null | awk '{print $4}'
if command -v nginx >/dev/null 2>&1; then echo "HOSTLET_SECTION nginx"; $SUDO nginx -T 2>/dev/null; fi
if command -v caddy >/dev/null 2>&1 && [ -f /etc/caddy/Caddyfile ]; then
  echo "HOSTLET_SECTION caddy"; $SUDO caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null; echo
fi
if command -v curl >/dev/null 2>&1; then echo "HOSTLET_SECTION caddy"; curl -s --max-time 3 http://127.0.0.1:2019/config/ 2>/dev/null; echo; fi
echo "HOSTLET_SECTION end"
`;

/** One HTTPS site of the server's proxy that forwards to a loopback port: host is '' when it answers any name. */
export type ProxySite = { host: string; port: number; upstream: number };

const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/;
const portOf = (address: string) => { const m = /(?:^|:)(\d+)$/.exec(address.trim()); return m ? Number(m[1]) : undefined; };

// Blocks like `server { … }` / `upstream name { … }` with balanced braces, in nginx -T output.
function blocks(text: string, keyword: string) {
  const out: { name: string; body: string }[] = [];
  const re = new RegExp('(?:^|[\\s;{}])' + keyword + '(?:\\s+([^\\s{;]+))?\\s*\\{', 'g');
  for (let m; (m = re.exec(text));) {
    let depth = 1, i = re.lastIndex;
    for (; i < text.length && depth; i++) depth += text[i] === '{' ? 1 : text[i] === '}' ? -1 : 0;
    out.push({ name: m[1] ?? '', body: text.slice(re.lastIndex, i - 1) });
    re.lastIndex = i;
  }
  return out;
}

export function nginxSites(text: string): ProxySite[] {
  const clean = text.split('\n').map(line => line.replace(/#.*$/, '')).join('\n');
  const upstreams = new Map<string, number>();
  for (const { name, body } of blocks(clean, 'upstream')) {
    const m = /\bserver\s+(\S+?)[\s;]/.exec(body), port = m && LOOPBACK.exec(m[1]!)?.[1];
    if (port) upstreams.set(name, Number(port));
  }
  const sites: ProxySite[] = [];
  for (const { body } of blocks(clean, 'server')) {
    const ports = [...body.matchAll(/\blisten\s+([^;]+);/g)].flatMap(([, value]) => {
      const tokens = value!.trim().split(/\s+/), port = portOf(tokens[0]!);
      return port && (tokens.includes('ssl') || port === 443 && /\bssl_certificate\b/.test(body)) ? [port] : [];
    });
    const names = (/\bserver_name\s+([^;]+);/.exec(body)?.[1] ?? '').trim().split(/\s+/)
      .filter(n => n && n !== '_' && n !== 'localhost' && !/[*~]/.test(n));
    const ups = [...body.matchAll(/\bproxy_pass\s+https?:\/\/([^/;\s]+)/g)].flatMap(([, target]) => {
      const port = LOOPBACK.exec(target!)?.[1] ?? upstreams.get(target!);
      return port ? [Number(port)] : [];
    });
    for (const port of new Set(ports)) for (const upstream of new Set(ups)) sites.push({ host: names[0] ?? '', port, upstream });
  }
  return sites;
}

export function caddySites(config: unknown): ProxySite[] {
  const servers = (config as { apps?: { http?: { servers?: Record<string, any> } } })?.apps?.http?.servers ?? {};
  const sites: ProxySite[] = [];
  const dials = (node: unknown, out: number[] = []) => {
    if (Array.isArray(node)) node.forEach(n => dials(n, out));
    else if (node && typeof node === 'object') {
      const n = node as Record<string, unknown>;
      if (n.handler === 'reverse_proxy' && Array.isArray(n.upstreams)) {
        for (const u of n.upstreams as { dial?: string }[]) { const port = LOOPBACK.exec(u?.dial ?? '')?.[1]; if (port) out.push(Number(port)); }
      }
      Object.values(n).forEach(v => dials(v, out));
    }
    return out;
  };
  for (const s of Object.values(servers)) {
    const ports = new Set(((s?.listen ?? [':443']) as string[]).map(portOf).filter((p): p is number => !!p && p !== 80));
    for (const route of (s?.routes ?? []) as { match?: { host?: string[] }[] }[]) {
      const host = (route.match ?? []).flatMap(m => m.host ?? []).find(h => !/[*{]/.test(h)) ?? '';
      for (const port of ports) for (const upstream of new Set(dials(route))) sites.push({ host, port, upstream });
    }
  }
  return sites;
}

/** Split the inspect script's output into listening ports and the proxy sites it found. */
export function readInspect(output: string) {
  const listening = new Set<number>(), sites: ProxySite[] = [];
  for (const part of output.split(/^HOSTLET_SECTION /m).slice(1)) {
    const newline = part.indexOf('\n'), kind = part.slice(0, newline).trim(), body = part.slice(newline + 1);
    if (kind === 'listen') for (const line of body.split('\n')) { const port = portOf(line); if (port) listening.add(port); }
    if (kind === 'nginx') sites.push(...nginxSites(body));
    if (kind === 'caddy' && body.trim().startsWith('{')) {
      try { sites.push(...caddySites(JSON.parse(body))); } catch { /* not a configuration Caddy printed */ }
    }
  }
  return { listening, sites };
}

export async function inspect(args: string[], cwd: string, signal?: AbortSignal) {
  const result = await run([...args, remote(INSPECT)], cwd, 30_000, signal);
  if (!result.output.includes('HOSTLET_SECTION end')) throw new HttpError(409, '无法读取服务器上的端口和反代配置，请检查 SSH 连接和远程命令执行权限。');
  return readInspect(result.output);
}
