import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileMime, HttpError, isNativeFileName, object, revealFile } from 'hostlet/sdk';
import type { Ctx, ResourceChange, ResourceRef, ResourceRetention, ResourceView, ViewerCapabilities } from 'hostlet/sdk';
import { fileResource, insideFileRoot, locateFile, previewFile, projectWriteAccess, relativeFile, resourceFile, TOPIC_ROOT, topicFileRoots } from './resource.ts';
import type { FileRoot } from './resource.ts';
import { readText, TEXT_LIMIT } from './viewers.ts';
import { previewBridge } from './preview.ts';

const visibleEntry = (name: string) => name !== '.git' && name !== '.DS_Store';

function childPath(parent: string, name: string): string {
  if (!name.trim() || name === '.' || name === '..' || !visibleEntry(name) || !isNativeFileName(name)) {
    throw new HttpError(400, '请填写一个有效的文件或文件夹名称');
  }
  return join(parent, name);
}

/** Directory navigation, file tree actions, original files and static preview, all owned by works. */
export function registerProjectFiles(
  ctx: Ctx,
  dataRoot: string,
  open: (topicId: string, resource: ResourceRef, file: string, url: string) => ResourceView,
  capabilities: (path: string) => ViewerCapabilities | undefined,
  changed: (change: ResourceChange) => void,
  resolveFile: (topicId: string, resource: string) => string | undefined,
  retentionFor: (topicId: string) => (resource: ResourceRef) => ResourceRetention | undefined,
): void {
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
  ctx.effect(entry.group('files', '主题目录和引用目录里的文件，以及目录选择器'));
  const appendPreview = previewBridge(ctx);
  ctx.effect(entry.files('/p/', (suffix) => {
    const match = /^([^/]+)\/([^/]+)\/(.*)$/s.exec(suffix);
    if (!match) return;
    const [, id, key, path] = match;
    const topic = topics.get(id!);
    if (!topic || topic.deletedAt !== null) return;
    const roots = topicFileRoots(topic, topics.refsOf(topic.id));
    const root = roots.find((one) => one.root === key);
    if (root) return { dir: root.dir, path: path!, append(file, mime) {
      if (!mime.startsWith('text/html')) return;
      const at = locateFile(roots, realpathSync.native(file))!;
      return appendPreview({ topicId: topic.id, path: '/p/' + suffix,
        title: posix.basename(at.path), resource: fileResource(topic.id, at.root, at.path) });
    } };
  }, { userContent: true }));

  const id = { type: 'string', description: '主题编号' } as const;
  const rootId = { type: 'string', description: '目录引用编号，默认 0（主题目录）' } as const;
  const treePath = { type: 'string', description: '文件树中的完整路径' } as const;
  const name = { type: 'string', description: '同一目录中的单个名称' } as const;
  ctx.effect(entry.op({
    name: 'files.dirs', about: '查看一个目录的子目录和上一级，默认从用户目录开始。',
    input: object({ path: { type: 'string', description: '目录路径' } }),
    http: ['GET', '/api/fs/dirs'],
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
    input: object({ id }, ['id']), http: ['GET', '/api/topics/:id/roots'],
    run({ id }) {
      const roots = rootsOf(id);
      return roots.map((root) => ({ ...root, ...projectWriteAccess(roots, dataRoot, root.dir, true) }));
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
      if (!at) throw new HttpError(404, '这个文件不在主题目录和它引用的目录里');
      return { root: at.root.root, path: at.path, resource: fileResource(id, at.root, at.path) };
    },
  }));
  ctx.effect(entry.op({
    name: 'files.list', about: '列出指定目录下的文件和文件夹。',
    input: object({ id, root: rootId, dir: { type: 'string', description: '相对于根目录的目录路径' } }, ['id']),
    http: ['GET', '/api/topics/:id/files'],
    run({ id, root = TOPIC_ROOT, dir: path = '' }) {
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
    run({ id, root = TOPIC_ROOT, path, name }) {
      const { full, resourceAt } = treeTarget(id, root, path, 'canEdit');
      const next = childPath(dirname(full), name);
      if (full === next) return;
      // A change of case can name the same entry on a case-insensitive filesystem.
      const existing = lstatSync(next, { throwIfNoEntry: false });
      if (existing && (existing.isSymbolicLink() || realpathSync.native(next) !== realpathSync.native(full))) {
        throw new HttpError(409, '同名文件或文件夹已存在');
      }
      renameSync(full, next);
      changed({ topicId: id, kind: 'moved', resource: resourceAt(full), nextResource: resourceAt(next),
        entry: { path: full, nextPath: next } });
    },
  }));
  ctx.effect(entry.op({
    name: 'files.remove', about: '删除文件树中的文件或目录及其内容。',
    input: object({ id, root: rootId, path: treePath }, ['id', 'path']),
    http: ['DELETE', '/api/topics/:id/files'], topic: 'id',
    run({ id, root = TOPIC_ROOT, path }) {
      const { full, resourceAt } = treeTarget(id, root, path, 'canEdit');
      rmSync(full, { recursive: true });
      changed({ topicId: id, kind: 'deleted', resource: resourceAt(full), entry: { path: full } });
    },
  }));
  ctx.effect(entry.op({
    name: 'files.read', about: '查看文件类型、资源地址和预览地址，文本文件附带正文。',
    input: object({
      id, root: rootId, path: { type: 'string', description: '相对于根目录的文件路径' },
      resource: { type: 'string', description: '直接按主题文件或目录引用的资源地址读取' },
    }, ['id']),
    http: ['GET', '/api/topics/:id/file'],
    run({ id, root = TOPIC_ROOT, path = '', resource: address }) {
      const roots = rootsOf(id);
      const addressed = address === undefined ? undefined : resourceFile(id, roots, address);
      if (address !== undefined && !addressed) throw new HttpError(404, '没有这个文件位置');
      const directory = addressed?.root ?? requireRoot(roots, root);
      const requested = addressed?.path ?? path;
      const { file, attachment } = resolveInRoot(id, directory, requested);
      if (!attachment && addressed && relativeFile(addressed.boundary, file) === undefined) throw new HttpError(400, '文件超出这个资源的目录');
      const stat = statSync(file);
      if (!stat.isFile()) throw new HttpError(400, '这不是一个文件');
      const at = attachment ? { root: directory, path: requested } : locateFile(roots, file)!;
      const resource = fileResource(id, at.root, at.path);
      const url = attachment ? attachment.url : previewFile(id, at.root, at.path);
      const view = resource ? open(id, resource, file, url) : undefined;
      const inline = view?.open.inline;
      const base = { path: requested, resource, size: stat.size, modifiedAt: stat.mtimeMs, url,
        capabilities: view?.capabilities, renderer: view?.open.renderer,
        ...(view?.open.inline === 'web' ? { preview: view.open.url } : {}),
        ...(view?.open.frame ? { viewer: view.open.url } : {}) };
      if (view && !inline) return { ...base, kind: 'viewer', viewer: view.open.url };
      if (inline === 'image' || (!view && fileMime(file).startsWith('image/'))) return { ...base, kind: 'image' };
      if (inline === 'binary') return { ...base, kind: 'binary' };
      const bytes = readText(file);
      if (!view && bytes.includes(0)) return { ...base, kind: 'binary' };
      return { ...base, kind: 'text', text: bytes.toString('utf8'), truncated: stat.size > TEXT_LIMIT };
    },
  }));
  ctx.effect(entry.op({
    name: 'files.reveal', about: '在宿主的文件管理器里显示文件或打开目录。',
    input: object({ id, root: rootId, path: { type: 'string', description: '相对于根目录的路径，默认是根目录本身' }, resource: { type: 'string' } }, ['id']),
    http: ['POST', '/api/topics/:id/reveal'],
    async run({ id, root = TOPIC_ROOT, path = '', resource }) {
      const target = resource ? resolveFile(id, resource) : resolveInRoot(id, requireRoot(rootsOf(id), root), path).file;
      if (!target) throw new HttpError(404, '找不到这份文件');
      await revealFile(target, statSync(target).isDirectory());
    },
  }));
}
