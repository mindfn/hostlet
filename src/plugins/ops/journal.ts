import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { log, renamePathSync } from 'hostlet/sdk';
import type { RecordedSpan } from './collector.ts';

const segmentBytes = 1024 * 1024;
const batchSize = 128;
const nanos = (ms: number) => String(BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.round((ms % 1) * 1_000_000)));

function otlp(batch: RecordedSpan[]) {
  const resourceSpans = (['host', 'browser'] as const).flatMap(source => {
    const spans = batch.filter(s => s.source === source).map(s => ({
      traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId, name: s.name,
      kind: s.name === 'http.server' ? 2 : s.name === 'http.client' ? 3 : 1,
      startTimeUnixNano: nanos(s.start), endTimeUnixNano: nanos(s.start + s.duration),
      attributes: Object.entries(s.attributes).map(([key, v]) => ({
        key, value: typeof v === 'boolean' ? { boolValue: v } : typeof v === 'number' ? { doubleValue: v } : { stringValue: v },
      })),
      status: { code: s.failed || Number(s.attributes.status) >= 500 ? 2 : 0 },
    }));
    return spans.length ? [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'hostlet.' + source } }] },
      scopeSpans: [{ scope: { name: 'hostlet' }, spans }],
    }] : [];
  });
  return { resourceSpans };
}

/** Keep two complete JSONL segments. A restart can interrupt only the last append to the active file. */
export function journal(directory: string, endpoint?: string | (() => string | undefined)) {
  mkdirSync(directory, { recursive: true });
  const current = join(directory, 'spans.jsonl'), previous = join(directory, 'spans.1.jsonl');
  const tail = existsSync(current) ? readFileSync(current) : Buffer.alloc(0);
  let size = tail.lastIndexOf(10) + 1;
  if (size !== tail.length) truncateSync(current, size);
  const endpointAt = () => typeof endpoint === 'function' ? endpoint() : endpoint;
  let pending: RecordedSpan[] = [], outgoing: RecordedSpan[] = [];
  let sending: Promise<void> | undefined;
  let closed = false;

  function write(batch: RecordedSpan[]) {
    let chunk = '';
    for (const span of batch) {
      const line = JSON.stringify(span) + '\n', bytes = Buffer.byteLength(line);
      if (size + bytes > segmentBytes) {
        if (chunk) appendFileSync(current, chunk);
        renamePathSync(current, previous);
        chunk = ''; size = 0;
      }
      chunk += line;
      size += bytes;
    }
    if (chunk) appendFileSync(current, chunk);
  }
  async function send() {
    while (endpointAt() && outgoing.length) {
      const batch = outgoing.splice(0, batchSize);
      try {
        const res = await fetch(endpointAt()!, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(otlp(batch)), signal: AbortSignal.timeout(3000),
        });
        await res.arrayBuffer();
        if (!res.ok) throw new Error('HTTP ' + res.status);
      } catch (error) {
        log('trace', 'OTLP export failed', error);
        // Local history remains readable while the endpoint is unavailable.
        outgoing = [];
        return;
      }
    }
  }
  function flush() {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    try { write(batch); } catch (error) { log('trace', 'could not write spans', error); }
    if (endpointAt()) {
      outgoing.push(...batch);
      if (outgoing.length > 2048) outgoing.splice(0, outgoing.length - 2048);
      sending ??= send().finally(() => { sending = undefined; });
    }
  }
  const timer = setInterval(flush, 500).unref();
  function record(span: RecordedSpan) {
    if (closed) return;
    pending.push(span);
    if (pending.length >= batchSize) flush();
  }
  function read(): RecordedSpan[] {
    flush();
    return [previous, current].flatMap(file => existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as RecordedSpan) : []);
  }
  return {
    record, read,
    async close() { closed = true; clearInterval(timer); flush(); await sending; },
  };
}
