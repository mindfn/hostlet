import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  acpAdapter, acpClientPlugin, createClientSetup, homebrewUpgrade, isUpdateAvailable, parseSemver, shellCommand,
  type AcpClient, type ClientSetup, type ClientSetupController, type ClientUpdateInfo,
} from '@hostlet/adapter-kit';
import type { Ctx, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';
import { withAgyAppendSilence } from './append-silence.ts';
import { agyAccountArgs } from './command.ts';
import { withAgyMcpLoading } from './mcp-loading.ts';
import { openAgyWithMcpRecovery, takeAgyMcpStartupRetry } from './mcp-recovery.ts';
import { agyQuotaOptionsKey, createAgyQuota } from './quota.ts';
import { agySessionFailure, agyStartupFailure, configuredLog, watchAgyFailure, withAgyExecutorRecovery } from './terminal.ts';

const AGY_CLEAN_AUTH_ENV = {
  ANTIGRAVITY_GEMINI_DIR: undefined, ANTIGRAVITY_APP_DATA_DIR: undefined, ANTIGRAVITY_CONFIG_REL_DIR: undefined,
  AGY_ADC_AUTH: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined,
  AGY_LLM_GATEWAY_API_KEY: undefined, AGY_ACP_ENABLE_GATEWAY_AUTH: undefined, AGY_CDE_SEAMLESS_AUTH: undefined,
  GOOGLE_APPLICATION_CREDENTIALS: undefined, GOOGLE_GENAI_USE_VERTEXAI: undefined,
};

const AGY_RELEASES_URL = 'https://antigravity.google/api/releases.json';
const AGY_MCP_LOG_TAIL_CHARS = 4_000;

function readAgyMcpLogTail(path: string | undefined): string | undefined {
  if (!path) return;
  try {
    const lines = readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /mcp|initialize|tools\/list/i.test(line))
      .slice(-24)
      .join(' | ')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/(?:authorization|api[_-]?key|access[_-]?token|id[_-]?token|cookie)[=:]\s*\S+/gi, '[redacted]')
      .replace(/([?&](?:token|key|api_key|access_token|id_token)=)[^&\s]+/gi, '$1[redacted]');
    if (!lines) return;
    return lines.slice(-AGY_MCP_LOG_TAIL_CHARS);
  } catch {
    return;
  }
}

/** What `agy update` installs: the CLI entry of Antigravity's release feed. */
async function agyLatestRelease({ currentVersion, signal }: { currentVersion: string; signal: AbortSignal }): Promise<ClientUpdateInfo | undefined> {
  const current = parseSemver(currentVersion);
  if (!current) return undefined;
  const response = await fetch(AGY_RELEASES_URL, { headers: { accept: 'application/json' }, signal });
  if (!response.ok) return undefined;
  const payload = await response.json() as { latest?: { cli?: { version?: unknown; url?: unknown } } };
  const latestRaw = typeof payload.latest?.cli?.version === 'string' ? payload.latest.cli.version : undefined;
  const latest = latestRaw ? parseSemver(latestRaw)?.normalized : undefined;
  if (!latest || !isUpdateAvailable(current.normalized, latest)) return undefined;
  const relUrl = typeof payload.latest?.cli?.url === 'string' ? payload.latest.cli.url : '/docs/changelog/?tab=cli';
  return {
    current: current.normalized,
    latest,
    releaseUrl: relUrl.startsWith('http') ? relUrl : `https://antigravity.google${relUrl}`,
  };
}

export const agyClientSetup: ClientSetup = {
  command: 'agy',
  install({ platform }) {
    if (platform === 'win32') {
      const script = 'irm https://antigravity.google/cli/install.ps1 | iex';
      return { command: shellCommand(platform, script), summary: script };
    }
    const script = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    return { command: shellCommand(platform, script), summary: script };
  },
  upgrade({ source }) {
    return homebrewUpgrade(source) ?? { command: ['agy', 'update'], summary: 'agy update', latest: agyLatestRelease };
  },
};

/** Wires the client install/upgrade control declared in this plugin's `plugin.yaml` to the shared kit flow. */
function clientSetupOps(ctx: Ctx, client: ClientSetupController, title: string): void {
  const entry = ctx.when('entry');
  if (!entry) return;
  const base = '/api/plugins/adapter-agy/client/';
  ctx.effect(entry.op({ name: 'adapter_agy.client_status', about: `读取 ${title} 客户端的安装、版本和升级任务状态。`, http: ['POST', base + 'status'], run: client.status }));
  ctx.effect(entry.op({ name: 'adapter_agy.client_install', about: `在本地控制台终端安装 ${title} 客户端。`, http: ['POST', base + 'install'], localPage: true, run: client.install }));
  ctx.effect(entry.op({ name: 'adapter_agy.client_upgrade', about: `在本地控制台终端升级 ${title} 客户端。`, http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
  ctx.effect(entry.op({ name: 'adapter_agy.client_progress', about: `重新打开正在运行的 ${title} 安装/升级终端。`, http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
  if (client.check) ctx.effect(entry.op({ name: 'adapter_agy.client_check', about: `立即检查 ${title} 客户端是否有新版本。`, http: ['POST', base + 'check'], run: client.check }));
}

/**
 * agy 1.5+ greets with `_meta.antigravity.systemPrompt.append` and then adds that text to its system prompt.
 * Verified on 1.6.1: the text given to `session/new` stays with the conversation; the text given to `session/load`
 * applies to that process only, after the stored one, and is dropped when it is the same text.
 */
const agySystemPromptMeta: NonNullable<AcpClient['systemPromptMeta']> = (can, append) => {
  const antigravity = (can._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | undefined)?.antigravity;
  return antigravity?.systemPrompt?.append === true ? { antigravity: { systemPrompt: { append } } } : undefined;
};

/** agy names a command `CommandLine` and a file `Path`, and reaches some MCP tools through one tool of its own, `call_mcp_tool` (verified on 1.5.16). */
const agyToolCall: NonNullable<AcpClient['toolCall']> = ({ rawInput }) => {
  const { CommandLine, Path, ...rest } = (rawInput ?? {}) as Record<string, unknown>;
  if (typeof CommandLine === 'string') return { rawInput: { command: CommandLine } };
  if (typeof Path === 'string') return { rawInput: { path: Path, ...rest } };
  // The same spelling as the MCP tools agy calls directly.
  if (typeof rest.ServerName === 'string' && typeof rest.ToolName === 'string') return { name: `mcp_${rest.ServerName}_${rest.ToolName}`, rawInput: rest.Arguments ?? {} };
};

/** A prompt sent during an agy turn takes over its remaining output and final result (verified on 1.5.16 and 1.5.20). */
export const agyAdapterPlugin = (home: Home, ext?: ExternalPluginContext): Plugin => {
  const client: AcpClient = {
    id: 'agy', title: 'Gemini', command: 'agy', args: ['acp'],
    quotaAccountEnv: ['HOME', 'USERPROFILE', 'GEMINI_HOME', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', ...Object.keys(AGY_CLEAN_AUTH_ENV)],
    quotaOptionsKey: agyQuotaOptionsKey,
    append: 'supersede',
    memberTemplate: { name: 'Pollux', color: { primary: '#2B3A8C' }, options: { handoffAt: 0.85 } },
    icon: '/clients/agy.svg',
    accountArgs: agyAccountArgs,
    account: {
      env: (dir) => ({
        GEMINI_HOME: join(dir, '.gemini'), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        ...AGY_CLEAN_AUTH_ENV,
      }),
      // Layout under GEMINI_HOME as agy 1.x writes it: conversations and per-conversation artifacts, and its own logs.
      storage: () => [
        { path: '.gemini/antigravity-cli/conversations', kind: 'sessions' },
        { path: '.gemini/antigravity-cli/brain', kind: 'sessions' },
        { path: '.gemini/antigravity-cli/log', kind: 'log' },
      ],
      methods: [{
        id: 'login', name: 'Antigravity 登录',
        credentialFile: (dir) => join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        login: (env) => ['agy', 'acp', '--login', ...agyAccountArgs(env)],
        // The native CLI checks for a remote terminal before launching the OS opener; it still prints the full OAuth link.
        loginBrowser: { endpoint: 'https://accounts.google.com/o/oauth2/auth', env: { SSH_TTY: 'hostlet' } },
      }],
    },
    inputExcludesCache: true,
    sessionFailure: agySessionFailure,
    quota: createAgyQuota(home.storage.temporary),
    systemPromptMeta: agySystemPromptMeta,
    toolCall: agyToolCall,
  };
  const adapter = {
    ...acpAdapter(sdk, client),
    open(ctx: sdk.InstanceContext) {
      const mcpRetry = { reopened: false };
      return openAgyWithMcpRecovery(ctx, () => {
        let privateLog: string | undefined;
        let cachedMcpReadyFailure: string | undefined;
        const attempt = acpAdapter(sdk, {
          ...client,
          prepare({ command, cwd }) {
            const [, ...args] = command;
            const configured = configuredLog(args);
            if (configured !== undefined) {
              return configured ? { watchFailure: watchAgyFailure(resolve(cwd, configured), false) } : {};
            }
            const launchesAgy = args.includes('acp') && /^agy(?:\.exe|\.cmd)?$/i.test(basename(command[0]));
            if (!launchesAgy || args.includes('--')) return {};
            const temp = home.storage.temporary('agy-acp');
            const log = join(temp.path, 'acp.log');
            try {
              writeFileSync(log, '', { flag: 'wx', mode: 0o600 });
            } catch (error) {
              temp.release();
              throw error;
            }
            privateLog = log;
            return {
              command: [...command, '--log-file', log],
              temp,
              watchFailure: watchAgyFailure(log, true),
            };
          },
        });
        return {
          instance: withAgyMcpLoading(attempt, home.storage.temporary, {
            onReadyTimeout: ({ cachedPending }) => {
              cachedMcpReadyFailure = cachedPending.length
                ? `agy MCP 握手未在首条提示前完成：${cachedPending.join(', ')}`
                : undefined;
              if (!cachedPending.length) return;
              const tail = readAgyMcpLogTail(privateLog);
              return `acpLogTail=${tail ?? '(unavailable)'}`;
            },
          }).open(ctx),
          startupFailure: (input) => {
            const mcp = cachedMcpReadyFailure;
            cachedMcpReadyFailure = undefined;
            const terminal = privateLog && agyStartupFailure(privateLog, { checkExperiments: input.mcpServers.length > 0 });
            return takeAgyMcpStartupRetry(mcpRetry, terminal, mcp);
          },
        };
      });
    },
  };
  const plugin = acpClientPlugin(
    sdk,
    client,
    '通过 agy acp 接 Gemini（Antigravity 的命令行）。模型、思考强度和模式由客户端列出。支持向运行中的回合追加输入，最新请求接管该回合的后续输出与终态。',
  );
  return {
    ...plugin,
    start(ctx) {
      const instances = ctx.get('instances');
      ctx.implement('adapter', {
        name: client.id,
        adapter: withAgyExecutorRecovery(
          withAgyAppendSilence(adapter),
          (scope, reason) => instances.stop(scope, { force: false, reason }),
        ),
      });
      if (!ext) return;
      clientSetupOps(ctx, createClientSetup(ctx, {
        host: sdk,
        home,
        ext,
        id: client.id,
        title: client.title,
        command: client.command,
        detect: adapter.detect!,
        setup: agyClientSetup,
      }), client.title);
    },
  };
};

export default agyAdapterPlugin;
