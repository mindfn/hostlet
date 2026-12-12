import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Ctx, Plugin } from '../runtime/runtime.ts';
import { configOwnership } from './config.ts';
import { ArgsError, HANDLED, HttpError } from './entry.ts';
import type { Home } from './home.ts';
import { array, object, type FromSchema } from './ops.ts';
import { memberSchema } from './types.ts';
import type { ConfigField } from './config-schema.ts';
import type { Member, MemberQuotaSummary, Message, Sender } from './types.ts';
import { newId, readJson, writeJson } from './util.ts';

const { name, handle, avatarPath, color, enabled } = memberSchema.properties;
const avatarPngInput = { type: ['string', 'null'], description: '方形 PNG 的 Base64，最长边 256 像素；null 清除，省略则保留' } as const;
const avatarBodyLimit = 512 * 1024;
type QuotaSummary = MemberQuotaSummary;
const quotaWindowOutput = object({
  label: { type: 'string' },
  usedPercent: { type: ['number', 'null'] },
  resetsAt: { type: ['number', 'null'] },
  observedAt: { type: ['number', 'null'] },
}, ['label', 'usedPercent', 'resetsAt', 'observedAt']);
const quotaSummaryOutput = object({
  status: { type: 'string', enum: ['ok', 'low', 'unknown'] },
  windows: array(quotaWindowOutput),
}, ['status', 'windows']);
const memberOutput = object({
  ...memberSchema.properties,
  persona: { type: 'boolean', const: true, description: '插件成员声明为对话身份时为 true' },
  icon: { type: 'string', description: '插件成员声明的头像图形，控制台图标库里的图形名' },
  suggest: { type: 'boolean', const: false, description: '插件成员声明不出现在机主输入框的 @ 候选里时为 false；成员行首 @ 它仍然有效' },
  needsHandling: { type: 'boolean', const: true, description: '插件成员发出待处理输入时为 true' },
  canReceive: { type: 'boolean' },
  busy: { type: 'boolean', description: '是否有正在跑的回合或实例；只在 includeQuota 时返回' },
  quota: { ...quotaSummaryOutput, description: '额度摘要，读已有采样快照，不现场拉适配器；只在 includeQuota 时返回' },
}, [...memberSchema.required, 'canReceive']);
type MemberProfile = Omit<FromSchema<typeof memberOutput>, 'canReceive' | 'busy' | 'quota'>;

/** The person the host belongs to: a name members see, and the @ name they address. */
const ownerOutput = object({ name, handle, avatarPath }, ['name', 'handle']);
export type Owner = FromSchema<typeof ownerOutput>;

type PictureEdit = { avatarPng?: string | null };
type OwnerEdit = Partial<Pick<Owner, 'name' | 'handle'>> & PictureEdit;
type MemberFields = Omit<Partial<Member>, 'env' | 'id' | 'name' | 'adapter' | 'key' | 'color' | 'avatarPath'> & PictureEdit & {
  env?: Record<string, string> | null;
  key?: string | null;
  color?: Member['color'] | null;
  avatarPath?: string | null;
};
type MemberEdit = MemberFields & ({ id: string; name?: string; adapter?: string } | { id?: string; name: string; adapter: string });
type StoredMember = Member & { avatarPng?: string };
type Profile = { member: MemberProfile; picture?: ReturnType<typeof profilePicture> };
type Identity = Pick<MemberProfile, 'name' | 'handle' | 'color' | 'avatarPath' | 'persona' | 'icon' | 'suggest' | 'needsHandling'>;
type IdentityOverride = Partial<Omit<Identity, 'persona' | 'icon' | 'suggest' | 'needsHandling'>> & PictureEdit;
type StoredPluginMember = { id: string; identity: Identity; receives: boolean; override?: IdentityOverride };
type PluginProfile = { stored: StoredPluginMember; profile: Profile };

export type PluginDelivery = { message: Message; credential: string };
export type PluginMemberAttachment = {
  name: string;
  data: Uint8Array;
};
export type PluginMemberRegistration = Omit<Identity, 'needsHandling'> & {
  namespace?: string;
  /** Route unaddressed messages from this identity as conversation input. */
  needsHandling?: boolean;
  /** Resolving acknowledges delivery. Keep the credential to reply after the receive call. */
  receive?: (delivery: PluginDelivery) => void | Promise<void>;
  /**
   * This identity is the owner's own private chat: what it brings in may be marked as the owner's own words (`owner`
   * on `send`/`reply`) once the plugin has checked the platform sender is the bound owner. A member cannot mark it.
   */
  ownerChannel?: true;
};
/**
 * What the channel checked about the owner's words: `true`, or the facts it can give. `binding` names the account
 * binding they came through (a new binding retires words said under the old one); `event` the platform event id;
 * `at` the platform's own time.
 */
export type OwnerWords = true | { binding?: string; event?: string; at?: number };
export type PluginMemberSend = Pick<Message, 'topicId' | 'content' | 'visibility' | 'threadable'> & {
  targets?: string[];
  replyTo?: string;
  thread?: string;
  fromThread?: string;
  attachments?: readonly PluginMemberAttachment[];
  parts?: Message['parts'];
  /** The owner wrote this themself, in plain words (not a transcript): only for an `ownerChannel` identity. */
  owner?: OwnerWords;
};
export type PluginMemberReply = {
  credential: string;
  content: string;
  /** Supply the parsed recipients of an incoming reply, including an empty list when nobody was mentioned. */
  targets?: string[];
  attachments?: readonly PluginMemberAttachment[];
  /** The owner wrote this themself, in plain words (not a transcript): only for an `ownerChannel` identity. */
  owner?: OwnerWords;
};
export interface PluginMember {
  readonly id: string;
  readonly sender: { readonly kind: 'member'; readonly id: string };
  send(input: PluginMemberSend): { message: Message; targets: string[] };
  reply(input: PluginMemberReply): Message;
  /**
   * The platform confirmed it showed this message to the owner in their own chat (only for an `ownerChannel`
   * identity): what an unquoted short reply there can answer. `binding` names the account binding it went through.
   */
  delivered(input: { message: string; binding?: string; rev?: number }): void;
}

const iconSuffix = /\.(?:png|svg|jpe?g|gif|webp|avif|ico)$/;

function validateAppearance(input: { color?: Member['color'] | null; avatarPath?: string | null }) {
  if (input.color && typeof input.color === 'object' && !/^#[\da-f]{6}$/i.test(input.color.primary)) throw new Error('成员主题色需要六位十六进制色值');
  if (input.avatarPath && !/^\/(?!\/)[\p{L}\p{N}._~%/-]+$/u.test(input.avatarPath)) throw new Error('头像需要本地控制台的资源路径');
}

/** The console crops the chosen picture before sending it. Only the small PNG lives in the profile. */
function profilePicture(png: string) {
  if (png.length > 400_000) throw new Error('头像图片太大');
  const bytes = Buffer.from(png, 'base64');
  const side = bytes.length >= 45 ? bytes.readUInt32BE(16) : 0;
  if (!side || side > 256 || bytes.readUInt32BE(20) !== side ||
    bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
    bytes.toString('hex', bytes.length - 12) !== '0000000049454e44ae426082' || bytes.toString('base64') !== png) {
    throw new Error('头像需要是最大 256 像素的正方形 PNG');
  }
  return { file: createHash('sha256').update(bytes).digest('hex') + '.png', bytes, png };
}

function withPicture(member: MemberProfile, picture: Profile['picture']): Profile {
  if (picture) member.avatarPath = `/api/members/${encodeURIComponent(member.id)}/avatar/${picture.file}`;
  return { member, picture };
}

function sendPicture(res: ServerResponse, bytes: Buffer | undefined) {
  if (!bytes) throw new HttpError(404, '没有这张头像');
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache' }).end(bytes);
  return HANDLED;
}

/** The id of the person the host belongs to. */
export const OWNER_ID = 'owner';

const memberIdSyntax = /^(?:mem_[a-z0-9]+|[^@:]+:.+)$/;

/** Member identities and their declared delivery capabilities. */
export interface Members {
  owner(): Owner;
  setOwner(owner: OwnerEdit): Owner;
  ownerPicture(file: string): Buffer | undefined;
  /** Agents and plugin-provided identities. */
  list(): MemberProfile[];
  /** The people. Today that is the owner alone. */
  people(): Member[];
  /** Any channel identity, including stopped plugin members. */
  get(id: string): MemberProfile | undefined;
  /** Resolve a member reference entered by a person or agent. A known ID takes precedence. */
  resolve(reference: string): MemberProfile | undefined;
  /** Resolve an input reference or explain why it could not be resolved. */
  requireId(reference: string): string;
  /** Whether this identity declares delivery, even while stopped. */
  acceptsDelivery(id: string): boolean;
  /** Whether this identity may receive a message now. */
  canReceive(id: string): boolean;
  receiver(id: string): PluginMemberRegistration['receive'];
  isRegisteredSender(sender: Sender): boolean;
  /** The plugin members registered now as the owner's own channel (unbinding or rebinding retires the old one). */
  ownerChannels(): string[];
  /** The active plugin context which registered this channel identity may receive its private submission. */
  ownsSender(plugin: Ctx, id: string): boolean;
  register(ctx: Ctx, declaration: PluginMemberRegistration): PluginMember;
  save(member: MemberEdit): MemberProfile;
  remove(id: string): void;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    members: Members;
  }
  interface Hooks {
    /** Options a plugin adds to a member's form, kept with the member's other options (a threshold of its own, say). */
    'member.options': [{ adapter: string }, ConfigField[]];
    /** Read-only quota snapshots for these members, contributed by whichever plugin owns the accounts. */
    'member.quota': [{ memberIds: string[] }, Record<string, MemberQuotaSummary>];
  }
  interface Events {
    'members.changed': { id: string; removed?: boolean; previousKey?: string };
  }
}

export function membersPlugin(home: Home): Plugin {
  return {
    name: 'members',
    core: true,
    needs: ['config', 'entry'],
    start(ctx) {
      const config = configOwnership(ctx.get('config'));
      const membersFile = home.path('members.json');
      const pluginMembersFile = home.path('plugin-members.json');
      const iconsDir = home.path('member-icons');
      const ownerAvatarFile = home.path('owner-avatar.json');
      const readAll = () => readJson<StoredMember[]>(membersFile, []).map(({ avatarPng, ...member }) =>
        withPicture({ ...member, kind: 'agent' }, avatarPng ? profilePicture(avatarPng) : undefined));
      let profiles = readAll();
      const find = (id: string) => profiles.find(({ member }) => member.id === id);
      const registered = new Map<string, { plugin: Ctx; sender: PluginMember['sender']; receive?: PluginMemberRegistration['receive']; ownerChannel?: true }>();
      const pluginProfile = (stored: StoredPluginMember, enabled = registered.has(stored.id)): PluginProfile => {
        const { avatarPng, ...override } = stored.override ?? {};
        const member: MemberProfile = {
          id: stored.id, kind: 'plugin', adapter: '', options: {}, enabled,
          ...stored.identity, ...override,
        };
        if (avatarPng === null) delete member.avatarPath;
        return { stored, profile: withPicture(member, avatarPng ? profilePicture(avatarPng) : undefined) };
      };
      const plugins = new Map(readJson<StoredPluginMember[]>(pluginMembersFile, []).map((stored) => [stored.id, pluginProfile(stored)]));
      const writePlugin = (stored: StoredPluginMember, enabled?: boolean) => {
        const next = pluginProfile(stored, enabled);
        if (JSON.stringify(plugins.get(stored.id)?.stored) !== JSON.stringify(stored)) {
          const records = new Map([...plugins].map(([id, value]) => [id, value.stored]));
          records.set(stored.id, stored);
          writeJson(pluginMembersFile, [...records.values()]);
        }
        plugins.set(stored.id, next);
        return next.profile.member;
      };
      const list = () => [
        ...profiles.map(({ member }) => member),
        ...[...plugins.values()].map(({ profile }) => profile.member),
      ];
      const saveIcon = (path: string) => {
        const suffix = extname(path).toLowerCase();
        if (!iconSuffix.test(suffix)) throw new Error('插件成员图标需要是图片文件');
        const bytes = readFileSync(path);
        const file = createHash('sha256').update(bytes).digest('hex') + suffix;
        const out = home.path('member-icons', file);
        if (!existsSync(out)) {
          mkdirSync(iconsDir, { recursive: true });
          writeFileSync(out, bytes);
        }
        return '/member-icons/' + file;
      };
      const readPicture = () => {
        const png = readJson<string | null>(ownerAvatarFile, null);
        return png ? profilePicture(png) : null;
      };
      let picture = readPicture();
      const write = (next: Profile[]) => {
        // Write the image and the settings together. Only the image URL belongs in public member data.
        writeJson(membersFile, next.map(({ member, picture }): StoredMember => {
          if (!picture) return member;
          const { avatarPath: _path, ...identity } = member;
          return { ...identity, avatarPng: picture.png };
        }));
        profiles = next;
      };
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{ key: 'owner.name', kind: 'string', default: '用户', managedBy: 'members.owner_set', label: { default: '你的名字', translations: { zh: '你的名字', en: 'Your name' } }, description: { default: '你的名字。成员在主题里看到的就是它。在「成员」页里改。', translations: { zh: '你的名字。成员在主题里看到的就是它。在「成员」页里改。', en: 'Your display name shown to members in topics. Edit on the Members page.' } } }] }));
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{ key: 'owner.handle', kind: 'string', default: 'me', managedBy: 'members.owner_set', label: { default: '你的 @ 名', translations: { zh: '你的 @ 名', en: 'Your handle' } }, description: { default: '你的 @ 名。成员在回复里行首写 @它 就是找你，你会在收件箱里看到。在「成员」页里改。', translations: { zh: '你的 @ 名。成员在回复里行首写 @它 就是找你，你会在收件箱里看到。在「成员」页里改。', en: 'Your @ handle. Members start a line with @handle to reach you in the inbox. Edit on the Members page.' } } }] }));
    const clean = (handle: string) => handle.trim().replace(/^@/, '').replace(/\s+/g, '-').toLowerCase();
    const owner = (): Owner => ({
      name: config.get<string>('settings', 'owner.name'), handle: config.get<string>('settings', 'owner.handle'),
      ...(picture && { avatarPath: '/api/owner/avatar/' + picture.file }),
    });
    const people = (): Member[] => [{ id: OWNER_ID, kind: 'person', ...owner(), adapter: '', options: {}, enabled: true }];
    const get = (id: string) => plugins.get(id)?.profile.member ?? find(id)?.member ?? people().find((m) => m.id === id);
    const resolve = (reference: string): MemberProfile | undefined => {
      const value = reference.trim();
      const exact = get(value);
      if (exact || memberIdSyntax.test(value)) return exact;
      const handle = value.replace(/^@/, '').toLowerCase();
      return [...list(), ...people()].find((member) => member.handle === handle);
    };
    const checkHandle = (handle: string, id?: string) => {
      if (!handle) throw new Error('@ 名不能为空');
      const taken = [...list(), ...people()].find((m) => m.handle === handle && m.id !== id);
      if (taken?.id === OWNER_ID) throw new Error(`@${handle} 是你自己的 @ 名，换一个`);
      if (taken) throw new Error(`@${handle} 已经是「${taken.name}」的 @ 名，换一个`);
    };
    const prepareSave = ({ id, adapter, avatarPng, env: envInput, key: keyInput, color: colorInput, avatarPath: avatarPathInput, ...raw }: MemberEdit) => {
      const input = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)) as Partial<Member>;
      validateAppearance({ color: colorInput, avatarPath: avatarPathInput });
      if (envInput !== undefined && envInput !== null) {
        if (Array.isArray(envInput) || typeof envInput !== 'object') throw new HttpError(400, '成员环境变量需要是对象');
        for (const [key, value] of Object.entries(envInput)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new HttpError(400, `环境变量名无效：${key}`);
          if (typeof value !== 'string') throw new HttpError(400, `环境变量 ${key} 的值需要是字符串模板`);
        }
      }
      const uploadedPicture = avatarPng !== undefined && avatarPng !== null ? profilePicture(avatarPng) : undefined;

      if (id === OWNER_ID) throw new HttpError(400, '宿主所属人请用 members.owner_set 修改');
      const provided = id === undefined ? undefined : plugins.get(id);
      if (provided) {
        const name = input.name !== undefined ? input.name.trim() : provided.profile.member.name;
        const handle = input.handle !== undefined ? clean(input.handle) : provided.profile.member.handle;
        if (!name) throw new Error('名字不能为空');
        checkHandle(handle, provided.stored.id);
        const { name: _prevName, handle: _prevHandle, color: prevColor, ...restOverride } = provided.stored.override ?? {};
        const nextColor = colorInput === undefined ? prevColor : colorInput === null ? undefined : colorInput;
        const override: IdentityOverride = {
          ...restOverride,
          ...(name !== provided.stored.identity.name && { name }),
          ...(handle !== provided.stored.identity.handle && { handle }),
          ...(nextColor !== undefined && { color: nextColor }),
          ...(avatarPng !== undefined && { avatarPng }),
        };
        return { kind: 'plugin' as const, provided, override };
      }
      const existing = id === undefined ? undefined : find(id);
      if (id !== undefined && !existing) throw new HttpError(404, '没有这个成员');
      const nextAdapter = adapter !== undefined ? adapter : existing?.member.adapter;
      if (!nextAdapter) throw new Error('请选择适配器');
      const nextName = input.name !== undefined ? input.name.trim() : existing?.member.name ?? '';
      if (!nextName) throw new Error('名字不能为空');
      const handle = input.handle !== undefined ? clean(input.handle) : existing ? existing.member.handle : clean(nextName);
      checkHandle(handle, existing?.member.id);
      const member: Member = {
        id: existing?.member.id ?? newId('mem'),
        options: {},
        enabled: true,
        ...existing?.member,
        ...input,
        name: nextName,
        adapter: nextAdapter,
        kind: 'agent',
        handle,
      };
      if (keyInput !== undefined) {
        if (keyInput === null || !keyInput) delete member.key;
        else member.key = keyInput;
      }
      if (colorInput !== undefined) {
        if (colorInput === null) delete member.color;
        else member.color = colorInput;
      }
      if (envInput !== undefined) {
        if (envInput === null || !Object.keys(envInput).length) delete member.env;
        else member.env = envInput;
      }
      let nextPicture = existing?.picture;
      if (avatarPng === null || avatarPathInput === null) {
        delete member.avatarPath;
        nextPicture = undefined;
      } else if (uploadedPicture !== undefined) {
        nextPicture = uploadedPicture;
      } else if (avatarPathInput !== undefined) {
        member.avatarPath = avatarPathInput;
        if (avatarPathInput !== existing?.member.avatarPath) nextPicture = undefined;
      }
      if (!member.key) delete member.key;
      return { kind: 'agent' as const, existing, profile: withPicture(member, nextPicture) };
    };
    const service: Members = {
      owner,
      ownerPicture: (file) => picture?.file === file ? picture.bytes : undefined,
      people,
      setOwner(input) {
        const current = owner();
        const name = input.name !== undefined ? input.name.trim() : current.name;
        const handle = input.handle !== undefined ? clean(input.handle) : current.handle;
        if (!name || !handle) throw new Error('名字和 @ 名都不能为空');
        if (name === current.name && handle === current.handle && input.avatarPng === undefined) return current;
        const taken = list().find((m) => m.handle === handle);
        if (taken) throw new Error(`@${handle} 已经是「${taken.name}」的 @ 名，换一个`);
        if (input.avatarPng !== undefined) {
          const next = input.avatarPng === null ? null : profilePicture(input.avatarPng);
          if (input.avatarPng === null) rmSync(ownerAvatarFile, { force: true });
          else writeJson(ownerAvatarFile, input.avatarPng);
          picture = next;
        }
        if (name !== current.name) config.set('settings', 'owner.name', name);
        if (handle !== current.handle) config.set('settings', 'owner.handle', handle);
        return owner();
      },
      list,
      get,
      resolve,
      requireId(reference) {
        const member = resolve(reference);
        if (member) return member.id;
        if (memberIdSyntax.test(reference.trim())) throw new ArgsError(`成员已经不在了：${reference}`);
        const handles = [...list(), ...people()].filter((one) => service.acceptsDelivery(one.id)).map((one) => `@${one.handle}`);
        throw new ArgsError(`没有 ${reference} 这个 @ 名。可以用 ${handles.join('、')}`);
      },
      acceptsDelivery: (id) => plugins.get(id)?.stored.receives ?? get(id) !== undefined,
      canReceive: (id) => plugins.has(id) ? registered.get(id)?.receive !== undefined : get(id)?.enabled === true,
      receiver: (id) => registered.get(id)?.receive,
      isRegisteredSender: (sender) => registered.get(sender.id)?.sender === sender,
      ownerChannels: () => [...registered].filter(([, one]) => one.ownerChannel).map(([id]) => id),
      ownsSender: (plugin, id) => registered.get(id)?.plugin === plugin,
      register(plugin, { namespace, receive, needsHandling, ownerChannel, name, handle: declaredHandle, avatarPath: declaredAvatar, color, persona, icon, suggest }) {
        const owner = ctx.runtime.ownerOf(plugin);
        if (namespace !== undefined && !/^[\p{L}\p{N}._-]+$/u.test(namespace)) throw new Error('插件成员 namespace 需要使用字母、数字、点、下划线或连字符');
        const id = namespace === undefined ? owner.name : owner.name + ':' + namespace;
        if (registered.has(id) || id === OWNER_ID || find(id)) throw new Error(`成员编号已存在：${id}`);
        validateAppearance({ avatarPath: declaredAvatar, color });
        const handle = clean(declaredHandle);
        const previous = plugins.get(id)?.stored;
        checkHandle(previous?.override?.handle ?? handle, id);
        const ownerIcon = owner.icon;
        const ownerFileIcon = ownerIcon && isAbsolute(ownerIcon) && !ownerIcon.startsWith('/clients/') && existsSync(ownerIcon) ? ownerIcon : undefined;
        const ownerStaticAvatar = ownerIcon && ownerIcon.startsWith('/clients/') ? ownerIcon : undefined;
        const ownerNamedIcon = ownerIcon && !ownerFileIcon && !ownerStaticAvatar ? ownerIcon : undefined;
        const avatarPath = declaredAvatar ?? (!icon ? (ownerFileIcon ? saveIcon(ownerFileIcon) : ownerStaticAvatar) : undefined);
        const resolvedIcon = icon ?? (!avatarPath ? ownerNamedIcon : undefined);
        const identity: Identity = {
          name: name.trim(), handle, ...(color !== undefined && { color }), ...(avatarPath && { avatarPath }),
          ...(persona === true && { persona }), ...(resolvedIcon && { icon: resolvedIcon }), ...(suggest === false && { suggest }),
          ...(needsHandling === true && { needsHandling }),
        };
        if (!identity.name || !handle) throw new Error('名字和 @ 名都不能为空');
        const sender = Object.freeze({ kind: 'member' as const, id });
        // Each registration gets a fresh callback, even if plugin code reuses the same function after reload.
        const active = { plugin, sender, receive: receive && ((input: PluginDelivery) => receive(input)), ...(ownerChannel === true ? { ownerChannel } : {}) };
        writePlugin({ id, identity, receives: receive !== undefined, override: previous?.override }, true);
        registered.set(id, active);
        plugin.effect(() => {
          registered.delete(id);
          const { profile } = plugins.get(id)!;
          profile.member = { ...profile.member, enabled: false };
          ctx.runtime.emit('members.changed', { id });
        });
        ctx.runtime.emit('members.changed', { id });
        // Only a channel declared as the owner's own may say the owner wrote a message.
        const checkOwner = (owner: unknown) => {
          if (owner === undefined) return;
          if (ownerChannel !== true) throw new HttpError(403, '只有声明为机主本人渠道的插件成员才能标记机主原话');
          if (owner !== true && (typeof owner !== 'object' || owner === null)) throw new HttpError(400, 'owner 需要是 true 或渠道核对过的事实');
        };
        const ownerSaid = (owner: OwnerWords | undefined, message: Message) => {
          if (!owner) return;
          const facts = owner === true ? {} : owner;
          ctx.runtime.emit('owner.said', {
            message, via: id, ...(message.replyTo ? { answered: message.replyTo } : {}),
            ...(typeof facts.binding === 'string' ? { binding: facts.binding } : {}),
            ...(typeof facts.event === 'string' ? { event: facts.event } : {}),
            ...(typeof facts.at === 'number' ? { at: facts.at } : {}),
          });
        };
        return Object.freeze<PluginMember>({
          id, sender,
          send({ topicId, content, targets, replyTo, thread, fromThread, visibility, attachments, parts, threadable, owner }) {
            checkOwner(owner);
            const sent = plugin.get('a2a').send({ topicId, from: sender, content, targets, replyTo, thread, fromThread, visibility, attachments, parts, threadable });
            ownerSaid(owner, sent.message);
            return sent;
          },
          delivered({ message, binding, rev }) {
            if (ownerChannel !== true) throw new HttpError(403, '只有声明为机主本人渠道的插件成员才能登记送达');
            if (typeof message !== 'string' || !message) throw new HttpError(400, '需要送达的消息编号');
            ctx.runtime.emit('owner.delivered', {
              via: id, message, at: Date.now(), ...(typeof binding === 'string' ? { binding } : {}), ...(typeof rev === 'number' ? { rev } : {}),
            });
          },
          reply({ credential, content, targets, attachments, owner }) {
            checkOwner(owner);
            const message = plugin.get('a2a').replyToDelivery(sender, credential, content, targets, attachments);
            ownerSaid(owner, message);
            return message;
          },
        });
      },
      save(input) {
        const prepared = prepareSave(input);
        if (prepared.kind === 'plugin') {
          if (isDeepStrictEqual(prepared.provided.stored.override ?? {}, prepared.override)) {
            return prepared.provided.profile.member;
          }
          const member = writePlugin({ ...prepared.provided.stored, override: prepared.override });
          ctx.runtime.emit('members.changed', { id: member.id });
          return member;
        }
        const { existing, profile } = prepared;
        if (existing && isDeepStrictEqual(existing.member, profile.member) && existing.picture?.png === profile.picture?.png) {
          return existing.member;
        }
        write(existing ? profiles.map((p) => p === existing ? profile : p) : [...profiles, profile]);
        ctx.runtime.emit('members.changed', {
          id: profile.member.id,
          ...(existing ? { previousKey: existing.member.key ?? '' } : {}),
        });
        return profile.member;
      },
      remove(id) {
        if (plugins.has(id)) throw new HttpError(409, '插件成员由插件管理');
        write(profiles.filter(({ member }) => member.id !== id));
        ctx.runtime.emit('members.changed', { id, removed: true });
      },
    };
    ctx.hook('address.labels', ({ addresses }) => {
      const labels: Record<string, string> = Object.create(null);
      for (const href of addresses) {
        const match = /^member[-/]([^/?]+)$/.exec(href);
        if (!match) continue;
        const member = get(match[1]!);
        if (member?.name) labels[href] = member.name;
      }
      return labels;
    });
    ctx.provide('members', service);

    const entry = ctx.get('entry');
    ctx.effect(entry.group('members', '成员、适配器、宿主所属人的 @ 名、人设和共同规则'));
    const memberId = { type: 'string', member: true } as const;
    const memberLabel = (id: string) => {
      const member = service.get(id);
      return member ? `${member.name}（@${member.handle}）` : id;
    };
    type MemberRow = Member & { canReceive: boolean; busy?: boolean; quota?: QuotaSummary };
    ctx.effect(entry.op({
      name: 'members.list', workload: 'local', about: '列出成员的 @ 名、名字、适配器和启用状态。includeQuota 时一并返回忙闲和现有额度快照。',
      input: object({ includeQuota: { type: 'boolean', description: '一并返回忙闲和额度摘要，默认否' } }),
      output: array(memberOutput), sdk: true,
      http: ['GET', '/api/members'], agent: true,
      async run({ includeQuota = false }: { includeQuota?: boolean }): Promise<MemberRow[]> {
        const list: MemberRow[] = service.list().map((member) => ({ ...member, canReceive: service.canReceive(member.id) }));
        if (!includeQuota) return list;
        const instances = ctx.runtime.has('instances') ? ctx.runtime.get('instances') : undefined;
        const busy = new Set<string>(instances ? instances.list().filter((instance) => instance.busy).map((instance) => instance.memberId) : []);
        const quota: Record<string, QuotaSummary> = {};
        const contributions = await ctx.runtime.serial('member.quota', { memberIds: list.map((member) => member.id) });
        for (const contribution of contributions) Object.assign(quota, contribution);
        return list.map((member) => ({
          ...member,
          busy: busy.has(member.id),
          quota: quota[member.id] ?? { status: 'unknown', windows: [] },
        }));
      },
      text: (list: MemberRow[]) => list.map((m) => {
        const base = `@${m.handle}（${m.name}）${m.adapter ? '· ' + m.adapter : ''}${m.enabled ? '' : ' · 已停用'}`;
        if (m.quota === undefined) return base;
        const windows = m.quota.windows.length
          ? ' · ' + m.quota.windows.map((window) => `${window.label} ${window.usedPercent ?? '?'}%`).join('、')
          : ' · 额度未知';
        return `${base} · ${m.busy ? '忙' : '闲'}${windows}`;
      }).join('\n'),
    }));
    ctx.effect(entry.op({
      name: 'members.save', about: '添加成员，或指定 id 增量修改已有成员的设置（省略的字段保留原值；可选字段传 null 清空；无变更则直接返回原记录）。',
      input: {
        ...object({
          id: { ...memberId, description: '要修改的成员，新增时省略' },
          name: { type: 'string', description: '成员的显示名（新增时必填；修改时省略保留原值）' },
          handle: { type: 'string', description: '成员用来接收 @ 点名的别名（修改时省略保留原值）' },
          adapter: { type: 'string', description: '所用适配器的名字（新增时必填；修改时省略保留原值）' },
          options: { type: 'object', description: '适配器的选项' },
          env: { type: ['object', 'null'], description: '成员专属环境变量模板，支持 ${name} 引用系统可见配置或宿主环境变量；null 清除，省略保留原值' },
          key: { type: ['string', 'null'], description: '所选 API 密钥或客户端账号的编号；null 或留空清除，省略保留原值' },
          color: { ...color, type: ['string', 'object', 'null'], description: '成员的主题色（primary）或固定文字颜色；null 清除，省略保留原值' },
          avatarPath: { ...avatarPath, type: ['string', 'null'], description: '成员头像在本地控制台的资源路径；null 清除，省略保留原值' },
          avatarPng: avatarPngInput,
          enabled: { ...enabled, description: '是否启用' },
        }),
        anyOf: [{ required: ['id'] }, { required: ['name', 'adapter'] }],
      },
      http: ['POST', '/api/members'], agent: 'approve', loosen: 'owner', maxBody: avatarBodyLimit,
      validate: (args) => { prepareSave({ ...args, env: args.env as Record<string, string> | null | undefined } as MemberEdit); },
      // What was approved is a change to the member as it was then: `options` is replaced as a whole, so a member
      // changed since then is not overwritten with the old baseline.
      bind: ({ id }) => {
        const current = id ? service.get(id) : undefined;
        return current ? 'member:' + createHash('sha256').update(JSON.stringify(current)).digest('hex').slice(0, 24) : undefined;
      },
      approval: ({ id, name, handle, adapter, enabled, options, env, key }) => {
        // The fields this call changes, with their values; environment and keys only say that they change.
        const changes = [
          ...(adapter ? [`适配器 ${adapter}`] : []),
          ...(name && id ? [`名字 ${name}`] : []),
          ...(handle ? [`@ 名 ${handle}`] : []),
          ...(options ? Object.entries(options).map(([field, value]) => `options.${field}=${JSON.stringify(value)}`) : []),
          ...(env !== undefined ? ['环境变量已改'] : []),
          ...(key !== undefined ? ['密钥或账号已改'] : []),
          ...(enabled !== undefined ? [enabled ? '启用成员' : '停用成员'] : []),
        ];
        return { title: id ? '修改成员设置' : '添加成员', target: id ? memberLabel(id) : name, ...(changes.length ? { impact: changes.join('，') } : {}) };
      },
      run: (args) => service.save({ ...args, env: args.env as Record<string, string> | null | undefined } as MemberEdit),
    }));
    ctx.effect(entry.route('GET', '/api/members/:id/avatar/:file', ({ params, res }) => {
      const id = params.id!;
      const picture = (plugins.get(id)?.profile ?? find(id))?.picture;
      return sendPicture(res, picture && picture.file === params.file ? picture.bytes : undefined);
    }));
    ctx.effect(entry.files('/member-icons/', iconsDir, { userContent: true }));
    ctx.effect(entry.op({
      name: 'members.remove', about: '移除一个成员并停止它正在跑的回合。',
      input: object({ id: memberId }, ['id']),
      http: ['DELETE', '/api/members/:id'], agent: 'approve', loosen: 'owner',
      approval: ({ id }) => ({
        title: '移除成员', target: memberLabel(id),
        risk: '该成员将无法继续参与主题，正在运行的回合会停止',
      }),
      run: ({ id }) => service.remove(id),
    }));
    ctx.effect(entry.op({
      name: 'members.owner', about: '查看宿主所属人的名字、@ 名和头像。',
      output: ownerOutput, sdk: true,
      http: ['GET', '/api/owner'], agent: true, run: () => service.owner(),
    }));
    ctx.effect(entry.op({
      name: 'members.owner_set', about: '设置自己的名字、@ 名或头像（省略的字段保留原值，无变更不写入）。',
      input: object({ name, handle, avatarPng: avatarPngInput }),
      http: ['PUT', '/api/owner'],
      maxBody: avatarBodyLimit,
      run: (args) => service.setOwner(args),
    }));
    ctx.effect(entry.route('GET', '/api/owner/avatar/:file', ({ params, res }) => sendPicture(res, service.ownerPicture(params.file!))));
    },
  };
}
