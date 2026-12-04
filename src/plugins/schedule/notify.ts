import { ArgsError, conditionSchema, describeCondition, evaluateCondition, readCondition } from 'hostlet/sdk';
import type { Condition, Schema } from 'hostlet/sdk';

export type { Condition };
export { describeCondition, evaluateCondition };

export interface TaskNotify {
  when: Condition;
  content?: string;
  targets?: string[];
  thread?: string;
  includeResult?: false;
}

export interface TaskNotifyInput {
  when?: Condition;
  content?: string;
  targets?: string[];
  thread?: string;
  includeResult?: boolean;
}

const MAX_EXCERPT_CHARS = 500;
const MAX_PREVIEW_CHARS = 120;

export const taskNotifySchema = {
  type: ['object', 'null'] as const,
  description: '可选条件通知：op 执行成功后按 when 判断返回值；未命中时静默不发消息，命中时向任务归属主题发送通知。',
  properties: {
    when: conditionSchema,
    content: { type: 'string' as const, description: '命中条件时发往归属主题的消息正文（选填，省略时自动生成摘要）' },
    targets: { type: 'array' as const, items: { type: 'string' as const }, description: '命中条件时的收件人（成员 @ 名或编号，仅限任务归属主题内成员）' },
    thread: { type: 'string' as const, description: '命中条件时回复到归属主题的指定楼（楼主消息编号）' },
    includeResult: { type: 'boolean' as const, description: '是否附带裁剪后的返回值摘录（默认 true）' },
  },
  required: ['when'] as const,
  additionalProperties: false,
} satisfies Schema;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shorten(text: string, limit: number): string {
  const points = [...text.slice(0, limit * 2 + 1)];
  return points.length <= limit ? text : points.slice(0, limit - 1).join('') + '…';
}

export function readTaskNotify(raw: TaskNotifyInput | null | undefined): TaskNotify | undefined {
  if (raw == null) return undefined;
  if (!isPlainObject(raw)) throw new ArgsError('notify 需要是对象或 null');
  const when = readCondition(raw.when, 'notify.when');
  const content = typeof raw.content === 'string' && raw.content.trim() ? raw.content.trim() : undefined;
  const thread = typeof raw.thread === 'string' && raw.thread.trim() ? raw.thread.trim() : undefined;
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
    when,
    ...(content ? { content } : {}),
    ...(targets ? { targets } : {}),
    ...(thread ? { thread } : {}),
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

export function formatResultExcerpt(result: unknown): string {
  if (result === undefined || result === null) return '';
  let text: string;
  if (typeof result === 'string') {
    text = result.trim();
  } else if (isPlainObject(result) && typeof result.text === 'string' && result.text.trim()) {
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
