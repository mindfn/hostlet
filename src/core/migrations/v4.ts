/* Version 4: per-member personas move from `prompts/<handle>.md` into `members.json`. Pure file steps only. */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DataRoots, FileChanges, Step } from '../migrations.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const isDirectory = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const isRegularFile = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isFile();

function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

/** Accept only a safe single filename stem (keeping Unicode handles) and exclude shared `rules.md` case-insensitively. */
function isSafePromptHandle(handle: unknown): handle is string {
  if (typeof handle !== 'string') return false;
  if (!handle || handle === '.' || handle === '..') return false;
  if (handle.toLowerCase() === 'rules') return false;
  if (/[\\/\0\r\n]/.test(handle)) return false;
  return true;
}

/**
 * Per-member personas now live on each agent record (`member.prompt`) in `members.json` so edits save atomically and
 * handle renames never detach persona text. Shared `prompts/rules.md` and unrelated files stay untouched.
 * Paths are resolved by the host filesystem just as the previous runtime did (handling case-insensitive and NFD/NFC
 * filesystems such as macOS APFS), then canonicalized via `realpathSync.native` so backups and retirement use the
 * actual on-disk filename. If a previous run exited after updating `members.json` and before removing an old
 * `<handle>.md`, a file whose content matches `member.prompt` byte-for-byte is treated as already migrated and
 * retired; conflicting copies are both preserved untouched.
 */
const memberPersonasIntoConfig: Step = ({ root }: DataRoots) => {
  const membersFile = join(root, 'members.json');
  const promptsDir = join(root, 'prompts');
  if (!isDirectory(promptsDir)) return;
  const members = document(membersFile);
  if (!Array.isArray(members)) return;

  const realPromptsDir = realpathSync.native(promptsDir);
  let membersChanged = false;
  let migrated = 0;
  const filesToRemove = new Set<string>();
  const nextMembers = members.map((entry) => {
    if (!isData(entry) || !isSafePromptHandle(entry.handle)) return entry;
    const expectedName = `${entry.handle}.md`;
    const candidate = join(promptsDir, expectedName);
    if (dirname(candidate) !== promptsDir || basename(candidate) !== expectedName || !isRegularFile(candidate)) return entry;

    let actualReal: string;
    try {
      actualReal = realpathSync.native(candidate);
    } catch {
      return entry;
    }
    if (dirname(actualReal) !== realPromptsDir) return entry;
    const actualName = basename(actualReal);
    if (!actualName || actualName.toLowerCase() === 'rules.md') return entry;
    const file = join(promptsDir, actualName);

    const content = readFileSync(file, 'utf8');
    const existingPrompt = typeof entry.prompt === 'string' && entry.prompt.trim().length > 0 ? entry.prompt : undefined;
    if (existingPrompt === undefined) {
      filesToRemove.add(file);
      if (content.trim().length > 0) {
        membersChanged = true;
        migrated++;
        return { ...entry, prompt: content };
      }
      return entry;
    }
    if (content === existingPrompt) {
      filesToRemove.add(file);
    }
    return entry;
  });

  if (!membersChanged && !filesToRemove.size) return;
  const parts: string[] = [];
  if (migrated) parts.push(`${migrated} 位成员的人设迁入 members.json`);
  if (filesToRemove.size) parts.push(`备份并清理 ${filesToRemove.size} 份旧人设文件`);
  return {
    what: parts.join('，'),
    files(files: FileChanges) {
      if (membersChanged) files.write(membersFile, jsonText(nextMembers));
      for (const file of filesToRemove) files.remove(file);
    },
  };
};

export const steps: readonly Step[] = [memberPersonasIntoConfig];
