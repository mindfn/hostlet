import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  array, HttpError, locatorField, newId, object, OWNER_ID, parseResource, removePathSync, renamePathSync, resourceField, resourceWithin,
  validateLocator,
} from 'hostlet/sdk';
import type { Locator, Member, Plugin, ResourceRef, Schema, Topic } from 'hostlet/sdk';
import { annotationFollowups } from './followups.ts';

const kinds = ['comment', 'review'] as const;
const outcomes = ['accepted', 'rejected'] as const;
type Outcome = typeof outcomes[number];
type Decision = { outcome: Outcome; by: string; at: number };
type Revision = { by: string; role: Member['kind']; body: string; at: number };
/** `request` and `turnId`: the follow-up this entry answered, and the turn that wrote it. */
type Entry = Revision & { id: string; editedBy?: string; editedAt?: number; history?: Revision[]; request?: string; turnId?: string };
type Card = {
  id: string; topicId: string; resource: ResourceRef; excerpt: string; entries: Entry[];
  /** The follow-up requests sent from this card that someone still has to read. Never shown. */
  asks?: string[];
} & ({ kind: 'comment'; locator?: Locator } | { kind: 'review'; locator: Locator; decision?: Decision });

const FILE = 'annotations.json';
const MAX_ANNOTATION_BODY = 16 * 1024;
const PATH = '/api/topics/:id/annotations';
const id = { type: 'string' } as const;
const scopes = ['topic', 'lineage', 'all'] as const;
type ListQuery = {
  topicId: string; scope?: typeof scopes[number]; resource?: string;
};
const annotationId = { type: 'string', description: '批注编号' } as const;
const entryId = { type: 'string', description: '条目编号' } as const;
const to = array({ type: 'string', member: true, description: '追问的成员' });
const kind = { type: 'string', enum: [...kinds], description: 'comment：批注，默认。review：可接受或拒绝的审阅意见。' } satisfies Schema;
const outcome = { type: 'string', enum: [...outcomes] } satisfies Schema;
const body = { type: 'string', description: '条目正文' } as const;
const request = { type: 'string', description: '写回追问时填追问消息里的 request；普通编辑不填' } as const;
const text = { type: 'string' } as const, time = { type: 'number' } as const, by = { type: 'string', member: true } as const;
const said = { by, role: { type: 'string', enum: ['person', 'agent', 'plugin'] }, body: text, at: time } satisfies Record<string, Schema>;
const entryOutput = object({
  ...said, id: text, editedBy: by, editedAt: time, history: array(object(said, ['by', 'role', 'body', 'at'])), request: text, turnId: text,
}, ['id', 'by', 'role', 'body', 'at']);
const cardOutput = object({
  id: text, topicId: text, resource: resourceField, kind, locator: locatorField, excerpt: text, entries: array(entryOutput), title: text,
  decision: object({ outcome, by, at: time }, ['outcome', 'by', 'at']), available: { type: 'boolean' }, readOnly: { type: 'boolean' },
  followup: object({ options: array(by), defaultId: by }, ['options']),
  delivery: object({ status: text, targets: array(object({ memberId: by, status: text, turnId: text, error: text }, ['memberId', 'status'])) }, ['targets']),
}, ['id', 'topicId', 'resource', 'kind', 'excerpt', 'entries', 'title', 'available', 'readOnly', 'followup']);
const json = (value: unknown) => JSON.stringify(value);
const structural = (topic: Topic) => json([topic.parentId, topic.archivedAt, topic.deletedAt, topic.refs, topic.members, topic.defaultMember]);

function bodyText(value: string) {
  const text = value.trim();
  if (!text) throw new HttpError(400, '请填写批注正文');
  if (Buffer.byteLength(text) > MAX_ANNOTATION_BODY) throw new HttpError(413, '批注正文最多 16 KB');
  return text;
}

const annotations: Plugin = {
  name: 'annotations',
  title: '批注',
  about: '在产物和项目文件的选区上与成员共同补充，在主题中回看批注。',
  group: '主题页',
  start(ctx) {
    ctx.when('works', (works) => works.registerTopicRecords({ name: 'annotations.json', about: '产物与文件的批注记录' }));
    const works = () => {
      const service = ctx.when('works');
      if (!service) throw new HttpError(409, '请先启用素材插件');
      return service;
    };
    const entry = ctx.get('entry'), topics = ctx.get('topics'), members = ctx.get('members'), push = ctx.get('push');
    ctx.effect(entry.files('/annotations/ui/', fileURLToPath(new URL('./console', import.meta.url))));
    const books = new Map<string, Map<string, Card>>();
    const structures = new Map<string, string>();
    const followups = annotationFollowups(ctx, (topicId, cardIds) => { if (topicId) publish(topicId, cardIds); }, {
      read: (topicId, id) => books.get(topicId)?.get(id),
      keepAsks: (topicId, id, asks) => {
        const topic = topics.get(topicId), card = books.get(topicId)?.get(id);
        if (!topic || topic.deletedAt !== null || !card) return;
        const { asks: _asks, ...rest } = card;
        change(topic, (asks.length ? { ...rest, asks } : rest) as Card);
      },
    });
    /* Cards carry member ids only: the page names them from its own member list. A reader is pointed at a follow-up
       request, and at the turn that answered it, only when they can open that request. */
    const present = (topic: Topic, card: Card, viewer: string, candidates = followups.candidates(topic)) => {
      const view = works().open(topic, card.resource);
      const address = !view ? parseResource(card.resource) : undefined;
      const { asks: _asks, ...shown } = card;
      const delivery = followups.present(topic.id, card, viewer);
      const defaultId = followups.defaultTarget(card.entries, candidates);
      const history = ctx.get('messages').forMember(viewer);
      const entries = card.entries.map(({ request, turnId, ...entry }) =>
        request && history.get(request) ? { ...entry, request, ...(turnId ? { turnId } : {}) } : entry);
      return {
        ...shown, entries, available: !!view, title: view?.title ?? (address && address.kind !== 'work' ? basename(address.path) : card.resource),
        readOnly: topic.archivedAt !== null,
        followup: { options: candidates.options, ...(defaultId !== undefined ? { defaultId } : {}) },
        ...(delivery ? { delivery } : {}),
      };
    };
    const listScope = (topicIds: string[], viewer: string, resource?: string) => topicIds.flatMap((id) => {
      const records = books.get(id);
      if (!records?.size) return [];
      const owner = topics.get(id);
      if (!owner || owner.deletedAt !== null) return [];
      const candidates = followups.candidates(owner);
      return [...records.values()]
        .filter((card) => resource === undefined || card.resource === resource)
        .map((card) => present(owner, card, viewer, candidates));
    }).sort((a, b) => b.entries[0]!.at - a.entries[0]!.at);
    const pushed = push.collection('annotations', {
      list: () => (ctx.when('works') ? listScope(topics.all().filter((t) => t.deletedAt === null).map((t) => t.id), OWNER_ID) : []),
    });
    const publishUpsert = (topic: Topic | undefined, cards: Card[]) => {
      if (!topic || topic.deletedAt !== null || !cards.length || !ctx.when('works')) return;
      const candidates = followups.candidates(topic);
      pushed.upsert(cards.map((card) => present(topic, card, OWNER_ID, candidates)));
    };
    const publish = (topicId: string, cardIds?: string[]) => {
      if (!ctx.when('works')) return;
      const topic = topics.get(topicId);
      if (!topic || topic.deletedAt !== null) return;
      const records = books.get(topicId);
      if (!records?.size) return;
      const cards = cardIds ? cardIds.map((id) => records.get(id)).filter((c): c is Card => !!c) : [...records.values()];
      publishUpsert(topic, cards);
    };
    const publishAll = () => {
      if (!ctx.when('works')) return;
      for (const topicId of books.keys()) publish(topicId);
    };

    const need = (id: string, writable = false) => {
      const topic = topics.get(id);
      if (!topic || topic.deletedAt !== null) throw new HttpError(404, '没有这个主题');
      if (writable && topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      return topic;
    };
    const cardsOf = (topic: Topic) => books.get(topic.id) ?? new Map<string, Card>();
    const save = (topic: Topic, cards: Map<string, Card>) => {
      const path = join(topic.dir, FILE), temp = path + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify([...cards.values()], null, 2) + '\n');
        renamePathSync(temp, path);
      } catch (error) {
        removePathSync(temp, { force: true });
        throw error;
      }
      books.set(topic.id, cards);
      ctx.runtime.emit('annotations.changed', { topicId: topic.id });
    };
    const change = (topic: Topic, card: Card) => {
      const next = new Map(cardsOf(topic)).set(card.id, card);
      save(topic, next);
      followups.track(topic.id, card);
      publishUpsert(topic, [card]);
      return card;
    };
    /* A writeback that names a follow-up request is checked against it, saved with it, and then settles exactly it. */
    const writeBack = (topic: Topic, card: Card, actor: Member, ask: string | undefined, write: (answer: Pick<Entry, 'request' | 'turnId'>) => Card) => {
      if (ask === undefined) return change(topic, write({}));
      const turnId = followups.claim(topic.id, card, actor.id, ask);
      const saved = change(topic, write({ request: ask, turnId }));
      const asks = followups.answered(topic.id, saved, actor.id, ask);
      if (asks.length === (saved.asks?.length ?? 0)) return saved;
      const { asks: _asks, ...rest } = saved;
      return change(topic, asks.length ? { ...rest, asks } as Card : rest as Card);
    };
    const erase = (topic: Topic, id: string) => {
      const next = new Map(cardsOf(topic));
      if (!next.delete(id)) return;
      save(topic, next);
      followups.remove(id);
      pushed.remove([id]);
    };
    for (const topic of topics.all()) {
      structures.set(topic.id, structural(topic));
      const path = join(topic.dir, FILE);
      if (existsSync(path)) {
        const cards = JSON.parse(readFileSync(path, 'utf8')) as Card[];
        books.set(topic.id, new Map(cards.map((card) => [card.id, card])));
        for (const card of cards) followups.load(topic.id, card);
      }
    }

    ctx.on('resource.changed', (event) => {
      for (const [topicId, cards] of books) {
        const matches = [...cards.values()].filter(({ resource }) => resourceWithin(resource, event.resource));
        if (!matches.length) continue;
        let updated = matches;
        if (event.kind === 'moved') {
          const next = new Map(cards);
          updated = matches.map((card) => {
            const resource = (event.nextResource + card.resource.slice(event.resource.length)) as ResourceRef;
            const moved = { ...card, resource };
            next.set(card.id, moved);
            return moved;
          });
          save(topics.get(topicId)!, next);
        } else ctx.runtime.emit('annotations.changed', { topicId });
        publishUpsert(topics.get(topicId), updated);
      }
    });
    ctx.on('topic.updated', ({ topic }) => {
      const prior = structures.get(topic.id), next = structural(topic);
      structures.set(topic.id, next);
      if (prior === undefined || prior === next) return;
      if (topic.deletedAt !== null) {
        const records = books.get(topic.id);
        if (records?.size) pushed.remove([...records.keys()]);
        return;
      }
      publish(topic.id);
      for (const otherId of books.keys()) {
        if (otherId !== topic.id && topics.scopeIds(otherId, 'lineage').includes(topic.id)) publish(otherId);
      }
    });
    ctx.on('topic.purged', ({ topicIds }) => {
      const removed: string[] = [];
      for (const id of topicIds) {
        const records = books.get(id);
        if (records?.size) removed.push(...records.keys());
        books.delete(id);
        structures.delete(id);
      }
      if (removed.length) pushed.remove(removed);
    });
    ctx.on('members.changed', () => publishAll());
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'settings' && key === 'a2a.defaultMember') publishAll(); });

    const read = (topic: Topic, id: string) => {
      const card = cardsOf(topic).get(id);
      if (!card) throw new HttpError(404, '这个批注不在了');
      return card;
    };
    const entryAt = (card: Card, id: string) => {
      const at = card.entries.findIndex((entry) => entry.id === id);
      if (at < 0) throw new HttpError(404, '这个批注条目不在了');
      return at;
    };
    /** Whoever is asked when nobody is named is settled beforehand, so that it is known who that is. */
    const asking = <T extends { id: string; annotationId: string; to?: string[] }>(args: T): T => {
      const topic = need(args.id), whom = args.to ? undefined : followups.defaultTarget(read(topic, args.annotationId).entries, followups.candidates(topic));
      return whom === undefined ? args : { ...args, to: [whom] };
    };
    const askFor = (topic: Topic, card: Card, actor: Member, to?: string[]) => {
      let current = card;
      const title = present(topic, card, actor.id).title;
      followups.ask(topic, { ...card, title }, actor, to, (asks) => { current = change(topic, { ...card, asks }); });
      return present(topic, current, actor.id);
    };
    /** A card as an agent reads it: by name, for the id of a member does not say who that is, nor that they are from outside. */
    const told = (value: unknown) => JSON.stringify(value, (key, field) =>
      typeof field === 'string' && ['by', 'editedBy', 'memberId'].includes(key) ? members.toldName(field) ?? field : field);
    const viewerOf = (caller: { member?: Member }) => caller.member?.id ?? OWNER_ID;
    const section = { id, annotationId };
    const comment = { ...section, entryId };
    ctx.effect(entry.group('annotations', '产物与项目文件的笔记、批注和审阅意见。按所属主题读写。'));
    ctx.effect(entry.op({
      name: 'annotations.list', about: '列出主题范围内的整篇笔记、选区批注与审阅意见。可按资源地址筛选。',
      input: object({
        topicId: { ...id, description: '主题编号' },
        scope: { type: 'string', enum: [...scopes], description: 'topic：当前主题；lineage：当前主题及父主题；all：全部主题。默认 topic。' },
        resource: resourceField,
      }, ['topicId']),
      output: object({ cards: array(cardOutput), document: object({ id: text, label: text }, ['id', 'label']) }, ['cards']),
      http: ['GET', '/api/annotations'], topic: 'topicId', agent: true, text: ({ cards }) => told(cards),
      run({ topicId, scope = 'topic', resource }: ListQuery, caller) {
        const topic = need(topicId);
        const view = resource === undefined ? undefined : works().open(topic, resource);
        const document = view && { id: view.resource, label: view.title };
        const cards = listScope(topics.scopeIds(topicId, scope), viewerOf(caller), resource);
        return { cards, document };
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.read', about: '按原批注编号读取卡片及全部条目。',
      input: object(section, ['id', 'annotationId']), output: cardOutput, http: ['GET', PATH + '/:annotationId'], topic: 'id', agent: true, text: told,
      run({ id, annotationId }, caller) {
        const topic = need(id);
        return present(topic, read(topic, annotationId), viewerOf(caller));
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.create', about: '在资源上写笔记。有 locator 时写选区批注或审阅意见。',
      input: object({ id, resource: resourceField,
        locator: { ...locatorField, description: '选区定位。整篇笔记省略，审阅意见必填。' },
        excerpt: { type: 'string' }, body, kind }, ['id', 'resource', 'body']),
      output: cardOutput, http: ['POST', PATH], topic: 'id', agent: true, maxBody: 2 * MAX_ANNOTATION_BODY, text: told,
      run({ id, resource, locator, excerpt, body, kind = 'comment' }, caller) {
        const topic = need(id, true);
        const anchor = locator && Object.keys(locator).length ? locator : undefined;
        validateLocator(anchor);
        if (kind === 'review' && !anchor) throw new HttpError(400, '审阅意见要有原文定位');
        const view = works().open(topic, resource);
        if (!view) throw new HttpError(404, '找不到这份产物或文件');
        if (anchor && !view.capabilities.annotatable) throw new HttpError(400, '当前查看器未声明批注能力');
        const actor = caller.member ?? members.people()[0]!;
        const source = anchor ? { kind, locator: anchor } as const : { kind: 'comment' } as const;
        return present(topic, change(topic, {
          id: newId('ann'), topicId: id, resource: view.resource, ...source,
          excerpt: anchor ? (excerpt ?? anchor.text ?? '').slice(0, 600) : '',
          entries: [{ id: newId('ent'), by: actor.id, role: actor.kind, body: bodyText(body), at: Date.now() }],
        }), actor.id);
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.append', about: '向批注卡追加一条。回答追问时带上追问里的 request。ask 为 true 时保存后追问成员。投递失败后可用 annotations.ask 重试。',
      input: object({ ...section, body, request, ask: { type: 'boolean' }, to }, ['id', 'annotationId', 'body']),
      output: cardOutput, http: ['POST', PATH + '/:annotationId/entries'], topic: 'id', agent: true, maxBody: 2 * MAX_ANNOTATION_BODY, text: told,
      normalize: (args) => args.ask ? asking(args) : args,
      run({ id, annotationId, body, request: answering, ask, to }, caller) {
        const topic = need(id, true), card = read(topic, annotationId), actor = caller.member ?? members.people()[0]!;
        const text = bodyText(body);
        const updated = writeBack(topic, card, actor, answering, (answer) => ({
          ...card, entries: [...card.entries, { id: newId('ent'), by: actor.id, role: actor.kind, body: text, at: Date.now(), ...answer }],
        }));
        return ask ? askFor(topic, updated, actor, to) : present(topic, updated, actor.id);
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.ask', about: '在已有批注卡上追问成员或重试投递，沿用现有条目。',
      input: object({ ...section, to }, ['id', 'annotationId']),
      output: cardOutput, http: ['POST', PATH + '/:annotationId/ask'], topic: 'id', agent: true, text: told,
      normalize: asking,
      run({ id, annotationId, to }, caller) {
        const topic = need(id, true), actor = caller.member ?? members.people()[0]!;
        return askFor(topic, read(topic, annotationId), actor, to);
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.edit_entry', about: '订正一条批注正文，并保留改前的版本。以订正回答追问时带上追问里的 request。',
      input: object({ ...comment, body, request }, ['id', 'annotationId', 'entryId', 'body']),
      output: cardOutput, http: ['PATCH', PATH + '/:annotationId/entries/:entryId'], topic: 'id', agent: true, maxBody: 2 * MAX_ANNOTATION_BODY, text: told,
      run({ id, annotationId, entryId, body, request: answering }, caller) {
        const topic = need(id, true), card = read(topic, annotationId), at = entryAt(card, entryId);
        const one = card.entries[at]!, updated = bodyText(body);
        const actor = caller.member ?? members.people()[0]!;
        if (updated === one.body && answering === undefined) return present(topic, card, actor.id);
        const prior: Revision = {
          body: one.body, by: one.editedBy ?? one.by, at: one.editedAt ?? one.at,
          role: one.editedBy ? members.get(one.editedBy)?.kind ?? 'agent' : one.role,
        };
        return present(topic, writeBack(topic, card, actor, answering, (answer) => ({
          ...card, entries: card.entries.with(at, {
            ...one, body: updated, editedBy: actor.id, editedAt: Date.now(), history: [...(one.history ?? []), prior], ...answer,
          }),
        })), actor.id);
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.remove_entry', about: '删除一条批注正文。最后一条移除时删除整张卡。',
      input: object(comment, ['id', 'annotationId', 'entryId']),
      http: ['DELETE', PATH + '/:annotationId/entries/:entryId'], topic: 'id', agent: true, text: told,
      run({ id, annotationId, entryId }) {
        const topic = need(id, true), card = read(topic, annotationId), at = entryAt(card, entryId);
        const entries = card.entries.toSpliced(at, 1);
        if (entries.length) change(topic, { ...card, entries });
        else erase(topic, annotationId);
        return { id: annotationId, entryId };
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.decide', about: '接受或拒绝审阅意见，记录操作者及时间。',
      input: object({ ...section, outcome }, ['id', 'annotationId', 'outcome']),
      output: cardOutput, http: ['PATCH', PATH + '/:annotationId'], topic: 'id', agent: true, text: told,
      run({ id, annotationId, outcome }: { id: string; annotationId: string; outcome: Outcome }, caller) {
        const topic = need(id, true), card = read(topic, annotationId);
        if (card.kind !== 'review') throw new HttpError(400, '只有审阅意见可以接受或拒绝');
        if (card.decision) {
          if (card.decision.outcome !== outcome) throw new HttpError(409, '这条审阅意见已有决定');
          return present(topic, card, viewerOf(caller));
        }
        const actor = caller.member ?? members.people()[0]!;
        return present(topic, change(topic, { ...card, decision: { outcome, by: actor.id, at: Date.now() } }), actor.id);
      },
    }));
    ctx.effect(entry.op({
      name: 'annotations.remove', about: '从本主题删除一张批注卡。',
      input: object(section, ['id', 'annotationId']), http: ['DELETE', PATH + '/:annotationId'], topic: 'id', agent: true,
      run({ id, annotationId }) {
        erase(need(id, true), annotationId);
        return { id: annotationId };
      },
    }));
  },
};

export default annotations;
