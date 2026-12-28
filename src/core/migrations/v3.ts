/* Version 3: a topic's `defaultMember` gives way to `routing`. Pure file steps only. */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataRoots, FileChanges, Step } from '../migrations.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const isDirectory = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const names = (dir: string) => isDirectory(dir) ? readdirSync(dir).sort() : [];

function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

/**
 * `defaultMember` named who an unaddressed message fell to once nobody had been talked to. Every topic now starts
 * `recent` (absent `routing`): the member the owner talked to last, else the global default. A plugin that binds a
 * topic to somebody (a friend, a group) sets `routing: { mode: 'fix', target }` again when it starts.
 */
const defaultMemberIntoRouting: Step = ({ topicsDir }: DataRoots) => {
  const updates: { file: string; next: Data }[] = [];
  for (const id of names(topicsDir)) {
    const file = join(topicsDir, id, 'topic.json');
    const topic = document(file);
    if (!isData(topic) || !Object.hasOwn(topic, 'defaultMember')) continue;
    const { defaultMember: _, ...next } = topic;
    updates.push({ file, next });
  }
  if (!updates.length) return;
  return {
    what: `${updates.length} 个主题的默认成员改为投递策略「最近交谈」`,
    files(files: FileChanges) {
      for (const { file, next } of updates) files.write(file, jsonText(next));
    },
  };
};

export const steps: readonly Step[] = [defaultMemberIntoRouting];
