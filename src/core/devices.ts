import { createHash, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { writeDocuments } from './documents.ts';
import type { Home } from './home.ts';
import type { Entry } from './entry.ts';
import { object } from './ops.ts';
import type { Push } from './push.ts';
import { newId, readJson } from './util.ts';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_AGE = 90 * 24 * 60 * 60;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

interface Device {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  lastOrigin: string;
  hash: string;
}

function cookie(res: ServerResponse, token: string, origin: string) {
  res.setHeader('set-cookie', `hostlet_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE}${origin.startsWith('https:') ? '; Secure' : ''}`);
}

/** One pending pairing per host, held in memory. Sessions survive a host restart. */
export function openDevices(home: Home, origins: ReadonlySet<string>, push: Push) {
  const file = home.path('devices.json');
  let pending: { code: string; origin: string; expiresAt: number; remaining: number } | undefined;
  let devices = readJson<Device[]>(file, []);
  let dirty = false;
  function save(next: Device[]) {
    writeDocuments(home, [{ path: file, value: next, mode: 0o600 }]);
    devices = next;
    dirty = false;
  }
  const alive = (device: Device) => Date.now() - device.lastSeenAt < MAX_AGE * 1000;
  function flush() {
    const expired = devices.filter(device => !alive(device));
    for (const device of expired) push.disconnect(device.id);
    if (dirty || expired.length) save(devices.filter(device => !expired.includes(device)));
  }
  return {
    flush,
    authenticate(header: string | undefined, origin: string, res: ServerResponse) {
      const token = /(?:^|;\s*)hostlet_session=([\w-]{43})(?:;|$)/.exec(header ?? '')?.[1];
      if (!token) return;
      const hash = digest(token);
      const device = devices.find(item => item.hash === hash && item.lastOrigin === origin);
      if (!device || !alive(device)) return;
      device.lastSeenAt = Date.now();
      dirty = true;
      cookie(res, token, origin);
      return device.id;
    },
    pair(code: string, name: string, origin: string, res: ServerResponse) {
      const now = Date.now();
      if (!pending || pending.origin !== origin || now >= pending.expiresAt) return false;
      if (code.trim().toUpperCase() !== pending.code) {
        if (--pending.remaining === 0) {
          pending = undefined;
          push.send('devices.changed', { pairingEnded: true });
        }
        return false;
      }
      pending = undefined;
      const token = randomBytes(32).toString('base64url');
      const device = { id: newId('device'), name: name.trim().slice(0, 80) || 'Browser', createdAt: now, lastSeenAt: now,
        lastOrigin: origin, hash: digest(token) };
      save([...devices, device]);
      cookie(res, token, origin);
      push.send('devices.changed', { pairingEnded: true });
      return true;
    },
    register(entry: Entry) {
      entry.group('devices', '控制台的远程设备与一次性配对码');
      entry.op({
        name: 'devices.pair_start', about: '仅限本机控制台。为选定的远程地址生成一次性配对码，替换上一枚。',
        input: object({ origin: { type: 'string' } }, ['origin']),
        http: ['POST', '/api/devices/pair-start'], localPage: true,
        run({ origin }) {
          if (!origins.has(origin)) throw new Error('请选择宿主已启用的远程地址');
          const code = Array.from(randomBytes(8), byte => ALPHABET[byte & 31]).join('');
          const expiresAt = Date.now() + 5 * 60_000;
          pending = { code, origin, expiresAt, remaining: 5 };
          return { code, url: origin + '/pair#' + code, expiresAt };
        },
      });
      entry.op({
        name: 'devices.list', about: '列出已配对设备。本机还返回可用于配对的远程地址。',
        http: ['GET', '/api/devices'],
        run(_, caller) {
          return {
            devices: devices.filter(alive).map(({ hash, ...device }) => device),
            ...(caller.deviceId ? { current: caller.deviceId } : { origins: [...origins] }),
          };
        },
      });
      entry.op({
        name: 'devices.revoke', about: '吊销一台已配对的设备并断开它的事件流。',
        input: object({ id: { type: 'string' } }, ['id']),
        http: ['DELETE', '/api/devices/:id'],
        run({ id }) {
          if (!devices.some(device => device.id === id)) throw new Error('设备不存在或已吊销');
          save(devices.filter(device => device.id !== id));
          push.disconnect(id);
          push.send('devices.changed', {});
        },
      });
    },
  };
}
