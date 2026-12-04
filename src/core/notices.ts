import type { Plugin } from '../runtime/runtime.ts';
import type { Home } from './home.ts';
import type { LText } from './i18n.ts';
import { object } from './ops.ts';
import type { Sender } from './types.ts';
import { newId, readJson, writeJson } from './util.ts';

interface NoticeActionLabel {
  label: string;
  labelI18n?: LText;
}

export type NoticeField = { name: string; label: string; labelI18n?: LText } & (
  { options: { value: string; label: string }[]; check?: never } | { check: true; options?: never });

export type NoticeAction = NoticeActionLabel & ({
  open: string;
  method?: never;
  path?: never;
  body?: never;
  danger?: never;
  confirm?: never;
} | {
  open?: never;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  danger?: boolean;
  confirm?: { title: string; titleI18n?: LText; text: string; textI18n?: LText; ok?: string; okI18n?: LText; fields?: NoticeField[] };
});

/**
 * Something the host or a plugin tells the owner, outside any topic: a plugin was updated, an install ended, a
 * client has a new version. A notice can be cleared by hand. The console can also clear an informational notice
 * after opening its destination. Whoever sent it may give it a key and take it back by that key.
 */
export interface Notice {
  id: string;
  from: Sender;
  text: string;
  /** Structured localizable form of `text` so historical notices re-render immediately when switching language. */
  i18n?: LText;
  /**
   * Where acting on it happens, as an address. Everything that can be referred to has one, the same that is in the
   * console's address bar: `chat-<topic>`, `chat-<topic>/<message>`, `plugins/<name>`, `skills/<name>`, `mcp/<name>`,
   * a page (`memory`, `members`, `keys` …). A web address (http…) is somewhere else.
   */
  open?: string;
  actions?: NoticeAction[];
  key?: string;
  at: number;
}

export interface Notices {
  /** With a key, replaces the notice that has that key, keeping its id. */
  add(input: Omit<Notice, 'id' | 'at'>): Notice;
  list(): Notice[];
  /** With an observed timestamp, clears only the version that was shown. */
  remove(id: string, at?: number): void;
  removeKey(key: string): void;
  clear(): void;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    notices: Notices;
  }
  interface Events {
    /** Notices dismissed by the owner through remove or clear (not withdrawn by their producer via removeKey). */
    'notice.dismissed': { notices: readonly Notice[] };
  }
}

export function noticesPlugin(home: Home): Plugin {
  return {
    name: 'notices',
    core: true,
    needs: ['push', 'entry'],
    start(ctx) {
      const file = home.path('plugins', 'notices', 'notices.json');
      let all = readJson<Notice[]>(file, []);
      const write = (next: Notice[]) => {
        all = next;
        writeJson(file, all);
        ctx.get('push').send('notices.changed', {});
      };
    const notices: Notices = {
      add(input) {
        const previous = input.key ? all.find((n) => n.key === input.key) : undefined;
        const notice: Notice = { ...input, id: previous?.id ?? newId('ntc'), at: Math.max(Date.now(), (previous?.at ?? 0) + 1) };
        write([...all.filter((n) => !input.key || n.key !== input.key), notice]);
        return notice;
      },
      list: () => all,
      remove(id, at) {
        const removed = all.filter((notice) => notice.id === id && (at === undefined || notice.at === at));
        if (!removed.length) return;
        write(all.filter((notice) => !removed.includes(notice)));
        ctx.runtime.emit('notice.dismissed', { notices: removed });
      },
      removeKey(key) {
        if (all.some((n) => n.key === key)) write(all.filter((n) => n.key !== key));
      },
      clear() {
        if (!all.length) return;
        const removed = all;
        write([]);
        ctx.runtime.emit('notice.dismissed', { notices: removed });
      },
    };
    ctx.provide('notices', notices);

    const entry = ctx.get('entry');
    ctx.effect(entry.op({ name: 'channel.notices', about: '查看宿主的通知。', http: ['GET', '/api/notices'], agent: true, run: () => notices.list() }));
    ctx.effect(entry.op({
      name: 'channel.notice_remove', about: '按编号清掉一条通知。带 at 时仅清掉当时看到的版本。',
      input: object({ id: { type: 'string', description: '通知编号' }, at: { type: 'integer', description: '看到的通知时间戳' } }, ['id']),
      http: ['DELETE', '/api/notices/:id'], run: ({ id, at }) => notices.remove(id, at),
    }));
    ctx.effect(entry.op({ name: 'channel.notices_clear', about: '清掉全部通知。', http: ['DELETE', '/api/notices'], run: () => notices.clear() }));
    },
  };
}
