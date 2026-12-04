import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { array, HttpError, log, object } from 'hostlet/sdk';
import type { Ctx, Services } from 'hostlet/sdk';
import { browserKinds, kinds, sampleStore, windows } from './samples.ts';
import type { Workload } from './samples.ts';
import type { OpsSettingsReader } from './config.ts';

const string = { type: 'string' } as const, number = { type: 'number' } as const;
const browserSample = object({
  kind: { enum: browserKinds }, key: string, at: number, ms: number, redrawn: { type: 'boolean' },
}, ['kind', 'key', 'at', 'ms', 'redrawn']);

export function startMetrics(ctx: Ctx, directory: string, settings: OpsSettingsReader) {
  const entry = ctx.get('entry');
  let store: ReturnType<typeof sampleStore> | null = null;
  const openStore = () => store ??= sampleStore(directory);
  if (existsSync(join(directory, 'observations.sqlite'))) openStore();
  const timer = setInterval(() => {
    if (!store) return;
    try { store.flush(); } catch (error) { log('metrics', 'Could not flush observations', error); }
  }, 1000).unref();
  ctx.effect(() => { clearInterval(timer); store?.close(); });

  ctx.effect(entry.op({
    name: 'ops.metrics', workload: 'telemetry', about: '窗口内的分位数、重画、慢样本及此前同场景的实测区间。', agent: true,
    input: object({ kind: { enum: kinds }, window: { enum: windows } }, ['kind', 'window']),
    http: ['GET', '/api/ops/metrics'],
    run: ({ kind, window }) => {
      const reading = (settings.current.metrics || store) ? openStore() : null;
      return { collecting: settings.current.metrics, ...(reading?.summary(kind, window) ??
        { kind, window, count: 0, first: null, last: null, capped: false, dropped: 0, groups: [] }) };
    },
  }));

  const measurements: Services['measurements'] = {
    'http.server'(attrs, run, traceparent) {
      const collecting = settings.current.metrics ? openStore() : null;
      if (!collecting || !String(attrs.route).startsWith('/api/') || attrs.workload === 'telemetry') return run();
      const start = performance.now();
      const record = () => {
        if (!settings.current.metrics) return;
        const parent = traceparent?.match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/);
        const trace = parent && (parseInt(parent[3]!,16) & 1) ? parent[1] + '/' + parent[2] : undefined;
        collecting.add({ kind: 'http', key: attrs.method + ' ' + attrs.route, workload: attrs.workload as Workload,
          at: Date.now(), ms: performance.now() - start, status: Number(attrs.status), trace });
      };
      try {
        const result = run();
        if (result instanceof Promise) return result.finally(record) as typeof result;
        record();
        return result;
      } catch (error) { record(); throw error; }
    },
  };
  ctx.provide('measurements', measurements);
  ctx.effect(entry.op({
    name: 'ops.metrics_ingest', workload: 'telemetry', about: '接收控制台成批提交的测量。',
    http: ['POST', '/api/ops/metrics'], input: object({ samples: array(browserSample), dropped: { type: 'integer' } }, ['samples']), maxBody: 96 * 1024,
    run({ samples, dropped = 0 }) {
      const now = Date.now();
      if (!Number.isSafeInteger(dropped) || dropped < 0 || samples.length > 256 || samples.some(s => !s.key || s.key.length > 256 || /[\r\n]/.test(s.key)
        || !Number.isFinite(s.ms) || s.ms < 0 || !Number.isFinite(s.at) || s.at > now + 60_000 || s.at < now - 4 * 86_400_000)) {
        throw new HttpError(400, '性能观测的批次、名称、时间或耗时无效');
      }
      if (!settings.current.metrics) return { dropped: samples.length + dropped };
      const collecting = openStore();
      collecting.noteDropped(dropped);
      for (const s of samples) collecting.add({ ...s, workload: 'browser' });
    },
  }));
}
