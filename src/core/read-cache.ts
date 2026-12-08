/**
 * Successful reads of one operation registration, shared only under keys the operation itself declares equivalent.
 * There are no timers: age is judged when a read arrives, and invalidation is an explicit event.
 */
export interface ReadCache {
  read<T>(key: string, fresh: boolean, producer: () => T | Promise<T>): Promise<T>;
  clear(): void;
}

interface Snapshot {
  value: unknown;
  freshUntil: number;
  staleUntil: number;
}

const clone = <T>(value: T): T => structuredClone(value);
const cap = 128;

export function createReadCache({ ttlMs, staleWhileRevalidate = 0 }: {
  ttlMs: number;
  staleWhileRevalidate?: number;
}): ReadCache {
  const snapshots = new Map<string, Snapshot>();
  const flights = new Map<string, Promise<unknown>>();

  const store = (key: string, value: unknown, completedAt: number) => {
    snapshots.delete(key);
    snapshots.set(key, { value, freshUntil: completedAt + ttlMs, staleUntil: completedAt + ttlMs + staleWhileRevalidate });
    while (snapshots.size > cap) snapshots.delete(snapshots.keys().next().value!);
  };

  const start = (key: string, producer: () => unknown): Promise<unknown> => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    // The completion value is already a snapshot. Every caller then receives another clone, so neither the
    // producer's object nor one caller's mutation can change what the cache or another caller sees.
    const flight: Promise<unknown> = promise.then((value) => {
      const snapshot = structuredClone(value);
      if (flights.get(key) === flight) store(key, snapshot, Date.now());
      return snapshot;
    }).finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
    flights.set(key, flight);
    try {
      resolve(producer());
    } catch (error) {
      reject(error);
    }
    return flight;
  };

  const join = <T>(flight: Promise<unknown>): Promise<T> => flight.then((value) => clone(value) as T);

  return {
    read<T>(key: string, fresh: boolean, producer: () => T | Promise<T>): Promise<T> {
      const active = flights.get(key);
      if (fresh) return join<T>(active ?? start(key, producer));

      const snapshot = snapshots.get(key);
      const at = Date.now();
      if (snapshot) {
        // A hit is a use too: reinsertion makes the map's insertion order least-recently-used first.
        snapshots.delete(key);
        snapshots.set(key, snapshot);
        if (at < snapshot.freshUntil) return Promise.resolve(clone(snapshot.value) as T);
        if (at < snapshot.staleUntil) {
          if (!active) void start(key, producer).catch(() => {});
          return Promise.resolve(clone(snapshot.value) as T);
        }
      }
      return join<T>(active ?? start(key, producer));
    },
    clear() {
      snapshots.clear();
      // Detach in-flight reads: their existing callers still receive their own outcome, but completion must not
      // resurrect a pre-invalidation value or delete the replacement started after this clear.
      flights.clear();
    },
  };
}
