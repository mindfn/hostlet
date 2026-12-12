import type { ServerResponse } from 'node:http';
import type { Disposer, Events, Plugin } from '../runtime/runtime.ts';
import { newId } from './util.ts';

/** Forwards console updates as server-sent events. */
const FORWARDED: (keyof Events & string)[] = [
  'topic.updated', 'topic.purged', 'members.changed', 'config.changed', 'plugin.changed', 'address.changed',
];

/** Plugins name the events of their own that the console should hear about. */
export interface Push {
  /** Send to all consoles, or to one connection identified by push.connected. */
  send(event: string, payload: unknown, client?: string): void;
  forward(event: keyof Events & string): Disposer;
  connect(res: ServerResponse, deviceId?: string): void;
  disconnect(deviceId: string): void;
  /** Associate work with a live browser connection. Replacing it or disconnecting releases it. */
  follow(client: string, key: string, acquire?: () => Disposer): boolean;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    push: Push;
  }
  interface Events {
    'push.connected': { id: string };
  }
}

export const pushPlugin: Plugin = {
  name: 'push',
  core: true,
  start(ctx) {
    const clients = new Map<string, { res: ServerResponse; deviceId?: string; held: Map<string, Disposer> }>();
    const send = (name: string, payload: unknown, client?: string) => {
      if (!clients.size) return;
      const frame = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
      if (client !== undefined) {
        clients.get(client)?.res.write(frame);
        return;
      }
      for (const { res } of clients.values()) res.write(frame);
    };
    for (const name of FORWARDED) {
      ctx.on(name, (payload) => send(name, payload));
      ctx.note(name, { title: '把这件事推给控制台，页面跟着更新（不往成员的上下文里加东西）' });
    }
    const push: Push = {
      send,
      forward: (event) => ctx.runtime._listen(event, (payload) => push.send(event, payload)),
      connect(res, deviceId) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const id = newId('sse'), held = new Map<string, Disposer>();
        clients.set(id, { res, deviceId, held });
        res.once('close', () => {
          clients.delete(id);
          for (const release of held.values()) release();
        });
        res.write(': connected\n\n');
        send('push.connected', { id }, id);
        ctx.runtime.emit('push.connected', { id });
      },
      disconnect(deviceId) {
        for (const [id, client] of clients) {
          if (client.deviceId !== deviceId) continue;
          clients.delete(id);
          client.res.end();
        }
      },
      follow(client, key, acquire) {
        const held = clients.get(client)?.held;
        if (!held) return false;
        const release = acquire?.();
        held.get(key)?.();
        if (release) held.set(key, release);
        else held.delete(key);
        return true;
      },
    };
    ctx.provide('push', push);
    const beat = setInterval(() => clients.forEach(({ res }) => res.write(': beat\n\n')), 25_000);
    beat.unref();
    ctx.effect(() => {
      clearInterval(beat);
      clients.forEach(({ res }) => res.end());
    });
  },
};
