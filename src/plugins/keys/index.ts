import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { listModels } from '@hostlet/adapter-kit';
import { address, errorText, HttpError, newId, object, readJson, TurnFailureError, writeDocuments, writeJson } from 'hostlet/sdk';
import type { ApiKey, ClientAccount, ClientAccountToken, ClientLoginMethod, ClientLogoutCommand, CommandTerminal, Disposer, Home, Member, MemberQuotaSummary, Plugin, Services } from 'hostlet/sdk';
import { openLoginLink } from './login-link.ts';
import { accountDirectories, type Account } from './account-directories.ts';
import { accountUsage, cleanAccount } from './account-storage.ts';
import { addUsageTotals, computeWindowBurn, emptyUsageTotals, finalizeUsageTotals, parseTierMultiplier, quotaSampleStore, RANGE_MS, RETENTION_DAYS, RETENTION_MS, sanitizeQuotaSample, type QuotaRange, type QuotaSample, type UsageTotals } from './quota-history.ts';

/** A key as it is listed: its name, the protocol it speaks and where. The key itself is kept apart and never sent back. */
interface Listed {
  id: string;
  name: string;
  protocol: ApiKey['protocol'];
  endpoint?: string;
}
const runCommand = promisify(execFile);
const PROTOCOLS: ApiKey['protocol'][] = ['openai', 'openai-responses', 'anthropic', 'gemini'];

async function runLogout(logout: ClientLogoutCommand, directory: string, env: NodeJS.ProcessEnv) {
  try {
    const result = typeof logout === 'function' ? logout(env) : logout;
    if (!result) return; // already signed out when the command is built
    const [command, ...args] = result;
    await runCommand(command, args, { cwd: directory, env: { ...process.env, ...env }, timeout: 15_000 });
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
    needs: ['entry', 'a2a', 'members', 'instances', 'push'],
    start(ctx) {
      const entry = ctx.get('entry');
      const a2a = ctx.get('a2a');
      const members = ctx.get('members');
      const instances = ctx.get('instances');
      const push = ctx.get('push');
      const listFile = home.path('plugins', 'keys', 'keys.json');
      const secretsFile = home.path('secrets', 'keys.json');
      const list = () => readJson<(Listed | Account)[]>(listFile, []);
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
      function checkUnused(id: string, status: number) {
        const using = users(id);
        if (using.length) throw new HttpError(status, `${using.map((m) => m.name).join('、')} 还在用它：先在成员的「编辑」里换掉`);
      }
      /** An instance keeps the key it started with: idle ones of the members using it are stopped so the next turn starts with the new one. */
      const restart = (id: string) => {
        ctx.runtime.emit('key.changed', { id });
        for (const member of users(id)) void instances.stop({ memberId: member.id }, { force: false, reason: '它用的密钥变了' });
      };

      const directories = accountDirectories(home);
      const dir = directories.path;
      function removalDirectory(account: Account, expected?: string) {
        checkUnused(account.id, 409);
        return directories.forRemoval(account, list().filter((item) => 'adapter' in item), expected);
      }
      function unregister(id: string) {
        const all = list();
        const rest = all.filter((item) => item.id !== id);
        clearSecret(id);
        writeJson(listFile, rest);
        const tiers = readTiers();
        if (id in tiers) {
          delete tiers[id];
          writeTiers(tiers);
        }
        if (rest.length !== all.length) ctx.runtime.emit('key.changed', { id });
      }
      const tiersFile = home.path('plugins', 'keys', 'account-tiers.json');
      const readTiers = () => readJson<Record<string, string>>(tiersFile, {});
      const writeTiers = (tiers: Record<string, string>) => writeJson(tiersFile, tiers);
      const sampleStore = quotaSampleStore(home.path('plugins', 'keys', 'quota-samples.jsonl'));
      let inFlightSample: Promise<unknown> | null = null;
      let unloading = false;
      ctx.effect(async () => {
        unloading = true;
        if (inFlightSample) await inFlightSample.catch(() => {});
      });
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
            const env = precomputedEnv ?? await client.env(directory);
            return await method.checkLogin(directory, env);
          } catch {
            return null;
          }
        }
        return method.credentialFile ? signedIn(method.credentialFile(directory)) : false;
      };
      /** The registered account facts every reader may see; status is read separately per row. When display fields are absent, use the stable client id and account directory without consulting adapters. */
      const accountRecord = (account: Account, tiers = readTiers()) => ({
        ...account,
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

      ctx.hook('key.resolve', async ({ id }) => {
        await cleaning.get(id);
        const item = list().find((k) => k.id === id);
        if (!item) return;
        if (!('adapter' in item)) return apiKeyOf(item);
        const client = capability(item.adapter);
        if (!client) throw new TurnFailureError('account', new Error(`账号「${item.name}」的客户端「${item.adapterTitle || item.adapter}」未加载账号支持，请启用适配器或到成员设置换用账号`));
        const directory = dir(item);
        const method = methodOf(item, client);
        if (!method) throw new TurnFailureError('account', new Error(`账号「${item.name}」${methodProblem(item, client)}`));
        if (method.token) {
          const token = secrets()[item.id];
          if (changing.has(id) || !token) {
            throw new TurnFailureError('account', new Error(`账号「${item.name}」未配置订阅 Token 或已清除，请到密钥页重新配置`));
          }
          const env = await method.token.env(directory, token);
          return { adapter: item.adapter, env };
        }
        const env = await client.env(directory);
        const saved = await accountSignedIn(item, client, directory, env);
        if (saved === null) throw new TurnFailureError('account', new Error(`无法读取账号「${item.name}」的登录状态，请检查 ${directory} 的访问权限或客户端安装`));
        if (changing.has(id) || !saved) {
          throw new TurnFailureError('account', new Error(`账号「${item.name}」未登录或登录已失效，请到密钥页重新登录`));
        }
        return { adapter: item.adapter, env };
      });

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
        async inventory() {
          const out = [];
          for (const account of storageAccounts()) {
            const usage = await accountUsage(dir(account), capability(account.adapter), sessionsAllowed(account.id));
            if (!usage) continue;
            const busy = cleaning.has(account.id) || busyAccount(account.id);
            out.push({
              accountId: account.id, name: account.name, adapter: account.adapter, adapterTitle: account.adapterTitle || account.adapter,
              files: usage.files, bytes: usage.bytes, busy, sessionsKept: !sessionsAllowed(account.id), items: busy ? [] : usage.items,
            });
          }
          return out;
        },
        async clean(accountId, items) {
          const account = storageAccounts().find((item) => item.id === accountId);
          if (!account || !items.length || cleaning.has(accountId) || busyAccount(accountId)) return;
          let done!: () => void;
          cleaning.set(accountId, new Promise<void>((resolve) => { done = resolve; }));
          try {
            return await cleanAccount(dir(account), capability(account.adapter), sessionsAllowed(accountId), items);
          } finally {
            cleaning.delete(accountId);
            done();
          }
        },
      });
      ctx.effect(entry.group('keys', 'API 密钥、客户端账号与额度消耗'));
      const id = { type: 'string' as const, description: '密钥的编号' };
      ctx.effect(entry.op({
        name: 'keys.list', about: '列出 API 密钥的协议和地址，以及客户端账号的登记信息。', http: ['GET', '/api/keys'],
        run: () => {
          const tiers = readTiers();
          return list().map((item) => 'adapter' in item ? accountRecord(item, tiers) : item);
        },
      }));
      function listLocalAccounts() {
        const order = new Map(instances.adapters().map(({ name }, index) => [name, index]));
        const groups = new Map<string, { key: string; adapter: string; customCmd: string; configured: boolean; members: Member[] }>();
        for (const member of members.list()) {
          const account = instances.localQuotaAccount(member.id);
          if (!account) continue;
          let group = groups.get(account.key);
          if (!group) {
            group = { ...account, adapter: member.adapter, members: [] };
            groups.set(account.key, group);
          }
          group.members.push(member);
        }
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
            rep: (group.members.find((member) => member.enabled) ?? group.members[0]!).id,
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
      ctx.effect(entry.op({
        name: 'keys.credential_status', about: '读取一条凭据当前的登录状态或可读取额度的成员。',
        input: object({ id }, ['id']), http: ['GET', '/api/keys/:id/status'], workload: 'local',
        async run({ id }) {
          const item = list().find((key) => key.id === id);
          if (!item) throw new HttpError(404, '没有这条凭据');
          if (!('adapter' in item)) {
            const target = apiKeyRepresentative(id);
            return target ? { quotaMember: target.rep.id } : {};
          }
          const adapter = adapterEntry(item.adapter);
          if (!adapter?.account) throw new HttpError(409, `客户端「${item.adapterTitle || item.adapter}」当前不可用，请检查客户端适配器后重试`);
          const method = methodOf(item, adapter.account);
          if (!method) throw new HttpError(409, `该账号${methodProblem(item, adapter.account)}`);
          let loggedIn: boolean | null;
          try {
            loggedIn = await accountSignedIn(item, adapter.account, dir(item));
          } catch {
            throw new HttpError(409, '无法确认客户端的登录状态，请检查客户端安装或账号目录权限');
          }
          if (loggedIn === null) throw new HttpError(409, '无法确认客户端的登录状态，请检查客户端安装或账号目录权限');
          return {
            loggedIn,
            quota: !!adapter.quota,
            canLogin: !!method.login,
            ...(method.token ? { token: publicToken(method.token) } : {}),
          };
        },
      }));
      const validCatalogMethod = (method: ClientLoginMethod) => {
        const login = typeof method.login === 'function' || (Array.isArray(method.login) && method.login.length > 0);
        const token = method.token;
        const usableToken = !!token && typeof token.label === 'string' && !!token.label.trim() && typeof token.env === 'function';
        return login || usableToken;
      };
      const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            work,
            new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      ctx.effect(entry.op({
        name: 'keys.account_clients', about: '列出可新建账号的健康客户端及登录方式。',
        http: ['GET', '/api/keys/accounts/clients'], workload: 'external',
        run: async () => {
          const rows = await Promise.allSettled(instances.adapters().map(async ({ name, adapter }) => {
            const account = adapter.account;
            if (!account || typeof account.env !== 'function') return null;
            const methods = account.methods.filter(validCatalogMethod).map((method) => ({
              id: method.id,
              name: method.name,
              ...(method.token ? { token: publicToken(method.token) } : {}),
            }));
            if (!methods.length) return null;
            if (adapter.detect) {
              const detected = await withTimeout(adapter.detect(), 10_000);
              if (!detected?.installed) return null;
            }
            return { name, title: adapter.title || name, methods };
          }));
          return rows.flatMap((row) => row.status === 'fulfilled' && row.value ? [row.value] : []);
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
              if (outcome.created) rmSync(dir(account), { recursive: true, force: true });
              else {
                // A pre-existing empty directory stays: drop what initialization wrote and restore its original mode.
                for (const entry of readdirSync(dir(account))) rmSync(join(dir(account), entry), { recursive: true, force: true });
                if (outcome.mode !== undefined) chmodSync(dir(account), outcome.mode);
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
              writeJson(listFile, [...current, account]);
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
          push.send('keys.login_changed', { id });
          return accountState(account, true);
        }),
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
          if (!method.login) throw new HttpError(409, '这种登录方式没有终端登录');
          const prior = terminals.get(id);
          if (prior) return { path: prior.path };
          if (!ctx.runtime.has('terminal')) throw new HttpError(409, '请先启用工作台终端插件');
          const env = await client.env(dir(account));
          const browser = method.loginBrowser;
          const open = browser && openLoginLink(browser.endpoint, (url) => entry.invoke('console.open_browser', { url }));
          const login = typeof method.login === 'function' ? method.login(env) : method.login;
          const terminal = ctx.get('terminal').command(login, dir(account), { ...env, ...browser?.env }, open);
          terminals.set(id, terminal);
          void terminal.exited.then(() => {
            terminals.delete(id);
            ctx.runtime.emit('key.changed', { id });
            push.send('keys.login_changed', { id });
          });
          return { path: terminal.path };
        }),
      }));
      ctx.effect(entry.op({
        name: 'keys.account_logout', about: '注销这个账号并停止使用它的实例，成员仍保留账号选择。',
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
            push.send('keys.login_changed', { id });
            return accountState(account, false);
          }
          const env = await client.env(directory);
          const currentlySignedIn = await accountSignedIn(account, client, directory, env);
          if (currentlySignedIn === null) throw new HttpError(409, '无法确认客户端的登录状态，请稍后重试');
          if (method.logout && currentlySignedIn) {
            await runLogout(method.logout, directory, env);
          } else if (method.credentialFile) {
            rmSync(method.credentialFile(directory), { force: true });
          }
          const after = await accountSignedIn(account, client, directory, env);
          if (after === null) throw new HttpError(409, '无法确认客户端的登录状态，请稍后重试');
          if (after) throw new HttpError(409, '客户端仍保存着这个账号的登录凭据');
          ctx.runtime.emit('key.changed', { id });
          push.send('keys.login_changed', { id });
          // The status decided here is the response's status; do not query the client again for the returned item.
          return accountState(account, false);
        }),
      }));
      ctx.effect(entry.op({
        name: 'keys.save', about: '添加 API 密钥，或指定 id 增量修改已有密钥（省略的字段保留原值；endpoint 传 null 清空；无变更则直接返回原记录）。',
        input: {
          ...object({
            id: { ...id, description: '要修改的密钥编号，新增时省略' },
            name: { type: 'string', description: '密钥的显示名（新增时必填；修改时省略保留原值）' },
            protocol: { type: 'string', enum: PROTOCOLS, description: '接口协议（新增时必填；修改时省略保留原值）' },
            endpoint: { type: ['string', 'null'], description: '接口地址；null 或空字符串清除并回退协议默认地址，修改时省略保留原值' },
            apiKey: { type: 'string', description: 'API key（新增时必填；修改时省略沿用已存的值）' },
          }),
          anyOf: [{ required: ['id'] }, { required: ['name', 'protocol', 'apiKey'] }],
        },
        http: ['POST', '/api/keys'],
        run({ id, name: label, protocol, endpoint: address, apiKey: secret }: { id?: string; name?: string; protocol?: ApiKey['protocol']; endpoint?: string | null; apiKey?: string }) {
          const all = list();
          const existing = id === undefined ? undefined : all.find((key) => key.id === id);
          if (id !== undefined && !existing) throw new HttpError(404, '没有这条密钥');
          if (existing && 'adapter' in existing) throw new HttpError(400, '该编号属于客户端账号');
          const name = label !== undefined ? label.trim() : existing?.name ?? '';
          const nextProtocol = protocol ?? existing?.protocol;
          const endpoint = address === undefined ? (existing?.endpoint ?? '') : address === null ? '' : address.trim();
          const previousSecret = existing ? secrets()[existing.id] : '';
          const apiKey = secret?.trim() || previousSecret;
          if (!name) throw new Error('给它起个名字');
          if (!nextProtocol) throw new Error('请选择接口协议');
          if (endpoint && !/^https?:\/\//.test(endpoint)) throw new Error('地址要以 http:// 或 https:// 开头；用这个协议通常的地址就留空');
          if (!apiKey) throw new Error('填上 API key');
          const key: Listed = { id: existing?.id ?? newId('key'), name, protocol: nextProtocol, ...(endpoint ? { endpoint } : {}) };
          if (existing && isDeepStrictEqual(existing, key) && apiKey === previousSecret) return existing;
          writeJson(listFile, existing ? all.map((k) => (k.id === key.id ? key : k)) : [...all, key]);
          writeSecrets({ ...secrets(), [key.id]: apiKey });
          restart(key.id);
          return key;
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.remove', about: '删除未被成员引用的凭据。客户端账号先按声明注销，再删除其独立目录和登记。',
        input: object({ id }, ['id']), http: ['DELETE', '/api/keys/:id'],
        async run({ id }: { id: string }) {
          const item = list().find((key) => key.id === id);
          if (item && 'adapter' in item) {
            return change(id, async () => {
              const directory = removalDirectory(item);
              const client = clientOf(item);
              const method = methodOf(item, client);
              await terminals.get(id)?.close();
              // An account whose method the client no longer offers has nothing to sign out of; it can still be removed.
              if (method) {
                const signedIn = await accountSignedIn(item, client, directory);
                if (signedIn === null) throw new HttpError(409, '无法确认客户端的登录状态，请稍后重试');
                if (method.logout && signedIn) {
                  const token = method.token ? secrets()[id] : undefined;
                  const env = method.token && token ? await method.token.env(directory, token) : await client.env(directory);
                  removalDirectory(item, directory);
                  mkdirSync(directory, { recursive: true, mode: 0o700 });
                  await runLogout(method.logout, directory, env);
                }
              }
              rmSync(removalDirectory(item, directory), { recursive: true, force: true });
              unregister(id);
            });
          }
          checkUnused(id, 400);
          unregister(id);
        },
      }));
      interface ClientAccountTarget {
        key: string;
        id?: string;
        name: string;
        adapter: string;
        adapterTitle: string;
        local: boolean;
        apiKey?: boolean;
        members: string[];
        account?: Account;
        rep?: string;
      }

      function listClientAccounts(locals = listLocalAccounts()): ClientAccountTarget[] {
        const adapterEntries = instances.adapters();
        const out: ClientAccountTarget[] = [];
        for (const account of list().filter((item): item is Account => 'adapter' in item)) {
          const entry = adapterEntries.find((item) => item.name === account.adapter);
          if (!entry?.adapter.quota) continue;
          out.push({
            key: account.id,
            id: account.id,
            name: account.name,
            adapter: account.adapter,
            adapterTitle: account.adapterTitle || account.adapter,
            local: false,
            members: users(account.id).map((member) => member.id),
            account,
          });
        }

        for (const group of locals) {
          const entry = adapterEntries.find((item) => item.name === group.adapter);
          if (!entry?.adapter.quota) continue;
          const title = entry.adapter.title || group.adapter;
          const label = group.configured ? members.get(group.rep)?.name : group.customCmd;
          out.push({
            key: group.key,
            name: label ? `${title} · ${label}` : title,
            adapter: group.adapter,
            adapterTitle: title,
            local: true,
            members: group.members,
            rep: group.rep,
          });
        }

        for (const key of list().filter((item): item is Listed => !('adapter' in item))) {
          const target = apiKeyRepresentative(key.id);
          if (!target) continue;
          const { rep, usersOfKey } = target;
          const entry = adapterEntries.find((item) => item.name === rep.adapter);
          out.push({
            key: key.id,
            id: key.id,
            name: key.name,
            adapter: rep.adapter,
            adapterTitle: entry?.adapter.title || rep.adapter,
            local: false,
            apiKey: true,
            members: usersOfKey.map((member) => member.id),
            rep: rep.id,
          });
        }
        return out;
      }

      async function sampleQuotas() {
        if (inFlightSample) return inFlightSample;
        const work = (async () => {
          const at = Date.now();
          const accounts = listClientAccounts();
          const errors: { account: string; name: string; error: string }[] = [];
          const settled = await Promise.allSettled(accounts.map(async (target) => {
            try {
              const adapterEntry = instances.adapters().find((item) => item.name === target.adapter);
              if (!adapterEntry?.adapter.quota) return { target, windows: [] };
              if (target.account) {
                const client = clientOf(target.account);
                const signed = await accountSignedIn(target.account, client, dir(target.account));
                if (signed !== true) return { target, windows: [] };
                const windows = await entry.invoke('members.adapter_quota', { name: target.adapter, key: target.account.id, fresh: true });
                return { target, windows };
              }
              if (!target.rep) return { target, windows: [] };
              const windows = await entry.invoke('members.adapter_quota', { name: target.adapter, member: target.rep, fresh: true });
              return { target, windows };
            } catch (error) {
              return { target, error: errorText(error) };
            }
          }));
          const samples: QuotaSample[] = [];
          let sampledAccounts = 0;
          for (const result of settled) {
            if (result.status === 'rejected') {
              errors.push({ account: '', name: '', error: errorText(result.reason) });
              continue;
            }
            const { target, windows, error } = result.value as { target: ClientAccountTarget; windows?: unknown; error?: string };
            if (error) {
              errors.push({ account: target.key, name: target.name, error });
              continue;
            }
            if (!Array.isArray(windows)) continue;
            const fresh = windows.filter(window => window.cachedAt === undefined);
            if (!fresh.length) continue;
            sampledAccounts++;
            for (const window of fresh as { label?: unknown; usedPercent?: unknown; resetsAt?: unknown }[]) {
              if (typeof window.label !== 'string' || !window.label) continue;
              const hasPercent = typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent);
              const hasReset = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0;
              if (!hasPercent && !hasReset) continue;
              const usedPercent = window.usedPercent as number | undefined;
              const resetsAt = window.resetsAt as number | undefined;
              samples.push({
                at,
                account: target.key,
                window: window.label,
                ...(hasPercent ? { usedPercent: usedPercent! } : {}),
                ...(hasReset ? { resetsAt: resetsAt! } : {}),
              });
            }
          }
          const cleanSamples = samples.map(sanitizeQuotaSample).filter((sample): sample is QuotaSample => !!sample);
          const writtenSamples = sampleStore.append(cleanSamples, at);
          if (writtenSamples > 0 && !unloading) push.send('keys.quota_changed', { at, samples: cleanSamples });
          return { at, sampledAccounts, writtenSamples, errors };
        })();
        inFlightSample = work;
        try { return await work; } finally { inFlightSample = null; }
      }

      ctx.effect(entry.op({
        name: 'keys.tiers', about: '查看各账号手工登记的订阅档位。',
        http: ['GET', '/api/keys/tiers'], agent: true, workload: 'local',
        run: () => readTiers(),
      }));
      ctx.effect(entry.op({
        name: 'keys.tier_set', about: '设置或清除一个账号的订阅档位，用于换算 1x 基准消耗速度。',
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
          push.send('keys.tiers_changed', { key, tier: clean || null });
          return { key, tier: clean || null, multiplier: parseTierMultiplier(clean) };
        },
      }));
      ctx.effect(entry.op({
        name: 'keys.quota_sample', about: '立即采样所有支持额度查询的账号，并保存消耗速度历史。',
        input: object({}),
        http: ['POST', '/api/keys/quotas/sample'], agent: true, workload: 'external',
        run: () => sampleQuotas(),
      }));
      function quotaUsage(accounts: ClientAccountTarget[], locals: ReturnType<typeof listLocalAccounts>, quotaRange: QuotaRange, now: number) {
        const since = now - RANGE_MS[quotaRange];
        const adapterAccountBuckets = new Map<string, Set<string>>();
        const addBucket = (adapter: string, bucket: string) => {
          if (!adapter || !bucket) return;
          let buckets = adapterAccountBuckets.get(adapter);
          if (!buckets) adapterAccountBuckets.set(adapter, buckets = new Set());
          buckets.add(bucket);
        };
        for (const item of list()) {
          if ('adapter' in item) addBucket(item.adapter, item.id);
        }
        for (const member of members.list()) {
          if (member.kind !== 'agent') continue;
          if (member.key) addBucket(member.adapter, member.key);
        }
        for (const account of locals) addBucket(account.adapter, account.key);
        for (const account of accounts) addBucket(account.adapter, account.key);

        const totalUsage = emptyUsageTotals();
        const unrecordedClient = emptyUsageTotals();
        const usageByClient = new Map<string, UsageTotals>();
        for (const turn of a2a.settledUsage(since, now + 1)) {
          let client = turn.client;
          if (client == null && turn.sessionId) client = instances.storedSessionAdapter(turn.topicId, turn.memberId, turn.sessionId) ?? null;
          addUsageTotals(totalUsage, turn.usage);
          if (!client) {
            addUsageTotals(unrecordedClient, turn.usage);
            continue;
          }
          let totals = usageByClient.get(client);
          if (!totals) usageByClient.set(client, totals = emptyUsageTotals());
          addUsageTotals(totals, turn.usage);
        }
        finalizeUsageTotals(totalUsage);
        finalizeUsageTotals(unrecordedClient);
        for (const totals of usageByClient.values()) finalizeUsageTotals(totals);

        const accountKeysByClient = new Map<string, string[]>();
        for (const account of accounts) {
          if (!account.adapter) continue;
          const keys = accountKeysByClient.get(account.adapter) ?? [];
          if (!keys.includes(account.key)) keys.push(account.key);
          accountKeysByClient.set(account.adapter, keys);
        }
        const clientNames = new Set([...usageByClient.keys(), ...accountKeysByClient.keys()]);
        const byClient: Record<string, UsageTotals & {
          adapter: string;
          adapterTitle: string;
          accounts: string[];
          attribution: 'client_single_account' | 'unattributed_multi_account' | 'client_only';
        }> = {};
        for (const client of [...clientNames].sort()) {
          const totals = usageByClient.get(client) ?? emptyUsageTotals();
          const bucketCount = adapterAccountBuckets.get(client)?.size ?? 0;
          const adapterEntry = instances.adapters().find((item) => item.name === client);
          byClient[client] = {
            ...totals,
            coverage: { ...totals.coverage },
            adapter: client,
            adapterTitle: adapterEntry?.adapter.title || client,
            accounts: accountKeysByClient.get(client) ?? [],
            attribution: bucketCount === 1 ? 'client_single_account' : bucketCount > 1 ? 'unattributed_multi_account' : 'client_only',
          };
        }
        const unattributedUsage = (attribution: 'unattributed' | 'unattributed_multi_account', client: string | null, clientAccountCount: number) => ({
          attribution,
          scope: 'client_only' as const,
          client,
          clientAccountCount,
          turns: null,
          inputTokens: null,
          outputTokens: null,
          cachedReadTokens: null,
          cachedWriteTokens: null,
          cacheHitRate: null,
          coverage: null,
        });
        const accountUsage = (account: { adapter: string }) => {
          if (!account.adapter) return unattributedUsage('unattributed', null, 0);
          const clientAccountCount = adapterAccountBuckets.get(account.adapter)?.size ?? 0;
          if (clientAccountCount !== 1) return unattributedUsage('unattributed_multi_account', account.adapter, clientAccountCount);
          const totals = byClient[account.adapter];
          return {
            attribution: 'client_single_account' as const,
            scope: 'client_only' as const,
            client: account.adapter,
            clientAccountCount,
            turns: totals?.turns ?? 0,
            inputTokens: totals?.inputTokens ?? null,
            outputTokens: totals?.outputTokens ?? null,
            cachedReadTokens: totals?.cachedReadTokens ?? null,
            cachedWriteTokens: totals?.cachedWriteTokens ?? null,
            cacheHitRate: totals?.cacheHitRate ?? null,
            coverage: totals ? { ...totals.coverage } : emptyUsageTotals().coverage,
          };
        };
        return {
          accountUsage,
          summary: {
            range: quotaRange,
            since,
            until: now,
            attributionScope: 'client_only',
            externalConsumption: 'cannot_isolate',
            total: totalUsage,
            unrecordedClient,
            byClient,
          },
        };
      }

      /** Latest persisted quota windows per member, read from the sample history. Never pulls an adapter. */
      function memberQuotaSnapshots(memberIds: string[]): Record<string, MemberQuotaSummary> {
        const wanted = new Set(memberIds);
        const result: Record<string, MemberQuotaSummary> = {};
        const now = Date.now();
        const histories = new Map<string, Map<string, QuotaSample[]>>();
        for (const sample of sampleStore.samples(now - RETENTION_MS, now)) {
          let windows = histories.get(sample.account);
          if (!windows) histories.set(sample.account, windows = new Map());
          const rows = windows.get(sample.window) ?? [];
          rows.push(sample);
          windows.set(sample.window, rows);
        }
        for (const account of listClientAccounts()) {
          const windows = histories.get(account.key);
          const members = account.members.filter((id) => wanted.has(id));
          if (!windows?.size || !members.length) continue;
          const summary: MemberQuotaSummary = {
            status: 'unknown',
            windows: [...windows].map(([label, samples]) => {
              const burn = computeWindowBurn(samples, '24h', null, now, false);
              return { label, usedPercent: burn.currentPercent, resetsAt: burn.resetsAt, observedAt: burn.lastSampleAt };
            }),
          };
          summary.status = summary.windows.length
            ? (summary.windows.some((window) => (window.usedPercent ?? 0) >= 90) ? 'low' : 'ok')
            : 'unknown';
          for (const id of members) result[id] = summary;
        }
        return result;
      }
      ctx.hook('member.quota', ({ memberIds }) => memberQuotaSnapshots(memberIds));

      ctx.effect(entry.op({
        name: 'keys.quota_burn',
        about: '按账号汇总额度消耗速度、同服务同窗口 1x 基准速度、预计用完与离重置余量，可附同时间范围的 Hostlet 客户端实记对照供成员调度参考。',
        input: object({
          range: { type: 'string', enum: ['24h', '7d', '14d'], description: 'Hostlet 实记账单对照的时间范围（以及 includePoints 为 true 时曲线点的时间范围），默认 24h。' },
          includePoints: { type: 'boolean', description: '是否返回时间序列曲线点，默认 false。' },
          includeUsage: { type: 'boolean', description: '是否汇总并返回 Hostlet 实记账单对照，默认 true。' },
          now: { type: 'integer', description: '查询基准时间（Unix 毫秒），默认当前时间。' },
        }),
        http: ['GET', '/api/keys/quotas/burn'], agent: true, workload: 'local',
        async run({ range = '24h', includePoints = false, includeUsage = true, now = Date.now() }) {
          const quotaRange = range as QuotaRange;
          const locals = listLocalAccounts();
          const accounts = listClientAccounts(locals);
          const tiers = readTiers();
          const cutoff = now - RETENTION_MS;
          const histories = new Map<string, Map<string, QuotaSample[]>>();
          for (const sample of sampleStore.samples(cutoff, now)) {
            let windows = histories.get(sample.account);
            if (!windows) histories.set(sample.account, windows = new Map());
            const rows = windows.get(sample.window) ?? [];
            rows.push(sample);
            windows.set(sample.window, rows);
          }
          for (const key of histories.keys()) {
            if (!accounts.some((account) => account.key === key)) accounts.push({ key, name: key, adapter: '', adapterTitle: '', local: false, members: [] });
          }

          const usage = includeUsage ? quotaUsage(accounts, locals, quotaRange, now) : undefined;
          const rows = accounts.map((account) => {
            const tier = tiers[account.key] || '';
            const multiplier = parseTierMultiplier(tier);
            const windows: Record<string, ReturnType<typeof computeWindowBurn>> = {};
            for (const [label, samples] of histories.get(account.key) ?? new Map<string, QuotaSample[]>()) {
              windows[label] = computeWindowBurn(samples, quotaRange, multiplier, now, includePoints === true);
            }
            return {
              key: account.key,
              id: account.id,
              name: account.name,
              adapter: account.adapter,
              adapterTitle: account.adapterTitle,
              local: account.local,
              apiKey: account.apiKey === true,
              members: account.members,
              ...(tier ? { tier } : {}),
              multiplier,
              windows,
              ...(usage ? { hostletUsage: usage.accountUsage(account) } : {}),
            };
          });
          let schedule: { id: string; enabled: boolean; rule: string; next: number } | null = null;
          if (ctx.runtime.has('schedule')) {
            try {
              const tasks = await entry.invoke('schedule.tasks', {}) as { id: string; key?: string; enabled: boolean; rule: string; next: number }[];
              const task = tasks.find((item) => item.key === 'keys.quota_sample');
              if (task) schedule = { id: task.id, enabled: task.enabled, rule: task.rule, next: task.next };
            } catch {
              schedule = null;
            }
          }
          return {
            range: quotaRange,
            now,
            retentionDays: RETENTION_DAYS,
            normalizationScope: 'same-provider-window',
            externalConsumption: 'cannot_isolate',
            ...(usage ? { hostletUsage: usage.summary } : {}),
            samples: sampleStore.stats(now),
            schedule,
            accounts: rows,
          };
        },
      }));

      let scheduleService: Services['schedule'] | null = null;
      let disposeSchedule: Disposer | null = null;
      const syncSchedule = () => {
        if (!ctx.runtime.has('schedule')) {
          scheduleService = null;
          disposeSchedule = null;
          return;
        }
        const svc = ctx.get('schedule');
        if (svc === scheduleService) return;
        void disposeSchedule?.();
        disposeSchedule = svc.register({
          key: 'keys.quota_sample',
          when: { kind: 'every', minutes: 10 },
          op: 'keys.quota_sample',
          args: {},
          about: '定时采样各账号额度',
          ref: address.page('ops'),
        }, 'plugin:keys');
        scheduleService = svc;
      };
      syncSchedule();
      ctx.hook('host.ready', syncSchedule);
      ctx.on('plugin.changed', ({ name }) => { if (name === 'schedule') syncSchedule(); });
      ctx.effect(() => { void disposeSchedule?.(); });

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
