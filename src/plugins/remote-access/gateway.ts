import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { HttpError, log, packageRoot, type Entry, type Home } from 'hostlet/sdk';
import { matchesKey, openDevices, renewCookie } from './devices.ts';

// Only explicit, public PWA assets can be read without dispatching an authenticated request.
const shell = new Map([
  ['/index.html', 'text/html; charset=utf-8'], ['/manifest.webmanifest', 'application/manifest+json'],
  ['/app/pwa.js', 'text/javascript'], ['/sw.js', 'text/javascript'], ['/pdl/library/css/access.css', 'text/css'],
  ['/apple-touch-icon.png', 'image/png'], ['/icon-192.png', 'image/png'], ['/icon-512.png', 'image/png'],
  ['/favicon.svg', 'image/svg+xml'],
]);

function json(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

async function input(raw: IncomingMessage) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of raw.iterator({ destroyOnReturn: false })) {
    if ((total += part.length) > 2048) throw new HttpError(413, '请求过大');
    chunks.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (typeof value?.code === 'string') return value as { code: string; name?: unknown; key?: unknown };
  } catch { /* Return the same error for all invalid form submissions. */ }
  throw new HttpError(400, '请填写配对码');
}

export function createGateway(home: Home, dir: string, entry: Entry, options: {
  deviceFile: string; accessKey(): string | undefined; changed(ended?: string): void;
}) {
  const current = new AsyncLocalStorage<string>();
  const streams = new Map<string, Set<ServerResponse>>();
  const assets = join(packageRoot('hostlet/sdk', import.meta.url), 'console');
  let origin: string | undefined;
  function disconnect(id: string) {
    for (const res of streams.get(id) ?? []) res.end();
    streams.delete(id);
  }
  const devices = openDevices(home, options.deviceFile, options.changed, disconnect);
  function publish(next?: string) {
    if (next === origin) return;
    origin = next;
    devices.cancel();
    for (const id of streams.keys()) disconnect(id);
  }
  async function handle(raw: IncomingMessage, res: ServerResponse) {
    res.setHeader('cache-control', 'no-store');
    const address = origin;
    const host = raw.headers.host?.toLowerCase();
    if (!address || !host || (address !== 'https://' + host && address + ':443' !== 'https://' + host)) {
      return json(res, 403, { error: '未启用这个入口' });
    }
    const url = URL.parse(raw.url ?? '/', address);
    if (!url || url.origin !== address) return json(res, 400, { error: '无效地址' });
    const path = url.pathname;
    const read = raw.method === 'GET' || raw.method === 'HEAD';
    if ((!read || raw.headers.origin !== undefined) && raw.headers.origin !== address) {
      return json(res, 403, { error: '只接受当前入口的同源请求' });
    }
    if (raw.headers.authorization) return json(res, 403, { error: '网关仅接受设备凭据' });
    if (read && (path === '/pair' || path === '/pair/' || path === '/pair.js')) {
      const script = path === '/pair.js';
      const content = readFileSync(join(dir, 'public', script ? 'pair.js' : 'pair.html'), 'utf8');
      res.setHeader('content-type', script ? 'text/javascript' : 'text/html; charset=utf-8');
      res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
      res.end(script ? content : content.replace('KEY_REQUIRED', options.accessKey() ? 'true' : 'false'));
      return;
    }
    const key = raw.headers['x-hostlet-access-key'];
    if (raw.method === 'POST' && path === '/api/pair') {
      const data = await input(raw);
      if (address !== origin) return json(res, 403, { error: '入口已变更' });
      const supplied = typeof key === 'string' ? key : typeof data.key === 'string' ? data.key : '';
      const name = typeof data.name === 'string' ? data.name : raw.headers['user-agent']?.match(/\(([^;)]+)/)?.[1] ?? '';
      const paired = devices.pair(address, data.code, name, matchesKey(options.accessKey(), supplied));
      if (!paired) return json(res, 400, { error: '配对信息无效或已过期' });
      renewCookie(res, paired.credential);
      return json(res, 200, { ok: true, deviceId: paired.id });
    }
    const header = raw.headers['x-hostlet-device'];
    const credential = header === undefined
      ? /(?:^|;\s*)hostlet_session=([^;]+)/.exec(raw.headers.cookie ?? '')?.[1]
      : typeof header === 'string' && matchesKey(options.accessKey(), typeof key === 'string' ? key : '') ? header : undefined;
    const id = credential && devices.authenticate(address, credential);
    if (!id) {
      if (read && path === '/') { res.writeHead(302, { location: '/pair' }).end(); return; }
      const mime = shell.get(path);
      if (read && mime) {
        res.setHeader('content-type', mime);
        res.end(readFileSync(join(assets, path)));
        return;
      }
      return json(res, 401, { error: '请先配对设备', redirect: '/' });
    }
    if (header === undefined) renewCookie(res, credential!);
    // Transport credentials never become input to a downstream plugin.
    delete raw.headers['x-hostlet-access-key'];
    delete raw.headers['x-hostlet-device'];
    delete raw.headers.cookie;
    await current.run(id, () => entry.dispatch(raw, res));
    // Streaming routes return when they attach the writer. Keep the writer until it disconnects.
    if (!res.writableEnded && !res.destroyed && res.headersSent) {
      if (address !== origin || !devices.list().some(device => device.id === id)) { res.end(); return; }
      const active = streams.get(id) ?? new Set<ServerResponse>();
      streams.set(id, active);
      active.add(res);
      res.once('close', () => {
        active.delete(res);
        if (!active.size && streams.get(id) === active) streams.delete(id);
      });
    }
  }
  const server = createServer((raw, res) => {
    void handle(raw, res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      log('remote-access', 'Gateway request failed', error);
      json(res, 500, { error: '网关处理失败' });
    });
  });
  return {
    devices, publish,
    // Let a stop request made through this listener finish its own response.
    unlisten() {
      publish();
      if (server.listening) server.close();
    },
    current: () => current.getStore(),
    origin: () => origin,
    async listen(port: number) {
      if (!server.listening) await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      const bound = server.address();
      if (!bound || typeof bound === 'string') throw new Error('未能启动网关');
      return 'http://127.0.0.1:' + bound.port;
    },
    async close() {
      publish();
      if (server.listening) await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      devices.flush();
    },
  };
}
