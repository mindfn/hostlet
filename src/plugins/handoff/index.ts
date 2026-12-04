import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { object } from 'hostlet/sdk';
import type { Member, Plugin } from 'hostlet/sdk';

/**
 * A member records progress on a topic, closes the current client session, and resumes the same topic with
 * those notes. A member can do this at any time; the host asks
 * for it when the member's context is nearly full, and the owner can ask for it by hand. The notes are a file
 * in the topic's folder, `handoff/<handle>.md`: the core knows nothing of them.
 */
const REQUEST = '当前客户端会话即将封存。请为本主题留下进度记录，写明目标、已完成的工作、下一步和关键决定，附上需要的文件或消息地址。下次继续这个主题时会带上记录。只写进度记录本身。';
const thresholdText = {
  zh: {
    name: '自动封存会话比例',
    description: '上下文用量达到此比例时，宿主会请成员记录进度并封存当前会话。留空使用客户端模板的比例，0% 关闭自动封存。',
    note: (pct: number) => `（到 ${pct}% 提醒记录进度）`,
  },
  en: {
    name: 'Auto-seal session threshold',
    description: 'When context use reaches this percentage, Hostlet asks the member to record progress and seal the session. Leave empty to use the client template. Set 0% to turn automatic sealing off.',
    note: (pct: number) => ` (handoff reminder at ${pct}%)`,
  },
};

export default function handoffPlugin(): Plugin {
  return {
    name: 'handoff',
    title: '会话续接',
    about: '记录主题进度并封存当前客户端会话。下次在该主题继续时带上记录。上下文快满时，宿主会请成员记录。',
    group: '提示词',
    needs: ['a2a', 'instances', 'members', 'messages', 'topics', 'tools', 'entry', 'i18n'],
    start(ctx) {
      ctx.hook('topic.records', () => 'handoff');
      const a2a = ctx.get('a2a');
      const instances = ctx.get('instances');
      const i18n = ctx.get('i18n');
      const members = ctx.get('members');
      const messages = ctx.get('messages');
      const topics = ctx.get('topics');
      const templateThreshold = (adapter?: string) => {
        const client = instances.adapters().find((item) => item.name === adapter);
        const value = client?.adapter.memberTemplate?.options?.handoffAt;
        return typeof value === 'number' && value >= 0 && value <= 1 ? value : 0.85;
      };
      const thresholdOf = (member?: Member) => {
        const value = member?.options.handoffAt;
        const ratio = typeof value === 'string' && value.trim() ? Number(value) : value;
        return typeof ratio === 'number' && ratio >= 0 && ratio <= 1 ? ratio : templateThreshold(member?.adapter);
      };
      /** Wait for the reply that reads this request, or for the turn to finish after the member left notes through the tool. */
      const pending = new Map<string, { requestId: string } | 'left'>();

      ctx.hook('member.options', ({ adapter }) => {
        const { name, description } = thresholdText[i18n.lang()];
        return [{ key: 'handoffAt', label: name, description, kind: 'number' as const, unit: 'percent' as const, minimum: 0, maximum: 1, inherited: templateThreshold(adapter) }];
      });
      ctx.hook('member.contextMark', ({ member }) => {
        const limit = thresholdOf(member);
        if (!(limit > 0)) return undefined;
        const pct = Number((limit * 100).toFixed(6));
        return { at: pct, note: thresholdText[i18n.lang()].note(pct) };
      });

    const fileOf = (topicId: string, memberId: string) => {
      const topic = topics.get(topicId);
      const member = members.get(memberId);
      return topic && member ? join(topic.dir, 'handoff', `${member.handle}.md`) : undefined;
    };
    const keep = (topicId: string, memberId: string, notes: string) => {
      const file = fileOf(topicId, memberId);
      if (!file) throw new Error('没有这个主题或成员');
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, `${notes.trim()}\n`);
    };
    const close = async (topicId: string, memberId: string) => {
      await instances.seal(topicId, memberId);
      if (topics.isArchived(topicId)) return;
      messages.publish({ topicId, from: { kind: 'system', id: '会话续接' }, content: `${members.get(memberId)?.name ?? '成员'} 已记录本主题的进度并封存客户端会话。下次继续时会带上这份记录。` });
    };

    ctx.note('topic.context', { title: '本主题上次封存时记录的进度和下一步', when: '新会话或接管会话在本主题的首轮，且存在 handoff/<@名>.md 时' });
    ctx.note('turn.ended', { title: '成员记录进度后封存会话。上下文用到阈值时提醒成员记录。', when: '成员可覆盖客户端模板的默认阈值。' });
    ctx.hook('topic.context', ({ topicId, member, opening }) => {
      if (!opening || !member) return;
      const file = fileOf(topicId, member.id);
      const notes = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
      return notes ? `[本主题上次记录的进度和下一步]\n${notes}` : undefined;
    });

    ctx.effect(ctx.get('tools').register('hostlet', {
      name: 'handoff_now',
      plugin: 'handoff',
      description: '用 notes 记录本主题的目标、进度、下一步和关键决定。本轮结束后封存当前客户端会话，下次在本主题继续时带上记录。',
      input: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'], additionalProperties: false },
      run({ notes }, { topicId, member }) {
        if (!String(notes ?? '').trim()) throw new Error('进度记录不能为空');
        keep(topicId, member.id, String(notes));
        pending.set(`${topicId}:${member.id}`, 'left');
        return '已记录本主题的进度。本轮结束后会封存当前会话，下次继续本主题时带上记录。';
      },
    }));

    const request = (topicId: string, memberId: string) => {
      const key = `${topicId}:${memberId}`;
      if (pending.has(key)) return;
      const { message } = a2a.send({ topicId, from: { kind: 'system', id: '会话续接' }, targets: [memberId], content: REQUEST });
      pending.set(key, { requestId: message.id });
    };

    ctx.on('turn.ended', ({ turn, message }) => {
      const key = `${turn.topicId}:${turn.memberId}`;
      const state = pending.get(key);
      if (state === 'left') {
        pending.delete(key);
        if (!topics.get(turn.topicId)?.deletedAt && !topics.isArchived(turn.topicId)) void close(turn.topicId, turn.memberId);
        return;
      }
      if (state) {
        // An independent reply may have claimed the request before a different reply closed the turn.
        const reply = message?.read.includes(state.requestId) ? message : messages.readBy(state.requestId);
        if (!reply && !turn.silent?.read.includes(state.requestId)) return;
        pending.delete(key);
        if (turn.status !== 'completed' || !reply?.content.trim()) return;
        keep(turn.topicId, turn.memberId, reply.content);
        void close(turn.topicId, turn.memberId);
        return;
      }
      // Use the same session context that the adapter reports to the execution panel.
      const limit = thresholdOf(members.get(turn.memberId));
      const { contextUsed, contextSize } = turn.usage ?? {};
      if (limit > 0 && contextUsed && contextSize && contextUsed / contextSize >= limit && turn.status === 'completed') request(turn.topicId, turn.memberId);
    });

    ctx.effect(ctx.get('entry').op({
      name: 'instances.seal', about: '请成员记录本主题的进度，然后封存当前客户端会话。',
      input: object({ id: { type: 'string', description: '主题编号' }, memberId: { type: 'string', description: '成员编号' } }, ['id', 'memberId']),
      http: ['POST', '/api/topics/:id/seal'],
      run({ id, memberId }) {
        if (!members.get(memberId)) throw new Error('没有这个成员');
        request(id, memberId);
      },
    }));
    },
  };
}
