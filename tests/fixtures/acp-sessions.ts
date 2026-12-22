import { DatabaseSync } from 'node:sqlite';

export interface KeptSession {
  cwd: string;
  title?: string;
  updatedAt: string;
  heard: string[];
  held?: number | null; // null means the holder's PID is unknown
  loadError?: string;
  reopened?: 'session/load' | 'session/resume'; // how the last client process reopened it
  system?: string; // the system prompt text given with session/new
  reopenedSystem?: string; // the system prompt text the last session/load added for its process, unless the same as `system`
}

/** The fake client and its test process can read and commit independently, including on Windows. */
export function sessionStore(file: string) {
  function usingDb<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(file, { timeout: 5_000 });
    try { return run(db); } finally { db.close(); }
  }
  usingDb(db => db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, value TEXT NOT NULL)'));
  return {
    read(): Record<string, KeptSession> {
      return usingDb(db => {
        const rows = db.prepare('SELECT id, value FROM sessions').all();
        return Object.fromEntries(rows.map(row => [row.id, JSON.parse(row.value as string) as KeptSession]));
      });
    },
    set(id: string, value: KeptSession) {
      usingDb(db => db.prepare('INSERT OR REPLACE INTO sessions (id, value) VALUES (?, ?)').run(id, JSON.stringify(value)));
    },
    remove(id: string) {
      usingDb(db => db.prepare('DELETE FROM sessions WHERE id = ?').run(id));
    },
  };
}
