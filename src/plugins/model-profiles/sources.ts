import { address, ArgsError, OWNER_ID, Phase } from 'hostlet/sdk';
import type { Ctx, Entry, Member, Messages, SettledUsage, Topics, TurnRecord } from 'hostlet/sdk';
import { createReviewSource } from './review-source.ts';
import { RECENT_MODEL_MS, type Observation, type ProfileRole, type SourceModule } from './types.ts';
import type { ProfilesStore } from './storage.ts';

export function domainOfTopic(topics: Topics, topicId: string): string {
  const path = topics.path(topicId);
  if (!path.length) return topicId;
  return path.length >= 2 ? path[1]!.id : path[0]!.id;
}

interface TurnFactInput {
  id: string;
  topicId: string;
  memberId: string;
  model: string | null;
  client: string | null;
  status: TurnRecord['status'];
  failure?: TurnRecord['failure'];
  replyId: string;
  startedAt: number;
  endedAt: number;
  modelMismatch?: string;
}

export function turnToObservation(input: TurnFactInput, topics: Topics): Observation {
  const kind = input.status === 'failed'
    ? (input.failure ?? 'failed')
    : input.status === 'canceled'
      ? 'canceled'
      : 'completed';
  const durationMs = input.endedAt >= input.startedAt ? input.endedAt - input.startedAt : undefined;
  return {
    id: `turn:${input.id}`,
    source: 'turn',
    at: input.endedAt,
    member: input.memberId,
    model: input.model,
    client: input.client,
    role: '执行',
    kind,
    sign: input.status === 'failed' ? '-' : '·',
    domain: domainOfTopic(topics, input.topicId),
    link: input.replyId ? `#${address.message(input.topicId, input.replyId)}` : `#${address.topic(input.topicId)}`,
    workId: null,
    meta: {
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(input.replyId ? { replyId: input.replyId } : {}),
      status: input.status,
    },
  };
}

export function mismatchToObservation(input: TurnFactInput, topics: Topics): Observation | null {
  if (!input.modelMismatch) return null;
  return {
    id: `mismatch:${input.id}`,
    source: 'mismatch',
    at: input.endedAt,
    member: input.memberId,
    model: input.model,
    client: input.client,
    role: '执行',
    kind: 'modelMismatch',
    sign: '-',
    domain: domainOfTopic(topics, input.topicId),
    link: input.replyId ? `#${address.message(input.topicId, input.replyId)}` : `#${address.topic(input.topicId)}`,
    note: `配置模型 ${input.modelMismatch}，实际模型 ${input.model ?? '未知'}`,
    workId: null,
    meta: { configuredModel: input.modelMismatch },
  };
}

function settledToInput(turn: SettledUsage, members: { get(id: string): Member | undefined }): TurnFactInput {
  return {
    id: turn.id,
    topicId: turn.topicId,
    memberId: turn.memberId,
    model: turn.model ?? null,
    client: turn.client ?? members.get(turn.memberId)?.adapter ?? null,
    status: turn.status,
    failure: turn.failure,
    replyId: turn.replyId,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    modelMismatch: turn.modelMismatch,
  };
}

function recordToInput(turn: TurnRecord, members: { get(id: string): Member | undefined }): TurnFactInput {
  return {
    id: turn.id,
    topicId: turn.topicId,
    memberId: turn.memberId,
    model: turn.model ?? null,
    client: members.get(turn.memberId)?.adapter ?? null,
    status: turn.status,
    failure: turn.failure,
    replyId: turn.replyId,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt ?? turn.startedAt,
    modelMismatch: turn.modelMismatch,
  };
}

export interface PlanStepLike {
  at: number;
  by: string;
  what: string;
  assignee?: string;
  waitingOn?: string;
  where?: string;
  why?: string;
}

export interface PlanViewLike {
  id: string;
  title: string;
  topicId: string;
  at?: string;
  state: string;
  assignee?: string;
  from?: { message?: string; doc?: { resource: string; section?: string } };
  trail: PlanStepLike[];
}

async function buildModelTimeline(ctx: Ctx, from: number, until: number): Promise<Map<string, { at: number; model: string }[]>> {
  const a2a = ctx.get('a2a');
  const byMember = new Map<string, { at: number; model: string }[]>();
  for await (const batch of a2a.usageBatches(Math.max(0, from), until)) {
    for (const { memberId, model, endedAt } of batch) {
      if (!model) continue;
      let list = byMember.get(memberId);
      if (!list) { list = []; byMember.set(memberId, list); }
      list.push({ at: endedAt, model });
    }
  }
  for (const list of byMember.values()) list.sort((a, b) => a.at - b.at);
  return byMember;
}

function modelAtTime(timeline: ReadonlyMap<string, { at: number; model: string }[]>, memberId: string, at: number): string | null {
  const list = timeline.get(memberId);
  if (!list?.length) return null;
  const floor = at - RECENT_MODEL_MS;
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i]!;
    if (item.at <= at && item.at >= floor) return item.model;
  }
  return null;
}

/** One plan by its id, or nothing when there is none. */
export async function readPlan(entry: Entry, id: string): Promise<PlanViewLike | undefined> {
  try {
    return await entry.invoke('plans.get', { id }) as PlanViewLike;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** Every plan kept in or done in these topics, closed ones too. */
async function plansIn(ctx: Ctx, topicIds: Iterable<string>): Promise<PlanViewLike[]> {
  const entry = ctx.get('entry'), found = new Map<string, PlanViewLike>();
  for (const topic of topicIds) {
    for (const plan of await entry.invoke('plans.list', { topic, closed: true }) as PlanViewLike[]) found.set(plan.id, plan);
  }
  return [...found.values()];
}
const allTopics = (ctx: Ctx) => ctx.get('topics').list().map((topic) => topic.id);

/** What the plans say of who did what, before the models are known (see nameModels). */
function planObservations(ctx: Ctx, list: readonly PlanViewLike[], since: number): Observation[] {
  const topics = ctx.get('topics');
  const members = ctx.get('members');
  const out: Observation[] = [];

  for (const plan of list) {
    const domain = domainOfTopic(topics, plan.at ?? plan.topicId);
    const planLink = `#${address.item('plans', plan.id)}`;
    let currentAssignee: string | undefined;
    let activeWait: { on: string; since: number; why: string; index: number; where?: string } | undefined;

    const closeWait = (endedAt: number) => {
      if (!activeWait) return;
      const wait = activeWait;
      activeWait = undefined;
      if (wait.on === OWNER_ID || endedAt < since || endedAt < wait.since) return;
      const member = members.get(wait.on);
      if (member?.kind === 'person') return;
      const waitMs = endedAt - wait.since;
      const isReviewWait = /复核|review|审|合入|merge/i.test(wait.why);
      const role: ProfileRole = isReviewWait ? '复核' : '承接';
      const kind = /合入|merge/i.test(wait.why) ? 'wait-merge' : isReviewWait ? 'wait-review' : 'wait';
      out.push({
        id: `plan:${plan.id}:wait:${wait.index}`,
        source: 'plan',
        at: endedAt,
        member: wait.on,
        model: null,
        client: member?.adapter ?? null,
        role,
        kind,
        sign: '·',
        domain,
        link: wait.where ? `#${wait.where}` : planLink,
        ...(wait.why ? { note: wait.why } : {}),
        workId: plan.id,
        meta: { waitMs },
      });
    };

    const trail = plan.trail ?? [];
    for (let i = 0; i < trail.length; i++) {
      const step = trail[i]!;
      if (step.what === 'started') {
        closeWait(step.at);
        if (currentAssignee && step.assignee && step.assignee !== currentAssignee && step.at >= since) {
          const prev = members.get(currentAssignee);
          if (prev?.kind !== 'person') {
            out.push({
              id: `plan:${plan.id}:reassigned:${i}`,
              source: 'plan',
              at: step.at,
              member: currentAssignee,
              model: null,
              client: prev?.adapter ?? null,
              role: '承接',
              kind: 'reassigned',
              sign: '·',
              domain,
              link: step.where ? `#${step.where}` : planLink,
              note: step.why ?? `转派给 ${step.assignee}`,
              workId: plan.id,
            });
          }
        }
        if (step.assignee) currentAssignee = step.assignee;
      } else if (step.what === 'waiting') {
        closeWait(step.at);
        if (step.waitingOn && step.waitingOn !== OWNER_ID) {
          activeWait = { on: step.waitingOn, since: step.at, why: step.why ?? '', index: i, where: step.where };
        }
      } else if (step.what === 'continued' || step.what === 'reopened') {
        closeWait(step.at);
      } else if (step.what === 'dropped' || step.what === 'done') {
        closeWait(step.at);
        if (currentAssignee && currentAssignee !== OWNER_ID && step.at >= since) {
          const prev = members.get(currentAssignee);
          if (prev?.kind !== 'person') {
            out.push({
              id: `plan:${plan.id}:${step.what}:${i}`,
              source: 'plan',
              at: step.at,
              member: currentAssignee,
              model: null,
              client: prev?.adapter ?? null,
              role: '承接',
              kind: step.what,
              sign: '·',
              domain,
              link: step.where ? `#${step.where}` : planLink,
              ...(step.why ? { note: step.why } : {}),
              workId: plan.id,
            });
          }
        }
      }
    }
  }

  return out;
}

/** Fills in the model each member was using at the time, from the turns up to then. */
async function nameModels(ctx: Ctx, observations: Observation[]): Promise<Observation[]> {
  if (!observations.length) return observations;
  let from = Infinity, until = 0;
  for (const { at } of observations) { from = Math.min(from, at); until = Math.max(until, at); }
  const timeline = await buildModelTimeline(ctx, from - RECENT_MODEL_MS, until + 1);
  return observations.map((obs) => ({ ...obs, model: modelAtTime(timeline, obs.member, obs.at) }));
}

export function createSources(store: ProfilesStore, opts: { checkOnly?: boolean } = {}): SourceModule[] {
  const turnSource: SourceModule = {
    id: 'turn',
    kind: 'fact',
    available: () => true,
    start(ctx, record) {
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) {
          record(turnToObservation(recordToInput(turn, members), topics));
        },
        get: () => ({
          title: '记录本轮执行结果、耗时与用量到模型画像观测库',
          when: '成员回合结束后',
        }),
      });
    },
    rebuild(ctx, since) {
      const a2a = ctx.get('a2a');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const out: Observation[] = [];
      for (const turn of a2a.settledUsage(since, Date.now() + 1)) {
        out.push(turnToObservation(settledToInput(turn, members), topics));
      }
      return out;
    },
  };

  const mismatchSource: SourceModule = {
    id: 'mismatch',
    kind: 'fact',
    available: () => true,
    start(ctx, record) {
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) {
          const obs = mismatchToObservation(recordToInput(turn, members), topics);
          if (obs) record(obs);
        },
        get: () => ({
          title: '记录实际运行模型与配置模型不一致的观测条目',
          when: '回合报告的模型与配置不一致时',
        }),
      });
    },
    rebuild(ctx, since) {
      const a2a = ctx.get('a2a');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const out: Observation[] = [];
      for (const turn of a2a.settledUsage(since, Date.now() + 1)) {
        const obs = mismatchToObservation(settledToInput(turn, members), topics);
        if (obs) out.push(obs);
      }
      return out;
    },
  };

  const planSource: SourceModule = {
    id: 'plan',
    kind: 'fact',
    available: (ctx) => !!ctx.when('plans'),
    start(ctx, record) {
      let active = true, running = false, queued = false;
      /* The topics whose plans changed since they were last read, all of them to begin with. */
      const due = new Set<string>();
      let everything = true;
      /* What was recorded, less the model: the turns are read only for what is new. */
      const told = new Map<string, string>();
      const ready = () => active && !!ctx.when('plans') && ctx.runtime.has('a2a');

      const sync = async () => {
        if (running) return;
        running = true;
        try {
          while (ready() && (everything || due.size)) {
            const topicIds = everything ? allTopics(ctx) : [...due];
            everything = false;
            due.clear();
            const fresh = planObservations(ctx, await plansIn(ctx, topicIds), 0).filter((obs) => told.get(obs.id) !== JSON.stringify(obs));
            const named = await nameModels(ctx, fresh);
            if (!active || !named.length) continue;
            record(named);
            for (const obs of fresh) told.set(obs.id, JSON.stringify(obs));
          }
        } catch (error) {
          everything = true;   // what was being read is not known to have been recorded: the next change reads it all
          if (active) ctx.runtime.onError('model-profiles plan sync', error);
        } finally {
          running = false;
        }
      };

      const scheduleSync = () => {
        if (queued || !ready()) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          void sync();
        });
      };

      ctx.on('host.stopping', () => { active = false; });
      ctx.when('plans', () => {
        ctx.on('plans.changed', ({ topicIds }) => {
          for (const id of topicIds) due.add(id);
          scheduleSync();
        });
        everything = true;
        if (ctx.runtime.ready) scheduleSync();
      });
      return () => { active = false; };
    },
    rebuild: async (ctx, since) => ctx.when('plans') ? nameModels(ctx, planObservations(ctx, await plansIn(ctx, allTopics(ctx)), since)) : [],
  };

  const memberSource: SourceModule = {
    id: 'member',
    kind: 'judgment',
    available: () => true,
    start() {
      // Recorded synchronously through profiles.observe.
    },
    rebuild(_ctx, since) {
      return store.readMemberObservations().filter((obs) => obs.at >= since);
    },
  };

  const reviewSource = createReviewSource(opts);

  return [turnSource, mismatchSource, planSource, memberSource, reviewSource];
}

export interface ResolvedLink {
  canonical: string;
  topicId?: string;
  messageId?: string;
  message?: ReturnType<Messages['get']>;
  planId?: string;
}

export async function resolveHostLink(
  rawLink: string,
  deps: { ctx: Ctx; topics: Topics; messages: Messages; entry: Entry },
): Promise<ResolvedLink> {
  const trimmed = rawLink.trim();
  if (!trimmed) throw new ArgsError('link 不能为空');

  const withoutHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;

  // #chat-<topicId>/<messageId> or #chat-<topicId>
  const chatMatch = /^chat-([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]+))?$/.exec(withoutHash);
  if (chatMatch) {
    const topicId = chatMatch[1]!;
    const messageId = chatMatch[2];
    const topic = deps.topics.get(topicId);
    if (!topic || topic.deletedAt !== null) {
      throw new ArgsError(`link 指向的主题不存在：${topicId}`);
    }
    if (messageId) {
      const message = deps.messages.get(messageId);
      if (!message || message.topicId !== topicId) {
        throw new ArgsError(`link 指向的消息不存在或不在主题 ${topicId} 中：${messageId}`);
      }
      return { canonical: `#${address.message(topicId, messageId)}`, topicId, messageId, message };
    }
    return { canonical: `#${address.topic(topicId)}`, topicId };
  }

  // #plans/<planId>
  const planMatch = /^plans\/([a-zA-Z0-9_-]+)$/.exec(withoutHash);
  if (planMatch) {
    const planId = decodeURIComponent(planMatch[1]!);
    if (deps.ctx.when('plans')) {
      const found = await readPlan(deps.entry, planId);
      if (!found) throw new ArgsError(`link 指向的规划不存在：${planId}`);
      return { canonical: `#${address.item('plans', planId)}`, planId, topicId: found.at ?? found.topicId };
    }
    return { canonical: `#${address.item('plans', planId)}`, planId };
  }

  // res:topic/<topicId>/... | res:ref/... | res:work/...
  if (trimmed.startsWith('res:')) {
    const works = deps.ctx.when('works');
    if (works) {
      const ref = works.parseResource(trimmed);
      if (!ref) throw new ArgsError(`link 资源地址格式无效：${trimmed}`);
      if (ref.kind === 'topic') {
        const topic = deps.topics.get(ref.topicId);
        if (!topic || topic.deletedAt !== null) throw new ArgsError(`link 指向的主题不存在：${ref.topicId}`);
        return { canonical: trimmed, topicId: ref.topicId };
      }
      return { canonical: trimmed };
    }
    if (/^res:(?:topic|ref|work)\/[^\s]+$/.test(trimmed)) {
      return { canonical: trimmed };
    }
  }

  throw new ArgsError(`link 必须是宿主内可打开的地址（如 #chat-<主题>/<消息>、#plans/<规划> 或 res:...）：${trimmed}`);
}
