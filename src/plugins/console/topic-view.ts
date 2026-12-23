import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, readSync, realpathSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import { HttpError, object, openNoFollow, Phase, renamePathSync, sendUserFile } from 'hostlet/sdk';
import type { Ctx, Topic } from 'hostlet/sdk';

const VIEW = 'view.json';
const HISTORY = '.view-history.jsonl';
const VIEW_LIMIT = 256 * 1024;
const DATA_LIMIT = 1024 * 1024;
const HISTORY_COUNT = 20;
const WATCH_DELAY = 200;
const HISTORY_LIMIT = (2 * VIEW_LIMIT + 128) * HISTORY_COUNT;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true });
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

class ViewProblem extends Error {
  readonly file: string;
  readonly code: string;
  constructor(file: string, code: string, message: string) {
    super(message);
    this.file = file;
    this.code = code;
  }
  details() { return { file: this.file, code: this.code, message: this.message }; }
}

function safeRelative(path: string): boolean {
  return !/[:\\\x00-\x1f]/.test(path)
    && path.split('/').every((part) => part && !part.startsWith('.') && !['topic.json', 'channel.jsonl', 'traces'].includes(part.toLowerCase()));
}

/** One boundary for both declared paths and their actual on-disk targets. */
function localFile(dir: string, path: string, inFiles = false): string {
  const allowed = (name: string) => safeRelative(name) && (!inFiles || name.startsWith('artifacts/'));
  if (!allowed(path)) throw new ViewProblem(path, 'path', '路径超出允许的主题文件范围');
  const actual = realpathSync(join(dir, path));
  if (!allowed(relative(dir, actual).split(sep).join('/'))) throw new ViewProblem(path, 'path', '链接指向允许范围之外的文件');
  if (!lstatSync(actual).isFile()) throw new ViewProblem(path, 'file', '需要普通文件');
  return actual;
}

function readBounded(path: string, name: string, limit: number): string {
  const fd = openNoFollow(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new ViewProblem(name, 'file', '需要普通文件');
    if (realpathSync(path) !== path) throw new ViewProblem(name, 'path', '文件路径在读取时改变');
    const tooBig = () => new ViewProblem(name, 'size', '文件超过 ' + (limit / 1024) + ' KiB');
    if (info.size > limit) throw tooBig();
    // Read from this descriptor and stop at the limit even if another process appends to it.
    const bytes = Buffer.allocUnsafe(Math.min(info.size + 1, limit + 1));
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) break;
      n += count;
    }
    if (n !== info.size || fstatSync(fd).mtimeMs !== info.mtimeMs) throw new ViewProblem(name, 'changed', '文件正在写入，稍后会重读');
    try { return decoder.decode(bytes.subarray(0, n)); }
    catch { throw new ViewProblem(name, 'encoding', '文件需要 UTF-8 编码'); }
  } finally { closeSync(fd); }
}

function describe(error: unknown, file: string) {
  if (error instanceof ViewProblem) return error.details();
  return { file, code: absent(error) ? 'missing' : 'read', message: absent(error) ? '文件不存在' : '无法读取文件' };
}

function parseJSON(text: string, name: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new ViewProblem(name, 'json', 'JSON 格式无效'); }
}

/** Disk limits and file references only. PDL vocabulary and actions are checked by the browser engine. */
function parseSpec(text: string) {
  if (Buffer.byteLength(text) > VIEW_LIMIT) throw new ViewProblem(VIEW, 'size', '文件超过 256 KiB');
  const spec = parseJSON(text, VIEW);
  if (!isRecord(spec) || !Array.isArray(spec.blocks) || (spec.version !== undefined && spec.version !== 1)) {
    throw new ViewProblem(VIEW, 'spec', '需要版本 1 的视图对象及 blocks 数组');
  }
  const frames: string[] = [];
  let count = 0;
  const visit = (node: unknown, depth: number) => {
    if (depth > 32) throw new ViewProblem(VIEW, 'depth', '视图最多嵌套 32 层');
    if (++count > 2000) throw new ViewProblem(VIEW, 'nodes', '视图最多 2000 个节点');
    if (Array.isArray(node)) node.forEach((child) => visit(child, depth + 1));
    else if (isRecord(node)) {
      if (node.type === 'frame' && typeof node.src === 'string' && node.src.startsWith('artifacts/')) frames.push(node.src);
      Object.values(node).forEach((child) => visit(child, depth + 1));
    }
  };
  visit(spec, 1);
  const data: [string, string][] = [];
  if (spec.data !== undefined) {
    if (!isRecord(spec.data)) throw new ViewProblem(VIEW, 'data', 'data 需要是数据名到文件声明的对象');
    for (const [name, decl] of Object.entries(spec.data)) {
      const file = isRecord(decl) ? decl.file : undefined;
      if (typeof file !== 'string' || !safeRelative(file) || !file.toLowerCase().endsWith('.json')) {
        throw new ViewProblem(VIEW, 'path', '数据需要是主题目录内的 JSON 文件（data.' + name + '）');
      }
      data.push([name, file]);
    }
  }
  return { spec, data, frames };
}

interface Snapshot { revision: string; text: string }

function readHistory(dir: string): Snapshot[] {
  let text;
  try { text = readBounded(join(dir, HISTORY), HISTORY, HISTORY_LIMIT); }
  catch (error) { if (absent(error)) return []; throw error; }
  return text.split('\n').filter(Boolean).slice(-HISTORY_COUNT).map((line) => {
    const item = parseJSON(line, HISTORY);
    if (!isRecord(item) || typeof item.text !== 'string' || item.revision !== digest(item.text)) {
      throw new ViewProblem(HISTORY, 'history', '历史快照无效');
    }
    return { revision: item.revision, text: item.text };
  });
}

function replace(dir: string, name: string, text: string): void {
  const temp = join(dir, '.' + name + '-' + randomUUID() + '.tmp');
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  try { renamePathSync(temp, join(dir, name)); }
  finally { if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp); }
}

function saveHistory(dir: string, history: Snapshot[]) {
  replace(dir, HISTORY, history.slice(-HISTORY_COUNT).map((s) => JSON.stringify(s) + '\n').join(''));
}

type ViewError = ReturnType<ViewProblem['details']>;
interface Disk {
  exists: boolean;
  revision: string;
  viewRevision: string | null;
  spec?: Record<string, unknown>;
  data?: Record<string, unknown>;
  error?: ViewError;
  snap?: Snapshot;
}

function inspect(dir: string, proposed?: string, observe?: (path: string) => void): Disk {
  let text: string | undefined, file = VIEW, exists = true;
  try {
    if (proposed === undefined) {
      const path = localFile(dir, VIEW);
      observe?.(VIEW);
      text = readBounded(path, VIEW, VIEW_LIMIT);
    } else text = proposed;
    const { spec, data: files, frames } = parseSpec(text);
    // Watch the declared paths even if one of the files is missing or invalid.
    if (observe) for (const [, path] of files) observe(path);
    const fingerprints = [digest(text)];
    const data = Object.fromEntries(files.map(([key, path]) => {
      file = path;
      const actual = localFile(dir, path);
      if (observe && actual !== join(dir, path)) observe(relative(dir, actual).split(sep).join('/'));
      const json = readBounded(actual, path, DATA_LIMIT);
      fingerprints.push(digest(json));
      return [key, parseJSON(json, path)];
    }));
    for (const ref of frames) {
      file = ref;
      localFile(dir, ref, true);
    }
    return { exists, spec, data, viewRevision: fingerprints[0]!, revision: digest(fingerprints.join(' ')), snap: { revision: fingerprints[0]!, text } };
  } catch (error) {
    exists = text !== undefined || !!lstatSync(join(dir, VIEW), { throwIfNoEntry: false });
    const problem = exists ? describe(error, file) : undefined;
    const viewRevision = text === undefined ? null : digest(text);
    return { exists, viewRevision, revision: digest(JSON.stringify([viewRevision, problem])), error: problem };
  }
}

function older(history: Snapshot[], current: Pick<Disk, 'viewRevision'>) {
  return history.at(-1)?.revision === current.viewRevision ? history.slice(0, -1) : history;
}

interface Watched {
  users: number;
  dir: string;
  revision?: string;
  viewRevision?: string | null;
  timer?: NodeJS.Timeout;
  dirs: Map<string, { names: Set<string>; identity: string; watcher: FSWatcher }>;
}

/** View files live with the topic. Watch directories so atomic file replacements are observed too. */
export function registerTopicViews(ctx: Ctx): void {
  ctx.when('works', (works) => works.registerTopicRecords([
    { name: 'view.json', about: '主题控制台视图与面板状态' },
    { name: '.view-history.jsonl', about: '主题最近查看文件的历史' },
  ]));
  const entry = ctx.get('entry'), push = ctx.get('push'), topics = ctx.get('topics');
  const watching = new Map<string, Watched>();
  const resolveTopic = (id: string, write = false): Topic => {
    const topic = topics.get(id);
    if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
    if (write && topic.archivedAt != null) throw new HttpError(400, '主题已归档');
    return topic;
  };

  function close(id: string, active: Watched) {
    clearTimeout(active.timer);
    for (const dir of active.dirs.values()) dir.watcher.close();
    watching.delete(id);
  }

  function watchDir(id: string, active: Watched, path: string) {
    let info;
    try { info = lstatSync(path, { throwIfNoEntry: false }); }
    catch { return; } // An existing parent still notices replacement.
    if (!info?.isDirectory()) return;
    const identity = info.dev + ':' + info.ino;
    const names = new Set<string>();
    const held = active.dirs.get(path);
    if (held?.identity === identity) { held.names = names; return names; }
    if (held) { held.watcher.close(); active.dirs.delete(path); }
    try {
      const watcher = watch(path, { persistent: false }, (_, name) => {
        if (watching.get(id) === active && (!name || active.dirs.get(path)?.names.has(name))) {
          clearTimeout(active.timer);
          active.timer = setTimeout(() => refresh(id, active), WATCH_DELAY).unref();
        }
      });
      watcher.on('error', () => {
        watcher.close();
        if (active.dirs.get(path)?.watcher === watcher) active.dirs.delete(path);
      });
      active.dirs.set(path, { names, identity, watcher });
    } catch { /* Some file systems cannot watch. turn.ended still reconciles a viewed topic. */ }
    return names;
  }

  function refresh(id: string, active: Watched) {
    clearTimeout(active.timer);
    const wanted = new Map<string, Set<string>>();
    // Arm each directory before reading its files. A replacement during setup must not go unnoticed.
    const observe = (path: string) => {
      let dir = active.dir;
      for (const segment of path.split('/')) {
        let names = wanted.get(dir);
        if (!names) {
          names = watchDir(id, active, dir);
          if (!names) break; // Never descend through missing folders or directory symlinks.
          wanted.set(dir, names);
        }
        names.add(segment);
        dir = join(dir, segment);
      }
    };
    const disk = inspect(active.dir, undefined, observe);
    if (!disk.exists && active.revision === undefined) {
      // A brief visit to a topic with no view needs no OS watcher. Check for creation after arming.
      active.timer = setTimeout(() => {
        watchDir(id, active, active.dir)?.add(VIEW);
        if (existsSync(join(active.dir, VIEW))) refresh(id, active);
      }, WATCH_DELAY).unref();
    } else observe(VIEW);
    for (const [path, held] of active.dirs) {
      if (!wanted.has(path)) { held.watcher.close(); active.dirs.delete(path); }
    }
    const previous = active.revision;
    active.revision = disk.revision;
    active.viewRevision = disk.viewRevision;
    // The topic's view as GET /api/topics/:id/view returns it, pushed under the topic: a console showing it takes it as is.
    if (previous !== undefined && previous !== disk.revision) push.send('topic.view', { op: 'replace', scope: id, items: [get(active.dir, false, disk)] }, undefined, { topic: id });
    return disk;
  }

  function follow(topic: Topic) {
    const id = topic.id;
    let active = watching.get(id);
    let disk: Disk;
    if (!active) {
      active = { users: 0, dir: realpathSync(topic.dir), dirs: new Map() };
      disk = refresh(id, active);
      watching.set(id, active);
    } else {
      // A fresh snapshot for this client must not consume a pending change for other clients.
      disk = inspect(active.dir);
    }
    const tracked = active;
    tracked.users++;
    return {
      snapshot: get(tracked.dir, false, disk),
      release: () => { if (--tracked.users === 0 && watching.get(id) === tracked) close(id, tracked); },
    };
  }

  function get(dir: string, historyRequested = false, current = inspect(dir)) {
    const { snap, ...disk } = current;
    try {
      const history = readHistory(dir);
      if (snap && history.at(-1)?.revision !== snap.revision) {
        history.push(snap);
        saveHistory(dir, history);
      }
      const candidates = older(history, disk);
      return { ...disk, canUndo: candidates.length > 0,
        ...(historyRequested ? { history: candidates.slice().reverse().map(({ revision, text }) => ({ revision, spec: parseSpec(text).spec })) } : {}) };
    } catch (error) {
      return { ...disk, error: disk.error || describe(error, HISTORY), canUndo: false };
    }
  }

  ctx.effect(() => { for (const [id, active] of watching) close(id, active); });
  ctx.on('topic.updated', ({ topic }) => {
    const active = watching.get(topic.id);
    if (active && topic.deletedAt) close(topic.id, active);
  });
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) {
      const active = watching.get(turn.topicId);
      if (active) refresh(turn.topicId, active);
    },
    get: () => ({
      title: '回合结束后刷新正在查看的主题自定义 PDL 视图数据',
      when: '有控制台客户端正在打开该主题自定义视图时',
    }),
  });

  ctx.effect(entry.group('topic_view', '主题自己的 PDL 视图和本地数据'));
  const id = { type: 'string' } as const;
  ctx.effect(entry.op({
    name: 'topic_view.get', about: '读取主题视图、本地数据和可撤销的版本。',
    input: object({ id, history: { type: 'boolean' } }, ['id']), http: ['GET', '/api/topics/:id/view'],
    run: ({ id, history }) => get(realpathSync(resolveTopic(id).dir), history),
  }));
  ctx.effect(entry.op({
    name: 'topic_view.put', about: '保存主题的 PDL 视图声明。',
    input: { type: 'object', properties: { id }, required: ['id'], additionalProperties: true },
    http: ['PUT', '/api/topics/:id/view'], maxBody: VIEW_LIMIT,
    run({ id, ...spec }) {
      const dir = realpathSync(resolveTopic(id, true).dir);
      const current = inspect(dir), saved = inspect(dir, JSON.stringify(spec, null, 2) + '\n');
      if (saved.error) return { ...get(dir), error: saved.error };
      const history = readHistory(dir);
      if (current.snap && history.at(-1)?.revision !== current.snap.revision) saveHistory(dir, history.concat(current.snap));
      replace(dir, VIEW, saved.snap!.text);
      return get(dir);
    },
  }));
  ctx.effect(entry.op({
    name: 'topic_view.undo', about: '恢复这个主题的一版视图声明。',
    input: object({ id, revision: { type: 'string' }, expect: { type: ['string', 'null'] } }, ['id']), http: ['POST', '/api/topics/:id/view/undo'],
    run({ id, revision, expect }) {
      const dir = realpathSync(resolveTopic(id, true).dir), current = inspect(dir);
      if (expect !== undefined && current.viewRevision !== expect) throw new HttpError(409, '视图又有改动，请重读后再撤销');
      const candidates = older(readHistory(dir), current);
      const at = revision ? candidates.findLastIndex((s) => s.revision === revision) : candidates.length - 1;
      const saved = candidates[at];
      if (!saved) throw new HttpError(400, '没有可回滚的版本');
      const disk = inspect(dir, saved.text);
      if (disk.error) return { ...get(dir), error: disk.error };
      replace(dir, VIEW, saved.text);
      saveHistory(dir, candidates.slice(0, at + 1));
      return get(dir);
    }
  }));
  ctx.effect(entry.op({
    name: 'topic_view.watch', about: '为打开的控制台连接订阅主题视图变更。',
    input: object({ client: { type: 'string' }, topicId: { type: ['string', 'null'] } }, ['client', 'topicId']),
    http: ['PUT', '/api/console/view/watch'],
    run({ client, topicId }) {
      const topic = topicId ? resolveTopic(topicId) : null;
      let snapshot: ReturnType<typeof get> | null = null;
      const watching = push.follow(client, 'topic.view', topic ? () => {
        const subscription = follow(topic);
        snapshot = subscription.snapshot;
        return subscription.release;
      } : undefined);
      return { watching, snapshot };
    },
  }));
  ctx.effect(entry.route('GET', '/api/topics/:id/view/files/:path', ({ params, raw, res }) => {
    const dir = realpathSync(resolveTopic(params.id!).dir);
    let file;
    try { file = localFile(dir, params.path!, true); }
    catch (error) { const problem = describe(error, params.path!); throw new HttpError(problem.code === 'missing' ? 404 : 400, problem.message); }
    return sendUserFile(res, file, raw);
  }));
}
