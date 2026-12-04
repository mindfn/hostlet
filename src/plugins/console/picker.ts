import { pathToFileURL } from 'node:url';
import { HttpError, log, ltext, object, pickDirectory, pickFiles } from 'hostlet/sdk';
import type { Ctx } from 'hostlet/sdk';

export function registerPathPickers(ctx: Ctx): void {
  const language = ctx.get('i18n');
  ctx.effect(language.register('host', {
    zh: { err: { directoryPick: '无法打开系统目录选择器。', filePick: '无法读取系统文件选择器的结果。' } },
    en: { err: { directoryPick: 'Could not open the system folder picker.', filePick: 'Could not read the system file picker result.' } },
  }));
  const entry = ctx.get('entry');
  ctx.effect(entry.op({
    name: 'console.pick_directory',
    about: '在本机打开系统原生目录选择器，返回选中的完整目录路径；取消时返回 null。',
    input: object({
      title: { type: 'string' },
      initial: { type: 'string' },
    }),
    http: ['POST', '/api/console/directory/pick'],
    localPage: true,
    async run({ title, initial }) {
      const prompt = (title ?? '').trim() || (language.lang() === 'en' ? 'Choose folder' : '选择目录');
      try {
        const chosen = await pickDirectory(prompt, initial);
        return { path: chosen };
      } catch (error) {
        log('console', 'directory picker failed', error);
        throw new HttpError(500, language.t('host.err.directoryPick'), undefined, ltext('host.err.directoryPick'));
      }
    },
  }));
  ctx.effect(entry.op({
    name: 'console.pick_files',
    about: '在本机选择文件，返回所选原件的磁盘路径和文件 URL，取消时返回空列表。',
    input: object({ title: { type: 'string' }, multiple: { type: 'boolean' }, accept: { type: 'string' } }),
    http: ['POST', '/api/console/files/pick'],
    localPage: true,
    async run({ title, multiple, accept }) {
      try {
        const paths = await pickFiles(title || (language.lang() === 'en' ? 'Choose files' : '选择文件'), multiple ?? false, accept ?? '');
        return paths.map((path) => ({ path, url: pathToFileURL(path).href }));
      } catch (error) {
        log('console', 'file picker failed', error);
        throw new HttpError(500, language.t('host.err.filePick'), undefined, ltext('host.err.filePick'));
      }
    },
  }));
}
