import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArgsError, HttpError, object, Phase, removePathSync, requireTopic } from 'hostlet/sdk';
import type { Member, Plugin, SealableSession, SessionEndReason } from 'hostlet/sdk';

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
      const open = (topicId: string) => {
        const topic = topics.get(topicId);
        return !!topic && topic.deletedAt === null && !topics.isArchived(topicId);
      };
      type SealScope = 'topic' | 'subtree';
      const openTopicIds = (id: string, scope: SealScope = 'topic'): string[] => {
        if (!open(id)) return [];
        const root = topics.get(id)!;
        return scope === 'subtree'
          ? topics.scopeIds(root.id, 'subtree').filter((topicId) => open(topicId))
          : [root.id];
      };
      const collectUnsealed = (topicIds: readonly string[], memberId?: string): SealableSession[] =>
        topicIds.flatMap((topicId) => instances.sealable(topicId, memberId));
      const sealBreakdown = (candidates: readonly SealableSession[]) => {
        const retiring = candidates.filter((item) => item.state === 'retiring').length;
        const idle = candidates.filter((item) => item.state === 'idle').length;
        const dormant = candidates.filter((item) => item.state === 'dormant').length;
        const adopted = candidates.filter((item) => item.adopted).length;
        const parts = [
          retiring ? `在跑 ${retiring}` : '',
          idle ? `空闲 ${idle}` : '',
          dormant ? `休眠 ${dormant}` : '',
        ].filter(Boolean);
        if (adopted) parts.push(`含外部接管 ${adopted}`);
        return parts.join('、');
      };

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
        about: '封存本主题或整棵未归档子树下的当前客户端会话（活跃/空闲/休眠）：省略 memberId 封存范围内全部未封存会话，正在进行的回合照常做完后淘汰，下一轮开新会话。',
        input: object({
          id: { type: 'string', description: '主题编号' },
          memberId: { type: 'string', member: true, description: '只封存这位成员的会话；省略则封存范围内全部未封存会话的成员' },
          scope: { type: 'string', enum: ['topic', 'subtree'], description: '范围：topic（默认，仅该主题）或 subtree（该主题及全部未归档子主题）' },
        }, ['id']),
        http: ['POST', '/api/topics/:id/seal'],
        agent: 'approve',
        loosen: 'owner',
        topic: 'id',
        reach: 'any',
        targets: ({ id, scope }) => openTopicIds(id, scope),
        validate({ id, memberId }) {
          const topic = requireTopic(topics, id);
          if (topics.isArchived(topic.id)) throw new HttpError(409, '主题已归档');
          if (memberId !== undefined && !members.get(memberId)) throw new ArgsError('没有这个成员');
        },
        stale({ id, memberId, scope }) {
          const topicIds = openTopicIds(id, scope);
          if (!topicIds.length) return undefined;
          return collectUnsealed(topicIds, memberId).length ? undefined : '范围内当前没有未封存的会话';
        },
        approval({ id, memberId, scope }) {
          const mode: SealScope = scope ?? 'topic';
          const root = topics.get(id);
          const topicLabel = `「${root?.title ?? id}」（${id}）`;
          const member = memberId ? members.get(memberId) : undefined;
          const memberLabel = member ? `@${member.handle}` : memberId;
          const topicIds = openTopicIds(id, mode);
          const candidates = collectUnsealed(topicIds, memberId);
          const adopted = candidates.filter((item) => item.adopted).length;
          const risk = adopted
            ? `包含 ${adopted} 段外部接管会话，封存后将解除绑定并在下一轮开新会话（原外部会话仍保留在客户端中）`
            : undefined;
          if (mode === 'subtree') {
            const affectedTopics = new Set(candidates.map((item) => item.topicId)).size;
            return {
              title: '封存子树会话',
              target: `${topicLabel}及子树（共 ${topicIds.length} 个未归档主题${memberLabel ? `，仅 ${memberLabel}` : ''}）`,
              impact: candidates.length
                ? `扫描 ${topicIds.length} 个未归档主题，命中 ${affectedTopics} 个主题共 ${candidates.length} 段未封存会话（${sealBreakdown(candidates)}）。正在进行的回合照常做完后淘汰，其余立即封存，下一轮开新会话，不触发额外唤醒`
                : `扫描 ${topicIds.length} 个未归档主题，当前没有未封存会话`,
              ...(risk ? { risk } : {}),
            };
          }
          if (memberId !== undefined) {
            const one = candidates[0];
            return {
              title: '封存会话',
              target: `${memberLabel} 在${topicLabel}的会话`,
              impact: !one
                ? '当前没有未封存会话'
                : one.state === 'retiring'
                  ? `当前 1 段在跑会话（${one.adopted ? '外部接管，' : ''}正在进行的回合照常做完，结束后不复用旧会话，下一轮开新会话）`
                  : `当前 1 段${one.state === 'idle' ? '空闲' : '休眠'}会话（${one.adopted ? '外部接管，' : ''}立即封存，下一轮开新会话，不触发额外唤醒）`,
              ...(risk ? { risk } : {}),
            };
          }
          return {
            title: '封存主题会话',
            target: `${topicLabel}的全部未封存会话`,
            impact: candidates.length
              ? `当前命中 ${candidates.length} 段未封存会话（${sealBreakdown(candidates)}）。正在进行的回合照常做完后淘汰，其余立即封存，下一轮开新会话，不触发额外唤醒`
              : '当前没有未封存会话',
            ...(risk ? { risk } : {}),
          };
        },
        async run({ id, memberId, scope }) {
          const mode: SealScope = scope ?? 'topic';
          if (mode !== 'subtree' && memberId !== undefined) {
            const sessionId = instances.session(id, memberId);
            await instances.seal(id, memberId);
            return sessionId ? { sessionId } : {};
          }
          const topicIds = openTopicIds(id, mode);
          const candidates = collectUnsealed(topicIds, memberId);
          await Promise.all(candidates.map((item) => instances.seal(item.topicId, item.memberId)));
          const affectedTopics = new Set(candidates.map((item) => item.topicId)).size;
          const retiring = candidates.filter((item) => item.state === 'retiring').length;
          return {
            scope: mode,
            topics: topicIds.length,
            affectedTopics,
            sealed: candidates.length,
            retiring,
          };
        },
        text(result: { sessionId?: string; scope?: SealScope; topics?: number; affectedTopics?: number; sealed?: number; retiring?: number }, { id, memberId, scope }) {
          const title = topics.get(id)?.title ?? id;
          if ((scope ?? 'topic') !== 'subtree' && memberId !== undefined) {
            const who = members.get(memberId);
            const label = who ? `@${who.handle}` : memberId;
            return result.sessionId
              ? `已封存 ${label} 在「${title}」的会话 ${result.sessionId}。`
              : `${label} 在「${title}」当前没有需要封存的会话。`;
          }
          const head = scope === 'subtree'
            ? `已扫描「${title}」及子树共 ${result.topics ?? 0} 个未归档主题`
            : `已检查「${title}」`;
          if (!result.sealed) return `${head}，当前没有需要封存的会话。`;
          const tail = result.retiring ? `（其中 ${result.retiring} 段在跑回合将完成后淘汰）` : '';
          return scope === 'subtree'
            ? `${head}，已封存 ${result.affectedTopics ?? 0} 个主题共 ${result.sealed} 段会话${tail}。`
            : `${head}，已封存 ${result.sealed} 段会话${tail}。`;
        },
      }));
    },
  };
}
