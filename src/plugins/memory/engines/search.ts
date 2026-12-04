import type { SQLInputValue } from 'node:sqlite';
import type { MemorySearchFilters } from 'hostlet/sdk';

export type Filter = { sql: string; args: SQLInputValue[] };

export function filters(opts: MemorySearchFilters): Filter {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (!opts.includeRetired) clauses.push("m.state = 'active'");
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

export function exact(query: string): Filter | undefined {
  if (/^top_[\w-]+$/.test(query)) return { sql: 'm.id = ?', args: ['topic:' + query] };
  if (/^(msg|note)_[\w-]+$/.test(query) || /^(topic|page|file):/.test(query)) return { sql: 'm.id = ?', args: [query] };
  const path = query.replace(/^\.\//, '');
  if (/^artifacts\/[^/]+\.(md|txt)$/i.test(path)) {
    return { sql: "m.kind = 'file' AND json_extract(m.doc, '$.meta.relPath') = ?", args: [path] };
  }
  return undefined;
}

export const ftsPhrase = (text: string): string => '"' + text.replace(/"/g, '""') + '"';
