import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acpClientPlugin, createClientSetup, detectCommand, githubLatestRelease, homebrewUpgrade, npmUpgrade, shellCommand, windowTokens,
  type ClientSetup, type ClientSetupController,
} from '@hostlet/adapter-kit';
import type { ClientLoginMethod, Ctx, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';
import { OPENCODE_COMMAND, opencodeQuota, opencodeQuotaOptionsKey } from './quota.ts';

const runOpencode = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer?: number }) =>
  sdk.runCommand(command, args, options);

/**
 * Validate the official `auth list --format json` shape and return the integration's stored credential. Status and
 * logout share this one result: a row that is not a list of identified integrations, a target row without a connections
 * array, or a malformed connection (a credential without an id, an env entry without a name) is an unknown state.
 */
function authList(stdout: string): { id: string; connections?: unknown }[] {
  const list = JSON.parse(stdout) as unknown;
  if (!Array.isArray(list)) throw new Error('OpenCode auth list 不是列表');
  for (const row of list) {
    if (!row || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') {
      throw new Error('OpenCode auth list 含无效条目');
    }
  }
  return list;
}

function parseIntegrationCredential(stdout: string, integrationId: string): { signedIn: boolean; credentialId?: string } {
  const target = authList(stdout).find((row) => row.id === integrationId);
  if (!target) return { signedIn: false };
  const { credentials } = parseConnections(target);
  // Managed logins must identify exactly one logout target. A local profile can switch between several.
  if (credentials.length > 1) throw new Error('OpenCode 有多条凭据，无法唯一确定注销对象');
  const [credentialId] = credentials;
  return credentialId ? { signedIn: true, credentialId } : { signedIn: false };
}

function parseConnections(target: { id: string; connections?: unknown }) {
  if (!Array.isArray(target.connections)) throw new Error(`OpenCode auth list 的 ${target.id} 缺少 connections`);
  const credentials: string[] = [];
  for (const connection of target.connections as unknown[]) {
    if (!connection || typeof connection !== 'object' || typeof (connection as { type?: unknown }).type !== 'string') {
      throw new Error('OpenCode auth list 含无效连接');
    }
    const { type, id, name } = connection as { type: string; id?: unknown; name?: unknown };
    if (type === 'credential') {
      if (typeof id !== 'string' || !id) throw new Error('OpenCode 凭据缺少 ID');
      credentials.push(id);
    } else if (type === 'env') {
      if (typeof name !== 'string' || !name) throw new Error('OpenCode 环境连接缺少变量名');
    } else {
      throw new Error('OpenCode auth list 含无法识别的连接类型');
    }
  }
  return { credentials, connected: target.connections.length > 0 };
}

/** Whether the integration has a stored credential. A list that is not well-formed is unknown, not signed out. */
export function integrationSignedIn(stdout: string, integrationId: string): boolean {
  return parseIntegrationCredential(stdout, integrationId).signedIn;
}

/**
 * The logout command for an execution-time list: nothing when the account is already signed out, the command with
 * the unique credential id otherwise. Unknown shapes and several credentials throw, so no CLI logout runs.
 */
export function integrationLogout(stdout: string, integrationId: string): [string, ...string[]] | undefined {
  const parsed = parseIntegrationCredential(stdout, integrationId);
  if (!parsed.signedIn) return undefined;
  return [OPENCODE_COMMAND, '--standalone', 'auth', 'logout', integrationId, parsed.credentialId!];
}

function loginMethod(spec: {
  id: string;
  name: string;
  loginArgs: string[];
  endpoint: string;
}): ClientLoginMethod {
  return {
    id: spec.id,
    name: spec.name,
    async checkLogin(dir, env) {
      const db = join(dir, 'opencode.db');
      if (!existsSync(db)) return false;
      // A failed or unparseable list is an unknown state, not a confirmed sign-out: let both throw.
      const { stdout } = await runOpencode(OPENCODE_COMMAND, ['--standalone', 'auth', 'list', '--format', 'json'],
        { cwd: dir, env: sdk.layerEnv(env, { OPENCODE_DISABLE_MODELS_FETCH: '1' }), timeout: 15_000 });
      return integrationSignedIn(stdout, spec.id);
    },
    login: [OPENCODE_COMMAND, '--standalone', 'auth', 'login', ...spec.loginArgs],
    // v2 needs the credential id or label when no terminal is attached; decide from the list at execution time.
    logout: async (env) => {
      const credentials = { cwd: tmpdir(), env: sdk.layerEnv(env, { OPENCODE_DISABLE_MODELS_FETCH: '1' }), timeout: 15_000 };
      try {
        const { stdout } = await runOpencode(OPENCODE_COMMAND, ['--standalone', 'auth', 'list', '--format', 'json'], credentials);
        return integrationLogout(stdout, spec.id);
      } catch (error) {
        throw new sdk.HttpError(409, error instanceof Error ? error.message : '无法确定要注销的凭据');
      }
    },
    loginBrowser: { endpoint: spec.endpoint, env: { BROWSER: 'none' } },
  };
}

/**
 * opencode over ACP (measured with opencode 1.17.3 and 2.5.1). It takes MCP servers from `session/new` like the others.
 * What is its own: the member-level text goes in through a config file — `OPENCODE_CONFIG` names an
 * `opencode.json` whose `instructions` lists files to read, merged with the owner's own opencode config — so it
 * is a real system instruction rather than text in front of the first message. One folder per instance,
 * removed when the instance stops. Its default model can be one that answers nothing; the member's model option
 * picks another. Appending during a turn has not been measured, so it is not declared.
 */
export const opencodeClientSetup: ClientSetup = {
  command: OPENCODE_COMMAND,
  install({ platform }) {
    if (platform === 'win32') {
      return { command: ['npm', 'install', '-g', 'opencode-ai'], summary: 'npm install -g opencode-ai' };
    }
    const script = 'curl -fsSL https://opencode.ai/install | bash';
    return { command: shellCommand(platform, script), summary: script };
  },
  upgrade({ source }) {
    if (source?.kind === 'npm') return npmUpgrade(source.packageName ?? 'opencode-ai');
    return homebrewUpgrade(source) ?? {
      command: [OPENCODE_COMMAND, 'upgrade'], summary: `${OPENCODE_COMMAND} upgrade`,
      latest: (ctx) => githubLatestRelease('anomalyco/opencode', ctx),
    };
  },
};

export function opencodeAdapterPlugin(home: Home, ext?: ExternalPluginContext): Plugin {
  const plugin = acpClientPlugin(
    sdk,
    {
      id: 'opencode', title: 'opencode', command: OPENCODE_COMMAND, args: ['acp'],
      quotaAccountEnv: [
        'HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
        'OPENCODE_DB', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_API_KEY',
      ],
      quotaOptionsKey: opencodeQuotaOptionsKey,
      quota: opencodeQuota,
      memberTemplate: { color: { primary: '#3DD6D0' }, options: { handoffAt: 0.85 } },
      icon: '/clients/opencode.svg',
      inputExcludesCache: true,
      outputExcludesThought: true,
      async modelWindows(env) {
        // The CLI prints each provider/model ID followed by one JSON object. v2 removed `--verbose`; only that one
        // case means "no windows", so any other failure still surfaces instead of hiding a real problem.
        const options = { cwd: tmpdir(), env: sdk.layerEnv(env), timeout: 10_000, maxBuffer: 8 * 1024 * 1024 };
        let raw: string;
        try {
          ({ stdout: raw } = await runOpencode(OPENCODE_COMMAND, ['models', '--verbose'], options));
        } catch (error) {
          // Only the client's own rejection of `--verbose` means "no windows". Do not look at the exec error message,
          // which repeats the command line and would make any other failure look like the flag being unknown.
          const text = `${(error as { stderr?: unknown }).stderr ?? ''}\n${(error as { stdout?: unknown }).stdout ?? ''}`;
          if (!/unrecognized flag[^\n]*--verbose|unknown (?:argument|option)[^\n]*--verbose|unexpected argument[^\n]*--verbose/i.test(text)) throw error;
          return new Map<string, number | undefined>();
        }
        const entries = raw.split(/^(\S+\/\S+)\r?$/m);
        if (entries.length === 1 && entries[0]?.trim()) throw new Error('OpenCode 未返回可识别的模型目录');
        const windows = new Map<string, number | undefined>();
        for (let i = 1; i < entries.length; i += 2) {
          const model = JSON.parse(entries[i + 1]!) as { limit?: { context?: number } };
          windows.set(entries[i]!, windowTokens(model.limit?.context));
        }
        return windows;
      },
      // Without an API key: the client's own OpenCode Console / Go account (`opencode` device OAuth) or Google AI Ultra
      // plan sign-in (`google-ai-plan`). Each account gets its own isolated `OPENCODE_DB` and runs account commands
      // with `--standalone`, so it never reads the owner's login, legacy auth.json or another account's; HOME and
      // XDG_CONFIG_HOME stay untouched so the member's tools keep their usual git/gh environment.
      account: {
        local: {
          login: [OPENCODE_COMMAND, '--standalone', 'auth', 'login'],
          async checkLogin() {
            const { stdout } = await runOpencode(OPENCODE_COMMAND, ['--standalone', 'auth', 'list', '--format', 'json'],
              { cwd: tmpdir(), env: { OPENCODE_DISABLE_MODELS_FETCH: '1' }, timeout: 6000 });
            return authList(stdout).some((row) => parseConnections(row).connected);
          },
        },
        // The account directory holds only the client database. Prime it once with an isolated data dir so v2's
        // legacy credential import reads nothing from the owner's data; after that the member runs with its real
        // HOME/XDG and this database, so its tools keep their usual git/gh environment.
        async env(dir) {
          const db = join(dir, 'opencode.db');
          if (!existsSync(db)) {
            await runOpencode(OPENCODE_COMMAND, ['--standalone', 'auth', 'list', '--format', 'json'], {
              cwd: dir, timeout: 30_000,
              env: {
                OPENCODE_API_KEY: undefined, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_DB: db,
                OPENCODE_DISABLE_MODELS_FETCH: '1',
                XDG_DATA_HOME: join(dir, 'prime', 'data'), XDG_CONFIG_HOME: join(dir, 'prime', 'config'), XDG_CACHE_HOME: join(dir, 'prime', 'cache'),
              },
            });
          }
          return { OPENCODE_API_KEY: undefined, OPENCODE_DB: db };
        },
        methods: [
          loginMethod({
            id: 'opencode',
            name: 'OpenCode 官方登录',
            loginArgs: ['opencode', '--method', 'device'],
            endpoint: 'https://opencode.ai/console/device',
          }),
          loginMethod({
            id: 'google-ai-plan',
            name: 'Google AI Ultra',
            loginArgs: ['google-ai-plan'],
            endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
          }),
        ],
      },
      // With an API key: a provider of its own in the config file (which SDK adapter speaks the key's protocol, the
      // address, the key), holding the one model the member chose. Its model option then takes `hostlet/<model>`.
      keys: { protocols: ['openai', 'openai-responses', 'anthropic', 'gemini'], value: (id) => `hostlet/${id}` },
      // OpenCode takes context and output together. An explicit input limit also controls the usable budget.
      prepare({ systemPrompt, key, model: chosen }) {
        if (!systemPrompt && !key) return {};
        const temp = home.storage.temporary('opencode-config');
        const system = join(temp.path, 'system.md');
        const config = join(temp.path, 'opencode.json');
        const model = (chosen ?? '').replace(/^hostlet\//, '');
        const provider = key ? {
          hostlet: {
            npm: { openai: '@ai-sdk/openai-compatible', 'openai-responses': '@ai-sdk/openai', anthropic: '@ai-sdk/anthropic', gemini: '@ai-sdk/google' }[key.protocol], name: 'hostlet',
            options: { apiKey: key.apiKey, ...(key.endpoint ? { baseURL: key.endpoint } : {}) },
            models: model ? { [model]: { name: model } } : {},
          },
        } : undefined;
        const configuredModel = key && model ? `hostlet/${model}` : undefined;
        try {
          if (systemPrompt) writeFileSync(system, `${systemPrompt}\n`, { mode: 0o600 });
          writeFileSync(config, `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...(systemPrompt ? { instructions: [system] } : {}), ...(provider ? { provider, model: configuredModel } : {}) }, null, 2)}\n`, { mode: 0o600 });
        } catch (error) {
          temp.release();
          throw error;
        }
        return { model: configuredModel, env: { OPENCODE_CONFIG: config }, system: !!systemPrompt, temp };
      },
    },
    '通过 opencode acp 接 opencode。系统提示经它自己的配置文件给（OPENCODE_CONFIG 指向一份带 instructions 的 opencode.json，和你自己的 opencode 配置合并）。它默认的模型可能什么都不回，在成员的「编辑」里选一个你有凭据的模型。回合进行中的追加没有实测过，新消息由宿主排队。',
  );
  return {
    ...plugin,
    start(ctx) {
      plugin.start!(ctx);
      if (!ext) return;
      clientSetupOps(ctx, createClientSetup(ctx, {
        host: sdk, home, ext, id: 'opencode', title: 'opencode', command: OPENCODE_COMMAND,
        detect: () => detectCommand(OPENCODE_COMMAND, sdk), setup: opencodeClientSetup,
      }), 'opencode');
    },
  };
}

/** Wires the client install/upgrade control declared in this plugin's `plugin.yaml` to the shared kit flow. */
function clientSetupOps(ctx: Ctx, client: ClientSetupController, title: string): void {
  const entry = ctx.when('entry');
  if (!entry) return;
  const base = '/api/plugins/adapter-opencode/client/';
  ctx.effect(entry.op({ name: 'adapter_opencode.client_status', about: `读取 ${title} 客户端的安装、版本和升级任务状态。`, http: ['POST', base + 'status'], run: client.status }));
  ctx.effect(entry.op({ name: 'adapter_opencode.client_install', about: `在本地控制台终端安装 ${title} 客户端。`, http: ['POST', base + 'install'], localPage: true, run: client.install }));
  ctx.effect(entry.op({ name: 'adapter_opencode.client_upgrade', about: `在本地控制台终端升级 ${title} 客户端。`, http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
  ctx.effect(entry.op({ name: 'adapter_opencode.client_progress', about: `重新打开正在运行的 ${title} 安装/升级终端。`, http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
  if (client.check) ctx.effect(entry.op({ name: 'adapter_opencode.client_check', about: `立即检查 ${title} 客户端是否有新版本。`, http: ['POST', base + 'check'], run: client.check }));
}

export default opencodeAdapterPlugin;
