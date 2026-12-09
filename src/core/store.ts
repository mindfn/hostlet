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
  let lock: DatabaseSync | undefined;
  return {
    name: 'store',
    core: true,
    start(ctx) {
      // One host per home, however it was started (a port, a socket, a desktop shell): an exclusive SQLite lock held
      // for the life of the process. The system releases it when the process ends, even when it is killed.
      lock = new DatabaseSync(home.path('host.lock'));
      try {
        lock.exec('PRAGMA journal_mode = OFF; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
      } catch (error) {
        lock.close();
        lock = undefined;
        throw new Error(`another hostlet is already running on ${home.root} / ${home.root} 上已有一个 hostlet 在运行`, { cause: error });
      }
      db = new DatabaseSync(file);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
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
      lock?.close();
      lock = undefined;
    },
  };
}
