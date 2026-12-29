import { address, findMentions, ljoin, ltext, OWNER_ID, stripMentionMarks } from 'hostlet/sdk';
import type { LText, Plugin, Ctx } from 'hostlet/sdk';

export function inboxFor(ctx: Ctx, memberId: string, topicId?: string) {
  const { runtime } = ctx;
  const members = runtime.get('members');
  const topics = runtime.get('topics');
  const handles = [...members.list(), ...members.people()].map((m) => ({ memberId: m.id, handle: m.handle.toLowerCase() }));
  const history = runtime.get('messages').forMember(memberId);
  const cardsActive = !!ctx.when('cards');
  const unread = runtime.get('a2a').pending({ memberId, topicId }).flatMap(({ messageId }) => {
    const message = history.get(messageId);
    if (!message) return [];
    const topic = topics.get(message.topicId);
    return topic?.archivedAt === null && !topic.deletedAt ? [message] : [];
  });
  return unread.sort((a, b) => a.createdAt - b.createdAt).map((m) => {
    const content = stripMentionMarks(m.content);
    const lines = content.replace(/```[\s\S]*?```/g, '').split(/\r?\n/);
    const person = m.from.kind === 'member' && members.get(m.from.id)?.kind === 'person';
    const named = lines.find((line) => !/^\s*(?:(?:[-*+]|\d+[.)])\s+)*>/.test(line)
      && findMentions(line, handles, { anywhere: person }).includes(memberId));
    const excerpt = (named ?? lines[0] ?? '').trim().slice(0, 200);
    const waitingCard = cardsActive && m.parts.some((part) => part.type === 'card' && part.state === 'pending' && (part.to ?? m.to).includes(memberId));
    const mentioned = named !== undefined && m.from.kind === 'member' && !person && !waitingCard;
    return { topicId: m.topicId, messageId: m.id, from: m.from, mentioned, excerpt, content, createdAt: m.createdAt };
  });
}

const inboxPlugin: Plugin = {
  name: 'inbox',
  title: '收件箱',
  about: '汇集等待机主阅读的消息。成员整理主题树时，提醒中带有改动及撤销编号。',
  group: '沟通',
  start(ctx) {
    const topics = ctx.get('topics');
    const members = ctx.get('members');
    const notices = ctx.get('notices');
    const language = ctx.get('i18n');
    const push = ctx.get('push');
    const pathText = (id: string) => topics.place(id, true).map((topic) => topic.title).join(' › ');
    const parentName = (id?: string | null) => (id && pathText(id)) || ltext('host.notice.tree.root');

    let active = true;
    let scheduled: ReturnType<typeof setImmediate> | undefined;
    let last: string | undefined;
    const snapshot = () => inboxFor(ctx, OWNER_ID);
    /* What waits for the owner, pushed whole as the collection `inbox` (the rows GET /api/inbox returns). */
    const send = (items: ReturnType<typeof snapshot>, client?: string) => push.send('inbox', { op: 'replace', items }, client);
    const sendNow = (client?: string) => {
      const current = snapshot();
      if (client !== undefined) {
        send(current, client);
        return;
      }
      const serialized = JSON.stringify(current);
      if (serialized === last) return;
      last = serialized;
      send(current);
    };
    const publish = () => {
      if (!active || scheduled !== undefined) return;
      scheduled = setImmediate(() => {
        scheduled = undefined;
        if (active) sendNow();
      });
    };

    ctx.on('push.connected', ({ id }) => sendNow(id));
    ctx.on('channel.updated', publish);
    ctx.on('message.changed', publish);
    ctx.on('message.deleted', publish);
    ctx.on('topic.updated', publish);
    ctx.on('topic.purged', publish);
    ctx.on('members.changed', publish);
    ctx.on('plugin.changed', publish);
    ctx.on('config.changed', ({ scope, key }) => {
      if (scope === 'settings' && (!key || key === 'owner.handle')) publish();
    });
    ctx.effect(() => {
      active = false;
      if (scheduled !== undefined) {
        clearImmediate(scheduled);
        scheduled = undefined;
      }
      last = undefined;
      send([]);
    });
    if (ctx.runtime.ready) {
      const initial = snapshot();
      last = JSON.stringify(initial);
      send(initial);
    }

    ctx.effect(topics.status.source('mentions', (ids) => {
      const hits = inboxFor(ctx, OWNER_ID, ids?.size === 1 ? ids.values().next().value : undefined);
      const grouped = new Map<string, number>();
      for (const { topicId, mentioned } of hits) if (mentioned && (!ids || ids.has(topicId))) {
        grouped.set(topicId, (grouped.get(topicId) ?? 0) + 1);
      }
      return grouped;
    }));
    ctx.on('channel.updated', ({ topicId }) => topics.status.refresh('mentions', topicId));
    ctx.on('message.changed', ({ message }) => topics.status.refresh('mentions', message.topicId));

    ctx.effect(ctx.get('entry').op({ name: 'channel.inbox', about: '查看宿主所属人在收件箱里还没读的消息。', http: ['GET', '/api/inbox'], agent: true,
      run: (_, caller) => {
        const inbox = inboxFor(ctx, OWNER_ID);
        if (!caller.member) return inbox;
        const history = ctx.get('messages').forMember(caller.member.id);
        return inbox.filter(({ messageId }) => history.get(messageId));
      },
    }));

    ctx.effect(ctx.get('entry').op({ name: 'channel.inbox_read', about: '把收件箱里现在等机主读的消息全部标为已读。', http: ['POST', '/api/inbox/read'],
      run: () => {
        const a2a = ctx.get('a2a');
        // A pending card stays in the channel until it is answered; its receipt is not an unread message.
        const waitingCards = new Set(ctx.when('cards')?.pending().map((message) => message.id) ?? []);
        const byTopic = new Map<string, string[]>();
        for (const { topicId, messageId } of inboxFor(ctx, OWNER_ID)) {
          if (waitingCards.has(messageId)) continue;
          const ids = byTopic.get(topicId);
          if (ids) ids.push(messageId);
          else byTopic.set(topicId, [messageId]);
        }
        let read = 0;
        for (const [topicId, messageIds] of byTopic) read += a2a.markRead(topicId, OWNER_ID, messageIds);
        return { read };
      },
    }));

    ctx.on('topic.tidied', ({ change, gained = [], lost = [] }) => {
      const { id, by, topicId, before, after, affected } = change;
      let action: LText;
      if (after.deletedAt != null) {
        const path = pathText(topicId);
        const count = affected!.length - 1;
        action = count ? ltext('host.notice.tree.deletedWithKids', { path, count }) : ltext('host.notice.tree.deleted', { path });
      } else if (after.parentId !== undefined) {
        action = ltext('host.notice.tree.moved', {
          title: topics.get(topicId)!.title, from: parentName(before.parentId), to: parentName(after.parentId),
        });
      } else {
        action = ltext(after.archivedAt === null ? 'host.notice.tree.unarchived' : 'host.notice.tree.archived', { path: pathText(topicId) });
      }

      const i18n = ljoin([
        ltext('host.notice.tree.summary', { who: members.get(by)?.name ?? by, what: action }),
        gained.length > 0 && ltext('host.notice.tree.more', { items: ljoin(gained, ltext('host.sep.list')) }),
        lost.length > 0 && ltext('host.notice.tree.less', { items: ljoin(lost, ltext('host.sep.list')) }),
        ltext('host.notice.tree.undoHint', { id }),
      ], ltext('host.sep.sentence'));
      notices.add({
        key: `tree:${topicId}`,
        group: { key: 'tree', title: '主题树整理', titleI18n: ltext('host.notice.groups.tree') },
        from: { kind: 'member', id: by },
        open: after.deletedAt != null ? address.page('trash') : address.topic(topicId),
        i18n, text: language.render(i18n, '', 'zh'),
      });
    });
  },
};

export default inboxPlugin;
