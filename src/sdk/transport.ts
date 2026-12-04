import type { Caller } from '../core/entry.ts';

export interface InvokeTransport {
  invoke(name: string, args: unknown, caller?: Caller): unknown;
  caller?: Caller;
}

export interface HttpTransport {
  url: string | URL;
  origin?: string;
  headers?: ConstructorParameters<typeof Headers>[0];
}

export type Transport = InvokeTransport | HttpTransport;

export async function invoke(transport: Transport, name: string, method: string, pattern: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if ('invoke' in transport) return (await transport.invoke(name, args, transport.caller)) ?? { ok: true };

  const values = { ...args };
  const path = pattern.replace(/:([^/]+)/g, (_part: string, field: string) => {
    const value = values[field];
    if (value === undefined) throw new Error(`缺少 ${field}`);
    delete values[field];
    return encodeURIComponent(String(value));
  });
  const url = new URL(path, transport.url);
  const headers = new Headers(transport.headers);
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('origin', transport.origin ?? headers.get('origin') ?? url.origin);
  }
  let body: string | undefined;
  if (method === 'GET' || method === 'DELETE') {
    for (const [field, value] of Object.entries(values)) {
      if (value !== undefined) url.searchParams.set(field, String(value));
    }
  } else {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(values);
  }
  const response = await fetch(url, { method, headers, body, redirect: 'manual' });
  if (!response.ok) {
    const result = await response.json().catch(() => undefined);
    throw new Error(typeof result?.error === 'string' ? result.error : `HTTP ${response.status}`);
  }
  return response.json();
}
