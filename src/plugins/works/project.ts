import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { createFileLock, HttpError, isNativeFileName, object, queryScope, removePath, renamePath, resourceField, revealFile } from 'hostlet/sdk';
import type { Ctx, ResourceChange, ResourceRef, ResourceRetention, ResourceView, ViewerCapabilities } from 'hostlet/sdk';
import { fileResource, insideFileRoot, locateFile, previewFile, projectWriteAccess, relativeFile, TOPIC_ROOT, topicFileRoots } from './resource.ts';
import type { FileRoot } from './resource.ts';
import { isOfficePath, readText, TEXT_LIMIT } from './viewers.ts';
import { previewBridge } from './preview.ts';

const visibleEntry = (name: string) => name !== '.git' && name !== '.DS_Store';
const zipFileHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function childPath(parent: string, name: string): string {
  if (!name.trim() || name === '.' || name === '..' || !visibleEntry(name) || !isNativeFileName(name)) {
    throw new HttpError(400, '请填写一个有效的文件或文件夹名称');
  }
  return join(parent, name);
}

/** What works tells the folder listings it pushes. */
export interface ProjectListings {
  /** A file or folder changed: the listings it shows in, in every topic whose roots hold it (all of its topic's when it has no path). */
  filesChanged(change: ResourceChange): void;
  /** The roots of the topics it accepts may have changed (references, parent, trash): their roots and listings. */
  topicsMoved(accepts: (topicId: string) => boolean): void;
  /** What a viewer can do with a file changed: every listing. */
  viewersChanged(): void;
}

/** Directory navigation, file tree actions, original files and static preview, all owned by works. */
export function registerProjectFiles(
  ctx: Ctx,
  dataRoot: string,
  open: (topicId: string, resource: ResourceRef, file: string, url: string) => ResourceView,
  capabilities: (path: string) => ViewerCapabilities | undefined,
  changed: (change: ResourceChange) => void,
  resolveFile: (topicId: string, resource: string) => { file: string; path: string; view: ResourceView } | undefined,
  locateWorkFile: (topicId: string, file: string) => ResourceRef | undefined,
  retentionFor: (topicId: string) => (resource: ResourceRef) => ResourceRetention | undefined,
): ProjectListings {
  const topics = ctx.get('topics'), entry = ctx.get('entry'), messages = ctx.get('messages');
  const needTopic = (id: string) => {
    const topic = topics.get(id);
    if (!topic || topic.deletedAt !== null) throw new HttpError(404, '没有这个主题');
    return topic;
  };
  const rootsOf = (id: string) => topicFileRoots(needTopic(id), topics.refsOf(id));
  const requireRoot = (roots: FileRoot[], key: string) => {
    const root = roots.find((one) => one.root === key);
    if (!root) throw new HttpError(404, '没有这个目录');
    return root;
  };
  const resolveInRoot = (id: string, root: FileRoot, path: string) => {
    const attachment = root.root === TOPIC_ROOT && messages.attachment(id, path);
    const file = attachment ? attachment.file : insideFileRoot(root.dir, path);
    if (!file) throw new HttpError(404, '附件不存在或原件已不可读');
    return { file, attachment };
  };
  const treeTarget = (id: string, root: string, path: string, action: 'canEdit' | 'canMkdir') => {
    const topic = needTopic(id);
    if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
    const roots = topicFileRoots(topic, topics.refsOf(id));
    if (!isAbsolute(path)) throw new HttpError(400, '请填写操作目标的完整路径');
    const full = insideFileRoot(requireRoot(roots, root).dir, path);
    if (full !== path) throw new HttpError(400, '请选择文件树中的原始位置');
    const stat = statSync(full);
    if (!(stat.isFile() || stat.isDirectory()) || !projectWriteAccess(roots, dataRoot, full, stat.isDirectory())[action]) {
      throw new HttpError(403, '这个位置不允许执行该操作');
    }
    const resourceAt = (path: string) => {
      const at = locateFile(roots, path)!;
      return fileResource(id, at.root, at.path);
    };
    return { full, resourceAt };
  };
  /* The roots and folder listings a console holds, pushed as scoped collections in the shapes GET /roots and GET
     /files return: `works.roots` per topic, `works.files` per queryScope({ id, root, dir }). A topic gone or a folder
     no longer there lists nothing. */
  const push = ctx.get('push');
  const fileLock = createFileLock();
  const live = (id: string) => { const topic = topics.get(id); return !!topic && topic.deletedAt === null; };
  const listRoots = (id: string) => {
    const roots = rootsOf(id);
    return roots.map((root) => ({ ...root, ...projectWriteAccess(roots, dataRoot, root.dir, true) }));
  };
  const listFiles = (id: string, root: string, path: string) => {
    const roots = rootsOf(id);
    const directory = requireRoot(roots, root);
    const folder = insideFileRoot(directory.dir, path);
    if (!statSync(folder).isDirectory()) throw new HttpError(400, '这不是一个文件夹');
    const retentionOf = retentionFor(id);
    return readdirSync(folder, { withFileTypes: true })
      .filter((e) => visibleEntry(e.name))
      .map((e) => {
        const full = join(folder, e.name);
        const stat = statSync(full, { throwIfNoEntry: false });
        const real = stat && e.isSymbolicLink() ? realpathSync.native(full) : full;
        const at = stat && relativeFile(directory.dir, real) !== undefined ? locateFile(roots, real) : undefined;
        const isDir = stat?.isDirectory() ?? false;
        const resource = at && fileResource(id, at.root, at.path);
        const regular = e.isFile() || e.isDirectory();
        const access = regular && projectWriteAccess(roots, dataRoot, full, isDir);
        const retention = regular && resource ? retentionOf(resource) : undefined;
        return { name: e.name, path: relativeFile(directory.dir, full), fullPath: full, resource, retention, ...access,
          dir: isDir, ...(isDir ? {} : { size: stat?.size ?? 0, capabilities: resource && capabilities(real) }) };
      })
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  };
  const folderScope = (id: string, root: string, dir: string) => queryScope({ id, root, dir });
  const parseScope = (scope: string) => {
    const query = new URLSearchParams(scope);
    return { id: query.get('id') ?? '', root: query.get('root') ?? TOPIC_ROOT, dir: query.get('dir') ?? '' };
  };
  const gone = (error: unknown) => error instanceof HttpError || ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
  const rootsView = push.scoped('works.roots', { list: (id) => live(id) ? listRoots(id) : [] });
  const filesView = push.scoped('works.files', {
    list(scope) {
      const { id, root, dir } = parseScope(scope);
      if (!live(id)) return [];
      try { return listFiles(id, root, dir); } catch (error) { if (gone(error)) return []; throw error; }
    },
  });
  /* The folder a listing shows, as a full path (undefined when its topic or root is gone). */
  const folderOf = (scope: string) => {
    const { id, root, dir } = parseScope(scope);
    const topic = topics.get(id);
    if (!topic || topic.deletedAt !== null) return;
    const base = topicFileRoots(topic, topics.refsOf(id)).find((one) => one.root === root);
    return base && (dir ? join(base.dir, dir) : base.dir);
  };

  ctx.effect(entry.group('files', '主题目录和引用目录里的文件，以及目录选择器'));
  const appendPreview = previewBridge(ctx);
  ctx.effect(entry.files('/p/', (suffix) => {
    const match = /^([^/]+)\/([^/]+)\/(.*)$/s.exec(suffix);
    if (!match) return;
    let id: string, key: string;
    try {
      id = decodeURIComponent(match[1]!);
      key = decodeURIComponent(match[2]!);
    } catch { return; }
    const path = match[3]!;
    const topic = topics.get(id);
    if (!topic || topic.deletedAt !== null) return;
    const roots = topicFileRoots(topic, topics.refsOf(topic.id));
    const root = roots.find((one) => one.root === key);
    if (root) return { dir: root.dir, path, append(file, mime) {
      if (!mime.startsWith('text/html')) return;
      const at = locateFile(roots, realpathSync.native(file))!;
      return appendPreview({ topicId: topic.id, path: '/p/' + suffix,
        title: posix.basename(at.path), resource: fileResource(topic.id, at.root, at.path) });
    } };
  }, { userContent: true, topic: (path) => decodeURIComponent(path.split('/')[2] ?? '') }));

  const id = { type: 'string', description: '主题编号' } as const;
  const rootId = { type: 'string', description: '目录引用编号，默认 0（主题目录）' } as const;
  const treePath = { type: 'string', description: '文件树中的完整路径' } as const;
  const name = { type: 'string', description: '同一目录中的单个名称' } as const;
  ctx.effect(entry.op({
    name: 'files.dirs', about: '查看一个目录的子目录和上一级，默认从用户目录开始。',
    input: object({ path: { type: 'string', description: '目录路径' } }),
    scope: 'host', http: ['GET', '/api/fs/dirs'],
    run({ path: given }) {
      const path = resolve(given || homedir());
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new HttpError(400, `没有这个目录：${path}`);
      try {
        const dirs = readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
        return { path, parent: dirname(path) === path ? null : dirname(path), dirs };
      } catch {
        throw new HttpError(400, `读不了这个目录：${path}`);
      }
    },
  }));
  ctx.effect(entry.op({
    name: 'files.roots', about: '列出主题目录及引用目录的编号、名字和路径。',
    input: object({ id }, ['id']), http: ['GET', '/api/topics/:id/roots'], topic: 'id', agent: true,
    run({ id }) {
      needTopic(id);
      return rootsView.read(id);
    },
  }));
  ctx.effect(entry.op({
    name: 'files.locate', about: '根据文件的完整路径找它所在的目录、相对路径和资源地址。',
    input: object({ id, path: { type: 'string', description: '文件的完整路径' } }, ['id', 'path']),
    http: ['GET', '/api/topics/:id/locate'],
    run({ id, path }) {
      if (!isAbsolute(path)) throw new HttpError(400, '请填写文件的完整路径');
      const real = existsSync(path) ? realpathSync.native(path) : path;
      const at = locateFile(rootsOf(id), real);
      if (at) return { root: at.root.root, path: at.path, resource: fileResource(id, at.root, at.path) };
      const resource = locateWorkFile(id, real);
      if (resource) return { resource };
      throw new HttpError(404, '当前主题无法读取这个文件');
    },
  }));
  ctx.effect(entry.op({
    name: 'files.list', about: '列出指定目录下的文件和文件夹。',
    input: object({ id, root: rootId, dir: { type: 'string', description: '相对于根目录的目录路径' } }, ['id']),
    http: ['GET', '/api/topics/:id/files'], topic: 'id', agent: true,
    run({ id, root = TOPIC_ROOT, dir: path = '' }) {
      const folder = insideFileRoot(requireRoot(rootsOf(id), root).dir, path);
      if (!statSync(folder).isDirectory()) throw new HttpError(400, '这不是一个文件夹');
      return filesView.read(folderScope(id, root, path));
    },
  }));
  ctx.effect(entry.op({
    name: 'files.mkdir', about: '在文件树选定的目录里新建子目录。',
    input: object({ id, root: rootId, path: treePath, name }, ['id', 'path', 'name']),
    http: ['POST', '/api/topics/:id/files/mkdir'], topic: 'id',
    run({ id, root = TOPIC_ROOT, path, name }) {
      const { full, resourceAt } = treeTarget(id, root, path, 'canMkdir');
      const child = childPath(full, name);
      if (lstatSync(child, { throwIfNoEntry: false })) throw new HttpError(409, '同名文件或文件夹已存在');
      mkdirSync(child);
      changed({ topicId: id, kind: 'created', resource: resourceAt(child), entry: { path: child } });
    },
  }));
  ctx.effect(entry.op({
    name: 'files.rename', about: '重命名文件树中的文件或目录。',
    input: object({ id, root: rootId, path: treePath, name }, ['id', 'path', 'name']),
    http: ['POST', '/api/topics/:id/files/rename'], topic: 'id',
    async run({ id, root = TOPIC_ROOT, path, name }) {
      const initial = treeTarget(id, root, path, 'canEdit');
      const next = childPath(dirname(initial.full), name);
      if (initial.full === next) return;
      await fileLock([initial.full, next], async () => {
        const { full, resourceAt } = treeTarget(id, root, path, 'canEdit');
        const ensureFree = () => {
          // A change of case can name the same entry on a case-insensitive filesystem.
          const existing = lstatSync(next, { throwIfNoEntry: false });
          if (existing && (existing.isSymbolicLink() || realpathSync.native(next) !== realpathSync.native(full))) {
            throw new HttpError(409, '同名文件或文件夹已存在');
          }
        };
        await renamePath(full, next, { prepare: ensureFree });
        changed({ topicId: id, kind: 'moved', resource: resourceAt(full), nextResource: resourceAt(next),
          entry: { path: full, nextPath: next } });
      });
    },
  }));
  ctx.effect(entry.op({
    name: 'files.remove', about: '删除文件树中的文件或目录及其内容。',
    input: object({ id, root: rootId, path: treePath }, ['id', 'path']),
    http: ['DELETE', '/api/topics/:id/files'], topic: 'id',
    async run({ id, root = TOPIC_ROOT, path }) {
      const { full } = treeTarget(id, root, path, 'canEdit');
      await fileLock(full, async () => {
        const { full: current, resourceAt } = treeTarget(id, root, path, 'canEdit');
        await removePath(current, { recursive: true });
        changed({ topicId: id, kind: 'deleted', resource: resourceAt(current), entry: { path: current } });
      });
    },
  }));
  ctx.effect(entry.op({
    name: 'files.read', about: '查看文件类型、资源地址和预览地址，文本文件附带正文。',
    input: object({
      id, root: rootId, path: { type: 'string', description: '相对于根目录的文件路径' },
      resource: resourceField,
    }, ['id']),
    http: ['GET', '/api/topics/:id/file'], topic: 'id', agent: true,
    run({ id, root = TOPIC_ROOT, path = '', resource: address }) {
      if (address !== undefined) {
        const target = resolveFile(id, address);
        if (!target) throw new HttpError(404, '没有这个文件位置');
        return readFile(target.file, target.path, statSync(target.file), target.view);
      }
      const roots = rootsOf(id), directory = requireRoot(roots, root);
      const { file, attachment } = resolveInRoot(id, directory, path);
      const stat = statSync(file);
      if (!stat.isFile()) throw new HttpError(400, '这不是一个文件');
      const at = attachment ? { root: directory, path } : locateFile(roots, file)!;
      const resource = fileResource(id, at.root, at.path);
      const url = attachment ? attachment.url : previewFile(id, at.root, at.path);
      return readFile(file, path, stat, open(id, resource, file, url));
    },
  }));
  ctx.effect(entry.op({
    name: 'files.reveal', about: '在宿主的文件管理器里显示文件或打开目录。',
    input: object({ id, root: rootId, path: { type: 'string', description: '相对于根目录的路径，默认是根目录本身' }, resource: { type: 'string' } }, ['id']),
    http: ['POST', '/api/topics/:id/reveal'], archived: true,
    async run({ id, root = TOPIC_ROOT, path = '', resource }) {
      const target = resource ? resolveFile(id, resource)?.file : resolveInRoot(id, requireRoot(rootsOf(id), root), path).file;
      if (!target) throw new HttpError(404, '找不到这份文件');
      await revealFile(target, statSync(target).isDirectory());
    },
  }));
  ctx.effect(entry.op({
    name: 'files.open', about: '从本机控制台用系统默认应用打开 Office 原件。',
    input: object({ id, resource: resourceField }, ['id', 'resource']),
    http: ['POST', '/api/topics/:id/open'],
    localPage: 'local-listener',
    async run({ id, resource }) {
      const found = resolveFile(id, resource);
      if (!found) throw new HttpError(404, '找不到这份文件');
      const file = realpathSync.native(found.file);
      if (!isOfficePath(file) || !readText(file, zipFileHeader.length).equals(zipFileHeader)) {
        throw new HttpError(415, '仅支持直接打开有效且未加密的 DOCX、XLSX 和 PPTX 原件');
      }
      await revealFile(file, true);
    },
  }));
  return {
    filesChanged(change) {
      const paths = [change.entry?.path, change.entry?.nextPath].filter((one): one is string => !!one);
      filesView.sync(paths.length ? (scope) => {
        const folder = folderOf(scope);
        return !!folder && paths.some((path) => dirname(path) === folder || path === folder || folder.startsWith(path + sep));
      } : (scope) => parseScope(scope).id === change.topicId);
    },
    topicsMoved(accepts) {
      rootsView.sync(accepts);
      filesView.sync((scope) => accepts(parseScope(scope).id));
    },
    viewersChanged() { filesView.sync(); },
  };
}

function readFile(file: string, path: string, stat: Stats, view: ResourceView) {
  const { resource, url, capabilities, open } = view;
  const base = { path, resource, size: stat.size, modifiedAt: stat.mtimeMs, url, capabilities, renderer: open.renderer,
    ...(open.frame ? { viewer: open.url } : {}) };
  if (!open.inline) return { ...base, kind: 'viewer', viewer: open.url };
  if (open.inline === 'image' || open.inline === 'binary') return { ...base, kind: open.inline };
  return { ...base, kind: 'text', text: readText(file).toString('utf8'), truncated: stat.size > TEXT_LIMIT };
}
