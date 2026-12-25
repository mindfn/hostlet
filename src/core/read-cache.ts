/**
 * Reads are shared under keys the caller declares equivalent. By default only successes are cached. A producer
 * with a backoff policy can expose its last result and failure independently of an in-flight refresh.
 * Expiry and retry eligibility are checked on demand.
 */
export interface ReadCache {
  read<T>(key: string, fresh: boolean, producer: () => T | Promise<T>): Promise<T>;
  /** Start a fresh read that supersedes any in-flight read while keeping the previous snapshot until it settles. */
  refresh<T>(key: string, producer: () => T | Promise<T>): Promise<T>;
  peek<T>(key: string): { value?: T; updatedAt?: number; refreshing: boolean; failure?: { message: string; at: number; retryAt: number } };
  invalidate(matches: (key: string) => boolean): void;
  clear(): void;
  /** The keys held or being read, least recently used first. */
  keys(): string[];
}

interface Snapshot {
  success?: { value: unknown; at: number };
  failure?: { error: unknown; at: number; retryAt: number; delay: number };
}

const clone = <T>(value: T): T => structuredClone(value);
const cap = 128;

export function createReadCache({ ttlMs, staleWhileRevalidate = 0, backoff, onSettled }: {
  ttlMs: number;
  staleWhileRevalidate?: number;
  backoff?: { initialMs: number; maxMs: number };
  onSettled?: (key: string) => void;
}): ReadCache {
  const snapshots = new Map<string, Snapshot>();
  const flights = new Map<string, Promise<unknown>>();

  const store = (key: string, snapshot: Snapshot) => {
    snapshots.delete(key);
    snapshots.set(key, snapshot);
    while (snapshots.size > cap) snapshots.delete(snapshots.keys().next().value!);
  };

  const start = (key: string, producer: () => unknown): Promise<unknown> => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    // The completion value is already a snapshot. Every caller then receives another clone, so neither the
    // producer's object nor one caller's mutation can change what the cache or another caller sees.
    const flight: Promise<unknown> = promise.then((value) => {
      const snapshot = structuredClone(value);
      if (flights.get(key) === flight) store(key, { success: { value: snapshot, at: Date.now() } });
      return snapshot;
    }).catch((error: unknown) => {
      if (backoff && flights.get(key) === flight) {
        const previous = snapshots.get(key);
        const delay = previous?.failure ? Math.min(backoff.maxMs, previous.failure.delay * 2) : backoff.initialMs;
        const at = Date.now();
        store(key, { success: previous?.success, failure: { error, at, retryAt: at + delay, delay } });
      }
      throw error;
    }).finally(() => {
      if (flights.get(key) === flight) {
        flights.delete(key);
        onSettled?.(key);
      }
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
      const snapshot = snapshots.get(key);
      const at = Date.now();
      if (snapshot?.failure && at < snapshot.failure.retryAt) return Promise.reject(snapshot.failure.error);
      if (fresh) return join<T>(active ?? start(key, producer));
      if (snapshot) {
        // A hit is a use too: reinsertion makes the map's insertion order least-recently-used first.
        snapshots.delete(key);
        snapshots.set(key, snapshot);
        const success = snapshot.success;
        if (success && !snapshot.failure && at < success.at + ttlMs) return Promise.resolve(clone(success.value) as T);
        if (success && !snapshot.failure && at < success.at + ttlMs + staleWhileRevalidate) {
          if (!active) void start(key, producer).catch(() => {});
          return Promise.resolve(clone(success.value) as T);
        }
      }
      return join<T>(active ?? start(key, producer));
    },
    refresh<T>(key: string, producer: () => T | Promise<T>): Promise<T> {
      return join<T>(start(key, producer));
    },
    peek<T>(key: string) {
      const row = snapshots.get(key);
      const failure = row?.failure;
      return {
        ...(row?.success && { value: clone(row.success.value) as T, updatedAt: row.success.at }),
        refreshing: flights.has(key),
        ...(failure && { failure: { message: failure.error instanceof Error ? failure.error.message : String(failure.error), at: failure.at, retryAt: failure.retryAt } }),
      };
    },
    invalidate(matches) {
      for (const key of snapshots.keys()) if (matches(key)) snapshots.delete(key);
      for (const key of flights.keys()) if (matches(key)) flights.delete(key);
    },
    keys() {
      return [...new Set([...snapshots.keys(), ...flights.keys()])];
    },
    clear() {
      snapshots.clear();
      // Detach in-flight reads: their existing callers still receive their own outcome, but completion must not
      // resurrect a pre-invalidation value or delete the replacement started after this clear.
      flights.clear();
    },
  };
}
