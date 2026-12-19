import type { ServerResponse } from 'node:http';
import type { Disposer, Events, Plugin } from '../runtime/runtime.ts';
import { newId } from './util.ts';

/** Forwards console updates as server-sent events. */
const FORWARDED: (keyof Events & string)[] = [
  'topic.updated', 'topic.purged', 'members.changed', 'config.changed', 'plugin.changed', 'plugin.job.changed', 'address.changed',
];

/**
 * What a collection sends: the same items its query returns, never a separate event shape.
 * `replace` is the whole list, `upsert` adds or updates items by key, `remove` drops keys.
 */
export type CollectionChange<T> = ({ op: 'replace'; items: T[] } | { op: 'upsert'; items: T[] } | { op: 'remove'; ids: string[] }) & {
  /** For a query asked within a scope (a topic's participants): which one. A page holding another scope ignores it. */
  scope?: string;
};

/**
 * A list the console reads once and then keeps in step from pushes. `list` is the query result: the HTTP route returns
 * `collection.list()`, and every push carries items of that same type, so the pushed data is the query data.
 */
export interface Collection<T> {
  readonly name: string;
  list(): T[];
  /** The whole list changed (or is small enough to resend): push `list()`. */
  replace(client?: string): void;
  upsert(items: T[]): void;
  remove(ids: string[]): void;
}

/**
 * A collection whose query is asked within a scope, such as one topic's participants: `list(scope)` is what the query
 * returns there, and each push names the scope it belongs to.
 */
export interface ScopedCollection<T> {
  readonly name: string;
  list(scope: string): T[] | Promise<T[]>;
  /**
   * Push the scope's whole list (a short list, or one whose order follows its contents). To everyone, an older read
   * that returns after a newer one is dropped, and a list equal to the one last sent there is not sent again.
   */
  replace(scope: string, client?: string): Promise<void>;
  upsert(scope: string, items: T[]): void;
  remove(scope: string, ids: string[]): void;
}

/** Plugins name the events of their own that the console should hear about. */
export interface Push {
  /** Register a pushed collection: the event is `name`, its data a CollectionChange of `list()` items. */
  collection<T>(name: string, spec: { list: () => T[] }): Collection<T>;
  /** Register a collection read per scope: the event is `name`, its data a CollectionChange that names the scope. */
  scoped<T>(name: string, spec: { list: (scope: string) => T[] | Promise<T[]> }): ScopedCollection<T>;
  /** Send to all consoles, or to one connection identified by push.connected. */
  send(event: string, payload: unknown, client?: string): void;
  forward(event: keyof Events & string): Disposer;
  connect(res: ServerResponse): void;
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

/** How many scopes a scoped collection remembers what it last sent for. */
const SCOPES_KEPT = 500;

export const pushPlugin: Plugin = {
  name: 'push',
  core: true,
  start(ctx) {
    const clients = new Map<string, { res: ServerResponse; held: Map<string, Disposer> }>();
    // A transport can end an event stream before Node delivers its close event.
    const write = (res: ServerResponse | undefined, frame: string) => {
      if (res && !res.writableEnded && !res.destroyed) res.write(frame);
    };
    const send = (name: string, payload: unknown, client?: string) => {
      if (!clients.size) return;
      const frame = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
      if (client !== undefined) {
        write(clients.get(client)?.res, frame);
        return;
      }
      for (const { res } of clients.values()) write(res, frame);
    };
    for (const name of FORWARDED) {
      ctx.on(name, (payload) => send(name, payload));
      ctx.note(name, { title: '把这件事推给控制台，页面跟着更新（不往成员的上下文里加东西）' });
    }
    const push: Push = {
      send,
      collection(name, spec) {
        const change = <T>(data: CollectionChange<T>, client?: string) => push.send(name, data, client);
        return {
          name,
          list: spec.list,
          replace: (client) => change({ op: 'replace', items: spec.list() }, client),
          upsert: (items) => { if (items.length) change({ op: 'upsert', items }); },
          remove: (ids) => { if (ids.length) change({ op: 'remove', ids }); },
        };
      },
      scoped(name, spec) {
        const change = <T>(data: CollectionChange<T>, client?: string) => push.send(name, data, client);
        /* Per scope: the latest whole list being read for everyone (an older read that returns later is dropped), and
           what was last sent to everyone (the same list is not sent again). Kept for the most recent scopes only. */
        const reading = new Map<string, number>();
        const sent = new Map<string, string>();
        let readSeq = 0;
        const remember = (scope: string, json: string | undefined) => {
          sent.delete(scope);
          if (json === undefined) return;
          sent.set(scope, json);
          if (sent.size > SCOPES_KEPT) sent.delete(sent.keys().next().value!);
        };
        return {
          name,
          list: spec.list,
          async replace(scope, client) {
            if (client !== undefined) return change({ op: 'replace', scope, items: await spec.list(scope) }, client);
            const mine = ++readSeq;
            reading.set(scope, mine);
            let items;
            try {
              items = await spec.list(scope);
            } catch (error) {
              if (reading.get(scope) === mine) reading.delete(scope);
              throw error;
            }
            if (reading.get(scope) !== mine) return;   /* a newer read for this scope is on its way */
            reading.delete(scope);
            const json = JSON.stringify(items);
            if (sent.get(scope) === json) return;
            remember(scope, json);
            change({ op: 'replace', scope, items });
          },
          upsert: (scope, items) => { if (items.length) { remember(scope, undefined); change({ op: 'upsert', scope, items }); } },
          remove: (scope, ids) => { if (ids.length) { remember(scope, undefined); change({ op: 'remove', scope, ids }); } },
        };
      },
      forward: (event) => ctx.runtime._listen(event, (payload) => push.send(event, payload)),
      connect(res) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const id = newId('sse'), held = new Map<string, Disposer>();
        clients.set(id, { res, held });
        res.once('close', () => {
          clients.delete(id);
          for (const release of held.values()) release();
        });
        res.write(': connected\n\n');
        send('push.connected', { id }, id);
        ctx.runtime.emit('push.connected', { id });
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
    const beat = setInterval(() => clients.forEach(({ res }) => write(res, ': beat\n\n')), 25_000);
    beat.unref();
    ctx.effect(() => {
      clearInterval(beat);
      clients.forEach(({ res }) => res.end());
    });
  },
};
