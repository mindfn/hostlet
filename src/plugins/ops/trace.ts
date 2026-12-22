import { array, HttpError, object, Phase } from 'hostlet/sdk';
import type { Ctx } from 'hostlet/sdk';
import { collector, validId } from './collector.ts';
import type { RecordedSpan } from './collector.ts';
import { journal } from './journal.ts';
import type { OpsSettingsReader } from './config.ts';

const string = { type: 'string' } as const, number = { type: 'number' } as const;
const browserSpan = object({
  traceId: string, spanId: string, parentSpanId: string, name: string, start: number, duration: number,
  attributes: { type: 'object', additionalProperties: { type: ['string', 'boolean', 'number'] } },
  failed: { type: 'boolean' },
}, ['name', 'traceId', 'spanId', 'start', 'duration', 'attributes']);

function summarize(records: RecordedSpan[], kind: 'topic' | 'request' | 'browser' | 'all') {
  const traces = Map.groupBy(records, s => s.traceId);
  return [...traces].flatMap(([traceId, spans]) => {
    const byId = new Map(spans.map(s => [s.spanId, s]));
    const topic = spans.find(s => s.name === 'topic.open');
    const requests = spans.filter(s => s.name === 'http.server');
    const selected = kind === 'request' ? requests : kind === 'topic' ? (topic ? [topic] : [])
      : kind === 'browser' ? spans.filter(s => ['browser.activity', 'browser.long_frame', 'browser.navigation'].includes(s.name))
      : [topic ?? requests[0] ?? spans.find(s => !byId.has(s.parentSpanId ?? '')) ?? spans[0]!];
    return selected.map(s => {
      const client = kind === 'request' && s.parentSpanId ? byId.get(s.parentSpanId) : undefined;
      const root = client?.name === 'http.client' ? client : s;
      return { traceId, ...(kind === 'request' || kind === 'browser' ? { root: root.spanId } : {}),
        name: s.name, attributes: s.attributes, start: root.start, duration: root.duration };
    });
  }).sort((a, b) => b.start - a.start).slice(0, 100);
}

function subtree(spans: RecordedSpan[], root: string) {
  const children = Map.groupBy(spans, s => s.parentSpanId);
  const pending = [root], matched = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (matched.has(id)) continue;
    matched.add(id);
    for (const child of children.get(id) ?? []) pending.push(child.spanId);
  }
  return spans.filter(s => matched.has(s.spanId));
}

export function startTrace(ctx: Ctx, directory: string, settings: OpsSettingsReader) {
  const entry = ctx.get('entry');
  const history = journal(directory, () => settings.current.trace ? settings.current.otlpEndpoint : undefined);
  ctx.effect(history.close);
  const tracing = collector(span => { if (settings.current.trace) history.record(span); });
  ctx.provide('spans', (name, attributes, run, traceparent) =>
    settings.current.trace ? tracing.span(name, attributes, run, traceparent) : run());
  ctx.effect(() => tracing.active.disable());

  // Instance output can arrive on a long-lived connection with another async context.
  // The turn ID links the start, the first nonempty text delta and the actual terminal outcome.
  const turns = new Map<string, { span: RecordedSpan; firstText: boolean }>();
  ctx.on('turn.started', ({ turn }) => {
    if (!settings.current.trace || tracing.active.getStore() === null) return;
    const attributes = { turnId: turn.turnId, topicId: turn.topicId, memberId: turn.memberId };
    turns.set(turn.turnId, { span: tracing.begin('turn.run', attributes, tracing.active.getStore(), turn.startedAt), firstText: false });
  });
  ctx.on('instance.event', ({ event }) => {
    if (event.type !== 'text' || !event.delta) return;
    const turn = turns.get(event.turn);
    if (!turn || turn.firstText) return;
    turn.firstText = true;
    tracing.finish(tracing.begin('turn.first_text', {}, turn.span, turn.span.start));
  });
  ctx.use({
    phase: Phase.TURN_ENDED,
    handle({ turn }) {
      const open = turns.get(turn.id);
      if (!open) return;
      turns.delete(turn.id);
      open.span.attributes.outcome = turn.status;
      tracing.finish(open.span, turn.status === 'failed', turn.endedAt ?? undefined);
    },
    get: () => ({
      title: '结束本轮执行追踪 span 并记录终态与耗时',
      when: '开启运行追踪时',
    }),
  });

  ctx.effect(entry.op({
    name: 'ops.trace_ingest', workload: 'telemetry', about: '接收当前控制台的一批耗时记录。',
    http: ['POST', '/api/ops/traces'],
    input: object({ spans: array(browserSpan) }, ['spans']), maxBody: 128 * 1024,
    run({ spans }) {
      if (spans.length > 128 || spans.some(s => !validId(s.traceId, 32) || !validId(s.spanId, 16)
        || (s.parentSpanId !== undefined && !validId(s.parentSpanId, 16)) || !s.name || s.name.length > 120
        || s.start < 0 || s.duration < 0 || s.start + s.duration > 8.64e15
        || Object.entries(s.attributes).some(([k, v]) => k.length > 80 || (typeof v === 'string' && v.length > 200)))) {
        throw new HttpError(400, '追踪编号、时间或记录长度无效');
      }
      if (!settings.current.trace) return { dropped: spans.length };
      for (const s of spans) history.record({ ...s, source: 'browser' });
    },
  }));
  ctx.effect(entry.op({
    name: 'ops.traces', workload: 'telemetry', about: '列出最近的主题打开、请求或全部追踪。', http: ['GET', '/api/ops/traces'], agent: true,
    input: object({ kind: { enum: ['topic', 'request', 'browser', 'all'] } }),
    run: ({ kind }) => summarize(history.read(), kind ?? 'all'),
  }));
  ctx.effect(entry.op({
    name: 'ops.trace', workload: 'telemetry', about: '按追踪编号读取各段起点、耗时与父子关系。', http: ['GET', '/api/ops/traces/:id'], agent: true,
    input: object({ id: string, root: string }, ['id']),
    run({ id, root }) {
      const spans = history.read().filter(s => s.traceId === id).sort((a, b) => a.start - b.start);
      return root ? subtree(spans, root) : spans;
    },
  }));
}
