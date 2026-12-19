import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Topic } from 'hostlet/sdk';
import type { Plan, Step } from './index.ts';
import { CONSOLE_PLUGIN } from './acceptance.ts';

export type Receipt = {
  plan: string;
  since: number;
  topic?: string;
  parent?: string;
  stamp?: Pick<Step, 'by' | 'why'>;
  at?: string;
  step?: Step;
};

type TopicRegistry = {
  get(id: string): Topic | undefined;
  list(): Topic[];
};

const isOpenState = (state: Plan['state']) => state === 'later' || state === 'doing';
const hasConsoleAcceptance = (plan: Plan) =>
  !!plan.acceptance?.some((item) => item.target?.plugin === CONSOLE_PLUGIN);

export const bookFile = (topic: Topic) => join(topic.dir, 'plans.json');

export function readBookFile(topic: Topic): Plan[] {
  const path = bookFile(topic);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { items: Plan[] }).items : [];
}

/**
 * Single-source in-memory projection over active topics' `plans.json` books and `starts.json` receipts.
 * Reads happen from memory after initial hydration; writes persist to disk first, then update indexes.
 */
export class PlanLedger {
  private readonly topics: TopicRegistry;
  private readonly receiptsFile: string;
  private hydrated = false;
  private readonly books = new Map<string, readonly Plan[]>();
  private readonly byId = new Map<string, { topicId: string; plan: Plan }>();
  private readonly placesByBook = new Map<string, Set<string>>();
  private readonly booksByPlace = new Map<string, Set<string>>();
  private readonly openIds = new Set<string>();
  private readonly doneSet = new Set<string>();
  private readonly openConsoleIds = new Set<string>();
  private doneRevision = 0;
  private receiptsCache: Receipt[] | undefined;

  constructor(topics: TopicRegistry, receiptsFile: string) {
    this.topics = topics;
    this.receiptsFile = receiptsFile;
  }

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    for (const topic of this.topics.list()) {
      const items = readBookFile(topic);
      if (items.length) this.indexBook(topic.id, items);
    }
  }

  private detachBook(bookId: string): void {
    const previous = this.books.get(bookId);
    if (previous) {
      let doneChanged = false;
      for (const plan of previous) {
        if (this.byId.get(plan.id)?.topicId === bookId) {
          this.byId.delete(plan.id);
          this.openIds.delete(plan.id);
          this.openConsoleIds.delete(plan.id);
          if (this.doneSet.delete(plan.id)) doneChanged = true;
        }
      }
      if (doneChanged) this.doneRevision++;
      this.books.delete(bookId);
    }
    const oldPlaces = this.placesByBook.get(bookId);
    if (oldPlaces) {
      for (const place of oldPlaces) {
        const set = this.booksByPlace.get(place);
        if (!set) continue;
        set.delete(bookId);
        if (!set.size) this.booksByPlace.delete(place);
      }
      this.placesByBook.delete(bookId);
    }
  }

  private indexBook(bookId: string, items: readonly Plan[]): void {
    const prevDone = new Set<string>();
    const previous = this.books.get(bookId);
    if (previous) {
      for (const plan of previous) if (plan.state === 'done') prevDone.add(plan.id);
    }
    // Detach prior book indexes without prematurely bumping doneRevision twice.
    const savedRevision = this.doneRevision;
    this.detachBook(bookId);
    this.doneRevision = savedRevision;

    let doneChanged = false;
    const nextDone = new Set<string>();
    if (items.length) {
      const snapshot = items.slice();
      this.books.set(bookId, snapshot);
      const places = new Set<string>([bookId]);
      for (const plan of snapshot) {
        this.byId.set(plan.id, { topicId: bookId, plan });
        if (plan.at) places.add(plan.at);
        if (isOpenState(plan.state)) {
          this.openIds.add(plan.id);
          if (hasConsoleAcceptance(plan)) this.openConsoleIds.add(plan.id);
        } else if (plan.state === 'done') {
          this.doneSet.add(plan.id);
          nextDone.add(plan.id);
        }
      }
      this.placesByBook.set(bookId, places);
      for (const place of places) {
        let set = this.booksByPlace.get(place);
        if (!set) {
          set = new Set();
          this.booksByPlace.set(place, set);
        }
        set.add(bookId);
      }
    }
    if (prevDone.size !== nextDone.size) {
      doneChanged = true;
    } else {
      for (const id of prevDone) {
        if (!nextDone.has(id)) {
          doneChanged = true;
          break;
        }
      }
    }
    if (doneChanged) this.doneRevision++;
  }

  /** Synchronize trashed/restored topics with disk, returning detached and restored plan IDs. */
  syncTrash(ids: readonly string[]): { removed: string[]; restored: string[] } {
    const removed: string[] = [];
    const restored: string[] = [];
    for (const id of ids) {
      const topic = this.topics.get(id);
      if (topic && topic.deletedAt === null) {
        const items = readBookFile(topic);
        if (this.hydrated) this.indexBook(id, items);
        for (const plan of items) restored.push(plan.id);
      } else {
        const prior = this.hydrated ? (this.books.get(id) ?? []) : (topic ? readBookFile(topic) : []);
        for (const plan of prior) removed.push(plan.id);
        if (this.hydrated) this.detachBook(id);
      }
    }
    return { removed, restored };
  }

  /** Remove permanently purged topics from memory, returning detached plan IDs. */
  purgeTopics(ids: readonly string[]): string[] {
    const removed: string[] = [];
    if (!this.hydrated) return removed;
    for (const id of ids) {
      for (const plan of this.books.get(id) ?? []) removed.push(plan.id);
      this.detachBook(id);
    }
    return removed;
  }

  /** Read a topic's plans (active topics from memory; trashed topics directly from disk). */
  bookOf(topic: Topic): readonly Plan[] {
    if (topic.deletedAt !== null) return readBookFile(topic);
    this.ensureHydrated();
    return this.books.get(topic.id) ?? [];
  }

  /** Write one or more books to disk first, then update the in-memory projection for active topics. */
  writeBooks(entries: [Topic, Plan[]][]): void {
    this.ensureHydrated();
    for (const [topic, items] of entries) {
      writeFileSync(bookFile(topic), `${JSON.stringify({ items }, null, 2)}\n`);
      if (topic.deletedAt === null) this.indexBook(topic.id, items);
    }
  }

  /** O(1) lookup by plan ID across all active topics. */
  get(id: string): { topic: Topic; plan: Plan } | undefined {
    this.ensureHydrated();
    const hit = this.byId.get(id);
    if (!hit) return undefined;
    const topic = this.topics.get(hit.topicId);
    if (!topic || topic.deletedAt !== null) return undefined;
    return { topic, plan: hit.plan };
  }

  /** All active plans (in topic list order). */
  all(): { topic: Topic; plan: Plan }[] {
    this.ensureHydrated();
    const out: { topic: Topic; plan: Plan }[] = [];
    for (const [topicId, items] of this.books) {
      const topic = this.topics.get(topicId);
      if (!topic || topic.deletedAt !== null) continue;
      for (const plan of items) out.push({ topic, plan });
    }
    return out;
  }

  /** All open (later/doing) plans across active topics. */
  openEntries(): { topic: Topic; plan: Plan }[] {
    this.ensureHydrated();
    const out: { topic: Topic; plan: Plan }[] = [];
    for (const id of this.openIds) {
      const hit = this.get(id);
      if (hit) out.push(hit);
    }
    return out;
  }

  /** All plans touching a specific topic (either kept in it or assigned to work in it). */
  forTopic(topicId: string): { topic: Topic; plan: Plan }[] {
    this.ensureHydrated();
    const bookIds = this.booksByPlace.get(topicId);
    if (!bookIds?.size) return [];
    const out: { topic: Topic; plan: Plan }[] = [];
    for (const bookId of bookIds) {
      const home = this.topics.get(bookId);
      if (!home || home.deletedAt !== null) continue;
      for (const plan of this.books.get(bookId) ?? []) {
        if (bookId === topicId || plan.at === topicId) out.push({ topic: home, plan });
      }
    }
    return out;
  }

  /** Book IDs touching any of the given topic IDs. */
  booksTouching(topicIds: Iterable<string>): Set<string> {
    this.ensureHydrated();
    const out = new Set<string>();
    for (const topicId of topicIds) {
      const set = this.booksByPlace.get(topicId);
      if (set) for (const id of set) out.add(id);
    }
    return out;
  }

  /** All topic IDs that own or host at least one plan. */
  allPlaces(): Set<string> {
    this.ensureHydrated();
    return new Set(this.booksByPlace.keys());
  }

  /** All active book topic IDs that currently hold at least one plan. */
  bookIds(): string[] {
    this.ensureHydrated();
    return [...this.books.keys()];
  }

  /** Map of all active plans by ID (for prerequisite cycle checks). */
  planMap(): Map<string, Plan> {
    this.ensureHydrated();
    const map = new Map<string, Plan>();
    for (const [id, { plan }] of this.byId) map.set(id, plan);
    return map;
  }

  /** Current set of done plan IDs (O(1) reference). */
  doneIds(): ReadonlySet<string> {
    this.ensureHydrated();
    return this.doneSet;
  }

  /** Monotonic counter incremented whenever the set of done plan IDs changes. */
  doneVersion(): number {
    this.ensureHydrated();
    return this.doneRevision;
  }

  /** Whether any open plan has a console deployment acceptance target. */
  hasOpenConsoleTarget(): boolean {
    this.ensureHydrated();
    return this.openConsoleIds.size > 0;
  }

  /** Cached start receipts from `starts.json`. */
  receipts(): readonly Receipt[] {
    if (this.receiptsCache === undefined) {
      this.receiptsCache = existsSync(this.receiptsFile)
        ? (JSON.parse(readFileSync(this.receiptsFile, 'utf8')) as Receipt[])
        : [];
    }
    return this.receiptsCache;
  }

  /** Persist start receipts to disk first, then update the in-memory cache. */
  writeReceipts(items: Receipt[]): void {
    if (!items.length && !existsSync(this.receiptsFile)) {
      this.receiptsCache = [];
      return;
    }
    mkdirSync(dirname(this.receiptsFile), { recursive: true });
    writeFileSync(this.receiptsFile, `${JSON.stringify(items, null, 2)}\n`);
    this.receiptsCache = items.slice();
  }
}
