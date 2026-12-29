const PREFIX = /^\s*(?:(?:>\s*)|(?:[-*+]\s+)|(?:\d+[.)]\s+))*/;
const SEPARATORS = /^[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]*/;

export function mentionLineStart(line) {
  return PREFIX.exec(line)[0].length;
}

// The host routes these names and the console uses the same run for emphasis.
// Handles are lowercase and ordered longest first.
function scanLeadingMentions(line, handles) {
  const start = mentionLineStart(line);
  const folded = line.toLowerCase();
  const matches = [], unknown = [];
  let end = start;
  let cursor = start;
  while (folded.charAt(cursor) === '@') {
    const at = cursor + 1;
    const hit = handles.find((entry) => folded.startsWith(entry.handle, at)
      && !/[a-z0-9_(-]/.test(folded.charAt(at + entry.handle.length)));
    if (hit) {
      matches.push(hit);
      end = at + hit.handle.length;
    } else {
      // An obsolete qualified name is one token. Keep scanning the leading run after it.
      const qualified = /^@[^\s@()]+\([^()\r\n]*\)/.exec(folded.slice(cursor));
      if (!qualified) break;
      unknown.push(qualified[0]);
      end = cursor + qualified[0].length;
    }
    cursor = end + SEPARATORS.exec(folded.slice(end))[0].length;
  }
  if (matches.length && folded.length !== line.length) {
    // Convert the folded offset back when case conversion changes a character's width.
    let width = 0;
    let original = 0;
    for (const character of line) {
      if (width >= end) break;
      width += character.toLowerCase().length;
      original += character.length;
    }
    end = original;
  }
  return { start, end, matches, unknown };
}

function orderedHandles(candidates, all) {
  const handles = candidates.flatMap(({ memberId, handle, aliases = [] }) => [handle, ...aliases]
    .map((name) => ({ memberId, handle: name.toLowerCase().replace(/^@/, '') }))
    .filter((entry) => entry.handle));
  if (all) handles.unshift(all);
  return handles.sort((a, b) => b.handle.length - a.handle.length);
}

export function leadingMentionEnd(text, candidates) {
  const [line] = text.split(/\r?\n/, 1);
  const { end, matches } = scanLeadingMentions(line, orderedHandles(candidates));
  return matches.length ? end : 0;
}

export function parseLeadingMentions(text, candidates, expandAll = false, onUnknown) {
  const all = expandAll && candidates.length ? { handle: 'all' } : undefined;
  const handles = orderedHandles(candidates, all);

  const targets = new Set();
  const lines = text.split(/(\r?\n)/);
  let fence = 0;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const { start, end, matches, unknown } = scanLeadingMentions(line, handles);
    const marker = /^(`{3,})([^`]*)$/.exec(line.slice(start));
    if (marker) {
      if (!fence) fence = marker[1].length;
      else if (marker[1].length >= fence && !marker[2].trim()) fence = 0;
      continue;
    }
    if (fence) continue;
    if (onUnknown) unknown.forEach(onUnknown);
    if (!matches.length) continue;
    for (const match of matches) {
      if (match === all) {
        for (const candidate of candidates) targets.add(candidate.memberId);
      } else targets.add(match.memberId);
    }
    if (!unknown.length) lines[i] = line.slice(0, start) + line.slice(end).trimStart();
  }
  return { targets: [...targets], rest: lines.join('') };
}

export const mentions = {
  parse(text, candidates) {
    return parseLeadingMentions(text, candidates, true);
  },
};
