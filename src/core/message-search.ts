import { basename } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { Members } from './members.ts';
import type { Store } from './store.ts';
import type { Topics } from './topics.ts';
import type { Message, Part, Sender } from './types.ts';

type SearchExcerpt = { before: string; match: string; after: string };
type MessageHit = Pick<Message, 'id' | 'topicId' | 'from' | 'createdAt'> & { excerpt: SearchExcerpt };
type SearchCursor = Pick<MessageHit, 'createdAt' | 'id'>;
type SearchText = { content: string; parts: string; attachments: string };
type SearchRow = SearchText & {
  id: string; topic_id: string; from_kind: Sender['kind']; from_id: string;
  to_members: string; created_at: number; visible: number;
};

interface MessageSearch {
  topicId?: string;
  topicIds?: string[];
  q?: string;
  author?: string;
  toMe?: boolean;
  before?: SearchCursor;
  limit?: number;
}

type SearchPage = { hits: MessageHit[]; more: boolean };
export type SearchMessages = (opts: MessageSearch) => Promise<SearchPage>;

const BATCH = 128;
const MAX_CANDIDATES = 256;
const TRIGRAM_PROBES = 8;
const positioned = 'seq IS NOT NULL AND deleted_at IS NULL';

const pageSize = (limit = 40) => Math.max(1, Math.min(100, limit));

/** One page of several, for topics that are looked through in different places. */
export function searchTogether(pages: SearchPage[], limit?: number): SearchPage {
  const hits = pages.flatMap((page) => page.hits).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)), size = pageSize(limit);
  return { hits: hits.slice(0, size), more: hits.length > size || pages.some(({ more }) => more) };
}

export function searchLine(text: string): string { return text.replace(/\s+/gu, ' ').trim(); }

function* searchableText(row: SearchText): Iterable<string> {
  yield row.content;
  for (const part of JSON.parse(row.parts) as Part[]) {
    if (part.type === 'text') yield part.text;
    if (part.type === 'excerpt') {
      yield part.text;
      if (part.title) yield part.title;
      if (part.author) yield part.author;
      if (part.url) yield part.url;
    }
    if (part.type === 'reference') {
      yield part.title;
      yield '#' + part.address;
      yield* (part.recipients ?? []);
      if (part.summary) yield part.summary;
    }
    if (part.type === 'card') {
      yield part.title;
      if (part.body) yield part.body;
      for (const option of part.options ?? []) {
        yield option.label;
        if (option.detail) yield option.detail;
      }
    }
  }
  for (const path of JSON.parse(row.attachments) as string[]) yield basename(path);
}

function searchExcerpt(row: SearchText, pattern: RegExp | undefined, matchedAuthor: boolean): SearchExcerpt | undefined {
  let preview = '';
  for (const text of searchableText(row)) {
    const line = searchLine(text);
    if (!line) continue;
    if (!preview) preview = line;
    if (!pattern) break;
    const found = pattern.exec(line);
    if (!found) continue;
    const start = found.index, end = start + found[0].length;
    const head = Math.max(0, start - 48), tail = end + 96;
    return {
      before: (head > 0 ? '…' : '') + line.slice(head, start),
      match: found[0],
      after: line.slice(end, tail) + (tail < line.length ? '…' : ''),
    };
  }
  if (!pattern || matchedAuthor) {
    return { before: '', match: '', after: preview.length > 150 ? preview.slice(0, 150) + '…' : preview };
  }
}

// Match JavaScript's Unicode-insensitive ASCII (including long s and the Kelvin sign).
// Han is uncased; other scripts can still be matched by the original RegExp in the ordered scan.
function indexCase(text: string): string {
  return text.replace(/[A-ZſK\0]/g, (ch) => ch === 'ſ' ? 's' : ch === '\0' ? '\uFFFD' : ch.toLowerCase());
}

function candidateGrams(needle: string): string[] {
  const grams = new Set<string>();
  for (const match of indexCase(needle).matchAll(/[\x20-\x7E\p{Unified_Ideograph}]{3,}/gu)) {
    const points = [...match[0]], end = points.length - 3;
    for (const at of [0, end, Math.floor(end / 3), Math.floor(end * 2 / 3)]) {
      grams.add(points.slice(at, at + 3).join(''));
      if (grams.size === TRIGRAM_PROBES) return [...grams];
    }
  }
  return [...grams];
}

/** Register the same projection on connections that write messages, including offline maintenance. */
export function registerMessageSearchText(db: DatabaseSync): void {
  db.function('message_search_text', { deterministic: true }, (content, parts, attachments, kind, id) => {
    const lines = new Set<string>();
    for (const text of searchableText({ content: content as string, parts: parts as string, attachments: attachments as string })) {
      const line = searchLine(text);
      if (line) lines.add(line);
    }
    // If a member disappears, their ID becomes their searchable name.
    if (kind === 'member') lines.add(id as string);
    return indexCase([...lines].join('\n'));
  });
}

function ensureSearchIndex(store: Store): void {
  const { db } = store;
  registerMessageSearchText(db);
  const triggers = ['message_search_ai', 'message_search_au', 'message_search_ad'];
  const existing = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'message_search_%'").all().map(({ name }) => name));
  if ([...triggers, 'message_search_fts', 'message_search_keys', 'message_search_order', 'message_search_topic_order']
    .every((name) => existing.has(name))) return;

  const add = `
    INSERT INTO message_search_keys (id) SELECT NEW.id WHERE NEW.seq IS NOT NULL AND NEW.deleted_at IS NULL;
    INSERT INTO message_search_fts (rowid, body)
      SELECT key, message_search_text(NEW.content, NEW.parts, NEW.attachments, NEW.from_kind, NEW.from_id)
      FROM message_search_keys WHERE id = NEW.id;
  `;
  const drop = `
    DELETE FROM message_search_fts WHERE rowid = (SELECT key FROM message_search_keys WHERE id = OLD.id);
    DELETE FROM message_search_keys WHERE id = OLD.id;
  `;
  store.tx(() => db.exec(`
    ${triggers.map((name) => `DROP TRIGGER IF EXISTS ${name};`).join('\n')}
    DROP TABLE IF EXISTS message_search_fts;
    DROP TABLE IF EXISTS message_search_keys;
    CREATE INDEX IF NOT EXISTS message_search_order ON messages(created_at DESC, id DESC) WHERE ${positioned};
    CREATE INDEX IF NOT EXISTS message_search_topic_order ON messages(topic_id, created_at DESC, id DESC) WHERE ${positioned};
    -- Stable FTS rowids even if SQLite compacts the messages table.
    CREATE TABLE message_search_keys (key INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
    CREATE VIRTUAL TABLE message_search_fts USING fts5(body, content='', contentless_delete=1, detail=none,
      tokenize='trigram case_sensitive 1');
    CREATE TRIGGER message_search_ai AFTER INSERT ON messages
      WHEN NEW.seq IS NOT NULL AND NEW.deleted_at IS NULL BEGIN ${add} END;
    CREATE TRIGGER message_search_au AFTER UPDATE OF content, parts, attachments, from_kind, from_id, seq, deleted_at ON messages
      WHEN (OLD.seq IS NOT NULL AND OLD.deleted_at IS NULL) OR (NEW.seq IS NOT NULL AND NEW.deleted_at IS NULL)
      BEGIN ${drop} ${add} END;
    CREATE TRIGGER message_search_ad AFTER DELETE ON messages
      WHEN OLD.seq IS NOT NULL AND OLD.deleted_at IS NULL BEGIN ${drop} END;
    INSERT INTO message_search_keys (id) SELECT id FROM messages WHERE ${positioned};
    INSERT INTO message_search_fts (rowid, body)
      SELECT keys.key, message_search_text(m.content, m.parts, m.attachments, m.from_kind, m.from_id)
      FROM message_search_keys AS keys CROSS JOIN messages AS m ON m.id = keys.id;
  `));
}

export function createMessageSearch(store: Store, topics: Topics, members: Members, recipients: (raw: string) => string[]) {
  ensureSearchIndex(store);
  const { db } = store;
  const columns = `messages.id, topic_id, from_kind, from_id, to_members, content, parts, attachments, created_at,
    message_visible(to_members, ?) AS visible`;
  const candidates = db.prepare(`
    SELECT keys.id FROM message_search_fts CROSS JOIN message_search_keys AS keys ON keys.key = message_search_fts.rowid
    WHERE message_search_fts MATCH ? LIMIT ?
  `);
  const candidateRows = db.prepare(`
    SELECT ${columns} FROM json_each(?) AS candidate CROSS JOIN messages ON messages.id = candidate.value
    WHERE ${positioned} AND (? IS NULL OR (created_at, messages.id) < (?, ?))
    ORDER BY created_at DESC, messages.id DESC
  `);
  const scan = (inTopic: boolean, before: boolean) => db.prepare(`
    SELECT ${columns} FROM messages INDEXED BY ${inTopic ? 'message_search_topic_order' : 'message_search_order'}
    WHERE ${positioned} ${inTopic ? 'AND topic_id = ?' : ''} ${before ? 'AND (created_at, id) < (?, ?)' : ''}
    ORDER BY created_at DESC, id DESC LIMIT ?
  `);
  const timeline = [scan(false, false), scan(false, true)] as const;
  const topicTimeline = [scan(true, false), scan(true, true)] as const;

  return async (memberId: string | null, { topicId, topicIds, q, author, toMe, before, limit }: MessageSearch): ReturnType<SearchMessages> => {
    const needle = q && searchLine(q);
    const recipient = toMe ? memberId : null;
    const hits: MessageHit[] = [];
    if ((!needle && !author && !toMe) || (toMe && recipient === null)) return { hits, more: false };
    const listed = new Set(topics.list().map((topic) => topic.id));
    const requested = topicIds ?? (topicId === undefined ? listed : [topicId]);
    const scoped = new Set([...requested].filter((id) => listed.has(id)));
    if (!scoped.size) return { hits, more: false };
    const pattern = needle ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : undefined;
    const names = new Map<string, boolean>();
    if (pattern) {
      for (const member of [...members.people(), ...members.list()]) {
        names.set(member.id, pattern.test(searchLine(member.name || member.id)) || pattern.test('@' + member.handle));
      }
    }
    const size = pageSize(limit);
    const collect = (rows: SearchRow[]): boolean => {
      for (const row of rows) {
        if (!row.visible || !scoped.has(row.topic_id)) continue;
        const from = { kind: row.from_kind, id: row.from_id };
        if (author && (from.kind !== 'member' || from.id !== author)) continue;
        if (recipient !== null && !recipients(row.to_members).includes(recipient)) continue;
        const matchedAuthor = !!pattern && from.kind === 'member' && (names.get(from.id) ?? pattern.test(from.id));
        const excerpt = searchExcerpt(row, pattern, matchedAuthor);
        if (!excerpt) continue;
        if (hits.length === size) return true;
        hits.push({ id: row.id, topicId: row.topic_id, from, createdAt: row.created_at, excerpt });
      }
      return false;
    };

    // A single trigram match can stop at the cap without sorting an unbounded posting list.
    // A matching live author name can add rows outside that list, so it uses the same ordered scan as short queries.
    if (needle && ![...names.values()].includes(true)) {
      for (const gram of candidateGrams(needle)) {
        const found = candidates.all(`"${gram.replaceAll('"', '""')}"`, MAX_CANDIDATES + 1) as { id: string }[];
        if (found.length > MAX_CANDIDATES) continue;
        const eligible = found.map(({ id }) => id);
        const rows = candidateRows.all(memberId, JSON.stringify(eligible), before?.createdAt ?? null, before?.createdAt ?? null, before?.id ?? null) as SearchRow[];
        return { hits, more: collect(rows) };
      }
    }

    const topicArgs = scoped.size === 1 ? [...scoped] : [];
    const [first, earlier] = topicArgs.length ? topicTimeline : timeline;
    let cursor = before;
    for (;;) {
      const rows = cursor
        ? earlier.all(memberId, ...topicArgs, cursor.createdAt, cursor.id, BATCH) as SearchRow[]
        : first.all(memberId, ...topicArgs, BATCH) as SearchRow[];
      if (collect(rows)) return { hits, more: true };
      if (rows.length < BATCH) return { hits, more: false };
      const last = rows.at(-1)!;
      cursor = { createdAt: last.created_at, id: last.id };
      await setImmediate();
    }
  };
}
