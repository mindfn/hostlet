import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { HttpError, newId, readJson, writeDocuments, type Home } from 'hostlet/sdk';
import { renderSVG } from './vendor/uqr.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_AGE = 90 * 24 * 60 * 60;
const digest = (input: string) => createHash('sha256').update(input).digest();
export const matchesKey = (expected: string | undefined, supplied: string) =>
  !expected || timingSafeEqual(digest(expected), digest(supplied));

interface Device {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  origin: string;
  hash: string;
}

export function openDevices(home: Home, file: string, changed: (ended?: string) => void, disconnect: (id: string) => void) {
  let pending: { id: string; code: string; origin: string; expiresAt: number; remaining: number } | undefined;
  let devices = readJson<Device[]>(file, []);
  let dirty = false;
  const alive = (device: Device) => Date.now() - device.lastSeenAt < MAX_AGE * 1000;
  function save(next: Device[]) {
    writeDocuments(home, [{ path: file, value: next, mode: 0o600 }]);
    devices = next;
    dirty = false;
  }
  function cancel() {
    if (!pending) return;
    const { id } = pending;
    pending = undefined;
    changed(id);
  }
  function flush() {
    if (pending && Date.now() >= pending.expiresAt) cancel();
    const expired = devices.filter(device => !alive(device));
    for (const device of expired) disconnect(device.id);
    if (dirty || expired.length) save(devices.filter(device => !expired.includes(device)));
    if (expired.length) changed();
  }
  return {
    flush, cancel,
    list: () => devices.filter(alive).map(({ hash, ...item }) => item),
    start(origin: string) {
      const code = Array.from(randomBytes(8), byte => ALPHABET[byte & 31]).join('');
      const expiresAt = Date.now() + 5 * 60_000;
      const url = origin + '/pair#' + code;
      const qr = 'data:image/svg+xml,' + encodeURIComponent(renderSVG(url, { border: 4 }));
      cancel();
      pending = { id: newId('pair'), code, origin, expiresAt, remaining: 5 };
      return { id: pending.id, code, url, expiresAt, qr };
    },
    pair(origin: string, code: string, name: string, extraValid: boolean) {
      const now = Date.now();
      if (!pending || pending.origin !== origin || now >= pending.expiresAt) return;
      if (!extraValid || code.trim().toUpperCase() !== pending.code) {
        if (--pending.remaining === 0) cancel();
        return;
      }
      const token = randomBytes(32).toString('base64url');
      const id = newId('device');
      const device = { id, name: name.trim().slice(0, 80) || 'Browser', createdAt: now, lastSeenAt: now,
        origin, hash: digest(token).toString('hex') };
      save([...devices, device]);
      cancel();
      return { id, credential: id + '.' + token };
    },
    authenticate(origin: string, credential: string) {
      const parts = /^([a-z0-9_-]+)\.([\w-]{43})$/i.exec(credential);
      if (!parts) return;
      const device = devices.find(d => d.id === parts[1] && d.origin === origin);
      if (!device || !alive(device) || digest(parts[2]!).toString('hex') !== device.hash) return;
      device.lastSeenAt = Date.now();
      dirty = true;
      return device.id;
    },
    revoke(id: string) {
      const next = devices.filter(device => device.id !== id);
      if (next.length === devices.length) throw new HttpError(404, '设备不存在或已吊销');
      save(next);
      disconnect(id);
      changed();
    },
  };
}

export function renewCookie(res: ServerResponse, credential: string) {
  res.setHeader('set-cookie', 'hostlet_session=' + credential + '; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=' + MAX_AGE);
}
