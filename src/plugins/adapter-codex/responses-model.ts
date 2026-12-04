const sseTarget = 'codex_api::sse::responses';
const wsTarget = 'tungstenite::protocol';
const logHeader = /^\s*(\d{4}-\d{2}-\d{2}T\S+)\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+/;
const diagnostic = /\b(codex_api::sse::responses|tungstenite::protocol):\s*/;
const maxMultilineFrame = 1024 * 1024;

export function responsesTracing(env?: NodeJS.ProcessEnv): string {
  const inherited = env && 'RUST_LOG' in env ? env.RUST_LOG : process.env.RUST_LOG;
  return [inherited || 'error', sseTarget + '=trace', wsTarget + '=trace'].join(',');
}

interface Observation {
  at: number;
  model?: string;
  thread?: string;
  items?: string[];
}

/** Collect only model evidence. Raw frames are consumed before they can enter the host's diagnostic tail. */
export class ResponsesModels {
  private readonly observations = new Map<string, Observation>();

  private continuation?: { at: number; data: string | null };

  read(line: string): boolean {
    const raw = line.includes('\x1b') ? line.replace(/\x1b\[[0-9;]*m/g, '') : line;
    const header = logHeader.exec(raw);
    if (!header) {
      const frame = this.continuation;
      if (!frame) return false;
      if (frame.data !== null) {
        frame.data += '\n' + raw;
        if (frame.data.length > maxMultilineFrame) frame.data = null;
        else if (raw.trimEnd().endsWith('}') && this.observe(frame.at, frame.data)) this.continuation = undefined;
      }
      return true;
    }
    this.continuation = undefined;
    const message = raw.slice(header[0].length);
    const match = diagnostic.exec(message);
    if (!match) return false;
    const marker = match[1] === sseTarget ? 'SSE event: ' : 'Received message ';
    const payload = message.slice(match.index + match[0].length);
    if (!payload.startsWith(marker)) return true;
    const at = Date.parse(header[1]!);
    const data = payload.slice(marker.length).trimStart();
    if (data.startsWith('{') && !this.observe(at, data)) {
      this.continuation = { at, data: data.length > maxMultilineFrame ? null : data };
    }
    return true;
  }

  private observe(at: number, data: string): boolean {
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      return false;
    }
    const response = event?.response;
    if (!Number.isFinite(at) || typeof response?.id !== 'string' || !response.id
      || !['response.created', 'response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) return true;
    const saved = event.type === 'response.created' ? undefined : this.observations.get(response.id);
    const model = (typeof response.model === 'string' && response.model.trim()) || saved?.model;
    const thread = (typeof response.prompt_cache_key === 'string' && response.prompt_cache_key) || saved?.thread;
    const items = Array.isArray(response.output)
      ? response.output.flatMap((item: any) => typeof item?.id === 'string' ? [item.id] : [])
      : saved?.items;
    this.observations.delete(response.id);
    this.observations.set(response.id, { at, model, thread, items });
    if (this.observations.size > 64) this.observations.delete(this.observations.keys().next().value!);
    return true;
  }

  modelFor(thread: string, since: number, items: ReadonlySet<string>, allowThread = true): string | undefined {
    let byThread: string | undefined;
    for (const observation of [...this.observations.values()].reverse()) {
      if (!observation.model || observation.at < since || (observation.thread && observation.thread !== thread)) continue;
      if (observation.items?.some((id) => items.has(id))) return observation.model;
      if (allowThread && observation.thread === thread) byThread ??= observation.model;
    }
    return byThread;
  }
}
