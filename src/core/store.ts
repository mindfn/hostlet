import { DatabaseSync } from 'node:sqlite';
import type { Plugin } from '../runtime/runtime.ts';
import type { Home } from './home.ts';
import { log } from './util.ts';

export interface Store {
  /** The one embedded database. Each module creates and reads only its own tables. */
  db: DatabaseSync;
  /** Run `fn` in a transaction. */
  tx<T>(fn: () => T): T;
}

const normalizeIndex = (sql: string) => sql.replace(/\bIF NOT EXISTS\b/i, '').replace(/\s+/g, ' ').trim();

/** Bring one index to its declared shape: create it, or rebuild it in place when the database holds another definition. */
export function ensureIndex({ db, tx }: Store, ddl: string): void {
  const wanted = normalizeIndex(ddl), name = /^CREATE INDEX (\w+) /.exec(wanted)?.[1];
  if (!name) throw new Error(`not an index definition: ${ddl}`);
  const current = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as { sql: string } | undefined;
  if (current && normalizeIndex(current.sql) === wanted) return;
  tx(() => db.exec(`DROP INDEX IF EXISTS ${name}; ${wanted}`));
}

declare module '../runtime/runtime.ts' {
  interface Services {
    store: Store;
  }
}

export function storePlugin(home: Home, file = home.path('hostlet.db')): Plugin {
  let db: DatabaseSync | undefined;
  return {
    name: 'store',
    core: true,
    start(ctx) {
      db = new DatabaseSync(file);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      const opened = db;
      ctx.provide('store', {
        db: opened,
        tx(fn) {
          return ctx.runtime.span('sqlite.transaction', { database: 'host' }, () => {
            opened.exec('BEGIN');
            try {
              const result = fn();
              opened.exec('COMMIT');
              return result;
            } catch (error) {
              opened.exec('ROLLBACK');
              throw error;
            }
          });
        },
      });
    },
    stop() {
      const opened = db;
      db = undefined;
      if (!opened) return;
      try {
        // Flush the host database after all other plugins have stopped writing.
        opened.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch (error) {
        log('store', 'WAL checkpoint failed', error);
        process.exitCode = 1;
      } finally {
        opened.close();
      }
    },
  };
}
