import { isDeepStrictEqual } from 'node:util';
import { ArgsError } from '../core/entry.ts';
import type { Schema } from '../core/ops.ts';

export type PathSegment = string | number;

export interface LeafCondition {
  path?: string;
  exists?: boolean;
  truthy?: boolean;
  equals?: unknown;
  notEquals?: unknown;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  contains?: string | number | boolean;
  matches?: string;
}

export interface Condition extends LeafCondition {
  all?: Condition[];
  any?: Condition[];
  not?: Condition;
}

const LEAF_OPERATORS = ['exists', 'truthy', 'equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'contains', 'matches'] as const;
const NUMERIC_OPERATORS = ['gt', 'gte', 'lt', 'lte'] as const;
const GROUP_KEYS = ['all', 'any', 'not'] as const;
const ALLOWED_NODE_KEYS = new Set<string>(['path', ...LEAF_OPERATORS, ...GROUP_KEYS]);
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PATH_LENGTH = 200;
const MAX_REGEX_LENGTH = 256;
const MAX_MATCH_INPUT_CHARS = 4096;
const MAX_GROUP_CLAUSES = 16;
const MAX_DEPTH = 3;
const MAX_NODES = 32;

const leafConditionProps = {
  path: {
    type: 'string' as const,
    description: '对返回值取值的安全只读路径（支持点分路径、数组下标 [0] / .0 以及数组/字符串/对象的 .length，如 json.a.b.c.length、json.items[0].status）；省略时检查根返回值',
  },
  exists: { type: 'boolean' as const, description: '判断目标路径是否存在（非 undefined）' },
  truthy: { type: 'boolean' as const, description: '按真值/非空判断（空串、空数组、空对象、0、false、null、undefined 为假）；未指定其他比较符时默认 truthy: true' },
  equals: { description: '与目标值深度严格相等（任意 JSON 值）' },
  notEquals: { description: '与目标值不相等（任意 JSON 值）' },
  gt: { type: 'number' as const, description: '数值大于' },
  gte: { type: 'number' as const, description: '数值大于等于' },
  lt: { type: 'number' as const, description: '数值小于' },
  lte: { type: 'number' as const, description: '数值小于等于' },
  contains: { type: ['string', 'number', 'boolean'] as const, description: '字符串包含子串，或数组包含该元素' },
  matches: { type: 'string' as const, description: '字符串匹配正则表达式（最长 256 字符，仅对前 4096 字符匹配并拒绝嵌套量词）' },
} satisfies Record<string, Schema>;

export const conditionSchema = {
  type: 'object' as const,
  description: '安全只读声明式条件（无 eval）：支持单条路径比较，或用 all（且）/ any（或）/ not（非）组合多字段判断（最多嵌套 3 层）。',
  properties: {
    ...leafConditionProps,
    all: {
      type: 'array' as const,
      items: { type: 'object' as const, description: '子条件（与 condition 结构相同，最多嵌套 3 层）' },
      description: '所有子条件同时满足（逻辑与，1–16 条）',
    },
    any: {
      type: 'array' as const,
      items: { type: 'object' as const, description: '子条件（与 condition 结构相同，最多嵌套 3 层）' },
      description: '任一子条件满足（逻辑或，1–16 条）',
    },
    not: {
      type: 'object' as const,
      description: '对子条件取反（逻辑非，与 condition 结构相同，最多嵌套 3 层）',
    },
  },
  additionalProperties: false,
} satisfies Schema;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reject nested quantifiers such as `(a+)+` or `([a-z]+)*` that can cause catastrophic backtracking. */
function hasNestedQuantifier(pattern: string): boolean {
  const frames: boolean[] = [];
  let inClass = false;
  let lastWasQuantifiedGroup = false;
  let lastAtomIsQuantifiable = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i++;
      lastWasQuantifiedGroup = false;
      lastAtomIsQuantifiable = !inClass;
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
        lastWasQuantifiedGroup = false;
        lastAtomIsQuantifiable = true;
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      lastWasQuantifiedGroup = false;
      lastAtomIsQuantifiable = false;
      continue;
    }
    if (ch === '(') {
      frames.push(false);
      lastWasQuantifiedGroup = false;
      lastAtomIsQuantifiable = false;
      continue;
    }
    if (ch === ')') {
      const innerQuantified = frames.pop() ?? false;
      if (innerQuantified && frames.length) frames[frames.length - 1] = true;
      lastWasQuantifiedGroup = innerQuantified;
      lastAtomIsQuantifiable = true;
      continue;
    }
    if (ch === '*' || ch === '+') {
      if (lastWasQuantifiedGroup) return true;
      if (frames.length) frames[frames.length - 1] = true;
      lastWasQuantifiedGroup = false;
      lastAtomIsQuantifiable = false;
      continue;
    }
    if (ch === '{' && lastAtomIsQuantifiable) {
      const close = pattern.indexOf('}', i + 1);
      if (close > i + 1 && /^\d+(?:,\d*)?$/.test(pattern.slice(i + 1, close))) {
        if (lastWasQuantifiedGroup) return true;
        if (frames.length) frames[frames.length - 1] = true;
        i = close;
        lastWasQuantifiedGroup = false;
        lastAtomIsQuantifiable = false;
        continue;
      }
    }
    if (ch === '?') {
      lastWasQuantifiedGroup = false;
      lastAtomIsQuantifiable = false;
      continue;
    }
    lastWasQuantifiedGroup = false;
    lastAtomIsQuantifiable = ch !== '|' && ch !== '^' && ch !== '$';
  }
  return false;
}

/** Parse a safe read-only JSON path such as `json.a.b.c.length` or `json.items[0].status`. */
export function parseConditionPath(path: string, label = 'path'): PathSegment[] {
  if (typeof path !== 'string') throw new ArgsError(`${label} 必须是字符串`);
  const trimmed = path.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) {
    throw new ArgsError(`${label} 长度须在 1 到 ${MAX_PATH_LENGTH} 之间`);
  }
  const segments: PathSegment[] = [];
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === '[') {
      const close = trimmed.indexOf(']', i + 1);
      if (close < 0) throw new ArgsError(`${label} 格式不合法：${path}`);
      const inside = trimmed.slice(i + 1, close);
      if (!/^\d+$/.test(inside)) throw new ArgsError(`${label} 数组下标须为非负整数：${path}`);
      const index = Number(inside);
      if (!Number.isSafeInteger(index)) throw new ArgsError(`${label} 数组下标超出范围：${path}`);
      segments.push(index);
      i = close + 1;
      if (i < trimmed.length) {
        if (trimmed[i] === '.') {
          i++;
          if (i >= trimmed.length || trimmed[i] === '.' || trimmed[i] === '[') {
            throw new ArgsError(`${label} 格式不合法：${path}`);
          }
        } else if (trimmed[i] !== '[') {
          throw new ArgsError(`${label} 格式不合法：${path}`);
        }
      }
      continue;
    }
    let end = i;
    while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[') {
      if (trimmed[end] === ']') throw new ArgsError(`${label} 格式不合法：${path}`);
      end++;
    }
    const seg = trimmed.slice(i, end);
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) {
      throw new ArgsError(`${label} 格式不合法：${path}`);
    }
    segments.push(seg);
    i = end;
    if (i < trimmed.length && trimmed[i] === '.') {
      i++;
      if (i >= trimmed.length || trimmed[i] === '.' || trimmed[i] === '[') {
        throw new ArgsError(`${label} 格式不合法：${path}`);
      }
    }
  }
  if (!segments.length) throw new ArgsError(`${label} 不能为空`);
  return segments;
}

/** Read a nested value from a JSON-compatible object safely without prototype traversal. */
export function readConditionPath(root: unknown, path: string | readonly PathSegment[]): unknown {
  const segments = typeof path === 'string' ? parseConditionPath(path) : path;
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
      continue;
    }
    if (Array.isArray(current)) {
      if (segment === 'length') {
        current = current.length;
        continue;
      }
      if (/^\d+$/.test(segment)) {
        current = current[Number(segment)];
        continue;
      }
      return undefined;
    }
    if (typeof current === 'string') {
      if (segment === 'length') {
        current = current.length;
        continue;
      }
      return undefined;
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>;
      if (Object.hasOwn(record, segment)) {
        current = record[segment];
        continue;
      }
      if (segment === 'length') {
        current = Object.keys(record).length;
        continue;
      }
      return undefined;
    }
    return undefined;
  }
  return current;
}

function cleanNode(raw: unknown, label: string, depth: number, budget: { count: number }): Condition {
  if (!isPlainObject(raw)) throw new ArgsError(`${label} 必须是条件对象`);
  if (depth > MAX_DEPTH) throw new ArgsError(`${label} 嵌套层数不能超过 ${MAX_DEPTH} 层`);
  if (++budget.count > MAX_NODES) throw new ArgsError(`${label} 条件节点总数不能超过 ${MAX_NODES} 个`);

  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined && !ALLOWED_NODE_KEYS.has(key)) {
      throw new ArgsError(`${label} 包含未知字段：${key}`);
    }
  }

  const cond = raw as Condition;
  const activeGroups = GROUP_KEYS.filter((key) => cond[key] !== undefined);
  const hasLeafField = cond.path !== undefined || LEAF_OPERATORS.some((key) => cond[key] !== undefined);

  if (activeGroups.length > 1) {
    throw new ArgsError(`${label} 不能同时指定 ${activeGroups.join(' 和 ')}`);
  }
  if (activeGroups.length === 1) {
    if (hasLeafField) {
      throw new ArgsError(`${label} 使用 ${activeGroups[0]} 时不能同时混用单条条件字段`);
    }
    const group = activeGroups[0]!;
    if (group === 'not') {
      return { not: cleanNode(cond.not, `${label}.not`, depth + 1, budget) };
    }
    const clauses = cond[group];
    if (!Array.isArray(clauses) || clauses.length < 1 || clauses.length > MAX_GROUP_CLAUSES) {
      throw new ArgsError(`${label}.${group} 须包含 1 到 ${MAX_GROUP_CLAUSES} 条子条件`);
    }
    const cleaned = clauses.map((item, i) => cleanNode(item, `${label}.${group}[${i}]`, depth + 1, budget));
    return group === 'all' ? { all: cleaned } : { any: cleaned };
  }

  if (!hasLeafField) {
    throw new ArgsError(`${label} 至少需要指定 path 或一个比较条件`);
  }
  const out: LeafCondition = {};
  if (cond.path !== undefined) {
    parseConditionPath(cond.path, `${label}.path`);
    out.path = cond.path.trim();
  }
  if (cond.exists !== undefined) {
    if (typeof cond.exists !== 'boolean') throw new ArgsError(`${label}.exists 必须是布尔值`);
    out.exists = cond.exists;
  }
  if (cond.truthy !== undefined) {
    if (typeof cond.truthy !== 'boolean') throw new ArgsError(`${label}.truthy 必须是布尔值`);
    out.truthy = cond.truthy;
  }
  if (cond.equals !== undefined) out.equals = cond.equals;
  if (cond.notEquals !== undefined) out.notEquals = cond.notEquals;
  for (const key of NUMERIC_OPERATORS) {
    if (cond[key] !== undefined) {
      if (typeof cond[key] !== 'number' || !Number.isFinite(cond[key])) {
        throw new ArgsError(`${label}.${key} 必须是有限数字`);
      }
      out[key] = cond[key];
    }
  }
  if (cond.contains !== undefined) {
    if (typeof cond.contains !== 'string' && typeof cond.contains !== 'number' && typeof cond.contains !== 'boolean') {
      throw new ArgsError(`${label}.contains 必须是字符串、数字或布尔值`);
    }
    out.contains = cond.contains;
  }
  if (cond.matches !== undefined) {
    if (typeof cond.matches !== 'string' || !cond.matches || cond.matches.length > MAX_REGEX_LENGTH) {
      throw new ArgsError(`${label}.matches 长度须在 1 到 ${MAX_REGEX_LENGTH} 之间`);
    }
    if (hasNestedQuantifier(cond.matches)) {
      throw new ArgsError(`${label}.matches 不允许嵌套量词（防正则回溯阻塞）：${cond.matches}`);
    }
    try {
      new RegExp(cond.matches);
    } catch {
      throw new ArgsError(`${label}.matches 不是合法的正则表达式：${cond.matches}`);
    }
    out.matches = cond.matches;
  }
  return out;
}

/** Validate and canonicalize a declarative condition at the input boundary. */
export function readCondition(raw: unknown, label = 'when'): Condition {
  return cleanNode(raw, label, 0, { count: 0 });
}

function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || Number.isNaN(value)) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

function evaluateLeaf(root: unknown, leaf: LeafCondition): boolean {
  const target = leaf.path !== undefined ? readConditionPath(root, leaf.path) : root;
  const hasOperator = LEAF_OPERATORS.some((key) => leaf[key] !== undefined);
  if (!hasOperator) return isTruthy(target);
  if (leaf.exists !== undefined && (target !== undefined) !== leaf.exists) return false;
  if (leaf.truthy !== undefined && isTruthy(target) !== leaf.truthy) return false;
  if (leaf.equals !== undefined && !isDeepStrictEqual(target, leaf.equals)) return false;
  if (leaf.notEquals !== undefined && isDeepStrictEqual(target, leaf.notEquals)) return false;
  if (leaf.gt !== undefined && !(typeof target === 'number' && Number.isFinite(target) && target > leaf.gt)) return false;
  if (leaf.gte !== undefined && !(typeof target === 'number' && Number.isFinite(target) && target >= leaf.gte)) return false;
  if (leaf.lt !== undefined && !(typeof target === 'number' && Number.isFinite(target) && target < leaf.lt)) return false;
  if (leaf.lte !== undefined && !(typeof target === 'number' && Number.isFinite(target) && target <= leaf.lte)) return false;
  if (leaf.contains !== undefined) {
    const ok = typeof target === 'string'
      ? target.includes(String(leaf.contains))
      : Array.isArray(target)
        ? target.some((item) => isDeepStrictEqual(item, leaf.contains))
        : false;
    if (!ok) return false;
  }
  if (leaf.matches !== undefined) {
    if (typeof target !== 'string') return false;
    const sample = target.length > MAX_MATCH_INPUT_CHARS ? target.slice(0, MAX_MATCH_INPUT_CHARS) : target;
    if (!new RegExp(leaf.matches).test(sample)) return false;
  }
  return true;
}

/** Evaluate a validated declarative condition against a value without eval or side effects. */
export function evaluateCondition(value: unknown, condition: Condition): boolean {
  if (condition.all) return condition.all.every((clause) => evaluateCondition(value, clause));
  if (condition.any) return condition.any.some((clause) => evaluateCondition(value, clause));
  if (condition.not) return !evaluateCondition(value, condition.not);
  return evaluateLeaf(value, condition);
}

function describeLeaf(leaf: LeafCondition): string {
  const subject = leaf.path ?? '返回值';
  const parts: string[] = [];
  if (leaf.exists !== undefined) parts.push(leaf.exists ? `${subject} 存在` : `${subject} 不存在`);
  if (leaf.truthy !== undefined) parts.push(leaf.truthy ? `${subject} 非空` : `${subject} 为空`);
  if (leaf.equals !== undefined) parts.push(`${subject} === ${JSON.stringify(leaf.equals)}`);
  if (leaf.notEquals !== undefined) parts.push(`${subject} !== ${JSON.stringify(leaf.notEquals)}`);
  if (leaf.gt !== undefined) parts.push(`${subject} > ${leaf.gt}`);
  if (leaf.gte !== undefined) parts.push(`${subject} >= ${leaf.gte}`);
  if (leaf.lt !== undefined) parts.push(`${subject} < ${leaf.lt}`);
  if (leaf.lte !== undefined) parts.push(`${subject} <= ${leaf.lte}`);
  if (leaf.contains !== undefined) parts.push(`${subject} 包含 ${JSON.stringify(leaf.contains)}`);
  if (leaf.matches !== undefined) parts.push(`${subject} 匹配 /${leaf.matches}/`);
  if (!parts.length) parts.push(`${subject} 非空`);
  return parts.join(' 且 ');
}

/** Format a condition into a concise, human-readable summary for approval cards and UI labels. */
export function describeCondition(condition: Condition): string {
  if (condition.not) return `非 (${describeCondition(condition.not)})`;
  if (condition.all) {
    return condition.all
      .map((clause) => (clause.any ? `(${describeCondition(clause)})` : describeCondition(clause)))
      .join(' 且 ');
  }
  if (condition.any) {
    return condition.any
      .map((clause) => (clause.all ? `(${describeCondition(clause)})` : describeCondition(clause)))
      .join(' 或 ');
  }
  return describeLeaf(condition);
}
