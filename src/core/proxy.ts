import { setGlobalProxyFromEnv } from 'node:http';
import { envCaseInsensitive } from '#platform';
import type { Plugin } from '../runtime/runtime.ts';
import { configOwnership } from './config.ts';
import type { ConfigField } from './config-schema.ts';
import { layerEnv, PROXY_NAMES, proxyEnv, withLoopback } from './spawn.ts';
import { log } from './util.ts';

const SPELLINGS = PROXY_NAMES.flatMap((name) => [name, name.toLowerCase()]);
const proxyVariables = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => proxyEnv(env) ?? {};

/** The host's own requests take HTTP proxies only: Node's support for other kinds is experimental. Children get whatever is set. */
function hostRequests(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    if (out[name] && !/^https?:\/\//i.test(out[name]!)) delete out[name];
  }
  return withLoopback(out);
}

const DESCRIPTIONS: Record<(typeof PROXY_NAMES)[number], [string, string]> = {
  HTTP_PROXY: ['访问 http:// 地址用的代理，如 http://127.0.0.1:7890。', 'Proxy for http:// addresses, e.g. http://127.0.0.1:7890.'],
  HTTPS_PROXY: ['访问 https:// 地址用的代理，模型接口、MCP 和插件下载大多走它。', 'Proxy for https:// addresses: most model APIs, MCP servers and downloads use it.'],
  ALL_PROXY: ['其他协议用的代理，如 socks5://127.0.0.1:7890。只交给成员客户端等子进程，宿主自己的请求不用它。', 'Proxy for other protocols, e.g. socks5://127.0.0.1:7890. Passed to member clients and other child processes; the host\'s own requests do not use it.'],
  NO_PROXY: ['不走代理的地址，逗号分隔，如 .corp.example,10.0.0.0/8；填 * 表示全部直连。本机回环地址总是直连。', 'Addresses that skip the proxy, comma-separated, e.g. .corp.example,10.0.0.0/8; * sends everything direct. Loopback always goes direct.'],
};
const NOTE: [string, string] = [
  '留空沿用宿主进程的同名环境变量。值以明文存在 settings.json，成员也能读到；带账号密码的代理建议改用进程环境变量注入。',
  'Leave blank to keep the host process\'s variable of the same name. Stored in plain text in settings.json and readable by members; give a proxy that needs a password through the process environment instead.',
];
const field = (name: (typeof PROXY_NAMES)[number]): ConfigField => {
  const [zh, en] = DESCRIPTIONS[name];
  return {
    key: name, kind: 'string', section: 'network', label: name,
    description: { default: `${zh}${NOTE[0]}`, translations: { zh: `${zh}${NOTE[0]}`, en: `${en} ${NOTE[1]}` } },
  };
};

/**
 * The host's default proxy, under the standard variable names. Nearer settings win: the process environment, then these,
 * then a credential's proxy, a member's env and an MCP server's env. These are written into `process.env`, so every child
 * and every `${HTTPS_PROXY}` reference sees them; the values the process started with are kept, so clearing a setting
 * goes back to them and stopping restores them.
 */
export const proxyPlugin: Plugin = {
  name: 'proxy',
  core: true,
  start(ctx) {
    const config = configOwnership(ctx.get('config'));
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: PROXY_NAMES.map(field) }));
    const started = proxyVariables(process.env);
    const write = (env: NodeJS.ProcessEnv) => {
      if (envCaseInsensitive()) {
        for (const name of PROXY_NAMES) {
          const value = Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        return;
      }
      for (const name of SPELLINGS) {
        const value = env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    let restoreAgents = () => {};
    const apply = () => {
      const settings = Object.fromEntries(PROXY_NAMES.flatMap((name) => {
        const value = config.get<unknown>('settings', name);
        return typeof value === 'string' && value.trim() ? [[name, value.trim()]] : [];
      }));
      write(layerEnv(started, settings));
      restoreAgents();
      restoreAgents = () => {};
      try {
        restoreAgents = setGlobalProxyFromEnv(hostRequests(proxyVariables(process.env)));
      } catch (error) {
        // Not the error itself: Node puts the whole address in its message, password included.
        log('proxy', `the proxy is not usable for the host's own requests, which go direct (${(error as NodeJS.ErrnoException).code ?? 'invalid'})`);
      }
    };
    apply();
    ctx.on('config.changed', ({ scope, key }) => {
      if (scope === 'settings' && (key === undefined || (PROXY_NAMES as readonly string[]).includes(key))) apply();
    });
    ctx.effect(() => {
      restoreAgents();
      write(started);
    });
  },
};
