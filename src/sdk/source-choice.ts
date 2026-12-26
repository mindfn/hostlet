import { isDeepStrictEqual } from 'node:util';
import { defaultI18n, ltext } from '../core/i18n.ts';
import { HttpError } from '../core/entry.ts';
import type { LText } from '../core/i18n.ts';
import type { Sender, Topic } from '../core/types.ts';
import type { Card } from './contracts.ts';
import type { Ctx } from '../runtime/runtime.ts';
import type { SourceChoice } from './contracts.ts';

export interface SourceConflict {
  key: string;
  kind: 'topic' | 'native';
  name: string;
  localPath: string;
  upstream: string;
  upstreamVersion: string;
  choices: SourceChoice[];
  title: LText;
  body: LText;
}

export interface SourceDecision {
  kind: SourceConflict['kind'];
  choice: SourceChoice;
  localPath: string;
  upstream: string;
  upstreamVersion: string;
  at: number;
}

export type SourceDecisions = Record<string, SourceDecision>;
export interface SourceState<C extends SourceConflict> {
  conflicts: C[];
  decisions: SourceDecisions;
  partial?: boolean;
}

export function sourceChoiceOf(conflict: SourceConflict, decisions: SourceDecisions): SourceChoice | null {
  const decision = Object.hasOwn(decisions, conflict.key) ? decisions[conflict.key] : undefined;
  if (decision?.kind !== conflict.kind || decision.localPath !== conflict.localPath || decision.upstream !== conflict.upstream) return null;
  if (!conflict.choices.includes(decision.choice)) return null;
  if (decision.choice === 'use-upstream') return decision.choice;
  return decision.upstreamVersion === conflict.upstreamVersion ? decision.choice : null;
}

const sameSender = (a: Sender, b: Sender) => a.kind === b.kind && a.id === b.id;
const cardData = (conflict: SourceConflict) => ({
  key: conflict.key,
  kind: conflict.kind,
  name: conflict.name,
  localPath: conflict.localPath,
  upstream: conflict.upstream,
  upstreamVersion: conflict.upstreamVersion,
});

export function sourceChoices<C extends SourceConflict>(ctx: Ctx, spec: {
  sender: Sender;
  label: string;
  read(topic: Topic): SourceState<C> | Promise<SourceState<C>>;
  store(topic: Topic, decisions: SourceDecisions): void;
  chosen(topic: Topic, conflict: C, choice: SourceChoice | null): void;
}): {
  refresh(topic: Topic): Promise<SourceState<C>>;
  /** The topic's sources and choices as they stand, without touching its cards or stored choices. */
  read(topic: Topic): Promise<SourceState<C>>;
  choose(topic: Topic, key: string, choice: SourceChoice | null, upstreamVersion?: string): Promise<C>;
} {
  const topics = ctx.get('topics');
  const labels = {
    'keep-local': ltext('host.notice.source.keepLocal'),
    'use-upstream': ltext('host.notice.source.useUpstream'),
  } satisfies Record<SourceChoice, LText>;

  const cardSpec = (conflict: C) => {
    const options = conflict.choices.map((id) => ({ id, label: defaultI18n.render(labels[id]) }));
    const i18n = {
      title: conflict.title,
      body: conflict.body,
      options: Object.fromEntries(conflict.choices.map((id) => [id, labels[id]])),
    };
    return {
      title: defaultI18n.render(conflict.title),
      body: defaultI18n.render(conflict.body),
      i18n,
      data: cardData(conflict),
      options,
    };
  };

  const closePending = (topic: Topic, note: string) => {
    const cards = ctx.when('cards');
    if (!cards) return;
    for (const message of cards.pending({ topicId: topic.id, from: spec.sender })) cards.close(message.id, note);
  };

  const syncCards = (topic: Topic, state: SourceState<C>) => {
    const cards = ctx.when('cards');
    if (!cards || !ctx.runtime.ready) return;
    if (topic.deletedAt || topic.archivedAt !== null) {
      closePending(topic, topic.deletedAt ? '主题已删除' : '主题已归档');
      return;
    }
    const waiting = new Map<string, { message: ReturnType<typeof cards.pending>[number]; card: Card }>();
    for (const message of cards.pending({ topicId: topic.id, from: spec.sender })) {
      const card = message.parts[0] as Card;
      const key = (card.data as { key?: unknown } | undefined)?.key;
      waiting.set(typeof key === 'string' ? key : `\0${message.id}`, { message, card });
    }
    for (const conflict of state.conflicts) {
      if (sourceChoiceOf(conflict, state.decisions)) continue;
      const specForCard = cardSpec(conflict);
      const previous = waiting.get(conflict.key);
      if (!previous) {
        cards.send({
          topicId: topic.id, from: spec.sender,
          card: { kind: 'choice', ...specForCard, other: false },
        });
      } else if (
        !isDeepStrictEqual(previous.card.i18n, specForCard.i18n)
        || !isDeepStrictEqual(previous.card.data, specForCard.data)
        || !isDeepStrictEqual(previous.card.options, specForCard.options)
      ) {
        cards.update(previous.message.id, specForCard);
      }
      waiting.delete(conflict.key);
    }
    if (state.partial) return;
    const active = new Set(state.conflicts.map((conflict) => conflict.key));
    for (const [key, { message }] of waiting) {
      cards.close(message.id, active.has(key) ? `已在 ${spec.label} 来源中处理` : `${spec.label} 来源冲突已消失`);
    }
  };

  const queues = new Map<string, Promise<void>>();
  const queued = <T>(topic: Topic, work: () => Promise<T>): Promise<T> => {
    const before = queues.get(topic.id) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(work);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(topic.id, tail);
    void tail.then(() => {
      if (queues.get(topic.id) === tail) queues.delete(topic.id);
    });
    return run;
  };

  const openTopic = (topic: Topic) => {
    const current = topics.get(topic.id);
    if (!current || current.deletedAt) throw new HttpError(409, '主题已删除');
    if (current.archivedAt !== null) throw new HttpError(409, '主题已归档');
    return current;
  };

  const decide = (topic: Topic, state: SourceState<C>, conflict: C, choice: SourceChoice | null) => {
    const current = openTopic(topic);
    if (choice) {
      const value: SourceDecision = {
        kind: conflict.kind, choice, localPath: conflict.localPath,
        upstream: conflict.upstream, upstreamVersion: conflict.upstreamVersion, at: Date.now(),
      };
      Object.defineProperty(state.decisions, conflict.key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      delete state.decisions[conflict.key];
    }
    spec.store(topic, state.decisions);
    syncCards(current, state);
    spec.chosen(topic, conflict, choice);
  };

  const refresh = (topic: Topic): Promise<SourceState<C>> => queued(topic, async () => {
    const state = await spec.read(topic);
    const current = topics.get(topic.id);
    if (!current || current.deletedAt || current.archivedAt !== null) {
      if (current) syncCards(current, state);
      return state;
    }
    if (!state.partial) {
      const valid = new Set(state.conflicts.filter((conflict) => sourceChoiceOf(conflict, state.decisions)).map((conflict) => conflict.key));
      const stale = Object.keys(state.decisions).filter((key) => !valid.has(key));
      if (stale.length) {
        openTopic(topic);
        for (const key of stale) delete state.decisions[key];
        spec.store(topic, state.decisions);
      }
    }
    syncCards(current, state);
    return state;
  });

  const choose = async (topic: Topic, key: string, choice: SourceChoice | null, upstreamVersion?: string): Promise<C> => {
    if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
    return queued(topic, async () => {
      const state = await spec.read(topic);
      const conflict = state.conflicts.find((item) => item.key === key);
      if (!conflict) throw new HttpError(404, `没有这个 ${spec.label} 来源冲突`);
      if (choice && !conflict.choices.includes(choice)) {
        throw new HttpError(400, '这一项只能保留本地：先移走客户端目录里的本地副本，才能改用上游');
      }
      if (choice === 'keep-local' && upstreamVersion && upstreamVersion !== conflict.upstreamVersion) {
        throw new HttpError(409, `上游 ${spec.label} 已更新，请查看当前来源后再选`);
      }
      decide(topic, state, conflict, choice);
      return conflict;
    });
  };

  ctx.when('cards', (cards) => cards.onRefresh((message) => {
    if (!sameSender(message.from, spec.sender)) return;
    const topic = topics.get(message.topicId);
    if (topic) return refresh(topic).then(() => undefined);
  }));

  ctx.on('card.answering', ({ message, accept }) => {
    if (!sameSender(message.from, spec.sender)) return;
    accept(async ({ message, card, answer }) => {
      const topic = topics.get(message.topicId);
      if (!topic || topic.deletedAt) return { ok: false, text: `${spec.label} 来源冲突已消失` };
      if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      return queued(topic, async () => {
        const state = await spec.read(topic);
        const shown = card.data as { key?: unknown } | undefined;
        const conflict = typeof shown?.key === 'string' ? state.conflicts.find((item) => item.key === shown.key) : undefined;
        const decided = conflict && sourceChoiceOf(conflict, state.decisions);
        if (!conflict || decided || !isDeepStrictEqual(shown, cardData(conflict))) {
          syncCards(topics.get(topic.id) ?? topic, state);
          return {
            ok: false,
            text: !conflict ? `${spec.label} 来源冲突已消失`
              : decided ? `已在 ${spec.label} 来源中处理`
              : `${spec.label} 来源已更新，请查看当前来源后再选`,
          };
        }
        const choice = answer.picked![0] as SourceChoice;
        decide(topic, state, conflict, choice);
        return { ok: true, text: choice === 'use-upstream' ? '已改用上游' : '已保留本地' };
      });
    });
  });

  ctx.on('topic.updated', ({ topic }) => {
    if (!topic.deletedAt && topic.archivedAt === null) return;
    closePending(topic, topic.deletedAt ? '主题已删除' : '主题已归档');
  });

  const restore = async () => {
    const cards = ctx.when('cards');
    if (!cards) return;
    const waiting = new Set(cards.pending({ from: spec.sender }).map((message) => message.topicId));
    for (const topicId of waiting) {
      const topic = topics.get(topicId);
      if (topic) await refresh(topic);
    }
  };
  // On a cold start, wait for the plugins that supply upstream sources.
  ctx.when('cards', () => {
    ctx.onReady(restore);
  });

  return { refresh, read: async (topic: Topic) => spec.read(topic), choose };
}
