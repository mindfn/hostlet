const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const stopwords = new Set((
  'a an and are as at be by for from how i in is it me of on or that the this to was were what with you ' +
  '的 了 与 和 及 在 把 为 是 有 用 请 我 你 它 这 那 这个 那个 什么 怎么 如何 是否 可以'
).split(' '));
const identifiers = /(?:[\w.-]+\/)+[^\s/\x60<>"#?[\]()]+\.(?:md|txt)(?![\p{L}\p{N}_.-])|[a-z0-9]+(?:[._-][a-z0-9]+)+/giu;

function words(text: string): string[] {
  const result: string[] = [];
  for (const word of segmenter.segment(text)) {
    if (word.isWordLike && !stopwords.has(word.segment)) result.push(word.segment);
  }
  return result;
}

export function tokenize(text: string, expandIdentifiers = false): string[] {
  text = text.normalize('NFC').toLowerCase();
  const tokens: string[] = [];
  const aliases: string[] = [];
  let start = 0;
  for (const match of text.matchAll(identifiers)) {
    for (const word of words(text.slice(start, match.index))) tokens.push(word);
    tokens.push(match[0]);
    if (expandIdentifiers) {
      for (const alias of words(match[0].replace(/[._/-]/g, ' '))) aliases.push(alias);
    }
    start = match.index + match[0].length;
  }
  return tokens.concat(words(text.slice(start)), aliases);
}

/** Discriminating tokens (Hostlet IDs, CJK, >= 4 chars) used by progressive relaxation. */
export function isStrongToken(token: string): boolean {
  if (/^(?:top|msg|plan|note)_[\w-]+$/i.test(token)) return true;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token)) return true;
  return token.length >= 4;
}

/** High-confidence note coverage: exact coverage, or one miss in a longer query with a strong hit. */
export function strongNoteMatch(terms: string[], matched: string[]): boolean {
  return matched.some(isStrongToken)
    && (matched.length === terms.length || (terms.length >= 4 && matched.length === terms.length - 1));
}
