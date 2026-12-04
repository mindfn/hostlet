/* The reader omits some whitespace at DOM text-node boundaries. Match on compact text and map back to the original offsets. */
'use strict';
function textAnchorContext({ prefix, suffix }) {
  const compact = (value) => typeof value === 'string' ? value.replace(/\s/g, '') : '';
  const before = compact(prefix), after = compact(suffix);
  return before || after ? { before, after } : null;
}

function textAnchorOffsets(text, quote, context) {
  if (typeof quote !== 'string' || !quote.trim()) return null;
  const needle = quote.replace(/\s/g, ''), offsets = [];
  const compact = text.replace(/\s|\S/g, (char, at) => {
    if (/\s/.test(char)) return '';
    offsets.push(at);
    return char;
  });
  const { before = '', after = '' } = context ?? {};
  let match = -1;
  for (let at = compact.indexOf(needle); at >= 0; at = compact.indexOf(needle, at + 1)) {
    if (at < before.length || !compact.startsWith(before, at - before.length) ||
        !compact.startsWith(after, at + needle.length)) continue;
    if (match >= 0) return null;
    match = at;
  }
  return match < 0 ? null : [offsets[match], offsets[match + needle.length - 1] + 1];
}
