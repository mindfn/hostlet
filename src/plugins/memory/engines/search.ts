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

export const ftsPhrase = (text: string): string => '"' + text.replace(/"/g, '""') + '"';
