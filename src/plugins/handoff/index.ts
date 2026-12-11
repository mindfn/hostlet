import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { address, errorText, messageGist, object, visibleInTurn, visibleTo } from 'hostlet/sdk';
import type { Member, Message, Plugin, SessionEndReason, TurnRecord } from 'hostlet/sdk';

/**
 * A member records progress on a topic, closes the current client session, and resumes the same topic with
 * those notes. Normal threshold/manual seals ask the live session over a shadow sideband so the public
 * channel stays quiet. When the member switches adapter or account, or the old session is unavailable,
 * expired, gone, or fails to summarize, the host seals silently and builds a structured handoff record in
 * `handoff/<handle>.md` (previous session ID pointer, reason, topic summary, open plans, recent messages).
 */
const REQUEST = '当前客户端会话即将封存。请为本主题留下进度记录，写明目标、已完成的工作、下一步和关键决定，附上需要的文件或消息地址。下次继续这个主题时会带上记录。只写进度记录本身。';
const SUMMARY_LIMIT = 500;
const GIST_LIMIT = 140;
const RECENT_MESSAGE_LIMIT = 6;
const PLAN_LIMIT = 8;

const REASON_LABELS: Record<SessionEndReason, string> = {
  sealed: '原会话不可用，宿主静默封存（sealed）',
  adapter: '切换客户端（adapter）',
  account: '切换账号（account）',
  gone: '原会话已不存在（gone）',
  expired: '会话超过 15 天自动重开（expired）',
  prompt: '规则变化重开（prompt）',
  adopted: '接管了其他会话（adopted）',
};

const PLAN_STATE_LABELS: Record<string, string> = {
  doing: '在做',
  later: '记着',
  done: '做完',
  dropped: '不做了',
};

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

interface ListedPlan {
  id: string;
  title: string;
  state: string;
  assignee?: string;
  waiting?: { on: string; why: string };
  suspended?: boolean;
}

function clip(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const chars = [...normalized];
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : normalized;
}

function clipBlock(text: string, limit: number): string {
  const trimmed = text.trim();
  const chars = [...trimmed];
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : trimmed;
}

const AUTO_HANDOFF_HEADER = '[宿主自动结构化交接]';
const AUTO_HANDOFF_SPLIT = `\n\n---\n\n${AUTO_HANDOFF_HEADER}`;
const RECENT_SECTION_HEADING = '### 最近关键消息';
const SAFE_GENERIC_FAILURES = new Set([
  '原会话账号或额度不可用',
  '原会话服务商暂不可用',
  '原会话进度总结失败，由宿主静默封存',
]);

function mergeStructuredHandoff(existing: string, generated: string): string {
  const trimmed = existing.trim();
  if (!trimmed || trimmed.startsWith(AUTO_HANDOFF_HEADER)) return generated;
  const idx = trimmed.indexOf(AUTO_HANDOFF_SPLIT);
  const preserved = (idx >= 0 ? trimmed.slice(0, idx) : trimmed).trim();
  return preserved ? `${preserved}${AUTO_HANDOFF_SPLIT}${generated.slice(AUTO_HANDOFF_HEADER.length)}` : generated;
}

function inTurnFloor(message: Message, floor: string | null): boolean {
  return floor === null ? message.thread === null : message.id === floor || message.thread === floor;
}

export default function handoffPlugin(): Plugin {
  return {
    name: 'handoff',
    title: '会话续接',
    about: '记录主题进度并封存当前客户端会话。正常阈值或手动封存通过侧带请求避免刷屏；切换客户端、切换账号或原会话不可用时由宿主静默生成结构化交接。',
    group: '提示词',
    needs: ['a2a', 'instances', 'members', 'messages', 'topics', 'tools', 'entry', 'i18n'],
    start(ctx) {
      ctx.hook('topic.records', () => 'handoff');
      const a2a = ctx.get('a2a');
      const entry = ctx.get('entry');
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
      /** Serialize structured handoff writes per (topic, member) so an immediate opening turn awaits completion. */
      const writing = new Map<string, Promise<void>>();

      const enqueue = (key: string, task: () => Promise<void>): Promise<void> => {
        const prev = writing.get(key) ?? Promise.resolve();
        const next = prev.catch(() => {}).then(task);
        const tracked = next.finally(() => {
          if (writing.get(key) === tracked) writing.delete(key);
        });
        writing.set(key, tracked);
        return tracked;
      };

      const discardPendingRequest = (topicId: string, memberId: string) => {
        const key = `${topicId}:${memberId}`;
        const state = pending.get(key);
        if (!state) return;
        pending.delete(key);
        if (state === 'left') return;
        const req = messages.stored(state.requestId);
        if (req && req.deletedAt === undefined && !messages.readBy(state.requestId)) {
          a2a.markRead(topicId, memberId, state.requestId);
          messages.remove(state.requestId, 'handoff');
        }
      };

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
      const senderLabel = (message: Message) => {
        if (message.from.kind === 'member') return members.get(message.from.id)?.name ?? message.from.id;
        return message.from.kind === 'system' ? '系统' : message.from.id;
      };
      const latestTurnOf = (topicId: string, memberId: string): TurnRecord | undefined =>
        a2a.turns(topicId, { memberId, limit: 1 })[0];

      const collectOpenPlans = async (topicId: string, member: Member): Promise<string[]> => {
        if (!entry.ops(topicId).ops.some((op) => op.name === 'plans.list')) return [];
        try {
          const result = await entry.invoke('plans.list', { topic: topicId }, { topicId, member });
          if (!Array.isArray(result)) return [];
          const plans = (result as ListedPlan[])
            .filter((plan) => plan && (plan.state === 'doing' || plan.state === 'later'))
            .sort((a, b) => (a.state === 'doing' ? 0 : 1) - (b.state === 'doing' ? 0 : 1))
            .slice(0, PLAN_LIMIT);
          return plans.map((plan) => {
            const parts = [
              `- [${PLAN_STATE_LABELS[plan.state] ?? plan.state}] ${plan.title}（${plan.id}）`,
              plan.assignee ? `${members.get(plan.assignee)?.name ?? plan.assignee} 跟进` : '',
              plan.suspended ? '暂挂' : '',
              plan.waiting && !plan.suspended ? `等 ${members.get(plan.waiting.on)?.name ?? plan.waiting.on}：${clip(plan.waiting.why, 60)}` : '',
            ].filter(Boolean);
            return parts.join(' · ');
          });
        } catch {
          return [];
        }
      };

      /**
       * Collect recent messages relevant to this member.
       * - Without `scope` (writing the topic-level handoff file): only public messages (`visibleTo(..., null)`) are persisted,
       *   never scoped/private messages.
       * - With `scope` (opening turn injection): strictly filtered to the turn's floor and `visibleInTurn(..., visibility)`.
       */
      const collectRecentMessages = (
        topicId: string,
        memberId: string,
        scope?: { floor: string | null; visibility?: Message['visibility'] },
      ): string[] => {
        const pool = scope
          ? messages.floorBefore(topicId, Number.MAX_SAFE_INTEGER, memberId, scope.floor, scope.visibility)
          : messages.forMember(memberId).page(topicId, { limit: 30 });
        const relevant = pool.filter((message) =>
          message.deletedAt === undefined
          && message.status !== 'processing'
          && messageGist(message).trim()
          && (scope ? visibleInTurn(message.visibility, memberId, scope.visibility) : visibleTo(message.visibility, null))
          && ((message.from.kind === 'member' && message.from.id === memberId) || message.to.includes(memberId)));
        if (!relevant.length) return [];
        const picked = relevant.slice(-RECENT_MESSAGE_LIMIT);
        const pickedIds = new Set(picked.map((message) => message.id));
        const latestOwn = relevant.findLast((message) => message.from.kind === 'member' && message.from.id === memberId && message.status === 'completed');
        if (latestOwn && !pickedIds.has(latestOwn.id)) {
          picked.shift();
          picked.unshift(latestOwn);
          picked.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        }
        return picked.map((message) => {
          const where = message.thread ? `（楼 #${address.message(topicId, message.thread)}）` : '（主线）';
          return `- #${address.message(topicId, message.id)} ${senderLabel(message)}${where}：${clip(messageGist(message), GIST_LIMIT)}`;
        });
      };

      const projectOpeningNotes = (
        notes: string,
        topicId: string,
        memberId: string,
        floor: string | null,
        visibility: Message['visibility'],
      ): string => {
        const autoIndex = notes.startsWith(AUTO_HANDOFF_HEADER)
          ? 0
          : notes.indexOf(AUTO_HANDOFF_SPLIT);
        if (autoIndex < 0) return notes;
        const prefix = autoIndex === 0 ? '' : notes.slice(0, autoIndex);
        const autoBlock = autoIndex === 0 ? notes : notes.slice(autoIndex + '\n\n---\n\n'.length);
        const sections = autoBlock.split('\n\n');
        const filteredSections: string[] = [];
        const statusRefPattern = new RegExp(`#${address.message(topicId, '([^\\s）)]+)')}`);
        for (const section of sections) {
          if (section.startsWith(RECENT_SECTION_HEADING)) continue;
          if (section.startsWith(AUTO_HANDOFF_HEADER)) {
            const lines = section.split('\n').filter((line) => {
              if (!line.startsWith('- 上一轮状态：') && !line.startsWith('- 失败说明')) return true;
              const match = statusRefPattern.exec(line);
              if (!match) return true;
              const refMsg = messages.stored(match[1]!);
              return !!refMsg && refMsg.deletedAt === undefined
                && inTurnFloor(refMsg, floor)
                && visibleInTurn(refMsg.visibility, memberId, visibility);
            });
            lines.splice(1, 0, '- 以下是封存时记录，仅供回顾；当前约束以 summary.md 为准。');
            filteredSections.push(lines.join('\n'));
          } else {
            filteredSections.push(section);
          }
        }
        const scopedRecent = collectRecentMessages(topicId, memberId, { floor, visibility });
        if (scopedRecent.length) {
          filteredSections.push(`${RECENT_SECTION_HEADING}\n${scopedRecent.join('\n')}`);
        }
        const projectedAuto = filteredSections.join('\n\n');
        return prefix ? `${prefix}\n\n---\n\n${projectedAuto}` : projectedAuto;
      };

      const buildStructuredHandoff = async (opts: {
        topicId: string;
        memberId: string;
        sessionId?: string | null;
        adapter?: string;
        reason: SessionEndReason;
        failureNote?: string;
        failureReplyId?: string;
        at?: number;
      }): Promise<string | undefined> => {
        const topic = topics.get(opts.topicId);
        const member = members.get(opts.memberId);
        if (!topic || topic.deletedAt || topics.isArchived(opts.topicId) || !member) return undefined;
        const about = topics.describe(opts.topicId);
        const summaryAt = new Date().toISOString();
        const lastTurn = latestTurnOf(opts.topicId, opts.memberId);
        const lastReply = lastTurn ? messages.stored(lastTurn.replyId) : undefined;
        const sessionPointer = opts.sessionId ?? lastTurn?.sessionId ?? undefined;
        const meta: string[] = [
          AUTO_HANDOFF_HEADER,
          `- 封存原因：${REASON_LABELS[opts.reason]}`,
          ...(sessionPointer ? [`- 上一轮客户端会话：${sessionPointer}${opts.adapter ? `（适配器：${opts.adapter}）` : ''}`] : []),
          `- 时间：${new Date(opts.at ?? Date.now()).toISOString()}`,
        ];
        if (opts.failureNote?.trim()) {
          if (opts.failureReplyId) {
            const failureReply = messages.stored(opts.failureReplyId);
            if (!failureReply || !visibleTo(failureReply.visibility, null)) {
              const safeNote = SAFE_GENERIC_FAILURES.has(opts.failureNote.trim()) ? opts.failureNote.trim() : '原会话不可用，由宿主静默封存';
              meta.push(`- 失败说明：${safeNote}`);
            } else {
              meta.push(`- 失败说明（#${address.message(opts.topicId, failureReply.id)}）：${clip(opts.failureNote, 200)}`);
            }
          } else {
            meta.push(`- 失败说明：${clip(opts.failureNote, 200)}`);
          }
        } else if (lastTurn && (lastTurn.status === 'failed' || lastTurn.status === 'canceled') && lastReply && visibleTo(lastReply.visibility, null)) {
          const reason = lastTurn.error ? `：${clip(lastTurn.error, 160)}` : '';
          const stateLabel = lastTurn.status === 'failed' ? '失败' : '已取消';
          meta.push(`- 上一轮状态：${stateLabel}（#${address.message(opts.topicId, lastTurn.replyId)}）${reason}`);
        }

        const sections: string[] = [meta.join('\n')];
        if (about?.summary?.trim()) {
          sections.push(`### 主题摘要节选（${summaryAt}，仅供回顾；当前以 summary.md 为准）\n${clipBlock(about.summary, SUMMARY_LIMIT)}`);
        }
        const plans = await collectOpenPlans(opts.topicId, member);
        if (plans.length) {
          sections.push(`### 在途规划\n${plans.join('\n')}`);
        }
        const recent = collectRecentMessages(opts.topicId, opts.memberId);
        if (recent.length) {
          sections.push(`${RECENT_SECTION_HEADING}\n${recent.join('\n')}`);
        }
        return sections.join('\n\n');
      };

      const writeStructured = (opts: Parameters<typeof buildStructuredHandoff>[0]) => {
        const key = `${opts.topicId}:${opts.memberId}`;
        return enqueue(key, async () => {
          const text = await buildStructuredHandoff(opts);
          if (!text) return;
          const file = fileOf(opts.topicId, opts.memberId);
          const existing = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
          keep(opts.topicId, opts.memberId, mergeStructuredHandoff(existing, text));
        });
      };

      const fallbackSeal = async (topicId: string, memberId: string, failureNote?: string, failureReplyId?: string) => {
        discardPendingRequest(topicId, memberId);
        const sessionId = instances.session(topicId, memberId);
        const adapter = members.get(memberId)?.adapter;
        const written = writeStructured({ topicId, memberId, sessionId, adapter, reason: 'sealed', failureNote, failureReplyId });
        await instances.seal(topicId, memberId);
        await written;
        return { mode: 'silent' as const, ...(sessionId ? { sessionId } : {}) };
      };

      const sessionUnavailable = (topicId: string, memberId: string): { unavailable: boolean; reason?: string; replyId?: string } => {
        const member = members.get(memberId);
        if (!member?.enabled || !members.canReceive(memberId)) return { unavailable: true, reason: '成员已停用或当前不可接收' };
        if (!a2a.worksIn(topicId, memberId)) return { unavailable: true, reason: '成员当前不在本主题的成员名单里' };
        if (!instances.adapters().some((item) => item.name === member.adapter)) return { unavailable: true, reason: `适配器 ${member.adapter} 未加载` };
        const currentSession = instances.session(topicId, memberId);
        const lastTurn = latestTurnOf(topicId, memberId);
        if (lastTurn && lastTurn.status === 'failed'
          && (lastTurn.failure === 'account' || lastTurn.failure === 'provider')
          && (!currentSession || !lastTurn.sessionId || lastTurn.sessionId === currentSession)) {
          const lastReply = messages.stored(lastTurn.replyId);
          const publicReply = !!lastReply && visibleTo(lastReply.visibility, null);
          const fallbackLabel = lastTurn.failure === 'account' ? '原会话账号或额度不可用' : '原会话服务商暂不可用';
          return {
            unavailable: true,
            reason: publicReply ? (lastTurn.error ?? fallbackLabel) : fallbackLabel,
            ...(publicReply ? { replyId: lastReply.id } : {}),
          };
        }
        return { unavailable: false };
      };

      ctx.note('topic.context', { title: '本主题上次封存时记录的进度和下一步', when: '新会话或接管会话在本主题的首轮，且存在 handoff/<@名>.md 时' });
      ctx.note('turn.ended', { title: '成员记录进度后静默封存会话；侧带总结失败时自动兜底；上下文用到阈值时经侧带提醒成员记录。', when: '成员可覆盖客户端模板的默认阈值。' });
      ctx.note('session.ended', { title: '切换客户端、切换账号、原会话失效或过期时自动生成结构化交接记录。', when: '原会话非接管替换且未由本插件刚写入成员笔记时' });
      ctx.hook('topic.context', async ({ topicId, member, opening, floor = null, visibility }) => {
        if (!opening || !member) return;
        await writing.get(`${topicId}:${member.id}`);
        const file = fileOf(topicId, member.id);
        const raw = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
        if (!raw) return undefined;
        const notes = projectOpeningNotes(raw, topicId, member.id, floor, visibility);
        return notes ? `[本主题上次记录的进度和下一步]\n${notes}` : undefined;
      });

      ctx.effect(ctx.get('tools').register('hostlet', {
        name: 'handoff_now',
        plugin: 'handoff',
        description: '用 notes 记录本主题的目标、进度、下一步和关键决定。本轮结束后封存当前客户端会话，下次在本主题继续时带上记录。',
        input: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'], additionalProperties: false },
        run({ notes }, { topicId, member }) {
          if (!String(notes ?? '').trim()) throw new Error('进度记录不能为空');
          discardPendingRequest(topicId, member.id);
          keep(topicId, member.id, String(notes));
          pending.set(`${topicId}:${member.id}`, 'left');
          return '已记录本主题的进度。本轮结束后会封存当前会话，下次继续本主题时带上记录。';
        },
      }));

      const request = async (topicId: string, memberId: string, opts?: { immediate?: boolean }) => {
        const key = `${topicId}:${memberId}`;
        if (opts?.immediate) return fallbackSeal(topicId, memberId);
        const availability = sessionUnavailable(topicId, memberId);
        if (availability.unavailable) return fallbackSeal(topicId, memberId, availability.reason, availability.replyId);
        const existing = pending.get(key);
        if (existing) return { mode: 'requested' as const, ...(existing !== 'left' ? { requestId: existing.requestId } : {}) };
        try {
          const { message } = a2a.send({
            topicId,
            from: { kind: 'system', id: '会话续接' },
            targets: [memberId],
            visibility: 'shadow',
            content: REQUEST,
          });
          pending.set(key, { requestId: message.id });
          return { mode: 'requested' as const, requestId: message.id };
        } catch (error) {
          return fallbackSeal(topicId, memberId, errorText(error));
        }
      };

      ctx.on('session.ended', ({ topicId, memberId, sessionId, reason, adapter, at }) => {
        discardPendingRequest(topicId, memberId);
        if (reason === 'adopted' || reason === 'sealed') return;
        if (topics.get(topicId)?.deletedAt || topics.isArchived(topicId)) return;
        void writeStructured({ topicId, memberId, sessionId, adapter, reason, at });
      });

      ctx.on('turn.ended', ({ turn, message }) => {
        const key = `${turn.topicId}:${turn.memberId}`;
        const state = pending.get(key);
        if (state === 'left') {
          pending.delete(key);
          if (!topics.get(turn.topicId)?.deletedAt && !topics.isArchived(turn.topicId)) void instances.seal(turn.topicId, turn.memberId);
          return;
        }
        if (state) {
          // An independent reply may have claimed the request before a different reply closed the turn.
          const reply = message?.read.includes(state.requestId) ? message : messages.readBy(state.requestId);
          if (!reply && !turn.silent?.read.includes(state.requestId)) return;
          pending.delete(key);
          if (turn.status === 'failed') {
            if (!topics.get(turn.topicId)?.deletedAt && !topics.isArchived(turn.topicId)) {
              const safeSummaryFailure = turn.failure === 'account'
                ? '原会话账号或额度不可用'
                : turn.failure === 'provider'
                  ? '原会话服务商暂不可用'
                  : '原会话进度总结失败，由宿主静默封存';
              void fallbackSeal(turn.topicId, turn.memberId, safeSummaryFailure, turn.replyId);
            }
            return;
          }
          if (turn.status !== 'completed' || !reply?.content.trim()) return;
          keep(turn.topicId, turn.memberId, reply.content);
          void instances.seal(turn.topicId, turn.memberId);
          return;
        }
        // Use the same session context that the adapter reports to the execution panel.
        const limit = thresholdOf(members.get(turn.memberId));
        const { contextUsed, contextSize } = turn.usage ?? {};
        if (limit > 0 && contextUsed && contextSize && contextUsed / contextSize >= limit && turn.status === 'completed') {
          void request(turn.topicId, turn.memberId);
        }
      });

      ctx.effect(ctx.get('entry').op({
        name: 'instances.seal',
        about: '请成员通过侧带记录本主题进度并封存当前客户端会话；原会话不可用或指定 immediate 时由宿主静默生成结构化交接并直接封存。',
        input: object({
          id: { type: 'string', description: '主题编号' },
          memberId: { type: 'string', member: true, description: '要封存会话的成员' },
          immediate: { type: 'boolean', description: 'true 时不等待原会话总结，由宿主立即生成结构化交接并封存' },
        }, ['id', 'memberId']),
        http: ['POST', '/api/topics/:id/seal'],
        run({ id, memberId, immediate }) {
          if (!members.get(memberId)) throw new Error('没有这个成员');
          return request(id, memberId, { immediate });
        },
      }));
    },
  };
}
