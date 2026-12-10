import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { acpClientPlugin, windowTokens, upstreamCode } from '@hostlet/adapter-kit';
import type { Home } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';

const runOpencode = promisify(execFile);

/**
 * Whether this opencode exposes the Google AI Ultra plan sign-in. It is a v2 integration (`google-ai-plan`) that also
 * shipped disabled behind a flag in an earlier v2 patch, so the version alone is not enough: ask the client itself,
 * non-interactively, which methods the integration offers. Runs in its own data dir so the probe never creates a
 * database in the owner's opencode data. Detected once at load, so an in-place upgrade is picked up on plugin reload.
 */
function supportsPlanSignIn(home: Home): boolean {
  try {
    const out = execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 5_000 });
    const major = Number(/(\d+)\./.exec(out)?.[1]);
    if (!Number.isFinite(major) || major < 2) return false; // v1 has no such integration; skip the probe.
  } catch {
    return false;
  }
  const temp = home.storage.temporary('opencode-plan-probe');
  try {
    const probe = spawnSync('opencode', ['--standalone', 'auth', 'login', 'google-ai-plan', '--method', '__hostlet_probe'], {
      encoding: 'utf8', timeout: 10_000, input: '',
      env: {
        ...process.env,
        OPENCODE_CONFIG: undefined, OPENCODE_DB: undefined, OPENCODE_CONFIG_DIR: undefined,
        XDG_DATA_HOME: join(temp.path, 'data'), XDG_CONFIG_HOME: join(temp.path, 'config'), XDG_CACHE_HOME: join(temp.path, 'cache'),
      },
    });
    return /Available:\s*google\b/.test(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`);
  } catch {
    return false;
  } finally {
    temp.release();
  }
}

/**
 * Validate the official `auth list --format json` shape and return the plan credential. Status and logout share this
 * one result: a row that is not a list of identified integrations, a plan row without a connections array, or a
 * connection that is malformed (a credential without an id, an env entry without a name) is an unknown state.
 */
function parsePlanCredential(stdout: string): { signedIn: boolean; credentialId?: string } {
  const list = JSON.parse(stdout) as unknown;
  if (!Array.isArray(list)) throw new Error('OpenCode auth list 不是列表');
  for (const row of list) {
    if (!row || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') {
      throw new Error('OpenCode auth list 含无效条目');
    }
  }
  const plan = (list as { id: string; connections?: unknown }[]).find((row) => row.id === 'google-ai-plan');
  if (!plan) return { signedIn: false };
  if (!Array.isArray(plan.connections)) throw new Error('OpenCode auth list 的 google-ai-plan 缺少 connections');
  let credentialId: string | undefined;
  for (const connection of plan.connections as unknown[]) {
    if (!connection || typeof connection !== 'object' || typeof (connection as { type?: unknown }).type !== 'string') {
      throw new Error('OpenCode auth list 含无效连接');
    }
    const { type, id, name } = connection as { type: string; id?: unknown; name?: unknown };
    if (type === 'credential') {
      if (typeof id !== 'string' || !id) throw new Error('OpenCode 凭据缺少 ID');
      if (credentialId !== undefined) throw new Error('OpenCode 有多条凭据，无法唯一确定注销对象');
      credentialId = id;
    } else if (type === 'env') {
      if (typeof name !== 'string' || !name) throw new Error('OpenCode 环境连接缺少变量名');
    } else {
      throw new Error('OpenCode auth list 含无法识别的连接类型');
    }
  }
  return credentialId ? { signedIn: true, credentialId } : { signedIn: false };
}

/** Whether the plan has a stored credential. A list that is not well-formed is unknown, not signed out. */
export function planSignedIn(stdout: string): boolean {
  return parsePlanCredential(stdout).signedIn;
}

/**
 * The logout command for an execution-time list: nothing when the account is already signed out, the command with
 * the unique credential id otherwise. Unknown shapes and several credentials throw, so no CLI logout runs.
 */
export function planLogout(stdout: string): [string, ...string[]] | undefined {
  const parsed = parsePlanCredential(stdout);
  if (!parsed.signedIn) return undefined;
  return ['opencode', '--standalone', 'auth', 'logout', 'google-ai-plan', parsed.credentialId!];
}

/**
 * opencode over ACP (measured with opencode 1.17.3). It takes MCP servers from `session/new` like the others.
 * What is its own: the member-level text goes in through a config file — `OPENCODE_CONFIG` names an
 * `opencode.json` whose `instructions` lists files to read, merged with the owner's own opencode config — so it
 * is a real system instruction rather than text in front of the first message. One folder per instance,
 * removed when the instance stops. Its default model can be one that answers nothing; the member's model option
 * picks another. Appending during a turn has not been measured, so it is not declared.
 */
export function opencodeAdapterPlugin(home: Home) {
  const planSignIn = supportsPlanSignIn(home);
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
        // The CLI prints each provider/model ID followed by one JSON object. v2 removed `--verbose`; only that one
        // case means "no windows", so any other failure still surfaces instead of hiding a real problem.
        const options = { cwd: tmpdir(), env: { ...process.env, ...env }, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' as const };
        let raw: string;
        try {
          ({ stdout: raw } = await runOpencode('opencode', ['models', '--verbose'], options));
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
      // Without an API key: the client's own Google AI Ultra plan sign-in (opencode v2 integration `google-ai-plan`).
      // The account directory isolates the data dir, database and config, and each account gets its own private
      // service, so it never reads the owner's login, legacy auth.json or another account's; HOME and XDG_CONFIG_HOME
      // stay untouched so the member's tools keep their usual git/gh environment.
      ...(planSignIn ? {
        account: {
          // The account directory holds only the client database. Prime it once with an isolated data dir so v2's
          // legacy credential import reads nothing from the owner's data; after that the member runs with its real
          // HOME/XDG and this database, so its tools keep their usual git/gh environment.
          async env(dir) {
            const db = join(dir, 'opencode.db');
            if (!existsSync(db)) {
              await runOpencode('opencode', ['--standalone', 'auth', 'list', '--format', 'json'], {
                cwd: dir, timeout: 30_000, encoding: 'utf8',
                env: {
                  ...process.env,
                  OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_DB: db,
                  XDG_DATA_HOME: join(dir, 'prime', 'data'), XDG_CONFIG_HOME: join(dir, 'prime', 'config'), XDG_CACHE_HOME: join(dir, 'prime', 'cache'),
                },
              });
            }
            return { OPENCODE_DB: db };
          },
          methods: [{
            id: 'google-ai-plan', name: 'Google AI Ultra',
            async checkLogin(dir, env) {
              const db = join(dir, 'opencode.db');
              if (!existsSync(db)) return false;
              // A failed or unparseable list is an unknown state, not a confirmed sign-out: let both throw.
              const { stdout } = await runOpencode('opencode', ['--standalone', 'auth', 'list', '--format', 'json'],
                { cwd: dir, env: { ...process.env, ...env }, timeout: 15_000, encoding: 'utf8' });
              return planSignedIn(stdout);
            },
            login: ['opencode', '--standalone', 'auth', 'login', 'google-ai-plan'],
            // v2 needs the credential id or label when no terminal is attached; decide from the list at execution time.
            logout: (env) => {
              const credentials = { cwd: tmpdir(), env: { ...process.env, ...env }, timeout: 15_000, encoding: 'utf8' as const };
              try {
                return planLogout(String(execFileSync('opencode', ['--standalone', 'auth', 'list', '--format', 'json'], credentials)));
              } catch (error) {
                throw new sdk.HttpError(409, error instanceof Error ? error.message : '无法确定要注销的凭据');
              }
            },
            loginBrowser: { endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', env: { BROWSER: 'none' } },
          }],
        },
      } : {}),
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
