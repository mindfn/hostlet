import JSZip from 'jszip';
import { Parser } from 'saxen';
import { HttpError } from 'hostlet/sdk';
import type { DocxSegment, FileEditor } from 'hostlet/sdk';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

const BLOCKED_CONTAINERS = new Set([
  'w:txbxContent', 'w:ins', 'w:del', 'w:hyperlink', 'w:fldSimple',
  'w:sdt', 'w:smartTag', 'm:oMath', 'm:oMathPara', 'mc:Fallback',
  'w:customXml', 'w:moveFrom', 'w:moveTo', 'w:drawing', 'w:pict',
]);

// Harmless run-level children that render nothing in docx-preview and do not affect text editing.
const IGNORED_RUN_CHILDREN = new Set(['w:lastRenderedPageBreak']);
// Harmless paragraph-level siblings between runs that do not split same-style segments.
const MERGE_TRANSPARENT_P_CHILDREN = new Set(['w:proofErr']);

const xmlEscape = (value: string) => value.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]!);
const qualified = (tag: string) => /^<([^\s/>]+)/.exec(tag)![1]!;
const prefixOf = (tag: string) => {
  const q = qualified(tag);
  const idx = q.indexOf(':');
  return idx >= 0 ? q.slice(0, idx + 1) : '';
};
const preserveSpace = (tag: string) => {
  const space = /\sxml:space\s*=\s*(["'])[^"']*\1/.exec(tag);
  return space ? tag.replace(space[0], ' xml:space="preserve"') : tag.slice(0, -1) + ' xml:space="preserve">';
};

function lineOffsets(xml: string): number[] {
  return [0, ...Array.from(xml.matchAll(/\r\n|\r|\n/g), (m) => m.index! + m[0].length)];
}

/**
 * Normalize <w:rPr> for run-merge equivalence while strictly preserving w:rFonts/@w:hint and w:lang
 * so Word font-slot selection and language metadata remain lossless.
 * Returns null if the run is hidden (w:vanish / w:webHidden) or carries tracked formatting changes.
 */
function normalizeRpr(raw: string): string | null {
  if (!raw) return '';
  if (/<(?:\w+:)?(?:rPrChange|del|ins)\b/.test(raw)) return null;
  if (/<(?:\w+:)?vanish\b(?![^>]*val=["'](?:0|false)["'])/.test(raw)) return null;
  if (/<(?:\w+:)?webHidden\b(?![^>]*val=["'](?:0|false)["'])/.test(raw)) return null;
  return raw
    .replace(/^<(?:\w+:)?rPr\b[^>]*>/, '')
    .replace(/<\/(?:\w+:)?rPr>$/, '')
    .replace(/<(?:\w+:)?noProof\b[^>]*\/>/g, '')
    .replace(/<(?:\w+:)?noProof\b[^>]*>[\s\S]*?<\/(?:\w+:)?noProof>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/>\s+</g, '><')
    .replace(/\s*\/>/g, '/>')
    .trim();
}

interface TextSpan {
  rStart: number;
  rEnd: number;
  tStart: number;
  tEnd: number;
  tTag: string;
  tEmpty: boolean;
  text: string;
}

interface EmptyPMeta {
  start: number;
  end: number;
  tag: string;
  empty: boolean;
  pprRpr?: { start: number; end: number; raw: string };
}

interface InternalSegment {
  index: number;
  kind: 'run' | 'split' | 'split-part' | 'empty-p';
  prefix: string;
  rprSig?: string;
  text: string;
  runs: TextSpan[];
  pMeta?: EmptyPMeta;
  splitMeta?: {
    rStart: number;
    rEnd: number;
    rpr?: [number, number];
    items: ({ kind: 't'; index: number; start: number; end: number } | { kind: 'br'; start: number; end: number })[];
  };
}

type RunPiece =
  | { kind: 't'; start: number; end: number; fullEnd: number; tag: string; empty: boolean; text: string }
  | { kind: 'br'; start: number; end: number };

interface ActiveParagraph {
  tag: string;
  start: number;
  empty: boolean;
  prefix: string;
  hasAnyContent: boolean;
  hasBlockedChild: boolean;
  pprRpr?: { start: number; end: number; raw: string };
  lastSeg: InternalSegment | null;
}

interface ActiveRun {
  start: number;
  end: number;
  tag: string;
  inRpr: boolean;
  rprDepth: number;
  rprStart: number;
  rprEnd: number;
  rprRaw: string;
  pieces: RunPiece[];
  tCount: number;
  brCount: number;
  fldCharType: string | null;
  hasInstrText: boolean;
  hasNonText: boolean;
}

function parseDocxBody(xml: string) {
  const offsets = lineOffsets(xml);
  const pos = ({ line, column }: { line: number; column: number }) => offsets[line]! + column;
  const parser = new Parser();
  parser.ns({ [WORD]: 'w', [STRICT_WORD]: 'w', [MATH]: 'm', [MC]: 'mc' });

  let inBody = false;
  let blockedDepth = 0;
  let fldDepth = 0;
  let inPpr = false;
  let pprDepth = 0;
  let inPprRpr = false;
  let pprRprDepth = 0;
  let pprRprStart = -1;

  let curP: ActiveParagraph | null = null;
  let curR: ActiveRun | null = null;
  let curT: { start: number; tag: string; empty: boolean; text: string } | null = null;

  const segments: InternalSegment[] = [];

  parser.on('openTag', (name, attrs, _decode, empty, context) => {
    if (name === 'w:body') { inBody = true; return; }
    if (!inBody) return;

    if (BLOCKED_CONTAINERS.has(name)) {
      blockedDepth++;
      if (curP) { curP.hasAnyContent = true; curP.hasBlockedChild = true; curP.lastSeg = null; }
      return;
    }
    if (blockedDepth > 0) return;

    if (name === 'w:p' && !curP) {
      const at = context();
      curP = {
        tag: at.data,
        start: pos(at),
        empty,
        prefix: prefixOf(at.data),
        hasAnyContent: false,
        hasBlockedChild: false,
        lastSeg: null,
      };
      return;
    }
    if (!curP) return;

    if (!curR) {
      if (name === 'w:pPr') {
        if (!empty) { inPpr = true; pprDepth = 1; }
        return;
      }
      if (inPpr) {
        if (name === 'w:pPrChange') curP.hasBlockedChild = true;
        if (!inPprRpr && name === 'w:rPr') {
          const at = context();
          pprRprStart = pos(at);
          if (empty) {
            const raw = at.data;
            if (normalizeRpr(raw) !== null) curP.pprRpr = { start: pprRprStart, end: pprRprStart + raw.length, raw };
          } else {
            inPprRpr = true;
            pprRprDepth = 1;
          }
        } else if (inPprRpr && !empty) {
          pprRprDepth++;
        }
        if (!empty) pprDepth++;
        return;
      }
      if (name === 'w:r') {
        const at = context();
        curP.hasAnyContent = true;
        curR = {
          start: pos(at),
          end: empty ? pos(at) + at.data.length : 0,
          tag: at.data,
          inRpr: false,
          rprDepth: 0,
          rprStart: -1,
          rprEnd: -1,
          rprRaw: '',
          pieces: [],
          tCount: 0,
          brCount: 0,
          fldCharType: null,
          hasInstrText: false,
          hasNonText: false,
        };
        return;
      }
      if (!MERGE_TRANSPARENT_P_CHILDREN.has(name)) {
        curP.lastSeg = null;
        if (name !== 'w:bookmarkStart' && name !== 'w:bookmarkEnd' && name !== 'w:commentRangeStart' && name !== 'w:commentRangeEnd') {
          curP.hasAnyContent = true;
        }
      }
      return;
    }

    // Inside <w:r>
    if (curR.inRpr) {
      if (!empty) curR.rprDepth++;
      return;
    }
    if (name === 'w:rPr') {
      const at = context();
      curR.rprStart = pos(at);
      if (empty) {
        curR.rprRaw = at.data;
        curR.rprEnd = curR.rprStart + at.data.length;
      } else {
        curR.inRpr = true;
        curR.rprDepth = 1;
      }
      return;
    }
    if (name === 'w:t') {
      curR.tCount++;
      const at = context();
      curT = { start: pos(at), tag: at.data, empty, text: '' };
      return;
    }
    if (name === 'w:br') {
      const a = attrs();
      const brType = a['w:type'] ?? a.type;
      if (!brType || brType === 'textWrapping') {
        const at = context();
        const start = pos(at);
        if (empty) {
          curR.brCount++;
          curR.pieces.push({ kind: 'br', start, end: start + at.data.length });
        } else {
          curR.hasNonText = true;
        }
      } else {
        curR.hasNonText = true;
      }
      return;
    }
    if (name === 'w:fldChar') {
      const a = attrs();
      curR.fldCharType = a['w:fldCharType'] ?? a.fldCharType ?? null;
      curR.hasNonText = true;
      return;
    }
    if (name === 'w:instrText') {
      curR.hasInstrText = true;
      curR.hasNonText = true;
      return;
    }
    if (!IGNORED_RUN_CHILDREN.has(name)) {
      curR.hasNonText = true;
    }
  });

  parser.on('text', (text, decode) => {
    if (curT && blockedDepth === 0) curT.text += decode(text);
  });
  parser.on('cdata', (text) => {
    if (curT && blockedDepth === 0) curT.text += text;
  });

  parser.on('closeTag', (name, _decode, empty, context) => {
    if (name === 'w:body') { inBody = false; return; }
    if (!inBody) return;

    if (BLOCKED_CONTAINERS.has(name)) {
      blockedDepth--;
      return;
    }
    if (blockedDepth > 0) return;

    if (curT && name === 'w:t') {
      const at = context();
      const closeStart = pos(at);
      const end = empty ? curT.start + curT.tag.length : closeStart;
      const fullEnd = empty ? end : closeStart + at.data.length;
      curR!.pieces.push({ kind: 't', start: curT.start, end, fullEnd, tag: curT.tag, empty, text: curT.text });
      curT = null;
      return;
    }

    if (curR && curR.inRpr) {
      if (!empty) curR.rprDepth--;
      if (curR.rprDepth === 0 && name === 'w:rPr') {
        const at = context();
        curR.rprEnd = pos(at) + at.data.length;
        curR.rprRaw = xml.slice(curR.rprStart, curR.rprEnd);
        curR.inRpr = false;
      }
      return;
    }

    if (curR && name === 'w:r') {
      const at = context();
      curR.end = empty ? curR.start + curR.tag.length : pos(at) + at.data.length;
      if (curR.fldCharType === 'begin') fldDepth++;
      const inField = fldDepth > 0 || curR.hasInstrText;

      if (curR.tCount > 0 && !inField && !curR.hasNonText) {
        const rprSig = normalizeRpr(curR.rprRaw);
        if (rprSig === null) {
          curP!.lastSeg = null;
        } else if (curR.brCount === 0 && curR.tCount === 1 && curR.pieces.length === 1 && curR.pieces[0]!.kind === 't') {
          const piece = curR.pieces[0]!;
          const span: TextSpan = {
            rStart: curR.start,
            rEnd: curR.end,
            tStart: piece.start,
            tEnd: piece.end,
            tTag: piece.tag,
            tEmpty: piece.empty,
            text: piece.text,
          };
          if (curP!.lastSeg && curP!.lastSeg.kind === 'run' && curP!.lastSeg.rprSig === rprSig) {
            curP!.lastSeg.runs.push(span);
            curP!.lastSeg.text += span.text;
          } else {
            const seg: InternalSegment = {
              index: segments.length,
              kind: 'run',
              prefix: curP!.prefix,
              rprSig,
              text: span.text,
              runs: [span],
            };
            segments.push(seg);
            curP!.lastSeg = seg;
          }
        } else if (curR.brCount > 0) {
          // Run containing plain <w:br/> line break(s) alongside <w:t> (e.g. python-docx multi-line cells).
          const items: ({ kind: 't'; index: number; start: number; end: number } | { kind: 'br'; start: number; end: number })[] = [];
          let head: InternalSegment | null = null;
          for (const piece of curR.pieces) {
            if (piece.kind === 'br') {
              items.push({ kind: 'br', start: piece.start, end: piece.end });
            } else {
              const span: TextSpan = {
                rStart: curR.start,
                rEnd: curR.end,
                tStart: piece.start,
                tEnd: piece.end,
                tTag: piece.tag,
                tEmpty: piece.empty,
                text: piece.text,
              };
              const seg: InternalSegment = {
                index: segments.length,
                kind: head ? 'split-part' : 'split',
                prefix: curP!.prefix,
                text: piece.text,
                runs: [span],
              };
              if (!head) head = seg;
              segments.push(seg);
              items.push({ kind: 't', index: seg.index, start: piece.start, end: piece.fullEnd });
            }
          }
          if (head) {
            head.splitMeta = {
              rStart: curR.start,
              rEnd: curR.end,
              ...(curR.rprStart >= 0 && curR.rprEnd > curR.rprStart ? { rpr: [curR.rprStart, curR.rprEnd] as [number, number] } : {}),
              items,
            };
          }
          curP!.lastSeg = null;
        } else {
          curP!.lastSeg = null;
        }
      } else {
        curP!.lastSeg = null;
      }

      if (curR.fldCharType === 'end' && fldDepth > 0) fldDepth--;
      curR = null;
      return;
    }

    if (inPpr) {
      if (inPprRpr) {
        if (!empty) pprRprDepth--;
        if (pprRprDepth === 0 && name === 'w:rPr') {
          const at = context();
          const end = pos(at) + at.data.length;
          const raw = xml.slice(pprRprStart, end);
          if (normalizeRpr(raw) !== null) curP!.pprRpr = { start: pprRprStart, end, raw };
          inPprRpr = false;
        }
      }
      if (!empty) pprDepth--;
      if (pprDepth === 0 && name === 'w:pPr') inPpr = false;
      return;
    }

    if (curP && name === 'w:p') {
      if (!curP.hasAnyContent && !curP.hasBlockedChild) {
        const at = context();
        const end = empty ? curP.start + curP.tag.length : pos(at);
        segments.push({
          index: segments.length,
          kind: 'empty-p',
          prefix: curP.prefix,
          text: '',
          runs: [],
          pMeta: { start: curP.start, end, tag: curP.tag, empty, pprRpr: curP.pprRpr },
        });
      }
      curP = null;
    }
  });

  parser.parse(xml);
  return segments;
}

async function loadDocx(bytes: Buffer) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const types = await zip.file('[Content_Types].xml')?.async('string');
    if (!types) throw new Error('missing content types');
    let part: string | undefined;
    const parser = new Parser();
    parser.ns({ 'http://schemas.openxmlformats.org/package/2006/content-types': 'ct' });
    parser.on('openTag', (name, attributes, decode) => {
      if (name !== 'ct:Override') return;
      const { ContentType, PartName } = attributes();
      if (ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml' && PartName) {
        part = decode(PartName).replace(/^\//, '');
      }
    });
    parser.parse(types);
    const xml = part && await zip.file(part)?.async('string');
    if (!part || !xml) throw new Error('missing Word main part');
    const segments = parseDocxBody(xml);
    return { zip, part, xml, segments };
  } catch {
    throw new HttpError(415, '无法编辑这个 DOCX 的正文');
  }
}

export const wordEditor: FileEditor = {
  async read(bytes) {
    const { part, segments } = await loadDocx(bytes);
    const publicSegments: DocxSegment[] = segments.map((s) => ({ index: s.index, text: s.text }));
    const marks = segments.map((s) => {
      if (s.kind === 'empty-p') {
        const m = s.pMeta!;
        return {
          kind: 'empty-p' as const,
          start: m.start,
          end: m.end,
          empty: m.empty,
          ...(m.pprRpr ? { rpr: [m.pprRpr.start, m.pprRpr.end] as [number, number] } : {}),
          ...(s.prefix !== 'w:' ? { prefix: s.prefix } : {}),
        };
      }
      if (s.kind === 'split') {
        const m = s.splitMeta!;
        return {
          kind: 'split' as const,
          rStart: m.rStart,
          rEnd: m.rEnd,
          ...(m.rpr ? { rpr: m.rpr } : {}),
          items: m.items,
          firstText: s.runs[0]!.text,
          ...(s.prefix !== 'w:' ? { prefix: s.prefix } : {}),
        };
      }
      if (s.kind === 'split-part') {
        return { kind: 'split-part' as const, firstText: s.runs[0]!.text };
      }
      const drops: number[] = [];
      for (let i = 1; i < s.runs.length; i++) drops.push(s.runs[i]!.rStart, s.runs[i]!.rEnd);
      return {
        kind: 'run' as const,
        rStart: s.runs[0]!.rStart,
        firstText: s.runs[0]!.text,
        ...(drops.length ? { drops } : {}),
        ...(s.prefix !== 'w:' ? { prefix: s.prefix } : {}),
      };
    });
    return { format: 'docx', part, segments: publicSegments, marks };
  },

  async apply(bytes, { text, segments: edits, cells }) {
    if (text !== undefined || cells !== undefined || edits === undefined) {
      throw new HttpError(400, '需要 DOCX 正文改动');
    }
    const { zip, part, xml, segments } = await loadDocx(bytes);
    const splices: { start: number; end: number; insert: string }[] = [];
    const seen = new Set<number>();
    for (const { index, text: next } of edits) {
      const seg = segments[index];
      if (!seg || seen.has(index) || /[\u0000-\u001F\uFFFE\uFFFF]/u.test(next) || /[\uD800-\uDFFF]/u.test(next)) {
        throw new HttpError(400, 'DOCX 正文片段或文字无效');
      }
      seen.add(index);
      if (next === seg.text) continue;
      if (seg.kind === 'empty-p') {
        const m = seg.pMeta!;
        const pfx = seg.prefix;
        const rprXml = m.pprRpr?.raw ?? '';
        const runXml = `<${pfx}r>${rprXml}<${pfx}t xml:space="preserve">${xmlEscape(next)}</${pfx}t></${pfx}r>`;
        if (m.empty) {
          splices.push({ start: m.start, end: m.end, insert: m.tag.replace(/\s*\/>$/, '>') + runXml + '</' + qualified(m.tag) + '>' });
        } else {
          splices.push({ start: m.end, end: m.end, insert: runXml });
        }
      } else {
        for (let i = 0; i < seg.runs.length; i++) {
          const r = seg.runs[i]!;
          const value = i === 0 ? next : '';
          const openT = r.tEmpty ? r.tTag.replace(/\s*\/>$/, '>') : r.tTag;
          const tagged = (/^\s|\s$/.test(value) ? preserveSpace(openT) : openT) + xmlEscape(value) + (r.tEmpty ? '</' + qualified(r.tTag) + '>' : '');
          splices.push({ start: r.tStart, end: r.tEnd, insert: tagged });
        }
      }
    }
    if (!splices.length) return bytes;
    splices.sort((a, b) => a.start - b.start);
    let content = '', cursor = 0;
    for (const s of splices) {
      content += xml.slice(cursor, s.start) + s.insert;
      cursor = s.end;
    }
    zip.file(part, content + xml.slice(cursor), { createFolders: false });
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  },
};
