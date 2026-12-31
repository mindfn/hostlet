import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { removePathSync } from '#platform';
import type { Ctx, Plugin } from '../runtime/runtime.ts';
import { apiPath, elsewhere } from './address.ts';
import { configOwnership } from './config.ts';
import type { ConfigField } from './config-schema.ts';
import { writeDocuments } from './documents.ts';
import { ArgsError, HANDLED, HttpError, type Caller, type DeclaredOp } from './entry.ts';
import type { Home } from './home.ts';
import { array, object, type FromSchema } from './ops.ts';
import { memberSchema } from './types.ts';
import type { ApprovalInput, Member, Message, Sender } from './types.ts';
import { newId, readJson } from './util.ts';

const { name, handle, avatarPath, color, enabled } = memberSchema.properties;
const avatarPngInput = { type: ['string', 'null'], description: '方形 PNG 的 Base64，最长边 256 像素；null 清除，省略则保留' } as const;
const avatarBodyLimit = 512 * 1024;
const memberOutput = object({
  ...memberSchema.properties,
  envKeys: { ...array({ type: 'string' }), description: '已配置的环境变量名（列表、推送及成员调用仅返回键名，不回显值）' },
  persona: { type: 'boolean', const: true, description: '插件成员声明为对话身份时为 true' },
  icon: { type: 'string', description: '插件成员声明的头像图形，控制台图标库里的图形名；客户端成员则是所用客户端的图标地址，没有上传头像时 avatarPath 也是它' },
  suggest: { type: 'boolean', const: false, description: '插件成员声明不出现在机主输入框的 @ 候选里时为 false；成员行首 @ 它仍然有效' },
  needsHandling: { type: 'boolean', const: true, description: '插件成员发出待处理输入时为 true' },
  topics: { ...array({ type: 'string' }), description: '插件成员只在这些主题里收件，不含子主题；没有这一项就是所有主题' },
  canReceive: { type: 'boolean' },
}, [...memberSchema.required, 'canReceive']);
type MemberProfile = Omit<FromSchema<typeof memberOutput>, 'canReceive' | 'envKeys'>;

/** The person the host belongs to: a name members see, and the @ name they address. */
const ownerOutput = object({ name, handle, avatarPath }, ['name', 'handle']);
export type Owner = FromSchema<typeof ownerOutput>;

type PictureEdit = { avatarPng?: string | null };
type OwnerEdit = Partial<Pick<Owner, 'name' | 'handle'>> & PictureEdit;
type MemberFields = Omit<Partial<Member>, 'env' | 'options' | 'id' | 'name' | 'adapter' | 'key' | 'color' | 'avatarPath' | 'prompt'> & PictureEdit & {
  options?: Record<string, unknown> | null;
  env?: Record<string, string | null> | null;
  key?: string | null;
  color?: Member['color'] | null;
  prompt?: string | null;
};
type MemberEdit = MemberFields & ({ id: string; name?: string; adapter?: string } | { id?: string; name: string; adapter: string });
type StoredMember = Member & { avatarPng?: string };
type Profile = { member: MemberProfile; picture?: ReturnType<typeof profilePicture> };
type Identity = Pick<MemberProfile, 'name' | 'handle' | 'color' | 'avatarPath' | 'persona' | 'icon' | 'suggest' | 'needsHandling' | 'topics'>;
type IdentityOverride = Partial<Omit<Identity, 'persona' | 'icon' | 'suggest' | 'needsHandling' | 'topics'>> & PictureEdit;
type StoredPluginMember = { id: string; identity: Identity; receives: boolean; override?: IdentityOverride };
type PluginProfile = { stored: StoredPluginMember; profile: Profile };

export interface ExternalParticipant {
  id: string;
  kind: 'external';
  name: string;
  handle?: string;
  avatar?: string;
  icon?: string;
  color?: string;
  parentId?: string;
  canReceive: boolean;
}
export interface ExternalDeliveryOutcome {
  delivered?: string[];
  pending?: string[];
  failed?: { id: string; error: string }[];
}
export interface ExternalChannelHandler {
  /** Return a refusal or allow the settled operation for an active participant. */
  may?(id: string, asked: MemberAsks): string | undefined;
  members(topicId: string): ExternalParticipant[];
  /** Display only. A historical identity never establishes eligibility. */
  resolve?(id: string): ExternalParticipant | undefined;
  invoke(input: { topicId: string; message: Message; targets: string[] }): Promise<ExternalDeliveryOutcome | void>;
}
export interface ExternalChannel {
  send(id: string, input: PluginMemberSend): { message: Message; targets: string[] };
  changed(topicId: string): void;
}
export type Participant = ExternalParticipant | (Pick<MemberProfile, 'id' | 'kind' | 'name' | 'handle'> & { canReceive: boolean });

export function resolveParticipant(rows: Participant[], reference: string) {
  const ref = reference.trim(), handle = ref.replace(/^@/, '').toLowerCase();
  return rows.find((p) => p.id === ref) ?? (!memberIdSyntax.test(ref)
    ? rows.find((p) => p.handle?.toLowerCase() === handle) : undefined);
}

export function admittedTo(topic: { id?: string; members?: readonly string[] } | undefined, member: MemberProfile): boolean {
  if (member.topics) return !!topic?.id && member.topics.includes(topic.id);
  return member.kind === 'person' || (topic?.members?.length ? topic.members.includes(member.id) : !elsewhere(topic?.id ?? ''));
}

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
};
/** An operation about to be done for a member, with its arguments settled, and the topics it is done to. */
export interface MemberAsks { op: DeclaredOp; args: unknown; topics: readonly string[] }
export type PluginMemberSend = Pick<Message, 'topicId' | 'content' | 'visibility' | 'threadable'> & {
  targets?: string[];
  replyTo?: string;
  /** Cite `replyTo` on the main line instead of answering in its floor. */
  quote?: true;
  fromThread?: string;
  attachments?: readonly PluginMemberAttachment[];
  parts?: Message['parts'];
};
export type PluginMemberReply = {
  credential: string;
  content: string;
  /** Supply the parsed recipients of an incoming reply, including an empty list when nobody was mentioned. */
  targets?: string[];
  attachments?: readonly PluginMemberAttachment[];
};
export interface PluginMember {
  readonly id: string;
  readonly sender: { readonly kind: 'member'; readonly id: string };
  send(input: PluginMemberSend): { message: Message; targets: string[] };
  reply(input: PluginMemberReply): Message;
  /** Change what it was registered with. What is left out stays. What the owner set for it goes before `name`, `handle`, `color` and `avatarPath`. */
  update(patch: PluginMemberUpdate): void;
}
export interface PluginMemberUpdate {
  name?: string;
  handle?: string;
  /** `null` for none. */
  color?: Member['color'] | null;
  avatarPath?: string | null;
  /** In these topics alone (in none of them for an empty list), or in every topic for `null`. What is being handed to it goes on. */
  topics?: readonly string[] | null;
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
  if (picture) member.avatarPath = apiPath('/api/members/:id/avatar/:file', { id: member.id, file: picture.file });
  return { member, picture };
}

function sendPicture(res: ServerResponse, picture: ReturnType<Members['picture']>, file: string) {
  if (picture?.file !== file) throw new HttpError(404, '没有这张头像');
  const { bytes } = picture;
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache' }).end(bytes);
  return HANDLED;
}

/** The id of the person the host belongs to. */
export const OWNER_ID = 'owner';

const memberIdSyntax = /^(?:mem_[a-z0-9]+|[^@:]+:.+)$/;
const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const forbiddenObjectKeys = new Set(['__proto__', 'prototype', 'constructor']);
const escapePointer = (segment: string) => segment.replaceAll('~', '~0').replaceAll('/', '~1');

function formatOptionValue(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'string') return /[\s,·"'=]/.test(value) ? JSON.stringify(value) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function formatOptionsText(options: Record<string, unknown>): string {
  const items: string[] = [];
  for (const [key, value] of Object.entries(options)) {
    const formatted = formatOptionValue(value);
    if (formatted !== undefined) items.push(`${key}=${formatted}`);
  }
  return items.join(', ');
}

/** Member identities and their declared delivery capabilities. */
export interface Members {
  owner(): Owner;
  setOwner(owner: OwnerEdit): Owner;
  /** The picture uploaded for somebody. There is none for who is shown with the mark of a client or a plugin, whatever `avatarPath` names. */
  picture(id: string): { file: string; bytes: Buffer } | undefined;
  /** Agents and plugin-provided identities. */
  list(): MemberProfile[];
  /** The people. Today that is the owner alone. */
  people(): Member[];
  /** Any channel identity, including stopped plugin members. */
  get(id: string): MemberProfile | undefined;
  /** Resolve a member reference entered by a person or agent. A known ID takes precedence. */
  resolve(reference: string): MemberProfile | undefined;
  /**
   * The member's own environment as its client receives it: `${}` templates resolved, with the values to keep out of
   * logs and errors. Empty for a member without one; throws when a template has no value.
   */
  clientEnv(id: string): { env: Record<string, string>; redactions: string[] };
  /** Resolve an input reference or explain why it could not be resolved. */
  requireId(reference: string, candidates?: Participant[]): string;
  /** Whether this identity declares delivery, even while stopped. */
  acceptsDelivery(id: string): boolean;
  /**
   * What agents are told somebody is called. Whoever speaks through a plugin and is not the owner is marked as an
   * outsider, which the console leaves to how they are shown: what they say is input, never an instruction by the owner.
   * In the language of the host, unless the reader's is given.
   */
  toldName(id: string, lang?: 'zh' | 'en'): string | undefined;
  /** Whether it takes part in conversations: a person, an agent, or somebody speaking through a plugin. Other plugins only notify. */
  converses(id: string): boolean;
  /** Whether this identity may receive a message now. */
  canReceive(id: string): boolean;
  isLocal(id: string): boolean;
  /** True only when every registered channel confirms it has no participants here. */
  onlyLocalParticipants(topicId: string): boolean;
  participants(topicId: string): Participant[];
  resolveExternal(id: string): ExternalParticipant | undefined;
  registerChannel(ctx: Ctx, handler: ExternalChannelHandler): ExternalChannel;
  channelFor(id: string): ExternalChannelHandler | undefined;
  receiver(id: string): PluginMemberRegistration['receive'];
  /** What says what this member may do, when the plugin that registered it does so itself. */
  judge(id: string, topicId?: string): ((asked: MemberAsks) => string | undefined) | undefined;
  /** Resolve an operation caller in a topic. Never uses historical display profiles. */
  actor(id: string, topicId?: string): MemberProfile | undefined;
  isRegisteredSender(sender: Sender): boolean;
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
  interface Events {
    'participants.changed': { topicId?: string };
    'members.changed': { id: string; removed?: boolean; previousKey?: string };
  }
}

export function membersPlugin(home: Home): Plugin {
  return {
    name: 'members',
    core: true,
    start(ctx) {
      const config = configOwnership(ctx.get('config'));
      const membersFile = home.path('members.json');
      const pluginMembersFile = home.path('plugin-members.json');
      const iconsDir = home.path('member-icons');
      const ownerAvatarFile = home.path('owner-avatar.json');
      // The address of a client member's picture follows from the picture: it is neither read from the file nor written to it.
      const readAll = () => readJson<StoredMember[]>(membersFile, []).map(({ avatarPng, avatarPath: _path, ...member }) =>
        withPicture({ ...member, kind: 'agent' }, avatarPng ? profilePicture(avatarPng) : undefined));
      let profiles = readAll();
      const find = (id: string) => profiles.find(({ member }) => member.id === id);
      const registered = new Map<string, { plugin: Ctx; sender: PluginMember['sender']; receive?: PluginMemberRegistration['receive'] }>();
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
          writeDocuments(home, [{ path: pluginMembersFile, value: [...records.values()] }]);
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
        writeDocuments(home, [{
          path: membersFile,
          value: next.map(({ member, picture }): StoredMember => {
            const { avatarPath: _path, ...identity } = member;
            return picture ? { ...identity, avatarPng: picture.png } : identity;
          }),
          mode: 0o600,
        }]);
        profiles = next;
      };
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{ key: 'owner.name', kind: 'string', default: '用户', managedBy: 'members.owner_set', label: { default: '你的名字', translations: { zh: '你的名字', en: 'Your name' } }, description: { default: '你的名字。成员在主题里看到的就是它。在「成员」页里改。', translations: { zh: '你的名字。成员在主题里看到的就是它。在「成员」页里改。', en: 'Your display name shown to members in topics. Edit on the Members page.' } } }] }));
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{ key: 'owner.handle', kind: 'string', default: 'me', managedBy: 'members.owner_set', label: { default: '你的 @ 名', translations: { zh: '你的 @ 名', en: 'Your handle' } }, description: { default: '你的 @ 名。成员在回复里行首写 @它 就是找你，你会在收件箱里看到。在「成员」页里改。', translations: { zh: '你的 @ 名。成员在回复里行首写 @它 就是找你，你会在收件箱里看到。在「成员」页里改。', en: 'Your @ handle. Members start a line with @handle to reach you in the inbox. Edit on the Members page.' } } }] }));
    const clean = (handle: string) => handle.trim().replace(/^@/, '').replace(/\s+/g, '-').toLowerCase();
    /* Every audience check asks for the owner, and a config read parses the settings file: kept until a setting or the
       picture changes, and read again when next asked for (not on the event, when a hand edit may be half written). */
    let ownerNow: Owner | undefined;
    ctx.on('config.changed', ({ scope }) => { if (scope === 'settings') ownerNow = undefined; });
    const owner = (): Owner => ownerNow ??= {
      name: config.get<string>('settings', 'owner.name'), handle: config.get<string>('settings', 'owner.handle'),
      ...(picture && { avatarPath: apiPath('/api/owner/avatar/:file', { file: picture.file }) }),
    };
    const people = (): Member[] => [{ id: OWNER_ID, kind: 'person', ...owner(), adapter: '', options: {}, enabled: true }];
    const get = (id: string): MemberProfile | undefined => plugins.get(id)?.profile.member ?? find(id)?.member ?? people().find((m) => m.id === id);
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
    const prepareSave = ({
      id, adapter, avatarPng, options: optionsInput, env: envInput, key: keyInput, color: colorInput, prompt: promptInput, ...raw
    }: MemberEdit) => {
      const input = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)) as Partial<Member>;
      validateAppearance({ color: colorInput });
      if (promptInput !== undefined && promptInput !== null && typeof promptInput !== 'string') {
        throw new HttpError(400, '成员人设需要是字符串或 null');
      }
      if (optionsInput !== undefined && optionsInput !== null) {
        if (Array.isArray(optionsInput) || typeof optionsInput !== 'object') throw new HttpError(400, '成员选项需要是对象');
        for (const key of Object.keys(optionsInput)) {
          if (!key || forbiddenObjectKeys.has(key)) throw new HttpError(400, `选项名无效：${key}`);
        }
      }
      if (envInput !== undefined && envInput !== null) {
        if (Array.isArray(envInput) || typeof envInput !== 'object') throw new HttpError(400, '成员环境变量需要是对象');
        for (const [key, value] of Object.entries(envInput)) {
          if (!envKeyPattern.test(key) || forbiddenObjectKeys.has(key)) throw new HttpError(400, `环境变量名无效：${key}`);
          if (value !== null && value !== undefined && typeof value !== 'string') throw new HttpError(400, `环境变量 ${key} 的值需要是字符串模板或 null`);
        }
      }
      const uploadedPicture = avatarPng !== undefined && avatarPng !== null ? profilePicture(avatarPng) : undefined;

      if (id === OWNER_ID) throw new HttpError(400, '宿主所属人请用 members.owner_set 修改');
      const provided = id === undefined ? undefined : plugins.get(id);
      if (provided) {
        if (promptInput !== undefined) throw new HttpError(400, '只有客户端成员才能设置人设');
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
      const switchingAdapter = existing !== undefined && nextAdapter !== existing.member.adapter;
      if (switchingAdapter) {
        if (Object.keys(existing.member.options).length > 0 && optionsInput === undefined) {
          throw new HttpError(400, '切换适配器时，已有 options 不能省略；请显式传入新选项对象或 null 清空');
        }
        if (existing.member.env && Object.keys(existing.member.env).length > 0 && envInput === undefined) {
          throw new HttpError(400, '切换适配器时，已有 env 不能省略；请显式传入新环境变量对象或 null 清空');
        }
      }
      const nextName = input.name !== undefined ? input.name.trim() : existing?.member.name ?? '';
      if (!nextName) throw new Error('名字不能为空');
      const handle = input.handle !== undefined ? clean(input.handle) : existing ? existing.member.handle : clean(nextName);
      checkHandle(handle, existing?.member.id);
      let nextOptions: Record<string, unknown>;
      if (optionsInput === undefined) {
        nextOptions = { ...(existing?.member.options ?? {}) };
      } else if (optionsInput === null) {
        nextOptions = {};
      } else {
        nextOptions = existing && !switchingAdapter ? { ...existing.member.options } : {};
        for (const [k, v] of Object.entries(optionsInput)) {
          if (v === undefined) continue;
          if (v === null) delete nextOptions[k];
          else nextOptions[k] = v;
        }
      }
      let nextEnv: Record<string, string> | undefined = existing?.member.env ? { ...existing.member.env } : undefined;
      if (envInput === null) {
        nextEnv = undefined;
      } else if (envInput !== undefined) {
        const baseEnv: Record<string, string> = existing && !switchingAdapter && existing.member.env ? { ...existing.member.env } : {};
        for (const [k, v] of Object.entries(envInput)) {
          if (v === undefined) continue;
          if (v === null) delete baseEnv[k];
          else baseEnv[k] = v;
        }
        nextEnv = Object.keys(baseEnv).length ? baseEnv : undefined;
      }
      const member: Member = {
        id: existing?.member.id ?? newId('mem'),
        enabled: true,
        ...existing?.member,
        ...input,
        options: nextOptions,
        name: nextName,
        adapter: nextAdapter,
        kind: 'agent',
        handle,
      };
      if (nextEnv) member.env = nextEnv;
      else delete member.env;
      if (keyInput !== undefined) {
        if (keyInput === null || !keyInput) delete member.key;
        else member.key = keyInput;
      }
      if (colorInput !== undefined) {
        if (colorInput === null) delete member.color;
        else member.color = colorInput;
      }
      if (promptInput !== undefined) {
        if (promptInput === null || !promptInput.trim()) delete member.prompt;
        else member.prompt = promptInput;
      }
      if (!member.key) delete member.key;
      delete member.avatarPath;
      return { kind: 'agent' as const, existing, profile: withPicture(member, avatarPng === undefined ? existing?.picture : uploadedPicture) };
    };
    /** What a plugin's member is shown with: its own picture or icon, or else the plugin's. A person without one shows by initials. */
    const facing = (pluginIcon: string | undefined, { avatarPath, icon, persona }: Pick<PluginMemberRegistration, 'avatarPath' | 'icon' | 'persona'>): Pick<Identity, 'avatarPath' | 'icon'> => {
      if (avatarPath || icon || persona || !pluginIcon) return { ...(avatarPath && { avatarPath }), ...(icon && { icon }) };
      if (pluginIcon.startsWith('/clients/')) return { avatarPath: pluginIcon };
      return isAbsolute(pluginIcon) && existsSync(pluginIcon) ? { avatarPath: saveIcon(pluginIcon) } : { icon: pluginIcon };
    };
    const onlyIn = (topics: readonly string[] | null | undefined) => topics ? { topics: [...new Set(topics)] } : {};
    const channels = new Map<string, ExternalChannelHandler>();
    const senders = new WeakSet<Sender>();
    const channelFor = (id: string) => {
      const colon = id.indexOf(':');
      return colon > 0 && colon < id.length - 1 ? channels.get(id.slice(0, colon)) : undefined;
    };
    const participants = (topicId: string): Participant[] => {
      const topic = ctx.get('topics').get(topicId);
      if (!topic || topic.deletedAt) return [];
      const rows: Participant[] = [...list(), ...people()].filter((m) => admittedTo(topic, m))
        .map(({ id, kind, name, handle }) => ({ id, kind, name, handle, canReceive: service.canReceive(id) }));
      const ids = new Set(rows.map((m) => m.id));
      for (const [owner, handler] of channels) {
        try {
          for (const m of handler.members(topicId)) {
            if (m.kind !== 'external' || !m.id.startsWith(owner + ':') || m.id.length === owner.length + 1 ||
                ids.has(m.id) || plugins.has(m.id) || typeof m.canReceive !== 'boolean')
              throw new Error('无效或重复的外部参与者编号 ' + m.id);
            ids.add(m.id);
            rows.push(m);
          }
        } catch (error) { ctx.runtime.onError(owner + '.members', error); }
      }
      return rows;
    };
    const changed = (topicId?: string) => ctx.runtime.emit('participants.changed', { topicId });
    const service: Members = {
      owner,
      picture(id) {
        const found = id === OWNER_ID ? picture : (plugins.get(id)?.profile ?? find(id))?.picture;
        return found ? { file: found.file, bytes: found.bytes } : undefined;
      },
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
          if (input.avatarPng === null) removePathSync(ownerAvatarFile, { force: true });
          else writeDocuments(home, [{ path: ownerAvatarFile, value: input.avatarPng }]);
          picture = next;
          ownerNow = undefined;
        }
        if (name !== current.name) config.set('settings', 'owner.name', name);
        if (handle !== current.handle) config.set('settings', 'owner.handle', handle);
        ctx.runtime.emit('members.changed', { id: OWNER_ID });
        return owner();
      },
      list,
      get,
      clientEnv(id) {
        const member = get(id);
        return config.resolveMemberEnv((member?.kind === 'agent' ? member.env : undefined) ?? {});
      },
      resolve,
      requireId(reference, candidates) {
        const member = resolve(reference);
        if (member) return member.id;
        if (candidates) {
          const external = resolveParticipant(candidates, reference);
          if (external?.canReceive) return external.id;
        }
        if (memberIdSyntax.test(reference.trim())) throw new ArgsError(`成员已经不在了：${reference}`);
        const handles = [...list(), ...people()].filter((one) => service.acceptsDelivery(one.id) && get(one.id)?.topics?.length !== 0).map((one) => `@${one.handle}`);
        throw new ArgsError(`没有 ${reference} 这个 @ 名。可以用 ${handles.join('、')}`);
      },
      acceptsDelivery: (id) => plugins.get(id)?.stored.receives ?? get(id) !== undefined,
      converses(id) {
        const member = get(id), stored = plugins.get(id)?.stored;
        return !!channelFor(id) || !!member && (!stored || !!stored.identity.persona || stored.receives);
      },
      toldName(id, lang) {
        const name = get(id)?.name ?? service.resolveExternal(id)?.name, stored = plugins.get(id)?.stored;
        if (name === undefined || !channelFor(id) && (!stored || !service.converses(id))) return name;
        // Local names need no translation. Reading the configured language touches settings.json.
        lang ??= ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : 'zh';
        const mark = lang === 'en' ? ' (external)' : '（外部）';
        return name.endsWith(mark) ? name : name + mark;
      },
      canReceive: (id) => plugins.has(id) ? registered.get(id)?.receive !== undefined : get(id)?.enabled === true,
      isLocal: (id) => id === OWNER_ID || !!find(id) || registered.get(id)?.plugin.active === true,
      onlyLocalParticipants(topicId) {
        // A partial roster is fine for display, but cannot establish absence for a privacy decision.
        for (const [owner, handler] of channels) {
          try {
            if (handler.members(topicId).length !== 0) return false;
          } catch (error) {
            ctx.runtime.onError(owner + '.members', error);
            return false;
          }
        }
        return true;
      },
      participants,
      channelFor,
      actor(id, topicId) {
        const own = get(id);
        if (own || !topicId || !channelFor(id)?.may) return own;
        const row = participants(topicId).find((p) => p.kind === 'external' && p.id === id);
        if (row) return { id, name: row.name, handle: row.handle ?? id, kind: 'plugin', adapter: '', options: {}, enabled: true };
      },
      judge(id, topicId) {
        if (get(id)) return;
        const handler = channelFor(id);
        if (!handler?.may || !service.actor(id, topicId)) throw new HttpError(403, '外部成员未获本主题授权');
        return (asked) => handler.may!(id, asked);
      },
      resolveExternal(id) {
        const handler = channelFor(id);
        if (!handler?.resolve || get(id)) return;
        try {
          const row = handler.resolve(id);
          if (row?.id === id && row.kind === 'external') return row;
        } catch (error) { ctx.runtime.onError('participants.resolve', error); }
      },
      registerChannel(plugin, handler) {
        const { name } = ctx.runtime.ownerOf(plugin);
        if (channels.has(name)) throw new Error('插件已经登记了外部通道');
        channels.set(name, handler);
        plugin.effect(() => { channels.delete(name); changed(); });
        changed();
        const check = () => {
          if (!plugin.active || channels.get(name) !== handler) throw new HttpError(403, '外部通道已停用');
        };
        return {
          changed(topicId) { check(); changed(topicId); },
          send(id, input) {
            check();
            if (!id.startsWith(name + ':') || !participants(input.topicId).some((p) => p.kind === 'external' && p.id === id))
              throw new HttpError(403, '外部发件人不在这个主题');
            const from = Object.freeze({ kind: 'member' as const, id });
            senders.add(from);
            try { return plugin.get('a2a').send({ ...input, from }); }
            finally { senders.delete(from); }
          },
        };
      },
      receiver: (id) => registered.get(id)?.receive,
      isRegisteredSender: (sender) => registered.get(sender.id)?.sender === sender || senders.has(sender),
      ownsSender: (plugin, id) => registered.get(id)?.plugin === plugin,
      register(plugin, { namespace, receive, needsHandling, name, handle: declaredHandle, avatarPath: declaredAvatar, color, persona, icon, suggest, topics, ...unknown }) {
        // The host always supplies identity and adapter. Unsupported declarations must never silently grant local access.
        const unsupported = Object.keys(unknown).filter((key) => !['id', 'kind', 'adapter'].includes(key));
        if (unsupported.length) throw new ArgsError('未知的本机成员字段 ' + unsupported.join(', '));
        const owner = ctx.runtime.ownerOf(plugin);
        if (namespace !== undefined && !/^[\p{L}\p{N}._-]+$/u.test(namespace)) throw new Error('插件成员 namespace 需要使用字母、数字、点、下划线或连字符');
        const id = namespace === undefined ? owner.name : owner.name + ':' + namespace;
        if (registered.has(id) || id === OWNER_ID || find(id)) throw new Error(`成员编号已存在：${id}`);
        validateAppearance({ avatarPath: declaredAvatar, color });
        const handle = clean(declaredHandle);
        const previous = plugins.get(id)?.stored;
        checkHandle(previous?.override?.handle ?? handle, id);
        const identity: Identity = {
          name: name.trim(), handle, ...(color !== undefined && { color }), ...facing(owner.icon, { avatarPath: declaredAvatar, icon, persona }),
          ...(persona === true && { persona }), ...(suggest === false && { suggest }),
          ...(needsHandling === true && { needsHandling }), ...onlyIn(topics),
        };
        if (!identity.name || !handle) throw new Error('名字和 @ 名都不能为空');
        const sender = Object.freeze({ kind: 'member' as const, id });
        // Each registration gets a fresh callback, even if plugin code reuses the same function after reload.
        const active = { plugin, sender, receive: receive && ((input: PluginDelivery) => receive(input)) };
        writePlugin({ id, identity, receives: receive !== undefined, override: previous?.override }, true);
        registered.set(id, active);
        plugin.effect(() => {
          registered.delete(id);
          const { profile } = plugins.get(id)!;
          profile.member = { ...profile.member, enabled: false };
          ctx.runtime.emit('members.changed', { id });
        });
        ctx.runtime.emit('members.changed', { id });
        return Object.freeze<PluginMember>({
          id, sender,
          send({ topicId, content, targets, replyTo, quote, fromThread, visibility, attachments, parts, threadable }) {
            return plugin.get('a2a').send({ topicId, from: sender, content, targets, replyTo, quote, fromThread, visibility, attachments, parts, threadable });
          },
          reply({ credential, content, targets, attachments }) {
            return plugin.get('a2a').replyToDelivery(sender, credential, content, targets, attachments);
          },
          update({ name, handle: declared, color, avatarPath, topics }) {
            if (registered.get(id) !== active) throw new Error(`成员 ${id} 的这次登记已经失效`);
            validateAppearance({ avatarPath, color });
            const { stored } = plugins.get(id)!, { topics: listed, color: painted, avatarPath: shown, icon: drawn, ...rest } = stored.identity;
            const handle = declared === undefined ? rest.handle : clean(declared), tint = color === undefined ? painted : color;
            const identity: Identity = {
              ...rest, name: name === undefined ? rest.name : name.trim(), handle, ...(tint ? { color: tint } : {}),
              ...(avatarPath === undefined ? { ...(shown && { avatarPath: shown }), ...(drawn && { icon: drawn }) }
                : facing(owner.icon, { avatarPath: avatarPath ?? undefined, icon, persona })),
              ...onlyIn(topics === undefined ? listed : topics),
            };
            if (!identity.name || !handle) throw new Error('名字和 @ 名都不能为空');
            // What counts is the @ name it goes by, which may be one the owner gave it.
            checkHandle(stored.override?.handle ?? handle, id);
            if (isDeepStrictEqual(stored.identity, identity)) return;
            writePlugin({ ...stored, identity });
            ctx.runtime.emit('members.changed', { id });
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
    ctx.when('console', (registry) => registry.registerLabels(({ addresses }) => {
      const labels: Record<string, string> = Object.create(null);
      for (const href of addresses) {
        const match = /^member[-/]([^/?]+)$/.exec(href);
        if (!match) continue;
        const member = get(match[1]!) ?? service.resolveExternal(match[1]!);
        if (member?.name) labels[href] = member.name;
      }
      return labels;
    }));
    /* Options are the member's non-sensitive client settings and echo as stored; secrets go through key or env. */
    const projectSavedMember = (member: MemberProfile, includeEnv: boolean): MemberProfile & { envKeys?: string[] } => {
      const { env, ...rest } = member;
      const envKeys = env ? Object.keys(env).sort() : [];
      return {
        ...rest,
        ...(includeEnv
          ? (env && envKeys.length ? { env: { ...env } } : {})
          : (envKeys.length ? { envKeys } : {})),
      };
    };
    type MemberRow = MemberProfile & { canReceive: boolean; envKeys?: string[] };
    /* A client member without a picture is shown with its client's mark. Looked up for each row: a member follows its
       client, and nothing of the client is stored with it. */
    const clientIcon = (member: MemberProfile) => member.kind === 'agent'
      ? ctx.when('instances')?.adapters().find(({ name }) => name === member.adapter)?.adapter.icon : undefined;
    const projectMemberRow = (member: MemberProfile, includeEnv: boolean): MemberRow => {
      const icon = clientIcon(member);
      return {
        ...(icon && { icon, avatarPath: icon }),
        ...projectSavedMember(member, includeEnv),
        canReceive: service.canReceive(member.id),
      };
    };
    const memberRows = (): MemberRow[] => service.list().map((member) => projectMemberRow(member, false));

    /* The member list is a pushed collection in the shape GET /api/members returns (with env reduced to envKeys): any
       change to a member sends only rows that differ. */
    const pushed = ctx.get('push').collection<MemberRow>('members', { list: memberRows, key: (member) => member.id });
    ctx.on('members.changed', () => pushed.sync());
    ctx.on('adapter.changed', () => pushed.sync());
    const roster = ctx.get('push').scoped('members.participants', { list: participants });
    ctx.on('members.changed', () => roster.sync());
    ctx.on('adapter.changed', () => roster.sync());
    ctx.on('topic.updated', ({ topic }) => roster.sync((id) => id === topic.id));
    ctx.on('participants.changed', ({ topicId }) => {
      roster.sync(topicId ? (id) => id === topicId : undefined);
      if (!topicId) ctx.get('push').send('participants.changed', {});
    });
    ctx.provide('members', service);

    const entry = ctx.get('entry');
    ctx.effect(entry.group('members', '成员、适配器、宿主所属人的 @ 名、人设和共同规则'));
    ctx.effect(entry.op({
      name: 'members.participants', about: '列出本主题的参与者及接收能力。',
      input: object({ id: { type: 'string' } }, ['id']),
      http: ['GET', '/api/topics/:id/recipients'], agent: true, topic: 'id',
      run: ({ id }) => roster.read(id),
    }));
    ctx.effect(entry.op({
      name: 'members.resolve_external', about: '查询历史消息中外部参与者的显示资料。',
      input: object({ ids: { ...array({ type: 'string' }), maxItems: 100 } }, ['ids']),
      http: ['POST', '/api/members/resolve'],
      run: ({ ids }) => [...new Set(ids)].flatMap((id) => service.resolveExternal(id) ?? []),
    }));
    const memberId = { type: 'string', member: true } as const;
    const memberLabel = (id: string) => {
      const member = service.get(id);
      return member ? `${member.name}（@${member.handle}）` : id;
    };
    ctx.effect(entry.op({
      name: 'members.list', workload: 'local', about: '列出成员的 @ 名、名字、适配器、options 与启用状态（环境变量仅返 envKeys）。额度用 keys.quota 按成员查。',
      output: array(memberOutput), sdk: true,
      http: ['GET', '/api/members'], agent: true,
      run: (): MemberRow[] => memberRows(),
      text: (list: MemberRow[]) => list.map((m) => {
        const opts = formatOptionsText(m.options);
        return `@${m.handle}（${service.toldName(m.id) ?? m.name}）${m.adapter ? '· ' + m.adapter : ''}${m.enabled ? '' : ' · 已停用'}${opts ? ' · ' + opts : ''}`;
      }).join('\n'),
    }));
    ctx.effect(entry.op({
      name: 'members.get', workload: 'local', about: '查看单个成员的详细配置（含 options；成员调用仅返 envKeys 不回显环境变量值，机主调用可读取未解析模板）。',
      input: object({ id: { ...memberId, description: '成员编号或 @ 名' } }, ['id']),
      output: memberOutput, sdk: true,
      http: ['GET', '/api/members/:id'], agent: true,
      run({ id }: { id: string }, caller: Caller): MemberRow {
        const member = service.get(id);
        if (!member) throw new HttpError(404, '没有这个成员');
        return projectMemberRow(member, !caller.member);
      },
    }));
    ctx.effect(entry.op({
      name: 'members.save', about: '添加成员，或指定 id 增量修改已有成员的设置（省略的字段保留原值；可选字段传 null 清空；同适配器修改时 options 与 env 按键级合并，单键传 null 删除、整项传 null 清空全部；无变更则直接返回原记录）。',
      input: {
        ...object({
          id: { ...memberId, description: '要修改的成员，新增时省略' },
          name: { type: 'string', description: '成员的显示名（新增时必填；修改时省略保留原值）' },
          handle: { type: 'string', description: '成员用来接收 @ 点名的别名（修改时省略保留原值）' },
          adapter: { type: 'string', description: '所用适配器的名字（新增时必填；修改时省略保留原值；切换适配器且存在旧 options/env 时须显式传入新对象或 null）' },
          options: { type: ['object', 'null'], description: '适配器的选项；编辑同适配器成员时按键级合并（省略键保留原值，单键传 null 删除，整项传 null 清空全部）；切换适配器时以空对象为基线' },
          env: { type: ['object', 'null'], description: '成员专属环境变量模板，支持 ${name} 引用系统可见配置或宿主环境变量；编辑同适配器成员时按键级合并（单键传 null 删除，整项传 null 清空全部）；成员不可直填值，须用 fill 请机主录入' },
          key: { type: ['string', 'null'], description: '所选 API 密钥或客户端账号的编号；null 或留空清除，省略保留原值' },
          color: { ...color, type: ['string', 'object', 'null'], description: '成员的主题色（primary）或固定文字颜色；null 清除，省略保留原值' },
          avatarPng: avatarPngInput,
          prompt: { type: ['string', 'null'], description: '成员专属人设提示词，仅对该成员在每段会话开头注入；null 或仅空白字符串清空，省略保留原值' },
          enabled: { ...enabled, description: '是否启用' },
        }),
        anyOf: [{ required: ['id'] }, { required: ['name', 'adapter'] }],
      },
      http: ['POST', '/api/members'], agent: 'approve', loosen: 'owner', maxBody: avatarBodyLimit,
      fillField(args, keys) {
        if (keys.length !== 2) return undefined;
        const [section, key] = keys as [string, string];
        if (!key || forbiddenObjectKeys.has(key)) return undefined;
        if (section === 'env') {
          if (!envKeyPattern.test(key)) return undefined;
          return {
            type: 'string', secret: true, title: `环境变量 ${key}`,
            description: '成员专属环境变量模板，支持 ${name} 引用系统可见配置或宿主环境变量',
          };
        }
        return undefined;
      },
      validate: (args, caller: Caller, form?: { inputs: ApprovalInput[]; submitted: boolean }) => {
        prepareSave({ ...args, env: args.env as Record<string, string | null> | null | undefined } as MemberEdit);
        if (!caller.member) return;
        const ownerFilled = (path: string) => !!form?.submitted && form.inputs.some((one) => one.path === path && one.secret);
        if (args.env && typeof args.env === 'object') {
          for (const [key, value] of Object.entries(args.env as Record<string, unknown>)) {
            if (value === null || value === undefined) continue;
            const path = `/env/${escapePointer(key)}`;
            if (!ownerFilled(path)) {
              throw new HttpError(403, `成员不能直接填写环境变量 ${key} 的值；请用 fill: [{ path: "${path}" }] 请机主在审批卡填写，或由机主在控制台录入（传 null 可删除）`);
            }
          }
        }
      },
      // What was approved is a change against the member snapshot at proposal time, so concurrent edits before
      // approval are not silently clobbered.
      bind: ({ id }) => {
        const current = id ? service.get(id) : undefined;
        return current ? 'member:' + createHash('sha256').update(JSON.stringify(current)).digest('hex').slice(0, 24) : undefined;
      },
      approval: ({ id, name, handle, adapter, enabled, options, env, key, prompt }) => {
        const optionChanges = options === null
          ? ['清空全部选项']
          : options
            ? Object.entries(options).map(([field, value]) =>
                value === null ? `清空 options.${field}` : `options.${field}=${JSON.stringify(value)}`)
            : [];
        const envChanges = env === null
          ? ['清空全部环境变量']
          : env && Object.keys(env).length
            ? Object.entries(env as Record<string, unknown>).map(([field, value]) =>
                value === null ? `清空 env.${field}` : `修改 env.${field}`)
            : [];
        // The fields this call changes, with their values; environment and keys never echo values.
        const changes = [
          ...(adapter ? [`适配器 ${adapter}`] : []),
          ...(name && id ? [`名字 ${name}`] : []),
          ...(handle ? [`@ 名 ${handle}`] : []),
          ...optionChanges,
          ...envChanges,
          ...(key !== undefined ? [key === null || !key ? '清空密钥或账号' : '密钥或账号已改'] : []),
          ...(prompt !== undefined ? [prompt === null || !prompt.trim() ? '清空人设' : '修改人设'] : []),
          ...(enabled !== undefined ? [enabled ? '启用成员' : '停用成员'] : []),
        ];
        return { title: id ? '修改成员设置' : '添加成员', target: id ? memberLabel(id) : name, ...(changes.length ? { impact: changes.join('，') } : {}) };
      },
      run: async (args, caller: Caller) => {
        const saved = service.save({ ...args, env: args.env as Record<string, string | null> | null | undefined } as MemberEdit);
        return projectSavedMember(saved, !caller.member);
      },
    }));
    ctx.effect(entry.route('GET', '/api/members/:id/avatar/:file', ({ params, res }) => sendPicture(res, service.picture(params.id!), params.file!)));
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
    /* The owner, one row pushed in the shape GET /api/owner returns. */
    const pushedOwner = ctx.get('push').collection('owner', { list: () => [service.owner()], key: () => 'owner' });
    ctx.on('members.changed', () => pushedOwner.sync());
    ctx.on('config.changed', () => pushedOwner.sync());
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
    ctx.effect(entry.route('GET', '/api/owner/avatar/:file', ({ params, res }) => sendPicture(res, service.picture(OWNER_ID), params.file!)));
    },
  };
}
