import { join } from 'node:path';
import { acpClientPlugin, catalogOutput, windowTokens } from '@hostlet/adapter-kit';
import * as sdk from 'hostlet/sdk';
import { exhaustedUntil, kimiHome, watchKimiFailure } from './failure.ts';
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

/**
 * Kimi over ACP. Measured: a prompt sent while a turn runs is refused (-32600), and turns it starts by itself for its own
 * background tasks never appear over ACP. A turn that fails upstream (2.8.1) still answers `end_turn`; see failure.ts.
 */
export const kimiAdapterPlugin = acpClientPlugin(
  sdk,
  {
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
    prepare({ key, model, contextWindow, env, memberEnv, options }) {
      const home = kimiHome({ ...process.env, ...memberEnv, ...env });
      // A spent account is retried once its exhausted windows reset.
      const watchFailure = watchKimiFailure(home, async () =>
        exhaustedUntil(await kimiQuota({ options, ...(key ? { key } : {}), ...(env ? { env } : {}), ...(memberEnv ? { memberEnv } : {}) })));
      if (!key) return { watchFailure };
      return { model, watchFailure, env: {
        ...KIMI_CLEAN_AUTH_ENV,
        KIMI_MODEL_NAME: model!, KIMI_MODEL_API_KEY: key.apiKey, KIMI_MODEL_PROVIDER_TYPE: key.protocol,
        ...(contextWindow === undefined ? {} : { KIMI_MODEL_MAX_CONTEXT_SIZE: String(contextWindow) }),
        ...(key.endpoint ? { KIMI_MODEL_BASE_URL: key.endpoint } : {}),
      } };
    },
  },
  '通过 kimi acp 接 Kimi。实测：它在回合进行中不收新输入（直接拒绝），所以新消息由宿主排队；它自带的后台任务通知不经 ACP 发出来，要等结果用平台的后台任务。用密钥时按它文档里的 KIMI_MODEL_* 变量给，不改它自己的配置。额度用尽等上游失败它在 ACP 上只报正常结束，适配器从它的会话记录读出原因；额度用尽归为账号失败，按额度窗口的重置时间排队重试。',
);

export default kimiAdapterPlugin;
