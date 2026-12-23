import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { HttpError, log, object, OWNER_ID, Phase, requireTopic } from 'hostlet/sdk';
import type { ClientSession, ContextMarkProvider, Member, Plugin } from 'hostlet/sdk';
import { topicParticipants } from './participants.ts';

/**
 * A member's client may already hold a session that was made outside the host (in a terminal, in some project's
 * directory), with everything that was worked out in it. This brings such a session into a topic as that member's
 * session there: look for the ones its client has under a directory, or name one by its id, and take it. The taking
 * is the core's (`instances.adopt`); what a person sees and presses is described here as a section of the topic's
 * page, and the channel is told in one line.
 */
type Found = ClientSession & { topicId?: string };

/** What was found is shown for this long; a session list goes stale as sessions are opened and closed elsewhere. */
const FOUND_MS = 10 * 60_000;

export const sessionsPlugin: Plugin = {
  name: 'sessions',
  title: '接上已有会话',
  about: '把成员的客户端在 Hostlet 外面已有的会话接进一个主题。之后在这个主题里叫它，就会在原会话里接着说。适配器需支持按目录列举和续接已有会话。',
  group: '主题页',
  start(ctx) {
    const instances = ctx.get('instances');
    const members = ctx.get('members');
    const topics = ctx.get('topics');
    const messages = ctx.get('messages');
    const entry = ctx.get('entry');
    const contextMarks = new Set<{ mark: ContextMarkProvider }>();
    ctx.provide('sessions', {
      registerContextMark(mark) {
        const registered = { mark };
        contextMarks.add(registered);
        return () => void contextMarks.delete(registered);
      },
    });
    const contextMarkOf = async (member: Member) => {
      for (const { mark } of [...contextMarks]) {
        const found = await mark(member);
        if (found) return found;
      }
      return undefined;
    };
    /** A topic's participants as one member sees them: a failed turn whose reply that member cannot see shows no error. */
    const participantsAs = (topicId: string, viewerId: string) => {
      const history = messages.forMember(viewerId);
      return Promise.all(topicParticipants(ctx.runtime, topicId, viewerId).map(async (participant) => {
        const last = participant.lastTurn;
        const member = members.get(participant.memberId);
        const contextMark = member ? await contextMarkOf(member) : undefined;
        return {
          ...participant,
          ...(last?.error && !history.get(last.replyId, { includeDeleted: true }) ? { lastTurn: { ...last, error: null } } : {}),
          ...(contextMark ? { contextMark } : {}),
        };
      }));
    };
    ctx.effect(entry.op({
      name: 'channel.participants', about: '查看在一个主题里参与过的成员、会话与执行状态。',
      input: object({ id: { type: 'string', description: '主题编号' } }, ['id']), http: ['GET', '/api/topics/:id/participants'], agent: true, topic: 'id', reach: 'any',
      run: ({ id }, caller) => {
        const topicId = requireTopic(topics, id).id, viewerId = caller.member?.id ?? OWNER_ID;
        return viewerId === OWNER_ID ? participants.read(topicId) : participantsAs(topicId, viewerId);
      },
    }));
    /* The console's participants are pushed in the query's shape: whenever what they show changes in a topic (its
       sessions, its unread messages, a turn starting or ending), its list is read again as the owner sees it and sent
       whole (it is short, and its order follows each member's state). Changes within a tick are read once. */
    /* What of a topic its participants depend on (who may take a turn there), as last read for a console. */
    const shapeOf = (topic: { members?: string[]; deletedAt?: number | null }) => JSON.stringify([topic.members ?? null, topic.deletedAt ?? null]);
    const shapes = new Map<string, string>();
    const participants = ctx.get('push').scoped('participants', {
      list: (topicId) => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) { shapes.delete(topicId); return []; }
        shapes.set(topicId, shapeOf(topic));
        return participantsAs(topicId, OWNER_ID);
      },
    });
    const touched = new Set<string>();
    let flushing = false, active = true;
    ctx.effect(() => { active = false; });
    const touch = (topicId: string) => {
      touched.add(topicId);
      if (flushing) return;
      flushing = true;
      queueMicrotask(() => {
        flushing = false;
        const ids = [...touched];
        touched.clear();
        if (!active) return;
        for (const topicId of ids) {
          const topic = topics.get(topicId);
          if (topic && !topic.deletedAt) participants.replace(topicId).catch((error) => log('sessions', `参与者推送失败：${topicId}`, error));
        }
      });
    };
    ctx.on('sessions.changed', ({ topicId }) => touch(topicId));
    ctx.on('channel.updated', ({ topicId }) => touch(topicId));
    ctx.on('turn.started', ({ turn }) => touch(turn.topicId));
    ctx.use({
      phase: Phase.TURN_ENDED,
      handle({ turn }) { touch(turn.topicId); },
      get: () => ({
        title: '刷新本主题参与者面板的最近回合与上下文状态',
        when: '成员回合结束后',
      }),
    });
    /* Who may take a turn here and their context marks follow members, settings and plugins: every topic a list was
       last sent for is checked again (an unchanged one is not sent). A topic's own update matters only when its member
       list changed or it was deleted, for a topic a console holds; a touch (a new message) does not. */
    for (const event of ['members.changed', 'config.changed', 'plugin.changed'] as const) ctx.on(event, () => participants.sync());
    ctx.on('topic.updated', ({ topic }) => {
      const before = shapes.get(topic.id);
      if (before !== undefined && before !== shapeOf(topic)) touch(topic.id);
    });
    ctx.on('topic.purged', ({ topicIds }) => { for (const id of topicIds) shapes.delete(id); });
    /** Per topic: the sessions last looked for there, until one is taken or they are put away. */
    const found = new Map<string, { memberId: string; cwd: string; at: number; sessions: Found[] }>();
    const latestFind = new Map<string, { seq: number; memberId: string }>();
    let findSeq = 0;
    const able = () => {
      const can = new Set(instances.adapters().filter(({ adapter }) => adapter.sessions).map(({ name }) => name));
      return members.list().filter((m) => m.enabled && can.has(m.adapter));
    };

    const find = async (topicId: string, memberId: string, cwd: string) => {
      if (!isAbsolute(cwd)) throw new Error('要写目录的完整路径');
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`没有这个目录：${cwd}`);
      const seq = ++findSeq;
      latestFind.set(topicId, { seq, memberId });
      const sessions = await instances.sessions(memberId, cwd);
      if (latestFind.get(topicId)?.seq === seq) {
        found.set(topicId, { memberId, cwd, at: Date.now(), sessions });
        sessionViews.sync();
      }
      return { cwd, sessions };
    };
    const adopt = async (topicId: string, memberId: string, sessionId: string) => {
      const looked = found.get(topicId);
      const known = looked?.memberId === memberId ? looked.sessions.find((s) => s.id === sessionId.trim()) : undefined;
      const taken = await instances.adopt(topicId, memberId, sessionId);
      if (found.get(topicId)?.memberId === memberId) found.delete(topicId);
      if (latestFind.get(topicId)?.memberId === memberId) latestFind.delete(topicId);
      sessionViews.sync();
      messages.publish({
        topicId, from: { kind: 'system', id: '会话' },
        content: [
          `${members.get(memberId)?.name ?? '成员'} 接上了它在别处开的会话 ${taken.sessionId}${known?.title ? `「${known.title}」` : ''}：之后在这个主题里叫它，就是在那段会话里接着说。`,
          ...(taken.context ? [`它的上下文已经用了 ${Math.round((taken.context.used / taken.context.size) * 100)}%。`] : []),
          ...(taken.replaced ? [`它原来在这里的会话 ${taken.replaced} 还在客户端里，要换回去就按这个 id 再接一次。`] : []),
        ].join(''),
      });
      return taken;
    };


    const need = (id: string) => {
      const topic = topics.get(id);
      if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个 topic');
      return topic;
    };
    const id = { type: 'string', description: '主题编号' } as const;
    const memberId = { type: 'string', description: '成员编号' } as const;
    ctx.effect(entry.op({
      name: 'instances.sessions_list', about: '查看能接上已有会话的成员在这个主题的当前会话及最近找到的会话。',
      input: object({ id }, ['id']), http: ['GET', '/api/topics/:id/sessions'], topic: 'id',
      async run({ id }: { id: string }) {
        need(id);
        return (await sessionViews.read(id))[0];
      },
    }));
    /* A topic's adoptable sessions are pushed per topic as the query returns them: who can adopt (members, plugins),
       their current session (turns), the topic's folders, and what was last looked for there. */
    const sessionViews = ctx.get('push').scoped('topic.sessions', { list: (topicId) => topics.get(topicId) && !topics.get(topicId)!.deletedAt ? [sessionsView(topicId)] : [] });
    for (const event of ['members.changed', 'plugin.changed', 'sessions.changed', 'turn.started'] as const) ctx.on(event, () => sessionViews.sync());
    /* What the view shows of a topic is its folders and whether it is gone: a plain touch changes neither. */
    ctx.on('topic.updated', ({ topic, refsBefore, tree, trashChanged }) => {
      if (refsBefore || tree || trashChanged?.length || topic.deletedAt !== null) sessionViews.sync();
    });
    function sessionsView(id: string) {
        const topic = need(id);
        const who = able();
        const looked = found.get(topic.id);
        const fresh = looked && Date.now() - looked.at < FOUND_MS && members.get(looked.memberId) ? looked : undefined;
        return {
          members: who.map((m) => ({ id: m.id, sessionId: instances.session(topic.id, m.id) ?? null })),
          dirs: topics.refsOf(topic.id).map((r) => r.path),
          ...(fresh ? {
            found: {
              memberId: fresh.memberId,
              cwd: fresh.cwd,
              sessions: fresh.sessions.map((s) => ({
                id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt,
                topicId: s.topicId, held: s.held,
              })),
            },
          } : {}),
        };
    }
    ctx.effect(entry.op({
      name: 'instances.session_find', about: '列出成员的客户端在指定目录下已有的会话。',
      input: object({ id, memberId, cwd: { type: 'string', description: '要查找的目录的完整路径' } }, ['id', 'memberId', 'cwd']),
      http: ['POST', '/api/topics/:id/sessions/find'],
      run: ({ id, memberId, cwd }: { id: string; memberId: string; cwd: string }) => find(need(id).id, memberId, cwd.trim()),
    }));
    ctx.effect(entry.op({
      name: 'instances.session_adopt', about: '把客户端的一段已有会话接进主题，成员在这里继续用那段会话。',
      input: object({ id, memberId, sessionId: { type: 'string', description: '客户端里的会话编号' } }, ['id', 'memberId', 'sessionId']),
      http: ['POST', '/api/topics/:id/sessions/adopt'],
      run: ({ id, memberId, sessionId }) => adopt(need(id).id, memberId, sessionId),
    }));
    ctx.effect(entry.op({
      name: 'instances.session_found_clear', about: '收起这个主题里上次找到的会话列表。',
      input: object({ id }, ['id']), http: ['DELETE', '/api/topics/:id/sessions/found'],
      run({ id }) { latestFind.delete(id); found.delete(id); sessionViews.sync(); },
    }));
  },
};

export default sessionsPlugin;
