import { posix } from 'node:path';
import JSZip from 'jszip';
import { Parser } from 'saxen';
import { HttpError } from 'hostlet/sdk';
import type { DocxSegment, FileEditor } from 'hostlet/sdk';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const REL_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL_OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_STRICT = 'http://purl.oclc.org/ooxml/officeDocument/relationships';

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

function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith('/')) return posix.normalize(target.slice(1));
  return posix.normalize(baseDir ? baseDir + '/' + target : target);
}

interface VisibilityFlags {
  vanish?: boolean;
  webHidden?: boolean;
  blocked?: boolean;
}

function parseBoolFlag(rawTag: string): boolean {
  const m = /\b(?:\w+:)?val\s*=\s*(["'])([^"']*)\1/.exec(rawTag);
  if (!m) return true;
  const val = m[2]!.toLowerCase();
  return val !== '0' && val !== 'false' && val !== 'off';
}

function inspectRprVisibility(raw: string): VisibilityFlags {
  if (!raw) return {};
  const flags: VisibilityFlags = {};
  if (/<(?:\w+:)?(?:rPrChange|del|ins)\b/.test(raw)) flags.blocked = true;
  const vanishTags = [...raw.matchAll(/<(?:\w+:)?vanish\b[^>]*>/g)];
  if (vanishTags.length > 1) flags.blocked = true;
  else if (vanishTags.length === 1) flags.vanish = parseBoolFlag(vanishTags[0]![0]);
  const specVanishTags = [...raw.matchAll(/<(?:\w+:)?specVanish\b[^>]*>/g)];
  if (specVanishTags.some((m) => parseBoolFlag(m[0]))) flags.blocked = true;
  const webHiddenTags = [...raw.matchAll(/<(?:\w+:)?webHidden\b[^>]*>/g)];
  if (webHiddenTags.length > 1) flags.blocked = true;
  else if (webHiddenTags.length === 1) flags.webHidden = parseBoolFlag(webHiddenTags[0]![0]);
  return flags;
}

interface StyleEntry {
  id: string;
  type: string;
  basedOn?: string;
  isDefault: boolean;
  flags: VisibilityFlags;
}

interface StyleVisibilityResolver {
  readonly hasStylesPart: boolean;
  readonly broken: boolean;
  isRunHidden(inTable: boolean, tblStyleId: string | undefined, pStyleId: string | undefined, rStyleId: string | undefined, directRprRaw: string): boolean;
  isParagraphStyleIndeterminate(pStyleId: string | undefined): boolean;
}

function parseStylesVisibility(stylesXml: string | null, broken: boolean): StyleVisibilityResolver {
  const hasStylesPart = stylesXml !== null;
  if (broken || stylesXml === null) {
    return {
      hasStylesPart,
      broken,
      isParagraphStyleIndeterminate(pStyleId) {
        return broken || (!hasStylesPart && !!pStyleId);
      },
      isRunHidden(_inTable, tblStyleId, pStyleId, rStyleId, directRprRaw) {
        if (broken) return true;
        if (!hasStylesPart && (tblStyleId || pStyleId || rStyleId)) return true;
        const direct = inspectRprVisibility(directRprRaw);
        return !!(direct.blocked || direct.vanish || direct.webHidden);
      },
    };
  }

  const offsets = lineOffsets(stylesXml);
  const pos = ({ line, column }: { line: number; column: number }) => offsets[line]! + column;
  const parser = new Parser();
  parser.ns({ [WORD]: 'w', [STRICT_WORD]: 'w' });

  let defaults: VisibilityFlags = {};
  const styles = new Map<string, StyleEntry>();
  let defaultParagraphStyleId: string | undefined;
  let defaultCharStyleId: string | undefined;
  let defaultTableStyleId: string | undefined;

  let inDocDefaults = false;
  let inRprDefault = false;
  let curStyle: StyleEntry | null = null;
  let inStylePpr = false;
  let stylePprDepth = 0;
  let inStyleRpr = false;
  let rprDepth = 0;
  let rprStart = -1;
  let inTblStylePr = false;

  // Style-level flags are monotonically sticky: per WordprocessingML toggle rules,
  // w:vanish w:val="0" inside a derived or higher-layer style does NOT clear an inherited
  // hidden state; only direct run formatting (<w:r><w:rPr><w:vanish w:val="0"/>) can unhide.
  const mergeStyleFlags = (target: VisibilityFlags, next: VisibilityFlags) => {
    if (next.blocked) target.blocked = true;
    if (next.vanish) target.vanish = true;
    if (next.webHidden) target.webHidden = true;
  };

  parser.on('openTag', (name, attrs, decode, empty, context) => {
    if (inStyleRpr) {
      if (!empty) rprDepth++;
      return;
    }
    if (name === 'w:docDefaults') { if (!empty) inDocDefaults = true; return; }
    if (inDocDefaults && name === 'w:rPrDefault') { if (!empty) inRprDefault = true; return; }
    if (inRprDefault && name === 'w:rPr') {
      const at = context();
      rprStart = pos(at);
      if (empty) mergeStyleFlags(defaults, inspectRprVisibility(at.data));
      else { inStyleRpr = true; rprDepth = 1; }
      return;
    }
    if (name === 'w:style') {
      const a = attrs();
      const id = decode(a['w:styleId'] ?? a.styleId ?? '');
      const type = decode(a['w:type'] ?? a.type ?? '');
      const isDefault = parseBoolFlag(`<x val="${decode(a['w:default'] ?? a.default ?? '0')}"/>`);
      if (id) {
        curStyle = { id, type, isDefault, flags: {} };
        styles.set(id, curStyle);
        if (isDefault) {
          if (type === 'paragraph' && !defaultParagraphStyleId) defaultParagraphStyleId = id;
          else if (type === 'character' && !defaultCharStyleId) defaultCharStyleId = id;
          else if (type === 'table' && !defaultTableStyleId) defaultTableStyleId = id;
        }
      }
      return;
    }
    if (!curStyle) return;
    // Skip <w:style><w:pPr> (paragraph-mark properties do not apply to text runs).
    if (inStylePpr) {
      if (!empty) stylePprDepth++;
      return;
    }
    if (name === 'w:pPr') {
      if (!empty) { inStylePpr = true; stylePprDepth = 1; }
      return;
    }
    if (name === 'w:basedOn') {
      const a = attrs();
      const val = decode(a['w:val'] ?? a.val ?? '');
      if (val) curStyle.basedOn = val;
      return;
    }
    if (name === 'w:tblStylePr') {
      if (!empty) inTblStylePr = true;
      return;
    }
    if (name === 'w:rPr') {
      const at = context();
      rprStart = pos(at);
      if (empty) {
        const f = inspectRprVisibility(at.data);
        if (inTblStylePr) {
          if (f.blocked || f.vanish || f.webHidden) curStyle.flags.blocked = true;
        } else {
          mergeStyleFlags(curStyle.flags, f);
        }
      } else {
        inStyleRpr = true;
        rprDepth = 1;
      }
    }
  });

  parser.on('closeTag', (name, _decode, empty, context) => {
    if (inStylePpr) {
      if (!empty) stylePprDepth--;
      if (stylePprDepth === 0 && name === 'w:pPr') inStylePpr = false;
      return;
    }
    if (inStyleRpr) {
      if (!empty) rprDepth--;
      if (rprDepth === 0 && name === 'w:rPr') {
        const at = context();
        const raw = stylesXml.slice(rprStart, pos(at) + at.data.length);
        const f = inspectRprVisibility(raw);
        if (inRprDefault) {
          mergeStyleFlags(defaults, f);
        } else if (curStyle) {
          if (inTblStylePr) {
            if (f.blocked || f.vanish || f.webHidden) curStyle.flags.blocked = true;
          } else {
            mergeStyleFlags(curStyle.flags, f);
          }
        }
        inStyleRpr = false;
      }
      return;
    }
    if (name === 'w:tblStylePr') { inTblStylePr = false; return; }
    if (name === 'w:style') { curStyle = null; inTblStylePr = false; inStylePpr = false; stylePprDepth = 0; return; }
    if (name === 'w:rPrDefault') { inRprDefault = false; return; }
    if (name === 'w:docDefaults') { inDocDefaults = false; inRprDefault = false; }
  });

  try {
    parser.parse(stylesXml);
  } catch {
    return parseStylesVisibility(null, true);
  }

  // Memoized style chain resolution with cycle detection.
  const resolvedCache = new Map<string, VisibilityFlags>();
  const resolveStyle = (styleId: string | undefined): VisibilityFlags => {
    if (!styleId) return {};
    const cached = resolvedCache.get(styleId);
    if (cached) return cached;
    const chain: StyleEntry[] = [];
    const seen = new Set<string>();
    let curId: string | undefined = styleId;
    while (curId) {
      if (seen.has(curId)) {
        const cyclic: VisibilityFlags = { blocked: true };
        resolvedCache.set(styleId, cyclic);
        return cyclic;
      }
      seen.add(curId);
      const entry = styles.get(curId);
      if (!entry) break;
      chain.push(entry);
      curId = entry.basedOn;
    }
    const merged: VisibilityFlags = {};
    for (let i = chain.length - 1; i >= 0; i--) mergeStyleFlags(merged, chain[i]!.flags);
    resolvedCache.set(styleId, merged);
    return merged;
  };

  return {
    hasStylesPart: true,
    broken: false,
    isParagraphStyleIndeterminate(pStyleId) {
      const effectiveP = pStyleId ?? defaultParagraphStyleId;
      return !!resolveStyle(effectiveP).blocked;
    },
    isRunHidden(inTable, tblStyleId, pStyleId, rStyleId, directRprRaw) {
      const inherited: VisibilityFlags = {};
      mergeStyleFlags(inherited, defaults);
      if (inTable) {
        const effectiveTbl = tblStyleId ?? defaultTableStyleId;
        if (effectiveTbl) mergeStyleFlags(inherited, resolveStyle(effectiveTbl));
      }
      mergeStyleFlags(inherited, resolveStyle(pStyleId ?? defaultParagraphStyleId));
      const effectiveChar = rStyleId ?? defaultCharStyleId;
      if (effectiveChar) mergeStyleFlags(inherited, resolveStyle(effectiveChar));

      const direct = inspectRprVisibility(directRprRaw);
      const blocked = !!(inherited.blocked || direct.blocked);
      const vanish = direct.vanish !== undefined ? direct.vanish : !!inherited.vanish;
      const webHidden = direct.webHidden !== undefined ? direct.webHidden : !!inherited.webHidden;
      return blocked || vanish || webHidden;
    },
  };
}

/**
 * Normalize <w:rPr> for run-merge equivalence while strictly preserving w:rFonts/@w:hint and w:lang
 * so Word font-slot selection and language metadata remain lossless.
 */
function normalizeRpr(raw: string): string {
  if (!raw) return '';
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
  pStyleId?: string;
  hasAnyContent: boolean;
  hasBlockedChild: boolean;
  pprRpr?: { start: number; end: number; raw: string };
  pprRStyleId?: string;
  pprRprHidden?: boolean;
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
  rStyleId?: string;
  pieces: RunPiece[];
  tCount: number;
  brCount: number;
  fldCharType: string | null;
  hasInstrText: boolean;
  hasNonText: boolean;
}

function parseDocxBody(xml: string, styles: StyleVisibilityResolver) {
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
  let inTblPr = false;
  const tblStyleStack: (string | undefined)[] = [];

  let curP: ActiveParagraph | null = null;
  let curR: ActiveRun | null = null;
  let curT: { start: number; tag: string; empty: boolean; text: string } | null = null;

  const segments: InternalSegment[] = [];

  parser.on('openTag', (name, attrs, decode, empty, context) => {
    if (name === 'w:body') { inBody = true; return; }
    if (!inBody) return;

    if (BLOCKED_CONTAINERS.has(name)) {
      blockedDepth++;
      if (curP) { curP.hasAnyContent = true; curP.hasBlockedChild = true; curP.lastSeg = null; }
      return;
    }
    if (blockedDepth > 0) return;

    if (name === 'w:tbl') {
      if (!empty) tblStyleStack.push(undefined);
      return;
    }
    if (!curP && tblStyleStack.length) {
      if (name === 'w:tblPr') { if (!empty) inTblPr = true; return; }
      if (inTblPr && name === 'w:tblStyle') {
        const a = attrs();
        const val = decode(a['w:val'] ?? a.val ?? '');
        if (val) tblStyleStack[tblStyleStack.length - 1] = val;
        return;
      }
    }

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
        if (!inPprRpr && name === 'w:pStyle') {
          const a = attrs();
          const val = decode(a['w:val'] ?? a.val ?? '');
          if (val) curP.pStyleId = val;
        } else if (!inPprRpr && name === 'w:rPr') {
          const at = context();
          pprRprStart = pos(at);
          if (empty) {
            const raw = at.data;
            const flags = inspectRprVisibility(raw);
            if (flags.blocked || flags.vanish || flags.webHidden) {
              curP.pprRprHidden = true;
            } else {
              curP.pprRpr = { start: pprRprStart, end: pprRprStart + raw.length, raw };
            }
          } else {
            inPprRpr = true;
            pprRprDepth = 1;
          }
        } else if (inPprRpr) {
          if (name === 'w:rStyle') {
            const a = attrs();
            const val = decode(a['w:val'] ?? a.val ?? '');
            if (val) curP.pprRStyleId = val;
          }
          if (!empty) pprRprDepth++;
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
      if (name === 'w:rStyle') {
        const a = attrs();
        const val = decode(a['w:val'] ?? a.val ?? '');
        if (val) curR.rStyleId = val;
      }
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

    if (!curP && name === 'w:tblPr') { inTblPr = false; return; }
    if (name === 'w:tbl') { if (!empty) tblStyleStack.pop(); return; }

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
      const inTable = tblStyleStack.length > 0;
      const tblStyleId = tblStyleStack.at(-1);
      const hidden = curP!.hasBlockedChild || styles.isParagraphStyleIndeterminate(curP!.pStyleId) ||
        styles.isRunHidden(inTable, tblStyleId, curP!.pStyleId, curR.rStyleId, curR.rprRaw);

      if (curR.tCount > 0 && !inField && !curR.hasNonText && !hidden) {
        const rprSig = normalizeRpr(curR.rprRaw);
        if (curR.brCount === 0 && curR.tCount === 1 && curR.pieces.length === 1 && curR.pieces[0]!.kind === 't') {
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
          const flags = inspectRprVisibility(raw);
          if (flags.blocked || flags.vanish || flags.webHidden) {
            curP!.pprRprHidden = true;
          } else {
            curP!.pprRpr = { start: pprRprStart, end, raw };
          }
          inPprRpr = false;
        }
      }
      if (!empty) pprDepth--;
      if (pprDepth === 0 && name === 'w:pPr') inPpr = false;
      return;
    }

    if (curP && name === 'w:p') {
      const inTable = tblStyleStack.length > 0;
      const tblStyleId = tblStyleStack.at(-1);
      const pHidden = curP.hasBlockedChild || curP.pprRprHidden || styles.isParagraphStyleIndeterminate(curP.pStyleId) ||
        styles.isRunHidden(inTable, tblStyleId, curP.pStyleId, curP.pprRStyleId, curP.pprRpr?.raw ?? '');
      if (!curP.hasAnyContent && !pHidden) {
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

async function resolveStyles(zip: JSZip, docPart: string, contentTypeStylesPart?: string): Promise<StyleVisibilityResolver> {
  const docDir = posix.dirname(docPart) === '.' ? '' : posix.dirname(docPart);
  const relsPath = (docDir ? docDir + '/' : '') + '_rels/' + posix.basename(docPart) + '.rels';
  let stylesPath: string | undefined;
  const relsXml = await zip.file(relsPath)?.async('string');
  if (relsXml) {
    const p = new Parser();
    p.ns({ [REL_PKG]: 'rel' });
    p.on('openTag', (name, attrs, decode) => {
      const local = name.includes(':') ? name.split(':')[1] : name;
      if (local !== 'Relationship') return;
      const a = attrs();
      const type = decode(a.Type ?? '');
      if (type === REL_OFFICE + '/styles' || type === REL_STRICT + '/styles') {
        const target = decode(a.Target ?? '');
        if (target) stylesPath = resolveTarget(docDir, target);
      }
    });
    try { p.parse(relsXml); }
    catch { return parseStylesVisibility(null, true); }
  }
  stylesPath ??= contentTypeStylesPart;
  if (!stylesPath) {
    const fallback = zip.file('word/styles.xml');
    if (!fallback) return parseStylesVisibility(null, false);
    return parseStylesVisibility(await fallback.async('string'), false);
  }
  const stylesFile = zip.file(stylesPath);
  if (!stylesFile) return parseStylesVisibility(null, true);
  return parseStylesVisibility(await stylesFile.async('string'), false);
}

async function loadDocx(bytes: Buffer) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const types = await zip.file('[Content_Types].xml')?.async('string');
    if (!types) throw new Error('missing content types');
    let part: string | undefined;
    let stylesPart: string | undefined;
    const parser = new Parser();
    parser.ns({ 'http://schemas.openxmlformats.org/package/2006/content-types': 'ct' });
    parser.on('openTag', (name, attributes, decode) => {
      if (name !== 'ct:Override') return;
      const { ContentType, PartName } = attributes();
      if (!PartName) return;
      if (ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') {
        part = decode(PartName).replace(/^\//, '');
      } else if (ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml') {
        stylesPart = decode(PartName).replace(/^\//, '');
      }
    });
    parser.parse(types);
    const xml = part && await zip.file(part)?.async('string');
    if (!part || !xml) throw new Error('missing Word main part');
    const styles = await resolveStyles(zip, part, stylesPart);
    const segments = parseDocxBody(xml, styles);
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
