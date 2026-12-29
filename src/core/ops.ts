/**
 * What the host can be asked to do is declared once (`entry.op`). The parts of that which only compute are here:
 * checking arguments against a declaration, making the arguments of an HTTP request, and the OpenAPI document.
 */

/** The part of JSON Schema the declarations use. Anything else in a schema is carried along and not checked. */
type Type = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';
export interface Schema {
  /** One type, or several the value may be one of (`['boolean', 'null']`). */
  type?: Type | readonly Type[];
  title?: string;
  description?: string;
  properties?: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties?: boolean | Schema;
  enum?: readonly unknown[];
  const?: unknown;
  oneOf?: readonly Schema[];
  anyOf?: readonly Schema[];
  items?: Schema;
  /** The id of a member. On the way in a handle will do as well. An `output` says it too: whoever shows the result on another host reads it there. */
  member?: true;
  /** Optional GET display hint. Omitting it must preserve scope, filters, position and permissions. */
  projection?: true;
  /** A field a person fills in through the console. */
  secret?: true;
  /** What this field changes is this host's own, whatever the operation is about (`Op.scope`). */
  scope?: 'host';
  [more: string]: unknown;
}

type ObjectSchema<P, R> = { type: 'object'; properties: P; required: R; additionalProperties: false };

/** An object with these fields and no others. */
export function object(): ObjectSchema<{}, []>;
export function object<const P extends Record<string, Schema>>(properties: P): ObjectSchema<P, []>;
export function object<const P extends Record<string, Schema>, const R extends readonly (keyof P & string)[]>(
  properties: P, required: R,
): ObjectSchema<P, R>;
export function object(properties: Record<string, Schema> = {}, required: readonly string[] = []): Schema {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const array = <const S extends Schema>(items: S) => ({ type: 'array' as const, items });

type RequiredBy<S> = S extends { required: readonly (infer K)[] } ? K : never;
type Fields<P extends Record<string, Schema>, Required> =
  { -readonly [K in keyof P as K extends Required ? K : never]: FromSchema<P[K]> } &
  { -readonly [K in keyof P as K extends Required ? never : K]?: FromSchema<P[K]> };

type ValueOf<T, S> =
  T extends 'string' ? string :
  T extends 'number' | 'integer' ? number :
  T extends 'boolean' ? boolean :
  T extends 'null' ? null :
  T extends 'array' ? S extends { items: infer I extends Schema } ? FromSchema<I>[] : unknown[] :
  T extends 'object' ? (
    S extends { properties: infer P extends Record<string, Schema> } ? Fields<P, RequiredBy<S>> :
    S extends { additionalProperties: infer V extends Schema } ? Record<string, FromSchema<V>> :
    S extends { patternProperties: { '.*': infer V extends Schema } } ? Record<string, FromSchema<V>> :
    Record<string, unknown>
  ) : unknown;

type ChoiceValue<S, O extends Schema> = O extends { type: unknown } ? FromSchema<O> :
  S extends { properties: infer P extends Record<string, Schema> } ? Fields<P, RequiredBy<S> | RequiredBy<O>> :
  FromSchema<O>;

/** The type of a value described by a literal operation schema. */
export type FromSchema<S extends Schema> =
  S extends { const: infer C } ? C :
  S extends { enum: readonly (infer E)[] } ? E :
  S extends { oneOf: readonly (infer O extends Schema)[] } ? ChoiceValue<S, O> :
  S extends { anyOf: readonly (infer O extends Schema)[] } ? ChoiceValue<S, O> :
  S extends { type: readonly (infer T)[] } ? ValueOf<T, S> :
  S extends { type: infer T } ? ValueOf<T, S> : unknown;

const NAMES: Record<string, string> = { string: '一段文字', number: '数字', integer: '整数', boolean: 'true 或 false', object: '对象', array: '数组', null: 'null' };
const fits = (type: Type, value: unknown): boolean =>
  type === 'null' ? value === null
    : type === 'array' ? Array.isArray(value)
      : type === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value)
        : type === 'integer' ? Number.isInteger(value)
          : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
            : typeof value === type;

/** What is wrong with a value against a schema, in words: the first thing found. Nothing when it fits. */
export function check(schema: Schema, value: unknown, at = '', forMember = false): string | undefined {
  const where = at || '参数';
  if (forMember && schema.secret) return `${where} 是密钥。可用 fill 请机主在控制台的审批卡里填写`;
  const types = schema.type ? [schema.type].flat() : [];
  if (types.length && !types.some((type) => fits(type, value))) return `${where} 要是${types.map((type) => NAMES[type]).join('或 ')}`;
  if (schema.enum && !schema.enum.includes(value)) return `${where} 只能是 ${schema.enum.map((one) => JSON.stringify(one)).join('、')}`;
  if (Array.isArray(value) && schema.items) {
    for (const [i, item] of value.entries()) {
      const problem = check(schema.items, item, `${at}[${i}]`, forMember);
      if (problem) return problem;
    }
  }
  if (fits('object', value) && (!types.length || types.includes('object'))) {
    const given = value as Record<string, unknown>;
    const known = schema.properties ?? {};
    const name = (key: string) => (at ? `${at}.${key}` : key);
    for (const key of schema.required ?? []) if (!Object.hasOwn(given, key) || given[key] === undefined) return `缺少 ${name(key)}`;
    for (const [key, one] of Object.entries(given)) {
      if (one === undefined) continue;
      const field = Object.hasOwn(known, key) ? known[key] : schema.additionalProperties;
      if (typeof field === 'object') {
        const problem = check(field, one, name(key), forMember);
        if (problem) return problem;
      } else if (field === false) {
        const fields = Object.keys(known).filter((key) => !forMember || !known[key]?.secret);
        return `没有 ${name(key)} 这个参数${fields.length ? `（有的是：${fields.join('、')}）` : '（它不带参数）'}`;
      }
    }
  }
  if (schema.anyOf?.length) {
    const problems = schema.anyOf.map((branch) => check(branch, value, at, forMember));
    if (problems.every((problem) => problem !== undefined)) {
      const requiredOnly = schema.anyOf.every((branch) =>
        branch.required?.length && !branch.type && !branch.properties && !branch.enum && !branch.items && !branch.anyOf);
      if (requiredOnly) {
        const name = (key: string) => (at ? `${at}.${key}` : key);
        const groups = schema.anyOf.map((branch) => {
          const keys = branch.required!.map(name);
          return keys.length > 1 ? `同时提供 ${keys.join('、')}` : keys[0]!;
        });
        return `缺少 ${groups.join('，或')}`;
      }
      return problems[0];
    }
  }
  return undefined;
}

/** Resolve member references where the declaration asks for them. Leave other values for the schema check. */
export function memberArgs({ member, properties, items }: Schema, value: unknown, idOf: (handle: string) => string): unknown {
  if (member && typeof value === 'string') return idOf(value);
  if (items && Array.isArray(value)) return value.map((one) => memberArgs(items, one, idOf));
  if (properties && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, one]) => {
      const field = properties[key];
      return [key, field ? memberArgs(field, one, idOf) : one];
    }));
  }
  return value;
}

/**
 * The arguments of an HTTP request: what is in the address after `?` (text there is made the number or boolean
 * the declaration asks for), then the JSON body, then the parameters in the path.
 */
export function httpArgs(schema: Schema, params: Record<string, string>, query: URLSearchParams, body: unknown): Record<string, unknown> {
  const asked: Record<string, unknown> = {};
  for (const [key, text] of query) {
    const type = schema.properties?.[key]?.type;
    asked[key] = (type === 'number' || type === 'integer') && text.trim() && !Number.isNaN(Number(text)) ? Number(text)
      : type === 'boolean' && (text === 'true' || text === 'false') ? text === 'true'
        : text;
  }
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body) || Buffer.isBuffer(body))) throw new Error('请求体要是一个 JSON 对象');
  return { ...asked, ...(body as Record<string, unknown> | undefined), ...params };
}

/** What a declaration says about the topic an operation is done to (see `Op` in entry.ts). */
export interface TopicArg {
  topic?: string;
  reach?: 'own' | 'below' | 'any';
  named?: true;
}

/**
 * The arguments as a member is shown them. The topic an operation is done to is the member's own, so that argument
 * is not there; where the declaration lets a member point further, it is there and says how far. Member fields
 * describe accepted member references.
 */
export function memberInput({ member, secret: _secret, ...input }: Schema, { topic, reach, named }: TopicArg = {}): Schema {
  if (member) input.description = [input.description, '成员 ID 或句柄，例如 @kimi'].filter(Boolean).join('。');
  if (input.items) input.items = memberInput(input.items);
  const filterAnyOf = (branches: readonly Schema[] | undefined, keep: (key: string) => boolean) =>
    branches?.map((branch) => (branch.required ? { ...branch, required: branch.required.filter(keep) } : branch));
  if (input.properties) {
    const properties = input.properties;
    if (input.required) input.required = input.required.filter((key) => !properties[key]?.secret);
    if (input.anyOf) input.anyOf = filterAnyOf(input.anyOf, (key) => !properties[key]?.secret);
    input.properties = Object.fromEntries(Object.entries(properties).filter(([, field]) => !field.secret).map(([key, field]) => [key, memberInput(field)]));
  }
  const arg = topic ? input.properties?.[topic] : undefined;
  if (!topic || !arg) return input;
  const keepTopic = (key: string) => key !== topic || !!(reach && named);
  const required = (input.required ?? []).filter(keepTopic);
  const anyOf = filterAnyOf(input.anyOf, keepTopic);
  if (!reach) return { ...input, properties: Object.fromEntries(Object.entries(input.properties!).filter(([key]) => key !== topic)), required, ...(anyOf ? { anyOf } : {}) };
  const how = [
    named ? '' : '不填就是你所在的主题',
    reach === 'own' ? '可直接操作你所在的主题。其他主题要人批准，用 host_invoke 带 why 提请' : '',
    reach === 'below' ? '可直接操作你所在的主题和它下面的主题。范围之外要人批准，用 host_invoke 带 why 提请' : '',
  ];
  return { ...input, properties: { ...input.properties, [topic]: { ...arg, description: [arg.description, ...how].filter(Boolean).join('；') } }, required, ...(anyOf ? { anyOf } : {}) };
}

export type HttpBinding = readonly [method: string, pattern: string];

/** What of a declaration the document needs. */
export interface Described {
  name: string;
  about: string;
  input: Schema;
  output?: Schema;
  sdk?: true;
  http: HttpBinding;
  agent?: true | 'approve';
}

/** The OpenAPI 3.1 document of the declared operations. Its schemas are JSON Schema, so the declarations go in as they are. */
export function openapi(groups: { name: string; about: string }[], ops: Described[], info: { title: string; version: string }): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of ops) {
    const [method, pattern] = op.http;
    const inPath = pattern.split('/').filter((part) => part.startsWith(':')).map((part) => part.slice(1));
    const rest = Object.entries(op.input.properties ?? {}).filter(([key]) => !inPath.includes(key));
    const required = (op.input.required ?? []).filter((key) => !inPath.includes(key));
    const anyOf = op.input.anyOf?.map((branch) => (branch.required
      ? { ...branch, required: branch.required.filter((key) => !inPath.includes(key)) }
      : branch));
    const bodyRequired = required.length > 0 || (!!anyOf?.length && anyOf.every((branch) => (branch.required?.length ?? 0) > 0));
    const inQuery = method === 'GET' || method === 'DELETE';
    (paths[pattern.replace(/:([^/]+)/g, '{$1}')] ??= {})[method.toLowerCase()] = {
      operationId: op.name,
      tags: [op.name.split('.')[0]],
      summary: op.about,
      ...(op.agent ? { 'x-agent': op.agent } : {}),
      ...(op.sdk ? { 'x-sdk': true } : {}),
      parameters: [
        ...inPath.map((key) => ({ name: key, in: 'path', required: true, schema: op.input.properties?.[key] ?? { type: 'string' } })),
        ...(inQuery ? rest.map(([key, schema]) => ({ name: key, in: 'query', required: required.includes(key), schema })) : []),
      ],
      ...(!inQuery && rest.length ? { requestBody: { required: bodyRequired, content: { 'application/json': { schema: { type: 'object', properties: Object.fromEntries(rest), required, ...(anyOf ? { anyOf } : {}), additionalProperties: false } } } } } : {}),
      responses: {
        200: {
          description: '结果，JSON',
          ...(op.output ? { content: { 'application/json': { schema: op.output } } } : {}),
        },
        400: { description: '参数不对，或这件事现在做不了：{ error }' },
      },
    };
  }
  return { openapi: '3.1.0', info, tags: groups.map(({ name, about }) => ({ name, description: about })), paths };
}
