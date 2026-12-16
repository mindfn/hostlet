import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Span, SpanAttributes } from 'hostlet/sdk';

export interface SpanContext { traceId: string; spanId: string }
export interface RecordedSpan extends SpanContext {
  parentSpanId?: string;
  name: string;
  source: 'host' | 'browser';
  start: number;
  duration: number;
  attributes: SpanAttributes;
  failed?: boolean;
}

const now = () => performance.timeOrigin + performance.now();
const newId = (bytes: number) => randomBytes(bytes).toString('hex');
export const validId = (value: string, length: number) => value.length === length && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);

function remoteParent(value: string): SpanContext | null | undefined {
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(value.trim());
  if (!match || match[1] === 'ff' || (match[1] === '00' && match[5]) || !validId(match[2]!, 32) || !validId(match[3]!, 16)) return undefined;
  return (parseInt(match[4]!, 16) & 1) ? { traceId: match[2]!, spanId: match[3]! } : null;
}

export function collector(record: (span: RecordedSpan) => void) {
  const active = new AsyncLocalStorage<SpanContext | null>();
  function begin(name: string, attributes: SpanAttributes, parent = active.getStore(), start = now()): RecordedSpan {
    return {
      name, attributes, source: 'host', start, duration: 0, traceId: parent?.traceId ?? newId(16), spanId: newId(8),
      ...(parent && { parentSpanId: parent.spanId }),
    };
  }
  function finish(span: RecordedSpan, failed = false, end = now()) {
    span.duration = Math.max(0, end - span.start);
    if (failed) span.failed = true;
    record(span);
  }

  const span: Span = <T>(name: string, attributes: SpanAttributes, run: () => T, traceparent?: string): T => {
    const parent = traceparent === undefined ? active.getStore() : remoteParent(traceparent);
    // Neither the OTLP transport nor the plugin's own ingest and query operations describe user work.
    if (parent === null || attributes.workload === 'telemetry') return active.run(null, run);
    const current = begin(name, attributes, parent);
    return active.run(current, () => {
      try {
        const result = run();
        if (result instanceof Promise) {
          if (name === 'event.dispatch' || name === 'hook.dispatch') {
            // Only the synchronous segment until the callback returns its Promise; later time can overlap other work.
            current.attributes = { ...attributes, syncMs: Math.max(0, now() - current.start) };
          }
          return result.then(value => { finish(current); return value; }, error => { finish(current, true); throw error; }) as T;
        }
        finish(current);
        return result;
      } catch (error) {
        finish(current, true);
        throw error;
      }
    });
  };
  return { span, begin, finish, active };
}
