import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createReadCache, errorText, HttpError, layerEnv, object, proxyEnv, redactText, withoutProxy } from 'hostlet/sdk';
import type { Adapter, Ctx, Home, Member, QuotaContext, QuotaWindow, ResolvedKey } from 'hostlet/sdk';

/**
 * A client account's quota: which account a read is for (a credential, a member's choice, or the client's local
 * default login), the reads shared per account, and the queries and pushed collection consoles and schedulers use.
 * The adapter's `quota()` does the actual probe; credentials resolve here, where they are kept.
 */

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, entry]) => [k, canonical(entry)]));
  }
  return value;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

/** A proxy address with a password, and the password itself, are kept out of error text. */
const proxySecrets = (env: NodeJS.ProcessEnv) => Object.values(proxyEnv(env) ?? {}).flatMap((value) => {
  if (!value || !URL.canParse(value)) return [];
  const { password } = new URL(value);
  return password ? [value, password, decodeURIComponent(password)] : [];
});

interface QuotaTarget {
  adapter: Adapter;
  /** The credential reference selected directly or by the member. */
  credential?: string;
  options?: Record<string, unknown>;
  memberEnv?: NodeJS.ProcessEnv;
  redactions: string[];
  memberSupplied: boolean;
}

export function keysQuota(ctx: Ctx, home: Home, resolveCredential: (id: string) => Promise<ResolvedKey | undefined>) {
  const entry = ctx.get('entry');
  const members = ctx.get('members');
  const instances = ctx.get('instances');
  const push = ctx.get('push');
  const adapterOf = (name: string) => instances.adapters().find((item) => item.name === name)?.adapter;

  /* A configured local login is named by an opaque, stable id: tiers and other notes are kept under it. */
  const accountKeyFile = home.path('secrets', 'quota-account-ids.key');
  let accountKey: Buffer | undefined;
  const configuredAccountId = (identity: unknown) => {
    if (!accountKey) {
      const key = randomBytes(32);
      try {
        writeFileSync(accountKeyFile, key, { flag: 'wx', mode: 0o600 });
        accountKey = key;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const saved = readFileSync(accountKeyFile);
        if (saved.length !== key.length) throw new Error('本机账号的编号密钥无效');
        accountKey = saved;
      }
    }
    return 'local-env:' + createHmac('sha256', accountKey).update(JSON.stringify(identity)).digest('base64url');
  };
  function accountEnv(member: Member, names: readonly string[]) {
    if (!member.env) return [];
    try {
      const { env } = members.clientEnv(member.id);
      const effective = names.map((name) => [name, env[name] ?? process.env[name]] as const);
      return effective.some(([name, value]) => value !== process.env[name]) ? effective.sort() : [];
    } catch {
      // An unresolved login must not borrow the default account's quota.
      return [['unresolved', member.id]];
    }
  }

  /** The opaque identity and launch command of a member's unregistered client login. */
  function localAccount(memberId: string): { key: string; customCmd: string; configured: boolean } | undefined {
    const member = members.get(memberId);
    if (member?.kind !== 'agent' || member.key) return;
    const adapter = adapterOf(member.adapter);
    const command = typeof member.options?.command === 'string' ? member.options.command.trim() : '';
    const defaultCommand = (adapter?.command ?? '').trim();
    const customCmd = command === defaultCommand ? '' : command;
    if (adapter && !defaultCommand && !customCmd) return;
    const env = accountEnv(member, adapter?.quotaAccountEnv ?? []);
    const configured = env.length > 0;
    const key = configured ? configuredAccountId([member.adapter, customCmd, env])
      : customCmd ? `${member.adapter}:${customCmd}` : member.adapter;
    return { key, customCmd, configured };
  }

  /** Synchronously resolve the stable target of a quota read. Resolving the credential itself stays in the run. */
  const quotaTarget = ({ name, member, key: credential }: { name: string; member?: string; key?: string }): QuotaTarget => {
    const adapter = adapterOf(name);
    if (!adapter?.quota) throw new HttpError(404, '这个适配器不提供额度');
    if (member !== undefined && credential !== undefined) throw new HttpError(400, '请选择成员或凭据中的一个');
    const found = member === undefined ? undefined : members.resolve(member);
    if (member !== undefined) {
      if (found?.kind !== 'agent') throw new HttpError(404, '没有这个成员');
      if (found.adapter !== name) throw new HttpError(400, '这个成员使用的适配器与请求不一致');
    }
    let memberEnv: NodeJS.ProcessEnv | undefined;
    let redactions: string[] = [];
    if (found?.env) {
      try {
        const resolved = members.clientEnv(found.id);
        memberEnv = resolved.env;
        redactions = resolved.redactions;
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
    }
    const selected = credential ?? found?.key;
    return {
      adapter,
      ...(selected !== undefined ? { credential: selected } : {}),
      ...(found ? { options: found.options } : {}),
      ...(memberEnv ? { memberEnv } : {}),
      redactions,
      memberSupplied: member !== undefined,
    };
  };

  const cacheKey = (name: string, target: QuotaTarget): string => {
    const options = target.options ?? {};
    const probeOptions = target.adapter.quotaOptionsKey?.(options) ?? options;
    // Member variables can select a login even when the adapter does not list them. Variables merely repeating
    // the process environment do not fragment the identity.
    const env = Object.fromEntries(Object.entries(target.memberEnv ?? {})
      .filter(([name, value]) => value !== process.env[name]));
    return JSON.stringify([name, target.credential ?? null, digest([probeOptions, env])]);
  };

  /**
   * The credential a quota read names. Probes decide which API keys have a subscription, so any key may be tried; a
   * login always belongs to its own client. Proxy variables come apart as `proxyEnv`, beneath the member's own env.
   */
  async function credentialOf(adapter: string, id?: string): Promise<Pick<QuotaContext, 'key' | 'env'> & { proxyEnv?: NodeJS.ProcessEnv }> {
    if (!id) return {};
    const key = await resolveCredential(id);
    if (!key) throw new HttpError(404, '所选密钥或账号不在了，到成员的「编辑」里重新选择');
    if ('adapter' in key && (key.adapter !== adapter || !adapterOf(adapter)?.account)) throw new Error(`该账号只能用于 ${key.adapter} 客户端`);
    const proxy = proxyEnv(key.env);
    if ('adapter' in key) return { env: withoutProxy(key.env), ...(proxy ? { proxyEnv: proxy } : {}) };
    const { env: _env, ...apiKey } = key;
    return { key: apiKey, ...(proxy ? { proxyEnv: proxy } : {}) };
  }

  // A console can match aliases without receiving the cache key or a reusable digest of the login environment.
  const notificationsKey = randomBytes(32);
  const rowId = (key: string) => createHmac('sha256', notificationsKey).update(key).digest('base64url');
  const reads = createReadCache({
    ttlMs: 60_000, staleWhileRevalidate: 60_000,
    backoff: { initialMs: 30_000, maxMs: 600_000 },
    onSettled: () => pushed.sync(),
  });
  /* Each account's latest quota, read time, probe state and last error, pushed as a collection in the shape GET
     /api/adapters/:name/quota/state returns: a probe starting or settling is pushed as its row, an invalidated
     result as its removal (whoever shows it asks again). */
  const row = (key: string) => {
    const { value, ...status } = reads.peek<QuotaWindow[]>(key);
    return { id: rowId(key), windows: value ?? [], ...status };
  };
  const pushed = push.collection('keys.quota', { list: () => reads.keys().map(row), key: (item) => item.id });
  // Member changes resolve to the new identity on the next read. Only an in-place edit of a credential or
  // replacement of its provider can make a result for the same identity unsafe to share.
  ctx.on('key.changed', ({ id }) => {
    reads.invalidate((key) => JSON.parse(key)[1] === id);
    pushed.sync();
  });
  ctx.on('adapter.changed', ({ name }) => {
    reads.invalidate((key) => JSON.parse(key)[0] === name);
    pushed.sync();
  });
  ctx.effect(() => reads.clear());

  async function probe(name: string, target: QuotaTarget): Promise<QuotaWindow[]> {
    const { adapter } = target;
    let quota: QuotaContext | undefined;
    try {
      if (target.memberSupplied) {
        const { proxyEnv: credentialProxy, ...credential } = await credentialOf(name, target.credential);
        const memberEnv = credentialProxy ? layerEnv(credentialProxy, target.memberEnv) : target.memberEnv;
        quota = { ...credential, options: target.options, ...(memberEnv && { memberEnv }) };
      } else if (target.credential) {
        const { proxyEnv: credentialProxy, ...credential } = await credentialOf(name, target.credential);
        quota = { ...credential, ...(credentialProxy && { memberEnv: credentialProxy }) };
      }
      return await (quota ? adapter.quota!(quota) : adapter.quota!());
    } catch (error) {
      const accountValues = (adapter.quotaAccountEnv ?? []).flatMap((variable) => {
        const value = quota?.env?.[variable] ?? target.memberEnv?.[variable];
        return value ? [value] : [];
      });
      const proxies = proxySecrets(layerEnv(proxyEnv(process.env), quota?.memberEnv));
      const message = redactText(errorText(error), [...target.redactions, ...accountValues, ...proxies]);
      const apiKey = quota?.key?.apiKey;
      throw new HttpError(error instanceof HttpError ? error.status : 400, apiKey ? message.replaceAll(apiKey, '[已隐藏]') : message);
    }
  }

  const fields = {
    name: { type: 'string', description: '适配器的名字' },
    member: { type: 'string', member: true, description: '成员编号或 @ 名，省略时查询客户端默认账号' },
    key: { type: 'string', description: '从密钥页按指定凭据查询' },
  } as const;
  ctx.effect(entry.op({
    name: 'keys.quota', workload: 'external', about: '查询客户端账号额度。需要探测时等待真实结果，失败退避期间返回最近错误。',
    input: object({ ...fields, fresh: { type: 'boolean', description: '跳过成功缓存，等待同一账号的探测结果。' } }, ['name']),
    http: ['GET', '/api/adapters/:name/quota'], agent: true,
    run(args) {
      const target = quotaTarget(args);
      const read = reads.read(cacheKey(args.name, target), args.fresh === true, () => probe(args.name, target));
      pushed.sync();   /* a probe may have started */
      return read;
    },
  }));
  ctx.effect(entry.op({
    name: 'keys.quota_state', workload: 'local', about: '立即读取最近的额度、读取时间、探测状态与最近错误。',
    input: object({ ...fields, fresh: { type: 'boolean', description: '请求后台刷新并立即返回状态。退避期间沿用最近错误。' } }, ['name']),
    http: ['GET', '/api/adapters/:name/quota/state'], agent: true,
    run(args) {
      const target = quotaTarget(args);
      const key = cacheKey(args.name, target);
      if (args.fresh) {
        // The cache records the redacted failure and notifies consoles on settlement.
        void reads.read(key, true, () => probe(args.name, target)).catch(() => {});
        pushed.sync();
      }
      return row(key);
    },
  }));

  return { localAccount };
}
