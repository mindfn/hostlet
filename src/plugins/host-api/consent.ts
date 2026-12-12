import { isDeepStrictEqual } from 'node:util';
import { errorText, HttpError, OWNER_ID, readJson, visibleTo, writeDocuments } from 'hostlet/sdk';
import type { Caller, Card, Ctx, Home, Message, PreparedOp, Sender } from 'hostlet/sdk';

/** One approval step as the card keeps it. */
export type ConsentStep = { op: string; args: unknown; targets?: string[]; subjects?: string[]; grant?: string | null };
type Requester = Caller & { member: NonNullable<Caller['member']> };

/** What the host itself saw the owner say: a person's own console request, or the owner's own channel. */
interface OwnerSaid {
  at: number;
  topicId: string;
  /** The message the owner replied to directly, as sent; for an unquoted channel reply, the one card it could answer. */
  answered?: string;
  /** The owner's channel (a plugin member id), the binding it came through, its event id and the platform time. */
  via?: string;
  binding?: string;
  event?: string;
  platformAt?: number;
}
interface State {
  said: Record<string, OwnerSaid>;
  /** The latest binding each owner channel has said words under: words under an earlier one no longer count. */
  bindings?: Record<string, string>;
}

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const sameSet = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((one) => b.includes(one));

/**
 * The owner's own words count as the owner's answer to a card (RFC §十, phase 1a: replying to a card in the
 * console). The host checks only what it can know for itself: the owner said it, replying directly to that card,
 * after the card was sent and before it ever changed, within the window. Whether the words mean yes is the
 * requester's reading, recorded on the card with a link to the words.
 */
export function consent(ctx: Ctx, home: Home, sender: Sender) {
  const entry = ctx.get('entry');
  const cards = ctx.get('cards');
  const messages = ctx.get('messages');
  const config = ctx.get('config');
  const notices = ctx.get('notices');
  const file = home.path('plugins', 'host-api', 'consent.json');
  const state: State = home.checkOnly ? { said: {} } : readJson<State>(file, { said: {} });
  const save = () => {
    // Kept at least as long as the configured window allows the words to be used.
    const cutoff = Date.now() - Math.max(KEEP_MS, windowMs());
    for (const [id, one] of Object.entries(state.said)) if (one.at < cutoff) delete state.said[id];
    if (!home.checkOnly) writeDocuments(home, [{ path: file, value: state }]);
  };
  ctx.on('owner.said', ({ message, answered, via, binding, event, at }) => {
    // An unquoted short reply in the owner's private chat answers the one card waiting there when it arrives, if
    // there is exactly one; otherwise it answers none. This is decided now, not when someone settles later.
    const reply = answered ?? (via ? only(message) : undefined);
    state.said[message.id] = {
      at: message.createdAt, topicId: message.topicId, ...(reply ? { answered: reply } : {}),
      ...(via ? { via } : {}), ...(binding ? { binding } : {}), ...(event ? { event } : {}), ...(at !== undefined ? { platformAt: at } : {}),
    };
    if (via && binding) state.bindings = { ...state.bindings, [via]: binding };
    save();
  });
  const only = (message: Message) => {
    const waiting = cards.pending({ topicId: message.topicId, from: sender }).filter((one) => {
      const part = one.parts[0] as Card;
      return part.rev === 0 && one.seq !== null && message.seq !== null && one.seq < message.seq;
    });
    return waiting.length === 1 ? waiting[0]!.id : undefined;
  };

  const windowMs = () => Math.max(1, Number(config.get('settings', 'approval.consentWindow') ?? 30)) * 60_000;
  const ours = (id: string | undefined) => {
    const message = id ? cards.get(id) : undefined;
    return message && message.from.kind === sender.kind && message.from.id === sender.id ? message : undefined;
  };

  /**
   * Why one step cannot be settled on the owner's words. Checked as frozen, as the unapproved requester, against
   * what holds now: it still needs the owner, it still is what was asked, and the card holds the snapshot it was
   * asked for, which the current object still matches.
   */
  const stepProblem = (step: ConsentStep, requester: Requester): string | undefined => {
    if (typeof step.grant !== 'string') return `${step.op} 这张卡没有记下当时的对象快照，请重新提请，或由机主在卡上处理`;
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
    if ((prepared.binding ?? prepared.grant?.key) !== step.grant) return '批准的对象已经变了，请按现在的对象重新提请';
    if (!isDeepStrictEqual(prepared.args, step.args)) return '参数已经变了，请重新提请';
    if (!sameSet(prepared.targets, step.targets)) return '受影响的主题已经变了，请重新提请';
    if (!sameSet(prepared.subjects, step.subjects)) return '受影响的成员已经变了，请重新提请';
    return undefined;
  };

  ctx.effect(entry.op({
    name: 'host.approval_consent', about: '机主直接回复了你提请的审批卡并表示同意时，凭这句原话结算那张卡（等同机主点了批准）。consent 是机主那条回复的消息编号。只有提请成员能用；要先确认原话确实是同意，有歧义先追问。',
    input: { type: 'object', properties: { consent: { type: 'string', description: '机主原话的消息编号' } }, required: ['consent'], additionalProperties: false },
    http: ['POST', '/api/approvals/consent'], agent: true,
    run({ consent: evidence }: { consent: string }, caller: Caller) {
      const member = caller.member;
      if (!member) throw new HttpError(403, '由成员代为结算');
      const said = state.said[evidence];
      const message = messages.get(evidence);
      if (!said || !message || message.from.id !== (said.via ?? OWNER_ID)) throw new HttpError(403, '这条消息不是宿主核实过的机主原话');
      if (said.via && said.binding !== state.bindings?.[said.via]) throw new HttpError(409, '这条原话来自已更换的渠道绑定，请机主在现在的会话里再确认一次');
      if (!visibleTo(message.visibility, member.id)) throw new HttpError(403, '这条机主原话你看不到');
      const card = ours(said.answered);
      if (!card) throw new HttpError(409, '这句原话不是直接回复某张审批卡的，凭原话只能结算机主直接回复的那张卡');
      const part = card.parts[0] as Card;
      if (part.by !== member.id) throw new HttpError(403, '只有这张卡的提请成员能凭原话结算它');
      if (part.state !== 'pending') {
        if (part.answer?.evidence === evidence) return `审批卡 ${card.id} 已按这句原话结算过，结果见原卡。`;
        throw new HttpError(409, part.state === 'answered' ? '这张卡已经答过了' : '这张卡已经关了');
      }
      if (Date.now() - said.at > windowMs()) throw new HttpError(409, `机主这句话已超过 ${windowMs() / 60_000} 分钟时效，请在原会话再确认一次`);
      // Only a card that never changed since it was sent: what the owner answered is what it says now.
      if (part.rev !== 0) throw new HttpError(409, '这张卡发出后改过，不能凭原话结算；请机主在卡上处理，或重新提请');
      if (message.topicId !== card.topicId || message.seq === null || card.seq === null || message.seq <= card.seq) {
        throw new HttpError(409, '这句原话不在这张卡之后，不能凭它结算');
      }
      if (part.options?.length) throw new HttpError(409, '方案卡要机主选定方案，不能凭原话结算');
      if (part.items?.some((item) => item.inputs?.length)) throw new HttpError(409, '这张卡需要机主补填，不能凭原话结算');
      const steps = part.data?.steps as ConsentStep[] | undefined;
      if (!steps?.length) throw new HttpError(409, '这张卡没有可执行的步骤');
      const requester: Requester = { ...caller, member, topicId: card.topicId };
      for (const step of steps) {
        const problem = stepProblem(step, requester);
        if (problem) throw new HttpError(409, problem);
      }
      cards.answer(card.id, OWNER_ID, { rev: part.rev, approved: true, consent: { evidence, relayedBy: member.id } });
      notices.add({
        key: `approval.consent:${card.id}`, from: sender, open: `chat-${card.topicId}/${card.id}`,
        text: `已按你的原话批准「${part.title}」（${member.name} 代办），执行结果见原卡。`,
      });
      return `已按机主原话批准审批卡 ${card.id}，宿主正在执行，结果会写回原卡。`;
    },
  }));
}
