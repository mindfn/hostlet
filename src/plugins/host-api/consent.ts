import { isDeepStrictEqual } from 'node:util';
import { ArgsError, errorText, HttpError, OWNER_ID, readJson, visibleTo, writeDocuments } from 'hostlet/sdk';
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
/** Owner words handed to a member's turn in its input (the delivery batch), and so entrusted to it. */
interface Handed { member: string; topicId: string; turnId: string }
/**
 * A frozen list of steps a member asked for: proposed as a message the owner can answer as a whole, or on owner
 * words said first. Each item is kept as checked when frozen and always becomes the same one card.
 */
interface List { at: number; member: string; topicId: string; items: ConsentStep[]; cards: (string | null)[]; words?: string }
interface State {
  said: Record<string, OwnerSaid>;
  handed?: Record<string, Handed>;
  /** Lists by the message the owner answers (a proposal) or by the owner words they were made on. */
  lists?: Record<string, List>;
  /** The latest binding each owner channel has said words under: words under an earlier one no longer count. */
  bindings?: Record<string, string>;
  /** What each owner channel confirmed the platform showed in the owner's chat, in order. */
  delivered?: Record<string, { message: string; at: number; binding?: string; rev?: number }[]>;
}

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The arguments as the owner may see them: a field the schema marks secret says only that it changes. */
function shown(schema: { properties?: Record<string, unknown>; secret?: boolean } | undefined, value: unknown): unknown {
  if (schema?.secret) return '（已改，内容不显示）';
  if (!value || typeof value !== 'object' || Array.isArray(value) || !schema?.properties) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, shown(schema.properties![key] as typeof schema, one)]));
}
const sameSet = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((one) => b.includes(one));

/**
 * The owner's own words count as the owner's answer to a card (RFC §十, phase 1a: replying to a card in the
 * console). The host checks only what it can know for itself: the owner said it, replying directly to that card,
 * after the card was sent and before it ever changed, within the window. Whether the words mean yes is the
 * requester's reading, recorded on the card with a link to the words.
 */
export function consent(ctx: Ctx, home: Home, sender: Sender,
  /** Send one approval card for this prepared step, keeping `data` on it, as the approver would. */
  sendCard: (request: PreparedOp & { caller: Caller }, data: Record<string, unknown>) => Message) {
  const entry = ctx.get('entry');
  const cards = ctx.get('cards');
  const messages = ctx.get('messages');
  const a2a = ctx.get('a2a');
  const members = ctx.get('members');
  const config = ctx.get('config');
  const notices = ctx.get('notices');
  const file = home.path('plugins', 'host-api', 'consent.json');
  const state: State = home.checkOnly ? { said: {} } : readJson<State>(file, { said: {} });
  const save = () => {
    // Kept at least as long as the configured window allows the words to be used.
    const cutoff = Date.now() - Math.max(KEEP_MS, windowMs());
    for (const [id, one] of Object.entries(state.said)) {
      if (one.at >= cutoff) continue;
      delete state.said[id];
      delete state.handed?.[id];
      delete state.lists?.[id];
    }
    if (!home.checkOnly) writeDocuments(home, [{ path: file, value: state }]);
  };
  ctx.on('owner.said', ({ message, answered, via, binding, event, at }) => {
    // An unquoted short reply in the owner's private chat answers the one card waiting there when it arrives, if
    // there is exactly one; otherwise it answers none. This is decided now, not when someone settles later.
    const reply = answered ?? (via ? only(message, via, binding) : undefined);
    state.said[message.id] = {
      at: message.createdAt, topicId: message.topicId, ...(reply ? { answered: reply } : {}),
      ...(via ? { via } : {}), ...(binding ? { binding } : {}), ...(event ? { event } : {}), ...(at !== undefined ? { platformAt: at } : {}),
    };
    if (via && binding) state.bindings = { ...state.bindings, [via]: binding };
    save();
  });
  // The batches each turn is handed: owner words in one are entrusted to that member, kept across a restart.
  ctx.hook('turn.init', ({ topicId, turnId, member, addressed }) => {
    const given = addressed.filter((id) => state.said[id] && !state.handed?.[id]);
    if (!given.length) return undefined;
    state.handed ??= {};
    for (const id of given) state.handed[id] = { member: member.id, topicId, turnId };
    save();
    return undefined;
  });
  /** Whether a delivered message is still something waiting for the owner: a pending card of ours, or an unsettled list. */
  const stillWaiting = (id: string) => {
    const card = ours(id);
    if (card) return (card.parts[0] as Card).state === 'pending';
    const list = state.lists?.[id];
    return !!list && !list.words && list.cards.some((one) => !one);
  };
  // Only what waits for the owner is kept, for as long as it waits: ordinary chat never pushes a pending item out.
  ctx.on('owner.delivered', ({ via, message, at, binding, rev }) => {
    if (!stillWaiting(message)) return;
    const kept = (state.delivered?.[via] ?? []).filter((one) => stillWaiting(one.message));
    state.delivered = { ...state.delivered, [via]: [...kept, { message, at, ...(binding ? { binding } : {}), ...(rev !== undefined ? { rev } : {}) }] };
    save();
  });
  /**
   * What an unquoted reply in the owner's chat answers: the one thing still waiting that the channel confirmed the
   * platform showed in that chat, under the same binding, before the words arrived (a card still at the version
   * shown, or a list not yet settled); else nothing. Being on a recipient list is not being shown.
   */
  const only = (message: Message, via: string, binding: string | undefined) => {
    const shownThere = (state.delivered?.[via] ?? []).filter((one) => one.at <= message.createdAt && one.binding === binding);
    const waiting = new Set<string>();
    for (const one of shownThere) {
      const card = ours(one.message);
      if (card) {
        const part = card.parts[0] as Card;
        if (card.topicId === message.topicId && part.state === 'pending' && part.rev === 0 && (one.rev ?? 0) === part.rev) waiting.add(card.id);
        continue;
      }
      const list = state.lists?.[one.message];
      if (list && !list.words && list.topicId === message.topicId && list.cards.some((id) => !id)) waiting.add(one.message);
    }
    return waiting.size === 1 ? [...waiting][0] : undefined;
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

  /** Answer the card as the owner on these words; the step then runs exactly as after a click. */
  const settle = (card: Message, evidence: string, member: Requester['member']) => {
    const part = card.parts[0] as Card;
    cards.answer(card.id, OWNER_ID, { rev: part.rev, approved: true, consent: { evidence, relayedBy: member.id } });
    notices.add({
      key: `approval.consent:${card.id}`, from: sender, open: `chat-${card.topicId}/${card.id}`,
      text: `已按你的原话批准「${part.title}」（${member.name} 代办），执行结果见原卡。`,
    });
  };

  /**
   * The owner's words, checked: said by the owner (console, or a channel still bound to them as it was), visible to
   * this member, within the window counted from when they were said on the platform — a backlog or a redelivery
   * does not make old words new.
   */
  const words = (evidence: string, member: Requester['member']) => {
    const said = state.said[evidence];
    const message = messages.get(evidence);
    if (!said || !message || message.from.id !== (said.via ?? OWNER_ID)) throw new HttpError(403, '这条消息不是宿主核实过的机主原话');
    if (said.via) {
      if (!members.ownerChannels().includes(said.via)) throw new HttpError(409, '这条原话来自已解绑的渠道，请机主在现在的会话里再确认一次');
      if (said.binding !== state.bindings?.[said.via]) throw new HttpError(409, '这条原话来自已更换的渠道绑定，请机主在现在的会话里再确认一次');
      if (said.platformAt === undefined) throw new HttpError(409, '渠道没有给出这句话的原始时间，无法核对时效，请机主在卡上处理');
    }
    if (!visibleTo(message.visibility, member.id)) throw new HttpError(403, '这条机主原话你看不到');
    const spoken = said.via ? said.platformAt! : said.at;
    const first = Object.values(state.lists ?? {}).find((list) => list.words === evidence)?.at ?? Date.now();
    if (first - spoken > windowMs()) throw new HttpError(409, `机主这句话已超过 ${windowMs() / 60_000} 分钟时效，请在原会话再确认一次`);
    return { said, message };
  };

  /** Freeze the items as checked now: normalized arguments, scope and the object snapshot each is for. */
  const freeze = (items: { name: string; args?: object }[], requester: Requester): ConsentStep[] => items.map(({ name, args }) => {
    const prepared = entry.prepare(name, args ?? {}, requester);
    const step: ConsentStep = {
      op: prepared.op.name, args: prepared.args, ...(prepared.targets ? { targets: prepared.targets } : {}),
      ...(prepared.subjects ? { subjects: prepared.subjects } : {}), grant: prepared.binding ?? prepared.grant?.key ?? null,
    };
    const problem = stepProblem(step, requester);
    if (problem) throw new HttpError(409, problem);
    return step;
  });
  const keep = (id: string, list: List) => { state.lists = { ...state.lists, [id]: list }; save(); };

  /**
   * Settle a frozen list on these words: each item always becomes the same one card (found again by its mark if a
   * card was sent but not written down); a card already answered or closed keeps its decision.
   */
  const settleList = (id: string, list: List, evidence: string, member: Requester['member'], requester: Requester) => {
    const marked = new Map(messages.withPart({ type: 'card', topicId: list.topicId }).flatMap((one) => {
      const at = (one.parts[0] as Card | undefined)?.data?.consentItem;
      return one.from.id === sender.id && typeof at === 'string' ? [[at, one.id] as const] : [];
    }));
    const mark = (i: number) => `${id}#${i}`;
    const results: string[] = [];
    for (const [i, item] of list.items.entries()) {
      list.cards[i] ??= marked.get(mark(i)) ?? null;
      if (!list.cards[i]) {
        const problem = stepProblem(item, requester);
        if (problem) { results.push(`第 ${i + 1} 项未发卡：${problem}`); continue; }
        const prepared = entry.prepare(item.op, item.args, requester, { resolved: true });
        list.cards[i] = sendCard({ ...prepared, caller: requester }, { consentItem: mark(i) }).id;
        keep(id, list);
      }
      const card = cards.get(list.cards[i]!)!;
      const part = card.parts[0] as Card;
      if (part.state !== 'pending') { results.push(`${card.id} 已${part.state === 'answered' ? '结算' : '关闭'}，保留原决定`); continue; }
      const problem = stepProblem((part.data?.steps as ConsentStep[])[0]!, requester);
      if (problem) { results.push(`${card.id} 未结算：${problem}`); continue; }
      settle(card, evidence, member);
      results.push(`${card.id} 已按原话批准`);
    }
    return `${results.join('；')}。执行结果写回各自的卡。`;
  };

  ctx.effect(entry.op({
    name: 'host.approval_consent', about: '机主直接回复了你提请的审批卡或清单并表示同意时，凭这句原话结算（等同机主点了批准）。consent 是机主那条回复的消息编号。只有提请成员能用；要先确认原话确实是同意，有歧义先追问。',
    input: { type: 'object', properties: { consent: { type: 'string', description: '机主原话的消息编号' } }, required: ['consent'], additionalProperties: false },
    http: ['POST', '/api/approvals/consent'], agent: true,
    run({ consent: evidence }: { consent: string }, caller: Caller) {
      const member = caller.member;
      if (!member) throw new HttpError(403, '由成员代为结算');
      const { said, message } = words(evidence, member);
      const list = said.answered ? state.lists?.[said.answered] : undefined;
      if (list && said.answered) {
        if (list.member !== member.id) throw new HttpError(403, '只有这份清单的提请成员能凭原话结算它');
        const sent = messages.get(said.answered);
        if (!sent || message.seq === null || sent.seq === null || message.seq <= sent.seq) throw new HttpError(409, '这句原话不在这份清单之后，不能凭它结算');
        return settleList(said.answered, list, evidence, member, { ...caller, member, topicId: list.topicId, why: '机主原话' });
      }
      const card = ours(said.answered);
      if (!card) throw new HttpError(409, '这句原话不是直接回复某张审批卡或清单的，凭原话只能结算机主直接回复的那一项');
      const part = card.parts[0] as Card;
      if (part.by !== member.id) throw new HttpError(403, '只有这张卡的提请成员能凭原话结算它');
      if (part.state !== 'pending') {
        if (part.answer?.evidence === evidence) return `审批卡 ${card.id} 已按这句原话结算过，结果见原卡。`;
        throw new HttpError(409, part.state === 'answered' ? '这张卡已经答过了' : '这张卡已经关了');
      }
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
      settle(card, evidence, member);
      return `已按机主原话批准审批卡 ${card.id}，宿主正在执行，结果会写回原卡。`;
    },
  }));

  ctx.effect(entry.op({
    name: 'host.approval_propose', about: '列出要机主批准的几项操作。不带 consent 时发一份冻结清单，机主整份回复同意后，再凭原话用 host.approval_consent 一项一卡结算；机主先说了要做什么、这句话是投递给你这一轮的，带上 consent（那条消息的编号）一次列齐，立即一项一卡按原话批准。中断后用同样的原话和清单重试，接着办，不会重复执行。',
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
        // One frozen list the owner can answer as a whole; cards are made only when it is settled.
        const frozen = freeze(items, requester);
        const lines = frozen.map((item, i) => {
          const op = entry.ops().ops.find((one) => one.name === item.op);
          const summary = op?.approval?.(item.args as never, item.args, requester) ?? {};
          // What exactly changes, so two lists that differ only in a value read differently.
          const args = JSON.stringify(shown(op?.input as never, item.args));
          return `${i + 1}. ${summary.title ?? item.op}${summary.target ? `：${summary.target}` : ''}${summary.impact ? `（${summary.impact}）` : ''}\n   ${item.op} ${args}`;
        });
        const content = `${member.name} 请你批准以下 ${frozen.length} 项（理由：${why.trim()}）。直接回复这条消息表示同意即可：\n${lines.join('\n')}`;
        // Sent to the owner, and through the owner's own channels that work here, so a reply there can answer it.
        const channels = members.ownerChannels().filter((id) => a2a.worksIn(caller.topicId!, id));
        const { message } = a2a.send({
          topicId: caller.topicId, from: sender, content, targets: [OWNER_ID, ...channels],
          parts: [{ type: 'text', text: content, answerTo: member.id }],
        });
        keep(message.id, { at: Date.now(), member: member.id, topicId: caller.topicId, items: frozen, cards: frozen.map(() => null) });
        return `已发出待批清单（消息 ${message.id}）。机主回复同意后，用 host.approval_consent 带上那条回复结算。`;
      }
      const { said } = words(evidence, member);
      if (said.answered) throw new HttpError(409, '这句原话回复的是一张审批卡或清单，请用 host.approval_consent');
      if (said.topicId !== caller.topicId) throw new HttpError(403, '机主原话不在这个主题');
      const handed = state.handed?.[evidence];
      if (!handed || handed.member !== member.id || handed.topicId !== caller.topicId) throw new HttpError(403, '这句原话不是投递给你的，不能代为提请');
      let list = state.lists?.[evidence];
      if (list) {
        // Continuing the same list (also in a turn resumed after a restart): same member, same items as frozen.
        const asked = items.map(({ name, args }) => ({ name, args: args ?? {} }));
        const was = list.items.map((item) => ({ name: item.op, args: item.args }));
        const same = asked.length === was.length && asked.every((one, i) => one.name === was[i]!.name
          && isDeepStrictEqual(entry.prepare(one.name, one.args, requester).args, was[i]!.args));
        if (list.member !== member.id || !same) throw new HttpError(409, '这句原话已经用于另一份清单，先说后提要一次列齐');
      } else {
        const turn = a2a.live(caller.topicId).find((one) => one.memberId === member.id);
        if (!turn || turn.turnId !== handed.turnId) throw new HttpError(403, '这句原话不是投递给你这一轮的，不能代为提请');
        const frozen = freeze(items, requester);
        list = { at: Date.now(), member: member.id, topicId: caller.topicId, items: frozen, cards: frozen.map(() => null), words: evidence };
        keep(evidence, list);
      }
      return settleList(evidence, list, evidence, member, requester);
    },
  }));
}
