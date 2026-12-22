import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

type Env = Readonly<Record<string, string | undefined>>;

export interface ProbeInput {
  endpoints: readonly URL[];
  timeoutMs: number;
  /** Where the proxy variables come from; the host's environment carries its system proxy settings. */
  env?: Env;
  signal: AbortSignal;
}

function httpUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Expected an HTTP or HTTPS URL');
  return url;
}

export function parseEndpoints(values: readonly unknown[]): URL[] {
  const endpoints = new Map<string, URL>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    try {
      const url = httpUrl(value.trim());
      url.hash = '';
      endpoints.set(url.href, url);
    } catch {
      // The list field accepts strings. Only URLs the probe can request count as sources.
    }
  }
  return [...endpoints.values()];
}

/** A HEAD through the proxy the environment names for this address (Node's own agent applies `NO_PROXY`), on a fresh connection. */
async function head(url: URL, env: Env, signal: AbortSignal): Promise<void> {
  const Agent = url.protocol === 'https:' ? HttpsAgent : HttpAgent;
  const agent = new Agent({ proxyEnv: { ...env } });
  return new Promise<void>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'HEAD', agent, signal }, (response) => {
      response.destroy();
      resolve();
    });
    request.once('error', reject);
    request.end();
  }).finally(() => agent.destroy());
}

/** Resolve on the first usable source. Individual timeouts cover DNS, CONNECT and TLS as well as HEAD. */
export async function networkReachable({ endpoints, timeoutMs, env = process.env, signal }: ProbeInput): Promise<boolean> {
  const remaining = new AbortController();
  try {
    await Promise.any(endpoints.map((target) => head(target, env,
      AbortSignal.any([signal, remaining.signal, AbortSignal.timeout(timeoutMs)]))));
    return true;
  } catch {
    return false;
  } finally {
    remaining.abort();
  }
}
