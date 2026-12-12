import { ArgsError, HttpError, OWNER_ID, readJson, visibleTo, writeDocuments } from 'hostlet/sdk';
import type { Caller, Card, Ctx, Home, Message, PreparedOp, Sender } from 'hostlet/sdk';

/** One approval step as the card keeps it. */
export type ConsentStep = { op: string; args: unknown; targets?: string[]; grant?: string | null };

/** What the host itself saw the owner say: only a person's own console request records one. */
interface OwnerSaid {
  at: number;
  topicId: string;
  /** The version of the card the owner was looking at when replying to it. */
  rev?: number;
  /** The owner's own channel it came through (a plugin member id); the console when absent. */
  via?: string;
}
interface State {
  said: Record<string, OwnerSaid>;
  /** Owner words already relied on: when they were first used, and for which cards. */
  used: Record<string, { at: number; cards: string[] }>;
}

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const sameSet = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((one) => b.includes(one));

/**
 * The owner's own words count as the owner's answer (RFC §十). The host only checks what it can know for itself:
 * that the owner said it (and when, and to which card or proposal); whether the words mean yes is the member's
 * reading, which the card records with a link to the words, and which the owner is told about afterwards.
 */
export function consent(ctx: Ctx, home: Home, sender: Sender, send: {
  /** Send a card holding these already prepared steps, as the approver would. */
  proposal(requester: Caller & { member: NonNullable<Caller['member']> }, prepared: PreparedOp[], why: string): Message;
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
  ctx.on('owner.said', ({ message, cardRev, via }) => {
    // A channel shows the owner the card as it is when delivered; what they reply to is that card at reply time.
    const replied = via && message.replyTo ? ours(message.replyTo) : undefined;
    const rev = cardRev ?? (replied ? (replied.parts[0] as Card).rev : undefined);
    state.said[message.id] = { at: message.createdAt, topicId: message.topicId, ...(rev !== undefined ? { rev } : {}), ...(via ? { via } : {}) };
    save();
  });

  const windowMs = () => Math.max(1, Number(config.get('settings', 'approval.consentWindow') ?? 30)) * 60_000;
  /** The card these words answer: the one replied to, or else the head of the floor they were said in. */
  const answered = (message: Message) => message.replyTo ? ours(message.replyTo) : ours(message.thread);
  const ours = (id: string | null | undefined) => {
    const message = id ? cards.get(id) : undefined;
    return message && message.from.kind === sender.kind && message.from.id === sender.id ? message : undefined;
  };

  /** The owner's words, checked: said by the owner here, still there, visible to this member, and not stale. */
  const words = (id: string, member: NonNullable<Caller['member']>) => {
    const said = state.said[id];
    const message = messages.get(id);
    if (!said || !message || (said.via ? message.from.id !== said.via : message.from.id !== OWNER_ID)) throw new HttpError(403, '这条消息不是宿主核实过的机主原话');
    if (!visibleTo(message.visibility, member.id)) throw new HttpError(403, '这条机主原话你看不到');
    const first = state.used[id]?.at ?? Date.now();
    if (first - said.at > windowMs()) throw new HttpError(409, `机主这句话已超过 ${windowMs() / 60_000} 分钟时效，请在原会话再确认一次`);
    return { said, message };
  };

  /** Why these steps cannot be settled on the owner's words, when they cannot. */
  const refusal = (prepared: PreparedOp): string | undefined => {
    if (prepared.inputs?.length) return `${prepared.op.name} 需要机主在卡上补填，不能凭原话结算`;
    if (prepared.op.signers) return `${prepared.op.name} 指定了签名人，不能凭原话结算`;
    return prepared.op.consent?.(prepared.args as never);
  };

  const settle = (card: Message, evidence: string, member: NonNullable<Caller['member']>) => {
    const part = card.parts[0] as Card;
    const used = state.used[evidence] ?? { at: Date.now(), cards: [] };
    if (!used.cards.includes(card.id)) used.cards.push(card.id);
    state.used[evidence] = used;
    save();
    cards.answer(card.id, OWNER_ID, { rev: part.rev, approved: true, consent: { evidence, relayedBy: member.id } });
    notices.add({
      key: `approval.consent:${card.id}`, from: sender,
      text: `${member.name} 按你在消息 ${evidence} 里的原话，批准并执行了审批卡 ${card.id}「${part.title}」。如果不是这个意思，请在原卡查看结果并撤回或回滚。`,
    });
    return `已按机主原话批准审批卡 ${card.id}，宿主正在执行，结果会写回原卡。`;
  };

  ctx.effect(entry.op({
    name: 'host.approval_consent', about: '凭机主本人的原话结算他回复的那张审批卡（等同机主点了批准）。consent 是机主那条消息的编号；成员须自己理解原话确实是同意，有歧义先追问。',
    input: { type: 'object', properties: { consent: { type: 'string', description: '机主原话的消息编号' } }, required: ['consent'], additionalProperties: false },
    http: ['POST', '/api/approvals/consent'], agent: true,
    run({ consent: evidence }: { consent: string }, caller: Caller) {
      const member = caller.member;
      if (!member) throw new HttpError(403, '由成员代为结算');
      const { said, message } = words(evidence, member);
      const card = answered(message);
      if (!card) throw new HttpError(409, '这句原话没有回复某张审批卡；先说后提请用 host.approval_propose 带上 consent');
      const part = card.parts[0] as Card;
      if (part.state !== 'pending') {
        if (part.answer?.evidence === evidence) return `审批卡 ${card.id} 已按这句原话结算过。`;
        throw new HttpError(409, part.state === 'answered' ? '这张卡已经答过了' : '这张卡已经关了');
      }
      if (said.rev === undefined || said.rev !== part.rev) throw new HttpError(409, '机主回复时看到的不是这张卡的当前版本，请机主看过新版再确认');
      if (part.by !== member.id) throw new HttpError(403, '只有这张卡的提请成员能凭原话结算它');
      if (part.options?.length) throw new HttpError(409, '方案卡要机主选定方案，不能凭原话结算');
      const steps = part.data?.steps as ConsentStep[] | undefined;
      if (!steps?.length) throw new HttpError(409, '这张卡没有可执行的步骤');
      let needed = false;
      for (const [i, step] of steps.entries()) {
        if (part.items?.[i]?.inputs?.length) throw new HttpError(409, '这张卡需要机主补填，不能凭原话结算');
        const prepared = entry.prepare(step.op, step.args, { member, topicId: card.topicId, why: '机主原话' });
        const refused = refusal(prepared);
        if (refused) throw new HttpError(409, refused);
        const binding = prepared.binding ?? prepared.grant?.key ?? null;
        if (step.grant !== undefined && binding !== step.grant) throw new HttpError(409, '批准的对象已经变了，请按现在的对象重新提请');
        if (!sameSet(prepared.targets, step.targets)) throw new HttpError(409, '受影响的主题已经变了，请重新提请');
        needed ||= !!prepared.needsApproval;
      }
      if (!needed) throw new HttpError(409, '这件事现在不需要批准，直接调用即可');
      return settle(card, evidence, member);
    },
  }));

  ctx.effect(entry.op({
    name: 'host.approval_propose', about: '一次列出要机主批准的几项操作，发成一张审批卡。不带 consent 时等机主回复或点卡；机主先说了要做什么、这一轮由那句话交给你时，带上 consent（那条消息的编号）立即按原话批准。',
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
      const requester = { ...caller, member, why };
      const prepared = items.map(({ name, args }) => entry.prepare(name, args ?? {}, requester));
      if (evidence) {
        const { said, message } = words(evidence, member);
        if (state.used[evidence]) throw new HttpError(409, '这句原话已经用过了，先说后提要一次列齐');
        if (answered(message)) throw new HttpError(409, '这句原话回复的是一张审批卡，请用 host.approval_consent');
        if (said.topicId !== caller.topicId) throw new HttpError(403, '机主原话不在这个主题');
        const turn = a2a.live(caller.topicId).find((one) => one.memberId === member.id);
        if (!message.to.includes(member.id) || !turn || (turn.replyTo !== evidence && !turn.read.includes(evidence))) {
          throw new HttpError(403, '这句原话不是交给你这一轮的，不能代为提请');
        }
        for (const one of prepared) {
          const refused = refusal(one);
          if (refused) throw new HttpError(409, refused);
        }
      }
      const card = send.proposal(requester, prepared, why.trim());
      return evidence ? settle(card, evidence, member) : `已提请审批（消息 ${card.id}），机主回复同意或点卡后执行。`;
    },
  }));
}
