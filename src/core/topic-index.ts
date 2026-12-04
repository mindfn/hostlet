import type { Store } from './store.ts';
import type { Topic } from './types.ts';

export type TopicPage = 'tree' | 'archive' | 'search' | 'recent';
export type TopicCursor = [rank: number, at: number, id: string];

export function topicOrder(topic: Topic, view: TopicPage): TopicCursor {
  if (view === 'tree') return [topic.pinned ? -1 : 0, topic.createdAt, topic.id];
  return [view === 'recent' && topic.pinned ? -1 : 0, -topic.lastActiveAt, topic.id];
}

/** A process-local index of topic.json metadata, with one physical parent index including the trash. */
export function makeTopicIndex({ db, tx }: Store, initial: Iterable<Topic>) {
  db.exec(`
    CREATE TEMP TABLE topic_index (
      id TEXT PRIMARY KEY, parent TEXT NOT NULL, title TEXT NOT NULL, tags TEXT NOT NULL,
      deleted INTEGER NOT NULL, archived INTEGER NOT NULL, rank INTEGER NOT NULL, created INTEGER NOT NULL, activity INTEGER NOT NULL
    );
    CREATE INDEX temp.topic_parent ON topic_index (parent, deleted, archived, rank, created, id);
    CREATE INDEX temp.topic_archive ON topic_index (activity, id) WHERE deleted = 0 AND archived = 1;
    CREATE INDEX temp.topic_recent ON topic_index (rank, activity, id) WHERE deleted = 0;
  `);
  db.function('topic_lower', { deterministic: true }, (value) => (value as string).toLowerCase());
  const upsert = db.prepare('INSERT OR REPLACE INTO topic_index VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const erase = db.prepare('DELETE FROM topic_index WHERE id = ?');
  const write = (t: Topic) => upsert.run(t.id, t.parentId ?? '', t.title, JSON.stringify(t.tags), Number(t.deletedAt !== null),
    Number(t.archivedAt !== null), t.pinned ? -1 : 0, t.createdAt, -t.lastActiveAt);
  tx(() => { for (const topic of initial) write(topic); });

  const ids = (rows: unknown[]) => (rows as { id: string }[]).map(({ id }) => id);
  const children = db.prepare('SELECT id FROM topic_index WHERE parent = ? AND deleted = 0 ORDER BY rank, activity, id');
  const descendants = db.prepare(`
    WITH RECURSIVE branch(id) AS (
      SELECT id FROM topic_index WHERE parent = ? AND (deleted = 0 OR ?)
      UNION ALL
      SELECT t.id FROM topic_index t JOIN branch b ON t.parent = b.id WHERE t.deleted = 0 OR ?
    )
    SELECT id FROM branch
  `);
  const hasChildren = db.prepare('SELECT 1 FROM topic_index WHERE parent = ? AND deleted = 0 AND archived = 0 LIMIT 1');
  const counts = db.prepare('SELECT count(*) AS total, coalesce(sum(archived), 0) AS archiveCount FROM topic_index WHERE deleted = 0');
  const tags = db.prepare("SELECT DISTINCT value FROM topic_index, json_each(tags) WHERE deleted = 0 AND value != '' ORDER BY value");
  const pages = {
    tree: db.prepare(`SELECT id FROM topic_index WHERE parent = $parent AND deleted = 0 AND archived = 0
      AND (rank, created, id) > ($rank, $at, $id) ORDER BY rank, created, id LIMIT $limit`),
    archive: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0 AND archived = 1
      AND (activity, id) > ($at, $id) ORDER BY activity, id LIMIT $limit`),
    recent: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0
      AND (rank, activity, id) > ($rank, $at, $id) ORDER BY rank, activity, id LIMIT $limit`),
    search: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0
      AND (activity, id) > ($at, $id)
      AND ($tag = '' OR EXISTS (SELECT 1 FROM json_each(tags) WHERE value = $tag))
      AND ($q = '' OR instr(topic_lower(title), $q) > 0
        OR EXISTS (SELECT 1 FROM json_each(tags) WHERE instr(topic_lower(value), $q) > 0))
      ORDER BY activity, id LIMIT $limit`),
  };
  return {
    write,
    erase: (id: string) => erase.run(id),
    children: (parentId: string | null) => ids(children.all(parentId ?? '')),
    descendants: (id: string, includeDeleted: boolean) => ids(descendants.all(id, +includeDeleted, +includeDeleted)),
    hasChildren: (id: string) => hasChildren.get(id) !== undefined,
    counts: () => counts.get() as { total: number; archiveCount: number },
    tags: () => (tags.all() as { value: string }[]).map(({ value }) => value),
    page(view: TopicPage, parentId: string, q: string, tag: string, after: TopicCursor | null, limit: number) {
      const [rank, at, id] = after ?? [-2, -Number.MAX_SAFE_INTEGER, ''];
      const cursor = { $at: at, $id: id, $limit: limit };
      if (view === 'tree') return ids(pages.tree.all({ ...cursor, $rank: rank, $parent: parentId }));
      if (view === 'archive') return ids(pages.archive.all(cursor));
      if (view === 'recent') return ids(pages.recent.all({ ...cursor, $rank: rank }));
      return ids(pages.search.all({ ...cursor, $q: q, $tag: tag }));
    },
  };
}
