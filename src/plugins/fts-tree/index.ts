import { fileURLToPath } from 'node:url';
import { mountMemoryPlugin, object } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { createFtsTreeEngine } from './engine.ts';

export function ftsTreePlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'fts-tree',
    title: '树结构检索',
    about: '零模型内置记忆插件。按关键词、主题关系和专名索引并查找消息、主题资料与笔记。',
    group: '给成员的工具',
    icon: 'memory',
    start(ctx) {
      let inspectFn: ((q?: string) => Promise<unknown>) | undefined;
      const memory = mountMemoryPlugin(ctx, {
        dir: home.path('data', ext.id, 'index'),
        skillsDir: fileURLToPath(new URL('./skills', import.meta.url)),
        engine: (corpus) => {
          const built = createFtsTreeEngine(ctx, { direct: corpus.direct, searchExact: corpus.searchExact });
          inspectFn = built.inspect;
          return built.engine;
        },
      });
      const entry = ctx.get('entry');
      ctx.effect(entry.group('memory_fts_tree', '零模型树结构检索引擎'));
      ctx.effect(entry.op({
        name: 'memory_fts_tree.inspect',
        about: '查看树结构索引的实体与关系。传 q 可查看分词和召回轨迹。',
        input: object({ q: { type: 'string' } }),
        agent: true,
        http: ['GET', '/api/memory/engines/fts-tree/inspect'],
        run: ({ q }: { q?: string }) => memory.withReady(() => inspectFn!(q)),
      }));
    },
  };
}

export default ftsTreePlugin;
