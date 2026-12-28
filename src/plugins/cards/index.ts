import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  address, errorText, HttpError, log, newId, object, OWNER_ID, Phase, sendUserFile, visibleInTurn, visibleTo,
} from 'hostlet/sdk';
import type {
  Answered, ApprovalInput, Card, CardAnswer, CardCloseReason, CardRefresher, CardResult, Cards, Consumer, ConsumerOutcome, Home, InputConsumer, InputValues, Message, NewCard, Part, Plugin, Quorum, Sender, SignField, Signature,
} from 'hostlet/sdk';

/** How a card is answered: what its kind says before the first dot. */
const base = (kind: string) => kind.split('.')[0]!;
/** Built-in card kinds that may only ever target people (never agents in `card.to`). */
const PERSON_ONLY_KINDS = new Set(['approval', 'choice', 'choice.ask']);
type CardPart = Extract<Part, { type: 'card' }>;
const cardOf = (message: Message | undefined, ask?: string): CardPart | undefined =>
  ask === undefined
    ? (message?.parts[0]?.type === 'card' && message.parts[0].ask === undefined ? message.parts[0] : undefined)
    : message?.parts.findLast((part): part is CardPart => part.type === 'card' && part.ask === ask);
const pendingAsk = (part: Part): part is CardPart => part.type === 'card' && part.ask !== undefined && part.state === 'pending';
const closedAsk = (part: Part): Part => pendingAsk(part)
  ? { ...part, state: 'closed', rev: part.rev + 1, note: '这一轮结束了' }
  : part;
const done = (result: CardResult) => `${result.unconfirmed ? '执行结果待确认' : result.ok ? '已完成' : '失败'}${result.text ? `：${result.text}` : ''}`;
const whenWords: Record<SignField['when'], string> = { approve: '赞成时', reject: '反对时', always: '每票' };
const under = (text: string) => text.split('\n').map((line) => `   ${line}`).join('\n');

export interface CardTextMeta {
  from?: Sender;
  isAgent?: (memberId: string) => boolean;
}

/** What was answered, in words. */
function answerText(card: Card): string {
  const { picked = [], text, approved } = card.answer!;
  const labels = picked.map((id) => `「${card.options?.find((o) => o.id === id)?.label ?? id}」`).join('');
  if (base(card.kind) === 'approval') return `${approved ? '已同意' : '已拒绝'}${labels}${card.answer!.remember ? `（${card.remember}）` : ''}${text ? `。${text}` : ''}`;
  return labels ? `选了${labels}${text ? `。补充：${text}` : ''}` : text ?? '';
}

/**
 * A card in words: what a message's `content` is when the message is a card. Whatever reads text (a member handed
 * the channel, a search, someone looking through the channel file) reads the card as it is now.
 */
export function cardText(card: Card, name: (memberId: string) => string, id?: string, meta?: CardTextMeta): string {
  const approval = base(card.kind) === 'approval';
  const state = card.state === 'closed' ? '已撤回' : card.state === 'pending' ? (approval ? '等批准' : '等答复') : !approval ? '已答' : card.answer?.approved ? '已同意' : '已拒绝';
  const choice = card.answer?.picked?.[0];
  const items = (card.items ?? []).filter((item) => item.option === undefined || card.state === 'pending' || item.option === choice);
  const showRequester = !!card.by && card.by !== OWNER_ID
    && (!meta || (card.by !== meta.from?.id && !(card.to ?? []).includes(card.by) && (meta.isAgent ? meta.isAgent(card.by) : true)));
  const lines = [`［${[approval ? '审批卡' : '选项卡', ...(approval ? [] : [card.multi ? '多选' : '单选']), state].join(' · ')}］${showRequester ? `${name(card.by!)} 提请：` : ''}${card.title}`];
  if (card.body) lines.push(card.body);
  for (const [i, option] of (card.options ?? []).entries()) lines.push(`${i + 1}. ${option.label}${option.image ? `（图：${option.image}）` : ''}${option.detail ? `\n${under(option.detail)}` : ''}`);
  if (!approval && card.other !== false && card.state === 'pending') lines.push('（也可以自己写）');
  for (const [i, item] of items.entries()) {
    const option = card.state === 'pending' && card.options?.find((one) => one.id === item.option);
    const heading = item.title ? `${i + 1}. ${option ? `「${option.label}」` : ''}${item.title}` : option ? `${i + 1}. 「${option.label}」` : '';
    const line = (text: string) => (heading ? under(text) : text);
    if (heading) lines.push(heading);
    if (item.detail) lines.push(line(item.detail));
    for (const field of item.inputs ?? []) {
      const filled = card.answer?.filled?.[item.id]?.includes(field.path);
      lines.push(line(`- ${field.label}：${filled ? '已填写' : card.state === 'pending' ? (field.required ? '待机主填写（必填）' : '机主可选填') : '未填写'}`));
    }
    for (const { label, value } of item.fields ?? []) lines.push(line(`- ${label}：${value}`));
    if (item.code) lines.push(line([item.code.label, '```', item.code.text, '```'].join('\n')));
  }
  const signs = card.signs ?? [];
  if (card.quorum && signs.length) {
    lines.push(`成员签名 ${signs.filter((one) => one.approved).length}/${card.quorum.need}：`);
    for (const one of signs) {
      const values = Object.entries(one.values ?? {}).map(([key, value]) => `${key}=${value}`).join('，');
      lines.push(under(`- ${name(one.by)} ${one.approved ? '赞成' : '反对'}：${one.text}${values ? `（${values}）` : ''}`));
    }
  }
  const agentTargets = card.state === 'pending' && meta?.isAgent ? (card.to ?? []).filter(meta.isAgent) : [];
  if (agentTargets.length) {
    const ref = `${id ? `id=${id}` : 'id'}、rev=${card.rev}`;
    if (approval && card.options?.length) {
      const ids = card.options.map((o) => `"${o.id}"`).join(' / ');
      lines.push(`待处理：${agentTargets.map(name).join('、')}。用 host_invoke 调 cards.answer（${ref}、approved: true、picked: [${ids}]，可选 text）作答`);
    } else if (approval) {
      lines.push(`待处理：${agentTargets.map(name).join('、')}。用 host_invoke 调 cards.answer（${ref}、approved，可选 text）作答`);
    } else {
      lines.push(`待答复：${agentTargets.map(name).join('、')}。用 host_invoke 调 cards.answer（${ref}、picked，可选 text）作答`);
    }
  }
  if (card.state === 'pending' && card.quorum?.blocked) lines.push(`成员会签已停止：${card.quorum.blocked}。等机主裁决`);
  else if (card.state === 'pending' && card.quorum?.openedAt !== undefined && card.quorum.who.length) {
    const fields = card.quorum.fields ?? [];
    const target = `${id ? `id=${id}` : 'id'}、rev=${card.rev}`;
    lines.push(`可签名：${card.quorum.who.map(name).join('、')}。用 host_invoke 调 cards.answer（${target}、approved、text${fields.length ? '，按下列字段填 values' : ''}），每人一票，必须写理由`);
    for (const field of fields) {
      lines.push(under(`- values.${field.key}：${field.label}${field.options ? `（${field.options.join(' / ')}）` : ''}，${whenWords[field.when]}${field.required ? '必填' : '可填'}`));
    }
  }
  if (card.answer) {
    const { via, by, relayedBy, evidence } = card.answer;
    lines.push(via === 'quorum' ? `成员会签：${card.answer.approved ? '通过' : '未通过'}`
      : via === 'consent' ? `${name(by)}：已按原话${answerText(card).replace(/^已同意/, '批准').replace(/^已拒绝/, '拒绝')}（${relayedBy ? `${name(relayedBy)} 代办，` : ''}原话 ${evidence}）`
      : `${name(by)}：${answerText(card)}`);
  }
  const outcome = card.outcome ?? (items.length === 1 ? items[0]?.result : undefined);
  if (card.live && !card.outcome) {
    const note = typeof card.live.data.note === 'string' ? card.live.data.note : '';
    lines.push(`执行：进行中${note ? `，${note}` : ''}`);
  }
  if (outcome) lines.push(`执行：${done(outcome)}`);
  if (items.length > 1 && items.some((item) => item.result)) {
    for (const [i, item] of items.entries()) {
      if (item.result) lines.push(`   ${i + 1}. ${item.title} → ${done(item.result)}`);
      else if (outcome && choice !== undefined) lines.push(`   ${i + 1}. ${item.title} → 未执行`);
    }
  }
  if (card.state === 'closed' && card.note) lines.push(`已撤回：${card.note}`);
  return lines.join('\n');
}

function checkedInputs(inputs: ApprovalInput[] | undefined): ApprovalInput[] | undefined {
  if (!inputs?.length) return undefined;
  return inputs.map((field) => {
    if (field.options === undefined) return field;
    if (field.secret) throw new HttpError(400, `下拉输入「${field.label}」不能设为密钥（secret）`);
    if (!Array.isArray(field.options) || !field.options.length) throw new HttpError(400, `下拉输入「${field.label}」的选项不能为空`);
    const seen = new Set<string>();
    const options = field.options.map((opt) => {
      const value = typeof opt?.value === 'string' ? opt.value.trim() : '';
      const label = typeof opt?.label === 'string' ? opt.label.trim() : '';
      if (!value || !label) throw new HttpError(400, `下拉输入「${field.label}」的每个选项都要有 value 和 label`);
      if (seen.has(value)) throw new HttpError(400, `下拉输入「${field.label}」里有重复选项：${value}`);
      seen.add(value);
      return { value, label };
    });
    return { ...field, options };
  });
}

/** What is asked, as it is kept: checked, and with every option and item under an id of its own. */
function asked(input: NewCard, opts?: { targetIds?: readonly string[] }): Omit<Card, 'rev' | 'state'> {
  const { kind, title, body, by, data } = input;
  if (typeof kind !== 'string' || !/^(choice|approval)(\.[\w-]+)*$/.test(kind)) throw new Error(`卡的类型要是 choice 或 approval，或它们下面的一种（approval.名字）：${String(kind)}`);
  if (typeof title !== 'string' || !title.trim()) throw new Error('卡要有一句话说问的是什么（title）');
  const numbered = <T extends { id?: string }>(list: T[] | undefined, what: string, says?: (one: T) => unknown): (T & { id: string })[] => {
    if (!Array.isArray(list) || !list.length) throw new Error(`${what}不能是空的`);
    const made = list.map((one, i) => ({ ...one, id: one.id ? String(one.id) : String(i + 1) }));
    if (says && made.some((one) => typeof says(one) !== 'string' || !String(says(one)).trim())) throw new Error(`${what}里每一项都要有一句话`);
    if (new Set(made.map((one) => one.id)).size !== made.length) throw new Error(`${what}里有两项的 id 一样`);
    return made;
  };
  const choice = base(kind) === 'choice';
  const options = choice || input.options ? numbered(input.options, '选项', (o) => o.label) : undefined;
  if (input.expiresAt !== undefined && (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt))) {
    throw new Error('expiresAt 要是时间戳');
  }
  const common = {
    kind, title: title.trim(), ...(body ? { body } : {}), ...(input.i18n ? { i18n: input.i18n } : {}),
    // Asked on a member's behalf: replying to the card is replying to that member unless the card targets them directly.
    ...(by ? { by, ...(opts?.targetIds?.includes(by) ? {} : { answerTo: by }) } : {}),
    ...(data ? { data } : {}), ...(options ? { options } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  };
  if (choice) {
    if (input.quorum) throw new Error('选项卡不能让成员签名，只有不带方案的审批卡可以');
    return { ...common, ...(input.multi ? { multi: true } : {}), ...(input.other === false ? { other: false } : {}) };
  }
  const items = numbered(input.items, '要批的事').map(({ title: itemTitle, fields, code, inputs, ...item }, _, list) => {
    const trimmed = typeof itemTitle === 'string' ? itemTitle.trim() : '';
    const validFields = Array.isArray(fields) ? fields.flatMap((field) => {
      if (typeof field?.label !== 'string' || !field.label.trim() || typeof field.value !== 'string' || !field.value.trim()) return [];
      return [{ label: field.label, value: field.value, ...(field.tone === 'warn' ? { tone: field.tone } : {}) }];
    }) : [];
    const validCode = typeof code?.label === 'string' && code.label.trim() && typeof code.text === 'string' && code.text.trim()
      ? { label: code.label, text: code.text, ...(code.open === true ? { open: true } : {}) } : undefined;
    const validInputs = checkedInputs(inputs);
    if (list.length > 1 && !trimmed) throw new Error('要批的事里每一项都要有一句话');
    if (!trimmed && !item.detail?.trim() && !validFields.length && !validCode && !validInputs?.length) {
      throw new Error('要批的事里每一项都要有内容');
    }
    return {
      ...item,
      ...(trimmed ? { title: trimmed } : {}),
      ...(validInputs ? { inputs: validInputs } : {}),
      ...(validFields.length ? { fields: validFields } : {}),
      ...(validCode ? { code: validCode } : {}),
    };
  });
  const quorum = input.quorum && quorumOf(input.quorum, !!options);
  if (items.some((item) => item.inputs?.length) && (quorum || input.remember)) throw new Error('带机主补填项的卡须由机主逐次批准');
  return {
    ...common, items, ...(input.approve ? { approve: input.approve } : {}), ...(input.reject ? { reject: input.reject } : {}),
    ...(input.remember?.trim() && !input.options ? { remember: input.remember.trim() } : {}),
    ...(quorum ? { quorum } : {}),
  };
}

/** Who besides the people asked may sign: checked as it is kept. */
function quorumOf(quorum: Quorum, withOptions: boolean): Quorum {
  const { need, who, openedAt, onReject = 'block', fields, blocked } = quorum;
  if (withOptions) throw new Error('带方案的审批卡不能让成员签名');
  if (!Number.isInteger(need) || need < 1) throw new Error('quorum.need 要是正整数');
  if (!Array.isArray(who) || who.some((id) => typeof id !== 'string') || new Set(who).size !== who.length) throw new Error('quorum.who 是不重复的成员编号');
  if (fields && new Set(fields.map((field) => field.key)).size !== fields.length) throw new Error('quorum.fields 里有两项的 key 一样');
  return { need, who, ...(openedAt !== undefined ? { openedAt } : {}), onReject, ...(fields?.length ? { fields } : {}), ...(blocked ? { blocked } : {}) };
}

/** What a member gives with its vote, as the card declares it. */
function fieldValues(fields: SignField[], approved: boolean, values: Record<string, string> = {}): Record<string, string> | undefined {
  const stage = approved ? 'approve' : 'reject';
  const unknown = Object.keys(values).find((key) => !fields.some((field) => field.key === key));
  if (unknown !== undefined) throw new Error(`这张卡没有 values.${unknown} 这一项`);
  const kept: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.key]?.trim();
    if (field.when !== 'always' && field.when !== stage) {
      if (value) throw new Error(`values.${field.key}（${field.label}）只在${whenWords[field.when]}填`);
      continue;
    }
    if (!value) {
      if (field.required) throw new Error(`要填 values.${field.key}（${field.label}）`);
      continue;
    }
    if (field.options && !field.options.includes(value)) throw new Error(`values.${field.key}（${field.label}）只能是：${field.options.join('、')}`);
    kept[field.key] = value;
  }
  return Object.keys(kept).length ? kept : undefined;
}

/** What a person gave as an answer, checked against the card it answers. */
function given(card: Card, { picked, text, approved, remember }: { picked?: string[]; text?: string; approved?: boolean; remember?: boolean }): Omit<CardAnswer, 'by' | 'at'> {
  const words = text?.trim();
  const chosen = [...new Set(picked ?? [])];
  if (base(card.kind) === 'approval') {
    if (typeof approved !== 'boolean' || (picked && (!approved || !card.options))) throw new Error('审批卡的答复是批准或不批准（approved）');
    if (approved && card.options && (chosen.length !== 1 || !card.options.some((option) => option.id === chosen[0]))) {
      throw new Error('批准前请选择一个方案');
    }
    if (remember && (!approved || !card.remember)) throw new Error('这张卡没有「以后都允许」，或没有批准');
    return { approved, ...(remember ? { remember } : {}), ...(chosen.length ? { picked: chosen } : {}), ...(words ? { text: words } : {}) };
  }
  if (approved !== undefined || remember !== undefined) throw new Error('选项卡的答复是选了哪几个（picked）和自己写的话（text）');
  const unknown = chosen.find((id) => !card.options?.some((o) => o.id === id));
  if (unknown !== undefined) throw new Error(`这张卡没有这个选项：${unknown}`);
  if (!card.multi && chosen.length > 1) throw new Error('这张卡只能选一个');
  if (words && card.other === false) throw new Error('这张卡只能在选项里选');
  if (!chosen.length && !words) throw new Error('还没有选，也没有写');
  return { picked: chosen, ...(words ? { text: words } : {}) };
}

export default function cardsPlugin(home?: Home): Plugin {
  return {
  name: 'cards',
  title: '卡片',
  about: '选项、审批和回合权限确认。每张卡在原消息上作答，收件箱引用同一条消息。',
  group: '沟通',
  start(ctx) {
    const entry = ctx.get('entry');
    const members = ctx.get('members');
    const topics = ctx.get('topics');
    const messages = ctx.get('messages');
    const a2a = ctx.get('a2a');
    const instances = ctx.get('instances');
    const push = ctx.get('push');
    const name = (memberId: string) => members.get(memberId)?.name ?? memberId;
    const isPerson = (id: string) => members.get(id)?.kind === 'person';
    const isAgent = (id: string) => members.get(id)?.kind === 'agent';
    const renderCard = (card: Card, from: Sender, id?: string) => cardText(card, name, id, { from, isAgent });
    const targetDeliverable = (topicId: string, id: string, visibility?: Message['visibility']) => {
      if (!visibleTo(visibility, id, members.isExternal)) return false;
      if (isPerson(id)) return true;
      return !!members.get(id)?.enabled && members.acceptsDelivery(id) && a2a.worksIn(topicId, id);
    };
    const assertAgentTargetAllowed = (card: Pick<Card, 'kind' | 'quorum' | 'remember' | 'items'>, allowAgentTarget?: boolean) => {
      if (!allowAgentTarget) throw new HttpError(400, '卡是发给人的');
      if (PERSON_ONLY_KINDS.has(card.kind) || card.quorum || card.remember || card.items?.some((item) => item.inputs?.length)) {
        throw new HttpError(400, '这类卡只能发给人，不能发给成员');
      }
    };
    const need = (id: string, ask?: string) => {
      const message = messages.stored(id);
      const card = cardOf(message, ask);
      if (!message || !card) throw new HttpError(404, '没有这张卡');
      return { message, card };
    };
    /** The original message is one revision further on. */
    const put = (message: Message, card: Card, tell: string[] = []) => {
      const now: CardPart = { ...card, type: 'card', rev: card.rev + 1 };
      if (now.ask !== undefined) {
        const reply = a2a.reviseReply(message.topicId, message.from.id, message.turnId!, (parts) =>
          parts.map((part) => part.type === 'card' && part.ask === now.ask ? now : part),
        );
        if (!reply) throw new HttpError(409, '这一轮已经结束了');
        return reply;
      }
      return messages.revise(message.id, {
        content: renderCard(now, message.from, message.id), parts: [now, ...message.parts.slice(1)],
        tell: tell.filter((id) => members.canReceive(id) && visibleTo(message.visibility, id, members.isExternal)),
      });
    };
    /* A client waiting on a permission question, by its turn and question: the instance's answer goes back once. */
    const askers = new Map<string, (optionId: string) => void>();
    const askerKey = (turnId: string | null, askId: string) => (turnId ?? '') + '\0' + askId;
    const recordAnswer = (message: Message, card: Card, answer: CardAnswer, tell?: string[]) => {
      const now = put(message, { ...card, state: 'answered', answer }, tell);
      if (card.ask !== undefined) {
        const key = askerKey(message.turnId, card.ask);
        const respond = askers.get(key);
        askers.delete(key);
        if (respond && answer.picked?.[0]) respond(answer.picked[0]);
      }
      const answered = { message: now, card: cardOf(now, card.ask)!, answer };
      ctx.runtime.emit('card.answered', answered);
      return answered;
    };
    const unpackOutcome = (result: ConsumerOutcome | void): { outcome?: CardResult; tell: boolean } => {
      if (!result) return { tell: true };
      if ('ok' in result) return { outcome: result, tell: true };
      return { outcome: result.outcome, tell: result.tell !== false };
    };
    const consumeAnswer = async (consume: Consumer, answered: Answered) => {
      const { message: { id, from }, card } = answered;
      let outcome: CardResult | undefined;
      let shouldTell = true;
      try {
        const unpacked = unpackOutcome(await consume(answered));
        outcome = unpacked.outcome;
        shouldTell = unpacked.tell;
      } catch (error) {
        const reason = card.answer?.filled ? '审批执行失败，请核对目标和补填参数' : errorText(error);
        log('cards', `what ${from.id} does with the answer to ${id} failed`, card.answer?.filled ? reason : error);
        outcome = { ok: false, text: reason };
      }
      const latest = card.by ? messages.forMember(card.by).get(id) : undefined;
      const requester = shouldTell && card.by && card.by !== answered.answer.by
        && members.get(card.by)?.enabled && members.acceptsDelivery(card.by)
        && latest && !latest.to.includes(card.by) ? card.by : undefined;
      if (outcome || requester) cards.report(id, { ...(outcome ? { outcome } : {}), ...(requester ? { tell: [requester] } : {}) });
    };

    /** Invited members who have not voted no longer need to read a card that does not wait for them. */
    const release = (message: Message) => {
      const card = cardOf(message);
      const voted = new Set(card?.signs?.map((one) => one.by));
      for (const id of card?.quorum?.who ?? []) if (!voted.has(id)) a2a.markRead(message.topicId, id, message.id);
    };
    const changed = (card: Card) => {
      const signs = (card.signs ?? []).map((one) => `${name(one.by)}${one.approved ? '赞成' : '反对'}「${one.text}」`).join('、');
      return `这张卡刚变了（现在是 rev ${card.rev}${signs ? `；已签：${signs}` : ''}），再看一眼`;
    };
    /**
     * Keep the answer that settles a card and hand it to whoever consumes it. Members' votes are offered to the sender
     * first: it may refuse them, and then nothing is settled.
     */
    const settle = (message: Message, card: Card, answer: CardAnswer, ask?: string, inputs?: InputValues): Message | { refused: string } => {
      let consumer: Consumer | undefined;
      let prepare: InputConsumer | undefined;
      let refused: string | undefined;
      const items = answer.approved ? (card.items ?? []).filter((item) => item.option === answer.picked?.[0] && item.inputs?.length) : [];
      const form = items.length > 0;
      if (inputs && (!form || Object.keys(inputs).some((id) => !items.some((item) => item.id === id)))) {
        throw new HttpError(400, '只可提交所批准步骤的补填字段');
      }
      if (form) {
        if (!isPerson(answer.by) || answer.via === 'quorum') throw new HttpError(403, '补填须由收件人本人提交');
        if (answer.via === 'consent') throw new HttpError(409, '这张卡需要机主补填，不能凭原话作答，请机主在卡上处理');
        const filled: Record<string, string[]> = {};
        for (const item of items) {
          const values = inputs?.[item.id] ?? {};
          if (Object.keys(values).some((path) => !item.inputs!.some((field) => field.path === path))) throw new HttpError(400, '提交含有卡上未声明的字段');
          const provided: ApprovalInput[] = [];
          for (const field of item.inputs!) {
            const raw = values[field.path]?.trim();
            if (!raw) continue;
            if (field.options?.length && !field.options.some((opt) => opt.value === raw)) {
              throw new HttpError(400, `「${field.label}」所选值不在可选列表内`);
            }
            provided.push(field);
          }
          const missing = item.inputs!.find((field) => field.required && !provided.includes(field));
          if (missing) throw new HttpError(400, `请填写「${missing.label}」`);
          filled[item.id] = provided.map((field) => field.path);
        }
        answer.filled = filled;
      }
      const deliversAnswer = message.from.kind === 'member' && members.acceptsDelivery(message.from.id);
      if (!deliversAnswer || form) {
        ctx.runtime.emit('card.answering', {
          message, answer, accept: (consume) => { consumer ??= consume; },
          ...(form && { acceptInputs(owner, bind) {
            if (members.ownsSender(owner, message.from.id)) prepare = bind;
          } }),
          ...(answer.via === 'quorum' || answer.via === 'consent' ? { refuse: (reason: string) => { refused ??= reason; } } : {}),
        });
        if (refused !== undefined) return { refused };
        if (form) {
          if (!prepare) throw new HttpError(409, '负责这张卡的插件现在不能接收补填');
          try {
            consumer = prepare(inputs ?? {});
          } catch (error) {
            const hasSecretFilled = items.some((item) =>
              item.inputs!.some((field) => field.secret && answer.filled?.[item.id]?.includes(field.path)));
            if (!hasSecretFilled) throw error;
            throw new HttpError(error instanceof HttpError ? error.status : 400, '目标或补填参数未通过校验，请核对所选步骤');
          }
        }
        if (!consumer) throw new HttpError(409, '发这张卡的插件现在没在运行，答了也没有人接');
      }
      const answered = recordAnswer(message, card, answer, ask === undefined && deliversAnswer ? [message.from.id] : []);
      if (ask === undefined) {
        for (const id of new Set([answer.by, ...(card.to ?? [])])) a2a.markRead(message.topicId, id, message.id);
        release(answered.message);
        armExpiry();
      }
      if (consumer) {
        const consume = consumer;
        void Promise.resolve().then(() => consumeAnswer(consume, answered))
          .catch((error) => log('cards', `the outcome of ${message.id} could not be written`, error));
      }
      return answered.message;
    };
    const signed = (message: Message, signature: Signature) => {
      a2a.markRead(message.topicId, signature.by, message.id);
      ctx.runtime.emit('card.signed', { message, card: cardOf(message)!, signature });
      return message;
    };
    /** Members' votes stop counting: the card waits for the people it asks. */
    const block = (message: Message, card: Card, reason: string, signature?: Signature) => {
      const now = put(message, { ...card, quorum: { ...card.quorum!, blocked: reason } });
      release(now);
      return signature ? signed(now, signature) : now;
    };
    const sign = (message: Message, card: Card, by: string, said: { picked?: string[]; text?: string; approved?: boolean; remember?: boolean }, values?: Record<string, string>, turnId?: string) => {
      const quorum = card.quorum!;
      if (quorum.blocked) throw new HttpError(409, `成员会签已停止：${quorum.blocked}`);
      if (card.signs?.some((one) => one.by === by)) throw new HttpError(409, '你已经签过这张卡了');
      const { approved, picked, remember } = said;
      if (typeof approved !== 'boolean' || picked || remember) throw new Error('签名的答复是批准或不批准（approved）');
      const text = said.text?.trim();
      if (!text) throw new Error('签名要写理由（text）');
      const kept = fieldValues(quorum.fields ?? [], approved, values);
      const signature: Signature = { by, at: Date.now(), ...(turnId ? { turnId } : {}), approved, text, ...(kept ? { values: kept } : {}) };
      const signs = [...(card.signs ?? []), signature];
      const settles = approved ? signs.filter((one) => one.approved).length >= quorum.need : quorum.onReject === 'reject';
      if (settles) {
        const result = settle(message, { ...card, signs }, { by, at: signature.at, approved, via: 'quorum', signs });
        if (!('refused' in result)) return signed(result, signature);
        return block(message, { ...card, signs }, result.refused, signature);
      }
      if (!approved) return block(message, { ...card, signs }, `${name(by)} 反对：${text}`, signature);
      return signed(put(message, { ...card, signs }), signature);
    };

    let alive = true;
    let expiryTimer: NodeJS.Timeout | undefined;
    const sweepExpired = (now = Date.now()) => {
      if (!alive) return;
      for (const message of cards.pending()) {
        if (message.status === 'processing') continue;
        const card = cardOf(message);
        if (!card || card.state !== 'pending' || card.expiresAt === undefined || card.expiresAt > now) continue;
        try {
          cards.close(message.id, card.quorum ? '会签卡已过期' : '这张卡已过期', { reason: 'expired' });
        } catch (error) {
          log('cards', `failed to expire card ${message.id}`, error);
        }
      }
      armExpiry();
    };
    const armExpiry = () => {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
      if (!alive) return;
      let next = Infinity;
      for (const message of cards.pending()) {
        if (message.status === 'processing') continue;
        const card = cardOf(message);
        if (card?.state === 'pending' && card.expiresAt !== undefined) next = Math.min(next, card.expiresAt);
      }
      if (!Number.isFinite(next)) return;
      expiryTimer = setTimeout(() => sweepExpired(), Math.min(Math.max(0, next - Date.now()), 2 ** 31 - 1));
      expiryTimer.unref();
    };
    const checkTargetsAvailability = () => {
      if (!alive || !ctx.runtime.ready) return;
      for (const message of cards.pending()) {
        if (message.status === 'processing') continue;
        const card = cardOf(message);
        if (!card || card.state !== 'pending') continue;
        const targets = card.to ?? [];
        if (!targets.length) continue;
        const hasTarget = targets.some((id) => targetDeliverable(message.topicId, id, message.visibility));
        const hasQuorum = !!card.quorum && !card.quorum.blocked && card.quorum.who.some((id) => targetDeliverable(message.topicId, id, message.visibility));
        if (!hasTarget && !hasQuorum) {
          try {
            cards.close(message.id, '目标成员已停用或移出主题', { reason: 'target_unavailable' });
          } catch (error) {
            log('cards', `failed to close unavailable card ${message.id}`, error);
          }
        }
      }
    };
    let targetCheckQueued = false;
    const scheduleTargetCheck = () => {
      if (!alive || targetCheckQueued || !ctx.runtime.ready) return;
      targetCheckQueued = true;
      queueMicrotask(() => {
        targetCheckQueued = false;
        checkTargetsAvailability();
      });
    };

    /* Approved cards with a step still running, by message, with their topic: the owner still has them to open. */
    const running = new Map<string, string>();
    const refreshers = new Set<{ refresh: CardRefresher }>();
    const cards: Cards = {
      send({ topicId, from, card, to = [OWNER_ID], replyTo, fromThread, inbox, visibility, allowAgentTarget }) {
        const targets = [...new Set(to)];
        if (!targets.length) throw new Error('卡要有收件目标（to）');
        const directAgent = from.kind === 'member' && isAgent(from.id);
        const effectiveBy = directAgent ? from.id : card.by;
        const made: Card = {
          ...asked({ ...card, ...(effectiveBy ? { by: effectiveBy } : {}) }, { targetIds: targets }),
          to: targets, rev: 0, state: 'pending',
        };
        const hasAgentTarget = targets.some((id) => !isPerson(id));
        if (hasAgentTarget) {
          assertAgentTargetAllowed(made, allowAgentTarget);
          for (const id of targets) {
            if (!isPerson(id) && !targetDeliverable(topicId, id, visibility)) {
              throw new HttpError(409, '没有可见且能接收此卡片的目标成员');
            }
          }
        } else if (!targets.some((id) => targetDeliverable(topicId, id, visibility))) {
          throw new HttpError(409, '没有可见且能接收此卡片的目标成员');
        }
        if (inbox === false && !made.quorum) throw new Error('不进收件箱的卡要有能签名的成员（quorum）');
        const invited = made.quorum?.openedAt !== undefined ? made.quorum.who : [];
        if (invited.some(isPerson)) throw new Error('quorum.who 是成员，不是人');
        const explicitMain = replyTo === null || (typeof replyTo === 'string' && !replyTo.trim());
        const explicitReply = typeof replyTo === 'string' && replyTo.trim() ? replyTo.trim() : undefined;
        const live = !explicitMain && !explicitReply && made.by
          ? a2a.live(topicId).find((turn) => turn.memberId === made.by)
          : undefined;
        const liveThread = live?.thread;
        const thread = !explicitMain && !explicitReply ? liveThread : undefined;
        const sourceThread = explicitMain
          ? (fromThread ?? (made.by ? a2a.live(topicId).find((turn) => turn.memberId === made.by)?.thread : undefined))
          : !explicitReply && !thread ? fromThread : undefined;
        const id = newId('msg');
        const parts: Part[] = [{ type: 'card', ...made }];
        const sent = a2a.send({
          id, topicId, from, content: renderCard(made, from, id), targets: [...(inbox === false ? [] : targets), ...invited], parts,
          ...(visibility !== undefined ? { visibility } : {}),
          ...(explicitReply ? { replyTo: explicitReply } : thread ? { replyTo: live?.replyTo ?? thread } : sourceThread ? { fromThread: sourceThread } : {}),
          threadable: true,
        }).message;
        armExpiry();
        return sent;
      },
      update(id, patch) {
        const { message, card } = need(id);
        if (card.state !== 'pending') throw new Error('这张卡已经不在等答复了，改不了');
        if (card.expiresAt !== undefined && card.expiresAt <= Date.now()) {
          cards.close(id, card.quorum ? '会签卡已过期' : '这张卡已过期', { reason: 'expired' });
          throw new HttpError(409, '这张卡已过期');
        }
        if (card.quorum?.openedAt !== undefined) throw new Error('这张卡已经开放给成员签名，改不了');
        const { rev, state, to, answer: _answer, outcome: _outcome, note: _note, closeReason: _closeReason, signs: _signs, ...was } = card;
        const targets = to!;
        const directAgent = message.from.kind === 'member' && isAgent(message.from.id);
        const merged = { ...was, ...patch, kind: card.kind, ...(directAgent ? { by: message.from.id } : {}) };
        const next: Card = { ...asked(merged, { targetIds: targets }), rev, state, to: targets };
        if (targets.some((t) => !isPerson(t))) assertAgentTargetAllowed(next, true);
        const invited = next.quorum?.openedAt !== undefined ? next.quorum.who : [];
        if (invited.some(isPerson)) throw new Error('quorum.who 是成员，不是人');
        const updated = put(message, next, invited);
        armExpiry();
        return updated;
      },
      report(id, { results = {}, outcome, tell, live }) {
        const { message, card } = need(id);
        if (card.state !== 'answered') throw new Error('这张卡还没有答，没有结果可写');
        const unknown = Object.keys(results).find((key) => !card.items?.some((item) => item.id === key));
        if (unknown !== undefined) throw new Error(`这张卡里没有这一项：${unknown}`);
        if (live) {
          if (!card.answer?.approved || card.outcome || outcome) throw new Error('只有已批准、还没有执行结果的卡能显示正在执行的步骤');
          if (typeof live.render !== 'string' || !live.render || !live.data || typeof live.data !== 'object' || Array.isArray(live.data)) {
            throw new Error('live 要有 render 和 data');
          }
        }
        const items = card.items?.map((item) => (results[item.id] ? { ...item, result: results[item.id]! } : item));
        // A step that is still running is shown until what was done is written, unless another starts with it.
        const { live: was, ...rest } = card;
        const now = live !== undefined ? live : outcome || Object.keys(results).length ? null : was;
        const written = put(message, { ...rest, ...(items ? { items } : {}), ...(outcome ? { outcome } : {}), ...(now ? { live: now } : {}) }, tell);
        if (now) running.set(id, message.topicId);
        else running.delete(id);
        return written;
      },
      close(id, note, opts) {
        const { message, card } = need(id);
        if (card.state !== 'pending') throw new HttpError(409, '这张卡已经不在等答复了');
        const reason = opts?.reason;
        for (const recipient of new Set([...message.to, ...(card.to ?? [])])) a2a.markRead(message.topicId, recipient, message.id);
        const directAgent = message.from.kind === 'member' && isAgent(message.from.id);
        // Other plugins' cards are followed up by their own plugin, on `card.closed`.
        const tellRequester = (directAgent || card.kind === 'approval') && (reason === 'expired' || reason === 'target_unavailable')
          && card.by && !(card.to ?? []).includes(card.by) && members.canReceive(card.by) && a2a.worksIn(message.topicId, card.by)
          && visibleTo(message.visibility, card.by, members.isExternal)
          ? [card.by] : [];
        const now = put(message, { ...card, state: 'closed', ...(note ? { note } : {}), ...(reason ? { closeReason: reason } : {}) }, tellRequester);
        ctx.runtime.emit('card.closed', {
          message: now, card: cardOf(now)!, ...(note ? { note } : {}), ...(reason ? { reason } : {}),
        });
        armExpiry();
        return now;
      },
      answer(id, by, { rev, ask, values, turnId, inputs, consent, ...said }) {
        const { message, card } = need(id, ask);
        const targets = card.to!;
        const isTarget = targets.includes(by);
        const signer = !isTarget && !isPerson(by) && card.quorum?.openedAt !== undefined && card.quorum.who.includes(by);
        if ((!isTarget && !signer) || !visibleTo(message.visibility, by, members.isExternal)) throw new HttpError(403, '这张卡问的不是你');
        if (card.state !== 'pending') throw new HttpError(409, card.state === 'answered' ? '这张卡已经答过了' : '这张卡已经关了');
        if (card.expiresAt !== undefined && card.expiresAt <= Date.now()) {
          cards.close(id, card.quorum ? '会签卡已过期' : '这张卡已过期', { reason: 'expired' });
          throw new HttpError(409, '这张卡已过期');
        }
        if (rev !== card.rev) throw new HttpError(409, changed(card));
        if (signer) {
          if (inputs) throw new HttpError(403, '补填须由收件人本人提交');
          if (consent) throw new HttpError(403, '签名须由成员本人投票，不能按原话代答');
          return sign(message, card, by, said, values, turnId);
        }
        if (values !== undefined) throw new Error('values 是成员签名时填的');
        if (!isPerson(by)) {
          if (inputs) throw new HttpError(403, '补填须由收件人本人提交');
          if (said.remember) throw new HttpError(403, '以后都允许须由人本人批准');
          if (consent) throw new HttpError(403, '按原话作答仅适用于发给人的卡片');
        }
        if (consent && (!isPerson(by) || inputs || said.remember)) throw new HttpError(403, '按原话作答只能答收件人本人的答复，不能补填或以后都允许');
        const via = consent ? { via: 'consent' as const, evidence: consent.evidence, relayedBy: consent.relayedBy } : card.quorum ? { via: 'owner' as const } : {};
        const answer: CardAnswer = { by, at: Date.now(), ...given(card, said), ...via };
        const result = settle(message, card, answer, ask, inputs);
        if ('refused' in result) {
          // The owner's words relayed by a member may be refused where only the owner's own click will do.
          if (consent) throw new HttpError(409, result.refused);
          throw new Error('收件人的答复不能被拒收');
        }
        return result;
      },
      awaitingOutcome: ({ from } = {}) => messages.withPart({ type: 'card', state: 'answered' }).filter((message) => {
        const card = cardOf(message);
        return !!card?.answer?.approved && !card.outcome && (!from || (message.from.kind === from.kind && message.from.id === from.id));
      }),
      get: (id) => {
        const message = messages.stored(id);
        return cardOf(message) ? message : undefined;
      },
      pending: ({ topicId, from } = {}) => messages.withPart({ type: 'card', state: 'pending', topicId }).flatMap((message) => {
        if (from && (message.from.kind !== from.kind || message.from.id !== from.id)) return [];
        if (message.status === 'processing') return message.parts.filter(pendingAsk).map((part) => ({ ...message, to: part.to!, parts: [part] }));
        return cardOf(message)?.state === 'pending' ? [message] : [];
      }),
      onRefresh(refresh) {
        const entry = { refresh };
        refreshers.add(entry);
        return () => void refreshers.delete(entry);
      },
    };
    ctx.provide('cards', cards);

    // A person who replies in words to a member's choice card that still waits has answered it with words of their
    // own. The reply is theirs and already goes to the member that asked, so the card only takes the answer down.
    ctx.on('message.appended', ({ message }) => {
      if (!message.replyTo || message.from.kind !== 'member' || !isPerson(message.from.id) || !message.content.trim()) return;
      const asking = messages.forMember(message.from.id).get(message.replyTo);
      const card = cardOf(asking);
      if (!asking || !card || card.state !== 'pending' || base(card.kind) !== 'choice' || card.other === false) return;
      if (asking.from.kind !== 'member' || !message.to.includes(asking.from.id) || !(card.to ?? []).includes(message.from.id)) return;
      recordAnswer(asking, card, { by: message.from.id, at: message.createdAt, picked: [], text: message.content.trim() });
    });

    const withdrawPermissionPrompt = ctx.implement('permission-prompt', (topicId, memberId, event, answer) => {
      const replyId = a2a.live(topicId).find((turn) => turn.turnId === event.turn)?.messageId;
      const previous = replyId ? cardOf(messages.stored(replyId), event.askId) : undefined;
      const card: CardPart = {
        type: 'card', kind: 'choice.ask', ask: event.askId, title: event.title, by: memberId, to: [OWNER_ID],
        options: event.options.map(({ id, label }) => ({ id, label })), other: false, rev: previous ? previous.rev + 1 : 0, state: 'pending',
        data: { kinds: Object.fromEntries(event.options.map(({ id, kind }) => [id, kind])) },
        ...(event.details ? { items: [{ id: event.askId, ...event.details }] } : {}),
      };
      const put = !!a2a.reviseReply(topicId, memberId, event.turn, (parts) => [...parts, card]);
      if (put) askers.set(askerKey(event.turn, event.askId), answer);
      return put;
    });
    ctx.on('turn.closing', ({ turn }) => {
      for (const key of askers.keys()) if (key.startsWith(turn.turnId + '\0')) askers.delete(key);
      if (turn.parts.some(pendingAsk)) {
        a2a.reviseReply(turn.topicId, turn.memberId, turn.turnId, (parts) => parts.map(closedAsk));
      }
    });
    ctx.effect(async () => {
      withdrawPermissionPrompt();
      askers.clear();
      const waiting = cards.pending().filter((message) => message.status === 'processing');
      const turns = new Map(waiting.map((message) => [message.turnId, message]));
      await Promise.all([...turns.values()].map((message) => a2a.stop(message.topicId, message.from.id, { force: true })));
    });
    // A previous process may have stopped between saving a question and settling its reply.
    for (const message of messages.withPart({ type: 'card', state: 'pending' })) {
      if (message.seq !== null && message.parts.some(pendingAsk)) {
        messages.revise(message.id, { content: message.content, parts: message.parts.map(closedAsk) });
      }
    }
    for (const message of messages.withPart({ type: 'card', state: 'answered' })) {
      const card = cardOf(message);
      if (card?.live && !card.outcome) running.set(message.id, message.topicId);
    }

    ctx.use({
      phase: Phase.TOPIC_CONTEXT,
      order: 10,
      handle(topicCtx) {
        const { topicId, member, opening, visibility } = topicCtx;
        if (!opening || !member) return;
        const lines = cards.pending({ topicId }).flatMap((message) => {
          const card = cardOf(message);
          if (!card || message.status === 'processing' || !visibleInTurn(message.visibility, member.id, visibility, members.isExternal)) return [];
          const at = `#${address.message(topicId, message.id)}`;
          const targets = card.to ?? [];
          if (targets.includes(member.id)) return [`- 待我处理的「${card.title}」：${at}`];
          if (card.by === member.id) return [`- 我发起的「${card.title}」，等 ${targets.map(name).join('、') || '机主'} 答复：${at}`];
          const quorum = card.quorum;
          if (quorum?.openedAt !== undefined && !quorum.blocked && quorum.who.includes(member.id) && !card.signs?.some((one) => one.by === member.id)) {
            return [`- 「${card.title}」邀我会签，还没签（已签 ${card.signs?.length ?? 0}，需 ${quorum.need} 票通过）：${at}`];
          }
          return [];
        });
        if (lines.length) {
          topicCtx.appendBlock({ section: 'pickup', title: '和我有关的卡片', lines, more: '用 topic_read 在频道里查看' });
        }
      },
      get: () => ({
        title: '② 和我有关、还没了结的卡片：待我处理的卡片、我发起的待答卡片，邀我会签而我还没签的卡片',
        when: '新会话首轮',
      }),
    });
    const pendingFor = (actorId: string, topicId?: string) => cards.pending(topicId ? { topicId } : {})
      .filter((m) => {
        const part = m.parts[0];
        return part?.type === 'card' && (part.to ?? []).includes(actorId) && m.to.includes(actorId) && visibleTo(m.visibility, actorId, members.isExternal);
      });
    const runningFor = (actorId: string, topicId?: string) => [...running].flatMap(([id, at]) => {
      if (topicId && at !== topicId) return [];
      const message = messages.forMember(actorId).get(id);
      const card = cardOf(message);
      if (!message || !card?.live || card.outcome || topics.get(at)?.deletedAt) return [];
      return (card.to ?? []).includes(actorId) && message.to.includes(actorId) ? [message] : [];
    });
    /** What waits for the owner: cards to answer, and approved ones with a step still running for them to open. */
    const pendingForOwner = (topicId?: string) => [...pendingFor(OWNER_ID, topicId), ...runningFor(OWNER_ID, topicId)]
      .sort((a, b) => a.createdAt - b.createdAt);
    /* The cards waiting for the owner, pushed whole as the collection `cards` (the rows GET /api/cards returns). */
    /* To everyone, the same list as last sent is not sent again (a turn ending or a message deleted elsewhere moves
       no card); a connection asking for its snapshot always gets it. */
    let sentCards: string | undefined;
    const sendCards = (items: Message[], client?: string) => {
      if (client === undefined) {
        const json = JSON.stringify(items);
        if (json === sentCards) return;
        sentCards = json;
      }
      push.send('cards', { op: 'replace', items }, client);
    };
    ctx.on('push.connected', ({ id }) => sendCards(pendingForOwner(), id));
    ctx.effect(() => sendCards([]));
    ctx.onReady(() => {
      sendCards(pendingForOwner());
      sweepExpired();
      checkTargetsAvailability();
    });
    ctx.effect(topics.status.source('cards', (ids) => {
      const hits = pendingForOwner(ids?.size === 1 ? ids.values().next().value : undefined);
      const grouped = new Map<string, number>();
      for (const { topicId } of hits) if (!ids || ids.has(topicId)) grouped.set(topicId, (grouped.get(topicId) ?? 0) + 1);
      return grouped;
    }));
    /* A card written, answered or removed anywhere: the cards are pushed again (once per tick), so a page keeps them
       from this collection alone and needs no message of a topic it does not have open. */
    let resend = false;
    ctx.effect(() => {
      alive = false;
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    });
    ctx.on('host.stopping', () => {
      alive = false;
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    });
    const resendCards = () => {
      if (resend) return;
      resend = true;
      queueMicrotask(() => {
        resend = false;
        if (alive) sendCards(pendingForOwner());
      });
    };
    const cardsChanged = (topicId: string) => {
      topics.status.refresh('cards', topicId);
      resendCards();
    };
    const refreshCards = ({ message }: { message: Message }) => {
      if (message.parts.some((part) => part.type === 'card')) cardsChanged(message.topicId);
    };
    ctx.on('message.appended', refreshCards);
    ctx.on('message.changed', refreshCards);
    ctx.on('message.deleted', ({ topicId, id }) => { running.delete(id); cardsChanged(topicId); armExpiry(); });
    // A running step of a topic in the trash is not the owner's to open: they see it leave, and come back if restored.
    ctx.on('topic.updated', ({ topic }) => { if ([...running.values()].includes(topic.id)) resendCards(); });
    // Only a topic already in the trash is purged, so the owner's cards have left it out since.
    ctx.on('topic.purged', ({ topicIds }) => {
      for (const [id, at] of running) if (topicIds.includes(at)) running.delete(id);
    });
    ctx.on('members.changed', scheduleTargetCheck);
    ctx.on('topic.updated', scheduleTargetCheck);
    ctx.use({
      phase: Phase.TURN_ENDED,
      handle({ turn }) { cardsChanged(turn.topicId); },
      get: () => ({
        title: '刷新本主题待答卡片列表与收件箱角标',
        when: '成员回合结束后',
      }),
    });
    ctx.effect(entry.group('cards', '等人答复的选项卡、审批卡和回合里的权限确认'));
    ctx.effect(entry.op({
      name: 'cards.pending',
      about: '还在等你答复的卡，以及已批准、有一步正在执行等你打开的卡，各主题的一起；带 topicId 只要那个主题的。每张是一条消息，卡在它的 parts 里。',
      input: object({ topicId: { type: 'string' } }),
      http: ['GET', '/api/cards'],
      run: ({ topicId }) => pendingForOwner(topicId),
    }));
    ctx.effect(entry.op({
      name: 'cards.withdraw',
      about: '撤回自己仍在等答复的选项卡或审批卡。卡留在原位置，收件箱移除待答项。',
      input: object({
        id: { type: 'string', description: '卡片消息编号（msg_…）' },
        note: { type: 'string', description: '可选的一句撤回说明' },
      }, ['id']),
      http: ['POST', '/api/cards/:id/withdraw'], agent: true,
      run({ id, note }, { member }) {
        const { message, card } = need(id);
        if (member && !visibleTo(message.visibility, member.id, members.isExternal)) {
          throw new HttpError(404, '没有这张卡');
        }
        if (!member || member.id !== card.by) {
          throw new HttpError(403, '只有发起这张卡的成员才能撤回');
        }
        return cards.close(id, note, { reason: 'withdrawn' });
      },
      text: (message: Message) => `已撤回（消息 ${message.id}）。`,
    }));
    // The picture of an option: a file in the card's topic folder, sent as it is. Not an operation: it answers with a file.
    ctx.effect(entry.route('GET', '/api/cards/:id/image/:option', ({ params, res }) => {
      const { message, card } = need(params.id!);
      if (!visibleTo(message.visibility, OWNER_ID, members.isExternal)) throw new HttpError(404, '没有这张卡');
      const image = card.options?.find((o) => o.id === params.option)?.image;
      const dir = topics.get(message.topicId)?.dir;
      const file = image && dir ? resolve(dir, image) : undefined;
      if (!file || !dir || !existsSync(file) || !statSync(file).isFile() || !realpathSync(file).startsWith(realpathSync(dir) + sep)) throw new HttpError(404, '没有这张图');
      return sendUserFile(res, file);
    }));
    ctx.effect(entry.op({
      name: 'cards.answer',
      about: '答一张卡；被邀请签名的成员用它签名，每人一票并写理由；待处理目标为成员时也用它作答。rev 是卡上的版本。选项卡用 picked 传选项 id，text 传自己写的话。审批卡用 approved 传是否批准，批准有多个方案的卡须用 picked 传一个方案 id；卡的收件人（如机主）直接回复了这张卡时，带 on（那条回复的消息编号）按原话的意思代其作答：批准、拒绝、选方案或选项都行；先确认原话的意思，有歧义先追问；卡上有 remember 时，机主批准可带 remember: true，表示以后都允许。权限确认还要带上卡上的 ask，id 是进行中的回复编号。答过的不能再答。',
      input: object({
        id: { type: 'string' }, rev: { type: 'integer' }, picked: { type: 'array', items: { type: 'string' } }, text: { type: 'string' },
        approved: { type: 'boolean' }, remember: { type: 'boolean' }, ask: { type: 'string' },
        values: { type: 'object', additionalProperties: { type: 'string' }, description: '成员签名时按卡上列出的字段填写' },
        inputs: { type: 'object', secret: true, additionalProperties: { type: 'object', additionalProperties: { type: 'string' } }, description: '收件人补填，按卡上步骤 id 与字段路径提交' },
        on: { type: 'string', description: '收件人直接回复这张卡的那条消息编号：据此代其按原话作答' },
      }, ['id', 'rev']),
      http: ['POST', '/api/cards/:id/answer'], agent: true,
      async run({ id, on, ...answer }, { member, topicId }) {
        if (member && on !== undefined) {
          // A recipient's own words replying directly to this card are their answer; a member relays them. A plugin
          // member declared as the owner's own chat speaks as the owner. Whether the card still waits, and whether
          // that recipient may answer it, is the answer's own check.
          const history = messages.forMember(member.id);
          const words = history.get(on);
          const rawAsked = history.get(id);
          const asked = cardOf(rawAsked) ? rawAsked : undefined;
          if (!words) throw new HttpError(404, '没有这条消息');
          if (!asked) throw new HttpError(404, '没有这张卡');
          if (words.replyTo !== id) throw new HttpError(409, '这条消息不是直接回复这张卡的');
          const speaker = words.from.kind === 'member' && members.ownerAliases().includes(words.from.id) && members.get(words.from.id)?.enabled ? OWNER_ID : words.from.id;
          if (!(cardOf(asked)?.to ?? []).includes(speaker)) throw new HttpError(403, '这条消息不是这张卡的收件人说的');
          return cards.answer(id, speaker, { ...answer, consent: { evidence: on, relayedBy: member.id } });
        }
        if (member) {
          const turnId = topicId ? a2a.live(topicId).find((turn) => turn.memberId === member.id)?.turnId : undefined;
          return cards.answer(id, member.id, { ...answer, ...(turnId ? { turnId } : {}) });
        }
        const message = answer.ask === undefined ? messages.forMember(OWNER_ID).get(id) : undefined;
        const card = cardOf(message);
        if (message && card && (card.to ?? []).includes(OWNER_ID) && card.state === 'pending') for (const { refresh } of [...refreshers]) await refresh(message);
        return cards.answer(id, OWNER_ID, answer);
      },
      text: (message: Message) => {
        const answer = cardOf(message)?.answer;
        if (answer?.via === 'consent') return `已按${answer.by === OWNER_ID ? '机主' : ''}原话${answer.approved === false ? '拒绝' : answer.approved ? '批准' : '作答'}（消息 ${message.id}）。`;
        return `已记下（消息 ${message.id}，rev ${cardOf(message)?.rev}）。`;
      },
    }));
  },
  };
}
