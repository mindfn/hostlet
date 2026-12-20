import { join } from 'node:path';
import {
  acpClientPlugin, catalogOutput, createClientSetup, detectCommand, homebrewLatestVersion, npmLatestVersion, shellCommand, windowTokens, type AcpClient, type ClientSetup,
  type ClientSetupController,
} from '@hostlet/adapter-kit';
import type { Ctx, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';
import { watchKimiFailure } from './failure.ts';
import { KIMI_COMMAND, kimiQuota, kimiQuotaOptionsKey } from './quota.ts';

/** Clears inherited Kimi auth variables for spawned child processes without touching host or system config. */
const KIMI_CLEAN_AUTH_ENV: NodeJS.ProcessEnv = {
  KIMI_API_KEY: undefined,
  KIMI_MODEL_API_KEY: undefined,
  KIMI_MODEL_NAME: undefined,
  KIMI_MODEL_PROVIDER_TYPE: undefined,
  KIMI_MODEL_BASE_URL: undefined,
  KIMI_MODEL_MAX_CONTEXT_SIZE: undefined,
  MOONSHOT_API_KEY: undefined,
};

export const kimiClientSetup: ClientSetup = {
  command: KIMI_COMMAND,
  install({ platform }) {
    if (platform === 'win32') {
      const script = 'irm https://code.kimi.ai/kimi-code/install.ps1 | iex';
      return { command: shellCommand(platform, script), summary: script };
    }
    const script = 'curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash';
    return { command: shellCommand(platform, script), summary: script };
  },
  upgrade({ source }) {
    if (source?.kind === 'homebrew-cask') {
      const pkg = source.packageName ?? 'kimi';
      return { command: ['brew', 'upgrade', '--cask', pkg], summary: `brew upgrade --cask ${pkg}` };
    }
    if (source?.kind === 'homebrew-formula') {
      const pkg = source.packageName ?? 'kimi';
      return { command: ['brew', 'upgrade', pkg], summary: `brew upgrade ${pkg}` };
    }
    if (source?.kind === 'npm') {
      const pkg = source.packageName ?? '@moonshot-ai/kimi-code';
      return { command: ['npm', 'install', '-g', `${pkg}@latest`], summary: `npm install -g ${pkg}@latest` };
    }
    return { command: [KIMI_COMMAND, 'upgrade'], summary: `${KIMI_COMMAND} upgrade` };
  },
  checkUpdate: (ctx) => homebrewLatestVersion(ctx) ?? npmLatestVersion('@moonshot-ai/kimi-code', ctx),
};

const KIMI_ABOUT = '通过 kimi acp 接 Kimi。实测：它在回合进行中不收新输入（直接拒绝），所以新消息由宿主排队；它自带的后台任务通知不经 ACP 发出来，要等结果用平台的后台任务。用密钥时按它文档里的 KIMI_MODEL_* 变量给，不改它自己的配置。额度用尽等上游失败它在 ACP 上只报正常结束，适配器从它的会话记录读出原因，按它的原话报失败。';

const kimiClient: AcpClient = {
  id: 'kimi', title: 'Kimi', command: KIMI_COMMAND, args: ['acp'], skillsDir: '.kimi-code/skills',
  textBeforeTools: 'progress',
  quotaAccountEnv: ['KIMI_CODE_HOME', 'HOME', 'USERPROFILE', 'KIMI_API_KEY', 'MOONSHOT_API_KEY',
    'KIMI_MODEL_API_KEY', 'KIMI_MODEL_NAME', 'KIMI_MODEL_PROVIDER_TYPE', 'KIMI_MODEL_BASE_URL'],
  quotaOptionsKey: kimiQuotaOptionsKey,
  memberTemplate: { name: 'Umbra', color: { primary: '#2B2140' }, avatarPath: '/avatars/kimi.svg', options: { handoffAt: 0.85 } },
  icon: '/clients/kimi.svg',
  account: {
    env: (dir) => ({ ...KIMI_CLEAN_AUTH_ENV, KIMI_CODE_HOME: join(dir, '.kimi-code') }),
    // Its own cache and logs under KIMI_CODE_HOME. Sessions are not offered: losing one is not known to read as a gone session here.
    storage: () => [
      { path: '.kimi-code/cache', kind: 'cache' },
      { path: '.kimi-code/logs', kind: 'log' },
    ],
    methods: [{
      id: 'login', name: 'Kimi 登录',
      credentialFile: (dir) => join(dir, '.kimi-code', 'credentials', 'kimi-code.json'),
      login: [KIMI_COMMAND, 'login'],
    }],
  },
  quota: kimiQuota,
  // Kimi's documented way to run on a key without touching its config: the KIMI_MODEL_* variables make a
  // provider for this process only. The model's name is required, and is what switches it on.
  keys: { protocols: ['openai', 'anthropic'], contextWindow: true },
  async modelWindows(env) {
    const listing = JSON.parse(await catalogOutput(KIMI_COMMAND, ['provider', 'list', '--json'], env)) as {
      models: Record<string, { maxContextSize?: number }>;
    };
    return new Map(Object.entries(listing.models).map(([alias, model]) => [alias, windowTokens(model.maxContextSize)]));
  },
  prepare({ key, model, contextWindow }) {
    const watchFailure = watchKimiFailure();
    if (!key) return { watchFailure };
    return { model, watchFailure, env: {
      ...KIMI_CLEAN_AUTH_ENV,
      KIMI_MODEL_NAME: model!, KIMI_MODEL_API_KEY: key.apiKey, KIMI_MODEL_PROVIDER_TYPE: key.protocol,
      ...(contextWindow === undefined ? {} : { KIMI_MODEL_MAX_CONTEXT_SIZE: String(contextWindow) }),
      ...(key.endpoint ? { KIMI_MODEL_BASE_URL: key.endpoint } : {}),
    } };
  },
};

/**
 * Kimi over ACP. Measured: a prompt sent while a turn runs is refused (-32600), and turns it starts by itself for its own
 * background tasks never appear over ACP. A turn that fails upstream (2.8.1) still answers `end_turn`; see failure.ts.
 */
export const kimiAdapterPlugin: Plugin = acpClientPlugin(sdk, kimiClient, KIMI_ABOUT);

/** Wires the client install/upgrade control declared in this plugin's `plugin.yaml` to the shared kit flow. */
function clientSetupOps(ctx: Ctx, client: ClientSetupController, title: string): void {
  const entry = ctx.when('entry');
  if (!entry) return;
  const base = '/api/plugins/adapter-kimi/client/';
  ctx.effect(entry.op({ name: 'adapter_kimi.client_status', about: `读取 ${title} 客户端的安装、版本和升级任务状态。`, http: ['POST', base + 'status'], run: client.status }));
  ctx.effect(entry.op({ name: 'adapter_kimi.client_install', about: `在本地控制台终端安装 ${title} 客户端。`, http: ['POST', base + 'install'], localPage: true, run: client.install }));
  ctx.effect(entry.op({ name: 'adapter_kimi.client_upgrade', about: `在本地控制台终端升级 ${title} 客户端。`, http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
  ctx.effect(entry.op({ name: 'adapter_kimi.client_progress', about: `重新打开正在运行的 ${title} 安装/升级终端。`, http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
  if (client.check) ctx.effect(entry.op({ name: 'adapter_kimi.client_check', about: `立即检查 ${title} 客户端是否有新版本。`, http: ['POST', base + 'check'], run: client.check }));
}

export default function createKimiAdapterPlugin(home?: Home, ext?: ExternalPluginContext): Plugin {
  return {
    ...kimiAdapterPlugin,
    start(ctx) {
      kimiAdapterPlugin.start!(ctx);
      if (!home || !ext) return;
      clientSetupOps(ctx, createClientSetup(ctx, {
        host: sdk, home, ext, id: kimiClient.id, title: kimiClient.title, command: kimiClient.command,
        detect: () => detectCommand(kimiClient.command, sdk), setup: kimiClientSetup,
      }), kimiClient.title);
    },
  };
}
