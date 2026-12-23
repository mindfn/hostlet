import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { object, Phase, removePathSync } from 'hostlet/sdk';
import type { Member, Plugin, SessionEndReason } from 'hostlet/sdk';

/**
 * Sealing ends a member's client session here and nothing more: `session_ends` says when and why, and the next
 * opening assembles where to pick up from what is current then. Manual seals and the context threshold seal directly.
 * A member may leave notes with `handoff_now`; they stay with the session they were written in (first line of
 * `handoff/<handle>.md`) and are shown in the next opening's ④ only, then dropped when a later session ends.
 */
const REASON_LABELS: Record<SessionEndReason, string> = {
  sealed: '手动封存或成员交接（sealed）',
  threshold: '上下文到达封存阈值（threshold）',
  session: '会话不可继续，已自动封存（session）',
  adapter: '切换客户端（adapter）',
  account: '切换账号（account）',
  gone: '原会话已不存在（gone）',
  expired: '会话超过 15 天自动重开（expired）',
  prompt: '规则变化重开（prompt）',
  adopted: '接管了其他会话（adopted）',
};
const SESSION_LINE = 'session: ';

const thresholdText = {
  zh: {
    name: '自动封存会话比例',
    description: '上下文用量达到此比例时，宿主在该回合结束后直接封存当前会话，下一轮开新会话。留空使用客户端模板的比例，0% 关闭自动封存。',
    note: (pct: number) => `（到 ${pct}% 自动封存）`,
  },
  en: {
    name: 'Auto-seal session threshold',
    description: 'When context use reaches this percentage, Hostlet seals the session after that turn and the next turn opens a new one. Leave empty to use the client template. Set 0% to turn automatic sealing off.',
    note: (pct: number) => ` (auto-seal at ${pct}%)`,
  },
};

export default function handoffPlugin(): Plugin {
  return {
    name: 'handoff',
    title: '会话续接',
    about: '封存成员在主题里的客户端会话（手动或上下文到阈值），并在下一段会话开场给出上一段会话的结束原因、回查方式和成员留的笔记。',
    group: '提示词',
    start(ctx) {
      ctx.when('works', (works) => works.registerTopicRecords({ name: 'handoff', about: '换会话时留给下段会话的交接笔记' }));
      const instances = ctx.get('instances');
      const i18n = ctx.get('i18n');
      const members = ctx.get('members');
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
      /** Pairs that left notes this turn: the session is sealed when the turn ends. */
      const leaving = new Set<string>();

      ctx.effect(instances.registerOptions((adapter) => {
        const { name, description } = thresholdText[i18n.lang()];
        return [{ key: 'handoffAt', label: name, description, kind: 'number' as const, unit: 'percent' as const, minimum: 0, maximum: 1, inherited: templateThreshold(adapter) }];
      }));
      ctx.when('sessions', (sessions) => sessions.registerContextMark((member) => {
        const limit = thresholdOf(member);
        if (!(limit > 0)) return undefined;
        const pct = Number((limit * 100).toFixed(6));
        return { at: pct, note: thresholdText[i18n.lang()].note(pct) };
      }));

      const fileOf = (topicId: string, memberId: string) => {
        const topic = topics.get(topicId);
        const member = members.get(memberId);
        return topic && member ? join(topic.dir, 'handoff', `${member.handle}.md`) : undefined;
      };
      /** The notes and the session they were written in. */
      const notesOf = (topicId: string, memberId: string) => {
        const file = fileOf(topicId, memberId);
        if (!file || !existsSync(file)) return undefined;
        const [first = '', ...rest] = readFileSync(file, 'utf8').split('\n');
        return { file, sessionId: first.startsWith(SESSION_LINE) ? first.slice(SESSION_LINE.length).trim() : '', text: rest.join('\n').trim() };
      };
      const open = (topicId: string) => !topics.get(topicId)?.deletedAt && !topics.isArchived(topicId);

      ctx.use({
        phase: Phase.TOPIC_CONTEXT,
        order: 40,
        handle(topicCtx) {
          const { topicId, member, opening } = topicCtx;
          if (!opening || !member) return;
          const end = instances.sessionEnds(topicId).filter((item) => item.memberId === member.id).sort((a, b) => a.at - b.at).at(-1);
          if (!end) return;
          const notes = notesOf(topicId, member.id);
          const lookup = `host_invoke 调 channel.turns({ id: "${topicId}", memberId: "${member.id}", sessionId: "${end.sessionId}", summary: true })`;
          topicCtx.appendBlock({
            section: 'resume', title: '上一段会话',
            lines: [
              `- ${new Date(end.at).toLocaleString()} 结束，原因：${REASON_LABELS[end.reason] ?? end.reason}，会话 ${end.sessionId}`,
              `- 回查那段会话做了什么：${lookup}`,
              ...(notes?.text && notes.sessionId === end.sessionId ? [`- 你为那段会话留的笔记：\n${notes.text}`] : []),
            ],
            more: `用 ${lookup} 回查`,
          });
        },
        get: () => ({
          title: '④ 续接：本成员在本主题最近一次结束的会话（时间、原因、会话编号、回查写法）和为那段会话留的笔记',
          when: '新会话首轮，且本成员在本主题有已结束的会话时',
        }),
      });

      ctx.when('tools', (tools) => tools.register('hostlet', {
        name: 'handoff_now',
        plugin: 'handoff',
        description: '用 notes 留下本主题的目标、进度、下一步和关键决定。本轮结束后封存当前客户端会话，下一段会话开场带上这份笔记。',
        input: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'], additionalProperties: false },
        run({ notes }, { topicId, member }) {
          const text = String(notes ?? '').trim();
          if (!text) throw new Error('进度记录不能为空');
          const file = fileOf(topicId, member.id);
          if (!file) throw new Error('没有这个主题或成员');
          mkdirSync(join(file, '..'), { recursive: true });
          const sid = instances.session(topicId, member.id)
            ?? instances.list().find((item) => item.topicId === topicId && item.memberId === member.id)?.sessionId
            ?? '';
          writeFileSync(file, `${SESSION_LINE}${sid}\n${text}\n`);
          leaving.add(`${topicId}:${member.id}`);
          return '已记下本主题的进度。本轮结束后会封存当前会话，下一段会话开场带上这份笔记。';
        },
      }));

      ctx.use({
        phase: Phase.SESSION_ENDED,
        handle({ topicId, memberId, sessionId }) {
          const notes = notesOf(topicId, memberId);
          if (notes && notes.sessionId !== sessionId) removePathSync(notes.file, { force: true });
        },
        get: () => ({
          title: '会话结束时清掉不属于它的旧笔记，笔记只带到下一段会话开场',
          when: '任一会话结束时',
        }),
      });

      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) {
          const key = `${turn.topicId}:${turn.memberId}`;
          if (leaving.delete(key)) {
            if (open(turn.topicId)) void instances.seal(turn.topicId, turn.memberId);
            return;
          }
          // Use the same session context that the adapter reports to the execution panel; seal only the session this turn used.
          const limit = thresholdOf(members.get(turn.memberId));
          const { contextUsed, contextSize } = turn.usage ?? {};
          if (limit > 0 && contextUsed && contextSize && contextUsed / contextSize >= limit && turn.status === 'completed'
            && turn.sessionId && turn.sessionId === instances.session(turn.topicId, turn.memberId) && open(turn.topicId)) {
            void instances.seal(turn.topicId, turn.memberId, 'threshold');
          }
        },
        get: () => ({
          title: '成员留了笔记或上下文用到阈值时，在回合结束后直接封存会话',
          when: '成员可覆盖客户端模板的默认阈值。',
        }),
      });

      ctx.effect(ctx.get('entry').op({
        name: 'instances.seal',
        about: '封存成员在本主题的当前客户端会话：正在进行的回合照常做完，下一轮开新会话。',
        input: object({
          id: { type: 'string', description: '主题编号' },
          memberId: { type: 'string', member: true, description: '要封存会话的成员' },
        }, ['id', 'memberId']),
        http: ['POST', '/api/topics/:id/seal'],
        async run({ id, memberId }) {
          if (!members.get(memberId)) throw new Error('没有这个成员');
          const sessionId = instances.session(id, memberId);
          await instances.seal(id, memberId);
          return sessionId ? { sessionId } : {};
        },
      }));
    },
  };
}
