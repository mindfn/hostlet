import { existsSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, onPath } from 'hostlet/sdk';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function hostname(value: string) {
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !host.includes('.') || isIP(host) || !host.split('.').every(part => label.test(part))) {
    throw new HttpError(400, '请输入完整域名，不含协议、端口或路径');
  }
  return host;
}

// A new login is scoped to this plugin. Existing cloudflared installations continue to work.
function locations(dir: string) {
  return [join(dir, '.cloudflared'), join(homedir(), '.cloudflared')];
}
export function credentials(dir: string, id: string) {
  if (!uuid.test(id)) throw new HttpError(400, '无效的隧道编号');
  return locations(dir).map(base => join(base, id + '.json')).find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export function certificate(path: string) {
  // cloudflared's credentials/origin_cert.go specifies the JSON in this PEM block.
  const body = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/.exec(readFileSync(path, 'utf8'))?.[1];
  if (!body) return;
  try {
    const { zoneID, apiToken } = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (typeof zoneID === 'string' && /^[a-f0-9]{32}$/i.test(zoneID) && typeof apiToken === 'string' && apiToken) {
      return { zoneID, apiToken };
    }
  } catch { /* A malformed certificate needs a new login. */ }
}

type Check = { status: 'install' | 'login' | 'authorize' | 'missingCredentials' | 'conflict' | 'unavailable' }
  | { status: 'ready'; cert: string; id?: string; needsDns: boolean };

export async function checkZone(dir: string, domain: string, savedId?: string): Promise<Check> {
  if (!await onPath('cloudflared')) return { status: 'install' };
  let status: 'login' | 'authorize' = 'login';
  for (const base of locations(dir)) {
    const cert = join(base, 'cert.pem');
    if (!existsSync(cert)) continue;
    try {
      const account = certificate(cert);
      if (!account) continue;
      // Only issue read-only requests to the provider. Never return the certificate or token to the UI.
      const get = (path: string) => fetch('https://api.cloudflare.com/client/v4/zones/' + account.zoneID + path, {
        headers: { authorization: 'Bearer ' + account.apiToken }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      const zone = await get('');
      if ([401, 403, 404].includes(zone.status)) { status = 'authorize'; continue; }
      if (!zone.ok) return { status: 'unavailable' };
      const { result } = await zone.json() as { result?: { name?: string } };
      const suffix = result?.name?.toLowerCase();
      if (!suffix) return { status: 'unavailable' };
      if (domain !== suffix && !domain.endsWith('.' + suffix)) { status = 'authorize'; continue; }
      const dns = await get('/dns_records?name=' + encodeURIComponent(domain));
      if ([401, 403].includes(dns.status)) { status = 'authorize'; continue; }
      if (!dns.ok) return { status: 'unavailable' };
      const records = (await dns.json() as { result?: { type: string; name: string; content: string }[] }).result;
      if (!Array.isArray(records)) return { status: 'unavailable' };
      const record = records.find(r => r.name.toLowerCase() === domain && ['A', 'AAAA', 'CNAME'].includes(r.type));
      const id = record ? /^([a-f0-9-]+)\.cfargotunnel\.com\.?$/i.exec(record.content)?.[1]?.toLowerCase() : savedId;
      if (record && (record.type !== 'CNAME' || !id || !uuid.test(id))) return { status: 'conflict' };
      if (id && !credentials(dir, id)) return { status: 'missingCredentials' };
      return { status: 'ready', cert, id, needsDns: !record };
    } catch { return { status: 'unavailable' }; }
  }
  return { status };
}
