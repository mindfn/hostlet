import {
  ArgsError,
  describeCondition,
  errorText,
  evaluateCondition,
  HttpError,
  object,
  OWNER_ID,
  parseConditionPath,
  readCondition,
  readConditionPath,
} from 'hostlet/sdk';
import type { Caller, Condition, Ctx, Schema } from 'hostlet/sdk';

export const DEFAULT_CHECK_EVERY_MINUTES = 5;
export const MIN_CHECK_EVERY_MINUTES = 1;
export const MAX_CHECK_EVERY_MINUTES = 1440;
export const CHECK_TIMEOUT_MS = 15_000;
export const MAX_CONSECUTIVE_CHECK_FAILURES = 5;

export interface ExternalCheckSpec {
  /** Hostlet read-only entry op name (e.g. "github.item_get", "instances.job_get"). */
  op: string;
  /** Arguments passed to `entry.invoke(op, args)`. */
  args?: Record<string, unknown>;
  /** Declarative condition evaluated against the op return value; when true, condition is met. */
  when: Condition;
  /** Optional declarative condition; when true, condition failed and wait returns to assignee. */
  failWhen?: Condition;
  /** Action on `when` match: auto-close ('done', default) or wake assignee ('wake'). */
  onMet?: 'done' | 'wake';
  /** Check interval in minutes (default 5, range 1..1440). */
  everyMinutes?: number;
  /** Optional human-readable label (e.g. "PR zts212653/clowder-ai#2453"). */
  label?: string;
  /** Optional JSON path in op return value to extract an external http(s) URL (e.g. "item.url"). */
  urlPath?: string;
  /** External http(s) URL (provided explicitly or extracted from `urlPath`). */
  url?: string;
  /** Caller who bound this check (used as G1 caller identity on periodic checks). */
  by: string;
}

export type MemberWaiting = { on: string; accept?: true; check?: undefined; why: string; since: number; seq: number; until?: number; where?: string };
export type ExternalWaiting = { check: ExternalCheckSpec; on?: undefined; why: string; since: number; seq: number; until?: number; where?: string };
export type Waiting = MemberWaiting | ExternalWaiting;
export const isExternalWaiting = (waiting?: Waiting): waiting is ExternalWaiting =>
  !!waiting && 'check' in waiting && !!waiting.check;
export const isMemberWaiting = (waiting?: Waiting): waiting is MemberWaiting =>
  !!waiting && 'on' in waiting && typeof waiting.on === 'string';

export interface ExternalCheckInput {
  op: string;
  args?: Record<string, unknown>;
  when: Condition;
  failWhen?: Condition;
  onMet?: 'done' | 'wake';
  everyMinutes?: number;
  label?: string;
  urlPath?: string;
  url?: string;
}

export const externalCheckInputSchema: Schema = {
  ...object({
    op: { type: 'string', description: '只读操作名，如 github.item_get、instances.job_get' },
    args: { type: 'object', description: '操作参数' },
    when: { type: 'object', description: '满足条件（同 schedule.notify.when）' },
    failWhen: { type: 'object', description: '失败条件，命中唤醒负责人' },
    onMet: { type: 'string', enum: ['done', 'wake'], description: 'done 自动结项（默认）/ wake 唤醒负责人' },
    everyMinutes: { type: 'integer', minimum: MIN_CHECK_EVERY_MINUTES, maximum: MAX_CHECK_EVERY_MINUTES, description: '检查间隔分钟（默认 5）' },
    label: { type: 'string', description: '简短名称' },
    urlPath: { type: 'string', description: '外链路径，如 item.url' },
    url: { type: 'string', description: '外部链接' },
  }, ['op', 'when']),
  description: '等外部条件（与 on 二选一）',
};

export const externalCheckOutputSchema: Schema = object({
  op: { type: 'string' },
  args: { type: 'object' },
  when: { type: 'object' },
  failWhen: { type: 'object' },
  onMet: { type: 'string', enum: ['done', 'wake'] },
  everyMinutes: { type: 'integer' },
  label: { type: 'string' },
  urlPath: { type: 'string' },
  url: { type: 'string' },
  by: { type: 'string', member: true },
}, ['op', 'when', 'by']);

export class PermanentCheckError extends HttpError {
  constructor(message: string, status = 400) {
    super(status, message);
  }
}

export function isPermanentCheckError(error: unknown): boolean {
  if (error instanceof PermanentCheckError || error instanceof ArgsError) return true;
  return error instanceof HttpError && (error.status === 400 || error.status === 403);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

export function extractCheckUrl(value: unknown, urlPath?: string, fallbackUrl?: string): string | undefined {
  if (urlPath) {
    try {
      const extracted = readConditionPath(value, parseConditionPath(urlPath, 'waiting.check.urlPath'));
      const valid = sanitizeHttpUrl(extracted);
      if (valid) return valid;
    } catch {
      // Ignore path extraction failure on runtime payload changes and fall back to stored URL.
    }
  }
  return sanitizeHttpUrl(fallbackUrl);
}

export function formatCheckSummary(check: Pick<ExternalCheckSpec, 'op' | 'label' | 'when'>): string {
  const head = check.label?.trim() || check.op;
  return `${head}（${describeCondition(check.when)}）`;
}

export function checkIntervalMs(check: Pick<ExternalCheckSpec, 'everyMinutes'>): number {
  const mins = check.everyMinutes ?? DEFAULT_CHECK_EVERY_MINUTES;
  return Math.max(MIN_CHECK_EVERY_MINUTES, Math.min(MAX_CHECK_EVERY_MINUTES, mins)) * 60_000;
}

/** Validate and normalize an external check input against the declared op table and caller permissions (G1). */
export function parseExternalCheck(
  ctx: Ctx,
  input: ExternalCheckInput,
  topicId: string,
  caller: Caller,
  actorId: string,
): { spec: ExternalCheckSpec; preparedArgs: Record<string, unknown> } {
  if (!isPlainObject(input)) throw new ArgsError('waiting.check 必须是对象');
  const opName = typeof input.op === 'string' ? input.op.trim() : '';
  if (!opName) throw new ArgsError('waiting.check.op 不能为空');
  if (input.args !== undefined && !isPlainObject(input.args)) {
    throw new ArgsError('waiting.check.args 必须是 JSON 对象');
  }
  const entry = ctx.get('entry');
  const declared = entry.ops().ops.find((item) => item.name === opName);
  if (!declared) throw new HttpError(400, `没有 ${opName} 这个宿主操作`);
  if (declared.http && declared.http[0] !== 'GET') {
    throw new HttpError(400, `外部条件检查仅支持只读查询操作，不支持写操作 ${opName}`);
  }
  if (caller.member && declared.agent !== true) {
    throw new HttpError(403, `操作 ${opName} 不支持成员免审批调用，无法用于外部条件检查`);
  }
  const when = readCondition(input.when, 'waiting.check.when');
  const failWhen = input.failWhen !== undefined ? readCondition(input.failWhen, 'waiting.check.failWhen') : undefined;
  const onMet = input.onMet ?? 'done';
  if (onMet !== 'done' && onMet !== 'wake') {
    throw new ArgsError('waiting.check.onMet 只支持 done 或 wake');
  }
  const everyMinutes = input.everyMinutes ?? DEFAULT_CHECK_EVERY_MINUTES;
  if (!Number.isInteger(everyMinutes) || everyMinutes < MIN_CHECK_EVERY_MINUTES || everyMinutes > MAX_CHECK_EVERY_MINUTES) {
    throw new ArgsError(`waiting.check.everyMinutes 须为 ${MIN_CHECK_EVERY_MINUTES} 到 ${MAX_CHECK_EVERY_MINUTES} 之间的整数`);
  }
  const label = input.label !== undefined ? input.label.trim() : undefined;
  if (label !== undefined && label.length > 160) {
    throw new ArgsError('waiting.check.label 长度不能超过 160');
  }
  const urlPath = input.urlPath !== undefined ? input.urlPath.trim() : undefined;
  if (urlPath) parseConditionPath(urlPath, 'waiting.check.urlPath');
  let url: string | undefined;
  if (input.url !== undefined && input.url.trim()) {
    url = sanitizeHttpUrl(input.url);
    if (!url) throw new ArgsError('waiting.check.url 必须是合法的 http 或 https 链接');
  }
  const checkCaller: Caller = caller.member ? { topicId, member: caller.member } : { topicId };
  const prepared = entry.prepare(opName, input.args ?? {}, checkCaller);
  if (prepared.needsApproval) {
    throw new HttpError(403, `外部条件检查不支持需要审批的操作调用：${opName}`);
  }
  const preparedArgs = isPlainObject(prepared.args) ? { ...prepared.args } : {};
  // For member calls on topic-bound ops without `reach`, `entry.prepare` auto-injects the caller's own topic field
  // on every invocation and rejects it if explicitly passed back without `resolved: true`.
  if (caller.member && declared.topic && !declared.reach && input.args?.[declared.topic] === undefined) {
    delete preparedArgs[declared.topic];
  }
  const spec: ExternalCheckSpec = {
    op: opName,
    ...(Object.keys(preparedArgs).length ? { args: preparedArgs } : {}),
    when,
    ...(failWhen ? { failWhen } : {}),
    onMet,
    everyMinutes,
    ...(label ? { label } : {}),
    ...(urlPath ? { urlPath } : {}),
    ...(url ? { url } : {}),
    by: actorId,
  };
  return { spec, preparedArgs };
}

/** Invoke a validated external check op with G1 caller permissions and a bounded timeout. */
export async function runExternalCheckOp(
  ctx: Ctx,
  spec: ExternalCheckSpec,
  topicId: string,
): Promise<{ value: unknown; met: boolean; failed: boolean; url?: string }> {
  const entry = ctx.get('entry');
  const members = ctx.get('members');
  const a2a = ctx.get('a2a');
  const topics = ctx.get('topics');

  const topic = topics.get(topicId);
  if (!topic || topic.deletedAt !== null || topic.archivedAt !== null) {
    throw new PermanentCheckError('承接主题不可用或已归档', 400);
  }
  const declared = entry.ops().ops.find((item) => item.name === spec.op);
  if (!declared) {
    // Missing op may be a brief plugin hot-reload window; treat as transient (retries up to MAX_CONSECUTIVE_CHECK_FAILURES).
    throw new HttpError(404, `宿主操作 ${spec.op} 当前不可用`);
  }
  if (declared.http && declared.http[0] !== 'GET') {
    throw new PermanentCheckError(`操作 ${spec.op} 不再是只读查询操作`, 400);
  }

  const caller: Caller = { topicId };
  if (spec.by !== OWNER_ID && !spec.by.startsWith('plugin:')) {
    const author = members.actor(spec.by, topicId);
    if (!author?.enabled) {
      throw new PermanentCheckError('创建外部条件检查的成员已移除或停用', 403);
    }
    if (author.kind !== 'person') {
      if (!a2a.worksIn(topicId, author.id)) {
        throw new PermanentCheckError('创建外部条件检查的成员不在这个主题的成员里', 403);
      }
      if (declared.agent !== true) {
        throw new PermanentCheckError(`操作 ${spec.op} 不支持成员免审批调用`, 403);
      }
      caller.member = author;
    }
  }

  const prepared = entry.prepare(spec.op, spec.args ?? {}, caller, { resolvedMembers: true });
  if (prepared.needsApproval) {
    throw new PermanentCheckError(`操作 ${spec.op} 需要机主审批，无法自动检查`, 403);
  }

  let timer: NodeJS.Timeout | undefined;
  const invokePromise = Promise.resolve(
    caller.member
      ? entry.invoke(spec.op, spec.args ?? {}, caller, { resolvedMembers: true })
      : entry.invoke(spec.op, spec.args ?? {}, caller),
  );
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`外部条件检查超时（${Math.round(CHECK_TIMEOUT_MS / 1000)} 秒）：${spec.op}`)), CHECK_TIMEOUT_MS);
    timer.unref();
  });

  let value: unknown;
  try {
    value = await Promise.race([invokePromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const met = evaluateCondition(value, spec.when);
  const failed = !met && !!spec.failWhen && evaluateCondition(value, spec.failWhen);
  const url = extractCheckUrl(value, spec.urlPath, spec.url);
  return { value, met, failed, ...(url ? { url } : {}) };
}

export function formatCheckError(error: unknown): string {
  return errorText(error);
}
