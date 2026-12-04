import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { opsConfig } from './config.ts';
import { startMetrics } from './metrics.ts';
import { startTrace } from './trace.ts';
import { startUsage } from './usage.ts';

export default (home: Home, ext: ExternalPluginContext): Plugin => ({
  name: 'ops',
  title: '运维看板',
  about: '用量、额度、近期性能指标与详细追踪。',
  group: '界面',
  needs: ['entry', 'a2a', 'instances', 'members', 'topics'],
  start(ctx) {
    const entry = ctx.get('entry');
    const directory = home.path('data', 'ops');
    const settings = opsConfig(ext);
    ctx.effect(entry.group('ops', '运维：执行账单、用量、近期性能指标与详细追踪'));
    startUsage(ctx);
    startMetrics(ctx, directory, settings);
    startTrace(ctx, directory, settings);
  },
});
