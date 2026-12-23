import { join } from 'node:path';
import { HttpError, object, originOf, OWNER_ID, resolveSource, whereOf } from 'hostlet/sdk';
import type {
  Home, MemoryNote, MemoryScope, NoteInput, NoteItem, NotePatch, NoteQuery, NotesService, Plugin, Schema, ToolCaller as Caller,
} from 'hostlet/sdk';
import { NoteStore } from './store.ts';

const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const scope = { type: 'string', enum: ['all', 'topic', 'subtree'] } as const satisfies Schema;
const noteState = { type: 'string', enum: ['active', 'retired'] } as const satisfies Schema;
const noteFields = { text: string, title: string, tags: { type: 'array', items: string } } satisfies Record<string, Schema>;
const editFields = { ...noteFields, state: noteState, reason: string, replacedBy: string, baseVersion: { type: 'integer' } } satisfies Record<string, Schema>;

export function notesPlugin(home: Home): Plugin {
  return {
    name: 'notes',
    title: '笔记',
    about: '主题与全局版本化笔记的读、写、改、删与按主题列出。',
    group: '给成员的工具',
    start(ctx) {
      ctx.when('works', (works) => works.registerTopicRecords({ name: 'notes.jsonl', about: '主题版本化笔记记录' }));
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const push = ctx.get('push');
      const store = new NoteStore((topicId) => topicId ? join(home.topicsPath(topicId), 'notes.jsonl') : home.path('notes.jsonl'));
      function scopeIds(which: MemoryScope = 'all', topicId?: string): string[] | undefined {
        if (which === 'all') return undefined;
        if (!topicId) throw new HttpError(400, '请指定列出笔记的主题');
        return topics.scopeIds(topicId, which);
      }

      function findNote(id: string): MemoryNote | undefined {
        let found = store.get(id);
        if (!found) {
          for (const topicId of [null, ...topics.list().map((topic) => topic.id)]) {
            store.forTopic(topicId);
            found = store.get(id);
            if (found) break;
          }
        }
        return found && (!found.topicId || topics.get(found.topicId)?.deletedAt === null) ? found : undefined;
      }

      function editTopic(topicId: string | null): void {
        if (!topicId) return;
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt !== null) throw new HttpError(404, '没有这个主题');
        if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      }

      function itemOf(note: MemoryNote): NoteItem {
        const origin = (note.source && resolveSource(note.source)?.origin) ?? originOf({ topicId: note.source?.topicId ?? note.topicId });
        return { ...note, where: whereOf(origin) };
      }

      const service: NotesService = {
        get(id) {
          return findNote(id);
        },
        read(id, { history = false } = {}) {
          const note = findNote(id);
          if (!note) return undefined;
          return { ...itemOf(note), ...(history ? { history: store.history(note) } : {}) };
        },
        forTopic(topicId) {
          if (topicId !== null && topics.get(topicId)?.deletedAt !== null) return [];
          return [...store.forTopic(topicId)];
        },
        list(opts = {}) {
          const ids = scopeIds(opts.scope, opts.topicId) ?? [null, ...topics.list().map((topic) => topic.id)];
          return ids.flatMap((id) => id === null || topics.get(id)?.deletedAt === null ? [...store.forTopic(id)] : [])
            .filter((note) => !opts.state || note.state === opts.state)
            .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
            .slice(0, Math.max(0, opts.limit ?? 100))
            .map(itemOf);
        },
        add(input) {
          editTopic(input.topicId);
          const note = store.add(input);
          ctx.runtime.emit('note.changed', { note });
          pushed.sync();
          return note;
        },
        update(id, patch) {
          const current = findNote(id);
          if (!current) throw new HttpError(404, '没有这条笔记');
          editTopic(current.topicId);
          const edit = store.update(current, patch);
          if (!edit.conflict && edit.note.version !== current.version) {
            ctx.runtime.emit('note.changed', { note: edit.note });
            pushed.sync();
          }
          return edit;
        },
        remove(id) {
          const note = findNote(id);
          if (!note) return false;
          editTopic(note.topicId);
          store.forget(note);
          ctx.runtime.emit('note.removed', { note });
          pushed.sync();
          return true;
        },
      };
      const pushed = push.collection('notes', { list: () => service.list({ scope: 'all' }), key: (item) => item.id });
      /* The list leaves out notes of topics in the trash: it changes when topics go in or out of it. */
      ctx.on('topic.updated', ({ trashChanged }) => { if (trashChanged?.length) pushed.sync(); });
      ctx.on('topic.purged', ({ topicIds }) => {
        for (const id of topicIds) store.dropTopic(id);
        pushed.sync();
      });
      ctx.provide('notes', service);

      function register<T>(name: string, description: string, input: Schema, run: (args: T, caller: Caller) => unknown) {
        ctx.when('tools', (tools) => tools.register('hostlet', { name, description, input, plugin: 'notes', run }));
      }
      register('memory_note', '记下以后用得上的决定、约定或踩过的坑。global 为 true 时存为全局笔记。message 可指定本主题的出处消息编号，省略时取本轮触发消息。',
        object({ ...noteFields, global: boolean, message: string }, ['text']),
        ({ global, message, ...input }: NoteInput & { global?: boolean; message?: string }, { topicId, member, messageId: defaultMessageId }) => {
          if (message !== undefined && ctx.get('messages').forMember(member.id).get(message)?.topicId !== topicId) {
            throw new Error('本主题没有这条可见的出处消息');
          }
          const messageId = message ?? defaultMessageId;
          const note = service.add({ ...input, topicId: global ? null : topicId, who: member.name, authorId: member.id, source: { topicId, messageId } });
          return `记下了（${note.id}，v${note.version}）`;
        });
      register('memory_update', '增量修改或退役一条笔记（省略的字段保留原值，无变更不升版本）。传入 baseVersion 时，若版本已变化会返回最新笔记。',
        object({ id: string, ...editFields }, ['id']),
        ({ id, ...patch }: NotePatch & { id: string }) => service.update(id, patch));

      ctx.effect(entry.group('notes', '主题与全局版本化笔记'));
      ctx.effect(entry.op({
        name: 'notes.list', about: '按主题、子树或全局列出版本化笔记。', agent: true, http: ['GET', '/api/notes'],
        input: object({ scope, topicId: string, state: noteState, limit: { type: 'integer' } }),
        run: (opts: NoteQuery, caller) => {
          if ((!opts.scope || opts.scope === 'all') && !opts.state && opts.limit === undefined) return pushed.list();
          return service.list({ ...opts, topicId: opts.topicId ?? caller.topicId });
        },
      }));
      ctx.effect(entry.op({
        name: 'notes.get', about: '按编号读取一条笔记及其出处，可选附带版本历史。', agent: true, http: ['GET', '/api/notes/:id'],
        input: object({ id: string, history: boolean }, ['id']),
        run: ({ id, history }: { id: string; history?: boolean }) => {
          const note = service.read(id, { history });
          if (!note) throw new HttpError(404, '没有这条笔记');
          return note;
        },
      }));
      ctx.effect(entry.op({
        name: 'notes.add', about: '记一条主题或全局笔记。',
        input: object({ ...noteFields, topicId: string, doc: string }, ['text']),
        http: ['POST', '/api/notes'],
        run: ({ topicId = null, doc, ...input }: NoteInput & { topicId?: string | null; doc?: string }, caller) =>
          service.add({
            ...input,
            who: caller.member?.name ?? members.owner().name,
            authorId: caller.member?.id ?? OWNER_ID,
            topicId,
            source: { topicId, doc },
          }),
      }));
      ctx.effect(entry.op({
        name: 'notes.update', about: '按编号增量修改或退役笔记（省略的字段保留原值，无变更不升版本）。',
        input: object({ id: string, ...editFields }, ['id']),
        http: ['PATCH', '/api/notes/:id'],
        run: ({ id, ...patch }: NotePatch & { id: string }) => service.update(id, patch),
      }));
      ctx.effect(entry.op({
        name: 'notes.remove', about: '彻底删除一条笔记及其历史。',
        input: object({ id: string }, ['id']),
        http: ['DELETE', '/api/notes/:id'],
        run: ({ id }: { id: string }) => { service.remove(id); },
      }));
    },
  };
}

export default notesPlugin;
