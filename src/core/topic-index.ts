import type { Store } from './store.ts';
import type { Topic } from './types.ts';

export type TopicPage = 'tree' | 'archive' | 'search' | 'recent';
export type TopicCursor = [at: number, id: string];

export function topicOrder(topic: Topic, view: TopicPage): TopicCursor {
  if (view === 'tree') return [topic.order ?? topic.createdAt, topic.id];
  return [-topic.lastActiveAt, topic.id];
}

/** A process-local index of topic.json metadata, with one physical parent index including the trash. */
export function makeTopicIndex({ db, tx }: Store, initial: Iterable<Topic>) {
  db.exec(`
    CREATE TEMP TABLE topic_index (
      id TEXT PRIMARY KEY, parent TEXT NOT NULL, title TEXT NOT NULL,
      deleted INTEGER NOT NULL, archived INTEGER NOT NULL, position REAL NOT NULL, activity INTEGER NOT NULL
    );
    CREATE INDEX temp.topic_parent ON topic_index (parent, deleted, archived, position, id);
    CREATE INDEX temp.topic_archive ON topic_index (activity, id) WHERE deleted = 0 AND archived = 1;
    CREATE INDEX temp.topic_recent ON topic_index (activity, id) WHERE deleted = 0;
  `);
  db.function('topic_lower', { deterministic: true }, (value) => (value as string).toLowerCase());
  const upsert = db.prepare('INSERT OR REPLACE INTO topic_index VALUES (?, ?, ?, ?, ?, ?, ?)');
  const erase = db.prepare('DELETE FROM topic_index WHERE id = ?');
  const write = (t: Topic) => upsert.run(t.id, t.parentId ?? '', t.title, Number(t.deletedAt !== null),
    Number(t.archivedAt !== null), t.order ?? t.createdAt, -t.lastActiveAt);
  tx(() => { for (const topic of initial) write(topic); });

  const ids = (rows: unknown[]) => (rows as { id: string }[]).map(({ id }) => id);
  const children = db.prepare('SELECT id FROM topic_index WHERE parent = ? AND deleted = 0 ORDER BY position, id');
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
  const pages = {
    tree: db.prepare(`SELECT id FROM topic_index WHERE parent = $parent AND deleted = 0 AND archived = 0
      AND (position, id) > ($at, $id) ORDER BY position, id LIMIT $limit`),
    archive: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0 AND archived = 1
      AND (activity, id) > ($at, $id) ORDER BY activity, id LIMIT $limit`),
    recent: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0
      AND (activity, id) > ($at, $id) ORDER BY activity, id LIMIT $limit`),
    search: db.prepare(`SELECT id FROM topic_index WHERE deleted = 0
      AND (activity, id) > ($at, $id)
      AND instr(topic_lower(title), $q) > 0
      ORDER BY activity, id LIMIT $limit`),
  };
  return {
    write,
    erase: (id: string) => erase.run(id),
    children: (parentId: string | null) => ids(children.all(parentId ?? '')),
    descendants: (id: string, includeDeleted: boolean) => ids(descendants.all(id, +includeDeleted, +includeDeleted)),
    hasChildren: (id: string) => hasChildren.get(id) !== undefined,
    counts: () => counts.get() as { total: number; archiveCount: number },
    page(view: TopicPage, parentId: string, q: string, after: TopicCursor | null, limit: number) {
      const [at, id] = after ?? [-1e300, ''];
      const cursor = { $at: at, $id: id, $limit: limit };
      if (view === 'tree') return ids(pages.tree.all({ ...cursor, $parent: parentId }));
      if (view === 'archive') return ids(pages.archive.all(cursor));
      if (view === 'recent') return ids(pages.recent.all(cursor));
      return ids(pages.search.all({ ...cursor, $q: q }));
    },
  };
}
