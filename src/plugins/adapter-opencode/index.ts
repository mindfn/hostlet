import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { acpClientPlugin, catalogOutput, windowTokens, upstreamCode } from '@hostlet/adapter-kit';
import type { Home } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';

const runOpencode = promisify(execFile);

/**
 * opencode over ACP (measured with opencode 1.17.3). It takes MCP servers from `session/new` like the others.
 * What is its own: the member-level text goes in through a config file — `OPENCODE_CONFIG` names an
 * `opencode.json` whose `instructions` lists files to read, merged with the owner's own opencode config — so it
 * is a real system instruction rather than text in front of the first message. One folder per instance,
 * removed when the instance stops. Its default model can be one that answers nothing; the member's model option
 * picks another. Appending during a turn has not been measured, so it is not declared.
 */
export function opencodeAdapterPlugin(home: Home) {
  return acpClientPlugin(
    sdk,
    {
      id: 'opencode', title: 'opencode', command: 'opencode', args: ['acp'],
      memberTemplate: { name: 'Tilde', color: { primary: '#3DD6D0' }, avatarPath: '/avatars/opencode.svg', options: { handoffAt: 0.85 } },
      icon: '/clients/opencode.svg',
      inputExcludesCache: true,
      outputExcludesThought: true,
      failure: (data) => upstreamCode(data.errorName),
      async modelWindows(env) {
        // The CLI prints each provider/model ID followed by one JSON object. v2 removed `--verbose`; without it only
        // the IDs are left, so its windows stay unknown rather than the whole catalog failing.
        let raw: string;
        try {
          raw = await catalogOutput('opencode', ['models', '--verbose'], env);
        } catch {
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
      // Without an API key: the client's own Google AI Ultra plan sign-in (opencode v2 integration `google-ai-plan`).
      // The account directory isolates the client's database and config, so a member never reads the owner's own
      // opencode login; HOME and XDG stay untouched so the member's tools keep their usual git/gh environment.
      account: {
        env: (dir) => ({ OPENCODE_DB: join(dir, 'opencode.db'), OPENCODE_CONFIG_DIR: dir }),
        async checkLogin(dir, env) {
          if (!existsSync(join(dir, 'opencode.db'))) return false;
          try {
            const { stdout } = await runOpencode('opencode', ['auth', 'list'], { cwd: dir, env: { ...process.env, ...env }, timeout: 10_000 });
            return /Google AI Ultra plan|google-ai-plan/i.test(stdout);
          } catch {
            return false;
          }
        },
        login: ['opencode', 'auth', 'login', 'google-ai-plan'],
        logout: ['opencode', 'auth', 'logout', 'google-ai-plan'],
        loginBrowser: { endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', env: { BROWSER: 'none' } },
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
}

export default opencodeAdapterPlugin;
