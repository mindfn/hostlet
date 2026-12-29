import { ArgsError, conditionSchema, readCondition } from 'hostlet/sdk';
import type { Condition, Schema } from 'hostlet/sdk';

export interface TaskStep {
  as: string;
  op: string;
  args: Record<string, unknown>;
}

export interface TaskStepInput {
  as?: string;
  op?: string;
  args?: Record<string, unknown>;
}

export interface StepOutcome {
  as: string;
  op: string;
  ok: boolean;
  open?: string;
  error?: string;
}

export interface TaskNotify {
  /** Omitted: notify after every successful run. */
  when?: Condition;
  content?: string;
  targets?: string[];
  fromThread?: string;
  includeResult?: false;
}

export interface TaskNotifyInput {
  when?: Condition;
  content?: string;
  targets?: string[];
  fromThread?: string;
  includeResult?: boolean;
}

export const MAX_STEPS = 5;
export const STEPS_TIMEOUT_MS = 60_000;

const MAX_EXCERPT_CHARS = 500;
const MAX_PREVIEW_CHARS = 120;
const STEP_AS_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/;
const FORBIDDEN_STEP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const taskStepsSchema = {
  type: 'array' as const,
  description: `多步组合操作列表（1–${MAX_STEPS} 步，与顶层 op/args 二选一）：按序执行并将每步返回值按 as 键合并为单一 JSON 对象交给 notify.when 判定。`,
  items: {
    type: 'object' as const,
    properties: {
      as: { type: 'string' as const, minLength: 1, description: '该步结果写入聚合对象的字段名（唯一合法标识符，如 channel、jobs、mcp）' },
      op: { type: 'string' as const, minLength: 1, description: '宿主声明的操作名' },
      args: { type: 'object' as const, description: '调用该步操作的参数对象，缺省为空对象' },
    },
    required: ['as', 'op'] as const,
    additionalProperties: false,
  },
} satisfies Schema;

export const taskNotifySchema = {
  type: ['object', 'null'] as const,
  description: '可选通知：op 或 steps 执行成功后向任务归属主题发送消息；带 when 时先按返回值判断，未命中静默不发。',
  properties: {
    when: { ...conditionSchema, description: `通知条件（选填，省略时执行成功就通知）。${conditionSchema.description}` },
    content: { type: 'string' as const, description: '发往归属主题的消息正文（选填，省略时自动生成摘要）' },
    targets: { type: 'array' as const, items: { type: 'string' as const, member: true as const }, description: '收件人（成员 @ 名或编号，仅限任务归属主题内成员）' },
    fromThread: { type: 'string' as const, description: '在主线通知上挂来源楼胶囊（楼主消息编号）' },
    includeResult: { type: 'boolean' as const, description: '是否附带裁剪后的返回值摘录（默认 true）' },
  },
  additionalProperties: false,
} satisfies Schema;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shorten(text: string, limit: number): string {
  const points = [...text.slice(0, limit * 2 + 1)];
  return points.length <= limit ? text : points.slice(0, limit - 1).join('') + '…';
}

export function readTaskSteps(raw: readonly TaskStepInput[] | undefined): TaskStep[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STEPS) {
    throw new ArgsError(`steps 须包含 1 到 ${MAX_STEPS} 个步骤`);
  }
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const label = `steps[${i}]`;
    if (!isRecord(item)) throw new ArgsError(`${label} 必须是步骤对象`);
    const as = typeof item.as === 'string' ? item.as.trim() : '';
    if (!as || !STEP_AS_RE.test(as) || FORBIDDEN_STEP_KEYS.has(as)) {
      throw new ArgsError(`${label}.as 须为合法字段名（字母或下划线开头，仅含字母、数字、_ 或 -，最长 48 字符）`);
    }
    if (seen.has(as)) throw new ArgsError(`steps 中存在重复的 as 名称：${as}`);
    seen.add(as);
    const op = typeof item.op === 'string' ? item.op.trim() : '';
    if (!op) throw new ArgsError(`${label}.op 不能为空`);
    const args = item.args === undefined ? {} : item.args;
    if (!isRecord(args)) throw new ArgsError(`${label}.args 必须是 JSON 对象`);
    return { as, op, args };
  });
}

export function readTaskNotify(raw: TaskNotifyInput | null | undefined): TaskNotify | undefined {
  if (raw == null) return undefined;
  if (!isRecord(raw)) throw new ArgsError('notify 需要是对象或 null');
  const when = raw.when === undefined ? undefined : readCondition(raw.when, 'notify.when');
  const content = typeof raw.content === 'string' && raw.content.trim() ? raw.content.trim() : undefined;
  const fromThread = typeof raw.fromThread === 'string' && raw.fromThread.trim() ? raw.fromThread.trim() : undefined;
  let targets: string[] | undefined;
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets) || !raw.targets.every((one) => typeof one === 'string')) {
      throw new ArgsError('notify.targets 必须是字符串数组');
    }
    const cleaned = raw.targets.map((one) => one.trim());
    if (cleaned.some((one) => !one)) throw new ArgsError('notify.targets 不能包含空字符串');
    if (cleaned.length) targets = cleaned;
  }
  const includeResult = raw.includeResult === false ? false : undefined;
  return {
    ...(when ? { when } : {}),
    ...(content ? { content } : {}),
    ...(targets ? { targets } : {}),
    ...(fromThread ? { fromThread } : {}),
    ...(includeResult === false ? { includeResult: false } : {}),
  };
}

export function formatOpArgsSummary(args: Record<string, unknown>): string {
  if (!args || !Object.keys(args).length) return '';
  try {
    return shorten(JSON.stringify(args), MAX_PREVIEW_CHARS);
  } catch {
    return '';
  }
}

export function formatStepsSummary(steps: readonly TaskStep[]): string {
  const parts = steps.map((step, i) => {
    const preview = formatOpArgsSummary(step.args);
    return `${i + 1}. [${step.as}] ${step.op}${preview ? `（参数：${preview}）` : ''}`;
  });
  return `按序执行 ${steps.length} 步：${parts.join(' → ')}`;
}

export function formatResultExcerpt(result: unknown): string {
  if (result === undefined || result === null) return '';
  let text: string;
  if (typeof result === 'string') {
    text = result.trim();
  } else if (isRecord(result) && typeof result.text === 'string' && result.text.trim()) {
    text = result.text.trim();
  } else if (typeof result === 'object') {
    try {
      text = JSON.stringify(result);
    } catch {
      text = String(result);
    }
  } else {
    text = String(result);
  }
  return text ? shorten(text, MAX_EXCERPT_CHARS) : '';
}
