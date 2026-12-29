import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import type { ConsoleFragment, PluginManifest } from 'hostlet/sdk';
import {
  localizedTextSchema, required, validateConfigRecord, validateConfigValue,
} from '../config-schema.ts';
import type {
  ConfigField, ConfigurationVariants, OperationRef, VariantTest,
} from '../config-schema.ts';
import { array, check, object } from '../ops.ts';
import type { Schema } from '../ops.ts';
import { CAPABILITY_GROUPS, capabilityGroup, type CapabilityGroup } from '../../sdk/capability-groups.ts';
import { errorText } from '../util.ts';

export interface PluginPackage {
  manifest?: PluginManifest;
  entrypoint: string;
  fragment?: ConsoleFragment;
}

export const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PLUGIN_ICON_NAME = /^[a-z][a-zA-Z0-9_-]{0,47}$/;
export const PLUGIN_ICON_EXT = /\.(svg|png|webp|jpe?g)$/i;
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9._-]*$/;
const ENTRIES = ['index.js', 'index.mjs', 'index.ts'];
const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const scalar: Schema = { type: ['string', 'number', 'boolean'] };
const dict = (value: Schema): Schema => ({ type: 'object', additionalProperties: value });
const num = { type: 'number' } as const;
const VALUE_KINDS = ['string', 'number', 'url', 'boolean', 'select', 'list', 'member', 'map'] as const;
const option = object({
  value: str, label: localizedTextSchema, hint: localizedTextSchema, docsUrl: str,
  fill: dict(str), allowedValues: dict(array(str)),
}, ['value', 'label']);
const fieldProps = {
  key: str, label: localizedTextSchema, description: localizedTextSchema, required: bool, hidden: bool,
  minimum: num, maximum: num, integer: bool, unit: { type: 'string' as const, enum: ['days', 'minutes', 'seconds', 'levels', 'items', 'count', 'chars', 'percent'] },
  visibility: { type: 'string' as const, enum: ['system', 'private'] }, readonly: bool, inherited: num, error: localizedTextSchema,
  refreshAction: str, approvalRisk: localizedTextSchema, section: str, managedBy: str,
  default: {}, suggestions: array(option),
  requiredWhen: object({ key: str, value: { type: ['string', 'number', 'boolean', 'array'], items: scalar } }, ['key', 'value']),
  options: array(option),
};
const { visibility: _nestedVisibility, ...recordFieldProps } = fieldProps;
const valueField = object({ ...recordFieldProps, kind: { type: 'string', enum: [...VALUE_KINDS] } }, ['key', 'kind']);
const operationRef = object({ method: str }, ['method']);
const configurationStep = object({
  id: str, label: str, render: { enum: ['button', 'polling'] }, resultRender: str,
  action: operationRef, next: str, rollback: str, cancel: str, timeout: num,
}, ['id', 'label', 'render', 'action']);
export const configField = object({
  ...fieldProps, kind: { type: 'string', enum: [...VALUE_KINDS, 'secret', 'records', 'operation'] },
  recordFields: array(valueField), presets: array(num), recordPresets: array(object({ id: str, label: localizedTextSchema, value: { type: 'object' } }, ['id', 'label', 'value'])),
  actions: array(configurationStep), target: array(str), status: operationRef,
}, ['key', 'kind']);
const variantTest = object({ const: str, enum: array(str) });
const variants = object({
  discriminator: str,
  branches: array(object({
    id: str, when: object({ properties: dict(variantTest), required: array(str) }, ['properties']), fields: array(str),
  }, ['id', 'when', 'fields'])),
}, ['discriminator', 'branches']);
const localizedStep = { ...object({ text: localizedTextSchema, mode: str }, ['text']), type: ['string', 'object'] } as Schema;
const topicSwitch = { ...object({ default: bool, labels: array(str) }), type: ['boolean', 'object'] } as Schema;
const pluginTopicView = object({
  main: str, panel: str, tabs: array(str), preset: str, args: dict(scalar),
}, ['main']);
const manifestSchema: Schema = { ...object({
  pluginId: str, version: str, hostlet: str, name: str, icon: str, console: str,
  foundation: bool, implements: array(str), mcpServers: array(str), scope: { type: 'string', enum: ['topic', 'host'] }, topicSwitch,
  description: localizedTextSchema, title: localizedTextSchema,
  steps: array(localizedStep),
  configuration: array(configField), configurationVariants: variants,
  visibility: { type: 'string' as const, enum: ['system', 'private'] }, approvalRisk: localizedTextSchema,
  // `topic.pinned` is a legacy manifest key tolerated and ignored at runtime so installed external plugins still load.
  topic: object({ title: str, summary: str, pinned: bool, view: pluginTopicView }, ['title', 'summary']),
  runtime: { ...object({ entrypoint: str }), additionalProperties: true },
}, ['pluginId']), additionalProperties: true };

function matches(test: VariantTest, value: string): boolean {
  return 'const' in test ? value === test.const : test.enum.includes(value);
}

function validateVariants(v: ConfigurationVariants, fields: ConfigField[]): void {
  const discriminator = fields.find((field) => field.key === v.discriminator);
  if (discriminator?.kind !== 'select') throw new Error('configurationVariants.discriminator 必须是 select 字段');
  const options = discriminator.options!.map(({ value }) => value);
  for (const branch of v.branches) {
    const test = branch.when.properties[v.discriminator];
    if (Object.keys(branch.when.properties).length !== 1 || !test || Object.keys(test).length !== 1) {
      throw new Error(`配置分支 ${branch.id} 必须以 ${v.discriminator} 的 const 或 enum 作为条件`);
    }
    if (!branch.fields.every((key) => key !== v.discriminator && fields.some((field) => field.key === key))) {
      throw new Error(`配置分支 ${branch.id} 引用了无效的字段`);
    }
  }
  if (!options.every((value) => v.branches.filter((branch) => matches(branch.when.properties[v.discriminator]!, value)).length === 1)) {
    throw new Error('configurationVariants 的每个选项必须匹配一个分支');
  }
}

function validateOperation(field: ConfigField, fields: ConfigField[]): void {
  const { key, actions, target, status } = field;
  if (!actions?.length || actions[0]?.render !== 'button') throw new Error(`${key} 需要以按钮开头的 actions`);
  if (!target || new Set(target).size !== target.length || !target.every((name) => {
    const value = fields.find((one) => one.key === name);
    return value && value.kind !== 'operation' && !value.readonly;
  })) throw new Error(`${key} 的 target 必须列出已声明的可写入值字段`);
  const ids = new Set(actions.map((step) => step.id));
  if (ids.size !== actions.length || actions.some((step) => !FIELD_KEY.test(step.id))) {
    throw new Error(`${key} 有无效或重复的步骤 ID`);
  }
  const validMethod = (ref: OperationRef) => /^[a-z_][a-z0-9_]*\.[a-z_]+$/.test(ref.method);
  if ((status && !validMethod(status)) || actions.some((step) => !validMethod(step.action))) {
    throw new Error(`${key} 的 method 必须引用 entry.op 操作名`);
  }
  for (const step of actions) {
    if ((step.next !== undefined && !ids.has(step.next)) || (step.rollback !== undefined && !ids.has(step.rollback))) {
      throw new Error(`${key}.${step.id} 引用了不存在的 next 或 rollback`);
    }
    if (step.cancel !== undefined && (step.cancel === step.id || actions.find((one) => one.id === step.cancel)?.render !== 'button')) {
      throw new Error(`${key}.${step.id} 的 cancel 必须指向另一个按钮步骤`);
    }
    if (step.render === 'polling' && (!Number.isInteger(step.timeout) || step.timeout! <= 0)) {
      throw new Error(`${key}.${step.id} 需要以秒为单位的正整数 timeout`);
    }
    if (step.resultRender !== undefined && !step.resultRender.trim()) {
      throw new Error(`${key}.${step.id} 的 resultRender 不能为空`);
    }
  }
}

export function validateConfigFields(
  fields: ConfigField[], knownFields: ConfigField[] = fields,
  { nested, dynamicOptions }: { nested?: boolean; dynamicOptions?: boolean } = {},
): void {
  const keys = new Set<string>();
  for (const field of fields) {
    if (!FIELD_KEY.test(field.key) || Object.hasOwn(Object.prototype, field.key) || keys.has(field.key)) {
      throw new Error(`配置字段名无效或重复：${field.key}`);
    }
    keys.add(field.key);
    if (nested && field.visibility !== undefined) throw new Error(`记录子字段 ${field.key} 不支持声明 visibility`);
    if (field.visibility !== undefined && field.visibility !== 'system' && field.visibility !== 'private') throw new Error(`配置项 ${field.key} 的 visibility 只能是 system 或 private`);
    if (field.kind === 'operation') {
      for (const prop of ['default', 'readonly', 'recordFields', 'presets', 'recordPresets', 'options', 'minimum', 'maximum', 'integer', 'unit', 'requiredWhen', 'inherited', 'suggestions']) {
        if (Object.hasOwn(field, prop)) throw new Error(`操作字段 ${field.key} 不支持 ${prop}`);
      }
      validateOperation(field, knownFields);
      continue;
    }
    if (['actions', 'target', 'status'].some((prop) => Object.hasOwn(field, prop))) {
      throw new Error(`配置项 ${field.key} 需要 kind: operation 才能声明操作步骤`);
    }
    if (field.kind === 'select' && !field.options?.length && !dynamicOptions) throw new Error(`${field.key} 需要 options`);
    if (field.kind !== 'number' && (field.minimum !== undefined || field.maximum !== undefined || field.integer !== undefined || field.unit !== undefined || field.presets !== undefined || field.inherited !== undefined)) {
      throw new Error(`${field.key} 只有 number 字段支持 minimum / maximum / integer / unit / presets / inherited`);
    }
    if (field.kind === 'number' && field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum) {
      throw new Error(`${field.key} 的 minimum 不能大于 maximum`);
    }
    if (field.kind !== 'records' && (field.recordFields !== undefined || field.recordPresets !== undefined)) {
      throw new Error(`${field.key} 只有 records 字段支持 recordFields / recordPresets`);
    }
    if (field.kind === 'records') {
      if (!field.recordFields?.length) throw new Error(`${field.key} 需要 recordFields`);
      validateConfigFields(field.recordFields, field.recordFields, { nested: true });
      for (const preset of field.recordPresets ?? []) validateConfigRecord(field.recordFields, preset.value, `${field.key}.${preset.id}`, false);
    }
    if (field.kind === 'secret') {
      if (Object.hasOwn(field, 'default')) throw new Error(`密钥 ${field.key} 不能写在 plugin.yaml 的默认值中`);
      if (field.readonly) throw new Error(`密钥 ${field.key} 不能设为只读`);
    } else {
      if (field.readonly && field.default === undefined) throw new Error(`只读配置项 ${field.key} 需要声明默认值`);
      if (field.default !== undefined) validateConfigValue(field, field.default, `${field.key}.default`);
    }
  }
  for (const field of fields) {
    if (field.kind === 'operation' || !field.requiredWhen) continue;
    const ref = fields.find((one) => one.key === field.requiredWhen!.key);
    if (!ref || ref.kind === 'operation') throw new Error(`${field.key} 的 requiredWhen 引用了未声明的值字段`);
  }
}

/** Return a file strictly inside the package, also checking existing symbolic links. */
export function pluginEntry(dir: string, entrypoint: string, field = 'runtime.entrypoint'): string {
  const inside = (part: string) => part && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
  if (!entrypoint || isAbsolute(entrypoint) || entrypoint.includes('\\') || /^[A-Za-z]:/.test(entrypoint) || entrypoint.includes('\0')) {
    throw new Error(`${field} 必须是插件目录内的相对路径`);
  }
  const path = resolve(dir, entrypoint);
  if (!inside(relative(dir, path))) throw new Error(`${field} 必须在插件目录内`);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`找不到 ${field} 指向的文件：${entrypoint}`);
  if (!inside(relative(realpathSync(dir), realpathSync(path)))) throw new Error(`${field} 必须在插件目录内`);
  return path;
}

export function readPluginPackage(
  dir: string,
  groups: Readonly<Record<string, CapabilityGroup>> = CAPABILITY_GROUPS,
): PluginPackage {
  const file = resolve(dir, 'plugin.yaml');
  let manifest: PluginManifest | undefined;
  let fragment: ConsoleFragment | undefined;
  if (existsSync(file)) {
    try {
      const raw: unknown = parse(readFileSync(file, 'utf8'));
      const problem = check(manifestSchema, raw);
      if (problem) throw new Error(problem);
      manifest = raw as PluginManifest;
      if (!PLUGIN_ID.test(manifest.pluginId)) throw new Error('pluginId 需要使用小写字母、数字、点、下划线或连字符');
      if (manifest.implements !== undefined) {
        const seen = new Set<string>();
        for (const groupId of manifest.implements) {
          const group = capabilityGroup(groupId, groups);
          if (!group) throw new Error(`implements 引用了未声明的能力组：${groupId}`);
          if (seen.has(groupId)) throw new Error(`implements 重复声明了能力组：${groupId}`);
          seen.add(groupId);
        }
      }
      if (manifest.topicSwitch && typeof manifest.topicSwitch === 'object') {
        const labels = manifest.topicSwitch.labels;
        if (labels && (labels.length < 2 || labels.length > 3 || labels.some((label) => !label.trim() || label.trim() !== label))) {
          throw new Error('topicSwitch.labels 需要 2–3 个非空短词');
        }
      }
      if (manifest.icon !== undefined && !PLUGIN_ICON_NAME.test(manifest.icon)) {
        const iconPath = pluginEntry(dir, manifest.icon, 'icon');
        if (!PLUGIN_ICON_EXT.test(iconPath)) throw new Error('icon 需要是图片文件（.svg/.png/.webp/.jpg）或图标名');
      }
      if (manifest.console !== undefined) {
        const pdl = pluginEntry(dir, `${manifest.console}/pdl.json`, 'console');
        const raw: unknown = JSON.parse(readFileSync(pdl, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('console/pdl.json 必须是对象');
        const module = `${manifest.console}/view.mjs`;
        fragment = raw as ConsoleFragment;
        if (existsSync(resolve(dir, module))) {
          fragment.components = { ...fragment.components, module: readFileSync(pluginEntry(dir, module, 'console'), 'utf8') };
        }
      }
      if (manifest.topic && (!manifest.topic.title.trim() || !manifest.topic.summary.trim() || manifest.topic.view && !manifest.topic.view.main.trim())) {
        throw new Error('topic 需要非空的 title、summary；声明 view 时需要非空的 main');
      }
      const fields = manifest.configuration ?? [];
      validateConfigFields(fields);
      if (manifest.configurationVariants) validateVariants(manifest.configurationVariants, fields);
    } catch (error) {
      throw new Error(`plugin.yaml：${errorText(error)}`);
    }
  }
  const entrypoint = manifest?.runtime?.entrypoint ?? ENTRIES.find((file) => existsSync(resolve(dir, file)));
  if (entrypoint === undefined) throw new Error('找不到插件入口 index.js、index.mjs 或 index.ts');
  pluginEntry(dir, entrypoint);
  return { manifest, entrypoint, fragment };
}
