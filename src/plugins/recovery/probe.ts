import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';

type Env = Readonly<Record<string, string | undefined>>;

export interface ProbeInput {
  endpoints: readonly URL[];
  timeoutMs: number;
  homeEnv: Env;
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

const defaultPort = (url: URL) => url.protocol === 'https:' ? '443' : '80';
const hostname = (value: string) => value.toLowerCase().replace(/^\[|\]$|\.$/g, '');

function bypassProxy(url: URL, noProxy: string) {
  const host = hostname(url.hostname), port = url.port || defaultPort(url);
  return noProxy.split(/[\s,]+/).filter(Boolean).some((rule) => {
    if (rule === '*') return true;
    const withPort = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
    if (withPort && Number(withPort[2]) !== Number(port)) return false;
    const pattern = hostname(withPort?.[1] ?? rule);
    if (!pattern.startsWith('.') && !pattern.startsWith('*.')) return pattern === host;
    const suffix = pattern.replace(/^\*?\./, '');
    return host === suffix || host.endsWith('.' + suffix);
  });
}

function proxyFor(target: URL, homeEnv: Env) {
  const value = (key: string) => {
    const lower = key.toLowerCase();
    return (process.env[key] ?? process.env[lower] ?? homeEnv[key] ?? homeEnv[lower])?.trim();
  };
  if (bypassProxy(target, value('NO_PROXY') ?? '')) return;
  const http = value('HTTP_PROXY');
  const selected = target.protocol === 'https:' ? value('HTTPS_PROXY') ?? http : http;
  if (!selected) return;
  const url = httpUrl(selected);
  const auth = url.username || url.password
    ? 'Basic ' + Buffer.from(decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)).toString('base64')
    : undefined;
  url.username = '';
  url.password = '';
  return { url, auth };
}

const transport = (url: URL) => url.protocol === 'https:' ? httpsRequest : httpRequest;

function head(url: URL, signal: AbortSignal, options: RequestOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = transport(url)(url, { method: 'HEAD', agent: false, signal, ...options }, (response) => {
      response.destroy();
      resolve();
    });
    request.once('error', reject);
    request.end();
  });
}

function tunnel(proxy: URL, authority: string, headers: Record<string, string>, signal: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const request = transport(proxy)(proxy, {
      method: 'CONNECT', path: authority, headers: { ...headers, Host: authority }, agent: false, signal,
    });
    request.once('connect', (response, socket, buffered) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        socket.destroy();
        reject(new Error('Proxy refused the tunnel'));
        return;
      }
      if (buffered.length) socket.unshift(buffered);
      resolve(socket);
    });
    request.once('error', reject);
    request.end();
  });
}

async function probeTarget(target: URL, homeEnv: Env, signal: AbortSignal) {
  const proxy = proxyFor(target, homeEnv);
  if (!proxy) return head(target, signal);
  const headers: Record<string, string> = proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {};
  if (target.protocol === 'http:') {
    return head(proxy.url, signal, { path: target.origin + target.pathname + target.search, headers: { ...headers, Host: target.host } });
  }

  const socket = await tunnel(proxy.url, target.hostname + ':' + (target.port || defaultPort(target)), headers, signal);
  const host = hostname(target.hostname);
  const secure = tlsConnect({ socket, host, servername: isIP(host) ? undefined : host });
  try {
    await once(secure, 'secureConnect', { signal });
    // The TLS socket already traverses the proxy. Supplying it bypasses the global agent.
    await head(target, signal, { agent: undefined, createConnection: () => secure });
  } finally {
    secure.destroy();
  }
}

/** Resolve on the first usable source. Individual timeouts cover DNS, CONNECT and TLS as well as HEAD. */
export async function networkReachable({ endpoints, timeoutMs, homeEnv, signal }: ProbeInput): Promise<boolean> {
  const remaining = new AbortController();
  try {
    await Promise.any(endpoints.map((target) => probeTarget(target, homeEnv,
      AbortSignal.any([signal, remaining.signal, AbortSignal.timeout(timeoutMs)]))));
    return true;
  } catch {
    return false;
  } finally {
    remaining.abort();
  }
}
