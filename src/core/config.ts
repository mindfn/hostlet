import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import type { Disposer, Plugin } from '../runtime/runtime.ts';
import type { Caller, Entry, PolicyEntry } from './entry.ts';
import type { ApprovalInput } from './types.ts';
import { entryOpOwner, HttpError } from './entry.ts';
import type { Home } from './home.ts';
import { object } from './ops.ts';
import type { Schema } from './ops.ts';
import { errorText, log, readJson } from './util.ts';
import { writeDocuments } from './documents.ts';
import {
  decodeConfigValue, effectiveVisibility, localizeText, required, validateBatchEffective, validateConfigValue,
} from './config-schema.ts';
import type {
  ConfigDeclaration, ConfigField, ConfigSaveResult, ConfigurationStep, LocalizedText,
} from './config-schema.ts';

export interface PluginConfigLifecycle {
  isOperationAvailable?(pluginId: string): boolean;
}

type RegistrationKind = 'manifest' | 'runtime';
interface RegisteredField extends ConfigField { registration: RegistrationKind }
interface RegisteredDeclaration extends ConfigDeclaration { fields: RegisteredField[] }

export interface ProjectedConfigField extends RegisteredField {
  value: unknown;
  hasValue: boolean;
  sensitive?: boolean;
  requiredNow?: boolean;
  actions?: (ConfigurationStep & { call?: ActionCall })[];
  statusCall?: ActionCall;
  managedCall?: ManagedCall;
  available?: boolean;
}

export interface ProjectedConfigGroup {
  scope: string;
  owner: string;
  source?: 'core' | 'builtin' | 'external';
  title?: string;
  description?: string;
  visibility: 'system' | 'private';
  approvalRisk?: string;
  steps?: { text: string; mode?: string }[];
  variants?: ConfigDeclaration['variants'];
  fields: ProjectedConfigField[];
}

export interface Config {
  get<T = unknown>(scope: string, key: string): T;
  all(scope: string): Record<string, unknown>;
  project(scope?: string): { groups: ProjectedConfigGroup[]; env: Record<string, string> };
  hasVisibleConfig(scope: string): boolean;
  env: Readonly<Record<string, string>>;
}

/**
 * Host-internal configuration management handle: registering declarations, reading/writing with an explicit
 * host-bound owner, resolving member `${}` templates and wiring plugin reload lifecycle. Deliberately not on
 * the public `Config` service and not exported through `hostlet/sdk`.
 */
export interface ConfigOwnership extends Config {
  declare(declaration: ConfigDeclaration, kind?: RegistrationKind): Disposer;
  get<T = unknown>(scope: string, key: string, opts?: { owner?: string; includeSecret?: boolean }): T;
  all(scope: string, opts?: { owner?: string }): Record<string, unknown>;
  set(scope: string, key: string, value: unknown, opts?: { owner?: string }): void;
  patch(scope: string, updates: Record<string, unknown>, opts?: { owner?: string; operation?: string; caller?: Caller }): Promise<ConfigSaveResult>;
  resolveTemplate(raw: string): { value: string; redactions: string[] };
  resolveMemberEnv(env: Record<string, string>): { env: Record<string, string>; redactions: string[] };
  setPluginLifecycle(handler: PluginConfigLifecycle): void;
}

const ownerships = new WeakMap<Config, ConfigOwnership>();
export const configOwnership = (config: Config): ConfigOwnership => {
  const ownership = ownerships.get(config);
  if (!ownership) throw new Error('这个配置服务没有归属入口');
  return ownership;
};

declare module '../runtime/runtime.ts' {
  interface Services {
    config: Config;
  }
  interface Events {
    'config.changed': { scope: string; key?: string };
  }
}

interface Registration {
  id: symbol;
  declaration: RegisteredDeclaration;
}
interface GroupState {
  scope: string;
  owner: string;
  registrations: Registration[];
}

type Operations = ReturnType<Entry['ops']>['ops'];
type ActionCall = { path: string; ask: { key: string; label: string; topic: boolean; required: boolean; options?: { value: string; label: string }[] }[] };
type ManagedCall = { method: string; path: string; key: string; inputType?: 'list' };

function managedCall(entry: Entry | undefined, ops: Operations, group: ConfigDeclaration, setting: ConfigField): ManagedCall | undefined {
  if (!entry || !setting.managedBy) return;
  const method = setting.managedBy;
  const op = ops.find((one) => one.name === method);
  if (!op || op.agent || op.topic || !['POST', 'PUT'].includes(op.http[0])) return;
  const opOwner = entryOpOwner(entry, method);
  if (!opOwner) return;
  if (group.owner === 'core' ? !opOwner.core : opOwner.core || opOwner.plugin !== group.owner) return;
  const required = op.input.required ?? [];
  if (required.length !== 1) return;
  const key = required[0]!, field = op.input.properties?.[key];
  const call = { method: op.http[0], path: op.http[1], key };
  if (field?.type === 'string') return call;
  if (setting.kind === 'list' && field?.type === 'array' && field.items?.type === 'string') return { ...call, inputType: 'list' };
}

const ENV_PUBLIC = ['HOSTLET_HOST', 'HOSTLET_PORT', 'HOSTLET_LISTEN', 'HOSTLET_HOME', 'HOSTLET_TOPICS_DIR', 'HOSTLET_LOG'];
const documentText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const own = <T,>(data: Record<string, T>, key: string): T | undefined => Object.hasOwn(data, key) ? data[key] : undefined;

function stringOptions(field: Schema) {
  if (Array.isArray(field.oneOf) && field.oneOf.every(
    (option): option is Schema & { const: string } => typeof option?.const === 'string',
  )) {
    return field.oneOf.map(({ const: value, title }) => ({ value, label: title ?? value }));
  }
  if (field.enum?.every((value): value is string => typeof value === 'string')) {
    return field.enum.map((value) => ({ value, label: value }));
  }
}

/** Resolve a form action to the plugin's existing, owner-only HTTP operation. */
function configurationCall(entry: Entry | undefined, ops: Operations, id: string, method: string, canAsk: boolean): ActionCall | undefined {
  const op = ops.find((one) => one.name === method), prefix = `/api/plugins/${id}/`;
  if (!op || op.agent || op.http[0] !== 'POST' || !op.http[1].startsWith(prefix) ||
    !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(op.http[1].slice(prefix.length))) return;
  if (entry) {
    const opOwner = entryOpOwner(entry, method);
    if (!opOwner || opOwner.core || opOwner.plugin !== id) return;
  }
  const required = new Set(op.input.required);
  if (!canAsk) return required.size ? undefined : { path: op.http[1], ask: [] };

  const properties = op.input.properties ?? {};
  const keys = new Set(required);
  if (op.topic && Object.hasOwn(properties, op.topic)) keys.add(op.topic);

  const ask = [];
  for (const key of keys) {
    const field = properties[key], needed = required.has(key);
    const options = field && stringOptions(field);
    if (!field || (field.type !== 'string' && (field.type !== undefined || !options))) {
      if (needed) return;
      continue;
    }
    ask.push({ key, label: field.description ?? key, topic: op.topic === key, required: needed, options });
  }
  return { path: op.http[1], ask };
}

/**
 * The one configuration registry. Core settings and plugin configuration share declarations, validation,
 * projection, permission checks and document writes; plugin package code only gets a scope-bound view of it.
 */
export function configPlugin(home: Home): Plugin {
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  return {
    name: 'config',
    core: true,
    start(ctx) {
      const groups = new Map<string, GroupState>();
      let announcedSettings: string | undefined;
      let lifecycle: PluginConfigLifecycle | undefined;
      const pluginId = (scope: string) => scope.startsWith('plugin:') ? scope.slice('plugin:'.length) : undefined;
      const settingsFile = home.path('settings.json');
      const valuesFile = (scope: string) => {
        const id = pluginId(scope);
        return id ? home.path('data', id, 'settings.json') : settingsFile;
      };
      const secretsFile = (scope: string) => {
        const id = pluginId(scope);
        if (!id) throw new Error(`只有插件配置有密钥存储：${scope}`);
        return home.path('secrets', `${id}.json`);
      };
      const readValues = (scope: string) => readJson<Record<string, unknown>>(valuesFile(scope), {});
      const readSecrets = (scope: string) => pluginId(scope) ? readJson<Record<string, unknown>>(secretsFile(scope), {}) : {};

      const mergeGroup = (group: GroupState): RegisteredDeclaration => {
        const merged: RegisteredDeclaration = { scope: group.scope, owner: group.owner, fields: [] };
        for (const { declaration } of group.registrations) {
          for (const key of ['source', 'title', 'description', 'visibility', 'approvalRisk', 'steps', 'variants'] as const) {
            if (declaration[key] !== undefined) (merged as unknown as Record<string, unknown>)[key] = declaration[key];
          }
          merged.fields.push(...declaration.fields);
        }
        return merged;
      };
      const declarationOf = (scope: string) => {
        const group = groups.get(scope);
        return group ? mergeGroup(group) : undefined;
      };
      const validateUpdates = (group: RegisteredDeclaration, updates: Record<string, unknown>, operationField?: ConfigField) => {
        const routes = new Set(group.fields.filter((field) => Object.hasOwn(updates, field.key)).map((field) => field.registration));
        const keys = new Set(group.fields.filter((field) => routes.has(field.registration)
          || (field.requiredWhen && Object.hasOwn(updates, field.requiredWhen.key))).map((field) => field.key));
        validateBatchEffective(group, readValues(group.scope), readSecrets(group.scope), updates, { operationField, keys });
      };
      const stored = (scope: string, field: ConfigField): unknown => {
        if (field.kind === 'operation') return undefined;
        const data = field.kind === 'secret' ? readSecrets(scope) : readValues(scope);
        return own(data, field.key) ?? field.default;
      };
      const visibleTo = (group: ConfigDeclaration, field: ConfigField, owner?: string) =>
        effectiveVisibility(group, field) === 'system' || owner === group.owner;
      const lang = () => ctx.runtime.has('i18n') ? ctx.runtime.get('i18n').lang() : 'zh';
      const text = (value: LocalizedText | undefined, fallback = '') => localizeText(value, lang(), fallback);
      const badRequest = <T>(run: () => T): T => {
        try {
          return run();
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, errorText(error));
        }
      };

      const config: ConfigOwnership = {
        env: home.env,
        declare(declaration, kind = 'runtime') {
          if (!declaration.scope || !declaration.owner) throw new Error('配置声明需要 scope 与 owner');
          if (declaration.scope !== 'settings' && !pluginId(declaration.scope)) throw new Error(`未知配置 scope：${declaration.scope}`);
          if (declaration.scope === 'settings' && declaration.owner !== 'core') throw new Error('settings 只能由核心声明');
          if (pluginId(declaration.scope) && declaration.owner !== pluginId(declaration.scope)) throw new Error(`插件配置 scope 必须归 ${pluginId(declaration.scope)} 所有`);
          const keys = new Set<string>();
          for (const field of declaration.fields) {
            if (!field.key || keys.has(field.key)) throw new Error(`配置字段无效或重复：${field.key}`);
            keys.add(field.key);
            if (field.recordFields?.some((sub) => sub.visibility !== undefined)) {
              throw new Error(`${field.key} 的 recordFields 子字段不支持声明 visibility`);
            }
            if (field.kind !== 'operation' && field.default !== undefined) validateConfigValue(field, field.default, `${field.key}.default`);
          }
          let group = groups.get(declaration.scope);
          if (group && group.owner !== declaration.owner) throw new Error(`配置 scope ${declaration.scope} 已归 ${group.owner} 所有`);
          if (!group) {
            group = { scope: declaration.scope, owner: declaration.owner, registrations: [] };
            groups.set(declaration.scope, group);
          }
          const existing = group.registrations.flatMap((registration) => registration.declaration.fields);
          const duplicate = declaration.fields.find((field) => existing.some((one) => one.key === field.key));
          if (duplicate) throw new Error(`配置字段重复声明：${declaration.scope}.${duplicate.key}`);
          const fields = declaration.fields.map((field) => ({ ...field, registration: kind }));
          const registration = { id: Symbol(declaration.scope), declaration: { ...declaration, fields } };
          group.registrations.push(registration);
          return () => {
            const at = group.registrations.indexOf(registration);
            if (at >= 0) group.registrations.splice(at, 1);
            if (!group.registrations.length) groups.delete(declaration.scope);
          };
        },
        get<T>(scope: string, key: string, opts: { owner?: string; includeSecret?: boolean } = {}): T {
          const group = declarationOf(scope), field = group?.fields.find((one) => one.key === key);
          if (!group || !field || field.kind === 'operation') return undefined as T;
          if (!visibleTo(group, field, opts.owner)) return undefined as T;
          if (field.kind === 'secret' && (!opts.includeSecret || opts.owner !== group.owner)) return undefined as T;
          const value = stored(scope, field);
          if (field.kind === 'number' && typeof value === 'number') {
            if (field.minimum !== undefined && (!Number.isFinite(value) || value < field.minimum)) return field.minimum as T;
            if (field.maximum !== undefined && value > field.maximum) return field.maximum as T;
          }
          return value as T;
        },
        all(scope: string, opts: { owner?: string } = {}) {
          const group = declarationOf(scope);
          if (!group) return {};
          const out: Record<string, unknown> = {};
          for (const field of group.fields) {
            if (field.kind === 'secret' || field.kind === 'operation' || !visibleTo(group, field, opts.owner)) continue;
            const value = stored(scope, field);
            if (value !== undefined) out[field.key] = value;
          }
          return out;
        },
        set(scope: string, key: string, value: unknown, opts: { owner?: string } = {}) {
          const group = declarationOf(scope), field = group?.fields.find((one) => one.key === key);
          if (!group || !field) throw new HttpError(400, `没有声明配置项 ${scope}.${key}`);
          if (pluginId(scope) && opts.owner !== group.owner) throw new HttpError(403, `插件配置只能由归属插件写入`);
          if (opts.owner && opts.owner !== group.owner) throw new HttpError(403, `配置项 ${scope}.${key} 不属于 ${opts.owner}`);
          if (field.kind === 'operation') throw new HttpError(400, `配置项 ${key} 是操作，不能直接写入`);
          if (field.readonly) throw new HttpError(400, `配置项 ${key} 是只读的`);
          if (!visibleTo(group, field, opts.owner)) throw new HttpError(403, `配置项 ${key} 是私有的`);
          if (field.kind === 'secret' && opts.owner !== group.owner) throw new HttpError(403, `密钥 ${key} 只能由归属插件写入`);
          const decoded = value === null ? null : badRequest(() => { validateConfigValue(field, value, key); return value; });
          const updates = { [key]: decoded };
          badRequest(() => validateUpdates(group, updates));
          const values = { ...readValues(scope) }, secrets = { ...readSecrets(scope) };
          const secret = field.kind === 'secret';
          const data = secret ? secrets : values;
          if (decoded === null) delete data[key];
          else data[key] = decoded;
          writeDocuments(home, [{ path: secret ? secretsFile(scope) : valuesFile(scope), value: data, mode: secret ? 0o600 : undefined }]);
          if (scope === 'settings') announcedSettings = documentText(values);
          ctx.runtime.emit('config.changed', { scope, key });
        },
        async patch(scope: string, updates: Record<string, unknown>, opts: { owner?: string; operation?: string; caller?: Caller } = {}) {
          const group = declarationOf(scope);
          if (!group) throw new HttpError(404, `没有声明配置组 ${scope}`);
          if (!updates || typeof updates !== 'object' || Array.isArray(updates) || !Object.keys(updates).length) {
            throw new HttpError(400, 'updates 需要是非空对象');
          }
          if (opts.owner && opts.owner !== group.owner) throw new HttpError(403, `配置组 ${scope} 不属于 ${opts.owner}`);
          const operationField = opts.operation === undefined ? undefined : group.fields.find((field) => field.key === opts.operation);
          if (opts.operation !== undefined && operationField?.kind !== 'operation') throw new HttpError(400, `没有这个配置操作：${opts.operation}`);
          const decoded: Record<string, unknown> = {};
          for (const [key, raw] of Object.entries(updates)) {
            const field = group.fields.find((one) => one.key === key);
            if (!field) throw new HttpError(400, `没有声明配置项 ${scope}.${key}`);
            if (field.kind === 'operation') throw new HttpError(400, `配置项 ${key} 是操作，不能直接写入`);
            if (field.readonly) throw new HttpError(400, `配置项 ${key} 是只读的`);
            if (operationField && !operationField.target?.includes(key)) throw new HttpError(400, `配置操作 ${opts.operation} 不能写 ${key}`);
            if (!visibleTo(group, field, opts.owner)) throw new HttpError(403, `配置项 ${key} 是私有的`);
            decoded[key] = badRequest(() => decodeConfigValue(field, raw));
          }
          badRequest(() => validateUpdates(group, decoded, operationField));

          const values = { ...readValues(scope) }, secrets = { ...readSecrets(scope) };
          let valuesTouched = false, secretsTouched = false;
          for (const [key, value] of Object.entries(decoded)) {
            const field = group.fields.find((one) => one.key === key)!;
            const data = field.kind === 'secret' ? secrets : values;
            if (value === null) delete data[key];
            else data[key] = value;
            if (field.kind === 'secret') secretsTouched = true;
            else valuesTouched = true;
          }
          const writes = [];
          if (valuesTouched) writes.push({ path: valuesFile(scope), value: values });
          if (secretsTouched) writes.push({ path: secretsFile(scope), value: secrets, mode: 0o600 });
          writeDocuments(home, writes);
          if (scope === 'settings') announcedSettings = documentText(values);
          for (const key of Object.keys(decoded)) ctx.runtime.emit('config.changed', { scope, key });
          const id = pluginId(scope);
          if (id) ctx.runtime.emit('plugin.changed', { name: id, kind: 'configured' });
          return { saved: true as const, scope };
        },
        project(scope?: string) {
          const language = lang();
          const entryService = ctx.runtime.has('entry') ? ctx.get('entry') : undefined;
          const ops = entryService ? entryService.ops().ops : [];
          const localizedField = (field: ConfigField): ConfigField => {
            const option = <T extends { label: LocalizedText; hint?: LocalizedText; value: string }>(one: T): T => ({
              ...one,
              label: localizeText(one.label, language, one.value),
              ...(one.hint !== undefined ? { hint: localizeText(one.hint, language) } : {}),
            });
            return {
              ...field,
              label: localizeText(field.label, language, field.key),
              ...(field.description !== undefined ? { description: localizeText(field.description, language) } : {}),
              ...(field.error !== undefined ? { error: localizeText(field.error, language) } : {}),
              ...(field.approvalRisk !== undefined ? { approvalRisk: localizeText(field.approvalRisk, language) } : {}),
              options: field.options?.map(option),
              suggestions: field.suggestions?.map(option),
              recordFields: field.recordFields?.map(localizedField),
              recordPresets: field.recordPresets?.map((preset) => ({ ...preset, label: localizeText(preset.label, language, preset.id) })),
            };
          };
          const projectField = (group: ConfigDeclaration, sourceField: RegisteredField): ProjectedConfigField => {
            const field = localizedField(sourceField);
            const base: ProjectedConfigField = {
              ...field,
              registration: sourceField.registration,
              value: null,
              hasValue: false,
            };
            if (field.kind === 'operation') {
              const id = pluginId(group.scope) ?? group.owner;
              const actions = (field.actions ?? []).map((step) => ({ ...step, call: configurationCall(entryService, ops, id, step.action.method, step.render === 'button') }));
              const statusCall = field.status && configurationCall(entryService, ops, id, field.status.method, false);
              const running = !pluginId(group.scope) || (lifecycle?.isOperationAvailable?.(pluginId(group.scope)!) ?? true);
              const available = running && actions.every((step) => step.call && (!step.cancel || actions.find((one) => one.id === step.cancel)?.call?.ask.length === 0)) && (!field.status || !!statusCall);
              return { ...base, actions, statusCall, available };
            }
            const value = stored(group.scope, field);
            const hasValue = value !== undefined && value !== '';
            const call = field.managedBy ? managedCall(entryService, ops, group, field) : undefined;
            return {
              ...base,
              ...(call ? { managedCall: call } : {}),
              sensitive: field.kind === 'secret',
              requiredNow: field.requiredWhen ? required(field, (key) => {
                const other = group.fields.find((one) => one.key === key);
                return other ? stored(group.scope, other) : undefined;
              }) : undefined,
              value: field.kind === 'secret' ? null : value ?? null,
              hasValue,
            };
          };
          const projected = [...groups.values()].map((groupState) => {
            const group = mergeGroup(groupState);
            if (scope && group.scope !== scope) return undefined;
            const fields = group.fields.filter((field) => effectiveVisibility(group, field) === 'system').map((field) => projectField(group, field));
            const visibleSteps = (group.visibility ?? 'system') === 'system' ? group.steps : undefined;
            if (!fields.length && !visibleSteps?.length) return undefined;
            return {
              scope: group.scope,
              owner: group.owner,
              ...(group.source ? { source: group.source } : {}),
              ...(group.title !== undefined ? { title: localizeText(group.title, language, group.owner) } : {}),
              ...(group.description !== undefined ? { description: localizeText(group.description, language) } : {}),
              visibility: (group.visibility ?? 'system') as 'system' | 'private',
              ...(group.approvalRisk !== undefined ? { approvalRisk: localizeText(group.approvalRisk, language) } : {}),
              ...(visibleSteps?.length ? { steps: visibleSteps.map((step) => typeof step === 'string' ? { text: step } : { ...step, text: localizeText(step.text, language) }) } : {}),
              ...(group.variants ? { variants: group.variants } : {}),
              fields,
            } satisfies ProjectedConfigGroup;
          }).filter((group): group is ProjectedConfigGroup => !!group);
          return {
            groups: projected,
            env: Object.fromEntries(ENV_PUBLIC.flatMap((key) => home.env[key] === undefined ? [] : [[key, home.env[key]!]])),
          };
        },
        hasVisibleConfig(scope: string) {
          const group = declarationOf(scope);
          if (!group) return false;
          return group.fields.some((field) => effectiveVisibility(group, field) === 'system' && !field.hidden) ||
            ((group.visibility ?? 'system') === 'system' && Boolean(group.steps?.length));
        },
        resolveTemplate(raw: string) {
          const redactions = new Set<string>();
          let out = '', at = 0;
          const resolveName = (name: string): string => {
            let scope: string | undefined, key = '';
            if (name.startsWith('settings.')) {
              scope = 'settings';
              key = name.slice('settings.'.length);
            } else {
              const match = [...groups.keys()]
                .map(pluginId)
                .filter((id): id is string => !!id && name.startsWith(`${id}.`))
                .sort((a, b) => b.length - a.length)[0];
              if (match) {
                scope = `plugin:${match}`;
                key = name.slice(match.length + 1);
              }
            }
            if (scope && key) {
              const group = declarationOf(scope), field = group?.fields.find((one) => one.key === key);
              if (group && field && field.kind !== 'operation' && effectiveVisibility(group, field) === 'system') {
                const value = stored(scope, field);
                if (value !== undefined && value !== null && value !== '') {
                  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
                  if (field.kind === 'secret') redactions.add(text);
                  return text;
                }
              }
            }
            const env = process.env[name];
            if (env) {
              redactions.add(env);
              return env;
            }
            throw new Error(`配置引用 \${${name}} 没有可解析的值`);
          };
          while (at < raw.length) {
            const escaped = raw.startsWith('$${', at), direct = raw.startsWith('${', at);
            if (!escaped && !direct) {
              const next = raw.indexOf('${', at);
              const escapeNext = raw.indexOf('$${', at);
              const end = [next, escapeNext].filter((n) => n >= 0).sort((a, b) => a - b)[0];
              out += raw.slice(at, end ?? raw.length);
              if (end === undefined) break;
              at = end;
              continue;
            }
            const close = raw.indexOf('}', at + 2);
            if (close < 0) {
              out += raw.slice(at);
              break;
            }
            if (escaped) {
              out += raw.slice(at + 1, close + 1);
            } else {
              const name = raw.slice(at + 2, close);
              if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error(`无效的配置引用 \${${name}}`);
              out += resolveName(name);
            }
            at = close + 1;
          }
          return { value: out, redactions: [...redactions] };
        },
        resolveMemberEnv(envMap: Record<string, string>) {
          const env: Record<string, string> = {}, redactions = new Set<string>();
          for (const [key, raw] of Object.entries(envMap)) {
            const resolved = config.resolveTemplate(raw);
            env[key] = resolved.value;
            for (const value of resolved.redactions) redactions.add(value);
          }
          return { env, redactions: [...redactions] };
        },
        setPluginLifecycle(handler: PluginConfigLifecycle) {
          lifecycle = handler;
        },
      };

      // The settings group exists before any core module adds its fields to it.
      config.declare({ scope: 'settings', owner: 'core', source: 'core', title: { default: '宿主设置', translations: { zh: '宿主设置', en: 'Host settings' } }, fields: [] });

      // The owner's approval overrides and co-signing settings. The entry reads them on every member call, so what is
      // saved applies at once, whether or not the plugin that sends approval cards is running; only a person can change them.
      config.declare({ scope: 'settings', owner: 'core', fields: [{
        key: 'approval.rules', kind: 'records', default: [], ownerOnly: true, section: 'approvals',
        label: { default: '审批例外', translations: { zh: '审批例外', en: 'Approval exceptions' } },
        description: { default: '按操作覆盖成员调用的审批档位。审批卡上选「以后都允许」会在这里加一条免审批，删掉即撤回。收紧（需机主批准、可会签）对任何给成员的操作都生效；需批准的操作默认允许放宽到免审批（防自提权与门禁底线除外），进入会签的操作必须声明 subjects。越界条目不生效。只能由机主修改。', translations: { zh: '按操作覆盖成员调用的审批档位。审批卡上选「以后都允许」会在这里加一条免审批，删掉即撤回。收紧（需机主批准、可会签）对任何给成员的操作都生效；需批准的操作默认允许放宽到免审批（防自提权与门禁底线除外），进入会签的操作必须声明 subjects。越界条目不生效。只能由机主修改。', en: 'Per-operation approval tier overrides. Allow from now on adds a free rule here; delete it to revoke. Tightening always applies; approve operations may be loosened to no approval by default (except anti-escalation and review gates), and co-sign requires subjects. Only the owner can change these.' } },
        recordFields: [
          { key: 'op', kind: 'string', required: true, label: { default: '操作', translations: { zh: '操作', en: 'Operation' } } },
          { key: 'tier', kind: 'select', default: 'free', label: { default: '档位', translations: { zh: '档位', en: 'Tier' } }, options: [{ value: 'free', label: { default: '免审批', translations: { zh: '免审批', en: 'No approval' } } }, { value: 'sign', label: { default: '可会签', translations: { zh: '可会签', en: 'Co-sign' } } }, { value: 'owner', label: { default: '需机主批准', translations: { zh: '需机主批准', en: 'Owner approves' } } }] },
          { key: 'key', kind: 'string', label: { default: '授权对象', translations: { zh: '授权对象', en: 'Grant key' } } },
          { key: 'members', kind: 'number', integer: true, minimum: 1, label: { default: '会签票数', translations: { zh: '会签票数', en: 'Signatures' } } },
          { key: 'wait', kind: 'number', integer: true, minimum: 0, label: { default: '公示时间（分钟）', translations: { zh: '公示时间（分钟）', en: 'Wait (minutes)' } } },
          { key: 'label', kind: 'string', label: { default: '说明', translations: { zh: '说明', en: 'Label' } } },
          { key: 'card', kind: 'string', label: { default: '来源审批卡', translations: { zh: '来源审批卡', en: 'Source card' } } },
          { key: 'at', kind: 'string', label: { default: '授权时间', translations: { zh: '授权时间', en: 'Granted at' } } },
        ],
      }, {
        key: 'approval.signMembers', kind: 'number', integer: true, minimum: 2, default: 2, unit: 'count', ownerOnly: true, section: 'coSign',
        label: { default: '默认会签票数', translations: { zh: '默认会签票数', en: 'Default co-sign votes' } },
        description: { default: '宿主自动选人会签时默认需要的跨系列签名票数（至少 2 票）。只能由机主修改。', translations: { zh: '宿主自动选人会签时默认需要的跨系列签名票数（至少 2 票）。只能由机主修改。', en: 'Default cross-family signatures required when the host picks co-signers (at least 2). Owner only.' } },
      }, {
        key: 'approval.quiet', kind: 'number', integer: true, minimum: 0, default: 30, unit: 'minutes', ownerOnly: true, section: 'coSign',
        label: { default: '会签前机主静默时长', translations: { zh: '会签前机主静默时长', en: 'Owner quiet window before co-sign' } },
        description: { default: '机主多久没有发言或答卡后，才把允许会签的审批卡开放给成员。只能由机主修改。', translations: { zh: '机主多久没有发言或答卡后，才把允许会签的审批卡开放给成员。只能由机主修改。', en: 'Minutes since the owner last sent a message or answered a card before co-signing may open. Owner only.' } },
      }, {
        key: 'approval.cooldown', kind: 'number', integer: true, minimum: 0, default: 360, unit: 'minutes', ownerOnly: true, section: 'coSign',
        label: { default: '会签被拒冷却时长', translations: { zh: '会签被拒冷却时长', en: 'Co-sign rejection cooldown' } },
        description: { default: '审批卡结算为不批准后，同一审批标的隔多久才能再次提请。只能由机主修改。', translations: { zh: '审批卡结算为不批准后，同一审批标的隔多久才能再次提请。只能由机主修改。', en: 'Minutes before the same subject can be requested again after a rejection. Owner only.' } },
      }, {
        key: 'approval.expire', kind: 'number', integer: true, minimum: 1, default: 24, ownerOnly: true, section: 'coSign',
        label: { default: '会签卡过期时长（小时）', translations: { zh: '会签卡过期时长（小时）', en: 'Co-sign expiry (hours)' } },
        description: { default: '会签卡发出后超过多少小时仍未结算就自动关闭。只能由机主修改。', translations: { zh: '会签卡发出后超过多少小时仍未结算就自动关闭。只能由机主修改。', en: 'Hours after sending before an unsettled co-sign card closes automatically. Owner only.' } },
      }] });
      ctx.effect(ctx.get('entry').policy({
        read: () => {
          const rules = config.get<unknown>('settings', 'approval.rules');
          return Array.isArray(rules) ? rules as PolicyEntry[] : [];
        },
        add: (entry) => {
          const rules = (config.get<PolicyEntry[]>('settings', 'approval.rules') ?? [])
            .filter((one) => !(one.op === entry.op && (one.tier ?? 'free') === 'free' && one.key === entry.key));
          config.set('settings', 'approval.rules', [...rules, entry]);
        },
        defaultSignMembers: () => {
          const n = config.get<unknown>('settings', 'approval.signMembers');
          return typeof n === 'number' && Number.isInteger(n) && n >= 2 ? n : 2;
        },
      }));

      const publicEnv: Readonly<Record<string, string>> = Object.freeze(
        Object.fromEntries(ENV_PUBLIC.flatMap((key) => home.env[key] === undefined ? [] : [[key, home.env[key]!]])),
      );
      const makePublicView = (owner?: string): Config => ({
        env: publicEnv,
        get: <T>(scope: string, key: string) => config.get<T>(scope, key, owner && scope === `plugin:${owner}` ? { owner, includeSecret: false } : undefined),
        all: (scope: string) => config.all(scope, owner && scope === `plugin:${owner}` ? { owner } : undefined),
        project: (scope?: string) => config.project(scope),
        hasVisibleConfig: (scope: string) => config.hasVisibleConfig(scope),
      });
      const publicConfig = makePublicView();
      ownerships.set(publicConfig, config);
      ownerships.set(config, config);
      ctx.provide('config', publicConfig, (caller) => {
        const view = makePublicView(caller.core ? undefined : caller.name);
        if (caller.core) ownerships.set(view, config);
        return view;
      });
      /* The settings groups keyed by scope and the public start-up environment, pushed as collections in the shape
         GET /api/config returns. Groups come and go with plugins; values change with every save. */
      const push = ctx.get('push');
      const pushedGroups = push.collection('config', { list: () => config.project().groups, key: (group) => group.scope });
      push.collection('config.env', { list: () => [{ id: 'env', values: publicEnv }], key: (row) => row.id });
      ctx.on('config.changed', () => pushedGroups.sync());
      ctx.on('plugin.changed', () => pushedGroups.sync());
      const entry = ctx.get('entry');
      ctx.effect(entry.op({
        name: 'host.config',
        about: '系统可见配置组、字段 Schema、当前投影值和公开启动环境变量。密钥只返回 hasValue，不下发明文。可用 key 只看一个配置项、prefix 只看一组前缀相同的配置项。',
        input: object({
          scope: { type: 'string' },
          key: { type: 'string', description: '只看这个配置项（字段 key 完全匹配）' },
          prefix: { type: 'string', description: '只看 key 以这个前缀开头的配置项' },
        }),
        http: ['GET', '/api/config'], agent: true,
        run({ scope, key, prefix }) {
          const projected = config.project(scope);
          if (key === undefined && prefix === undefined) return projected;
          const matches = (name: string) => (key === undefined || name === key) && (prefix === undefined || name.startsWith(prefix));
          return {
            ...projected,
            groups: projected.groups
              .map((group) => ({ ...group, fields: group.fields.filter((field) => matches(field.key)) }))
              .filter((group) => group.fields.length || group.steps?.length),
          };
        },
      }));
      const writableField = (group: RegisteredDeclaration, key: string, member: boolean, ownerInput: boolean) => {
        const field = group.fields.find((one) => one.key === key);
        if (!field) throw new HttpError(400, `没有声明配置项 ${group.scope}.${key}`);
        if (field.managedBy) throw new HttpError(400, `配置项 ${key} 由 ${field.managedBy} 管理，请调用这个业务操作`);
        if (field.kind === 'operation') throw new HttpError(400, `配置项 ${key} 是操作，不能直接写入`);
        if (field.hidden) throw new HttpError(403, `配置项 ${key} 不接受通用保存`);
        if (field.readonly) throw new HttpError(400, `配置项 ${key} 是只读的`);
        if (effectiveVisibility(group, field) === 'private') throw new HttpError(403, `配置项 ${key} 是私有的`);
        if (member && field.kind === 'secret' && !ownerInput) throw new HttpError(403, `成员不能申请修改密钥 ${key}`);
        if (member && group.fields.some((one) => one.kind === 'operation' && one.target?.includes(key))) {
          throw new HttpError(403, `成员不能申请修改受操作控制的字段 ${key}`);
        }
        return field;
      };
      const validateConfigSet = ({ scope, updates }: { scope: string; updates: Record<string, unknown> }, caller: Caller, form?: { inputs: ApprovalInput[]; submitted: boolean }) => {
        const group = declarationOf(scope);
        if (!group) throw new HttpError(404, `没有声明配置组 ${scope}`);
        if (!updates || typeof updates !== 'object' || Array.isArray(updates) || (!Object.keys(updates).length && (!form || form.submitted))) {
          throw new HttpError(400, 'updates 需要是非空对象');
        }
        const decoded: Record<string, unknown> = {};
        for (const [key, raw] of Object.entries(updates)) {
          const path = '/updates/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
          const ownerInput = !!form?.submitted && form.inputs.some((one) => one.path === path && one.secret);
          const field = writableField(group, key, !!caller.member, ownerInput);
          decoded[key] = badRequest(() => decodeConfigValue(field, raw));
        }
        if (!form || form.submitted) badRequest(() => validateUpdates(group, decoded));
      };
      ctx.effect(entry.op({
        name: 'host.config_set', about: '批量修改一个配置组里的系统可见配置项，保存后立即生效；成员调用需要人批准。',
        input: object({ scope: { type: 'string' }, updates: { type: 'object', additionalProperties: true } }, ['scope', 'updates']),
        http: ['PUT', '/api/config'], agent: 'approve', loosen: 'owner',
        fillField({ scope }, keys) {
          const group = declarationOf(scope);
          if (!group || keys.length !== 2 || keys[0] !== 'updates') return;
          const field = writableField(group, keys[1]!, true, true);
          if (!['string', 'url', 'secret', 'select'].includes(field.kind)) return;
          return { type: 'string', title: text(field.label, field.key), description: text(field.description),
            ...(field.kind === 'secret' && { secret: true }), ...(field.kind === 'select' && { enum: field.options?.map((one) => one.value) }) };
        },
        validate: validateConfigSet,
        approval: ({ scope, updates }) => {
          const group = declarationOf(scope);
          const risks = new Set<string>();
          if (group?.approvalRisk) risks.add(text(group.approvalRisk));
          for (const key of Object.keys(updates ?? {})) {
            const risk = group?.fields.find((field) => field.key === key)?.approvalRisk;
            if (risk) risks.add(text(risk));
          }
          return {
            title: '修改配置', target: group?.title ? `${text(group.title)}（${scope}）` : scope,
            impact: '新值保存后立即生效',
            ...(risks.size ? { risk: [...risks].join('；') } : {}),
          };
        },
        run: ({ scope, updates }, caller) => config.patch(scope, updates, { caller }),
      }));

      // A cached consumer may never call config.get again. Check just this file's metadata even when the
      // directory watch is quiet. Sample before reading so a concurrent replacement gets another check.
      let stamp: string | undefined, lastError: string | undefined;
      const checkSettings = (source: 'start' | 'watch' | 'timer') => {
        let text: string;
        try {
          const stat = statSync(settingsFile, { bigint: true, throwIfNoEntry: false });
          if (!stat) { stamp = undefined; return; }
          const next = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
          if (source === 'timer' && next === stamp) return;
          text = readFileSync(settingsFile, 'utf8');
          stamp = next;
          if (text !== announcedSettings) {
            // Don't send listeners to read a half-written document, or log its contents on a parse error.
            const value: unknown = JSON.parse(text);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError();
          }
          lastError = undefined;
        } catch (error) {
          // Retry an I/O failure even if the next stat is identical. An invalid document needs another edit.
          if (!(error instanceof SyntaxError)) stamp = undefined;
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          const reason = error instanceof SyntaxError ? 'expected a JSON object' : errorText(error);
          if (reason !== lastError) log('config', 'cannot read settings.json', reason);
          lastError = reason;
          return;
        }
        if (text === announcedSettings) return;
        announcedSettings = text;
        if (source === 'start') return;
        log('config', 'settings.json changed on disk');
        ctx.runtime.emit('config.changed', { scope: 'settings' });
      };
      checkSettings('start');
      timer = setInterval(() => checkSettings('timer'), 2_000).unref();
      const watchFailed = (error: unknown) => {
        watcher?.close();
        watcher = undefined;
        log('config', 'cannot watch settings.json, checking file metadata instead', errorText(error));
      };
      try {
        watcher = watch(home.root, (_event, name) => {
          if (name === 'settings.json') checkSettings('watch');
        });
        watcher.on('error', watchFailed);
      } catch (error) {
        watchFailed(error);
      }
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      watcher?.close();
      watcher = undefined;
    },
  };
}
