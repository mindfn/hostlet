import { posix } from 'node:path';
import JSZip from 'jszip';
import { Parser } from 'saxen';
import { HttpError } from 'hostlet/sdk';
import type { FileEditor, XlsxCellValue } from 'hostlet/sdk';

const SS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const SS_STRICT = 'http://purl.oclc.org/ooxml/spreadsheetml/main';
const REL_OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_STRICT = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
const REL_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';

const BUILTIN_DATE_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
  71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
]);

export const XLSX_ROW_LIMIT = 2000;
const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;

type CellLock = 'formula' | 'date' | 'richText' | 'error' | 'complex';
type AnyLock = CellLock | 'merged' | 'protected';
interface GridRange { r1: number; c1: number; r2: number; c2: number }

const xmlEscape = (v: string) => v.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
const escapeXlsxString = (v: string) => v.indexOf('_x') < 0 ? v : v.replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_');
const unescapeXlsxString = (v: string) => v.indexOf('_x') < 0 ? v : v.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const localName = (name: string) => {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(i + 1) : name;
};

function isDateFormatCode(code?: string): boolean {
  if (!code) return false;
  const cleaned = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?!h\]|hh\]|m\]|mm\]|s\]|ss\])[^\]]*\]/gi, '')
    .replace(/_.|\*./g, '');
  return /(?:y{1,4}|d{1,4}|h{1,2}|s{1,2}|am\/pm|a\/p|m{1,5}|[年月日時时分秒])/i.test(cleaned);
}

function parseRef(ref: string): { row: number; col: number } | null {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (let i = 0; i < m[1]!.length; i++) col = col * 26 + (m[1]!.charCodeAt(i) - 64);
  const row = Number(m[2]);
  if (col < 1 || col > MAX_COL || row < 1 || row > MAX_ROW) return null;
  return { row, col };
}

function formatCol(col: number): string {
  let s = '';
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function formatRef(row: number, col: number): string {
  return formatCol(col) + row;
}

function parseRange(range: string): GridRange | null {
  const parts = range.split(':');
  const a = parseRef(parts[0] ?? '');
  const b = parts[1] ? parseRef(parts[1]) : a;
  if (!a || !b) return null;
  return { r1: Math.min(a.row, b.row), c1: Math.min(a.col, b.col), r2: Math.max(a.row, b.row), c2: Math.max(a.col, b.col) };
}

function inRanges(ranges: readonly GridRange[], row: number, col: number): boolean {
  for (const r of ranges) {
    if (row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2) return true;
  }
  return false;
}

function lineOffsets(xml: string): number[] {
  return [0, ...Array.from(xml.matchAll(/\r\n|\r|\n/g), (m) => m.index! + m[0].length)];
}

function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith('/')) return posix.normalize(target.slice(1));
  return posix.normalize(baseDir ? baseDir + '/' + target : target);
}

interface SheetEntry {
  index: number;
  name: string;
  path: string;
}

async function resolveWorkbookPaths(zip: JSZip) {
  let workbookPath = 'xl/workbook.xml';
  const rootRels = await zip.file('_rels/.rels')?.async('string');
  if (rootRels) {
    const p = new Parser();
    p.ns({ [REL_PKG]: 'rel' });
    p.on('openTag', (name, attrs, decode) => {
      if (localName(name) !== 'Relationship') return;
      const a = attrs();
      const type = decode(a.Type ?? '');
      if (type === REL_OFFICE + '/officeDocument' || type === REL_STRICT + '/officeDocument') {
        const target = decode(a.Target ?? '');
        if (target) workbookPath = resolveTarget('', target);
      }
    });
    p.parse(rootRels);
  }
  const wbDir = posix.dirname(workbookPath) === '.' ? '' : posix.dirname(workbookPath);
  const wbRelsPath = (wbDir ? wbDir + '/' : '') + '_rels/' + posix.basename(workbookPath) + '.rels';
  const wbXml = await zip.file(workbookPath)?.async('string');
  const relsXml = await zip.file(wbRelsPath)?.async('string');
  if (!wbXml || !relsXml) throw new Error('missing workbook or relationships');

  const relMap = new Map<string, string>();
  let stylesPath: string | undefined;
  let sharedStringsPath: string | undefined;
  const rp = new Parser();
  rp.ns({ [REL_PKG]: 'rel' });
  rp.on('openTag', (name, attrs, decode) => {
    if (localName(name) !== 'Relationship') return;
    const a = attrs();
    const id = decode(a.Id ?? '');
    const type = decode(a.Type ?? '');
    const target = decode(a.Target ?? '');
    if (!target) return;
    const resolved = resolveTarget(wbDir, target);
    if (type === REL_OFFICE + '/worksheet' || type === REL_STRICT + '/worksheet') relMap.set(id, resolved);
    else if (type === REL_OFFICE + '/styles' || type === REL_STRICT + '/styles') stylesPath = resolved;
    else if (type === REL_OFFICE + '/sharedStrings' || type === REL_STRICT + '/sharedStrings') sharedStringsPath = resolved;
  });
  rp.parse(relsXml);

  const sheets: SheetEntry[] = [];
  const wp = new Parser();
  wp.ns({ [SS_MAIN]: 's', [SS_STRICT]: 's', [REL_OFFICE]: 'r', [REL_STRICT]: 'r' });
  wp.on('openTag', (name, attrs, decode) => {
    if (localName(name) !== 'sheet') return;
    const a = attrs();
    const rid = decode(a['r:id'] ?? a.id ?? '');
    const path = relMap.get(rid);
    if (path) {
      sheets.push({ index: sheets.length, name: unescapeXlsxString(decode(a.name ?? '')), path });
    }
  });
  wp.parse(wbXml);
  if (!sheets.length) throw new Error('workbook has no worksheets');
  return { workbookPath, wbXml, sheets, stylesPath, sharedStringsPath };
}

interface StylesInfo {
  dateStyles: Set<number>;
  textStyles: Set<number>;
}

function parseStylesInfo(stylesXml?: string): StylesInfo {
  const dateStyles = new Set<number>();
  const textStyles = new Set<number>();
  if (!stylesXml) return { dateStyles, textStyles };
  const numFmts = new Map<number, string>();
  const baseFmt: { numFmtId?: number }[] = [];
  const cellXfs: { numFmtId?: number; xfId?: number }[] = [];
  let section: 'base' | 'cell' | null = null;
  const p = new Parser();
  p.ns({ [SS_MAIN]: 's', [SS_STRICT]: 's' });
  p.on('openTag', (name, attrs, decode) => {
    const local = localName(name);
    if (local === 'numFmt') {
      const a = attrs();
      if (a.numFmtId !== undefined) numFmts.set(Number(a.numFmtId), unescapeXlsxString(decode(a.formatCode ?? '')));
    } else if (local === 'cellStyleXfs') {
      section = 'base';
    } else if (local === 'cellXfs') {
      section = 'cell';
    } else if (local === 'xf' && section) {
      const a = attrs();
      const entry = {
        numFmtId: a.numFmtId !== undefined ? Number(a.numFmtId) : undefined,
        xfId: a.xfId !== undefined ? Number(a.xfId) : undefined,
      };
      if (section === 'base') baseFmt.push(entry);
      else cellXfs.push(entry);
    }
  });
  p.on('closeTag', (name) => {
    const local = localName(name);
    if (local === 'cellStyleXfs' || local === 'cellXfs') section = null;
  });
  p.parse(stylesXml);

  cellXfs.forEach((xf, idx) => {
    const fmtId = xf.numFmtId ?? (xf.xfId !== undefined ? baseFmt[xf.xfId]?.numFmtId : undefined);
    if (fmtId === undefined) return;
    if (fmtId === 49) textStyles.add(idx);
    if (BUILTIN_DATE_FMT_IDS.has(fmtId) || (fmtId >= 100 && isDateFormatCode(numFmts.get(fmtId)))) {
      dateStyles.add(idx);
    }
  });
  return { dateStyles, textStyles };
}

interface SharedStringItem {
  text: string;
  rich: boolean;
}

function parseSharedStringsInfo(ssXml?: string): SharedStringItem[] {
  if (!ssXml) return [];
  const items: SharedStringItem[] = [];
  let cur: { text: string; rich: boolean } | null = null;
  let inT = false;
  let inRph = false;
  const p = new Parser();
  p.ns({ [SS_MAIN]: 's', [SS_STRICT]: 's' });
  p.on('openTag', (name, _attrs, _decode, empty) => {
    const local = localName(name);
    if (local === 'si') {
      if (empty) items.push({ text: '', rich: false });
      else cur = { text: '', rich: false };
    } else if (cur) {
      if (local === 'r') cur.rich = true;
      else if (local === 'rPh') { cur.rich = true; if (!empty) inRph = true; }
      else if (local === 't' && !inRph && !empty) inT = true;
    }
  });
  p.on('text', (text, decode) => { if (cur && inT && !inRph) cur.text += decode(text); });
  p.on('cdata', (text) => { if (cur && inT && !inRph) cur.text += text; });
  p.on('closeTag', (name) => {
    const local = localName(name);
    if (local === 't') inT = false;
    else if (local === 'rPh') inRph = false;
    else if (local === 'si' && cur) {
      items.push({ text: unescapeXlsxString(cur.text), rich: cur.rich });
      cur = null;
    }
  });
  p.parse(ssXml);
  return items;
}

interface ParsedCell {
  ref: string;
  row: number;
  col: number;
  start: number;
  end: number;
  t?: string;
  s?: string;
  cm?: string;
  hasFormula: boolean;
  v?: string;
  isText?: string;
  isRich: boolean;
}

interface ParsedRow {
  rowNum: number;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
  empty: boolean;
  tag: string;
  cells: Map<number, ParsedCell>;
  cellOrder: ParsedCell[];
}

interface CellClassification {
  lock: AnyLock | null;
  type?: 's' | 'n' | 'b' | null;
  value?: string | number | boolean | null;
  textFormat?: boolean;
}

function parseWorksheet(xml: string, styles: StylesInfo, sharedStrings: SharedStringItem[]) {
  const offsets = lineOffsets(xml);
  const pos = ({ line, column }: { line: number; column: number }) => offsets[line]! + column;

  let sheetProtected = false;
  let hasFormulas = false;
  let dimension = null as { start: number; end: number; tag: string; range: GridRange | null } | null;
  let sheetData = null as { start: number; openEnd: number; closeStart: number; empty: boolean; tag: string; prefix: string } | null;

  const merges: string[] = [];
  const mergeRanges: GridRange[] = [];
  const formulaRangeRefs: string[] = [];
  const formulaRanges: GridRange[] = [];
  const rows = new Map<number, ParsedRow>();
  const rowOrder: ParsedRow[] = [];

  let curRow: ParsedRow | null = null;
  let curC: ParsedCell | null = null;
  let inV = false;
  let inIs = false;
  let inIsT = false;
  let inIsRph = false;
  let autoRowNum = 0;

  const p = new Parser();
  p.ns({ [SS_MAIN]: 's', [SS_STRICT]: 's' });
  p.on('openTag', (name, attrs, decode, empty, context) => {
    const local = localName(name);
    const at = context();
    const start = pos(at);

    if (local === 'dimension') {
      const a = attrs();
      const ref = decode(a.ref ?? '');
      dimension = { start, end: start + at.data.length, tag: at.data, range: parseRange(ref) };
      return;
    }
    if (local === 'sheetProtection') {
      const a = attrs();
      if (a.sheet === '1' || a.sheet === 'true') sheetProtected = true;
      return;
    }
    if (local === 'mergeCell') {
      const a = attrs();
      const ref = decode(a.ref ?? '');
      const rng = parseRange(ref);
      if (rng) { merges.push(ref); mergeRanges.push(rng); }
      return;
    }
    if (local === 'sheetData') {
      const q = /^<([^\s/>]+)/.exec(at.data)![1]!;
      const idx = q.indexOf(':');
      sheetData = {
        start,
        openEnd: start + at.data.length,
        closeStart: empty ? start + at.data.length : -1,
        empty,
        tag: at.data,
        prefix: idx >= 0 ? q.slice(0, idx + 1) : '',
      };
      return;
    }
    if (!sheetData) return;

    if (local === 'row') {
      const a = attrs();
      const rNum = a.r ? Number(a.r) : autoRowNum + 1;
      autoRowNum = rNum;
      curRow = {
        rowNum: rNum,
        start,
        openEnd: start + at.data.length,
        closeStart: empty ? start + at.data.length : -1,
        end: empty ? start + at.data.length : -1,
        empty,
        tag: at.data,
        cells: new Map(),
        cellOrder: [],
      };
      rows.set(rNum, curRow);
      rowOrder.push(curRow);
      return;
    }
    if (local === 'c' && curRow) {
      const a = attrs();
      const ref = decode(a.r ?? '');
      const rc = ref ? parseRef(ref) : null;
      const col = rc?.col ?? (curRow.cellOrder.length ? curRow.cellOrder.at(-1)!.col + 1 : 1);
      const row = rc?.row ?? curRow.rowNum;
      curC = {
        ref: ref || formatRef(row, col),
        row,
        col,
        start,
        end: empty ? start + at.data.length : -1,
        t: a.t !== undefined ? decode(a.t) : undefined,
        s: a.s !== undefined ? decode(a.s) : undefined,
        cm: a.cm !== undefined ? decode(a.cm) : undefined,
        hasFormula: false,
        isRich: false,
      };
      if (curC.t === 'str') hasFormulas = true;
      return;
    }
    if (curC) {
      if (local === 'f') {
        curC.hasFormula = true;
        hasFormulas = true;
        const a = attrs();
        const ref = decode(a.ref ?? '');
        if (ref) {
          const rng = parseRange(ref);
          if (rng) {
            formulaRangeRefs.push(ref);
            formulaRanges.push(rng);
          }
        }
      } else if (local === 'v') {
        curC.v = '';
        inV = !empty;
      } else if (local === 'is') {
        curC.isText = '';
        inIs = !empty;
      } else if (inIs && local === 'r') {
        curC.isRich = true;
      } else if (inIs && local === 'rPh') {
        curC.isRich = true;
        inIsRph = !empty;
      } else if (inIs && local === 't' && !inIsRph) {
        inIsT = !empty;
      }
    }
  });

  p.on('text', (text, decode) => {
    if (!curC) return;
    if (inV) curC.v = (curC.v ?? '') + decode(text);
    else if (inIs && inIsT && !inIsRph) curC.isText = (curC.isText ?? '') + decode(text);
  });
  p.on('cdata', (text) => {
    if (!curC) return;
    if (inV) curC.v = (curC.v ?? '') + text;
    else if (inIs && inIsT && !inIsRph) curC.isText = (curC.isText ?? '') + text;
  });

  p.on('closeTag', (name, _decode, empty, context) => {
    const local = localName(name);
    const at = context();
    const closeStart = pos(at);
    const end = empty ? closeStart : closeStart + at.data.length;

    if (curC) {
      if (local === 'v') { inV = false; return; }
      if (local === 't') { inIsT = false; return; }
      if (local === 'rPh') { inIsRph = false; return; }
      if (local === 'is') { inIs = false; return; }
      if (local === 'c') {
        if (!empty) curC.end = end;
        curRow!.cells.set(curC.col, curC);
        curRow!.cellOrder.push(curC);
        curC = null;
        return;
      }
    }
    if (curRow && local === 'row') {
      if (!empty) { curRow.closeStart = closeStart; curRow.end = end; }
      curRow = null;
      return;
    }
    if (sheetData && local === 'sheetData' && !empty) {
      sheetData.closeStart = closeStart;
    }
  });

  p.parse(xml);
  const parsedSheetData = sheetData as { start: number; openEnd: number; closeStart: number; empty: boolean; tag: string; prefix: string } | null;
  const parsedDimension = dimension as { start: number; end: number; tag: string; range: GridRange | null } | null;
  if (!parsedSheetData) throw new Error('missing sheetData');

  const classifyCell = (c: ParsedCell | undefined, row: number, col: number): CellClassification => {
    if (sheetProtected) return { lock: 'protected' };
    if (inRanges(mergeRanges, row, col)) return { lock: 'merged' };
    if (inRanges(formulaRanges, row, col)) return { lock: 'formula' };
    if (!c) return { lock: null, type: null, value: null, textFormat: false };
    const sIdx = c.s !== undefined ? Number(c.s) : undefined;
    if (c.hasFormula || c.t === 'str') return { lock: 'formula' };
    if (c.t === 'e') return { lock: 'error' };
    if (c.cm !== undefined) return { lock: 'complex' };
    if (c.t === 'd' || ((!c.t || c.t === 'n') && sIdx !== undefined && styles.dateStyles.has(sIdx))) return { lock: 'date' };
    const textFormat = sIdx !== undefined && styles.textStyles.has(sIdx);
    if (c.t === 's') {
      const si = c.v !== undefined ? sharedStrings[Number(c.v)] : undefined;
      if (!si) return { lock: 'complex' };
      if (si.rich) return { lock: 'richText' };
      return { lock: null, type: 's', value: si.text, textFormat };
    }
    if (c.t === 'inlineStr') {
      if (c.isRich) return { lock: 'richText' };
      return { lock: null, type: 's', value: unescapeXlsxString(c.isText ?? ''), textFormat };
    }
    if (c.t === 'b') {
      if (c.v !== '0' && c.v !== '1') return { lock: 'complex' };
      return { lock: null, type: 'b', value: c.v === '1', textFormat: false };
    }
    if (!c.t || c.t === 'n') {
      if (c.v === undefined || c.v === '') return { lock: null, type: null, value: null, textFormat };
      const num = Number(c.v);
      if (!Number.isFinite(num)) return { lock: 'complex' };
      return { lock: null, type: 'n', value: num, textFormat };
    }
    return { lock: 'complex' };
  };

  return { sheetProtected, hasFormulas, dimension: parsedDimension, sheetData: parsedSheetData, merges, mergeRanges, formulaRangeRefs, formulaRanges, rows, rowOrder, classifyCell };
}

function renderCellXml(ref: string, sAttr: string | undefined, value: XlsxCellValue, pfx: string): string {
  const s = sAttr !== undefined ? ` s="${sAttr}"` : '';
  if (value === null || value === '') {
    return sAttr !== undefined ? `<${pfx}c r="${ref}"${s}/>` : '';
  }
  if (typeof value === 'number') {
    return `<${pfx}c r="${ref}"${s}><${pfx}v>${String(value)}</${pfx}v></${pfx}c>`;
  }
  if (typeof value === 'boolean') {
    return `<${pfx}c r="${ref}"${s} t="b"><${pfx}v>${value ? '1' : '0'}</${pfx}v></${pfx}c>`;
  }
  const encoded = xmlEscape(escapeXlsxString(value));
  const space = /^\s|\s$|[\r\n\t]/.test(value) ? ' xml:space="preserve"' : '';
  return `<${pfx}c r="${ref}"${s} t="inlineStr"><${pfx}is><${pfx}t${space}>${encoded}</${pfx}t></${pfx}is></${pfx}c>`;
}

function updateCalcPr(wbXml: string): string {
  if (/<(?:\w+:)?calcPr\b[^>]*\bfullCalcOnLoad=["']1["']/.test(wbXml)) return wbXml;
  if (/<(?:\w+:)?calcPr\b[^>]*\bfullCalcOnLoad=["'][^"']*["']/.test(wbXml)) {
    return wbXml.replace(/(<(?:\w+:)?calcPr\b[^>]*\bfullCalcOnLoad=)["'][^"']*["']/, '$1"1"');
  }
  if (/<(?:\w+:)?calcPr\b/.test(wbXml)) {
    return wbXml.replace(/(<(?:\w+:)?calcPr\b[^>]*?)(\/?>)/, '$1 fullCalcOnLoad="1"$2');
  }
  return wbXml.replace(/<\/((?:\w+:)?workbook)>/, '<calcPr fullCalcOnLoad="1"/></$1>');
}

async function loadWorkbook(bytes: Buffer) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const wb = await resolveWorkbookPaths(zip);
    const styles = parseStylesInfo(wb.stylesPath ? await zip.file(wb.stylesPath)?.async('string') : undefined);
    const sharedStrings = parseSharedStringsInfo(wb.sharedStringsPath ? await zip.file(wb.sharedStringsPath)?.async('string') : undefined);
    return { zip, ...wb, styles, sharedStrings };
  } catch {
    throw new HttpError(415, '无法编辑这个 XLSX 文件');
  }
}

export const xlsxEditor: FileEditor = {
  async read(bytes, options) {
    const { zip, sheets, styles, sharedStrings } = await loadWorkbook(bytes);
    const sheetIndex = options?.sheet ?? 0;
    if (!Number.isInteger(sheetIndex) || sheetIndex < 0 || sheetIndex >= sheets.length) {
      throw new HttpError(400, '工作表序号无效');
    }
    const target = sheets[sheetIndex]!;
    const xml = await zip.file(target.path)?.async('string');
    if (!xml) throw new HttpError(415, '无法编辑这个 XLSX 文件');
    let ws;
    try {
      ws = parseWorksheet(xml, styles, sharedStrings);
    } catch {
      throw new HttpError(415, '无法编辑这个 XLSX 文件');
    }
    const locked: Record<string, CellLock> = {};
    const textFormatRefs: string[] = [];
    const rawValues: Record<string, string | number | boolean> = {};
    let maxRow = 0;
    for (const row of ws.rowOrder) {
      if (row.rowNum > maxRow) maxRow = row.rowNum;
      if (row.rowNum > XLSX_ROW_LIMIT) continue;
      for (const c of row.cellOrder) {
        const info = ws.classifyCell(c, row.rowNum, c.col);
        if (info.lock) {
          if (info.lock !== 'merged' && info.lock !== 'protected' && !(info.lock === 'formula' && inRanges(ws.formulaRanges, row.rowNum, c.col))) {
            locked[c.ref] = info.lock;
          }
        } else {
          if (info.textFormat) textFormatRefs.push(c.ref);
          if (info.value !== null && info.value !== undefined) rawValues[c.ref] = info.value;
        }
      }
    }
    return {
      format: 'xlsx',
      sheetCount: sheets.length,
      sheet: {
        index: target.index,
        name: target.name,
        protected: ws.sheetProtected,
        hasFormulas: ws.hasFormulas,
        truncated: maxRow > XLSX_ROW_LIMIT,
        rowLimit: XLSX_ROW_LIMIT,
        merges: ws.merges,
        formulaRanges: ws.formulaRangeRefs,
        locked,
        textFormatRefs,
        rawValues,
      },
    };
  },

  async apply(bytes, { text, segments, cells }) {
    if (text !== undefined || segments !== undefined || cells === undefined) {
      throw new HttpError(400, '需要 XLSX 单元格改动');
    }
    const { zip, workbookPath, wbXml, sheets, styles, sharedStrings } = await loadWorkbook(bytes);
    const bySheet = new Map<number, { ref: string; row: number; col: number; value: XlsxCellValue }[]>();
    const seen = new Set<string>();
    for (const item of cells) {
      if (!Number.isInteger(item.sheet) || item.sheet < 0 || item.sheet >= sheets.length) {
        throw new HttpError(400, '工作表序号无效');
      }
      const rc = parseRef(item.ref);
      if (!rc) throw new HttpError(400, `单元格坐标无效：${item.ref}`);
      const key = `${item.sheet}:${item.ref}`;
      if (seen.has(key)) throw new HttpError(400, `重复修改单元格：${item.ref}`);
      seen.add(key);
      const v = item.value;
      if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new HttpError(400, `单元格值类型无效：${item.ref}`);
      }
      if (typeof v === 'number' && !Number.isFinite(v)) throw new HttpError(400, `单元格数值无效：${item.ref}`);
      if (typeof v === 'string' && (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(v) || /[\uD800-\uDFFF]/u.test(v))) {
        throw new HttpError(400, `单元格包含非法字符：${item.ref}`);
      }
      const bucket = bySheet.get(item.sheet) ?? [];
      bucket.push({ ref: item.ref, row: rc.row, col: rc.col, value: v });
      bySheet.set(item.sheet, bucket);
    }

    let anyChanged = false;
    let anySheetHasFormulas = false;
    const parsedTargetSheets = new Map<number, { path: string; xml: string; ws: ReturnType<typeof parseWorksheet> }>();

    for (const sheet of sheets) {
      const xml = await zip.file(sheet.path)?.async('string');
      if (!xml) continue;
      if (bySheet.has(sheet.index)) {
        let ws;
        try { ws = parseWorksheet(xml, styles, sharedStrings); }
        catch { throw new HttpError(415, '无法编辑这个 XLSX 文件'); }
        if (ws.hasFormulas) anySheetHasFormulas = true;
        parsedTargetSheets.set(sheet.index, { path: sheet.path, xml, ws });
      } else if (!anySheetHasFormulas && /<(?:\w+:)?f[\s>]|\bt=["']str["']/.test(xml)) {
        anySheetHasFormulas = true;
      }
    }

    for (const [sheetIdx, edits] of bySheet) {
      const loaded = parsedTargetSheets.get(sheetIdx);
      if (!loaded) throw new HttpError(415, '无法编辑这个 XLSX 文件');
      const { path, xml, ws } = loaded;
      const pfx = ws.sheetData.prefix;
      const splices: { start: number; end: number; insert: string; order?: number }[] = [];
      const existingRowInserts = new Map<number, typeof edits>();
      const newRowBuckets = new Map<number, typeof edits>();
      const dimRange = ws.dimension?.range ? { ...ws.dimension.range } : null;
      let dimChanged = false;

      for (const edit of edits) {
        const existingRow = ws.rows.get(edit.row);
        const existingCell = existingRow?.cells.get(edit.col);
        const info = ws.classifyCell(existingCell, edit.row, edit.col);
        if (info.lock) {
          throw new HttpError(400, `单元格 ${edit.ref} 为只读（${info.lock}）`);
        }
        const nextVal = edit.value === '' ? null : edit.value;
        if (existingCell && info.value === nextVal && (nextVal === null || typeof nextVal === typeof info.value)) continue;
        if (!existingCell && nextVal === null) continue;

        anyChanged = true;
        if (dimRange && nextVal !== null) {
          if (edit.row < dimRange.r1) { dimRange.r1 = edit.row; dimChanged = true; }
          if (edit.row > dimRange.r2) { dimRange.r2 = edit.row; dimChanged = true; }
          if (edit.col < dimRange.c1) { dimRange.c1 = edit.col; dimChanged = true; }
          if (edit.col > dimRange.c2) { dimRange.c2 = edit.col; dimChanged = true; }
        }

        if (existingCell) {
          splices.push({ start: existingCell.start, end: existingCell.end, insert: renderCellXml(edit.ref, existingCell.s, nextVal, pfx) });
        } else if (existingRow) {
          const list = existingRowInserts.get(edit.row) ?? [];
          list.push({ ...edit, value: nextVal });
          existingRowInserts.set(edit.row, list);
        } else {
          const list = newRowBuckets.get(edit.row) ?? [];
          list.push({ ...edit, value: nextVal });
          newRowBuckets.set(edit.row, list);
        }
      }

      for (const [rowNum, rowEdits] of existingRowInserts) {
        const rowObj = ws.rows.get(rowNum)!;
        rowEdits.sort((a, b) => a.col - b.col);
        if (rowObj.empty) {
          const inner = rowEdits.map((e) => renderCellXml(e.ref, undefined, e.value, pfx)).join('');
          splices.push({ start: rowObj.start, end: rowObj.end, insert: rowObj.tag.replace(/\s*\/>$/, '>') + inner + `</${pfx}row>` });
        } else {
          for (const e of rowEdits) {
            const nextExisting = rowObj.cellOrder.find((c) => c.col > e.col);
            const at = nextExisting ? nextExisting.start : rowObj.closeStart;
            splices.push({ start: at, end: at, insert: renderCellXml(e.ref, undefined, e.value, pfx), order: e.col });
          }
        }
      }

      if (newRowBuckets.size) {
        const sortedRows = [...newRowBuckets.entries()].sort(([a], [b]) => a - b);
        if (ws.sheetData.empty) {
          const inner = sortedRows.map(([rNum, rowEdits]) => {
            rowEdits.sort((a, b) => a.col - b.col);
            return `<${pfx}row r="${rNum}">` + rowEdits.map((e) => renderCellXml(e.ref, undefined, e.value, pfx)).join('') + `</${pfx}row>`;
          }).join('');
          splices.push({ start: ws.sheetData.start, end: ws.sheetData.openEnd, insert: ws.sheetData.tag.replace(/\s*\/>$/, '>') + inner + `</${pfx}sheetData>` });
        } else {
          for (const [rNum, rowEdits] of sortedRows) {
            rowEdits.sort((a, b) => a.col - b.col);
            const rowXml = `<${pfx}row r="${rNum}">` + rowEdits.map((e) => renderCellXml(e.ref, undefined, e.value, pfx)).join('') + `</${pfx}row>`;
            const nextRow = ws.rowOrder.find((r) => r.rowNum > rNum);
            const at = nextRow ? nextRow.start : ws.sheetData.closeStart;
            splices.push({ start: at, end: at, insert: rowXml, order: rNum });
          }
        }
      }

      if (dimChanged && ws.dimension && dimRange) {
        const newRef = `${formatRef(dimRange.r1, dimRange.c1)}:${formatRef(dimRange.r2, dimRange.c2)}`;
        splices.push({
          start: ws.dimension.start,
          end: ws.dimension.end,
          insert: ws.dimension.tag.replace(/\bref=(["'])[^"']*\1/, `ref="${newRef}"`),
        });
      }

      if (splices.length) {
        splices.sort((a, b) => a.start - b.start || a.end - b.end || (a.order ?? 0) - (b.order ?? 0));
        let out = '', cursor = 0;
        for (const sp of splices) {
          out += xml.slice(cursor, sp.start) + sp.insert;
          cursor = sp.end;
        }
        zip.file(path, out + xml.slice(cursor), { createFolders: false });
      }
    }

    if (!anyChanged) return bytes;
    if (anySheetHasFormulas) {
      zip.file(workbookPath, updateCalcPr(wbXml), { createFolders: false });
    }
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  },
};
