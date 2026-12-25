import type { ServerResponse } from 'node:http';
import type { Disposer, Events, Plugin, PluginScope } from '../runtime/runtime.ts';
import { elsewhere } from './address.ts';
import { errorText, log, newId } from './util.ts';

/**
 * What a collection sends: the same items its query returns, never a separate event shape.
 * `replace` is the whole list, `upsert` adds or updates items by key, `remove` drops keys. Of a topic kept elsewhere it
 * is only known that something changed (`Push.stale`): `{ op: 'stale', topic }`, and the page reads again what it shows of it.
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
  /**
   * Something the list is built from may have changed: at the end of this tick, read `list()` again and send only the
   * difference from what was last sent (changed or new items as `upsert`, missing keys as `remove`; nothing if equal).
   * Calls within one tick read once. The caller never works out which items a change touched. Needs `spec.key`.
   * A sync still queued when the plugin that made the collection stops or reloads reads and sends nothing.
   */
  sync(): void;
}

/**
 * What a collection is built on. `key` names an item (the id `remove` sends) and enables `sync`. A collection nobody
 * takes (see Push.wants) is not read: it sends the whole list again when someone does.
 */
export interface CollectionSpec<T> {
  list: () => T[];
  key?: (item: T) => string;
  /**
   * After `sync` sends a difference: the items it upserted, and the items (as last sent) it removed. A collection with
   * it is read on every sync, taken or not, so that what follows from a change keeps happening.
   */
  synced?: (diff: { upserted: T[]; removed: T[] }) => void;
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
  /**
   * Something the lists are built from may have changed in every scope (a member, a setting): at the end of this
   * tick, push again each scope it last sent a whole list for; one that has not changed is not sent. With `only`,
   * just the scopes it accepts (the folders of one topic); calls within one tick add up.
   */
  sync(only?: (scope: string) => boolean): void;
  /** The query answered over HTTP to a console: the list it now holds counts as sent there, so `sync` keeps it in step. */
  read(scope: string): Promise<T[]>;
}

/** How a scoped collection is read. */
export interface ScopedSpec<T> {
  list: (scope: string) => T[] | Promise<T[]>;
  /**
   * Whose what it lists is: as the plugin declares, unless it says so itself. For a topic kept elsewhere, a list of what
   * is a `topic`'s is not read or sent from here: the plugin that answers for the topic sends it (`send`, with the topic).
   */
  scope?: PluginScope;
  /** `false`: sent to every connection that takes the event, also when it does not look at the topic. For what is small and seldom changes. */
  byTopic?: boolean;
}

/**
 * A query as the scope its view is pushed under: its parameters in key order, empty ones left out. A console that
 * holds the view (a plugin's declared request marked `pushed`, or `ui.resource` with `scoped`) keys it the same way.
 */
export function queryScope(args: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(args).sort()) {
    const value = args[key];
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

/**
 * What a push is about, for connections that said what they look at (`subscribe`): the topic it belongs to. A
 * connection that does not look at the topic gets `light` instead when given (what its side column needs), else
 * nothing. A connection that never subscribed gets every push whole.
 */
export interface PushAbout {
  topic?: string;
  light?: unknown;
}

/**
 * What a connection takes: the events its page listens to, and the topics open on it. A push whose event is not
 * listed is not sent there, apart from `push.connected` (how a connection learns its id). Replaces the last.
 */
export interface Subscription {
  topics: string[];
  events: string[];
}

/**
 * The topic a scope belongs to: the scope itself when it is a topic id, or a query's `topicId` / `id` / `topic` when that
 * is one. A scope with no topic (a global list, '') belongs to none: every connection that takes the event gets it.
 */
export function scopeTopic(scope: string): string | undefined {
  const params = new URLSearchParams(scope), named = scope.includes('=') ? ['topicId', 'id', 'topic'].map((key) => params.get(key) ?? '') : [scope];
  return named.find((id) => id.startsWith('top_') || elsewhere(id)?.topicId === id);
}

/** Plugins name the events of their own that the console should hear about. */
export interface Push {
  /** Register a pushed collection: the event is `name`, its data a CollectionChange of `list()` items. */
  collection<T>(name: string, spec: CollectionSpec<T>): Collection<T>;
  /** Register a collection read per scope: the event is `name`, its data a CollectionChange that names the scope. */
  scoped<T>(name: string, spec: ScopedSpec<T>): ScopedCollection<T>;
  /** Send to all consoles, or to one connection identified by push.connected. `about` narrows it (see PushAbout). */
  send(event: string, payload: unknown, client?: string, about?: PushAbout): void;
  /** A connection says what it takes; false when it is not connected. */
  subscribe(client: string, subscription: Subscription): boolean;
  /**
   * Whether some connection may take the event (about the topic, when given): false only when every connection has
   * subscribed and none of them both lists the event and looks at the topic. No connection at all counts as may:
   * tests and tools listen without one.
   */
  wants(event: string, topic?: string): boolean;
  forward(event: keyof Events & string): Disposer;
  /** What this plugin keeps in a topic of another host has changed there. For whoever answers for that topic to say. */
  stale(plugin: string, topicId: string): void;
  /** A new connection; `subscription` is what it takes from the start, else it gets everything until it subscribes. */
  connect(res: ServerResponse, subscription?: Subscription): void;
  /** Associate work with a live browser connection. Replacing it or disconnecting releases it. */
  follow(client: string, key: string, acquire?: () => Disposer): boolean;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    push: Push;
  }
  interface Events {
    'push.connected': { id: string };
    /** What a plugin pushes may read differently now, on this topic when it is known which. For who shows it on another host: `push` looks at the consoles of this one alone. */
    'push.changed': { plugin: string; topicId?: string };
  }
}

/** How many scopes a scoped collection remembers what it last sent for. */
const SCOPES_KEPT = 500;

export const pushPlugin: Plugin = {
  name: 'push',
  core: true,
  start(ctx) {
    type Sub = { topics: Set<string>; events: Set<string> };
    type Client = { res: ServerResponse; held: Map<string, Disposer>; sub?: Sub };
    const subOf = ({ topics, events }: Subscription): Sub => ({ topics: new Set(topics), events: new Set(events) });
    const clients = new Map<string, Client>();
    const lists = new Map<string, Set<string>>();   /* what each plugin pushes, by the name of the plugin */
    // A transport can end an event stream before Node delivers its close event.
    const write = (res: ServerResponse | undefined, frame: string) => {
      if (res && !res.writableEnded && !res.destroyed) res.write(frame);
    };
    const frameOf = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
    /* Which form a connection gets: the whole push, its light form, or none. */
    const formFor = (one: Client, name: string, about?: PushAbout): 'whole' | 'light' | 'none' => {
      if (!one.sub || name === 'push.connected') return 'whole';
      if (!one.sub.events.has(name)) return 'none';
      if (about?.topic !== undefined && !one.sub.topics.has(about.topic)) return about.light === undefined ? 'none' : 'light';
      return 'whole';
    };
    const send = (name: string, payload: unknown, client?: string, about?: PushAbout) => {
      if (!clients.size) return;
      let whole: string | undefined, light: string | undefined;
      const deliver = (one: Client | undefined) => {
        if (!one) return;
        const form = formFor(one, name, about);
        if (form === 'whole') write(one.res, whole ??= frameOf(name, payload));
        else if (form === 'light') write(one.res, light ??= frameOf(name, about!.light));
      };
      if (client !== undefined) deliver(clients.get(client));
      else for (const one of clients.values()) deliver(one);
    };
    const wants = (event: string, topic?: string) => {
      if (!clients.size) return true;
      for (const { sub } of clients.values()) {
        if (!sub || (sub.events.has(event) && (topic === undefined || sub.topics.has(topic)))) return true;
      }
      return false;
    };
    let active = true;
    const push: Push & {
      collection<T>(name: string, spec: CollectionSpec<T>, live?: () => boolean): Collection<T>;
      scoped<T>(name: string, spec: ScopedSpec<T>, live?: () => boolean): ScopedCollection<T>;
    } = {
      send,
      wants,
      subscribe(client, subscription) {
        const one = clients.get(client);
        if (!one) return false;
        one.sub = subOf(subscription);
        return true;
      },
      collection<T>(name: string, spec: CollectionSpec<T>, live: () => boolean = () => active): Collection<T> {
        const change = (data: CollectionChange<T>, client?: string) => push.send(name, data, client);
        /* Nobody takes it: not read, and what was last sent is forgotten, so the next one taken is the whole list. */
        const untaken = () => !spec.synced && !wants(name);
        const { key } = spec;
        /* With a key: what every console was last sent, by key. Unknown until the first whole list goes out. */
        let sent: Map<string, { json: string; item: T }> | undefined;
        const snapshot = (items: T[]) => new Map(items.map((item) => [key!(item), { json: JSON.stringify(item), item }] as const));
        let queued = false;
        const flush = () => {
          queued = false;
          if (!live()) return;
          if (untaken()) { sent = undefined; return; }
          let items: T[];
          try {
            items = spec.list();
          } catch (error) {
            log('push', `${name} 同步失败`, errorText(error));
            return;
          }
          const next = snapshot(items);
          if (!sent) {
            sent = next;
            change({ op: 'replace', items });
            spec.synced?.({ upserted: items, removed: [] });
            return;
          }
          const removed = [...sent].filter(([k]) => !next.has(k));
          const upserted = [...next].filter(([k, row]) => sent!.get(k)?.json !== row.json).map(([, row]) => row.item);
          sent = next;
          if (removed.length) change({ op: 'remove', ids: removed.map(([k]) => k) });
          if (upserted.length) change({ op: 'upsert', items: upserted });
          if (removed.length || upserted.length) spec.synced?.({ upserted, removed: removed.map(([, row]) => row.item) });
        };
        return {
          name,
          list: spec.list,
          replace: (client) => {
            if (client === undefined && untaken()) { sent = undefined; return; }
            const items = spec.list();
            if (key && client === undefined) sent = snapshot(items);
            change({ op: 'replace', items }, client);
          },
          upsert: (items) => {
            if (!items.length) return;
            if (key && sent) for (const item of items) sent.set(key(item), { json: JSON.stringify(item), item });
            change({ op: 'upsert', items });
          },
          remove: (ids) => {
            if (!ids.length) return;
            if (sent) for (const id of ids) sent.delete(id);
            change({ op: 'remove', ids });
          },
          sync: () => {
            if (!key) throw new Error(`集合 ${name} 没有 key，不能 sync`);
            if (queued) return;
            queued = true;
            queueMicrotask(flush);
          },
        };
      },
      scoped<T>(name: string, spec: ScopedSpec<T>, live: () => boolean = () => active): ScopedCollection<T> {
        const away = (scope: string) => spec.scope === 'topic' && !!elsewhere(scopeTopic(scope) ?? '');
        const lookedAt = (scope: string) => (spec.byTopic === false ? undefined : scopeTopic(scope));
        const change = <T>(data: CollectionChange<T>, client?: string) => {
          const topic = data.scope === undefined ? undefined : lookedAt(data.scope);
          push.send(name, data, client, topic === undefined ? undefined : { topic });
        };
        /* A scope nobody takes (the event, or the topic it belongs to) is not read again for everyone; its next read
           (when one opens it) is sent. */
        const untaken = (scope: string) => !wants(name, lookedAt(scope));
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
        /* The scopes asked to sync this tick: undefined when none is queued, null for every scope. */
        let syncing: ((scope: string) => boolean)[] | null | undefined;
        const collection: ScopedCollection<T> = {
          name,
          list: spec.list,
          async replace(scope, client) {
            if (away(scope)) return;
            if (client !== undefined) {
              const items = await spec.list(scope);
              if (live()) change({ op: 'replace', scope, items }, client);
              return;
            }
            if (untaken(scope)) { reading.delete(scope); remember(scope, undefined); return; }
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
            if (!live()) return;   /* the plugin stopped while the list was read */
            const json = JSON.stringify(items);
            if (sent.get(scope) === json) return;
            remember(scope, json);
            change({ op: 'replace', scope, items });
          },
          upsert: (scope, items) => { if (items.length && !away(scope)) { remember(scope, undefined); change({ op: 'upsert', scope, items }); } },
          remove: (scope, ids) => { if (ids.length && !away(scope)) { remember(scope, undefined); change({ op: 'remove', scope, ids }); } },
          async read(scope) {
            const items = await spec.list(scope);
            if (live() && !reading.has(scope) && !untaken(scope)) remember(scope, JSON.stringify(items));
            return items;
          },
          sync(only) {
            const queued = syncing !== undefined;
            syncing = only && syncing !== null ? [...(syncing ?? []), only] : null;
            if (queued) return;
            queueMicrotask(() => {
              const filters = syncing;
              syncing = undefined;
              if (!live()) return;
              for (const scope of [...sent.keys()]) {
                if (filters && !filters.some((accepts) => accepts(scope))) continue;
                collection.replace(scope).catch((error) => log('push', `${name} 同步失败：${scope}`, errorText(error)));
              }
            });
          },
        };
        return collection;
      },
      stale(plugin, topicId) {
        for (const name of lists.get(plugin) ?? []) push.send(name, { op: 'stale', topic: topicId });
      },
      forward: (event) => ctx.runtime._listen(event, (payload) => push.send(event, payload)),
      connect(res, subscription) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const id = newId('sse'), held = new Map<string, Disposer>();
        clients.set(id, { res, held, ...(subscription && { sub: subOf(subscription) }) });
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
    /* Each plugin's collections are tied to that plugin's run, and all of them to the host's. */
    ctx.provide('push', push, (caller) => {
      const live = () => active && caller.live();
      const changed = (scope = '') => {
        const topicId = scopeTopic(scope);
        ctx.runtime.emit('push.changed', { plugin: caller.name, ...(topicId && { topicId }) });
      };
      const names = lists.get(caller.name) ?? new Set<string>();
      lists.set(caller.name, names);
      return Object.assign(Object.create(push) as Push, {   /* the rest reads through to push */
        collection<T>(name: string, spec: CollectionSpec<T>): Collection<T> {
          const made = push.collection(name, spec, live);
          names.add(name);
          return {
            ...made,
            replace: (client) => { made.replace(client); if (client === undefined) changed(); },
            upsert: (items) => { made.upsert(items); if (items.length) changed(); },
            remove: (ids) => { made.remove(ids); if (ids.length) changed(); },
            sync: () => { made.sync(); changed(); },
          };
        },
        scoped<T>(name: string, spec: ScopedSpec<T>): ScopedCollection<T> {
          const made = push.scoped(name, { scope: caller.scope, ...spec }, live);
          names.add(name);
          return {
            ...made,
            async replace(scope, client) { await made.replace(scope, client); if (client === undefined) changed(scope); },
            upsert: (scope, items) => { made.upsert(scope, items); if (items.length) changed(scope); },
            remove: (scope, ids) => { made.remove(scope, ids); if (ids.length) changed(scope); },
            sync: (only) => { made.sync(only); changed(); },
          };
        },
      });
    });
    const beat = setInterval(() => clients.forEach(({ res }) => write(res, ': beat\n\n')), 25_000);
    beat.unref();
    ctx.effect(() => {
      active = false;
      clearInterval(beat);
      clients.forEach(({ res }) => res.end());
    });
  },
};
