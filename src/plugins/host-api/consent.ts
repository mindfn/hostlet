import { isDeepStrictEqual } from 'node:util';
import { ArgsError, errorText, HttpError, OWNER_ID, readJson, visibleTo, writeDocuments } from 'hostlet/sdk';
import type { Caller, Card, Ctx, Home, Message, PreparedOp, Sender } from 'hostlet/sdk';

/** One approval step as the card keeps it. */
export type ConsentStep = { op: string; args: unknown; targets?: string[]; subjects?: string[]; grant?: string | null };
type Requester = Caller & { member: NonNullable<Caller['member']> };

/** What the host itself saw the owner say: a person's own console request, or a plugin member declared as the owner's own chat. */
interface OwnerSaid {
  at: number;
  topicId: string;
  /** The message the owner replied to directly, as sent. */
  answered?: string;
  /** The owner-source member (`ownerAlias` at registration) it came through; the console when absent. */
  via?: string;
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
 * The owner's words for what has no card yet (RFC §十): a frozen list the owner replied to, or words said first and
 * handed to a member's turn. A reply to a card is answered with `cards.answer` and `on` instead.
 */
export function consent(ctx: Ctx, home: Home, sender: Sender,
  /** Send one approval card for this prepared step, keeping `data` on it, as the approver would. */
  sendCard: (request: PreparedOp & { caller: Caller }, data: Record<string, unknown>) => Message) {
  const entry = ctx.get('entry');
  const cards = ctx.get('cards');
  const messages = ctx.get('messages');
  const a2a = ctx.get('a2a');
  const members = ctx.get('members');
  const file = home.path('plugins', 'host-api', 'consent.json');
  const state: State = home.checkOnly ? { said: {} } : readJson<State>(file, { said: {} });
  const waiting = (id: string | undefined) => {
    if (!id) return false;
    if (state.lists?.[id]?.cards.some((card) => card === null)) return true;
    const part = cards.get(id)?.parts[0];
    return part?.type === 'card' && (part as Card).state === 'pending';
  };
  const save = () => {
    // Words have no time limit: a reply to a card still waiting is kept until the card is answered or closed.
    const cutoff = Date.now() - KEEP_MS;
    for (const [id, one] of Object.entries(state.said)) {
      if (one.at >= cutoff || waiting(one.answered)) continue;
      delete state.said[id];
      delete state.handed?.[id];
      delete state.lists?.[id];
    }
    if (!home.checkOnly) writeDocuments(home, [{ path: file, value: state }]);
  };
  ctx.on('owner.said', ({ message, answered }) => {
    state.said[message.id] = { at: message.createdAt, topicId: message.topicId, ...(answered ? { answered } : {}) };
    save();
  });
  // Words from a plugin member declared as the owner's own chat are the owner's own; they answer what they reply to directly (a channel without
  // native quoting replies to the latest message it pushed to that chat in this topic).
  ctx.on('message.appended', ({ message }) => {
    if (message.from.kind !== 'member' || message.from.id === OWNER_ID || !trusted(message.from.id)) return;
    state.said[message.id] = { at: message.createdAt, topicId: message.topicId, via: message.from.id, ...(message.replyTo ? { answered: message.replyTo } : {}) };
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
  /** The plugin members registered now as the owner's own chat, and enabled (unbinding or disabling retires them). */
  const sources = () => members.ownerAliases().filter((id) => members.get(id)?.enabled);
  const trusted = (id: string) => sources().includes(id);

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
  };

  /**
   * The owner's words, checked: said by the owner (console, or a plugin member still declared as the owner's own chat)
   * and visible to this member. A direct reply is the owner's answer, like a click: it has no time limit.
   */
  const words = (evidence: string, member: Requester['member']) => {
    const said = state.said[evidence];
    const message = messages.get(evidence);
    if (!said || !message || message.from.id !== (said.via ?? OWNER_ID)) throw new HttpError(403, '这条消息不是宿主核实过的机主原话');
    if (said.via && !trusted(said.via)) throw new HttpError(409, '这条原话的来源已不再是机主本人的会话，请机主在现在的会话里再确认一次');
    if (!visibleTo(message.visibility, member.id)) throw new HttpError(403, '这条机主原话你看不到');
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
    name: 'host.approval_propose', about: '列出要机主批准的几项操作。不带 consent 时发一份冻结清单，机主直接回复整份清单表示同意后，再调用本操作带 consent（那条回复的编号，items 可省略）一项一卡结算；机主先说了要做什么、这句话是投递给你这一轮的，带上 consent（那条消息的编号）一次列齐，立即一项一卡按原话批准。中断后用同样的原话和清单重试，接着办，不会重复执行。',
    input: {
      type: 'object',
      properties: {
        items: { type: 'array', minItems: 1, items: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'], additionalProperties: false } },
        why: { type: 'string', description: '给机主看的理由' },
        consent: { type: 'string', description: '机主原话的消息编号：先说后提时，或机主回复清单后结算时' },
      },
      required: ['why'], additionalProperties: false,
    },
    http: ['POST', '/api/approvals/propose'], agent: true,
    run({ items, why, consent: evidence }: { items?: { name: string; args?: object }[]; why: string; consent?: string }, caller: Caller) {
      const member = caller.member;
      if (!member || !caller.topicId) throw new HttpError(403, '由成员在主题里提请');
      if (!why.trim()) throw new ArgsError('写一句给机主看的理由（why）');
      const requester: Requester = { ...caller, member, why: why.trim() };
      if (!evidence) {
        if (!items?.length) throw new ArgsError('列出要批准的操作（items）');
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
        const channels = sources().filter((id) => a2a.worksIn(caller.topicId!, id));
        const { message } = a2a.send({
          topicId: caller.topicId, from: sender, content, targets: [OWNER_ID, ...channels],
          parts: [{ type: 'text', text: content, answerTo: member.id }],
        });
        keep(message.id, { at: Date.now(), member: member.id, topicId: caller.topicId, items: frozen, cards: frozen.map(() => null) });
        return `已发出待批清单（消息 ${message.id}）。机主回复同意后，再调用 host.approval_propose 带 consent（那条回复的编号）结算。`;
      }
      const { said, message } = words(evidence, member);
      // The owner replied to a list: settle exactly that frozen list, by its requester, one card per item.
      const answered = said.answered ? state.lists?.[said.answered] : undefined;
      if (answered && said.answered) {
        if (answered.member !== member.id) throw new HttpError(403, '只有这份清单的提请成员能凭原话结算它');
        const sent = messages.get(said.answered);
        if (!sent || message.seq === null || sent.seq === null || message.seq <= sent.seq) throw new HttpError(409, '这句原话不在这份清单之后，不能凭它结算');
        return settleList(said.answered, answered, evidence, member, { ...requester, topicId: answered.topicId, why: '机主原话' });
      }
      // Only a reply to a card belongs on that card; a reply to an ordinary message is a new request like any other.
      const repliedCard = said.answered ? cards.get(said.answered)?.parts.some((part) => part.type === 'card') : false;
      if (repliedCard) throw new HttpError(409, '这句原话回复的是一张卡，请用 cards.answer 带 on 代机主作答');
      if (!items?.length) throw new ArgsError('列出要批准的操作（items）');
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
