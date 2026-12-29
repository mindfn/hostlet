import {
  address, ArgsError, errorText, HttpError, log, ltext, OWNER_ID, readJson, writeDocuments,
} from 'hostlet/sdk';
import type {
  Card, CardAnswer, Ctx, Home, Message, NoticeGroup, PreparedOp, Quorum, ResolvedSign, Sender,
} from 'hostlet/sdk';

export const APPROVAL_NOTICE_GROUP: NoticeGroup = {
  key: 'approval',
  title: '审批',
  titleI18n: ltext('host.notice.groups.approval'),
};

type Step = { op: string; args: unknown; targets?: string[]; grant?: string | null };

/** What the approval provider keeps on a card members may sign. */
export interface SignData {
  /** What is approved: a second card for it is not sent, and a refusal cools it down. */
  key: string;
  /** The requester's turn when it asked: its model is what signers have to differ from. */
  turnId?: string;
  subjects?: string[];
  /** When members may be invited, for a card whose signers the host picks. */
  opensAt?: number;
}

interface State {
  cooldowns: Record<string, number>;
}

const cardOf = (message: Message) => message.parts[0] as Card & { type: 'card' };
export const signData = (message: Message) => cardOf(message).data?.sign as SignData | undefined;
const stepsOf = (card: Card) => card.data?.steps as Step[] | undefined;
/** The same value whatever order its keys were given in. */
const canonical = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  : item));
/** A set of ids, same value however they were ordered or however often repeated. */
const setOf = (ids?: readonly string[]) => [...new Set(ids ?? [])].sort();
const clock = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });

/**
 * Who besides the owner may approve, for operations whose effective policy allows co-signing. The owner can always
 * answer and settles a card at once. Members are invited only when the owner has been quiet and the operation's wait
 * has passed (or at once, when the operation names its signers); their votes are checked against the live policy and
 * effective models (turn-reported > configured > latest reported) just before the card settles, blocking overlapping
 * verified families and falling back to distinct members when either side has no verified families yet.
 */
export function signing(ctx: Ctx, home: Home, sender: Sender) {
  const entry = ctx.get('entry');
  const config = ctx.get('config');
  const cards = ctx.when('cards')!;
  const members = ctx.get('members');
  const a2a = ctx.get('a2a');
  const instances = ctx.get('instances');
  const notices = ctx.get('notices');
  const numberSetting = (key: string, fallback: number) => {
    const value = config.get<unknown>('settings', key);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  const quietMs = () => numberSetting('approval.quiet', 30) * 60_000;
  const cooldownMs = () => numberSetting('approval.cooldown', 360) * 60_000;
  const expireMs = () => numberSetting('approval.expire', 24) * 3_600_000;
  const name = (id: string) => members.get(id)?.name ?? id;

  const file = home.path('data', 'host-api', 'signing.json');
  const started = Date.now();
  const loaded = home.checkOnly ? undefined : readJson<Partial<State>>(file, {});
  const state: State = { cooldowns: loaded?.cooldowns ?? {} };
  const save = () => {
    if (!home.checkOnly) writeDocuments(home, [{ path: file, value: state }]);
  };
  // When the owner was last active is derived at runtime from owner messages and answers: never a per-message file write.
  let ownerActiveAt = started;

  const declared = (opName: string) => entry.ops().ops.find((op) => op.name === opName);
  const sharedFamilies = (a: readonly string[], b: readonly string[]) => a.filter((one) => b.includes(one));
  const familiesOf = (memberId: string, turnId?: string) => {
    const models = ctx.when('models');
    if (!models) throw new Error('模型服务未启用，无法核对会签成员');
    return models.familiesOf(models.effectiveModel(memberId, turnId));
  };
  const turnOf = (topicId: string | undefined, memberId: string) => (topicId ? a2a.live(topicId).find((turn) => turn.memberId === memberId)?.turnId : undefined);
  const ours = () => cards.pending({ from: sender }).filter((message) => signData(message));
  const keyOf = ({ op, args, subjects, targets }: PreparedOp) => {
    const affected = setOf(subjects);
    const scope = setOf(targets);
    return affected.length || scope.length
      ? `${op.name} ${canonical({ subjects: affected, targets: scope })}`
      : `${op.name} ${canonical(args)}`;
  };
  const sameIds = (a?: readonly string[], b?: readonly string[]) => {
    const first = new Set(a ?? []);
    const second = new Set(b ?? []);
    return first.size === second.size && [...first].every((id) => second.has(id));
  };
  const expiredAt = (message: Message) => cardOf(message).expiresAt;
  const closeExpiredIfDue = (message: Message, now = Date.now()): boolean => {
    const at = expiredAt(message);
    if (at === undefined || at > now) return false;
    cards.close(message.id, '会签卡已过期', { reason: 'expired' });
    return true;
  };

  /** Re-resolve the operation's current reach, targets, subjects, grant and co-sign policy against what was asked. */
  const liveScope = (message: Message): { rule: ResolvedSign; subjects: string[] } | { reason: string } => {
    const card = cardOf(message);
    const step = stepsOf(card)?.[0];
    const data = signData(message)!;
    if (!step) return { reason: '这个操作已经不在了，等机主处理' };
    const requester = card.by ? members.get(card.by) : undefined;
    if (!requester || !requester.enabled) return { reason: '提请的成员已不可用，等机主处理' };
    let prepared: PreparedOp;
    try {
      prepared = entry.prepare(step.op, step.args, { member: requester, topicId: message.topicId }, { resolved: true });
    } catch (error) {
      return { reason: `当前条件已变化（${errorText(error)}），等机主处理` };
    }
    if (prepared.outside) return { reason: '目标已超出发起者所在主题的直接操作范围，等机主处理' };
    if ((step.targets || prepared.targets) && !sameIds(step.targets, prepared.targets)) {
      return { reason: '受影响的主题范围已变化，等机主处理' };
    }
    if (!sameIds(data.subjects, prepared.subjects)) return { reason: '受影响的成员范围已变化，等机主处理' };
    if ((prepared.op.grant || prepared.op.bind || step.grant !== undefined) && (prepared.binding ?? prepared.grant?.key ?? null) !== (step.grant ?? null)) {
      return { reason: '批准的对象已变化，等机主处理' };
    }
    if (keyOf(prepared) !== data.key) return { reason: '审批标的已变化，等机主处理' };
    if (!prepared.sign) return { reason: '会签已关闭，等机主处理' };
    return { rule: prepared.sign, subjects: prepared.subjects ?? [] };
  };

  /** Members who may sign for this requester here, verified cross-family first, fewest busy first, and of as many families as there are. */
  const candidates = (topicId: string, by: string, data: SignData, subjects: readonly string[], need: number): string[] => {
    const mine = familiesOf(by, data.turnId);
    const busy = new Map<string, number>();
    for (const instance of instances.list()) if (instance.busy) busy.set(instance.memberId, (busy.get(instance.memberId) ?? 0) + 1);
    const pool = members.list()
      .filter((member) => member.kind === 'agent' && member.enabled && member.id !== by && !subjects.includes(member.id) && a2a.worksIn(topicId, member.id))
      .map((member) => ({ id: member.id, families: familiesOf(member.id, turnOf(topicId, member.id)), busy: busy.get(member.id) ?? 0 }))
      .filter((one) => !sharedFamilies(one.families, mine).length)
      .sort((a, b) => Number(b.families.length > 0) - Number(a.families.length > 0) || a.busy - b.busy);
    const picked: typeof pool = [];
    for (const one of pool) if (picked.length < need && !picked.some((other) => sharedFamilies(other.families, one.families).length > 0)) picked.push(one);
    for (const one of pool) if (picked.length < need && !picked.includes(one)) picked.push(one);
    return picked.length === need ? picked.map((one) => one.id) : [];
  };
  const namedProblem = (signers: string[], topicId: string, by: string, data: SignData, need: number) => {
    if (signers.length !== need) return `要点名 ${need} 位签名人`;
    if (new Set(signers).size !== signers.length) return '点名的签名人不能重复';
    const mine = familiesOf(by, data.turnId);
    for (const id of signers) {
      const member = members.get(id);
      if (!member || member.kind !== 'agent' || !member.enabled) return `${name(id)} 不是可用的成员`;
      if (id === by || data.subjects?.includes(id)) return `${name(id)} 不能为这件事签名`;
      if (!a2a.worksIn(topicId, id)) return `${name(id)} 不在这个主题的成员里`;
      const families = familiesOf(id, turnOf(topicId, id));
      const overlap = sharedFamilies(mine, families);
      if (overlap.length) return `${name(id)} 与你同属 ${overlap.join('、')} 系列，要点名其他系列的成员`;
    }
  };

  /**
   * How a request is put to members, when its effective policy lets them sign: a card already waiting for the same
   * thing, or the quorum and bookkeeping of a new one. Returns `undefined` when only the owner can approve it.
   */
  const prepare = (request: PreparedOp & { caller: { member?: { id: string }; topicId?: string } }) => {
    const { op, args, caller } = request;
    const stale = op.stale?.(args);
    if (stale) throw new HttpError(409, `${stale}，不用提请`);
    const rule = request.sign;
    if (!rule) return undefined;
    const key = keyOf(request);
    const now = Date.now();
    const until = state.cooldowns[key];
    if (until && until > now) throw new HttpError(409, `同一件事刚被拒绝过，冷却到 ${clock(until)} 之后才能再提请`);
    for (const message of ours()) {
      if (signData(message)!.key !== key) continue;
      if (closeExpiredIfDue(message, now)) continue;
      const step = stepsOf(cardOf(message))?.[0];
      const gone = step ? declared(step.op)?.stale?.(step.args) : undefined;
      if (gone) {
        cards.close(message.id, `${gone}，这张卡已失效`, { reason: 'superseded' });
        continue;
      }
      return { existing: message.id };
    }
    const by = caller.member!.id;
    const topicId = caller.topicId!;
    const turnId = turnOf(topicId, by);
    const expiresAt = now + expireMs();
    const data: SignData = {
      key, ...(turnId ? { turnId } : {}), ...(request.subjects?.length ? { subjects: request.subjects } : {}),
    };
    const quorum: Quorum = { need: rule.members, who: [], onReject: rule.onReject, ...(rule.fields ? { fields: rule.fields } : {}) };
    if (request.signers) {
      const problem = namedProblem(request.signers, topicId, by, data, rule.members);
      if (problem) throw new ArgsError(problem);
      return {
        quorum: { ...quorum, who: request.signers, openedAt: now }, sign: data, inbox: rule.ownerInbox, expiresAt,
        note: `机主可随时决定；已邀请 ${request.signers.map(name).join('、')} 签名`,
      };
    }
    data.opensAt = now + rule.wait * 60_000;
    return {
      quorum, sign: data, inbox: rule.ownerInbox, expiresAt,
      note: `机主可随时决定。机主静默 ${quietMs() / 60_000} 分钟且卡发出 ${rule.wait} 分钟后，邀请 ${rule.members} 位其他系列的成员会签`,
    };
  };

  /** Invite the signers of a card whose time has come; when it is not yet, when it will be. */
  const open = (message: Message): number | undefined => {
    if (closeExpiredIfDue(message)) return;
    const card = cardOf(message);
    const step = stepsOf(card)?.[0];
    const data = signData(message)!;
    const op = step ? declared(step.op) : undefined;
    const gone = op ? op.stale?.(step!.args) : '这个操作已经不在了';
    if (gone) {
      cards.close(message.id, `${gone}，这张卡已失效`, { reason: 'superseded' });
      return;
    }
    const live = liveScope(message);
    const now = Date.now();
    const quorum = card.quorum!;
    if ('reason' in live) {
      cards.update(message.id, { quorum: { ...quorum, openedAt: now, blocked: live.reason } });
      tell(message, 'blocked', `「${card.title}」未能开放成员会签：${live.reason}`);
      return;
    }
    // The publicity period the rule in force now gives this call. If it is longer than the one recorded when the card
    // was sent, hand back that period so the next tick writes it down and waits it out.
    const opensAt = message.createdAt + live.rule.wait * 60_000;
    const due = Math.max(opensAt, ownerActiveAt + quietMs());
    if (due > now) return opensAt;
    const who = candidates(message.topicId, card.by!, data, live.subjects, live.rule.members);
    cards.update(message.id, {
      quorum: { ...quorum, need: live.rule.members, who, openedAt: now, ...(who.length ? {} : { blocked: '没有足够的可签名成员，等机主处理' }) },
    });
  };

  /** When the card may open to members: the publicity period recorded at send (or revised by `open`) plus the owner's quiet. */
  const opensAtOf = (message: Message): number | undefined => {
    const card = cardOf(message);
    const data = signData(message);
    if (!data || card.quorum?.openedAt !== undefined || data.opensAt === undefined) return undefined;
    return Math.max(data.opensAt, ownerActiveAt + quietMs());
  };
  let timer: NodeJS.Timeout | undefined;
  const tick = () => {
    const now = Date.now();
    for (const message of ours()) {
      const data = signData(message)!;
      try {
        const opensAt = opensAtOf(message);
        if (opensAt !== undefined && opensAt <= now) {
          const later = open(message);
          if (later !== undefined && later !== data.opensAt) {
            cards.update(message.id, { data: { ...cardOf(message).data, sign: { ...data, opensAt: later } } });
          }
        }
      } catch (error) {
        log('host-api', `the signing card ${message.id} could not be moved on`, error);
      }
    }
    arm();
  };
  const arm = () => {
    clearTimeout(timer);
    let next = Infinity;
    for (const message of ours()) {
      const opensAt = opensAtOf(message);
      if (opensAt !== undefined) next = Math.min(next, opensAt);
    }
    if (next === Infinity) return;
    timer = setTimeout(tick, Math.min(Math.max(0, next - Date.now()), 2 ** 31 - 1));
    timer.unref();
  };
  ctx.effect(() => clearTimeout(timer));

  /** Why members' votes cannot settle this card now, checked against the live policy and the turns they signed in. */
  const refusal = (message: Message, answer: CardAnswer): string | undefined => {
    const at = expiredAt(message);
    if (at !== undefined && at <= Date.now()) return '会签卡已过期';
    const card = cardOf(message);
    const data = signData(message)!;
    const live = liveScope(message);
    if ('reason' in live) return live.reason;
    const mine = familiesOf(card.by!, data.turnId);
    const signs = answer.signs ?? [];
    let votes: typeof signs;
    if (answer.approved) {
      votes = signs.filter((one) => one.approved);
      if (votes.length < live.rule.members) return `会签现在要 ${live.rule.members} 票，等机主处理`;
    } else {
      if (live.rule.onReject !== 'reject') return '反对票不能直接拒绝，等机主处理';
      votes = signs.filter((one) => !one.approved);
      if (!votes.length) return '没有有效的反对票，等机主处理';
    }
    for (const one of votes) {
      if (!members.get(one.by)?.enabled) return `${name(one.by)} 已停用，等机主处理`;
      if (one.by === card.by || live.subjects.includes(one.by)) return `${name(one.by)} 不能为这件事签名，等机主处理`;
      if (!a2a.worksIn(message.topicId, one.by)) return `${name(one.by)} 不在这个主题的成员里，等机主处理`;
      const families = familiesOf(one.by, one.turnId);
      const overlap = sharedFamilies(mine, families);
      if (overlap.length) return `${name(one.by)} 签名时与发起者同属 ${overlap.join('、')} 系列，等机主处理`;
    }
  };

  const ownerInboxOff = (message: Message) => {
    const step = stepsOf(cardOf(message))?.[0];
    const op = step ? declared(step.op) : undefined;
    return op?.sign?.ownerInbox === false;
  };
  const tell = (message: Message, key: string, text: string) => {
    if (!ownerInboxOff(message)) notices.add({
      from: sender, group: APPROVAL_NOTICE_GROUP, text, open: address.message(message.topicId, message.id), key: `host-api:${key}:${message.id}`,
    });
  };
  const approvalMeta = (message: Message) => {
    const card = cardOf(message);
    const step = stepsOf(card)?.[0];
    if (!step || !card.by) return undefined;
    const turnId = (card.data?.turnId as string | undefined) ?? signData(message)?.turnId;
    return { card: message.id, topicId: message.topicId, op: step.op, args: step.args, by: card.by, ...(turnId ? { turnId } : {}) };
  };

  ctx.on('config.changed', ({ scope, key }) => {
    if (scope === 'settings' && (key === undefined || key.startsWith('approval.'))) arm();
  });
  ctx.on('message.appended', ({ message }) => {
    if (message.from.kind === 'member' && message.from.id === OWNER_ID) ownerActiveAt = Math.max(ownerActiveAt, message.createdAt);
  });
  ctx.on('card.answered', ({ message, answer }) => {
    if (answer.by === OWNER_ID) ownerActiveAt = Math.max(ownerActiveAt, answer.at);
    if (message.from.kind !== sender.kind || message.from.id !== sender.id) return;
    const data = signData(message);
    if (data && !answer.approved) {
      state.cooldowns = Object.fromEntries(Object.entries(state.cooldowns).filter(([, until]) => until > answer.at));
      state.cooldowns[data.key] = answer.at + cooldownMs();
      save();
    }
    const meta = approvalMeta(message);
    if (meta) {
      ctx.runtime.emit('approval.settled', {
        ...meta, resolution: answer.approved ? 'approved' : 'rejected', via: answer.via ?? 'owner', answer,
      });
    }
    arm();
  });
  ctx.on('card.closed', ({ message, note, reason }) => {
    if (message.from.kind !== sender.kind || message.from.id !== sender.id) return;
    const meta = approvalMeta(message);
    if (meta) {
      const expired = reason === 'expired';
      ctx.runtime.emit('approval.settled', {
        ...meta, resolution: expired ? 'expired' : 'withdrawn', ...(note ? { note } : {}),
      });
    }
    arm();
  });
  ctx.on('card.signed', ({ message, card, signature }) => {
    if (message.from.kind !== sender.kind || message.from.id !== sender.id || !card.quorum?.blocked) return;
    const text = !signature.approved && card.quorum.onReject !== 'reject'
      ? `${name(signature.by)} 反对「${card.title}」，成员会签已停止，等你裁决`
      : `「${card.title}」成员会签未结算：${card.quorum.blocked}`;
    tell(message, 'blocked', text);
  });

  // Approved before the host stopped and never written about: it may or may not have been done. Say so once, when every
  // plugin that follows a card listens. A mere reload of this plugin leaves the step running, and it reports for itself.
  if (!ctx.runtime.ready && !home.checkOnly) ctx.onReady(() => {
    for (const message of cards.awaitingOutcome({ from: sender })) {
      const { answer, by, title } = cardOf(message);
      if (answer!.at >= started) continue;
      try {
        cards.report(message.id, {
          outcome: { ok: false, unconfirmed: true, text: '执行期间宿主重启了，请核对后决定是否重新提请' },
          ...(by && a2a.worksIn(message.topicId, by) ? { tell: [by] } : {}),
        });
        notices.add({
          from: sender, group: APPROVAL_NOTICE_GROUP, text: `「${title}」批准后宿主重启了，执行结果待确认`,
          open: address.message(message.topicId, message.id), key: `host-api:unconfirmed:${message.id}`,
        });
      } catch (error) {
        log('host-api', `the outcome of ${message.id} could not be marked unconfirmed`, errorText(error));
      }
    }
  });
  arm();

  return {
    turnOf,
    prepare,
    arm,
    refusal,
    /** After members' votes settled it and it was carried out: the owner hears of it. */
    settled(message: Message, outcome: string) {
      const answer = cardOf(message).answer!;
      if (answer.via !== 'quorum') return;
      tell(message, 'quorum', `${(answer.signs ?? []).filter((one) => one.approved).map((one) => name(one.by)).join('、')} 会签放行了「${cardOf(message).title}」：${outcome}`);
    },
  };
}
