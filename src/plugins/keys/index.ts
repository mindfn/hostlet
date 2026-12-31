import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { listModels } from '@hostlet/adapter-kit';
import { address, ArgsError, errorText, HttpError, layerEnv, newId, object, readJson, removePathSync, runCommand, writeDocuments, writeJson } from 'hostlet/sdk';
import type { AccountStorageEntry, ApiKey, ClientAccount, ClientAccountToken, ClientLoginMethod, ClientLogoutCommand, CommandTerminal, Home, Member, Plugin, ResolvedKey } from 'hostlet/sdk';
import { openLoginLink } from './login-link.ts';
import { accountDirectories, type Account } from './account-directories.ts';
import { accountUsage, cleanAccount } from './account-storage.ts';
import { keysQuota } from './quota.ts';

/** A key as it is listed: its name, the protocol it speaks and where. The key itself is kept apart and never sent back. */
/** A credential row's live status (GET /api/keys/:id/status, pushed as keys.status). */
type CredentialStatus = { id: string; quotaMember?: string; loggedIn?: boolean; quota?: boolean; canLogin?: boolean; token?: { label: string; placeholder?: string; help?: string }; error?: string };
interface Listed {
  id: string;
  name: string;
  protocol: ApiKey['protocol'];
  endpoint?: string;
  /** See `proxyVariables`. */
  proxy?: string;
}

/**
 * A credential's own proxy, under the standard names. Absent follows the host's (process environment and system settings);
 * `direct` removes the proxy variables; otherwise the address serves HTTP, HTTPS and other protocols alike. A member's own env
 * still goes over it.
 */
function proxyVariables(proxy: string | undefined): NodeJS.ProcessEnv | undefined {
  if (!proxy) return undefined;
  if (proxy === 'direct') return { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined };
  return { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy };
}

/** What lists show of a proxy address: its password masked, the way the console sends it back unchanged. */
function shownProxy(proxy: string): string {
  let parsed: URL;
  try {
    parsed = new URL(proxy);
  } catch {
    return proxy;
  }
  if (!parsed.password) return proxy;
  const scheme = proxy.match(/^[a-z][a-z0-9+.-]*:\/\//i)?.[0];
  if (scheme) {
    const rest = proxy.slice(scheme.length);
    const end = rest.search(/^https?:\/\//i.test(scheme) ? /[/?#\\]/ : /[/?#]/);
    const authority = end < 0 ? rest : rest.slice(0, end);
    const suffix = end < 0 ? '' : rest.slice(end);
    const at = authority.lastIndexOf('@');
    const colon = at >= 0 ? authority.slice(0, at).indexOf(':') : -1;
    if (at >= 0 && colon >= 0) {
      return `${scheme}${authority.slice(0, colon + 1)}****@${authority.slice(at + 1)}${suffix}`;
    }
  }
  parsed.password = '****';
  return parsed.href;
}
const shown = <T extends { proxy?: string }>(item: T): T => item.proxy ? { ...item, proxy: shownProxy(item.proxy) } : item;
const PROXY_URL = /^(https?|socks4a?|socks5h?):\/\/\S+$/i;
const PROTOCOLS: ApiKey['protocol'][] = ['openai', 'openai-responses', 'anthropic', 'gemini'];

async function runLogout(logout: ClientLogoutCommand, directory: string, env: NodeJS.ProcessEnv) {
  try {
    const result = typeof logout === 'function' ? await logout(env) : logout;
    if (!result) return; // already signed out when the command is built
    const [command, ...args] = result;
    await runCommand(command, args, { cwd: directory, env, timeout: 15_000 });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, '客户端注销失败，请检查客户端后重试');
  }
}

/**
 * API keys, kept once: a name, the protocol the key speaks (OpenAI chat, OpenAI responses, Anthropic or Gemini), an endpoint when it is
 * not the usual one, and the key. A member names the key its client runs with; how that reaches the client
 * (which variables, which config) is the adapter's business, and so is listing the models the key can use.
 */
export default function keysPlugin(home: Home): Plugin {
  return {
    name: 'keys',
    title: '密钥',
    about: '集中管理 API 密钥和客户端登录账号。成员选择凭据，适配器负责接入、模型和额度。',
    group: '客户端',
    start(ctx) {
      const entry = ctx.get('entry');
      const members = ctx.get('members');
      const instances = ctx.get('instances');
      const push = ctx.get('push');
      const listFile = home.path('data', 'keys', 'keys.json');
      const secretsFile = home.path('secrets', 'keys.json');
      const list = () => readJson<(Listed | Account)[]>(listFile, []);
      const writeList = (rows: (Listed | Account)[]) => {
        writeJson(listFile, rows);
        pushedKeys.sync();
      };
      const secrets = (): Record<string, string> => (existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, 'utf8')) as Record<string, string> : {});
      const writeSecrets = (all: Record<string, string>) => {
        writeDocuments(home, [{ path: secretsFile, value: all, mode: 0o600 }]);
      };
      const clearSecret = (id: string) => {
        const all = secrets();
        if (id in all) {
          delete all[id];
          writeSecrets(all);
        }
      };
      const apiKeyOf = (key: Listed): ApiKey | undefined => {
        const apiKey = secrets()[key.id];
        return apiKey ? { protocol: key.protocol, ...(key.endpoint ? { endpoint: key.endpoint } : {}), apiKey } : undefined;
      };
      const users = (id: string) => members.list().filter((m) => m.key === id);
      /** An instance keeps the key it started with: idle ones of the members using it are stopped so the next turn starts with the new one. */
      const restart = (id: string) => {
        ctx.runtime.emit('key.changed', { id });
        for (const member of users(id)) void instances.stop({ memberId: member.id }, { force: false, reason: '它用的密钥变了' });
      };

      const directories = accountDirectories(home);
      const dir = directories.path;
      function removalDirectory(account: Account, expected?: string) {
        return directories.forRemoval(account, list().filter((item) => 'adapter' in item), expected);
      }
      function unregister(id: string) {
        const all = list();
        const rest = all.filter((item) => item.id !== id);
        clearSecret(id);
        writeList(rest);
        const tiers = readTiers();
        if (id in tiers) {
          delete tiers[id];
          writeTiers(tiers);
        }
        forgetStatus(id);
        if (rest.length !== all.length) ctx.runtime.emit('key.changed', { id });
      }
      const tiersFile = home.path('data', 'keys', 'account-tiers.json');
      const readTiers = () => readJson<Record<string, string>>(tiersFile, {});
      const writeTiers = (tiers: Record<string, string>) => {
        writeJson(tiersFile, tiers);
        pushedTiers.sync();
        pushedKeys.sync();   /* an account's row carries its tier */
      };
      const adapterEntry = (name: string) => instances.adapters().find((item) => item.name === name)?.adapter;
      const capability = (adapter: string) => adapterEntry(adapter)?.account;
      const getAccount = (id: string) => {
        const found = list().find((item) => item.id === id);
        if (!found || !('adapter' in found)) throw new HttpError(404, '没有这个客户端账号');
        return found;
      };
      const clientOf = (account: Account) => {
        const client = capability(account.adapter);
        if (!client) throw new HttpError(409, `${account.adapter} 的账号管理不可用`);
        return client;
      };
      const adapterColor = (name: string) => {
        const color = adapterEntry(name)?.memberTemplate?.color;
        return typeof color === 'string' ? color : color?.primary;
      };
      /**
       * The method an account uses. `method` is optional and defaults to the client's only method; a client that offers
       * several methods cannot be guessed, so the account is unavailable until one is chosen. A stored id the client no
       * longer offers stays unavailable instead of falling back to another method.
       */
      const methodOf = (account: Account, client: ClientAccount): ClientLoginMethod | undefined =>
        account.method ? client.methods.find((method) => method.id === account.method) : (client.methods.length === 1 ? client.methods[0] : undefined);
      /** Why an account has no usable method, for the owner or the member exception card. */
      const methodProblem = (account: Account, client: ClientAccount) =>
        account.method ? '使用的登录方式已不可用，请重新创建账号'
          : client.methods.length ? '未选择登录方式，请选择登录方式'
            : '所在客户端没有可用的登录方式';
      /** What an account's client runs with: its own sign-in variables, and the account's proxy. */
      const accountEnv = async (account: Account, client: ClientAccount, directory: string) =>
        layerEnv(await client.env(directory), proxyVariables(account.proxy));
      const signedIn = (file: string) => {
        try {
          const stat = statSync(file, { throwIfNoEntry: false });
          return !!stat?.isFile() && stat.size > 0;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EACCES' || code === 'EPERM') return null;
          throw error;
        }
      };
      const accountSignedIn = async (account: Account, client: ClientAccount, directory: string, precomputedEnv?: NodeJS.ProcessEnv): Promise<boolean | null> => {
        const method = methodOf(account, client);
        if (!method) return null;
        if (method.token) return Boolean(secrets()[account.id]);
        if (method.checkLogin) {
          try {
            const env = precomputedEnv ?? await accountEnv(account, client, directory);
            return await method.checkLogin(directory, env);
          } catch {
            return null;
          }
        }
        return method.credentialFile ? signedIn(method.credentialFile(directory)) : false;
      };
      /** The registered account facts every reader may see; status is read separately per row. When display fields are absent, use the stable client id and account directory without consulting adapters. */
      const accountRecord = (account: Account, tiers = readTiers()) => ({
        ...shown(account),
        adapterTitle: account.adapterTitle || account.adapter,
        dir: dir(account),
        ...(tiers[account.id] ? { tier: tiers[account.id] } : {}),
      });
      /** The mutation response carries the status that operation itself decided. */
      const accountState = (account: Account, loggedIn: boolean | null) => ({
        ...accountRecord(account),
        managedDir: directories.managed(account),
        loggedIn,
      });
      const terminals = new Map<string, CommandTerminal>();
      ctx.effect(async () => { await Promise.all([...terminals.values()].map((terminal) => terminal.close())); });
      const changing = new Set<string>();
      /** Accounts whose directory Storage is cleaning: a turn that needs one waits until it is done. */
      const cleaning = new Map<string, Promise<void>>();
      /** Account creation runs one at a time: checking the id and directory and then registering must not interleave. */
      let creating: Promise<unknown> = Promise.resolve();
      function serialCreation<T>(work: () => Promise<T>): Promise<T> {
        const run = creating.then(work, work);
        creating = run.then(() => {}, () => {});
        return run;
      }
      // Stop taking new operations first (their disposers run earlier), then let accepted creations finish on unload,
      // so a reload cannot start a fresh creation alongside an old one that is still initializing.
      ctx.effect(async () => { await creating; });
      async function change<T>(id: string, work: () => Promise<T>): Promise<T> {
        if (changing.has(id) || cleaning.has(id)) throw new HttpError(409, '这个账号正在处理另一项操作');
        changing.add(id);
        try { return await work(); } finally { changing.delete(id); }
      }

      /** The credential an id names, as a client receives it; undefined when it is gone. */
      async function resolveCredential(id: string): Promise<ResolvedKey | undefined> {
        await cleaning.get(id);
        const item = list().find((k) => k.id === id);
        if (!item) return;
        if (!('adapter' in item)) {
          const key = apiKeyOf(item), env = proxyVariables(item.proxy);
          return key && env ? { ...key, env } : key;
        }
        const client = capability(item.adapter);
        if (!client) throw new Error(`账号「${item.name}」的客户端「${item.adapterTitle || item.adapter}」未加载账号支持，请启用适配器或到成员设置换用账号`);
        const directory = dir(item);
        const method = methodOf(item, client);
        if (!method) throw new Error(`账号「${item.name}」${methodProblem(item, client)}`);
        if (method.token) {
          const token = secrets()[item.id];
          if (changing.has(id) || !token) {
            throw new Error(`账号「${item.name}」未配置订阅 Token 或已清除，请到密钥页重新配置`);
          }
          const env = layerEnv(await method.token.env(directory, token), proxyVariables(item.proxy));
          return { adapter: item.adapter, env };
        }
        const env = await accountEnv(item, client, directory);
        const saved = await accountSignedIn(item, client, directory, env);
        if (saved === null) throw new Error(`无法读取账号「${item.name}」的登录状态，请检查 ${directory} 的访问权限或客户端安装`);
        if (changing.has(id) || !saved) {
          throw new Error(`账号「${item.name}」未登录或登录已失效，请到密钥页重新登录`);
        }
        return { adapter: item.adapter, env };
      }
      ctx.implement('key-provider', { resolve: resolveCredential });
      const quota = keysQuota(ctx, home, resolveCredential);

      // Storage: what each account directory holds and what of it its client says may go. Only directories under
      // the accounts root are offered; an account a member is running on (or that is being changed) is left alone.
      const storageAccounts = () => list().filter((item): item is Account => 'adapter' in item && directories.managed(item));
      const busyAccount = (id: string) => {
        if (changing.has(id)) return true;
        const live = new Set(instances.list().map((instance) => instance.memberId));
        return users(id).some((member) => live.has(member.id));
      };
      const sessionsAllowed = (id: string) => !users(id).some((member) => instances.hasAdopted(member.id));
      ctx.provide('storage.accounts', {
        async inventory(signal, onAccount) {
          signal?.throwIfAborted();
          const accounts = storageAccounts();
          const out: (AccountStorageEntry | undefined)[] = new Array(accounts.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < accounts.length) {
              signal?.throwIfAborted();
              const index = cursor++;
              const account = accounts[index]!;
              const usage = await accountUsage(dir(account), capability(account.adapter), sessionsAllowed(account.id), signal);
              if (!usage) continue;
              const busy = cleaning.has(account.id) || busyAccount(account.id);
              const entry: AccountStorageEntry = {
                accountId: account.id, name: account.name, adapter: account.adapter, adapterTitle: account.adapterTitle || account.adapter,
                files: usage.files, bytes: usage.bytes, busy, sessionsKept: !sessionsAllowed(account.id), items: busy ? [] : usage.items,
              };
              out[index] = entry;
              onAccount?.(entry);
            }
          };
          const workers = Math.min(4, accounts.length);
          await Promise.all(Array.from({ length: workers }, worker));
          return out.filter((entry): entry is AccountStorageEntry => entry !== undefined);
        },
        async clean(accountId, items, options) {
          if (options?.signal?.aborted) return { removed: [], failed: 0, cancelled: true };
          const account = storageAccounts().find((item) => item.id === accountId);
          if (!account || !items.length || cleaning.has(accountId) || busyAccount(accountId)) return;
          let done!: () => void;
          cleaning.set(accountId, new Promise<void>((resolve) => { done = resolve; }));
          try {
            return await cleanAccount(dir(account), capability(account.adapter), sessionsAllowed(accountId), items, options);
          } finally {
            cleaning.delete(accountId);
            done();
          }
        },
      });
      ctx.effect(entry.group('keys', 'API 密钥、客户端账号与当前额度'));
      const id = { type: 'string' as const, description: '密钥的编号' };
      /** What members may read from a registered credential: only the non-secret fields needed to pick or reference it. */
      const memberRow = (item: Listed | Account, tiers = readTiers()) => (
        'adapter' in item
          ? {
              id: item.id,
              name: item.name,
              adapter: item.adapter,
              adapterTitle: item.adapterTitle || item.adapter,
              ...(item.method ? { method: item.method } : {}),
              ...(item.methodName ? { methodName: item.methodName } : {}),
              ...(tiers[item.id] ? { tier: tiers[item.id] } : {}),
            }
          : {
              id: item.id,
              name: item.name,
              protocol: item.protocol,
            }
      );
      function listRows() {
        const tiers = readTiers();
        return list().map((item) => 'adapter' in item ? accountRecord(item, tiers) : shown(item));
      }
      function memberRows() {
        const tiers = readTiers();
        return list().map((item) => memberRow(item, tiers));
      }
      const tierRows = () => Object.entries(readTiers()).map(([key, tier]) => ({ key, tier }));
      /* The keys domain, pushed as collections in the shape each query returns. */
      const pushedKeys = push.collection('keys', { list: listRows, key: (row) => row.id });
      const pushedTiers = push.collection('keys.tiers', { list: tierRows, key: (row) => row.key });
      const pushedLocal = push.collection('keys.local_accounts', { list: () => listLocalAccounts(), key: (group) => group.key });
      for (const event of ['members.changed', 'config.changed', 'plugin.changed', 'adapter.changed'] as const) ctx.on(event, () => pushedLocal.sync());
      ctx.effect(entry.op({
        name: 'keys.list', about: '列出 API 密钥和客户端账号的登记信息；成员查询只返回选择凭据所需的元数据（编号、名称、协议或适配器等），不返回明文密钥、Token、接口地址、代理地址或账号目录。',
        http: ['GET', '/api/keys'], agent: true, workload: 'local',
        run: (_args, caller) => (caller.member ? memberRows() : listRows()),
      }));
      /** Each loaded client started by its own command has its local default row, whoever uses it; a member's own launch
       * command or login environment adds a row while that member is enabled. Clients whose plugin is off show nothing. */
      function listLocalAccounts() {
        const loaded = instances.adapters();
        const order = new Map(loaded.map(({ name }, index) => [name, index]));
        const groups = new Map<string, { key: string; adapter: string; customCmd: string; configured: boolean; members: Member[] }>();
        for (const { name, adapter } of loaded) {
          if (adapter.command?.trim()) groups.set(name, { key: name, adapter: name, customCmd: '', configured: false, members: [] });
        }
        const used = members.list().flatMap((member) => {
          const account = order.has(member.adapter) ? quota.localAccount(member.id) : undefined;
          return account ? [{ member, account }] : [];
        });
        for (const { member, account } of used) {
          if (member.enabled && !groups.has(account.key)) groups.set(account.key, { ...account, adapter: member.adapter, members: [] });
        }
        for (const { member, account } of used) groups.get(account.key)?.members.push(member);
        return [...groups.values()].sort((a, b) =>
          (order.get(a.adapter) ?? order.size) - (order.get(b.adapter) ?? order.size) ||
          a.adapter.localeCompare(b.adapter) || Number(a.configured) - Number(b.configured) || a.customCmd.localeCompare(b.customCmd)
        ).map((group) => {
          const adapter = adapterEntry(group.adapter);
          const color = adapter?.memberTemplate?.color;
          return {
            ...group,
            adapterTitle: adapter?.title || group.adapter,
            ...(adapter?.icon ? { icon: adapter.icon } : {}),
            ...(typeof color === 'string' ? { color } : color?.primary ? { color: color.primary } : {}),
            quota: !!adapter?.quota,
            rep: (group.members.find((member) => member.enabled) ?? group.members[0])?.id ?? null,
            members: group.members.map((member) => member.id),
          };
        });
      }
      ctx.effect(entry.op({
        name: 'keys.local_accounts', about: '列出成员使用的本机客户端登录及对应成员。',
        http: ['GET', '/api/keys/accounts/local'], workload: 'local', run: listLocalAccounts,
      }));
      const apiKeyRepresentative = (keyId: string) => {
        const adapterEntries = instances.adapters();
        const usersOfKey = members.list().filter((member) => member.kind === 'agent' && member.key === keyId)
          .filter((member) => adapterEntries.find((item) => item.name === member.adapter)?.adapter.quota);
        const rep = usersOfKey.find((member) => member.enabled) ?? usersOfKey[0];
        return rep ? { rep, usersOfKey, adapterEntries } : null;
      };
      const publicToken = (token: ClientAccountToken) => ({
        label: token.label,
        ...(token.placeholder ? { placeholder: token.placeholder } : {}),
        ...(token.help ? { help: token.help } : {}),
      });
      /** What a credential's row shows now: for an API key the member that can read its quota, for a client account
       * whether it is signed in and how it signs in. A client that cannot tell is that row's error, not the query's. */
      async function credentialStatus(id: string): Promise<CredentialStatus | null> {
        const item = list().find((key) => key.id === id);
        if (!item) return null;
        if (!('adapter' in item)) {
          const target = apiKeyRepresentative(id);
          return target ? { id, quotaMember: target.rep.id } : { id };
        }
        const adapter = adapterEntry(item.adapter);
        if (!adapter?.account) return { id, error: `客户端「${item.adapterTitle || item.adapter}」当前不可用，请检查客户端适配器后重试` };
        const method = methodOf(item, adapter.account);
        if (!method) return { id, error: `该账号${methodProblem(item, adapter.account)}` };
        const loggedIn = await accountSignedIn(item, adapter.account, dir(item)).catch(() => null);
        if (loggedIn === null) return { id, error: '无法确认客户端的登录状态，请检查客户端安装或账号目录权限' };
        return {
          id,
          loggedIn,
          quota: !!adapter.quota,
          canLogin: !!method.login,
          ...(method.token ? { token: publicToken(method.token) } : {}),
        };
      }
      /* The statuses some console has asked for, pushed as the collection keys.status: what changes a login, the
         clients loaded or who uses a key is worked out again here and pushed, so no console asks again. A later
         check overtakes one still running. */
      const statuses = new Map<string, CredentialStatus>();
      const checking = new Map<string, number>();
      let checks = 0;
      const pushedStatus = push.collection('keys.status', { list: () => [...statuses.values()], key: (row) => row.id });
      async function checkStatus(id: string) {
        const mine = ++checks;
        checking.set(id, mine);
        const row = await credentialStatus(id);
        if (checking.get(id) !== mine) return row;
        checking.delete(id);
        if (row) statuses.set(id, row);
        else statuses.delete(id);
        pushedStatus.sync();
        return row;
      }
      function refreshStatus(id: string) {
        return statuses.has(id) || checking.has(id) ? checkStatus(id) : Promise.resolve(null);
      }
      function forgetStatus(id: string) {
        checking.delete(id);
        if (statuses.delete(id)) pushedStatus.sync();
      }
      const refreshStatuses = (which: (row: CredentialStatus) => boolean) => {
        for (const row of [...statuses.values()]) if (which(row)) void refreshStatus(row.id);
      };
      ctx.on('plugin.changed', () => refreshStatuses(() => true));
      ctx.on('adapter.changed', ({ name }) => refreshStatuses((row) => !!list().find((item) => item.id === row.id && 'adapter' in item && item.adapter === name)));
      ctx.on('members.changed', () => refreshStatuses((row) => !('loggedIn' in row) && !row.error));
      ctx.effect(entry.op({
        name: 'keys.credential_status', about: '读取一条凭据当前的登录状态或可读取额度的成员；客户端无法确认时这一行带 error。',
        input: object({ id }, ['id']), http: ['GET', '/api/keys/:id/status'], workload: 'local',
        async run({ id }) {
          const row = await checkStatus(id);
          if (!row) throw new HttpError(404, '没有这条凭据');
          return row;
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.account_draft', about: '按当前数据目录预览新账号的编号和目录。',
        http: ['POST', '/api/keys/accounts/draft'], localPage: true, run: directories.draft,
      }));
      ctx.effect(entry.op({
        name: 'keys.account_add', about: '为客户端创建一个独立的登录目录。',
        input: object({
          name: { type: 'string' }, adapter: { type: 'string' }, id, dir: { type: 'string' },
          method: { type: 'string', description: '登录方式编号；客户端只有一种时可省略，默认用它；多种方式时必须选择' },
          token: { type: 'string' },
        }, ['adapter']),
        http: ['POST', '/api/keys/accounts'], localPage: true,
        async run({ name, adapter, id = newId('account'), dir: requested, method: methodId, token }) {
          return serialCreation(async () => {
            const adapterInfo = adapterEntry(adapter);
            const client = adapterInfo?.account;
            if (!client) throw new HttpError(409, `${adapter} 的账号管理不可用`);
            const methods = client.methods;
            if (!methods.length) throw new HttpError(409, `${adapter} 没有可用的登录方式`);
            const method = methodId ? methods.find((item) => item.id === methodId) : (methods.length === 1 ? methods[0] : undefined);
            if (!method) {
              if (methodId === 'token') throw new HttpError(409, `${adapter} 不支持订阅 Token 账号`);
              throw new HttpError(400, '请选择登录方式');
            }
            const color = adapterColor(adapter);
            const account: Account = {
              id,
              name: (name ?? '').trim() || `${adapterInfo.title} · ${method.name}`,
              adapter,
              adapterTitle: adapterInfo?.title || adapter,
              method: method.id,
              methodName: method.name,
              dir: join('secrets', 'accounts', id),
              ...(adapterInfo?.icon ? { icon: adapterInfo.icon } : {}),
              ...(color ? { color } : {}),
            };
            if (!/^account_[a-z0-9]{1,40}$/.test(id)) throw new HttpError(400, '账号编号无效');
            const secret = method.token ? (token ?? '').trim() : '';
            if (method.token && !secret) throw new HttpError(400, '请填写订阅 Token');
            const all = list();
            if (all.some((item) => item.id === id)) throw new HttpError(409, '账号编号已被使用');
            const outcome = directories.create(account, requested, all.filter((item) => 'adapter' in item));
            const rollback = () => {
              if (outcome.created) removePathSync(dir(account), { recursive: true, force: true });
              else {
                // A pre-existing empty directory stays: drop what initialization wrote and restore its original permissions.
                for (const entry of readdirSync(dir(account))) removePathSync(join(dir(account), entry), { recursive: true, force: true });
                outcome.restore();
              }
              clearSecret(account.id);
            };
            try {
              // A client that needs its own database first (e.g. opencode) must succeed before the account is registered.
              await client.env(dir(account));
            } catch (error) {
              rollback();
              throw new HttpError(409, `账号目录初始化失败：${errorText(error)}`);
            }
            try {
              // Re-read against the latest registrations before touching the secret or the list.
              const current = list();
              if (current.some((item) => item.id === id)) throw new HttpError(409, '账号编号已被使用');
              if (method.token) writeSecrets({ ...secrets(), [account.id]: secret });
              writeList([...current, account]);
            } catch (error) {
              rollback();
              throw error;
            }
            const loggedIn = method.token ? true : await accountSignedIn(account, client, dir(account));
            return accountState(account, loggedIn);
          });
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.account_token', about: '更新订阅 Token 账号保存的 Token。',
        input: object({ id, token: { type: 'string' } }, ['id', 'token']),
        http: ['POST', '/api/keys/:id/token'], localPage: true,
        run: ({ id, token }) => change(id, async () => {
          const account = getAccount(id);
          const client = clientOf(account);
          const method = methodOf(account, client);
          if (!method) throw new HttpError(409, `该账号${methodProblem(account, client)}`);
          if (!method.token) throw new HttpError(409, '该账号不使用订阅 Token，请打开登录终端操作');
          const secret = token.trim();
          if (!secret) throw new HttpError(400, '请填写订阅 Token');
          writeSecrets({ ...secrets(), [account.id]: secret });
          ctx.runtime.emit('key.changed', { id });   // as soon as it is written: what was read for the old token no longer holds
          await Promise.all(users(id).map((member) => instances.stop({ memberId: member.id }, { force: false, reason: `账号「${account.name}」的订阅 Token 已更新` })));
          void refreshStatus(id);
          return accountState(account, true);
        }),
      }));
      function loginTerminal(id: string, method: Pick<ClientLoginMethod, 'login' | 'loginBrowser'>,
        cwd: string, env: NodeJS.ProcessEnv, onExit?: () => void) {
        if (!method.login) throw new HttpError(409, '这种登录方式没有终端登录');
        const prior = terminals.get(id);
        if (prior) return { path: prior.path };
        const service = ctx.when('terminal');
        if (!service) throw new HttpError(409, '请先启用工作台终端插件');
        const browser = method.loginBrowser;
        const open = browser && openLoginLink(browser.endpoint, (url) => entry.invoke('console.open_browser', { url }));
        const login = typeof method.login === 'function' ? method.login(env) : method.login;
        const terminal = service.command(login, cwd, { ...env, ...browser?.env }, open);
        terminals.set(id, terminal);
        void terminal.exited.then(() => {
          terminals.delete(id);
          onExit?.();
        });
        return { path: terminal.path };
      }
      // Local profiles have no registered key or managed directory. Only the client sees the native login details.
      const localClient = object({ name: { type: 'string' } }, ['name']);
      ctx.effect(entry.op({
        name: 'keys.local_login_status', about: '检查客户端的本机默认登录状态。',
        input: localClient, http: ['POST', '/api/adapters/:name/login/status'], localPage: true,
        async run({ name }) {
          const local = capability(name)?.local;
          if (!local) return { loggedIn: null };
          try {
            const loggedIn = await local.checkLogin();
            return { loggedIn: typeof loggedIn === 'boolean' ? loggedIn : null };
          } catch {
            // CLI diagnostics may contain personal data. A failed check is not a sign-out.
            return { loggedIn: null };
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.local_login', about: '在本机终端登录客户端的默认账号。',
        input: localClient, http: ['POST', '/api/adapters/:name/login'], localPage: true,
        run({ name }) {
          const local = capability(name)?.local;
          if (!local) throw new HttpError(409, '这个客户端不支持本机登录');
          return loginTerminal('local:' + name, local, homedir(), {});
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.account_login', about: '在本机终端用客户端自己的登录命令打开浏览器授权。',
        input: object({ id }, ['id']), http: ['POST', '/api/keys/:id/login'], localPage: true,
        run: ({ id }) => change(id, async () => {
          const account = getAccount(id);
          const client = clientOf(account);
          const method = methodOf(account, client);
          if (!method) throw new HttpError(409, `该账号${methodProblem(account, client)}`);
          if (method.token) throw new HttpError(409, '该账号使用订阅 Token，请在密钥页直接更新 Token');
          const cwd = dir(account);
          return loginTerminal(id, method, cwd, await accountEnv(account, client, cwd), () => {
            ctx.runtime.emit('key.changed', { id });
            void refreshStatus(id);
          });
        }),
      }));
      ctx.effect(entry.op({
        name: 'keys.account_logout', about: '注销这个账号并停止使用它的实例，成员仍保留账号选择；客户端注销失败时尽力清理本地凭据文件。',
        input: object({ id }, ['id']), http: ['POST', '/api/keys/:id/logout'], localPage: true,
        run: ({ id }) => change(id, async () => {
          const account = getAccount(id);
          const client = clientOf(account);
          const method = methodOf(account, client);
          if (!method) throw new HttpError(409, `该账号${methodProblem(account, client)}`);
          const directory = dir(account);
          ctx.runtime.emit('key.changed', { id });   // signing out starts now: reads for this account no longer hold
          await terminals.get(id)?.close();
          await Promise.all(users(id).map((member) => instances.stop({ memberId: member.id }, { force: true, reason: `账号「${account.name}」已注销` })));
          if (method.token) {
            clearSecret(id);
            ctx.runtime.emit('key.changed', { id });
            void refreshStatus(id);
            return accountState(account, false);
          }
          let warning: string | undefined;
          let env: NodeJS.ProcessEnv | undefined;
          try {
            env = await accountEnv(account, client, directory);
          } catch {
            // If this login method has a local credential file, we can still clear it below.
          }
          const currentlySignedIn = env ? await accountSignedIn(account, client, directory, env) : null;
          if (method.logout && env && (currentlySignedIn === true || (currentlySignedIn === null && !!method.credentialFile))) {
            try {
              await runLogout(method.logout, directory, env);
            } catch (error) {
              if (!method.credentialFile) {
                throw new HttpError(409, `${errorText(error)}；该登录方式无独立本地凭据文件，可直接删除账号清理整个目录`);
              }
              warning = '客户端注销未成功，已直接清理本地凭据文件';
            }
          }
          if (method.credentialFile) {
            removePathSync(method.credentialFile(directory), { force: true });
          } else if (currentlySignedIn === null) {
            throw new HttpError(409, '无法确认客户端的登录状态，请检查客户端后重试，或直接删除账号清理整个目录');
          }
          const after = env ? await accountSignedIn(account, client, directory, env) : (method.credentialFile ? false : null);
          if (after === null) {
            if (!method.credentialFile) throw new HttpError(409, '无法确认客户端的登录状态，请检查客户端后重试，或直接删除账号清理整个目录');
            warning ??= '已清理本地凭据文件，但无法确认客户端登录状态';
          } else if (after) {
            throw new HttpError(409, '客户端仍保存着这个账号的登录凭据，请检查客户端或直接删除账号');
          }
          ctx.runtime.emit('key.changed', { id });
          void refreshStatus(id);
          // The status decided here is the response's status; do not query the client again for the returned item.
          return warning ? { ...accountState(account, false), warning } : accountState(account, false);
        }),
      }));
      type SaveKeyInput = { id?: string; name?: string; protocol?: ApiKey['protocol']; endpoint?: string | null; apiKey?: string };
      const snapshotBind = (item: Listed | Account | undefined, affectedMembers?: readonly string[]) => {
        if (!item) return undefined;
        const hash = createHash('sha256')
          .update(JSON.stringify(item))
          .update('\0')
          .update(secrets()[item.id] ?? '');
        if (affectedMembers) {
          hash.update('\0').update(JSON.stringify([...affectedMembers].sort()));
        }
        return 'key:' + hash.digest('hex').slice(0, 24);
      };
      function prepareSave({ id, name: label, protocol, endpoint: address, apiKey: secret }: SaveKeyInput, pendingFillPaths?: Set<string>) {
        const all = list();
        const existing = id === undefined ? undefined : all.find((key) => key.id === id);
        if (id !== undefined && !existing) throw new HttpError(404, '没有这条密钥');
        if (existing && 'adapter' in existing) throw new HttpError(400, '该编号属于客户端账号');
        const name = label !== undefined ? label.trim() : existing?.name ?? '';
        const nextProtocol = protocol ?? existing?.protocol;
        const endpoint = address === undefined ? (existing?.endpoint ?? '') : address === null ? '' : address.trim();
        const previousSecret = existing ? secrets()[existing.id] : '';
        const apiKey = secret?.trim() || previousSecret;
        if (!name && !pendingFillPaths?.has('/name')) throw new HttpError(400, '给它起个名字');
        if (!nextProtocol && !pendingFillPaths?.has('/protocol')) throw new HttpError(400, '请选择接口协议');
        if (endpoint && !/^https?:\/\//.test(endpoint)) throw new HttpError(400, '地址要以 http:// 或 https:// 开头；用这个协议通常的地址就留空');
        if (!apiKey && !pendingFillPaths?.has('/apiKey')) throw new HttpError(400, '填上 API key');
        return { all, existing, name, protocol: nextProtocol, endpoint, previousSecret, apiKey };
      }
      ctx.effect(entry.op({
        name: 'keys.save', about: '添加 API 密钥，或指定 id 增量修改已有密钥（省略的字段保留原值；endpoint 传 null 清空；无变更则直接返回原记录）。成员不可直传 apiKey，新增须用 fill: [{ path: "/apiKey", required: true }] 请机主在审批卡填写，修改更换时可用 fill: [{ path: "/apiKey" }]。',
        input: {
          ...object({
            id: { ...id, description: '要修改的密钥编号，新增时省略' },
            name: { type: 'string', description: '密钥的显示名（新增时必填；修改时省略保留原值）' },
            protocol: { type: 'string', enum: PROTOCOLS, description: '接口协议（新增时必填；修改时省略保留原值）' },
            endpoint: { type: ['string', 'null'], description: '接口地址；null 或空字符串清除并回退协议默认地址，修改时省略保留原值' },
            apiKey: { type: 'string', secret: true, title: 'API key', description: 'API key（新增时必填，成员须用 fill: [{ path: "/apiKey", required: true }] 请机主在审批卡填写；修改时省略沿用已存的值）' },
          }),
          anyOf: [{ required: ['id'] }, { required: ['name', 'protocol', 'apiKey'] }],
        },
        http: ['POST', '/api/keys'], agent: 'approve', loosen: 'owner',
        validate(args: SaveKeyInput, caller, form) {
          const pending = form && !form.submitted ? new Set(form.inputs.map((one) => one.path)) : undefined;
          const prepared = prepareSave(args, pending);
          if (caller.member && !prepared.existing && form && !form.submitted) {
            const apiKeyInput = form.inputs.find((one) => one.path === '/apiKey');
            if (apiKeyInput && !apiKeyInput.required) {
              throw new ArgsError('新增 API 密钥时，fill 里的 /apiKey 须设 required: true');
            }
          }
        },
        bind: ({ id }) => snapshotBind(id ? list().find((key) => key.id === id) : undefined),
        approval({ id, name, protocol, endpoint }) {
          const existing = id ? list().find((key) => key.id === id) : undefined;
          if (id) {
            const changes = [
              ...(name !== undefined ? [`名称 ${name.trim()}`] : []),
              ...(protocol !== undefined ? [`协议 ${protocol}`] : []),
              ...(endpoint !== undefined ? [endpoint === null || !endpoint.trim() ? '清空接口地址' : `接口地址 ${endpoint.trim()}`] : []),
            ];
            return {
              title: '修改 API 密钥',
              target: existing ? `${existing.name}（${existing.id}）` : id,
              ...(changes.length ? { impact: changes.join('，') } : {}),
            };
          }
          const changes = [
            ...(protocol ? [`协议 ${protocol}`] : []),
            endpoint?.trim() ? `接口地址 ${endpoint.trim()}` : '使用协议默认地址',
          ];
          return { title: '添加 API 密钥', target: name?.trim() || '新 API 密钥', impact: changes.join('，') };
        },
        run(args: SaveKeyInput, caller) {
          const { all, existing, name, protocol: nextProtocol, endpoint, previousSecret, apiKey } = prepareSave(args);
          const key: Listed = { id: existing?.id ?? newId('key'), name, protocol: nextProtocol!, ...(endpoint ? { endpoint } : {}), ...(existing?.proxy ? { proxy: existing.proxy } : {}) };
          const present = (item: Listed) => (caller.member ? memberRow(item) : shown(item));
          if (existing && isDeepStrictEqual(existing, key) && apiKey === previousSecret) return present(existing);
          writeList(existing ? all.map((k) => (k.id === key.id ? key : k)) : [...all, key]);
          writeSecrets({ ...secrets(), [key.id]: apiKey });
          restart(key.id);
          return present(key);
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.remove', about: '删除凭据并停止在用实例，不改写成员引用。客户端账号尽力执行原生注销后删除其独立目录与登记。',
        input: object({ id }, ['id']), http: ['DELETE', '/api/keys/:id'], agent: 'approve', loosen: 'owner',
        validate({ id }: { id: string }, caller) {
          if (caller.member && !list().some((key) => key.id === id)) throw new HttpError(404, '没有这条凭据');
        },
        bind: ({ id }) => snapshotBind(list().find((key) => key.id === id), users(id).map((member) => member.id)),
        approval({ id }) {
          const item = list().find((key) => key.id === id);
          const using = users(id).map((member) => `${member.name}（@${member.handle}）`);
          const usage = using.length ? `受影响成员：${using.join('、')}（将停止在用实例，不改写成员引用）` : '无成员引用';
          if (item && 'adapter' in item) {
            return {
              title: '删除客户端账号',
              target: `${item.name}（${item.id}）`,
              impact: `${usage}；目录：${dir(item)}`,
              risk: `将停止在用实例、尽力执行注销并永久删除账号目录：${dir(item)}`,
            };
          }
          return {
            title: '删除 API 密钥',
            target: item ? `${item.name}（${item.id}）` : id,
            impact: usage,
            risk: '将永久删除已保存的 API 密钥明文与登记',
          };
        },
        async run({ id }: { id: string }) {
          const item = list().find((key) => key.id === id);
          if (item && 'adapter' in item) {
            return change(id, async () => {
              const directory = removalDirectory(item);
              ctx.runtime.emit('key.changed', { id });
              await terminals.get(id)?.close();
              await Promise.all(users(id).map((member) => instances.stop({ memberId: member.id }, { force: true, reason: `账号「${item.name}」已删除` })));
              let warning: string | undefined;
              const client = capability(item.adapter);
              const method = client ? methodOf(item, client) : undefined;
              if (client && method) {
                let signedIn: boolean | null = null;
                try {
                  signedIn = await accountSignedIn(item, client, directory);
                } catch {
                  signedIn = null;
                }
                if (signedIn === null) {
                  warning = '无法确认客户端登录状态，已跳过客户端注销并直接清理本地目录与登记';
                } else if (method.logout && signedIn) {
                  let env: NodeJS.ProcessEnv | undefined;
                  try {
                    const token = method.token ? secrets()[id] : undefined;
                    env = layerEnv(method.token && token ? await method.token.env(directory, token) : await client.env(directory), proxyVariables(item.proxy));
                  } catch {
                    warning = '客户端注销未成功，已直接清理本地目录与登记';
                  }
                  if (env) {
                    removalDirectory(item, directory);
                    mkdirSync(directory, { recursive: true, mode: 0o700 });
                    try {
                      await runLogout(method.logout, directory, env);
                    } catch {
                      warning = '客户端注销未成功，已直接清理本地目录与登记';
                    }
                  }
                }
              } else if (!client) {
                warning = `客户端「${item.adapterTitle || item.adapter}」当前未加载，已跳过客户端注销并直接清理本地目录与登记`;
              }
              removePathSync(removalDirectory(item, directory), { recursive: true, force: true });
              unregister(id);
              return warning ? { warning } : {};
            });
          }
          if (item) {
            await Promise.all(users(id).map((member) => instances.stop({ memberId: member.id }, { force: true, reason: `密钥「${item.name}」已删除` })));
          }
          unregister(id);
          return {};
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.tiers', about: '查看各账号手工登记的订阅档位。',
        http: ['GET', '/api/keys/tiers'], agent: true, workload: 'local',
        run: tierRows,
      }));
      ctx.effect(entry.op({
        name: 'keys.proxy_set',
        about: '设置一条凭据（API 密钥或客户端账号）自己的代理：null 或空字符串跟随宿主（进程环境变量与系统设置），direct 直连，或填代理地址（http、https、socks）。成员 env 里的同名变量仍会覆盖它。改后停掉用它的空闲实例。',
        input: object({ id, proxy: { type: ['string', 'null'], description: 'null 或空字符串跟随宿主，direct 直连，或代理地址如 http://127.0.0.1:7890' } }, ['id', 'proxy']),
        http: ['POST', '/api/keys/:id/proxy'],
        run({ id, proxy: raw }: { id: string; proxy: string | null }) {
          const all = list();
          const item = all.find((one) => one.id === id);
          if (!item) throw new HttpError(404, '没有这条凭据');
          const asked = (raw ?? '').trim();
          // A masked address sent back unchanged keeps the saved one.
          const proxy = item.proxy && asked === shownProxy(item.proxy) ? item.proxy : asked.toLowerCase() === 'direct' ? 'direct' : asked;
          if (proxy && proxy !== 'direct' && (!PROXY_URL.test(proxy) || !URL.canParse(proxy))) {
            throw new HttpError(400, '代理地址要以 http://、https:// 或 socks5:// 等开头；跟随宿主就留空，直连填 direct');
          }
          const record = (one: Listed | Account) => 'adapter' in one ? accountRecord(one) : shown(one);
          if ((item.proxy ?? '') === proxy) return record(item);
          const next: Listed | Account = { ...item, proxy: proxy || undefined };
          if (!proxy) delete next.proxy;
          writeList(all.map((one) => one.id === id ? next : one));
          restart(id);
          return record(next);
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.tier_set', about: '设置或清除一个账号的订阅档位说明。',
        input: object({ key: { type: 'string', minLength: 1 }, tier: { type: 'string' } }, ['key', 'tier']),
        http: ['POST', '/api/keys/tiers'],
        run({ key: rawKey, tier: rawTier }) {
          const key = rawKey.trim();
          const clean = rawTier.trim();
          if (!key || key.length > 200) throw new HttpError(400, '账号编号无效');
          if (clean.length > 40) throw new HttpError(400, '档位说明最多 40 个字符');
          const tiers = readTiers();
          if (clean) tiers[key] = clean;
          else delete tiers[key];
          writeTiers(tiers);
          return { key, tier: clean || null };
        },
      }));
      // Trying a key: the models its endpoint answers with.
      ctx.effect(entry.op({
        name: 'keys.models', about: '向密钥的服务查询可用模型。',
        input: object({ id }, ['id']), http: ['GET', '/api/keys/:id/models'],
        async run({ id }: { id: string }) {
          const item = list().find((one) => one.id === id);
          const key = item && 'protocol' in item ? apiKeyOf(item) : undefined;
          if (!key) throw new HttpError(404, '没有这条密钥');
          try {
            return { models: await listModels(key) };
          } catch (problem) {
            throw new HttpError(400, errorText(problem));
          }
        },
      }));
    },
  };
}
