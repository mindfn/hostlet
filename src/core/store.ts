import { DatabaseSync } from 'node:sqlite';
import type { Plugin } from '../runtime/runtime.ts';
import type { Home } from './home.ts';

export interface Store {
  /** The one embedded database. Each module creates and reads only its own tables. */
  db: DatabaseSync;
  /** Run `fn` in a transaction. */
  tx<T>(fn: () => T): T;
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
      db?.close();
    },
  };
}
