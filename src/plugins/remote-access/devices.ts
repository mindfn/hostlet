import { createHash, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { HttpError, newId, readJson, writeDocuments, type Home } from 'hostlet/sdk';
import { renderSVG } from './vendor/uqr.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_AGE = 90 * 24 * 60 * 60;
const digest = (input: string) => createHash('sha256').update(input).digest();

interface Device {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  origin: string;
  hash: string;
  clientId?: string;
}

export function openDevices(home: Home, file: string, changed: (ended?: string, paired?: string) => void, disconnect: (id: string) => void) {
  let pending: { id: string; code: string; origin: string; expiresAt: number; remaining: number } | undefined;
  let devices = readJson<Device[]>(file, []);
  let dirty = false;
  const alive = (device: Device) => Date.now() - device.lastSeenAt < MAX_AGE * 1000;
  function save(next: Device[]) {
    writeDocuments(home, [{ path: file, value: next, mode: 0o600 }]);
    devices = next;
    dirty = false;
  }
  function cancel(paired?: string) {
    if (!pending) return;
    const { id } = pending;
    pending = undefined;
    changed(id, paired);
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
    list: () => devices.filter(alive).map(({ hash, clientId, ...item }) => item),
    start(origin: string) {
      const code = Array.from(randomBytes(8), byte => ALPHABET[byte & 31]).join('');
      const expiresAt = Date.now() + 5 * 60_000;
      const url = origin + '/pair';
      const qr = 'data:image/svg+xml,' + encodeURIComponent(renderSVG(url, { border: 4 }));
      cancel();
      pending = { id: newId('pair'), code, origin, expiresAt, remaining: 5 };
      return { id: pending.id, code, url, expiresAt, qr };
    },
    async pair(origin: string, code: string, name: string, verify: () => Promise<boolean>, clientId?: string) {
      const attempt = pending;
      if (!attempt || attempt.origin !== origin || Date.now() >= attempt.expiresAt) return;
      const valid = code.trim().toUpperCase() === attempt.code && await verify();
      const now = Date.now();
      // A new code, a settings change or another redemption may have intervened during scrypt.
      if (attempt !== pending || now >= attempt.expiresAt) return;
      if (!valid) {
        if (--attempt.remaining === 0) cancel();
        return;
      }
      const token = randomBytes(32).toString('base64url');
      const id = newId('device');
      // Re-pairing from the same browser/PWA replaces its previous device record on this origin.
      const replaced = clientId ? devices.filter(d => d.origin === origin && d.clientId === clientId) : [];
      const device: Device = { id, name: name.trim().slice(0, 80) || 'Browser', createdAt: now, lastSeenAt: now,
        origin, hash: digest(token).toString('hex'), ...(clientId ? { clientId } : {}) };
      save([...devices.filter(d => !replaced.includes(d)), device]);
      for (const old of replaced) disconnect(old.id);
      cancel(id);
      return { id, credential: id + '.' + token };
    },
    async authenticate(origin: string, credential: string, verifyKey?: () => Promise<boolean>) {
      const parts = /^([a-z0-9_-]+)\.([\w-]{43})$/i.exec(credential);
      if (!parts) return;
      const device = devices.find(d => d.id === parts[1] && d.origin === origin);
      if (!device || !alive(device) || digest(parts[2]!).toString('hex') !== device.hash) return;
      // Only a valid device may start scrypt. It can be revoked or expire while the key is checked.
      if (verifyKey && (!await verifyKey() || !devices.includes(device) || !alive(device))) return;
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

// Browsers drop a Secure cookie on plain HTTP, so a LAN origin gets one without it.
export function renewCookie(res: ServerResponse, credential: string, secure: boolean) {
  res.setHeader('set-cookie', 'hostlet_session=' + credential + '; HttpOnly; SameSite=Strict;' + (secure ? ' Secure;' : '') + ' Path=/; Max-Age=' + MAX_AGE);
}
