/**
 * Outside fenced code blocks, a member can address one or more `@handle`s at the start of a line,
 * after any quote or list markers. The longest handle wins and must end on a token boundary.
 * Prose ends the sequence of routing targets for that line.
 *
 * A person's mentions use `markedOnly`: they can appear anywhere in prose outside a word (`name@host`),
 * and the handle must end in the marker inserted by the composer.
 */
import { mentionLineStart, parseLeadingMentions } from '../../console/sdk-browser/mentions.mjs';

export interface Handle {
  memberId: string;
  /** Lowercase, without the `@`. */
  handle: string;
}

export const MENTION_MARK = '\u2063';

export function stripMentionMarks(text: string): string {
  return text.replaceAll(MENTION_MARK, '');
}

const WORD = /[a-z0-9_]/;
const longestFirst = (a: Handle, b: Handle) => b.handle.length - a.handle.length;

/** Member ids addressed (at line starts; with `anywhere`, wherever they stand), in order of appearance, without repeats. */
export function findMentions(text: string, handles: readonly Handle[], { anywhere = false, markedOnly = false, onUnknown }: { anywhere?: boolean; markedOnly?: boolean; onUnknown?: (name: string) => void } = {}): string[] {
  if (!text) return [];
  if (!anywhere && !markedOnly) return parseLeadingMentions(text, handles, false, onUnknown).targets;
  const byLength = [...handles].sort(longestFirst);
  const found = new Set<string>();
  const body = markedOnly ? text : text.replace(/```[\s\S]*?```/g, '');
  let fenced = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.slice(mentionLineStart(raw)).toLowerCase();
    if (markedOnly && line.startsWith('```')) { fenced = !fenced; continue; }
    if (fenced) continue;
    const prose = line.replace(markedOnly ? /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g : /`[^`]*`/g, ' ');
    for (let at = prose.indexOf('@'); at >= 0; at = prose.indexOf('@', at + 1)) {
      if (at > 0 && WORD.test(prose.charAt(at - 1))) continue;
      const hit = byLength.find((h) => {
        if (!prose.startsWith(h.handle, at + 1)) return false;
        const after = prose.charAt(at + 1 + h.handle.length);
        return markedOnly ? after === MENTION_MARK : !/[a-z0-9_(-]/.test(after);
      });
      if (hit) found.add(hit.memberId);
      else if (markedOnly && onUnknown) {
        const stale = /^@[^\s@\u2063]+\u2063/.exec(prose.slice(at));
        if (stale) onUnknown(stripMentionMarks(stale[0]));
      }
    }
  }
  return [...found];
}
