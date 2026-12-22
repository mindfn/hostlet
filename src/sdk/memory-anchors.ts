import type { TurnContext } from '../core/a2a-types.ts';
import type { Ctx, Runtime } from '../runtime/runtime.ts';
import { Phase } from './hooks.ts';
import type { RankedDoc } from './contracts.ts';
import { isMemoryArtifact, memorySummaryId } from './memory-origin.ts';

const DAY = 86_400_000;
const DEADLINE_MS = 200;
const WORDS = /(?<![A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const OPAQUE = /^(?:msg|mem|turn|plan|top|note|job)_[\w-]+$/i;
const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'error', 'string', 'number', 'object', 'boolean']);
const FILE_EXTENSIONS = /\.(?:md|txt|jsonl?|ts|tsx|jsx?|py|sh|yaml|yml|toml|lock|log)$/i;
const cooldowns = new WeakMap<Runtime, Map<string, number>>();

type Cue = { name: string; rank: number; generic: boolean };
type Anchor = {
  id: string;
  topicId: string | null;
  title: string;
  at: number;
  quality: number;
  cue: string;
  order: number;
  resource?: string;
  url?: string;
  filename?: string;
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenPattern = (name: string) => new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(name)}(?![A-Za-z0-9_.-])`, 'i');

function clean(text: string, max: number): string {
  const compact = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...compact];
  return chars.length > max ? chars.slice(0, max).join('') : compact;
}

function usableIdentifier(name: string): boolean {
  if (name.length < 3 || name.length > 64 || OPAQUE.test(name) || FILE_EXTENSIONS.test(name)) return false;
  const lower = name.toLowerCase();
  if (LITERALS.has(lower) || (/^[0-9a-f]+$/i.test(name) && name.length >= 7)) return false;
  return true;
}

function addressedText(init: TurnContext): string {
  const addressed = new Set(init.addressed);
  return init.messages.filter((message) => addressed.has(message.id)).map((message) =>
    message.content
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/```[\s\S]*$/g, ' ')
      .replace(/\[([^\]\n]*)\]\([^)\n]+\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  ).join('\n');
}

function extractCues(init: TurnContext, ctx: Ctx): Cue[] {
  const text = addressedText(init);
  if (!text.trim()) return [];
  const tools = new Set((ctx.when('tools')?.servers(init.topicId) ?? []).flatMap((server) => server.tools.map((tool) => tool.name.toLowerCase())));
  const plugins = new Set(ctx.runtime.list().map((plugin) => plugin.name.toLowerCase()));
  const cues = new Map<string, Cue>();
  for (const match of text.matchAll(WORDS)) {
    const name = match[1]!;
    if (!usableIdentifier(name)) continue;
    const key = name.toLowerCase();
    const at = match.index!;
    const backticked = text[at - 1] === '`' && text[at + name.length] === '`';
    const tool = tools.has(key);
    const plugin = plugins.has(key);
    if (!backticked && !tool && !plugin) continue;
    const structured = /[._-]/.test(name);
    if (plugin && !tool && !structured && !backticked) {
      const escaped = escapeRegExp(name);
      const explicit = new RegExp(`(?:plugin|插件)\\s*${escaped}|${escaped}\\s*(?:plugin|插件)`, 'i').test(text);
      if (!explicit) continue;
    }
    const rank = tool ? 0 : structured ? 1 : plugin ? 2 : 3;
    const generic = !tool && !plugin && !structured;
    const existing = cues.get(key);
    if (existing) {
      existing.rank = Math.min(existing.rank, rank);
      existing.generic &&= generic;
    } else {
      cues.set(key, { name, rank, generic });
    }
  }
  return [...cues.values()].sort((a, b) => a.rank - b.rank).slice(0, 2);
}

function floorVisibleText(init: TurnContext, ctx: Ctx): string | undefined {
  const chunks = init.messages.map((message) => message.content);
  const addressed = new Set(init.addressed);
  const latest = new Map<string, typeof init.messages[number]>();
  for (const message of init.messages) {
    if (!addressed.has(message.id)) continue;
    const floor = message.thread ?? message.id;
    const current = latest.get(floor);
    if (!current || (message.seq ?? 0) > (current.seq ?? 0)) latest.set(floor, message);
  }
  const reader = ctx.get('messages').forMember(init.member.id);
  for (const message of latest.values()) {
    let before = (message.seq ?? 0) + 1;
    for (let count = 0; count < 3 && before > 0; count++) {
      const page = reader.page(init.topicId, { thread: message.id, before, limit: 200 });
      for (const item of page) chunks.push(item.content);
      const first = page[0];
      if (page.length < 200 || !first?.floorEarlier || first.seq === null) break;
      if (count === 2) return undefined;
      before = first.seq;
    }
  }
  return chunks.join('\n');
}

function alreadyPresent(visible: string, anchor: Anchor): boolean {
  if (visible.includes(anchor.id)) return true;
  if (anchor.resource && (visible.includes(anchor.resource) || visible.includes(encodeURIComponent(anchor.resource)))) return true;
  if (anchor.url && visible.includes(anchor.url)) return true;
  if (anchor.filename && anchor.filename !== 'summary.md' && visible.includes(anchor.filename)) return true;
  const title = clean(anchor.title, 48);
  return title.length >= 8 && title.toLowerCase() !== anchor.cue.toLowerCase() && visible.includes(title);
}

function liveTopic(doc: RankedDoc, ctx: Ctx): boolean {
  if (doc.topicId === null) return true;
  const topics = ctx.get('topics');
  const topic = topics.get(doc.topicId);
  return !!topic && topic.deletedAt === null && !topics.isArchived(doc.topicId);
}

function markdownHeadings(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const title = /^ {0,3}#{1,3}[ \t]+(.+?)[ \t]*$/.exec(line)?.[1];
    return title ? [title.replace(/[ \t]+#+$/, '')] : [];
  });
}

function fileStem(path: string): string {
  return (path.split('/').at(-1) ?? path).replace(/\.[^.]+$/, '');
}

// Exact local titles precede incidental references in a broad local RFC.
function candidate(doc: RankedDoc, cue: Cue, init: TurnContext, ctx: Ctx, order: number): Anchor | undefined {
  if (doc.state !== 'active' || !liveTopic(doc, ctx)) return;
  const exact = tokenPattern(cue.name);
  const local = doc.topicId !== null && doc.topicId === init.topicId;
  if (cue.generic && !local && doc.topicId !== null) return; // Unregistered single words do not cross topics.
  let title = clean(doc.title, 48);
  let at = doc.updatedAt;
  let quality = 9;
  let id = doc.id;
  let url = doc.origin.url;

  if (doc.kind === 'note') {
    const note = ctx.when('notes')?.get(doc.id);
    if (!note || note.state !== 'active' || note.replacedBy) return;
    const titleHit = !!note.title && exact.test(note.title);
    const bodyHit = !cue.generic && exact.test(note.text);
    if (!titleHit && !bodyHit) return;
    if (!note.title && bodyHit && !local && note.topicId !== null) return;
    title = note.title ? clean(note.title, 48) : `笔记 · ${clean(cue.name, 24)}`;
    at = note.updatedAt;
    quality = titleHit ? (local ? 0 : 2) : (local || note.topicId === null ? 3 : 4);
  } else if (doc.kind === 'file') {
    const path = doc.origin.doc;
    if (!path || !isMemoryArtifact(path) || /archive|draft|归档|草稿|草案|沿革/i.test(path + ' ' + doc.title)) return;
    const stem = fileStem(path);
    const headings = markdownHeadings(doc.text);
    const stemHit = exact.test(stem) || exact.test(doc.title);
    const firstHeadingHit = !!headings[0] && exact.test(headings[0]);
    const rfc = /rfc/i.test(path + ' ' + doc.title + ' ' + (headings[0] ?? ''));
    const headingHit = headings.some((heading) => exact.test(heading));
    const inlineHit = cue.generic && new RegExp('`' + escapeRegExp(cue.name) + '`', 'i').test(doc.text);
    const bodyHit = local && exact.test(doc.text) && (!cue.generic || (rfc && inlineHit));
    if (local) {
      if (stemHit || firstHeadingHit) quality = 0;
      else if (bodyHit) quality = rfc ? 1 : 3;
      else return;
    } else {
      if (stemHit || firstHeadingHit) quality = 2;
      else if (rfc && headingHit) quality = 4;
      else return;
    }
  } else if (doc.kind === 'page') {
    if (doc.id === memorySummaryId(doc.topicId ?? '')) {
      if (!doc.topicId || local || !exact.test(doc.text)) return;
      quality = 4;
    } else {
      const rows = doc.meta?.rowAnchors;
      if (!rows || (init.opening && local)) return;
      const row = Object.entries(rows).find(([rowId, anchor]) => doc.origin.rowAddresses?.[rowId] && exact.test(anchor.title));
      if (!row) return;
      id = row[0];
      title = clean(row[1].title, 48);
      at = row[1].at;
      quality = local ? 0 : 2;
      url = doc.origin.rowAddresses?.[row[0]] ?? url;
    }
  } else {
    return;
  }
  if (/[\u0000-\u001f\u007f]/.test(id)) return;
  return { id, topicId: doc.topicId, title, at, quality, cue: cue.name, order, resource: doc.origin.resource, url, filename: doc.origin.doc?.split('/').at(-1) };
}

function bestPerCue(init: TurnContext, cue: Cue, hits: RankedDoc[], ctx: Ctx): Anchor[] {
  const anchors = new Map<string, Anchor>();
  const seenDocs = new Set<string>();
  for (const doc of hits) {
    if (seenDocs.has(doc.id)) continue;
    seenDocs.add(doc.id);
    const anchor = candidate(doc, cue, init, ctx, anchors.size);
    if (anchor && !anchors.has(anchor.id)) anchors.set(anchor.id, anchor);
  }
  const sorted = [...anchors.values()].sort((a, b) => a.quality - b.quality || b.at - a.at || a.order - b.order);
  const best = sorted[0]?.quality;
  return best === 0 || best === 2 ? sorted.filter((anchor) => anchor.quality === best).slice(0, 3) : sorted.slice(0, 1);
}

async function collect(init: TurnContext, cues: Cue[], lookup: (name: string, topicId: string, deadline: number) => Promise<RankedDoc[]>, ctx: Ctx): Promise<Anchor[] | undefined> {
  const deadline = performance.now() + DEADLINE_MS;
  const chosen = new Map<string, Anchor>();
  const perCue: Anchor[] = [];
  for (const [index, cue] of cues.entries()) {
    if (performance.now() >= deadline) break;
    let hits: RankedDoc[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<RankedDoc[]>((resolve) => {
        timer = setTimeout(() => resolve([]), Math.max(0, deadline - performance.now()));
        timer.unref();
      });
      hits = await Promise.race([lookup(cue.name, init.topicId, deadline), expired]);
    } catch (error) {
      ctx.runtime.onError('memory anchors', error);
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const best = bestPerCue(init, cue, hits, ctx);
    perCue.push(...best);
    if (index === 0 && best.some((anchor) => anchor.topicId === init.topicId && anchor.quality <= 3)) break;
  }
  if (!perCue.length) return [];
  const visible = floorVisibleText(init, ctx);
  if (visible === undefined) return [];
  for (const anchor of perCue) {
    const previous = chosen.get(anchor.id);
    if (!previous || anchor.quality < previous.quality) chosen.set(anchor.id, anchor);
  }
  return [...chosen.values()]
    .filter((anchor) => !alreadyPresent(visible, anchor))
    .sort((a, b) => a.quality - b.quality || b.at - a.at || a.id.localeCompare(b.id))
    .slice(0, 3);
}

/** Add bounded, verify-only memory pointers for explicit identifiers in newly addressed input. */
export function mountMemoryAnchors(ctx: Ctx, lookup: (name: string, topicId: string, deadline: number) => Promise<RankedDoc[]>): void {
  const pending = new Map<string, { topicId: string; memberId: string; ids: string[] }>();

  const committed = () => {
    let map = cooldowns.get(ctx.runtime);
    if (!map) {
      map = new Map();
      cooldowns.set(ctx.runtime, map);
    }
    const now = Date.now();
    for (const [key, at] of map) if (now - at >= DAY) map.delete(key);
    return map;
  };

  ctx.use({
    phase: Phase.TURN_DISPATCHED,
    handle({ turnId }) {
      const item = pending.get(turnId);
      if (!item) return;
      const map = committed();
      const now = Date.now();
      for (const id of item.ids) map.set(`${item.memberId}\0${item.topicId}\0${id}`, now);
      pending.delete(turnId);
    },
    get: () => ({
      title: '确认本轮附带的记忆线索已投递，计入 24 小时冷却期',
      when: '本轮附带了记忆线索且实际分发时',
    }),
  });
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) {
      pending.delete(turn.id);
    },
    get: () => ({
      title: '清理未分发的记忆线索暂存状态',
      when: '成员回合结束后',
    }),
  });

  ctx.use({
    phase: Phase.TURN_CONTEXT,
    async handle(init) {
      pending.delete(init.turnId);
      if (init.append || !init.addressed.length || !ctx.get('topics').pluginEnabled(init.topicId, ctx.name)) return;
      try {
        const cues = extractCues(init, ctx);
        if (!cues.length) return;
        const anchors = await collect(init, cues, lookup, ctx);
        if (!anchors?.length) return;
        const map = committed();
        const now = Date.now();
        const fresh = anchors.filter((anchor) => {
          const at = map.get(`${init.member.id}\0${init.topicId}\0${anchor.id}`);
          return at === undefined || now - at >= DAY;
        });
        if (!fresh.length) return;
        const en = ctx.get('i18n').lang() === 'en';
        const heading = en ? 'Memory pointers: verify only, originals unread' : '记忆线索：仅供核对，未读原文';
        const lines = fresh.map((anchor) => {
          const topic = anchor.topicId === null ? '全局' : clean(ctx.get('topics').get(anchor.topicId)?.title ?? anchor.topicId, 24);
          return `- ${anchor.id} · ${topic} · ${new Date(anchor.at).toISOString().slice(0, 10)} · ${anchor.title}`;
        });
        init.addClue({
          heading,
          lines,
          included(count) {
            if (count) pending.set(init.turnId, {
              topicId: init.topicId, memberId: init.member.id,
              ids: fresh.slice(0, count).map((anchor) => anchor.id),
            });
          },
        });
      } catch (error) {
        ctx.runtime.onError('memory anchors', error);
      }
    },
    get: () => ({
      title: '为新点名里的显式标识符最多补三条记忆线索',
      when: '非追加输入；同名同成员同主题 24 小时内不重复',
    }),
  });
}
