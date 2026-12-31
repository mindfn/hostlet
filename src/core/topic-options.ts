import type { TopicOptionGroup, TopicOptions } from '../sdk/contracts.ts';
import type { Topic } from './types.ts';
import { localizedField, localizeText, validateBatchEffective, validateConfigValue, type ConfigField, type Setting } from './config-schema.ts';
import { HttpError } from './entry.ts';
import { array, check, object } from './ops.ts';
import { configField, validateConfigFields } from './plugins/plugin-manifest.ts';

type Values = Record<string, Setting>;
const visible = (field: ConfigField) => !field.hidden;

/** Private siblings of the public fields in topic.json. Neither belongs in a tree change. */
export interface StoredOptions {
  options: Record<string, Values>;
  optionVersions: Record<string, number>;
}

export interface OptionEdit {
  options?: Record<string, Record<string, unknown>>;
  optionVersions?: Record<string, number>;
}

// A record is replaced as a whole. Its write restriction belongs on the outer field.
const groupFields = array(object({ ...configField.properties, ownerOnly: { type: 'boolean' } }, configField.required));

function checkFields(fields: ConfigField[]) {
  for (const field of fields) {
    if (field.kind === 'secret' || field.kind === 'operation' || field.managedBy || field.visibility === 'private') {
      throw new Error(`主题设置不支持私有字段、密钥或操作：${field.key}`);
    }
    if (field.recordFields) checkFields(field.recordFields);
  }
}

export function makeTopicOptions(host: {
  need(id: string): Topic;
  enabled(topic: Topic, plugin: string): boolean;
  commit(topic: Topic, snapshot: StoredOptions): void;
  refresh(topic: Topic): void;
}) {
  const groups = new Map<string, TopicOptionGroup>();
  const stored = new Map<string, StoredOptions>();
  const applies = (plugin: string, group: TopicOptionGroup, topic: Topic) =>
    host.enabled(topic, plugin) && (!group.when || group.when(structuredClone(topic)) === true);
  const valuesOf = (id: string, plugin: string): Values => {
    const options = stored.get(id)?.options;
    return options && Object.hasOwn(options, plugin) ? options[plugin]! : {};
  };
  const versionOf = (id: string, plugin: string) => {
    const versions = stored.get(id)?.optionVersions;
    return versions && Object.hasOwn(versions, plugin) ? versions[plugin]! : 0;
  };
  const fieldsFor = (plugin: string, group: TopicOptionGroup, topic: Topic) => {
    if (!group.resolve) return group.fields;
    const resolved = group.resolve(structuredClone(topic), structuredClone(valuesOf(topic.id, plugin)));
    return group.fields.map((field) => {
      const extra = resolved[field.key];
      if (!extra) return field;
      // Dynamic presentation cannot change the key, kind, ownership or write protection.
      return {
        ...field, options: extra.options ?? field.options, error: extra.error ?? field.error,
        description: extra.description ?? field.description, readonly: field.readonly || extra.readonly,
        hidden: field.hidden || extra.hidden,
      };
    });
  };

  /** No writes until every group and the containing topic have been validated. */
  function prepare(topic: Topic, edit: OptionEdit, origin: 'owner' | 'member' | 'plugin'): StoredOptions | undefined {
    if (!edit.options || !Object.keys(edit.options).length) return;
    const changes = Object.entries(edit.options);
    if (origin === 'member' && changes.some(([id, updates]) =>
      groups.get(id)?.fields.some((field) => field.ownerOnly && Object.hasOwn(updates, field.key)))) {
      throw new HttpError(403, '只有机主可以修改此主题设置');
    }
    const current = stored.get(topic.id);
    const next: StoredOptions = { options: { ...current?.options }, optionVersions: { ...current?.optionVersions } };
    for (const [plugin, updates] of changes) {
      const group = groups.get(plugin);
      if (!group) throw new HttpError(400, `未注册的主题设置组：${plugin}`);
      const keys = Object.keys(updates);
      if (!keys.length) throw new HttpError(400, '主题设置改动不能为空');
      const reset = origin === 'plugin' && keys.every((key) => updates[key] === null);
      const version = versionOf(topic.id, plugin);
      if (edit.optionVersions?.[plugin] !== version) throw new HttpError(409, '主题设置已变化，请重新核对');
      // A plugin must still be able to revoke a value after it stops applying or the topic is trashed.
      if (!reset && (topic.archivedAt !== null || topic.deletedAt !== null || !applies(plugin, group, topic))) {
        throw new HttpError(409, '该主题设置当前不可用');
      }
      const fields = reset ? group.fields : fieldsFor(plugin, group, topic);
      const existing = valuesOf(topic.id, plugin);
      const values = { ...existing };
      for (const key of keys) {
        const field = fields.find((f) => f.key === key);
        if (!field || (origin !== 'plugin' && field.hidden)) throw new HttpError(400, `未知主题设置字段：${key}`);
        if (!reset && field.readonly) throw new HttpError(403, `主题设置只读：${key}`);
        const value = updates[key];
        if (value === null) delete values[key];
        else {
          validateConfigValue(field, value, key);
          values[key] = structuredClone(value) as Setting;
        }
      }
      // An absent control cannot be required or activate requiredWhen through a stored value.
      if (!reset) validateBatchEffective({ fields: fields.filter(visible) }, existing, {}, updates);
      if (Object.keys(values).length) next.options[plugin] = values;
      else delete next.options[plugin];
      next.optionVersions[plugin] = version + 1;
    }
    return next;
  }

  function declare(plugin: string, declaration: TopicOptionGroup) {
    if (groups.has(plugin)) throw new Error(`重复注册主题设置：${plugin}`);
    const problem = check(groupFields, declaration.fields, 'fields');
    if (problem) throw new Error(problem);
    checkFields(declaration.fields);
    validateConfigFields(declaration.fields, declaration.fields, { dynamicOptions: !!declaration.resolve });
    const group = { ...declaration, fields: structuredClone(declaration.fields) };
    groups.set(plugin, group);
    const need = (id: string) => {
      if (groups.get(plugin) !== group) throw new HttpError(409, '主题配置声明已撤回');
      return host.need(id);
    };
    const access: TopicOptions = {
      read(id) {
        const topic = need(id);
        const values = applies(plugin, group, topic) ? structuredClone(valuesOf(id, plugin)) : {};
        return { values, version: versionOf(id, plugin) };
      },
      patch(id, updates, version) {
        const topic = need(id);
        const next = prepare(topic, { options: { [plugin]: updates }, optionVersions: { [plugin]: version } }, 'plugin');
        if (next) host.commit(topic, next);
      },
      refresh(id) { host.refresh(need(id)); },
    };
    return { access, dispose() { if (groups.get(plugin) === group) groups.delete(plugin); } };
  }

  function form(topic: Topic, language: string) {
    return [...groups].flatMap(([plugin, group]) => {
      if (!applies(plugin, group, topic)) return [];
      const values = valuesOf(topic.id, plugin);
      const fields = fieldsFor(plugin, group, topic).filter(visible).map((field) => ({
        ...localizedField(field, language), value: values[field.key] ?? field.default ?? null,
      }));
      return fields.length ? [{
        plugin, title: localizeText(group.title, language, plugin), version: versionOf(topic.id, plugin), fields,
      }] : [];
    });
  }
  return { stored, declare, form, prepare };
}
