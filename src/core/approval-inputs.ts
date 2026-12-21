import { ArgsError } from './entry.ts';
import type { Schema } from './ops.ts';
import type { ApprovalInput, FillRequest } from './types.ts';

/** Rebuild just this operation's input schema for a proposal or its owner submission.
 * The stored step always contains the original, public arguments. */
export function prepareInputs(
  schema: Schema, raw: unknown, requested: readonly FillRequest[], topic: string | undefined,
  dynamic: ((keys: string[]) => Schema | undefined) | undefined, values?: Record<string, string>,
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ArgsError('操作参数须为对象');
  const args = structuredClone(raw) as Record<string, unknown>;
  const projected = structuredClone(schema);
  const inputs: ApprovalInput[] = [];
  const paths = new Set<string>();
  for (const request of requested) {
    const { path } = request;
    if (!path.startsWith('/') || /~(?![01])/.test(path)) throw new ArgsError('补填路径使用 JSON Pointer，例如 /env');
    const keys = path.slice(1).split('/').map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
    if (keys[0] === topic || keys.some((key) => !key || ['__proto__', 'prototype', 'constructor'].includes(key))) {
      throw new ArgsError('这条路径不能用于补填');
    }
    if (paths.has(path)) throw new ArgsError(`重复的补填字段 ${path}`);
    paths.add(path);
    let parent = projected;
    let data = args;
    for (const key of keys.slice(0, -1)) {
      const child = parent.properties?.[key];
      const objectType = child?.type === 'object' || (Array.isArray(child?.type) && child.type.includes('object'));
      if (!objectType || child?.secret) throw new ArgsError(`不是声明的对象字段：${path}`);
      if (!Object.hasOwn(data, key)) data[key] = {};
      const next = data[key];
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new ArgsError(`补填路径的上级不是对象：${path}`);
      data = next as Record<string, unknown>;
      parent = child;
    }
    const key = keys.at(-1)!;
    const field = parent.properties?.[key] ?? dynamic?.(keys);
    if (field?.type !== 'string' || field.member) throw new ArgsError(`只能补填操作声明的文本或密钥字段：${path}`);
    if (Object.hasOwn(data, key)) throw new ArgsError(`${path} 已经预填`);
    const input: ApprovalInput = {
      path, label: request.label?.trim() || field.title || key,
      description: request.description?.trim() || field.description,
      required: !!(request.required || parent.required?.includes(key)), secret: !!field.secret,
      ...(field.format === 'key-value-lines' && { format: 'key-value-lines' }),
    };
    inputs.push(input);
    parent.properties = { ...parent.properties, [key]: field };
    if (values === undefined) {
      parent.required = parent.required?.filter((one) => one !== key);
      if (parent.anyOf) {
        parent.anyOf = parent.anyOf.map((branch) => (branch.required
          ? { ...branch, required: branch.required.filter((one) => one !== key) }
          : branch));
      }
      continue;
    }
    if ('secret' in request && (request.secret !== input.secret || ('format' in request ? request.format : undefined) !== input.format)) {
      throw new ArgsError(`${path} 的声明已变化，请重新提请`);
    }
    const value = Object.hasOwn(values, path) ? values[path] : undefined;
    if (value === undefined || !value.trim()) {
      if (input.required) throw new ArgsError(`请填写「${input.label}」`);
      continue;
    }
    data[key] = value;
    // All other fields retain their member-facing secret check.
    parent.properties[key] = { ...field, secret: undefined };
  }
  if (values && Object.keys(values).some((key) => !paths.has(key))) throw new ArgsError('提交含有卡上未声明的字段');
  return { args, schema: projected, inputs };
}
