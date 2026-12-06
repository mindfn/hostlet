import type { SQLInputValue } from 'node:sqlite';
import type { MemorySearchFilters } from 'hostlet/sdk';

// Maximum passages to rank or original documents to open for a literal fallback.
export const CANDIDATE_LIMIT = 512;

export type Filter = { sql: string; args: SQLInputValue[] };

export function filters(opts: MemorySearchFilters): Filter {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (!opts.includeRetired) clauses.push("m.state = 'active'");
  if (opts.authorId !== undefined) {
    clauses.push("json_extract(m.doc, '$.meta.authorId') = ?");
    args.push(opts.authorId);
  }
  if (opts.topicIds) {
    clauses.push('m.topic_id IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(opts.topicIds));
  }
  if (opts.kinds) {
    clauses.push('m.kind IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(opts.kinds));
  }
  if (opts.since !== undefined) {
    clauses.push('m.created_at >= ?');
    args.push(opts.since);
  }
  if (opts.until !== undefined) {
    clauses.push('m.created_at <= ?');
    args.push(opts.until);
  }
  return { sql: clauses.map((clause) => ' AND ' + clause).join(''), args };
}

export function documentKey(query: string): { id: string } | { path: string } | undefined {
  if (/^top_[\w-]+$/.test(query)) return { id: 'topic:' + query };
  if (/^(msg|note)_[\w-]+$/.test(query) || /^(topic|page|file):/.test(query)) return { id: query };
  const path = query.replace(/^\.\//, '');
  if (/^artifacts\/[^/]+\.(md|txt)$/i.test(path)) return { path };
  return undefined;
}

export function exact(query: string): Filter | undefined {
  const key = documentKey(query);
  if (!key) return undefined;
  return 'id' in key ? { sql: 'm.id = ?', args: [key.id] }
    : { sql: "m.kind = 'file' AND json_extract(m.doc, '$.meta.relPath') = ?", args: [key.path] };
}

export const ftsPhrase = (text: string): string => '"' + text.replace(/"/g, '""') + '"';
