import type { Readable } from 'node:stream';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import JSZip from 'jszip';
import YAML from 'yaml';
import { array, HANDLED, HttpError, newId, object, removePathSync, renamePathSync, sendUserFile } from 'hostlet/sdk';
import type { ConsoleFragment, Ctx, Home } from 'hostlet/sdk';

const PDL_BASE_VERSION = 5;
const PDL_LIMIT = { depth: 256, nodes: 65536 };
const THEMES_MAX_BYTES = 2 * 1024 * 1024;
const PACK_MAX_BYTES = 20 * 1024 * 1024;
const PACK_MAX_FILES = 256;
const PACK_BASE = 'default';
const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const LAYER_DERIVED = new Set(['bg-hover', 'bg-selected', 'bg-field', 'bg-code', 'line', 'line-strong']);
const STYLE_ALLOWED: Record<string, readonly string[]> = {
  font: ['bundled', 'system'],
  readSize: ['14', '15', '16', '17', '18'],
  uiScale: ['0.93', '1', '1.07'],
  radius: ['tight', 'normal', 'round'],
  motion: ['system', 'reduce', 'normal'],
};
const STYLE_DEFAULT: Record<string, string> = {
  font: 'bundled',
  readSize: '15',
  uiScale: '1',
  radius: 'normal',
  motion: 'system',
};

type JsonRecord = Record<string, unknown>;

interface CustomTheme {
  id: string;
  name: string;
  skin: string;
  palette: string;
  theme?: string;
  from?: string;
  full: JsonRecord;
  base: JsonRecord;
}

interface ThemesState {
  active: string;
  customs: CustomTheme[];
}

interface ThemePackMeta {
  id: string;
  name: string;
  version: string;
  contractVersion: string;
  builtin: boolean;
}

interface LoadedThemePack extends ThemePackMeta {
  uses: string[];
  components: Record<string, { css: string[]; js: string[] }>;
  assets: Record<string, JsonRecord>;
  i18n: Record<string, JsonRecord>;
  pdl: JsonRecord;
}

type EntryOp =
  | { op: 'move'; id: string; toSlot: string; after?: string | null }
  | { op: 'open'; id: string; target: string | null }
  | { op: 'hide'; id: string; hidden: boolean };

const isRecord = (v: unknown): v is JsonRecord => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function pdlLimitWhy(value: unknown): string {
  let nodes = 0;
  let maxDepth = 0;
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object') return;
    if (depth > maxDepth) maxDepth = depth;
    if (maxDepth > PDL_LIMIT.depth || nodes > PDL_LIMIT.nodes) return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth);
      return;
    }
    nodes += 1;
    if ((v as JsonRecord).type === 'frame') return;
    for (const val of Object.values(v)) walk(val, depth + 1);
  };
  walk(value, 0);
  return maxDepth > PDL_LIMIT.depth ? 'depth' : nodes > PDL_LIMIT.nodes ? 'nodes' : '';
}

function assertValidPdlDoc(doc: unknown, label = '主题文档'): void {
  if (!isRecord(doc)) throw new HttpError(400, `${label}必须是对象`);
  if ('place' in doc && doc.place) throw new HttpError(400, `${label}包含已废弃的 place 格式`);
  const why = pdlLimitWhy(doc);
  if (why === 'depth') throw new HttpError(400, `${label}嵌套层数超过上限（${PDL_LIMIT.depth}）`);
  if (why === 'nodes') throw new HttpError(400, `${label}节点总数超过上限（${PDL_LIMIT.nodes}）`);
}

function validateThemesState(input: unknown): ThemesState {
  if (!isRecord(input)) throw new HttpError(400, '主题配置必须是对象');
  if (typeof input.active !== 'string' || !input.active.trim()) throw new HttpError(400, 'active 必须是非空字符串');
  if (!Array.isArray(input.customs)) throw new HttpError(400, 'customs 必须是数组');
  const customs: CustomTheme[] = input.customs.map((item, idx) => {
    if (!isRecord(item)) throw new HttpError(400, `customs[${idx}] 必须是对象`);
    if (typeof item.id !== 'string' || !item.id.trim()) throw new HttpError(400, `customs[${idx}].id 必须是非空字符串`);
    if (typeof item.name !== 'string' || !item.name.trim()) throw new HttpError(400, `customs[${idx}].name 必须是非空字符串`);
    if (!isRecord(item.full)) throw new HttpError(400, `customs[${idx}].full 必须是对象`);
    if (!isRecord(item.base)) throw new HttpError(400, `customs[${idx}].base 必须是对象`);
    assertValidPdlDoc(item.full, `自定义主题 ${item.name}`);
    const out: CustomTheme = {
      id: item.id,
      name: item.name,
      skin: typeof item.skin === 'string' && item.skin ? item.skin : 'default',
      palette: typeof item.palette === 'string' && item.palette ? item.palette : 'cream',
      full: clone(item.full),
      base: clone(item.base),
    };
    if (typeof item.theme === 'string' && item.theme) out.theme = item.theme;
    if (typeof item.from === 'string' && item.from) out.from = item.from;
    return out;
  });
  return { active: input.active, customs };
}

function safeRelPath(raw: string): string | null {
  const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || /[\x00-\x1f]/.test(norm)) return null;
  const parts = norm.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return parts.join('/');
}

function lookupI18n(dict: JsonRecord, key: string): string | null {
  let cur: unknown = dict;
  for (const seg of key.split('.')) {
    if (!isRecord(cur) || !(seg in cur)) return null;
    cur = cur[seg];
  }
  return typeof cur === 'string' ? cur : null;
}

function resolveText(value: unknown, dicts: JsonRecord[]): string {
  if (typeof value !== 'string') return '';
  if (!value.startsWith('t:')) return value;
  const key = value.slice(2);
  for (const d of dicts) {
    const hit = lookupI18n(d, key);
    if (hit !== null) return hit;
  }
  return value;
}

function parseManifest(text: string, isYaml: boolean): JsonRecord {
  let parsed: unknown;
  try {
    parsed = isYaml ? YAML.parse(text) : JSON.parse(text);
  } catch {
    throw new HttpError(400, '主题包清单格式无效');
  }
  if (!isRecord(parsed)) throw new HttpError(400, '主题包清单必须是对象');
  return parsed;
}

function validateCustomThemeExport(o: unknown): JsonRecord {
  if (!isRecord(o) || !isRecord(o.pdl)) throw new HttpError(400, '不是有效的主题文件（缺少 pdl 段）');
  const pdl = o.pdl;
  if (!isRecord(pdl.doc) || !isRecord(pdl.base) || typeof pdl.palette !== 'string' || !pdl.palette) {
    throw new HttpError(400, '主题文件不完整（需要 pdl.doc、pdl.base 和 pdl.palette）');
  }
  assertValidPdlDoc(pdl.doc, '导入的主题文档');
  return clone(o);
}

function nodeIdOf(n: unknown): string | null {
  if (!isRecord(n)) return null;
  if (typeof n.id === 'string' && n.id) return n.id;
  if (typeof n.ref === 'string' && n.ref) return n.ref;
  if (typeof n.key === 'string' && n.key) return n.key;
  return null;
}

function walkLayoutTree(node: unknown, visit: (n: JsonRecord, parent: JsonRecord | null) => void, parent: JsonRecord | null = null): void {
  if (!isRecord(node)) return;
  visit(node, parent);
  if (Array.isArray(node.kids)) {
    for (const child of node.kids) walkLayoutTree(child, visit, node);
  }
}

function isCustomThemeManifest(obj: JsonRecord): boolean {
  return isRecord(obj.pdl) && isRecord(obj.pdl.doc) && isRecord(obj.pdl.base) && typeof obj.pdl.palette === 'string';
}

function readPackFromDir(packId: string, dir: string): LoadedThemePack {
  const yamlPath = join(dir, 'theme.yaml');
  const jsonPath = join(dir, 'theme.json');
  const manifestPath = existsSync(yamlPath) ? yamlPath : existsSync(jsonPath) ? jsonPath : null;
  if (!manifestPath) throw new HttpError(404, `主题包 ${packId} 缺少清单文件`);
  const manifest = parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath.endsWith('.yaml'));
  const id = typeof manifest.id === 'string' && PACK_ID_RE.test(manifest.id) ? manifest.id : packId;
  const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : id;
  const version = typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '1';
  const contractVersion = typeof manifest.contractVersion === 'string' && manifest.contractVersion.trim() ? manifest.contractVersion.trim() : '0.4.0';

  const pdl: JsonRecord = {};
  for (const file of ['tokens.json', 'pdl.json']) {
    const p = join(dir, file);
    if (existsSync(p) && statSync(p).isFile()) {
      const part = JSON.parse(readFileSync(p, 'utf8'));
      if (isRecord(part)) Object.assign(pdl, part);
    }
  }
  if (isRecord(manifest.pdl)) Object.assign(pdl, manifest.pdl);

  const i18n: Record<string, JsonRecord> = {};
  if (isRecord(manifest.i18n)) {
    for (const [lang, dict] of Object.entries(manifest.i18n)) {
      if (isRecord(dict)) i18n[lang] = clone(dict);
    }
  }
  const i18nDir = join(dir, 'i18n');
  if (existsSync(i18nDir) && statSync(i18nDir).isDirectory()) {
    for (const entry of readdirSync(i18nDir).sort()) {
      if (!entry.endsWith('.json')) continue;
      const lang = basename(entry, '.json');
      const parsed = JSON.parse(readFileSync(join(i18nDir, entry), 'utf8'));
      if (isRecord(parsed)) i18n[lang] = Object.assign(i18n[lang] ?? {}, parsed);
    }
  }

  const components: Record<string, { css: string[]; js: string[] }> = {};
  const compDir = join(dir, 'components');
  if (existsSync(compDir) && statSync(compDir).isDirectory()) {
    const collect = (group: string, folder: string) => {
      for (const entry of readdirSync(folder).sort()) {
        const full = join(folder, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (entry.endsWith('.css')) (components[group] ??= { css: [], js: [] }).css.push(readFileSync(full, 'utf8'));
        else if (entry.endsWith('.js')) (components[group] ??= { css: [], js: [] }).js.push(readFileSync(full, 'utf8'));
      }
    };
    collect('pack', compDir);
    for (const entry of readdirSync(compDir).sort()) {
      const full = join(compDir, entry);
      const st = lstatSync(full);
      if (!st.isSymbolicLink() && st.isDirectory()) collect(entry, full);
    }
  }

  const assets: Record<string, JsonRecord> = {};
  const assetUrl = (rel: string) => `/api/console/theme-packs/${encodeURIComponent(id)}/asset/${encodeURIComponent(rel)}`;
  if (isRecord(manifest.assets)) {
    for (const [key, item] of Object.entries(manifest.assets)) {
      if (!isRecord(item) || typeof item.src !== 'string') continue;
      const copy = clone(item);
      if (!/^(?:https?:|data:|\/)/i.test(item.src)) {
        const safe = safeRelPath(item.src);
        if (safe) copy.src = assetUrl(safe);
      }
      assets[key] = copy;
    }
  }

  const uses = Array.isArray(manifest.uses) ? manifest.uses.filter((x): x is string => typeof x === 'string') : [];
  return { id, name, version, contractVersion, builtin: false, uses, components, assets, i18n, pdl };
}

function collectDirFiles(root: string): { rel: string; full: string; size: number }[] {
  const out: { rel: string; full: string; size: number }[] = [];
  let totalBytes = 0;
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur).sort()) {
      const full = join(cur, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new HttpError(400, `主题包目录不能包含符号链接：${relative(root, full)}`);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = safeRelPath(relative(root, full).split(sep).join('/'));
        if (!rel) throw new HttpError(400, `主题包包含非法路径：${entry}`);
        out.push({ rel, full, size: st.size });
        totalBytes += st.size;
        if (out.length > PACK_MAX_FILES) throw new HttpError(400, `主题包文件数超过上限（${PACK_MAX_FILES}）`);
        if (totalBytes > PACK_MAX_BYTES) throw new HttpError(400, '主题包体积超过上限（20 MB）');
      }
    }
  };
  walk(root);
  return out;
}

export interface ConsoleThemeOptions {
  consoleDir: string;
  home: Home;
  pluginId: string;
  fragments: Map<string, { revision: string; fragment: ConsoleFragment }>;
}

/** Host persistence for console PDL themes (`THEME_DOCS`), full theme packs (`THEME_PACKS`), and agent ops. */
export function registerConsoleThemes(ctx: Ctx, opts: ConsoleThemeOptions): void {
  const entry = ctx.get('entry');
  const push = ctx.get('push');
  const topics = ctx.get('topics');

  const dataDir = opts.home.path('data', opts.pluginId);
  const themesFile = join(dataDir, 'themes.json');
  const packsDir = join(dataDir, 'packs');

  const readBasePack = (): LoadedThemePack => {
    const tokens = JSON.parse(readFileSync(join(opts.consoleDir, 'theme', 'tokens.json'), 'utf8')) as JsonRecord;
    const theme = JSON.parse(readFileSync(join(opts.consoleDir, 'theme', 'theme.json'), 'utf8')) as { i18n?: Record<string, JsonRecord>; pdl?: JsonRecord };
    return {
      id: PACK_BASE,
      name: 'hostlet',
      version: '1',
      contractVersion: '0.4.0',
      builtin: true,
      uses: [],
      components: {},
      assets: {},
      i18n: theme.i18n ?? {},
      pdl: Object.assign({}, tokens, theme.pdl ?? {}),
    };
  };

  const listPacks = (): ThemePackMeta[] => {
    const base = readBasePack();
    const out: ThemePackMeta[] = [{
      id: base.id,
      name: base.name,
      version: base.version,
      contractVersion: base.contractVersion,
      builtin: true,
    }];
    if (!existsSync(packsDir)) return out;
    for (const id of readdirSync(packsDir).sort()) {
      if (!PACK_ID_RE.test(id) || id === PACK_BASE) continue;
      const dir = join(packsDir, id);
      if (!statSync(dir).isDirectory()) continue;
      try {
        const pack = readPackFromDir(id, dir);
        out.push({ id: pack.id, name: pack.name, version: pack.version, contractVersion: pack.contractVersion, builtin: false });
      } catch { /* skip broken pack dir from listing */ }
    }
    return out;
  };

  const readPack = (id: string): LoadedThemePack => {
    if (id === PACK_BASE) return readBasePack();
    if (!PACK_ID_RE.test(id)) throw new HttpError(400, '主题包编号格式无效');
    const dir = join(packsDir, id);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new HttpError(404, `没有安装主题包 ${id}`);
    return readPackFromDir(id, dir);
  };

  const readThemes = (): ThemesState | null => {
    if (!existsSync(themesFile)) return null;
    try {
      const raw = readFileSync(themesFile, 'utf8');
      return validateThemesState(JSON.parse(raw));
    } catch {
      return null;
    }
  };

  const defaultSysThemeId = (basePack: LoadedThemePack): string => {
    const sys = Array.isArray(basePack.pdl.sysThemes) ? basePack.pdl.sysThemes : [];
    const first = sys[0];
    return isRecord(first) && typeof first.id === 'string' ? first.id : 'sys:1';
  };

  const getThemesOrDefault = (basePack = readBasePack()): ThemesState => {
    return readThemes() ?? { active: defaultSysThemeId(basePack), customs: [] };
  };

  /* The saved theme document as one row (what GET /api/console/themes returns), and the theme packs as the list GET
     /api/console/theme-packs returns. A pack installed again under the same id is pushed even when its listing is
     unchanged: a page that runs it loads it again. */
  const themesView = push.collection<{ themes: ThemesState | null }>('console.themes', {
    list: () => [{ themes: readThemes() }],
    key: () => 'view',
  });
  const packsView = push.collection<ThemePackMeta>('console.theme_packs', { list: () => listPacks(), key: (pack) => pack.id });
  const packInstalled = (id: string) => packsView.upsert(listPacks().filter((pack) => pack.id === id));

  const writeThemes = (state: ThemesState): ThemesState => {
    const validated = validateThemesState(state);
    const json = JSON.stringify(validated, null, 2);
    if (Buffer.byteLength(json) > THEMES_MAX_BYTES) throw new HttpError(413, '主题配置文件超过 2 MB 上限');
    mkdirSync(dataDir, { recursive: true });
    const temp = join(dataDir, `.themes-${newId('tmp')}.json`);
    writeFileSync(temp, `${json}\n`, { flag: 'wx', mode: 0o600 });
    try {
      renamePathSync(temp, themesFile);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
    themesView.upsert([{ themes: validated }]);
    return validated;
  };

  const resolveUniqueName = (state: ThemesState, basePack: LoadedThemePack, name: string, selfId?: string): string => {
    const dicts = [basePack.i18n.zh ?? {}];
    const sys = Array.isArray(basePack.pdl.sysThemes) ? basePack.pdl.sysThemes : [];
    const palettes = Array.isArray(basePack.pdl.palettes) ? basePack.pdl.palettes : [];
    const taken = new Set<string>();
    for (const c of state.customs) if (c.id !== selfId) taken.add(c.name);
    for (const s of sys) {
      if (!isRecord(s)) continue;
      const pal = palettes.find((p) => isRecord(p) && p.id === s.palette);
      const label = (typeof s.name === 'string' && s.name) || (isRecord(pal) ? resolveText(pal.name, dicts) : '') || String(s.id ?? '');
      if (label) taken.add(label);
    }
    for (const p of listPacks()) if (!p.builtin) taken.add(p.name);
    let candidate = name;
    let n = 2;
    while (taken.has(candidate)) {
      candidate = `${name} ${n}`;
      n += 1;
    }
    return candidate;
  };

  const resolveActivePackOverlay = (basePack: LoadedThemePack, state: ThemesState): LoadedThemePack => {
    const activeCustom = state.customs.find((c) => c.id === state.active);
    const packId = activeCustom?.theme ?? (state.active.startsWith('pkg:') ? state.active.slice(4) : null);
    if (!packId || packId === PACK_BASE) return basePack;
    try {
      const overlay = readPack(packId);
      return {
        ...overlay,
        pdl: {
          ...basePack.pdl,
          ...overlay.pdl,
          slots: { ...(isRecord(basePack.pdl.slots) ? basePack.pdl.slots : {}), ...(isRecord(overlay.pdl.slots) ? overlay.pdl.slots : {}) },
          views: { ...(isRecord(basePack.pdl.views) ? basePack.pdl.views : {}), ...(isRecord(overlay.pdl.views) ? overlay.pdl.views : {}) },
        },
        i18n: {
          ...basePack.i18n,
          zh: { ...(basePack.i18n.zh ?? {}), ...(overlay.i18n.zh ?? {}) },
          en: { ...(basePack.i18n.en ?? {}), ...(overlay.i18n.en ?? {}) },
        },
      };
    } catch {
      return basePack;
    }
  };

  /** Build plugin slot entries matching console/app/plugins.js + console/pdl/engine/pdl.js. */
  const collectPluginSlotEntries = (): { byRef: Map<string, { ref: string; anchor: string; after?: string; priority: number; node: JsonRecord; dicts: JsonRecord[] }>; dicts: JsonRecord[] } => {
    const byRef = new Map<string, { ref: string; anchor: string; after?: string; priority: number; node: JsonRecord; dicts: JsonRecord[] }>();
    const dicts: JsonRecord[] = [];
    for (const pk of [...opts.fragments.keys()].sort()) {
      const frag = opts.fragments.get(pk)!.fragment as JsonRecord;
      const fragI18n = isRecord(frag.i18n) && isRecord(frag.i18n.zh) ? frag.i18n.zh : null;
      const ns = typeof frag.ns === 'string' && frag.ns ? frag.ns : null;
      const fragDict = fragI18n ? (ns ? { [ns]: fragI18n } : fragI18n) : {};
      if (fragI18n) dicts.push(fragDict);

      const inserts = Array.isArray(frag.inserts) ? frag.inserts : [];
      for (const ins of inserts) {
        if (!isRecord(ins) || typeof ins.id !== 'string' || typeof ins.anchor !== 'string' || !isRecord(ins.node)) continue;
        if (ins.node.type) continue; // view block insert, not a slot entry
        const ref = `plugin:${pk}/${ins.id}`;
        byRef.set(ref, {
          ref,
          anchor: ins.anchor,
          after: typeof ins.after === 'string' ? ins.after : undefined,
          priority: typeof ins.priority === 'number' ? ins.priority : 100,
          node: Object.assign(clone(ins.node), { id: ref, ins: ref, plugin: pk }),
          dicts: [fragDict],
        });
      }

      const views = isRecord(frag.views) ? frag.views : {};
      const routes = new Set<string>();
      const workspaceRoutes: string[] = [];
      for (const v of Object.values(views)) {
        if (!isRecord(v) || typeof v.route !== 'string' || !v.route) continue;
        routes.add(v.route);
        if (!v.space || v.space === 'workspace') workspaceRoutes.push(v.route);
      }
      const topicViews = Array.isArray(frag.topicViews)
        ? frag.topicViews.filter((v): v is JsonRecord => isRecord(v) && (!Array.isArray(v.places) || !v.places.length || v.places.includes('panel')))
        : [];
      for (const tv of topicViews) {
        if (typeof tv.id !== 'string' || !tv.id) continue;
        const page = routes.has(tv.id) ? tv.id : (topicViews.length === 1 && workspaceRoutes.length === 1 ? workspaceRoutes[0] : null);
        const open = page ? { page, node: tv.id } : { node: tv.id };
        const ref = `plugin:${pk}/panel.${tv.id}`;
        byRef.set(ref, {
          ref,
          anchor: 'panel.tools',
          priority: 100,
          node: { id: ref, ins: ref, plugin: pk, title: tv.title ?? tv.id, icon: tv.icon, open },
          dicts: [fragDict],
        });
      }
    }
    return { byRef, dicts };
  };

  /** Compute effective slots map (base + custom overrides + live plugin entries). */
  const buildEffectiveSlots = (pack: LoadedThemePack, activeCustom: CustomTheme | undefined): { slots: Record<string, JsonRecord>; dicts: JsonRecord[] } => {
    const baseSlots = isRecord(pack.pdl.slots) ? clone(pack.pdl.slots) : {};
    const customSlots = activeCustom && isRecord(activeCustom.full.slots) ? activeCustom.full.slots : {};
    const slots: Record<string, JsonRecord> = {};
    for (const [sid, def] of Object.entries(baseSlots)) {
      if (!isRecord(def)) continue;
      const copy = clone(def);
      if (isRecord(copy.kids) && '$panels' in copy.kids) copy.kids = [];
      slots[sid] = copy;
    }
    for (const [sid, def] of Object.entries(customSlots)) {
      if (isRecord(def)) slots[sid] = clone(def);
    }

    const { byRef, dicts } = collectPluginSlotEntries();
    const placedRefs = new Set<string>();
    for (const slot of Object.values(slots)) {
      if (!Array.isArray(slot.kids)) continue;
      slot.kids = slot.kids.map((item) => {
        if (isRecord(item) && typeof item.ref === 'string' && byRef.has(item.ref)) {
          placedRefs.add(item.ref);
          const own = clone(item);
          delete own.ref;
          return Object.assign(clone(byRef.get(item.ref)!.node), own);
        }
        return item;
      });
    }
    const pending = [...byRef.values()].filter((e) => !placedRefs.has(e.ref)).sort((a, b) => a.priority - b.priority || a.ref.localeCompare(b.ref));
    for (const ins of pending) {
      const target = slots[ins.anchor];
      if (!target || !Array.isArray(target.kids)) continue;
      if (ins.after) {
        const idx = target.kids.findIndex((k) => nodeIdOf(k) === ins.after);
        if (idx >= 0) {
          target.kids.splice(idx + 1, 0, clone(ins.node));
          continue;
        }
      }
      target.kids.push(clone(ins.node));
    }
    return { slots, dicts: [pack.i18n.zh ?? {}, ...dicts] };
  };

  /** Ensure `base` snapshot has originals for every modified root in `full` (mirrors pdlBaseFill). */
  const fillBaseSnapshot = (pack: LoadedThemePack, custom: CustomTheme): void => {
    const base = custom.base;
    if (typeof base.v !== 'number') base.v = PDL_BASE_VERSION;
    const baseSlots = isRecord(base.slots) ? base.slots : (base.slots = {});
    const baseViews = isRecord(base.views) ? base.views : (base.views = {});
    const packLayout = isRecord(pack.pdl.layout) ? pack.pdl.layout : {};
    const packSlots = isRecord(pack.pdl.slots) ? pack.pdl.slots : {};
    const packViews = isRecord(pack.pdl.views) ? pack.pdl.views : {};

    if (isRecord(custom.full.layout) && custom.full.layout.tree && !base.tree && packLayout.tree) {
      base.tree = clone(packLayout.tree);
    }
    if (isRecord(custom.full.slots)) {
      for (const rid of Object.keys(custom.full.slots)) {
        if (!(rid in baseSlots)) {
          const orig = packSlots[rid];
          if (isRecord(orig)) {
            const c = clone(orig);
            if (isRecord(c.kids) && '$panels' in c.kids) c.kids = [];
            baseSlots[rid] = c;
          } else {
            baseSlots[rid] = null;
          }
        }
      }
    }
    if (isRecord(custom.full.views)) {
      for (const rid of Object.keys(custom.full.views)) {
        if (!(rid in baseViews)) {
          const orig = packViews[rid];
          baseViews[rid] = isRecord(orig) ? clone(orig) : null;
        }
      }
    }
  };

  /** Convert an effective slot copy to storable `full.slots[id]` format (plugin inserts -> `{ ref, ...overrides }`). */
  const toOwnSlotCopy = (slot: JsonRecord): JsonRecord => {
    const copy = clone(slot);
    if (Array.isArray(copy.kids)) {
      copy.kids = copy.kids.map((item) => {
        if (isRecord(item) && typeof item.ins === 'string') {
          const refObj: JsonRecord = { ref: item.ins };
          if ('open' in item) refObj.open = item.open;
          if ('hidden' in item && item.hidden) refObj.hidden = true;
          if ('label' in item) refObj.label = item.label;
          if ('cell' in item) refObj.cell = item.cell;
          return refObj;
        }
        return item;
      });
    }
    return copy;
  };

  const applyEntryOps = (pack: LoadedThemePack, custom: CustomTheme, ops: EntryOp[]): void => {
    const { slots: eff } = buildEffectiveSlots(pack, custom);
    const layoutTree = (isRecord(custom.full.layout) && isRecord(custom.full.layout.tree)
      ? custom.full.layout.tree
      : isRecord(pack.pdl.layout) && isRecord(pack.pdl.layout.tree) ? pack.pdl.layout.tree : null);
    const tabsBoxes = new Set<string>();
    const slotWithinContainer = (slotId: string, containerKey: string): boolean => {
      if (!layoutTree) return false;
      let hit = false;
      walkLayoutTree(layoutTree, (n) => {
        if (n.key !== containerKey) return;
        walkLayoutTree(n, (desc) => {
          if (Array.isArray(desc.slots) && desc.slots.includes(slotId)) hit = true;
        });
      });
      return hit;
    };
    if (layoutTree) {
      walkLayoutTree(layoutTree, (n) => {
        if (n.tabs && typeof n.key === 'string') tabsBoxes.add(n.key);
      });
    }
    const viewDecl = (viewId: string): JsonRecord | null => {
      if (isRecord(custom.full.views) && isRecord(custom.full.views[viewId])) return custom.full.views[viewId] as JsonRecord;
      if (isRecord(pack.pdl.views) && isRecord(pack.pdl.views[viewId])) return pack.pdl.views[viewId] as JsonRecord;
      for (const { fragment } of opts.fragments.values()) {
        const views = (fragment as JsonRecord).views;
        if (isRecord(views) && isRecord(views[viewId])) return views[viewId] as JsonRecord;
      }
      return null;
    };

    const ownSlots = isRecord(custom.full.slots) ? custom.full.slots : (custom.full.slots = {});
    const ensureOwnSlot = (sid: string): JsonRecord => {
      if (isRecord(ownSlots[sid])) return ownSlots[sid] as JsonRecord;
      if (!eff[sid]) throw new HttpError(400, `找不到目标插槽 ${sid}`);
      const copy = toOwnSlotCopy(eff[sid]!);
      ownSlots[sid] = copy;
      return copy;
    };
    const findEntry = (id: string): { sid: string; idx: number; item: JsonRecord; effNode: JsonRecord | null } => {
      const effNodeOf = (sid: string) => {
        const slot = eff[sid];
        const hit = Array.isArray(slot?.kids) ? slot.kids.find((k) => nodeIdOf(k) === id) : null;
        return isRecord(hit) ? hit : null;
      };
      for (const [sid, slot] of Object.entries(ownSlots)) {
        if (!isRecord(slot) || !Array.isArray(slot.kids)) continue;
        const idx = slot.kids.findIndex((k) => nodeIdOf(k) === id);
        if (idx >= 0) return { sid, idx, item: slot.kids[idx] as JsonRecord, effNode: effNodeOf(sid) };
      }
      for (const [sid, slot] of Object.entries(eff)) {
        if (sid in ownSlots) continue;
        if (!Array.isArray(slot.kids)) continue;
        const idx = slot.kids.findIndex((k) => nodeIdOf(k) === id);
        if (idx >= 0) {
          const own = ensureOwnSlot(sid);
          return { sid, idx, item: (own.kids as JsonRecord[])[idx]!, effNode: effNodeOf(sid) };
        }
      }
      throw new HttpError(404, `找不到入口 ${id}`);
    };

    for (const op of ops) {
      if (op.op === 'move') {
        const hit = findEntry(op.id);
        const fromSlot = ensureOwnSlot(hit.sid);
        const toSlot = ensureOwnSlot(op.toSlot);
        if (!Array.isArray(fromSlot.kids) || !Array.isArray(toSlot.kids)) {
          throw new HttpError(400, `插槽 ${op.toSlot} 不支持存放入口`);
        }
        const meta = hit.effNode ?? hit.item;
        if (meta.movable === false) throw new HttpError(400, `入口 ${op.id} 不允许移动`);
        if (meta.move) {
          const allowed = Array.isArray(meta.move) ? meta.move : [meta.move];
          const ok = allowed.some((c) => typeof c === 'string' && (c === op.toSlot || slotWithinContainer(op.toSlot, c)));
          if (!ok) throw new HttpError(400, `入口 ${op.id} 不能移动到插槽 ${op.toSlot}`);
        }
        const entryRow = meta.scope === 'row';
        const targetRow = toSlot.scope === 'row';
        if (entryRow !== targetRow) throw new HttpError(400, `入口 ${op.id} 与目标插槽 ${op.toSlot} 的作用域不匹配`);
        if (toSlot.accepts === 'page') {
          const openSpec = isRecord(hit.item.open) ? hit.item.open : (isRecord(meta.open) ? meta.open : null);
          if (!openSpec || (!openSpec.page && !openSpec.node)) {
            throw new HttpError(400, `插槽 ${op.toSlot} 只接收打开页面或视图的入口`);
          }
        }
        const [moved] = fromSlot.kids.splice(hit.idx, 1);
        if (op.after === null) {
          toSlot.kids.unshift(moved);
        } else if (typeof op.after === 'string') {
          const afterIdx = toSlot.kids.findIndex((k) => nodeIdOf(k) === op.after);
          if (afterIdx >= 0) toSlot.kids.splice(afterIdx + 1, 0, moved);
          else toSlot.kids.push(moved);
        } else {
          toSlot.kids.push(moved);
        }
      } else if (op.op === 'open') {
        const hit = findEntry(op.id);
        const prevOpen = isRecord(hit.item.open) ? clone(hit.item.open) : (isRecord(hit.effNode?.open) ? clone(hit.effNode.open) : {});
        delete prevOpen.depth;
        if (!op.target) {
          delete prevOpen.anchor;
          delete prevOpen.as;
        } else if (op.target === 'float') {
          const nodeName = typeof prevOpen.node === 'string' ? prevOpen.node : '';
          const vd = nodeName ? viewDecl(nodeName) : null;
          if (prevOpen.as !== 'float' && !(vd && vd.popup)) {
            throw new HttpError(400, `入口 ${op.id} 对应的视图未声明 popup，不支持浮窗打开`);
          }
          delete prevOpen.anchor;
          prevOpen.as = 'float';
        } else {
          prevOpen.anchor = op.target;
          prevOpen.as = tabsBoxes.has(op.target) ? 'beside' : 'cover';
        }
        hit.item.open = prevOpen;
      } else if (op.op === 'hide') {
        const hit = findEntry(op.id);
        if (op.hidden) hit.item.hidden = true;
        else delete hit.item.hidden;
      }
    }
  };

  const installPackFromBuffer = async (buf: Buffer, filename = ''): Promise<{ id?: string; pack?: ThemePackMeta; custom?: JsonRecord }> => {
    if (buf.length > PACK_MAX_BYTES) throw new HttpError(413, '主题包文件超过 20 MB 上限');
    const trimmed = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart();
    if (filename.toLowerCase().endsWith('.json') || trimmed.startsWith('{')) {
      let parsed: unknown;
      try { parsed = JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, '不是有效的 JSON 主题文件'); }
      return { custom: validateCustomThemeExport(parsed) };
    }

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buf);
    } catch {
      throw new HttpError(400, '不是有效的 .zip 主题包或 .json 主题文件');
    }

    const entries = Object.values(zip.files).filter((f) => !f.dir);
    if (!entries.length) throw new HttpError(400, '主题包压缩文件为空');
    if (entries.length > PACK_MAX_FILES) throw new HttpError(400, `主题包文件数超过上限（${PACK_MAX_FILES}）`);

    // Strip a single common top-level directory if present.
    const rawNames = entries.map((e) => e.name.replace(/\\/g, '/').replace(/^\/+/, ''));
    const firstSegs = new Set(rawNames.map((n) => (n.includes('/') ? n.split('/')[0]! : '')));
    const stripPrefix = firstSegs.size === 1 && !firstSegs.has('') ? `${[...firstSegs][0]}/` : '';

    const readZipEntryBounded = (zipEntry: JSZip.JSZipObject, remaining: number): Promise<Buffer> => new Promise((resolveBuf, rejectBuf) => {
      const stream = zipEntry.nodeStream('nodebuffer') as Readable;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let done = false;
      const fail = (err: Error) => {
        if (done) return;
        done = true;
        stream.destroy();
        rejectBuf(err);
      };
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > remaining) {
          fail(new HttpError(413, '主题包解压体积超过 20 MB 上限'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      stream.on('end', () => {
        if (done) return;
        done = true;
        resolveBuf(Buffer.concat(chunks, bytes));
      });
    });

    const files = new Map<string, Buffer>();
    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const relRaw = stripPrefix && rawNames[i]!.startsWith(stripPrefix) ? rawNames[i]!.slice(stripPrefix.length) : rawNames[i]!;
      const rel = safeRelPath(relRaw);
      if (!rel) throw new HttpError(400, `主题包包含非法路径：${entries[i]!.name}`);
      if (rel.startsWith('__MACOSX/')) continue;
      const content = await readZipEntryBounded(entries[i]!, PACK_MAX_BYTES - totalBytes);
      totalBytes += content.length;
      files.set(rel, content);
    }

    const manifestKey = files.has('theme.yaml') ? 'theme.yaml' : files.has('theme.json') ? 'theme.json' : null;
    if (!manifestKey) throw new HttpError(400, '主题包缺少根目录 theme.yaml 或 theme.json');
    const manifest = parseManifest(files.get(manifestKey)!.toString('utf8'), manifestKey.endsWith('.yaml'));
    if (isCustomThemeManifest(manifest)) {
      return { custom: validateCustomThemeExport(manifest) };
    }

    const packId = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    if (!packId || !PACK_ID_RE.test(packId) || packId === PACK_BASE) {
      throw new HttpError(400, `主题包 id 无效（不能是 default，需匹配 ${PACK_ID_RE}）`);
    }
    if (isRecord(manifest.pdl)) assertValidPdlDoc(manifest.pdl, `主题包 ${packId} 的 pdl`);

    mkdirSync(packsDir, { recursive: true });
    const stage = join(packsDir, `.stage-${newId('tpk')}`);
    const dest = join(packsDir, packId);
    try {
      mkdirSync(stage, { recursive: true });
      for (const [rel, content] of files) {
        const outPath = join(stage, rel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, content);
      }
      // Verify the staged pack loads cleanly before swapping.
      const loaded = readPackFromDir(packId, stage);
      if (existsSync(dest)) removePathSync(dest, { recursive: true, force: true });
      cpSync(stage, dest, { recursive: true });
      packInstalled(packId);
      return {
        id: loaded.id,
        pack: { id: loaded.id, name: loaded.name, version: loaded.version, contractVersion: loaded.contractVersion, builtin: false },
      };
    } finally {
      if (existsSync(stage)) removePathSync(stage, { recursive: true, force: true });
    }
  };

  const installPackFromDirectory = (dirPath: string): { id: string; pack: ThemePackMeta } => {
    const files = collectDirFiles(dirPath);
    const manifestEntry = files.find((f) => f.rel === 'theme.yaml') ?? files.find((f) => f.rel === 'theme.json');
    if (!manifestEntry) throw new HttpError(400, '主题包目录缺少 theme.yaml 或 theme.json');
    const manifest = parseManifest(readFileSync(manifestEntry.full, 'utf8'), manifestEntry.rel.endsWith('.yaml'));
    const packId = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    if (!packId || !PACK_ID_RE.test(packId) || packId === PACK_BASE) {
      throw new HttpError(400, `主题包 id 无效（不能是 default，需匹配 ${PACK_ID_RE}）`);
    }
    if (isRecord(manifest.pdl)) assertValidPdlDoc(manifest.pdl, `主题包 ${packId} 的 pdl`);

    mkdirSync(packsDir, { recursive: true });
    const stage = join(packsDir, `.stage-${newId('tpk')}`);
    const dest = join(packsDir, packId);
    try {
      mkdirSync(stage, { recursive: true });
      for (const f of files) {
        const outPath = join(stage, f.rel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, readFileSync(f.full));
      }
      const loaded = readPackFromDir(packId, stage);
      if (existsSync(dest)) removePathSync(dest, { recursive: true, force: true });
      cpSync(stage, dest, { recursive: true });
      packInstalled(packId);
      return {
        id: loaded.id,
        pack: { id: loaded.id, name: loaded.name, version: loaded.version, contractVersion: loaded.contractVersion, builtin: false },
      };
    } finally {
      if (existsSync(stage)) removePathSync(stage, { recursive: true, force: true });
    }
  };

  const addCustomThemeFromExport = (state: ThemesState, basePack: LoadedThemePack, exp: JsonRecord): CustomTheme => {
    const pdl = exp.pdl as JsonRecord;
    const packs = listPacks();
    const extPack = typeof exp.extends === 'string' && packs.some((p) => !p.builtin && p.id === exp.extends) ? exp.extends : undefined;
    const rawName = typeof exp.name === 'string' && exp.name.trim() ? exp.name.trim() : '自定义主题';
    const custom: CustomTheme = {
      id: 'c' + Date.now() + Math.floor(Math.random() * 1000),
      name: resolveUniqueName(state, basePack, rawName),
      skin: typeof pdl.skin === 'string' && pdl.skin ? pdl.skin : 'default',
      palette: String(pdl.palette),
      ...(extPack ? { theme: extPack } : {}),
      full: clone(pdl.doc as JsonRecord),
      base: clone(pdl.base as JsonRecord),
    };
    state.customs.push(custom);
    return custom;
  };

  ctx.effect(entry.group('console', '控制台外观、PDL 主题与主题包管理'));

  // 1. Console UI persistence routes (`THEME_DOCS`).
  ctx.effect(entry.op({
    name: 'console.themes_read',
    about: '读取宿主保存的控制台主题文档（供控制台启动与同步使用）。',
    http: ['GET', '/api/console/themes'],
    run: () => themesView.list()[0],
  }));

  ctx.effect(entry.op({
    name: 'console.themes_write',
    about: '保存控制台主题文档到宿主并推送给已打开的控制台页面。',
    input: object({
      active: { type: 'string' },
      customs: array({ type: 'object' }),
    }, ['active', 'customs']),
    http: ['PUT', '/api/console/themes'],
    maxBody: THEMES_MAX_BYTES,
    run: (args) => writeThemes(args as unknown as ThemesState),
  }));

  // 2. Theme pack routes (`THEME_PACKS`).
  ctx.effect(entry.op({
    name: 'console.theme_packs_list',
    about: '列出内置与已安装的控制台主题包。',
    http: ['GET', '/api/console/theme-packs'],
    agent: true,
    run: () => packsView.list(),
  }));

  ctx.effect(entry.op({
    name: 'console.theme_pack_read',
    about: '读取指定控制台主题包的清单、PDL、组件和素材索引。',
    input: object({ id: { type: 'string' } }, ['id']),
    http: ['GET', '/api/console/theme-packs/:id'],
    run: ({ id }) => readPack(id),
  }));

  ctx.effect(entry.route('GET', '/api/console/theme-packs/:id/asset/:path', ({ params, raw, res }) => {
    const id = params.id!;
    if (!PACK_ID_RE.test(id) || id === PACK_BASE) throw new HttpError(400, '主题包编号无效');
    const packRoot = join(packsDir, id);
    if (!existsSync(packRoot)) throw new HttpError(404, '没有这个主题包');
    const rel = safeRelPath(params.path ?? '');
    if (!rel) throw new HttpError(400, '素材路径无效');
    const actualRoot = realpathSync(packRoot);
    const candidate = join(actualRoot, rel);
    if (!existsSync(candidate)) throw new HttpError(404, '素材不存在');
    const actual = realpathSync(candidate);
    const relCheck = relative(actualRoot, actual).split(sep).join('/');
    if (!relCheck || relCheck.startsWith('..') || !lstatSync(actual).isFile()) {
      throw new HttpError(400, '素材路径超出主题包目录');
    }
    return sendUserFile(res, actual, raw);
  }));

  ctx.effect(entry.route('GET', '/api/console/theme-packs/:id/export', async ({ params, res }) => {
    const id = params.id!;
    if (!PACK_ID_RE.test(id) || id === PACK_BASE) throw new HttpError(400, '只支持导出已安装的主题包');
    const dir = join(packsDir, id);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new HttpError(404, `没有安装主题包 ${id}`);
    const zip = new JSZip();
    for (const f of collectDirFiles(dir)) {
      zip.file(f.rel, readFileSync(f.full));
    }
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${id}.zip"`,
      'content-length': String(bytes.length),
    });
    res.end(bytes);
    return HANDLED;
  }));

  ctx.effect(entry.route('POST', '/api/console/theme-packs/upload', async ({ body, raw }) => {
    const filename = typeof raw.headers['x-filename'] === 'string' ? decodeURIComponent(raw.headers['x-filename']) : '';
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
    return installPackFromBuffer(buf, filename);
  }, { maxBody: PACK_MAX_BYTES }));

  ctx.effect(entry.op({
    name: 'console.theme_pack_install',
    about: '从本地 .zip、.hostlet-theme.json 或目录安装控制台主题包或自定义主题。主题包可能包含在控制台同源执行的自定义组件脚本，固定需机主审批。',
    input: object({
      path: { type: 'string', description: '主题包目录、.zip 文件或 .hostlet-theme.json 文件的路径（绝对路径或当前主题内相对路径）' },
      activate: { type: 'boolean', description: '安装后是否立即切换启用' },
    }, ['path']),
    http: ['POST', '/api/console/theme-packs/install'],
    agent: 'approve',
    loosen: 'owner',
    approval: ({ path, activate }) => ({
      title: `安装控制台主题包：${basename(path)}`,
      target: path,
      impact: activate ? '安装并立即切换启用该主题包' : '安装主题包到控制台列表',
      risk: '完整主题包可注入自定义组件脚本，与控制台同源运行。',
    }),
    async run({ path: rawPath, activate }, caller) {
      let resolved = rawPath;
      if (!isAbsolute(resolved)) {
        const topic = caller.topicId ? topics.get(caller.topicId) : null;
        if (!topic) throw new HttpError(400, '相对路径只能在主题上下文中使用，或请传绝对路径');
        resolved = resolve(topic.dir, resolved);
      }
      if (!existsSync(resolved)) throw new HttpError(404, `找不到路径：${rawPath}`);
      const st = statSync(resolved);
      const basePack = readBasePack();
      if (st.isDirectory()) {
        const res = installPackFromDirectory(resolved);
        if (activate) {
          const state = getThemesOrDefault(basePack);
          state.active = `pkg:${res.id}`;
          writeThemes(state);
        }
        return { kind: 'pack', ...res, activated: !!activate };
      }
      if (!st.isFile()) throw new HttpError(400, '路径既不是普通文件也不是目录');
      if (st.size > PACK_MAX_BYTES) throw new HttpError(413, '文件超过 20 MB 上限');
      const result = await installPackFromBuffer(readFileSync(resolved), basename(resolved));
      if (result.custom) {
        const state = getThemesOrDefault(basePack);
        const added = addCustomThemeFromExport(state, basePack, result.custom);
        if (activate) state.active = added.id;
        writeThemes(state);
        return { kind: 'custom', theme: { id: added.id, name: added.name, palette: added.palette }, activated: !!activate };
      }
      if (activate && result.id) {
        const state = getThemesOrDefault(basePack);
        state.active = `pkg:${result.id}`;
        writeThemes(state);
      }
      return { kind: 'pack', ...result, activated: !!activate };
    },
  }));

  ctx.effect(entry.op({
    name: 'console.theme_pack_remove',
    about: '卸载已安装的控制台主题包；若当前正在使用该包则切回默认系统主题。',
    input: object({ id: { type: 'string' } }, ['id']),
    http: ['DELETE', '/api/console/theme-packs/:id'],
    agent: 'approve',
    loosen: 'owner',
    approval: ({ id }) => ({
      title: `卸载控制台主题包：${id}`,
      target: id,
      impact: '删除该主题包目录，如正在使用则自动回退到默认内置主题。',
    }),
    run({ id }) {
      if (!PACK_ID_RE.test(id) || id === PACK_BASE) throw new HttpError(400, '不能卸载内置默认主题包或非法编号');
      const dir = join(packsDir, id);
      if (!existsSync(dir)) throw new HttpError(404, `没有安装主题包 ${id}`);
      removePathSync(dir, { recursive: true, force: true });
      const basePack = readBasePack();
      const state = readThemes();
      if (state) {
        const activeCustom = state.customs.find((c) => c.id === state.active);
        const usingPack = state.active === `pkg:${id}` || activeCustom?.theme === id;
        if (usingPack) {
          state.active = defaultSysThemeId(basePack);
          writeThemes(state);
        }
      }
      packsView.remove([id]);
      return { removed: id };
    },
  }));

  // 3. Member-facing declarative PDL theme inspection & editing ops.
  ctx.effect(entry.op({
    name: 'console.theme_inspect',
    about: '读取当前控制台外观主题、自定义主题列表及生效的 PDL 片段（配色、样式、容器布局、入口插槽或视图）。',
    input: object({
      section: {
        type: 'string',
        enum: ['summary', 'tokens', 'style', 'layout', 'slots', 'views'],
        description: '读取的段落，默认 summary',
      },
      id: { type: 'string', description: '当 section 为 slots 或 views 时可选，仅返回该插槽或视图详情' },
    }),
    http: ['GET', '/api/console/themes/inspect'],
    agent: true,
    run({ section = 'summary', id }) {
      const basePack = readBasePack();
      const state = getThemesOrDefault(basePack);
      const pack = resolveActivePackOverlay(basePack, state);
      const activeCustom = state.customs.find((c) => c.id === state.active);
      const sysThemes = Array.isArray(pack.pdl.sysThemes) ? pack.pdl.sysThemes : [];
      const palettes = Array.isArray(pack.pdl.palettes) ? pack.pdl.palettes : [];
      const activeSys = sysThemes.find((s) => isRecord(s) && s.id === state.active);
      const activePalette = activeCustom?.palette ?? (isRecord(activeSys) && typeof activeSys.palette === 'string' ? activeSys.palette : 'cream');
      const style = Object.assign({}, STYLE_DEFAULT, activeCustom && isRecord(activeCustom.full.style) ? activeCustom.full.style : {});

      if (section === 'style') {
        return { active: state.active, palette: activePalette, style, allowed: STYLE_ALLOWED };
      }
      if (section === 'tokens') {
        const overrides = activeCustom && isRecord(activeCustom.full.tokens) ? activeCustom.full.tokens : {};
        return {
          active: state.active,
          palette: activePalette,
          palettes,
          overrides,
          layerDerivedDisallowed: [...LAYER_DERIVED],
          baseTokens: pack.pdl.tokens ?? {},
        };
      }
      if (section === 'layout') {
        const baseLayout = isRecord(pack.pdl.layout) ? pack.pdl.layout : {};
        const tree = (activeCustom && isRecord(activeCustom.full.layout) && activeCustom.full.layout.tree) || baseLayout.tree || null;
        const containers: JsonRecord[] = [];
        walkLayoutTree(tree, (n, parent) => {
          containers.push({
            key: n.key,
            label: resolveText(n.label ?? (isRecord(baseLayout.regions) && isRecord(baseLayout.regions[String(n.key)]) ? (baseLayout.regions[String(n.key)] as JsonRecord).label : ''), [pack.i18n.zh ?? {}]) || n.key,
            parent: parent?.key ?? null,
            dir: n.dir ?? 'column',
            span: n.span ?? 'fit',
            slots: Array.isArray(n.slots) ? n.slots : [],
            opens: n.opens ?? null,
            tabs: !!n.tabs,
            pages: !!n.pages,
            space: !!n.space,
          });
        });
        return { active: state.active, tree, containers };
      }
      if (section === 'slots') {
        const { slots, dicts } = buildEffectiveSlots(pack, activeCustom);
        const summarizeSlot = (sid: string, slot: JsonRecord) => ({
          id: sid,
          label: resolveText(slot.label, dicts) || sid,
          display: slot.display ?? null,
          accepts: slot.accepts ?? '*',
          scope: slot.scope ?? null,
          opens: slot.opens ?? null,
          kids: Array.isArray(slot.kids)
            ? slot.kids.map((k) => isRecord(k) ? {
              id: nodeIdOf(k),
              title: resolveText(k.title, dicts) || nodeIdOf(k),
              open: k.open ?? null,
              hidden: !!k.hidden,
              plugin: k.plugin ?? null,
            } : k)
            : [],
        });
        if (id) {
          const hit = slots[id];
          if (!hit) throw new HttpError(404, `找不到插槽 ${id}`);
          return { active: state.active, slot: summarizeSlot(id, hit), raw: hit };
        }
        return {
          active: state.active,
          slots: Object.fromEntries(Object.entries(slots).map(([sid, slot]) => [sid, summarizeSlot(sid, slot)])),
        };
      }
      if (section === 'views') {
        const baseViews = isRecord(pack.pdl.views) ? pack.pdl.views : {};
        const customViews = activeCustom && isRecord(activeCustom.full.views) ? activeCustom.full.views : {};
        const allIds = [...new Set([...Object.keys(baseViews), ...Object.keys(customViews)])].sort();
        if (id) {
          const view = customViews[id] ?? baseViews[id];
          if (!view) throw new HttpError(404, `找不到视图 ${id}`);
          return { active: state.active, id, overridden: id in customViews, view };
        }
        return { active: state.active, views: allIds, overridden: Object.keys(customViews) };
      }

      // summary
      const dicts = [pack.i18n.zh ?? {}];
      return {
        active: state.active,
        isCustom: !!activeCustom,
        palette: activePalette,
        style,
        sysThemes: sysThemes.map((s) => {
          if (!isRecord(s)) return s;
          const pal = palettes.find((p) => isRecord(p) && p.id === s.palette);
          return { id: s.id, palette: s.palette, name: (isRecord(pal) ? resolveText(pal.name, dicts) : '') || s.id };
        }),
        customs: state.customs.map((c) => ({
          id: c.id,
          name: c.name,
          palette: c.palette,
          theme: c.theme ?? null,
          modified: Object.keys(c.full),
        })),
        packs: listPacks(),
      };
    },
  }));

  ctx.effect(entry.op({
    name: 'console.theme_edit',
    about: '以与主题计算器一致的写时复制语义修改当前控制台 PDL 主题（配色、样式、容器布局、入口位置/打开方式、插槽或视图）并实时推送到浏览器。',
    input: object({
      themeId: { type: 'string', description: '可选，指定修改某份自定义主题；省略时改当前激活主题（若为只读系统主题则自动复制为新自定义主题）' },
      createNew: { type: 'boolean', description: '显式从当前主题复制一份新自定义主题后再修改' },
      name: { type: 'string', description: '新主题名称或重命名' },
      palette: { type: 'string', description: '基础主题色（如 cream / graphite）' },
      style: { type: ['object', 'null'], description: '样式覆盖（font / readSize / uiScale / radius / motion），传 null 恢复默认' },
      tokens: { type: 'object', description: '配色变量覆盖 { light?: Record<string, string|null>, dark?: Record<string, string|null> }' },
      layout: { type: ['object', 'null'], description: '容器布局覆盖 { tree }，传 null 恢复基线布局' },
      slots: { type: 'object', description: '按插槽 id 覆盖或传 null 恢复基线' },
      views: { type: 'object', description: '按视图 id 覆盖或传 null 恢复基线' },
      entryOps: array({
        type: 'object',
        description: '入口操作列表：{ op: "move", id, toSlot, after? } | { op: "open", id, target } | { op: "hide", id, hidden }',
      }),
    }),
    http: ['POST', '/api/console/themes/edit'],
    agent: 'approve',
    loosen: 'free',
    approval: (args) => {
      const parts: string[] = [];
      if (args.style !== undefined) parts.push('样式');
      if (args.tokens) parts.push('配色');
      if (args.layout !== undefined) parts.push('容器布局');
      if (args.slots) parts.push(`插槽(${Object.keys(args.slots as JsonRecord).join(', ')})`);
      if (args.views) parts.push(`视图(${Object.keys(args.views as JsonRecord).join(', ')})`);
      if (Array.isArray(args.entryOps) && args.entryOps.length) parts.push(`入口调整(${args.entryOps.length} 项)`);
      if (args.name) parts.push(`命名「${args.name}」`);
      return {
        title: `调整控制台外观：${parts.join('、') || '主题属性'}`,
        target: args.themeId ?? '当前主题',
        impact: '修改声明式 PDL 主题文档并立即热更新已打开的控制台页面（只读系统主题会自动复制为新自定义主题，可随时切回）。',
      };
    },
    run(args) {
      const basePack = readBasePack();
      const state = getThemesOrDefault(basePack);
      const pack = resolveActivePackOverlay(basePack, state);
      const sysThemes = Array.isArray(pack.pdl.sysThemes) ? pack.pdl.sysThemes : [];
      const palettes = Array.isArray(pack.pdl.palettes) ? pack.pdl.palettes : [];

      let target = args.themeId ? state.customs.find((c) => c.id === args.themeId) : state.customs.find((c) => c.id === state.active);
      if (args.themeId && !target) throw new HttpError(404, `找不到自定义主题 ${args.themeId}`);

      let created = false;
      if (!target || args.createNew) {
        const srcCustom = target;
        const srcSys = !srcCustom ? sysThemes.find((s) => isRecord(s) && s.id === state.active) : null;
        const srcPackId = state.active.startsWith('pkg:') ? state.active.slice(4) : undefined;
        const pal = srcCustom?.palette ?? (isRecord(srcSys) && typeof srcSys.palette === 'string' ? srcSys.palette : 'cream');
        const palMeta = palettes.find((p) => isRecord(p) && p.id === pal);
        const defaultName = srcCustom?.name ?? (isRecord(palMeta) ? resolveText(palMeta.name, [pack.i18n.zh ?? {}]) : '') ?? '自定义主题';
        const desiredName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : defaultName;
        target = {
          id: 'c' + Date.now() + Math.floor(Math.random() * 1000),
          name: resolveUniqueName(state, pack, desiredName),
          skin: srcCustom?.skin ?? (isRecord(srcSys) && typeof srcSys.skin === 'string' ? srcSys.skin : 'default'),
          palette: pal,
          ...(srcCustom?.theme ? { theme: srcCustom.theme } : srcPackId ? { theme: srcPackId } : {}),
          ...(!srcCustom ? { from: state.active } : {}),
          full: srcCustom ? clone(srcCustom.full) : {},
          base: srcCustom ? clone(srcCustom.base) : { v: PDL_BASE_VERSION, slots: {}, views: {} },
        };
        state.customs.push(target);
        state.active = target.id;
        created = true;
      } else if (typeof args.name === 'string' && args.name.trim()) {
        target.name = resolveUniqueName(state, pack, args.name.trim(), target.id);
      }

      if (typeof args.palette === 'string' && args.palette.trim()) {
        target.palette = args.palette.trim();
      }

      if (args.style !== undefined) {
        if (args.style === null) {
          delete target.full.style;
        } else if (isRecord(args.style)) {
          const next = isRecord(target.full.style) ? clone(target.full.style) : {};
          for (const [k, v] of Object.entries(args.style)) {
            const allowed = STYLE_ALLOWED[k];
            if (!allowed) throw new HttpError(400, `不支持的样式项：${k}`);
            if (v === null) { delete next[k]; continue; }
            const str = String(v);
            if (!allowed.includes(str)) throw new HttpError(400, `样式项 ${k} 的值无效（允许：${allowed.join(', ')}）`);
            next[k] = str;
          }
          target.full.style = next;
        }
      }

      if (isRecord(args.tokens)) {
        const allTokens = isRecord(target.full.tokens) ? target.full.tokens : (target.full.tokens = {});
        const palTokens = isRecord(allTokens[target.palette]) ? (allTokens[target.palette] as JsonRecord) : (allTokens[target.palette] = { light: {}, dark: {} });
        for (const mode of ['light', 'dark'] as const) {
          const patch = args.tokens[mode];
          if (patch === undefined) continue;
          if (!isRecord(patch)) throw new HttpError(400, `tokens.${mode} 必须是对象`);
          const bucket = isRecord(palTokens[mode]) ? (palTokens[mode] as JsonRecord) : (palTokens[mode] = {});
          for (const [tok, val] of Object.entries(patch)) {
            if (LAYER_DERIVED.has(tok)) throw new HttpError(400, `token「${tok}」由层级自动推导，请改为调整 d-* 叠加深度变量`);
            if (val === null) delete bucket[tok];
            else if (typeof val === 'string' && val.trim()) bucket[tok] = val.trim();
            else throw new HttpError(400, `tokens.${mode}.${tok} 必须是非空字符串或 null`);
          }
        }
      }

      if (args.layout !== undefined) {
        if (args.layout === null) {
          delete target.full.layout;
          delete target.base.tree;
        } else if (isRecord(args.layout)) {
          const prev = isRecord(target.full.layout) ? clone(target.full.layout) : {};
          target.full.layout = Object.assign(prev, clone(args.layout));
        }
      }

      if (isRecord(args.slots)) {
        const slotsMap = isRecord(target.full.slots) ? target.full.slots : (target.full.slots = {});
        for (const [sid, val] of Object.entries(args.slots)) {
          if (val === null) delete slotsMap[sid];
          else if (isRecord(val)) slotsMap[sid] = clone(val);
          else throw new HttpError(400, `slots.${sid} 必须是对象或 null`);
        }
      }

      if (isRecord(args.views)) {
        const viewsMap = isRecord(target.full.views) ? target.full.views : (target.full.views = {});
        for (const [vid, val] of Object.entries(args.views)) {
          if (val === null) delete viewsMap[vid];
          else if (isRecord(val)) viewsMap[vid] = clone(val);
          else throw new HttpError(400, `views.${vid} 必须是对象或 null`);
        }
      }

      if (Array.isArray(args.entryOps) && args.entryOps.length) {
        const ops: EntryOp[] = args.entryOps.map((raw, i) => {
          if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) throw new HttpError(400, `entryOps[${i}] 缺少 id`);
          if (raw.op === 'move') {
            if (typeof raw.toSlot !== 'string' || !raw.toSlot) throw new HttpError(400, `entryOps[${i}] 缺少 toSlot`);
            return { op: 'move', id: raw.id, toSlot: raw.toSlot, ...(raw.after !== undefined ? { after: raw.after as string | null } : {}) };
          }
          if (raw.op === 'open') {
            return { op: 'open', id: raw.id, target: typeof raw.target === 'string' && raw.target ? raw.target : null };
          }
          if (raw.op === 'hide') {
            return { op: 'hide', id: raw.id, hidden: !!raw.hidden };
          }
          throw new HttpError(400, `entryOps[${i}] 不支持的操作：${String(raw.op)}`);
        });
        applyEntryOps(pack, target, ops);
      }

      assertValidPdlDoc(target.full, `自定义主题 ${target.name}`);
      fillBaseSnapshot(pack, target);
      writeThemes(state);

      return {
        created,
        active: state.active,
        theme: { id: target.id, name: target.name, palette: target.palette, modified: Object.keys(target.full) },
      };
    },
  }));

  ctx.effect(entry.op({
    name: 'console.theme_activate',
    about: '切换当前激活的控制台主题（内置主题、已安装主题包或自定义主题）。',
    input: object({ id: { type: 'string', description: '目标主题 id（如 sys:1 / sys:2 / pkg:<包名> / c...）' } }, ['id']),
    http: ['POST', '/api/console/themes/activate'],
    agent: 'approve',
    loosen: 'free',
    approval: ({ id }) => ({
      title: `切换控制台主题为「${id}」`,
      target: id,
      impact: '立即将已打开的控制台切换为指定主题（跨组件包时浏览器自动重新加载）。',
    }),
    run({ id }) {
      const basePack = readBasePack();
      const state = getThemesOrDefault(basePack);
      const sysIds = new Set((Array.isArray(basePack.pdl.sysThemes) ? basePack.pdl.sysThemes : []).filter(isRecord).map((s) => String(s.id)));
      const packIds = new Set(listPacks().filter((p) => !p.builtin).map((p) => `pkg:${p.id}`));
      const customIds = new Set(state.customs.map((c) => c.id));
      if (!sysIds.has(id) && !packIds.has(id) && !customIds.has(id)) {
        throw new HttpError(404, `找不到主题 ${id}`);
      }
      state.active = id;
      writeThemes(state);
      return { active: state.active };
    },
  }));
}
