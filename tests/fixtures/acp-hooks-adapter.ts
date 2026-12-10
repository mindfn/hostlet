import { join } from 'node:path';
import { acpClientPlugin } from '@hostlet/adapter-kit';
import * as sdk from '../../src/sdk/index.ts';

const inProcess = ['--process-model', 'in-process'];

function accountConfigArgs(env: NodeJS.ProcessEnv): string[] {
  return env.XDG_DATA_HOME ? ['--config', join(env.XDG_DATA_HOME, '..', 'config', 'devin', 'config.json')] : [];
}

function accountCommand(env: NodeJS.ProcessEnv, ...args: string[]): [string, ...string[]] {
  return ['devin', ...accountConfigArgs(env), ...args, ...inProcess];
}

/** Test-only ACP adapter plugin exercising adapter-kit's extension hooks (account, sessions, sessionMeta, loadError, failure, tokenFromMeta). */
export function acpHooksAdapterPlugin(id = 'devin') {
  return acpClientPlugin(
    sdk,
    {
      id, title: 'ACP Hooks Fixture', command: id, args: ['acp'], append: true, sessions: true,
      account: {
        env: (dir) => ({
          XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache'),
          DEVIN_SESSIONS_DIR: undefined, DEVIN_SESSION_STORE: undefined, CHISEL_SESSION_DB: undefined,
          DEVIN_API_KEY: undefined, WINDSURF_API_KEY: undefined,
        }),
        storage: () => [
          { path: 'data/devin/cli/sessions.db', kind: 'sessions' },
          { path: 'data/devin/cli/sessions.db-wal', kind: 'sessions' },
          { path: 'data/devin/cli/sessions.db-shm', kind: 'sessions' },
          { path: 'data/devin/cli/summaries', kind: 'sessions' },
          { path: 'data/devin/cli/logs', kind: 'log' },
          { path: 'cache/devin', kind: 'cache' },
        ],
        methods: [{
          id: 'login', name: 'Devin 登录',
          credentialFile: (dir) => join(dir, 'data', 'devin', 'credentials.toml'),
          login: (env) => accountCommand(env, 'auth', 'login', '--force-manual-token-flow'),
          logout: (env) => accountCommand(env, 'auth', 'logout'),
          loginBrowser: { endpoint: 'https://app.devin.ai/auth/cli/continue' },
        }],
      },
      accountArgs(env, args) {
        const subcommand = Math.max(args.indexOf('acp'), 0);
        const global = args.slice(0, subcommand);
        const config = global.some((arg) => arg === '--config' || arg.startsWith('--config=')) ? [] : accountConfigArgs(env);
        const end = args.at(-1) === '--' ? args.length - 1 : args.length;
        return { args: [...global, ...config, ...args.slice(subcommand, end), ...inProcess, ...args.slice(end)] };
      },
      sessionMeta(meta) {
        if (meta['cognition.ai/hasUserMessages'] === false) return false;
        if (!meta['cognition.ai/isLocked']) return {};
        const pid = meta['cognition.ai/lockHolderPid'];
        return { held: typeof pid === 'number' ? { pid } : {} };
      },
      loadError(data) {
        const kind = data['cognition.ai/errorKind'];
        if (kind === 'session_not_found') return new sdk.SessionGoneError('客户端里没有这个会话（没说过话的空会话也接不上）');
        if (kind === 'session_locked') {
          const pid = data['cognition.ai/lockHolderPid'];
          return `这个会话在别的进程里开着${pid ? `（pid ${pid}）` : ''}，先把那边关掉再接`;
        }
      },
      failure(data) {
        const kind = data['cognition.ai/errorKind'];
        if (kind === 'resource_exhausted' || kind === 'permission_denied') return 'account';
        if (kind === 'unavailable') return 'provider';
      },
      retryAt(error, now) {
        const ms = error.data?.['cognition.ai/resetAfterMs'];
        return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? now + ms : undefined;
      },
      tokenFromMeta(meta, field) {
        return meta[`cognition.ai/${field}`];
      },
    },
    'Test-only ACP adapter exercising adapter-kit extension hooks.',
  );
}
