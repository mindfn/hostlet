import { isDeepStrictEqual } from 'node:util';
import { ArgsError, errorText, HttpError, OWNER_ID, readJson, visibleTo, writeDocuments } from 'hostlet/sdk';
import type { Caller, Card, Ctx, Home, Message, PreparedOp, Sender } from 'hostlet/sdk';

/** One approval step as the card keeps it. */
export type ConsentStep = { op: string; args: unknown; targets?: string[]; subjects?: string[]; grant?: string | null };
type Requester = Caller & { member: NonNullable<Caller['member']> };

/** What the host itself saw the owner say: only a person's own console request records one. */
interface OwnerSaid {
  at: number;
  topicId: string;
  /** The version of the card the owner was looking at when choosing to reply to it. */
  rev?: number;
}
/** Owner words already relied on: when first used, the items they cover, and the card each became. */
interface Used {
  at: number;
  items?: { name: string; args: unknown }[];
  cards: (string | null)[];
}
interface State {
  said: Record<string, OwnerSaid>;
  used: Record<string, Used>;
}

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const sameSet = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((one) => b.includes(one));

/**
 * The owner's own words count as the owner's answer (RFC §十, phase 1a: the console). The host checks what it can
 * know for itself: that the owner said it, when, and which card the words reply to (at the version the owner saw);
 * whether the words mean yes is the member's reading, recorded on the card with a link to the words.
 */
export function consent(ctx: Ctx, home: Home, sender: Sender, send: {
  /** Send one approval card for this prepared step, as the approver would. */
  card(request: PreparedOp & { caller: Requester }): Message;
}) {
  const entry = ctx.get('entry');
  const cards = ctx.get('cards');
  const members = ctx.get('members');
  const messages = ctx.get('messages');
  const a2a = ctx.get('a2a');
  const config = ctx.get('config');
  const notices = ctx.get('notices');
  const file = home.path('plugins', 'host-api', 'consent.json');
  const state: State = home.checkOnly ? { said: {}, used: {} } : readJson<State>(file, { said: {}, used: {} });
  const save = () => {
    const cutoff = Date.now() - KEEP_MS;
    for (const [id, one] of Object.entries(state.said)) if (one.at < cutoff) delete state.said[id];
    for (const [id, one] of Object.entries(state.used)) if (one.at < cutoff) delete state.used[id];
    if (!home.checkOnly) writeDocuments(home, [{ path: file, value: state }]);
  };
  ctx.on('owner.said', ({ message, cardRev }) => {
    state.said[message.id] = { at: message.createdAt, topicId: message.topicId, ...(cardRev !== undefined ? { rev: cardRev } : {}) };
    save();
  });
  // What each turn was actually handed, batch by batch: a member was given the owner's words only if they were here.
  const handed = new Map<string, Set<string>>();
  ctx.hook('turn.init', ({ turnId, addressed }) => {
    const ids = handed.get(turnId) ?? new Set<string>();
    for (const id of addressed) ids.add(id);
    handed.set(turnId, ids);
    return undefined;
  });
  ctx.on('turn.ended', ({ turn }) => { handed.delete(turn.id); });

  const windowMs = () => Math.max(1, Number(config.get('settings', 'approval.consentWindow') ?? 30)) * 60_000;
  const ours = (id: string | null | undefined) => {
    const message = id ? cards.get(id) : undefined;
    return message && message.from.kind === sender.kind && message.from.id === sender.id ? message : undefined;
  };
  /** The card these words answer: the one replied to, or else the head of the floor they were said in. */
  const answered = (message: Message) => message.replyTo ? ours(message.replyTo) : ours(message.thread);

  /** The owner's words, checked: said by the owner in the console, still there, visible to this member, not stale. */
  const words = (id: string, member: Requester['member']) => {
    const said = state.said[id];
    const message = messages.get(id);
    if (!said || !message || message.from.id !== OWNER_ID) throw new HttpError(403, '这条消息不是宿主核实过的机主原话');
    if (!visibleTo(message.visibility, member.id)) throw new HttpError(403, '这条机主原话你看不到');
    const first = state.used[id]?.at ?? Date.now();
    if (first - said.at > windowMs()) throw new HttpError(409, `机主这句话已超过 ${windowMs() / 60_000} 分钟时效，请在原会话再确认一次`);
    return { said, message };
  };

  /**
   * Why one step cannot be settled on the owner's words. The step is checked as frozen, as the unapproved requester,
   * against what holds now: it still needs the owner, it still is what was asked, and it is bound to a snapshot.
   */
  const stepProblem = (step: ConsentStep, requester: Requester): string | undefined => {
    let prepared: PreparedOp;
    try {
      prepared = entry.prepare(step.op, step.args, { member: requester.member, topicId: requester.topicId }, { resolved: true });
    } catch (error) {
      return `${step.op} 现在不能这样执行（${errorText(error)}），请机主在卡上处理`;
    }
    const { op } = prepared;
    if (prepared.inputs?.length) return `${op.name} 需要机主在卡上补填，不能凭原话结算`;
    if (op.signers) return `${op.name} 指定了签名人，不能凭原话结算`;
    const declared = op.consent?.(prepared.args as never);
    if (declared) return declared;
    if (prepared.outside) return `${op.name} 超出了你所在主题的直接操作范围，请机主在卡上处理`;
    if (!prepared.needsApproval) return `${op.name} 现在不需要机主批准，直接调用即可`;
    const binding = prepared.binding ?? prepared.grant?.key;
    if (!(op.bind || op.grant) || !binding) return `${op.name} 没有可核对的对象快照，请机主在卡上处理`;
    if (step.grant !== undefined && binding !== step.grant) return '批准的对象已经变了，请按现在的对象重新提请';
    if (!isDeepStrictEqual(prepared.args, step.args)) return '参数已经变了，请重新提请';
    if (!sameSet(prepared.targets, step.targets)) return '受影响的主题已经变了，请重新提请';
    if (!sameSet(prepared.subjects, step.subjects)) return '受影响的成员已经变了，请重新提请';
    return undefined;
  };
  const cardProblem = (card: Message, requester: Requester): string | undefined => {
    const part = card.parts[0] as Card;
    if (part.options?.length) return '方案卡要机主选定方案，不能凭原话结算';
    const steps = part.data?.steps as ConsentStep[] | undefined;
    if (!steps?.length) return '这张卡没有可执行的步骤';
    if (part.items?.some((item) => item.inputs?.length)) return '这张卡需要机主补填，不能凭原话结算';
    for (const step of steps) {
      const problem = stepProblem(step, requester);
      if (problem) return problem;
    }
    return undefined;
  };

  /** Answer the card as the owner on these words; the step then runs exactly as after a click. */
  const settle = (card: Message, evidence: string, member: Requester['member']) => {
    const part = card.parts[0] as Card;
    cards.answer(card.id, OWNER_ID, { rev: part.rev, approved: true, consent: { evidence, relayedBy: member.id } });
    notices.add({
      key: `approval.consent:${card.id}`, from: sender, open: `chat-${card.topicId}/${card.id}`,
      text: `已按你的原话批准「${part.title}」（${member.name} 代办），执行结果见原卡。`,
    });
  };
  const record = (evidence: string, used: Used) => {
    state.used[evidence] = used;
    save();
  };

  ctx.effect(entry.op({
    name: 'host.approval_consent', about: '凭机主本人的原话结算他回复的那张审批卡（等同机主点了批准）。consent 是机主那条消息的编号。只有这张卡的提请成员能用；成员须自己理解原话确实是同意，有歧义先追问。',
    input: { type: 'object', properties: { consent: { type: 'string', description: '机主原话的消息编号' } }, required: ['consent'], additionalProperties: false },
    http: ['POST', '/api/approvals/consent'], agent: true,
    run({ consent: evidence }: { consent: string }, caller: Caller) {
      const member = caller.member;
      if (!member) throw new HttpError(403, '由成员代为结算');
      const { said, message } = words(evidence, member);
      const card = answered(message);
      if (!card) throw new HttpError(409, '这句原话没有回复某张审批卡；先说后提请用 host.approval_propose 带上 consent');
      const part = card.parts[0] as Card;
      if (part.by !== member.id) throw new HttpError(403, '只有这张卡的提请成员能凭原话结算它');
      if (part.state !== 'pending') {
        if (part.answer?.evidence === evidence) return `审批卡 ${card.id} 已按这句原话结算过，结果见原卡。`;
        throw new HttpError(409, part.state === 'answered' ? '这张卡已经答过了' : '这张卡已经关了');
      }
      if (said.rev === undefined || said.rev !== part.rev) throw new HttpError(409, '机主回复时看到的不是这张卡的当前版本，请机主看过新版再确认');
      const problem = cardProblem(card, { ...caller, member, topicId: card.topicId });
      if (problem) throw new HttpError(409, problem);
      const used = state.used[evidence] ?? { at: Date.now(), cards: [] };
      if (!used.cards.includes(card.id)) used.cards.push(card.id);
      record(evidence, used);
      settle(card, evidence, member);
      return `已按机主原话批准审批卡 ${card.id}，宿主正在执行，结果会写回原卡。`;
    },
  }));

  ctx.effect(entry.op({
    name: 'host.approval_propose', about: '把要机主批准的几项操作各发一张审批卡。不带 consent 时等机主回复或点卡；机主先说了要做什么、这句话是交给你这一轮的时，带上 consent（那条消息的编号）一次列齐，立即按原话批准。',
    input: {
      type: 'object',
      properties: {
        items: { type: 'array', minItems: 1, items: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'], additionalProperties: false } },
        why: { type: 'string', description: '给机主看的理由' },
        consent: { type: 'string', description: '机主原话的消息编号（先说后提时）' },
      },
      required: ['items', 'why'], additionalProperties: false,
    },
    http: ['POST', '/api/approvals/propose'], agent: true,
    run({ items, why, consent: evidence }: { items: { name: string; args?: object }[]; why: string; consent?: string }, caller: Caller) {
      const member = caller.member;
      if (!member || !caller.topicId) throw new HttpError(403, '由成员在主题里提请');
      if (!why.trim()) throw new ArgsError('写一句给机主看的理由（why）');
      const requester: Requester = { ...caller, member, why: why.trim() };
      if (!evidence) {
        const sent = items.map(({ name, args }) => send.card({ ...entry.prepare(name, args ?? {}, requester), caller: requester }));
        return `已提请审批（${sent.map((one) => one.id).join('、')}），机主回复同意或点卡后执行。`;
      }
      const { said, message } = words(evidence, member);
      if (said.topicId !== caller.topicId) throw new HttpError(403, '机主原话不在这个主题');
      if (answered(message)) throw new HttpError(409, '这句原话回复的是一张审批卡，请用 host.approval_consent');
      const turn = a2a.live(caller.topicId).find((one) => one.memberId === member.id);
      if (!turn || !handed.get(turn.turnId)?.has(evidence)) throw new HttpError(403, '这句原话不是投递给你这一轮的，不能代为提请');
      // Retrying after an interruption continues the same list: cards already sent are reused, never sent again.
      const used: Used = state.used[evidence] ?? { at: Date.now(), items: items.map(({ name, args }) => ({ name, args: args ?? {} })), cards: [] };
      if (!used.items || !isDeepStrictEqual(used.items, items.map(({ name, args }) => ({ name, args: args ?? {} })))) {
        throw new HttpError(409, '这句原话已经用于另一份清单，先说后提要一次列齐');
      }
      const prepared = used.items.map(({ name, args }, i) => used.cards[i] ? undefined : entry.prepare(name, args, requester));
      for (const one of prepared) {
        if (!one) continue;
        const step: ConsentStep = { op: one.op.name, args: one.args, ...(one.targets ? { targets: one.targets } : {}), ...(one.subjects ? { subjects: one.subjects } : {}) };
        const problem = stepProblem(step, requester);
        if (problem) throw new HttpError(409, problem);
      }
      record(evidence, used);
      const results: string[] = [];
      for (const [i, one] of prepared.entries()) {
        if (one) {
          used.cards[i] = send.card({ ...one, caller: requester }).id;
          record(evidence, used);
        }
        const card = cards.get(used.cards[i]!)!;
        const part = card.parts[0] as Card;
        if (part.state === 'pending') {
          settle(card, evidence, member);
          results.push(`${card.id} 已按原话批准`);
        } else {
          results.push(`${card.id} 已${part.state === 'answered' ? '结算' : '关闭'}，不再重复`);
        }
      }
      return `${results.join('；')}。执行结果写回各自的卡。`;
    },
  }));
}
