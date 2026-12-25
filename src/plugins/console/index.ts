import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { address, array, elsewhere, HttpError, log, newId, object, OWNER_ID } from 'hostlet/sdk';
import type { AddressLabelResolver, ConsoleFragment, ConsoleRegistry, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { registerBrowserOpening } from './browser.ts';
import { registerConsoleBundles } from './bundle.ts';
import { registerPathPickers } from './picker.ts';
import { registerConsoleThemes } from './themes.ts';
import { registerTopicViews } from './topic-view.ts';

const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

function indexOf(fragment: ConsoleFragment, pluginCap?: string) {
  const { views, topicViews, popups: _popups, requests: _requests, components, ...index } = fragment;
  const { js, css } = components ?? {};
  return {
    ...index,
    ...(topicViews ? { topicViews: topicViews.map((view) => ({ ...view, places: view.places?.length ? view.places : ['panel'], pluginCap })) } : {}),
    views: Object.fromEntries(Object.entries(views ?? {}).map(([id, { blocks, sources, html, src, ...shell }]) => [id, shell])),
    ...(fragment.replaces && (js || css) ? { components: { js, css } } : {}),
  };
}

/** The console's static files and the PDL registry of the plugins that are running. */
const consolePlugin = (home: Home, ext: ExternalPluginContext): Plugin => ({
  name: 'console',
  title: '控制台',
  about: '这个网页界面。关掉后只剩接口。',
  group: '界面',
  caution: '关掉后这个界面就打不开了。要再打开，把数据目录 settings.json 的 plugins.disabled 里的 console 删掉，然后重启。',
  start(ctx) {
    const entry = ctx.get('entry');
    const topics = ctx.get('topics');

    ctx.effect(entry.op({
      name: 'host.console_about', about: '读取宿主的发行版本和启动时的源码提交。',
      http: ['GET', '/api/console/about'],
      run: () => ({ version, commit: home.codeCommit }),
    }));

    /* The labels of the addresses consoles asked for (the most recent ones), as last given: when what one names
       changes, its label is worked out again and pushed as an `address.labels` row if it differs. A page takes the
       rows for the addresses it shows; none of it is read again. */
    const LABELS_KEPT = 5000;
    type Label = { address: string; label: string | null };
    const shown = new Map<string, string | null>();
    const titled = new Map<string, string>();   /* per topic with a shown address: the title and trash state seen */
    const labelsPush = ctx.get('push').collection<Label>('address.labels', {
      list: () => [...shown].map(([address, label]) => ({ address, label })),
      key: (row) => row.address,
    });
    const topicOf = (href: string) => elsewhere(href)?.topicId ?? /^chat-([^/?]+)/.exec(href)?.[1] ?? /^res:[a-z][a-z0-9_-]*\/([^/?]+)\//.exec(href)?.[1];
    const topicShape = (id: string) => { const topic = topics.get(id); return JSON.stringify([topic?.title, topic?.deletedAt ?? null]); };
    const labelResolvers = new Set<{ resolve: AddressLabelResolver }>();
    const labelsOf = async (addresses: Iterable<string>, memberId: string): Promise<Record<string, string>> => {
      const input = { addresses: new Set(addresses), memberId };
      const labels: Record<string, string> = Object.create(null);
      for (const { resolve } of [...labelResolvers]) Object.assign(labels, await resolve(input));
      return labels;
    };
    let stale = new Set<string>();
    const relabel = (addresses: Iterable<string>) => {
      const first = !stale.size;
      for (const one of addresses) if (shown.has(one)) stale.add(one);
      if (!first || !stale.size) return;
      queueMicrotask(async () => {
        const asked = stale;
        stale = new Set();
        let labels: Record<string, string>;
        try { labels = await labelsOf(asked, OWNER_ID); } catch (error) { log('console', '链接名称同步失败', String(error)); return; }
        const changed: Label[] = [];
        for (const one of asked) {
          if (!shown.has(one)) continue;
          const label = labels[one] ?? null;
          if (shown.get(one) === label) continue;
          shown.set(one, label);
          changed.push({ address: one, label });
        }
        labelsPush.upsert(changed);
      });
    };
    const relabelWhere = (match: (href: string) => boolean) => relabel([...shown.keys()].filter(match));
    ctx.on('address.changed', ({ addresses }) => relabel(addresses));
    ctx.on('message.appended', ({ message }) => relabel([address.message(message.topicId, message.id)]));
    ctx.on('message.changed', ({ message }) => relabel([address.message(message.topicId, message.id)]));
    ctx.on('message.deleted', ({ topicId, id }) => relabel([address.message(topicId, id)]));
    ctx.on('members.changed', () => relabelWhere((href) => /^member[-/]/.test(href)));
    /* A topic renamed or moved to or out of the trash (with the topics moved along with it): the addresses in it. */
    ctx.on('topic.updated', ({ topic, trashChanged }) => {
      const moved = new Set([topic.id, ...(trashChanged ?? [])].filter((id) => titled.has(id) && titled.get(id) !== topicShape(id)));
      for (const id of moved) titled.set(id, topicShape(id));
      if (moved.size) relabelWhere((href) => moved.has(topicOf(href)!));
    });

    ctx.effect(entry.op({
      name: 'host.reference_labels', about: '批量读取站内地址的简短链接名称，沿用目标的可见范围。',
      input: object({ addresses: array({ type: 'string' }) }, ['addresses']),
      http: ['POST', '/api/console/reference-labels'],
      maxBody: 64 * 1024,
      async run({ addresses }, caller) {
        const memberId = caller.member?.id ?? OWNER_ID;
        const labels = await labelsOf(addresses, memberId);
        if (memberId === OWNER_ID) {
          for (const one of addresses) {
            shown.delete(one);
            shown.set(one, labels[one] ?? null);
            const topicId = topicOf(one);
            if (topicId && !titled.has(topicId)) titled.set(topicId, topicShape(topicId));
          }
          for (const old of shown.keys()) {
            if (shown.size <= LABELS_KEPT) break;
            shown.delete(old);
          }
        }
        return labels;
      },
    }));

    ctx.effect(entry.op({
      name: 'host.console_report', about: '控制台把人看到的失败（接口被拒、脚本报错）写进宿主日志。',
      input: object({ kind: { type: 'string' }, message: { type: 'string' }, where: { type: 'string' }, client: { type: 'string', description: '页面所在的浏览器和系统，如 Chrome 147 · macOS' } }),
      http: ['POST', '/api/console/report'],
      run(said) {
        const line = [said.kind, said.message, said.where, said.client && `[${said.client}]`].map((x) => (x ?? '').replace(/\s+/g, ' ').slice(0, 600)).filter(Boolean).join(' ');
        log('console', line);
      },
    }));
    const dir = fileURLToPath(new URL('../../../console', import.meta.url));
    if (existsSync(dir)) {
      registerConsoleBundles(ctx, dir);
      ctx.effect(entry.files('/', dir));
    }
    registerTopicViews(ctx);

    const fragments = new Map<string, { revision: string; fragment: ConsoleFragment }>();
    /* Each plugin's console index, pushed as a collection in the shape GET /api/console/pdl returns (one row per
       plugin): a new revision is new code for the console to load. */
    const pdlIndex = () => {
      const switches = new Set(topics.pluginCaps().map(({ id }) => id));
      return [...fragments].map(([plugin, { revision, fragment }]) => {
        const cap = `plugin:${plugin}`;
        return { plugin, revision, ...indexOf(fragment, switches.has(cap) ? cap : undefined) };
      });
    };
    const pushedPdl = ctx.get('push').collection('console.pdl', { list: pdlIndex, key: (row) => row.plugin });
    const changed = () => pushedPdl.sync();
    ctx.on('plugin.changed', () => pushedPdl.sync());
    const console: ConsoleRegistry = {
      register(plugin, fragment) {
        if (fragments.has(plugin)) throw new Error(`console PDL already registered: ${plugin}`);
        fragments.set(plugin, { revision: newId('pdl'), fragment });
        changed();
        return () => {
          if (fragments.delete(plugin)) changed();
        };
      },
      registerLabels(resolve) {
        // Whoever comes or goes may name what is already shown.
        const entry = { resolve };
        labelResolvers.add(entry);
        relabel(shown.keys());
        return () => { if (labelResolvers.delete(entry)) relabel(shown.keys()); };
      },
    };
    ctx.provide('console', console);
    ctx.effect(entry.route('GET', '/api/console/pdl', () => pdlIndex()));
    ctx.effect(entry.route('GET', '/api/console/pdl/:plugin', ({ params }) => {
      const registered = fragments.get(params.plugin!);
      if (!registered) throw new HttpError(404, '这个插件没有控制台片段');
      const { views, popups, requests, components, replaces } = registered.fragment;
      const lazy = replaces ? (components?.module ? { module: components.module } : undefined) : components;
      return { views, popups, requests, components: lazy };
    }));
    ctx.effect(() => fragments.clear());
    registerConsoleThemes(ctx, { consoleDir: dir, home, pluginId: ext.id, fragments });
    registerBrowserOpening(ctx, ext.config);
    registerPathPickers(ctx);
    ctx.runtime.emit('console.ready', {});
  },
});

export default consolePlugin;
