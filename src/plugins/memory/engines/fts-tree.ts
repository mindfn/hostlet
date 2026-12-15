import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { object } from 'hostlet/sdk';
import type {
  Ctx, MemoryDoc, MemoryEngine, MemorySearchFilters, MemorySearchMode, MemorySearchResult, MemoryService, RankedDoc,
} from 'hostlet/sdk';
import { diversify, tfIdf } from './fts-tree-diversity.ts';
import { entitiesOf, excerptNear, isStrongToken, passagesOf, sentences, tokenize } from './fts-tree-text.ts';
import type { Passage } from './fts-tree-text.ts';
import { strongNoteMatch } from '../text.ts';
import { filters, ftsPhrase } from './search.ts';
import type { Filter } from './search.ts';

const SCHEMA_VERSION = 2;
const INDEX_BATCH = 200;
const PASSAGE_BUDGET = 512;
const QUERY_TERMS = 16;
const SEED_LIMIT = 12;
const EDGES_PER_SEED = 8;
const EDGE_LIMIT = 32;
const BRIDGE_LIMIT = 6;
const BRIDGE_TARGETS = 4;
const DIVERSITY_POOL = 40;

const MODES: MemorySearchMode[] = [
  { id: 'graph', label: '结构多跳', about: '关键词召回后，沿显式关系和同句共现的实体扩展' },
  { id: 'lexical', label: '关键词', about: '按标题、主题路径与正文中的关键词匹配' },
];
const EDGE_WEIGHTS = { parent: 0.68, topic_ref: 0.68, thread: 0.65, chat_link: 0.6 };
type EdgeKind = keyof typeof EDGE_WEIGHTS;
type Edge = { source: string; target: string; kind: EdgeKind };
type EdgeTrace = Edge & { seedId: string; id: string; score: number };
type Entity = { term: string; documents: number };
type BridgeTrace = Entity & { seedId: string; id: string; score: number };
type RankFields = Pick<MemoryDoc, 'kind' | 'createdAt' | 'topicId' | 'state'>;
type LexicalRow = { id: string; passageId: number; rank: number } & RankFields;
type Candidate = { id: string; score: number; passageId?: number; terms?: string[] };
type Indexed = { id: string; doc: string };
export type TreeFallback = {
  direct: (query: string, opts: MemorySearchFilters) => Promise<MemorySearchResult<RankedDoc> | undefined> | MemorySearchResult<RankedDoc> | undefined;
  searchExact: (query: string, opts: MemorySearchFilters) => Promise<MemorySearchResult<RankedDoc>>;
};

// Keep unresolved references so a later insert or an undo restores incoming edges.
// The edges table only contains relations between indexed documents.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, topic_id TEXT, state TEXT NOT NULL,
    created_at REAL NOT NULL, fingerprint TEXT NOT NULL, doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS docs_topic ON docs(topic_id);
  CREATE INDEX IF NOT EXISTS docs_author ON docs(json_extract(doc, '$.meta.authorId'));
  CREATE TABLE IF NOT EXISTS passages (
    id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs ON DELETE CASCADE,
    heading TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS passages_doc ON passages(doc_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(
    title, tree_meta, digest, body, tokenize="unicode61 remove_diacritics 0 tokenchars '_./-'"
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS vocabulary USING fts5vocab(words, 'row');
  CREATE TRIGGER IF NOT EXISTS passages_delete AFTER DELETE ON passages BEGIN
    DELETE FROM words WHERE rowid = old.id;
  END;
  CREATE TABLE IF NOT EXISTS edge_refs (
    source TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, target TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY (source, target, kind)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS edge_refs_target ON edge_refs(target);
  CREATE TABLE IF NOT EXISTS edges (
    source TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, target TEXT NOT NULL REFERENCES docs ON DELETE CASCADE,
    kind TEXT NOT NULL, PRIMARY KEY (source, target, kind)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS edges_target ON edges(target);
  CREATE TABLE IF NOT EXISTS entities (term TEXT PRIMARY KEY, first TEXT NOT NULL) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS entities_first ON entities(first);
  CREATE TABLE IF NOT EXISTS doc_entities (
    doc_id TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, term TEXT NOT NULL REFERENCES entities,
    PRIMARY KEY (doc_id, term)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS doc_entities_term ON doc_entities(term);
`;

function edgesOf(doc: MemoryDoc): Edge[] {
  const found: Edge[] = [];
  function link(target: string, kind: EdgeKind) {
    if (target !== doc.id) found.push({ source: doc.id, target, kind });
  }
  if (doc.kind === 'topic') {
    if (doc.meta?.parentId) link('topic:' + doc.meta.parentId, 'parent');
    for (const id of doc.meta?.topicRefs ?? []) link('topic:' + id, 'topic_ref');
  }
  if (doc.kind === 'message') {
    if (doc.meta?.thread) link(doc.meta.thread, 'thread');
    if (doc.meta?.replyTo) link(doc.meta.replyTo, 'thread');
  }
  for (const match of doc.text.matchAll(/#chat-(top_[\w-]+)(?:\/(msg_[\w-]+))?/g)) {
    link(match[2] ?? 'topic:' + match[1], 'chat_link');
  }
  return found;
}

// Clowder F200 HW-6: 3-level progressive FTS relaxation (AND-all -> Strong-AND + Weak-OR -> OR-all).
function buildProgressiveFtsQueries(tokens: string[]): string[] {
  const unique = [...new Set(tokens)];
  if (!unique.length) return [];
  if (unique.length === 1) return [ftsPhrase(unique[0]!)];
  const escaped = unique.map(ftsPhrase);
  const queries: string[] = [escaped.join(' AND ')];
  if (unique.length > 3) {
    const strong: string[] = [];
    const weak: string[] = [];
    for (let i = 0; i < unique.length; i++) {
      if (isStrongToken(unique[i]!)) strong.push(escaped[i]!);
      else weak.push(escaped[i]!);
    }
    if (strong.length > 0 && weak.length > 0) {
      const weakPart = weak.length === 1 ? weak[0]! : `(${weak.join(' OR ')})`;
      queries.push(`${strong.join(' AND ')} AND ${weakPart}`);
    }
  }
  queries.push(escaped.join(' OR '));
  return queries;
}

const indexText = (text: string) => tokenize(text, true).join(' ');
const idf = (documents: number, frequency: number) => Math.log1p((documents - frequency + 0.5) / (frequency + 0.5));

export function registerFtsTree(ctx: Ctx, fallback: TreeFallback, register: MemoryService['registerEngine']): MemoryEngine {
  let db: DatabaseSync;
  let filename: string;
  const topics = ctx.get('topics');

  function rankWeight(row: RankFields, opts: MemorySearchFilters, now: number): number {
    if (row.kind === 'message') return 14 / (14 + Math.max(0, now - row.createdAt) / 86_400_000);
    if (!opts.kinds && row.kind === 'note' && (row.state !== 'active' || (row.topicId !== null && topics.isArchived(row.topicId)))) return 0.25;
    return 1;
  }

  function transaction(write: () => void): void {
    ctx.runtime.span('sqlite.transaction', { database: 'fts-tree' }, () => {
      db.exec('BEGIN');
      try {
        write();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  const pruneEntities = () => db.exec('DELETE FROM entities WHERE NOT EXISTS (SELECT 1 FROM doc_entities WHERE term = entities.term)');

  function upsert(docs: MemoryDoc[]): void {
    if (!docs.length) return;
    const putDoc = db.prepare(`
      INSERT INTO docs (id, kind, topic_id, state, created_at, fingerprint, doc) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, topic_id = excluded.topic_id, state = excluded.state,
        created_at = excluded.created_at, fingerprint = excluded.fingerprint, doc = excluded.doc
    `);
    const dropPassages = db.prepare('DELETE FROM passages WHERE doc_id = ?');
    const putPassage = db.prepare('INSERT INTO passages (doc_id, heading, start_line, end_line, body) VALUES (?, ?, ?, ?, ?)');
    const putWords = db.prepare('INSERT INTO words (rowid, title, tree_meta, digest, body) VALUES (?, ?, ?, ?, ?)');
    const dropRefs = db.prepare('DELETE FROM edge_refs WHERE source = ?');
    const dropEdges = db.prepare('DELETE FROM edges WHERE source = ?');
    const putRef = db.prepare('INSERT OR IGNORE INTO edge_refs (source, target, kind) VALUES (?, ?, ?)');
    const dropEntities = db.prepare('DELETE FROM doc_entities WHERE doc_id = ?');
    const putEntity = db.prepare('INSERT OR IGNORE INTO entities (term, first) VALUES (?, ?)');
    const linkEntity = db.prepare('INSERT INTO doc_entities (doc_id, term) VALUES (?, ?)');
    transaction(() => {
      for (const doc of docs) {
        putDoc.run(doc.id, doc.kind, doc.topicId, doc.state, doc.createdAt, doc.fingerprint, JSON.stringify(doc));
        dropPassages.run(doc.id);
        dropRefs.run(doc.id);
        dropEdges.run(doc.id);
        dropEntities.run(doc.id);
        const entities = entitiesOf(doc);
        for (const term of entities) {
          putEntity.run(term, term.split(' ')[0]!);
          linkEntity.run(doc.id, term);
        }
        for (const { source, target, kind } of edgesOf(doc)) putRef.run(source, target, kind);
        const pathMeta = doc.kind === 'file' && doc.origin.doc ? [doc.origin.doc] : [];
        const metadata = indexText([...doc.topicPath, ...doc.tags, ...pathMeta].join(' ')) + ' ' + entities.join(' ');
        for (const { heading, line, endLine, body } of passagesOf(doc)) {
          const { lastInsertRowid } = putPassage.run(doc.id, heading, line, endLine, body);
          const title = indexText([doc.title, heading].filter(Boolean).join(' '));
          const digest = heading || sentences(body.slice(0, 256)).find((sentence) => sentence.trim()) || doc.title;
          putWords.run(lastInsertRowid, title, metadata, indexText(digest), indexText(body));
        }
      }
      const ids = JSON.stringify(docs.map(({ id }) => id));
      db.prepare(`
        INSERT OR IGNORE INTO edges (source, target, kind)
        SELECT r.source, r.target, r.kind FROM edge_refs r JOIN docs d ON d.id = r.target
        WHERE r.source IN (SELECT value FROM json_each(?)) OR r.target IN (SELECT value FROM json_each(?))
      `).run(ids, ids);
      pruneEntities();
    });
  }

  function lexical(match: string, scope: Filter, limit = PASSAGE_BUDGET, exclude: string[] = []): LexicalRow[] | undefined {
    const from = `FROM words JOIN passages p ON p.id = words.rowid JOIN docs m ON m.id = p.doc_id
      WHERE words MATCH ? AND m.id NOT IN (SELECT value FROM json_each(?))${scope.sql}`;
    const args = [match, JSON.stringify(exclude), ...scope.args];
    // Probe without BM25 or a sort, including when considering a common graph bridge.
    if (db.prepare('SELECT 1 ' + from + ' LIMIT 1 OFFSET ?').get(...args, PASSAGE_BUDGET)) return undefined;
    const rows = db.prepare(`
      SELECT m.id, p.id AS passageId, bm25(words, 3.0, 2.0, 1.5, 1.0) AS rank,
        m.kind, m.created_at AS createdAt, m.state, m.topic_id AS topicId
      ${from} ORDER BY rank, m.created_at DESC, m.id, p.start_line
    `).iterate(...args);
    const hits = new Map<string, LexicalRow>();
    for (const value of rows) {
      const row = value as LexicalRow;
      if (!hits.has(row.id)) hits.set(row.id, row);
      if (hits.size >= limit) break;
    }
    return [...hits.values()];
  }

  function readPassage(id: number): Passage {
    return db.prepare('SELECT heading, start_line AS line, end_line AS endLine, body FROM passages WHERE id = ?').get(id) as Passage;
  }

  function linked(seeds: Candidate[], scope: Filter, weight: (row: RankFields) => number): EdgeTrace[] {
    const neighbors = db.prepare(`
      SELECT e.source, e.target, e.kind AS edgeKind, m.id, m.kind, m.created_at AS createdAt, m.state, m.topic_id AS topicId
      FROM (
        SELECT source, target, kind, target AS neighbor FROM edges WHERE source = ?
        UNION ALL SELECT source, target, kind, source AS neighbor FROM edges WHERE target = ?
      ) e JOIN docs m ON m.id = e.neighbor
      WHERE 1${scope.sql} ORDER BY m.created_at DESC, m.id, e.kind LIMIT ?
    `);
    type Row = RankFields & { id: string; source: string; target: string; edgeKind: EdgeKind };
    return seeds.flatMap((seed) => {
      const rows = neighbors.all(seed.id, seed.id, ...scope.args, EDGES_PER_SEED) as Row[];
      return rows.map((row) => ({
        source: row.source, target: row.target, kind: row.edgeKind, id: row.id, seedId: seed.id,
        score: seed.score * EDGE_WEIGHTS[row.edgeKind] * weight(row),
      }));
    }).sort((a, b) => b.score - a.score).slice(0, EDGE_LIMIT);
  }

  function matchingEntities(phrases: string[][]): Entity[] {
    if (!phrases.length) return [];
    const first = [...new Set(phrases.flat())];
    const rows = db.prepare(`
      SELECT e.term, count(de.doc_id) AS documents FROM entities e JOIN doc_entities de ON de.term = e.term
      WHERE e.first IN (SELECT value FROM json_each(?)) GROUP BY e.term ORDER BY documents, e.term
    `).all(JSON.stringify(first)) as Entity[];
    const sentences = phrases.map((tokens) => ' ' + tokens.join(' ') + ' ');
    return rows.filter(({ term }) => sentences.some((sentence) => sentence.includes(' ' + term + ' ')));
  }

  function bridge(seeds: Candidate[], query: string[], scope: Filter, weight: (row: RankFields) => number) {
    const { n: documents } = db.prepare('SELECT count(*) AS n FROM docs').get() as { n: number };
    const queryTerms = new Set(query);
    const terms = new Map<string, Entity & { seedId: string; score: number; rarity: number }>();
    for (const seed of seeds) {
      const phrases: string[][] = [];
      for (const sentence of sentences(readPassage(seed.passageId!).body)) {
        const tokens = tokenize(sentence);
        const at = tokens.findIndex((token) => queryTerms.has(token));
        if (at < 0) continue;
        // Only entities in this sentence can bridge; sample near the original terms in long lines.
        phrases.push(tokens.slice(Math.max(0, at - 48), at + 49));
        if (phrases.length === 8) break;
      }
      for (const entity of matchingEntities(phrases)) {
        if (entity.term.split(' ').every((token) => queryTerms.has(token))) continue;
        const rarity = idf(documents, entity.documents);
        const score = seed.score * rarity;
        if (score > (terms.get(entity.term)?.score ?? 0)) terms.set(entity.term, { ...entity, seedId: seed.id, score, rarity });
      }
    }
    const chosen = [...terms.values()].sort((a, b) => b.score - a.score || a.term.localeCompare(b.term)).slice(0, BRIDGE_LIMIT);
    const maximumIdf = Math.max(1, ...chosen.map(({ rarity }) => rarity));
    const exclude = seeds.map(({ id }) => id);
    return chosen.flatMap(({ term, documents, seedId, score }) => {
      const targets = lexical(ftsPhrase(term), scope, BRIDGE_TARGETS, exclude) ?? [];
      return targets.map((row) => ({
        term, documents, seedId, id: row.id, passageId: row.passageId,
        score: 0.55 * score / maximumIdf * weight(row),
      }));
    });
  }

  function chunkPhraseMatch(query: string): string | undefined {
    const parts = query.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return undefined;
    const phrases: string[] = [];
    let hasCompound = false;
    for (const part of parts) {
      const partTokens = tokenize(part);
      if (!partTokens.length) continue;
      if (partTokens.length > 1) hasCompound = true;
      phrases.push(ftsPhrase(partTokens.join(' ')));
    }
    return hasCompound && phrases.length > 1 ? phrases.join(' AND ') : undefined;
  }

  function rareTokens(unique: string[]): { rare: string[]; rarest?: string } {
    const freqRows = db.prepare('SELECT term, doc FROM vocabulary WHERE term IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(unique)) as { term: string; doc: number }[];
    const freq = new Map(freqRows.map(({ term, doc }) => [term, doc]));
    const present = unique
      .filter((term) => (freq.get(term) ?? 0) > 0)
      .sort((a, b) => freq.get(a)! - freq.get(b)!);
    return {
      rare: present.filter((term) => freq.get(term)! <= PASSAGE_BUDGET),
      rarest: present[0],
    };
  }

  function placeNotes<T extends { score: number }>(rest: T[], pinned: T[]): T[] {
    if (!pinned.length) return rest;
    const result = rest.slice();
    const firstAt = rest.length && rest[0]!.score > pinned[0]!.score ? 1 : 0;
    result.splice(firstAt, 0, pinned[0]!);
    if (pinned[1]) result.splice(firstAt + 2, 0, pinned[1]);
    return result;
  }

  function rescuedNotes(unique: string[], opts: MemorySearchFilters): Candidate[] {
    const strong = unique.filter(isStrongToken);
    if (opts.kinds || !strong.length) return [];
    const match = `{title body} : (${strong.map(ftsPhrase).join(' OR ')})`;
    const rows = lexical(match, filters({ ...opts, kinds: ['note'], includeRetired: false }));
    if (!rows?.length) return [];
    const readTokens = db.prepare('SELECT title, body FROM words WHERE rowid = ?');
    const eligible: { row: LexicalRow; matched: string[] }[] = [];
    for (const row of rows) {
      if (row.topicId !== null && topics.isArchived(row.topicId)) continue;
      const indexed = readTokens.get(row.passageId) as { title: string; body: string };
      const indexedTokens = new Set((indexed.title + ' ' + indexed.body).split(/\s+/).filter(Boolean));
      const matched = unique.filter((term) => indexedTokens.has(term));
      if (strongNoteMatch(unique, matched)) eligible.push({ row, matched });
    }
    const chosen = eligible.sort((a, b) => b.matched.length - a.matched.length || a.row.rank - b.row.rank).slice(0, 2);
    const bestNote = Math.max(...chosen.map(({ row }) => -row.rank));
    return chosen.map(({ row, matched }) => ({
      id: row.id, passageId: row.passageId,
      score: 0.5 * (matched.length / unique.length) + 0.5 * (-row.rank / bestNote),
    }));
  }

  function queryIndex(query: string, opts: MemorySearchFilters, graph: boolean) {
    const scope = filters(opts);
    const tokens = tokenize(query).slice(0, QUERY_TERMS);
    const unique = [...new Set(tokens)];
    let rows: LexicalRow[] | undefined = [];
    if (unique.length) {
      const levels = buildProgressiveFtsQueries(unique);
      let sawBroad = false;
      rows = [];
      for (let i = 0; i < levels.length; i++) {
        const found = lexical(levels[i]!, scope);
        if (found === undefined) {
          sawBroad = true;
          if (i === 0) break;
          continue;
        }
        if (found.length) {
          rows = found;
          sawBroad = false;
          break;
        }
      }
      if (sawBroad && !rows.length && unique.length > 1) {
        const chunkMatch = chunkPhraseMatch(query);
        if (chunkMatch) {
          const found = lexical(chunkMatch, scope);
          if (found?.length) {
            rows = found;
            sawBroad = false;
          }
        }
      }
      if (sawBroad && !rows.length && unique.length > 1) {
        const { rare, rarest } = rareTokens(unique);
        if (rare.length && rare.length * 2 >= unique.length) {
          const found = lexical(rare.map(ftsPhrase).join(' OR '), scope);
          if (found?.length) {
            rows = found;
            sawBroad = false;
          }
        } else if (rarest && unique.length <= 2 && scope.args.length) {
          const found = lexical(ftsPhrase(rarest), scope);
          if (found?.length) {
            rows = found;
            sawBroad = false;
          }
        }
      }
      if (sawBroad && !rows.length) rows = undefined;
    }
    const broad = rows === undefined;
    const now = Math.min(opts.until ?? Infinity, Date.now());
    const weight = (row: RankFields) => rankWeight(row, opts, now);
    const best = rows?.length ? -rows[0]!.rank : 1;
    const merged = new Map<string, Candidate>();
    for (const row of rows ?? []) {
      merged.set(row.id, { id: row.id, score: -row.rank / best * weight(row), passageId: row.passageId });
    }
    const preferred: Candidate[] = broad ? [] : rescuedNotes(unique, opts);
    const pinned = preferred.map((note) => {
      const previous = merged.get(note.id);
      merged.delete(note.id);
      return previous && previous.score > note.score ? previous : note;
    });
    const candidates = placeNotes([...merged.values()].sort((a, b) => b.score - a.score), pinned);
    const seeds = graph ? candidates.slice(0, SEED_LIMIT) : [];
    const edges = seeds.length ? linked(seeds, scope, weight) : [];
    const bridges = seeds.length ? bridge(seeds, tokens, scope, weight) : [];
    return { tokens, candidates, preferred: pinned, edges, bridges, broad };
  }

  function hitsOf(candidates: Candidate[], tokens: string[], limit: number, graph: boolean, preferred: Candidate[] = []): RankedDoc[] {
    const get = db.prepare('SELECT doc FROM docs WHERE id = ?');
    const materialize = (candidate: Candidate) => {
      const doc = JSON.parse((get.get(candidate.id) as Indexed).doc) as MemoryDoc;
      const passage = candidate.passageId === undefined ? undefined : readPassage(candidate.passageId);
      const text = passage ? excerptNear(passage.body, candidate.terms ?? tokens) : doc.text;
      return { score: candidate.score, doc, passage, text };
    };
    const finish = ({ score, doc, passage, text }: ReturnType<typeof materialize>): RankedDoc => ({
      ...doc, score,
      ...(passage && doc.kind === 'file' ? { match: { text, heading: passage.heading || undefined, line: passage.line, endLine: passage.endLine } } : {}),
    });
    if (!graph) return candidates.slice(0, limit).map(materialize).map(finish);

    const pool = candidates.filter((candidate) => !preferred.some((note) => note.id === candidate.id)).slice(0, DIVERSITY_POOL).map(materialize);
    return placeNotes(diverse(pool, limit), preferred.map(materialize)).slice(0, limit).map(finish);
  }

  function diverse<T extends { score: number; text: string }>(pool: T[], limit: number): T[] {
    const terms = pool.map(({ text }) => tokenize(text.slice(0, 4096), true));
    const unique = [...new Set(terms.flat())];
    const rows = db.prepare('SELECT term, doc FROM vocabulary WHERE term IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(unique)) as { term: string; doc: number }[];
    const frequency = new Map(rows.map(({ term, doc }) => [term, doc]));
    const { n: passages } = db.prepare('SELECT count(*) AS n FROM passages').get() as { n: number };
    const vectors = pool.map((item, i) => ({ item, score: item.score, vector: tfIdf(terms[i]!, frequency, passages) }));
    return diversify(vectors, limit).map(({ item }) => item);
  }

  function stats() {
    const { documents, passages, entities } = db.prepare(`
      SELECT (SELECT count(*) FROM docs) AS documents, (SELECT count(*) FROM passages) AS passages,
        (SELECT count(*) FROM entities) AS entities
    `).get() as { documents: number; passages: number; entities: number };
    const byKind: Record<EdgeKind, number> = { parent: 0, topic_ref: 0, thread: 0, chat_link: 0 };
    const rows = db.prepare('SELECT kind, count(*) AS n FROM edges GROUP BY kind').all() as { kind: EdgeKind; n: number }[];
    for (const { kind, n } of rows) byKind[kind] = n;
    return { documents, passages, entities, edges: { total: rows.reduce((sum, { n }) => sum + n, 0), byKind }, indexBytes: statSync(filename).size };
  }

  async function inspect(q = '') {
    const summary = stats();
    if (!q.trim()) return summary;
    const exactDocs = await fallback.direct(q.trim(), { limit: SEED_LIMIT });
    const query = exactDocs ? { tokens: tokenize(q), candidates: [], edges: [], bridges: [] } : queryIndex(q, { limit: SEED_LIMIT }, true);
    const seedIds = exactDocs ? exactDocs.hits.map(({ id }) => id)
      : query.candidates.slice(0, SEED_LIMIT).map(({ id }) => id);
    return {
      ...summary, query: { tokens: query.tokens, seedIds, ...('broad' in query && query.broad ? { broad: true, entities: [] } : { entities: matchingEntities([query.tokens]) }),
        edges: query.edges, bridges: query.bridges.map(({ id, seedId, term, documents, score }): BridgeTrace => ({ id, seedId, term, documents, score })) },
    };
  }

  const engine: MemoryEngine = {
    id: 'fts-tree', supportsAuthor: true,
    title: '树结构检索',
    about: '按关键词、主题关系和专名找相关消息、文件和笔记。',
    open({ dir }) {
      filename = join(dir, 'index.db');
      db = new DatabaseSync(filename);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      db.exec(SCHEMA);
    },
    close() { db.close(); },
    needsRebuild: () => db.prepare('PRAGMA user_version').get()?.user_version !== SCHEMA_VERSION,
    fingerprints() {
      const rows = db.prepare('SELECT id, fingerprint FROM docs').all() as { id: string; fingerprint: string }[];
      return new Map(rows.map(({ id, fingerprint }) => [id, fingerprint]));
    },
    async rebuild(corpus) {
      db.exec('PRAGMA user_version = 0');
      transaction(() => { db.exec('DELETE FROM docs'); pruneEntities(); });
      let batch: MemoryDoc[] = [];
      for await (const doc of corpus) {
        batch.push(doc);
        if (batch.length === INDEX_BATCH) {
          upsert(batch);
          batch = [];
          await setImmediate();
        }
      }
      upsert(batch);
      db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
    },
    upsert,
    remove(ids) {
      transaction(() => {
        db.prepare('DELETE FROM docs WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
        pruneEntities();
      });
    },
    removeTopic(id) {
      transaction(() => {
        db.prepare('DELETE FROM docs WHERE topic_id = ?').run(id);
        pruneEntities();
      });
    },
    modes: () => MODES,
    async search(query, opts: MemorySearchFilters) {
      const mode = opts.mode ?? MODES[0]!.id;
      const graph = mode === 'graph';
      const { tokens, candidates, preferred, edges, bridges, broad } = queryIndex(query, opts, graph);
      if (broad) return { ...await fallback.searchExact(query, opts), degraded: 'broad' };
      if (!graph) return { by: mode, total: candidates.length, hits: hitsOf(candidates, tokens, opts.limit, false) };
      const ranked = new Map<string, Candidate>(candidates.map((candidate) => [candidate.id, candidate]));
      for (const { id, score } of edges) {
        const current = ranked.get(id);
        if (score > (current?.score ?? 0)) ranked.set(id, { ...current, id, score });
      }
      for (const { id, score, passageId, term } of bridges) {
        const current = ranked.get(id);
        if (score > (current?.score ?? 0)) {
          ranked.set(id, { id, score, passageId: current?.passageId ?? passageId, terms: current?.passageId ? current.terms : term.split(' ') });
        }
      }
      const order = [...ranked.values()].sort((a, b) => b.score - a.score);
      const pinned = preferred.map((note) => ranked.get(note.id) ?? note);
      return { by: mode, total: ranked.size, hits: hitsOf(order, tokens, opts.limit, true, pinned) };
    },
    status() {
      const { documents, passages, entities, edges, indexBytes } = stats();
      return {
        state: 'ready', label: '零模型', tone: 'ok',
        rows: [
          { label: '文档数', value: String(documents) }, { label: '段落块数', value: String(passages) },
          { label: '显式边数', value: edges.total + ' · ' + Object.entries(edges.byKind).map(([kind, count]) => kind + ' ' + count).join(' · ') },
          { label: '专名实体数', value: String(entities) }, { label: '索引体积', value: (indexBytes / 1024).toFixed(0) + ' KB' },
        ],
      };
    },
  };
  register(ctx, engine, {
    register(scope) {
      scope.group('memory_fts_tree', '零模型树结构检索引擎');
      scope.op({
        name: 'memory_fts_tree.inspect', about: '查看树结构索引的实体与关系。传 q 可查看分词和召回轨迹。',
        input: object({ q: { type: 'string' } }), agent: true, http: ['GET', '/api/memory/engines/fts-tree/inspect'],
        run: ({ q }: { q?: string }) => inspect(q),
      });
    },
  });
  return engine;
}
