import type { Plugin } from '../runtime/runtime.ts';
import { ArgsError, HttpError } from './entry.ts';
import type { Home } from './home.ts';
import type { LText } from './i18n.ts';
import { object } from './ops.ts';
import type { Sender } from './types.ts';
import { errorText, log, newId, readJson, writeJson } from './util.ts';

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

export interface NoticeGroup {
  key: string;
  title: string;
  titleI18n?: LText;
  /**
   * Actions for the whole group, shown on the folded group row when 2+ notices share `group.key`. The inbox reads
   * them from the newest notice that carries them. A lone notice shows only `actions`.
   */
  actions?: NoticeAction[];
}

const LEGACY_NOTICE_GROUPS: Record<string, Pick<NoticeGroup, 'title' | 'titleI18n'>> = {
  'client-update': { title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' } },
  'client-setup': { title: '客户端安装与升级', titleI18n: { key: 'host.notice.groups.clientSetup' } },
  'plugin-update': { title: '插件更新', titleI18n: { key: 'host.notice.groups.pluginUpdate' } },
  'plugin.failed': { title: '插件启动失败', titleI18n: { key: 'host.notice.groups.pluginFailed' } },
};

export function noticeGroupFromLegacyKey(key: string, memberNames = new Map<string, string>()): Omit<NoticeGroup, 'actions'> {
  const known = LEGACY_NOTICE_GROUPS[key];
  if (known) return { key, ...known };
  if (key.startsWith('member-health:')) {
    const member = memberNames.get(key.slice('member-health:'.length)) ?? key.slice('member-health:'.length);
    return { key, title: `${member} · 回复失败`, titleI18n: { key: 'member-health.groupTitle', args: { member } } };
  }
  return { key, title: key };
}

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
  /** Optional structured grouping metadata so the inbox automatically folds notices sharing `group.key`. */
  group?: NoticeGroup;
  at: number;
}

export type NoticeMuteScope = 'category' | 'item';

export interface NoticeMute {
  id: string;
  /** Exact notice key (no trailing `:`), or category namespace prefix ending in `:`. */
  key: string;
  scope: NoticeMuteScope;
  from: Sender;
  label: string;
  i18n?: LText;
  at: number;
}

export function noticeMuteCategory(key: string): string | undefined {
  const cut = key.lastIndexOf(':');
  return cut > 0 && cut < key.length - 1 ? key.slice(0, cut + 1) : undefined;
}

export function noticeKeyMatchesMute(noticeKey: string, ruleKey: string): boolean {
  return ruleKey.endsWith(':')
    ? noticeMuteCategory(noticeKey) === ruleKey || noticeKey === ruleKey
    : noticeKey === ruleKey;
}

function muteLabel(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
}

export interface Notices {
  /**
   * With a key, replaces the notice that has that key, keeping its id. The time is also the version a removal can
   * name, so it moves with every change, except when a notice with its own `actions` only refreshes its actions:
   * what it says (`text`, `i18n`, `open`) stays, so it keeps its time and place. Muted keys are dropped silently.
   */
  add(input: Omit<Notice, 'id' | 'at'>): Notice;
  list(): Notice[];
  /** With an observed timestamp, clears only the version that was shown. */
  remove(id: string, at?: number): void;
  removeKey(key: string): void;
  /** Clear all notices, or only notices belonging to the specified `group` key. */
  clear(group?: string): void;
  muted(): NoticeMute[];
  /** Whether the owner's mutes would drop a notice with this key, so a sender can tell what the owner sees. */
  hides(key: string): boolean;
  /** Mute a currently open keyed notice by its category prefix (default) or exact key. */
  mute(id: string, scope?: NoticeMuteScope): NoticeMute;
  unmute(id: string): void;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    notices: Notices;
  }
  interface Events {
    /** Notices dismissed by the owner through remove, clear, or mute (not withdrawn by their producer via removeKey). */
    'notice.dismissed': { notices: readonly Notice[] };
  }
}

export function noticesPlugin(home: Home): Plugin {
  return {
    name: 'notices',
    core: true,
    start(ctx) {
      const file = home.path('plugins', 'notices', 'notices.json');
      const mutedFile = home.path('plugins', 'notices', 'muted.json');
      type StoredNotice = Notice & { group?: NoticeGroup | string; groupActions?: NoticeAction[] };
      const stored = readJson<StoredNotice[]>(file, []);
      let changed = false;
      let all = stored.map((notice) => {
        if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return notice as Notice;
        const hasLegacyGroup = typeof notice.group === 'string';
        const hasLegacyActions = Object.hasOwn(notice, 'groupActions');
        if (!hasLegacyGroup && !hasLegacyActions) return notice as Notice;
        const next = { ...notice } as StoredNotice;
        const groupActions = Array.isArray(notice.groupActions) ? notice.groupActions : undefined;
        if (hasLegacyActions) {
          delete next.groupActions;
          changed = true;
        }
        if (hasLegacyGroup) {
          next.group = {
            ...noticeGroupFromLegacyKey(notice.group as string),
            ...(groupActions?.length ? { actions: groupActions } : {}),
          };
          changed = true;
        } else if (groupActions?.length && next.group && typeof next.group === 'object' && !Array.isArray(next.group)
          && !next.group.actions?.length) {
          next.group = { ...next.group, actions: groupActions };
          changed = true;
        }
        return next as Notice;
      });
      if (changed) {
        try {
          writeJson(file, all);
        } catch (error) {
          log('notices', `归一化旧通知分组写回失败：${errorText(error)}`);
        }
      }
      let muted = readJson<NoticeMute[]>(mutedFile, []);
      const isMuted = (key?: string) => !!key && muted.some((rule) => noticeKeyMatchesMute(key, rule.key));
      /** One notice as the console reads it; the query and every push use this same shape. */
      const shown = (notice: Notice): Notice & { muteCategory?: string } => {
        const muteCategory = notice.key ? noticeMuteCategory(notice.key) : undefined;
        return muteCategory ? { ...notice, muteCategory } : notice;
      };
      const pushed = ctx.get('push').collection('notices', { list: () => all.map(shown) });
      const pushedMuted = ctx.get('push').collection('notices.muted', { list: () => muted });
      /** Store the list and push only what changed: notices that are new or replaced, and ids that are gone. */
      const write = (next: Notice[]) => {
        const before = new Map(all.map((n) => [n.id, n]));
        writeJson(file, next);
        all = next;
        const kept = new Set(all.map((n) => n.id));
        pushed.remove([...before.keys()].filter((id) => !kept.has(id)));
        pushed.upsert(all.filter((n) => before.get(n.id) !== n).map(shown));
      };
      const writeMuted = (next: NoticeMute[]) => {
        writeJson(mutedFile, next);
        muted = next;
        pushedMuted.replace();
      };
      const notices: Notices = {
        add(input) {
          if (isMuted(input.key)) return { ...input, id: newId('ntc'), at: Date.now() };
          const previous = input.key ? all.find((n) => n.key === input.key) : undefined;
          // Only a notice's own actions make it a task; the inbox clears one without them after it is opened.
          const actionable = (notice: Pick<Notice, 'actions'>) => !!notice.actions?.length;
          const refresh = previous && actionable(previous) && actionable(input) && previous.text === input.text
            && previous.open === input.open && JSON.stringify(previous.i18n) === JSON.stringify(input.i18n)
            && previous.group?.key === input.group?.key;
          if (refresh) {
            const notice: Notice = { ...input, id: previous.id, at: previous.at };
            write(all.map((n) => n === previous ? notice : n));
            return notice;
          }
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
        clear(group?: string) {
          const removed = group === undefined ? all : all.filter((notice) => notice.group?.key === group);
          if (!removed.length) return;
          write(group === undefined ? [] : all.filter((notice) => !removed.includes(notice)));
          ctx.runtime.emit('notice.dismissed', { notices: removed });
        },
        muted: () => muted,
        hides: (key) => isMuted(key),
        mute(id, scope = 'category') {
          const notice = all.find((n) => n.id === id);
          if (!notice) throw new HttpError(404, '找不到这条通知。');
          if (!notice.key) throw new ArgsError('这条通知没有标识，暂不支持屏蔽。');
          const category = noticeMuteCategory(notice.key);
          const resolvedScope: NoticeMuteScope = scope === 'item' || !category ? 'item' : 'category';
          const ruleKey = resolvedScope === 'category' ? category! : notice.key;
          let rule = muted.find((item) => item.key === ruleKey);
          if (!rule) {
            const useGroupLabel = resolvedScope === 'category' && !!notice.group?.title && ruleKey === `${notice.group.key}:`;
            const labelSource = useGroupLabel ? notice.group!.title : notice.text;
            const i18nSource = useGroupLabel ? notice.group!.titleI18n : notice.i18n;
            rule = {
              id: newId('nmt'),
              key: ruleKey,
              scope: resolvedScope,
              from: notice.from,
              label: muteLabel(labelSource),
              ...(i18nSource ? { i18n: i18nSource } : {}),
              at: Date.now(),
            };
            writeMuted([rule, ...muted]);
          }
          const removed = all.filter((n) => n.key !== undefined && noticeKeyMatchesMute(n.key, ruleKey));
          if (removed.length) {
            write(all.filter((n) => !removed.includes(n)));
            ctx.runtime.emit('notice.dismissed', { notices: removed });
          }
          return rule;
        },
        unmute(id) {
          const next = muted.filter((rule) => rule.id !== id);
          if (next.length === muted.length) return;
          writeMuted(next);
        },
      };
      ctx.provide('notices', notices);

      const entry = ctx.get('entry');
      ctx.effect(entry.op({
        name: 'channel.notices', about: '查看宿主的通知。', http: ['GET', '/api/notices'], agent: true,
        run: () => pushed.list(),
      }));
      ctx.effect(entry.op({ name: 'channel.notices_muted', about: '查看收件箱已屏蔽的通知规则。', http: ['GET', '/api/notices/muted'], agent: true, run: () => pushedMuted.list() }));
      ctx.effect(entry.op({
        name: 'channel.notice_mute', about: '按通知编号屏蔽同类或单条通知，并清掉当前匹配的通知。',
        input: object({
          id: { type: 'string', description: '通知编号' },
          scope: { type: 'string', enum: ['category', 'item'], description: '屏蔽范围：category 按同类前缀，item 仅此项' },
        }, ['id']),
        http: ['POST', '/api/notices/:id/mute'], run: ({ id, scope }) => notices.mute(id, scope as NoticeMuteScope | undefined),
      }));
      ctx.effect(entry.op({
        name: 'channel.notice_unmute', about: '取消一条收件箱通知屏蔽规则。',
        input: object({ id: { type: 'string', description: '屏蔽规则编号' } }, ['id']),
        http: ['DELETE', '/api/notices/muted/:id'], run: ({ id }) => notices.unmute(id),
      }));
      ctx.effect(entry.op({
        name: 'channel.notice_remove', about: '按编号清掉一条通知。带 at 时仅清掉当时看到的版本。',
        input: object({ id: { type: 'string', description: '通知编号' }, at: { type: 'integer', description: '看到的通知时间戳' } }, ['id']),
        http: ['DELETE', '/api/notices/:id'], run: ({ id, at }) => notices.remove(id, at),
      }));
      ctx.effect(entry.op({
        name: 'channel.notices_clear', about: '清掉全部通知；带 group 时仅清掉该分组的通知。',
        input: object({ group: { type: 'string', description: '分组标识，省略时清掉全部通知' } }),
        http: ['DELETE', '/api/notices'], run: ({ group }) => notices.clear(group),
      }));
    },
  };
}
