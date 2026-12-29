import type { Schema } from './ops.ts';

export type Scalar = string | number | boolean;
export type FieldValue = Scalar | string[];
export type ConfigRecord = Record<string, FieldValue>;
export type Setting = FieldValue | ConfigRecord[] | Record<string, string>;
export type RequiredWhen = { key: string; value: Scalar | Scalar[] };

export type LocalizedText = string | { default: string; translations?: Record<string, string> };
export type ConfigUnit = 'days' | 'minutes' | 'seconds' | 'levels' | 'items' | 'count' | 'chars' | 'percent';
export type ConfigKind = 'string' | 'number' | 'url' | 'boolean' | 'select' | 'list' | 'member' | 'map' | 'secret' | 'records' | 'operation';

export interface ConfigOption {
  value: string;
  label: LocalizedText;
  hint?: LocalizedText;
  docsUrl?: string;
  fill?: Record<string, string>;
  allowedValues?: Record<string, string[]>;
}

export interface OperationRef { method: string }
export interface ConfigurationStep {
  id: string;
  label: string;
  render: 'button' | 'polling';
  /** Built-in renderer ('img' | 'text' | 'status') or any custom result kind declared via ConsoleFragment.results. */
  resultRender?: string;
  action: OperationRef;
  next?: string;
  rollback?: string;
  cancel?: string;
  timeout?: number;
}

export interface ConfigField {
  key: string;
  kind: ConfigKind;
  label?: LocalizedText;
  description?: LocalizedText;
  default?: unknown;
  visibility?: 'system' | 'private';
  required?: boolean;
  requiredWhen?: RequiredWhen;
  readonly?: boolean;
  hidden?: boolean;
  minimum?: number;
  maximum?: number;
  integer?: boolean;
  unit?: ConfigUnit;
  presets?: number[];
  inherited?: number;
  options?: ConfigOption[];
  suggestions?: ConfigOption[];
  refreshAction?: string;
  error?: LocalizedText;
  recordFields?: ConfigField[];
  recordPresets?: { id: string; label: LocalizedText; value: Record<string, unknown> }[];
  target?: string[];
  actions?: ConfigurationStep[];
  status?: OperationRef;
  approvalRisk?: LocalizedText;
  section?: string;
  managedBy?: string;
  /** Only a person saves it: a member may ask through `host.config_set`, but that card is settled only by the owner (never co-signed). */
  ownerOnly?: boolean;
}

export type VariantTest = { const: string } | { enum: string[] };
export interface ConfigurationVariants {
  discriminator: string;
  branches: { id: string; when: { properties: Record<string, VariantTest> }; fields: string[] }[];
}

export interface ConfigDeclaration {
  scope: string;
  owner: string;
  source?: 'core' | 'builtin' | 'external';
  title?: LocalizedText;
  description?: LocalizedText;
  visibility?: 'system' | 'private';
  approvalRisk?: LocalizedText;
  steps?: (string | { text: LocalizedText; mode?: string })[];
  variants?: ConfigurationVariants;
  fields: ConfigField[];
}

export interface ConfigSaveResult {
  saved: true;
  scope: string;
}

export function localizeText(text: LocalizedText | undefined, lang: string, fallback = ''): string {
  if (text === undefined) return fallback;
  if (typeof text === 'string') return text;
  return text.translations?.[lang] ?? text.default;
}

export function localizedField(field: ConfigField, language: string): ConfigField {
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
    recordFields: field.recordFields?.map((sub) => localizedField(sub, language)),
    recordPresets: field.recordPresets?.map((preset) => ({ ...preset, label: localizeText(preset.label, language, preset.id) })),
  };
}

export function effectiveVisibility(group: Pick<ConfigDeclaration, 'visibility'>, field: Pick<ConfigField, 'visibility'>): 'system' | 'private' {
  return field.visibility ?? group.visibility ?? 'system';
}

export function required(field: ConfigField, valueOf: (key: string) => unknown): boolean {
  if (!field.requiredWhen) return !!field.required;
  const actual = valueOf(field.requiredWhen.key);
  return actual !== undefined && [field.requiredWhen.value].flat().some((value) => String(value) === String(actual));
}

const MAP_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const empty = (value: unknown) => value === undefined || value === null || value === '';

/** The same kinds are checked for declared defaults, preset rows and submitted configuration values. */
export function validateConfigValue(field: ConfigField, value: unknown, at: string): void {
  const invalid = (expected: string): never => { throw new Error(`${at} 需要${expected}`); };
  switch (field.kind) {
    case 'string':
    case 'secret':
    case 'member':
      if (typeof value !== 'string') invalid('文字');
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid('有效数字');
      else if (field.minimum !== undefined && value < field.minimum) invalid(`不小于 ${field.minimum} 的数字`);
      else if (field.maximum !== undefined && value > field.maximum) invalid(`不大于 ${field.maximum} 的数字`);
      else if (field.integer && !Number.isInteger(value)) invalid('整数');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') invalid(' true 或 false');
      break;
    case 'url':
      if (typeof value !== 'string' || !URL.canParse(value) || !['http:', 'https:'].includes(new URL(value).protocol)) invalid(' HTTP 或 HTTPS 网址');
      break;
    case 'select':
      if (!field.options?.some((option) => option.value === value)) invalid('选择清单中声明的值');
      break;
    case 'list':
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) invalid('字符串数组');
      break;
    case 'map':
      if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('键值均为字符串的对象');
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (!MAP_KEY.test(key)) invalid(`键名符合配置键规范的对象（${key} 无效）`);
        if (typeof item !== 'string') invalid('键值均为字符串的对象');
      }
      break;
    case 'records':
      if (!Array.isArray(value)) invalid('记录数组');
      (value as unknown[]).forEach((row, i) => validateConfigRecord(field.recordFields ?? [], row, `${at}[${i}]`, true));
      break;
    case 'operation':
      invalid('可保存的配置值，operation 本身不可写入');
  }
}

export function validateConfigRecord(fields: ConfigField[], raw: unknown, at: string, complete: boolean): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${at} 需要记录对象`);
  const row = raw as Record<string, unknown>;
  for (const key of Object.keys(row)) {
    if (!fields.some((field) => field.key === key)) throw new Error(`${at} 没有声明字段 ${key}`);
  }
  for (const field of fields) {
    const value = Object.hasOwn(row, field.key) ? row[field.key] : field.default;
    if (value === undefined) {
      if (complete && required(field, (key) => Object.hasOwn(row, key) ? row[key] : fields.find((one) => one.key === key)?.default)) throw new Error(`${at}.${field.key} 必填`);
      continue;
    }
    if (complete && required(field, (key) => Object.hasOwn(row, key) ? row[key] : fields.find((one) => one.key === key)?.default) && empty(value)) throw new Error(`${at}.${field.key} 必填`);
    validateConfigValue(field, value, `${at}.${field.key}`);
  }
}

/** Accepts typed JSON values as well as the string encoding used by operation-driven saves. */
export function decodeConfigValue(field: ConfigField, raw: unknown): unknown {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    validateConfigValue(field, raw, field.key);
    return raw;
  }
  if (raw === '' && ['secret', 'url', 'string', 'member'].includes(field.kind)) return null;
  let value: unknown = raw;
  if (field.kind === 'number') value = raw.trim() ? Number(raw) : NaN;
  if (field.kind === 'boolean') value = raw === 'true' ? true : raw === 'false' ? false : undefined;
  if (field.kind === 'list' || field.kind === 'records' || field.kind === 'map') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`${field.key} 需要有效的 JSON`);
    }
  }
  validateConfigValue(field, value, field.key);
  return value;
}

function variantMatches(test: VariantTest, value: unknown): boolean {
  return 'const' in test ? value === test.const : Array.isArray(test.enum) && test.enum.includes(String(value));
}

function activeBranch(variants: ConfigurationVariants | undefined, effective: Record<string, unknown>) {
  if (!variants) return undefined;
  const value = effective[variants.discriminator];
  return variants.branches.find((branch) => {
    const test = branch.when.properties[variants.discriminator];
    return test && variantMatches(test, value);
  });
}

/**
 * Validate the effective state produced by a batch, not each row in isolation. The two intentionally valid
 * empty shapes are an untouched group and a disconnected operation target; everything else is checked strictly.
 */
export function validateBatchEffective(
  declaration: Pick<ConfigDeclaration, 'fields' | 'variants'>,
  existingValues: Record<string, unknown>,
  existingSecrets: Record<string, unknown>,
  updates: Record<string, unknown>,
  opts: { operationField?: ConfigField; keys?: ReadonlySet<string> } = {},
): void {
  const fields = declaration.fields.filter((field) => field.kind !== 'operation');
  const effective: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) effective[field.key] = field.default;
    const existing = field.kind === 'secret' ? existingSecrets[field.key] : existingValues[field.key];
    if (existing !== undefined) effective[field.key] = existing;
    if (Object.hasOwn(updates, field.key)) {
      if (updates[field.key] === null) delete effective[field.key];
      else effective[field.key] = updates[field.key];
    }
  }

  const { keys } = opts;
  const checked = keys ? fields.filter((field) => keys.has(field.key)) : fields;
  const unconfigured = checked.every((field) => {
    if (field.default !== undefined) return true;
    if (field.kind === 'secret') return empty(effective[field.key]);
    return empty(effective[field.key]);
  });
  if (unconfigured) return;

  const target = opts.operationField?.target ?? [];
  if (opts.operationField && target.length) {
    const targetFields = target.map((key) => declaration.fields.find((field) => field.key === key)).filter((field): field is ConfigField => !!field);
    const disconnected = targetFields.every((field) => {
      if (field.kind === 'secret') return empty(effective[field.key]);
      if (field.kind === 'string' && field.default === undefined) return empty(effective[field.key]);
      return true;
    });
    if (disconnected) return;
  }

  const branch = activeBranch(declaration.variants, effective);
  const claimed = new Set(declaration.variants?.branches.flatMap((one) => one.fields) ?? []);
  const branchFields = new Set(branch?.fields ?? []);
  for (const field of checked) {
    if (declaration.variants && claimed.has(field.key) && !branchFields.has(field.key)) continue;
    if (required(field, (key) => effective[key]) && empty(effective[field.key])) {
      throw new Error(`${field.key} 必填`);
    }
  }
}

export const localizedTextSchema: Schema = {
  type: ['string', 'object'],
  properties: { default: { type: 'string' }, translations: { type: 'object', additionalProperties: { type: 'string' } } },
  required: ['default'],
  additionalProperties: false,
};
