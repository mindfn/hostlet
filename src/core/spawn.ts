import * as platform from '#platform';
import type { Child, ChildOptions } from '#platform';
import type { Member } from './types.ts';

export type { Child } from '#platform';

type ChildMember = Pick<Member, 'id' | 'handle' | 'name'>;

/** The standard proxy variables, each one name in either case. */
export const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const;
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
const proxyName = (name: string) => {
  const upper = name.toUpperCase();
  return (PROXY_NAMES as readonly string[]).includes(upper) ? upper : undefined;
};

/**
 * Environments stacked in order, later layers winning; a variable set to `undefined` is removed. A proxy variable is one
 * name in either case: a layer naming it in any case replaces both spellings below and gives both the same value, since
 * tools disagree on which they read (curl takes only lowercase `http_proxy`). Within one layer lowercase wins, as it does
 * for most tools. Removals stay in the result as `undefined`, so a later stacking still removes what is below. Since every
 * layer the host makes (its own environment, a member's, a credential's) carries both spellings with one value, a plain
 * `{ ...process.env, ...env }` over one of them stays right as well.
 */
export function layerEnv(...layers: (NodeJS.ProcessEnv | undefined)[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const layer of layers) {
    if (!layer) continue;
    const normalized: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(layer)) {
      const proxy = proxyName(name);
      if (!proxy) {
        normalized[name] = value;
        continue;
      }
      const lower = proxy.toLowerCase();
      if (name !== lower && Object.hasOwn(layer, lower)) continue;
      normalized[proxy] = value;
      normalized[lower] = value;
    }
    const merged = platform.mergeEnv([out, normalized]);
    for (const name of Object.keys(out)) delete out[name];
    Object.assign(out, merged);
    // Keep both proxy spellings in the public layer result. They carry the same value even though Windows treats them as one name.
    for (const name of PROXY_NAMES) {
      const existing = Object.keys(out).find((key) => key.toUpperCase() === name);
      if (existing) {
        const value = out[existing];
        out[name] = value;
        out[name.toLowerCase()] = value;
      }
    }
  }
  return out;
}

const PROXY_SPELLINGS = PROXY_NAMES.flatMap((name) => [name, name.toLowerCase()]);

/** Just the proxy variables of an environment, removals included. */
export function proxyEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  const found = PROXY_SPELLINGS.filter((name) => env && Object.hasOwn(env, name));
  return found.length ? Object.fromEntries(found.map((name) => [name, env![name]])) : undefined;
}

/** A proxy address with a password, and the password itself, are kept out of error text. */
export function proxySecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.values(proxyEnv(env) ?? {}).flatMap((value) => {
    if (!value || !URL.canParse(value)) return [];
    const { password } = new URL(value);
    return password ? [value, password, decodeURIComponent(password)] : [];
  });
}

/** An environment without its proxy variables. */
export function withoutProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !proxyName(name)));
}

/** An environment that uses a proxy still reaches this machine directly: the host and its MCP servers listen on loopback. */
export function withLoopback(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].some((name) => env[name] || env[name.toLowerCase()])) return env;
  const rules = (env.no_proxy ?? env.NO_PROXY ?? '').split(/[\s,]+/).filter(Boolean);
  const missing = rules.includes('*') ? [] : LOOPBACK.filter((host) => !rules.includes(host));
  if (!missing.length) return env;
  const value = [...rules, ...missing].join(',');
  return { ...env, NO_PROXY: value, no_proxy: value };
}

/** What a child of the host runs with: the host's environment with the given layers over it, loopback kept direct. */
export function spawnEnv(...layers: (NodeJS.ProcessEnv | undefined)[]): NodeJS.ProcessEnv {
  const env = { ...withLoopback(layerEnv(process.env, ...layers)) };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

function childEnv(overrides?: NodeJS.ProcessEnv, member?: ChildMember): NodeJS.ProcessEnv {
  const env = spawnEnv(overrides);
  if (member) {
    env.HOSTLET_MEMBER_ID = member.id;
    env.HOSTLET_MEMBER_HANDLE = member.handle;
    env.HOSTLET_MEMBER_NAME = member.name;
  } else {
    delete env.HOSTLET_MEMBER_ID;
    delete env.HOSTLET_MEMBER_HANDLE;
    delete env.HOSTLET_MEMBER_NAME;
  }
  return env;
}

type HostChildOptions = Omit<ChildOptions, 'env'> & { env?: NodeJS.ProcessEnv; member?: ChildMember };

export function startChild(command: string, args: readonly string[], { env, member, ...opts }: HostChildOptions): Child {
  return platform.startChild(command, args, { ...opts, env: childEnv(env, member) });
}

export function runCommand(command: string, args: readonly string[], { env, ...opts }: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number; input?: string; maxBuffer?: number }): Promise<{ stdout: string; stderr: string }> {
  return platform.runCommand(command, args, { ...opts, env: childEnv(env) });
}

export function runCommandSync(command: string, args: readonly string[], { env, ...opts }: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number }): { stdout: string; stderr: string } {
  return platform.runCommandSync(command, args, { ...opts, env: childEnv(env) });
}

export function onPath(command: string): Promise<boolean> {
  return platform.onPath(command, childEnv());
}

export function firstLine(command: string, args: readonly string[]): Promise<string | undefined> {
  return platform.firstLine(command, args, childEnv());
}

export function firstLineSync(command: string, args: readonly string[]): string | undefined {
  return platform.firstLineSync(command, args, childEnv());
}
