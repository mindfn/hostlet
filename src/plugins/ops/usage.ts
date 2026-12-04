import { object } from 'hostlet/sdk';
import type { Ctx, FromSchema, Usage } from 'hostlet/sdk';

const dimensions = ['client', 'model', 'member', 'topic', 'day'] as const;
type Dimension = typeof dimensions[number];
const dimensionParams = {
  client: 'client', model: 'model', member: 'memberId', topic: 'topicId', day: 'day',
} as const;
const localDate = { type: 'string', format: 'date', description: '宿主时区的自然日，YYYY-MM-DD。' } as const;
const input = object({
  groupBy: { type: 'string', enum: dimensions },
  period: { type: 'string', enum: ['today', 'last7', 'last30'], description: '日期预设，省略时默认近 7 天。' },
  from: localDate,
  to: localDate,
  before: { type: 'integer', description: '对账截止时间，Unix 毫秒，不包含该时刻。' },
  client: { type: 'string', description: '客户端标识，空字符串只选客户端未知。' },
  model: { type: 'string', description: '执行时的模型，空字符串只选模型未知。' },
  memberId: { type: 'string' },
  topicId: { type: 'string' },
  scopeTopicId: { type: 'string', description: '主题范围的起点，仍可叠加 topicId 筛选。' },
  scope: { enum: ['topic', 'subtree', 'all'], description: '当前主题、当前与各级子主题或全部。' },
  day: localDate,
});
type Query = FromSchema<typeof input>;

function dayKey(date: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfDay(date: Date, offset = 0) {
  const start = new Date(date);
  start.setDate(start.getDate() + offset);
  start.setHours(0, 0, 0, 0);
  return start;
}

function parseDay(value: string) {
  const date = new Date(value + 'T00:00:00');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || dayKey(date) !== value) throw new Error('日期须为有效的 YYYY-MM-DD');
  return date;
}

function usageRange({ period, from, to, before }: Query) {
  let first, last;
  if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined || period !== undefined) throw new Error('自定义范围须同时填写起止日期');
    first = parseDay(from);
    last = parseDay(to);
    if (first > last) throw new Error('结束日期须在起始日期当天或之后');
  } else {
    last = startOfDay(new Date());
    first = startOfDay(last, 1 - { today: 1, last7: 7, last30: 30 }[period ?? 'last7']);
  }
  const until = Math.min(+startOfDay(last, 1), before ?? Infinity);
  return { from: dayKey(first), to: dayKey(last), since: +first, until, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

const tokenFields = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const;
type TokenField = typeof tokenFields[number];
type Counts<T> = Record<TokenField, T>;

function accumulator() {
  return {
    turns: 0,
    tokens: { inputTokens: null, outputTokens: null, cachedReadTokens: null, cachedWriteTokens: null } as Counts<number | null>,
    coverage: { any: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, cacheHitRate: 0 },
    comparableInput: 0,
    comparableRead: 0,
  };
}

function add(total: ReturnType<typeof accumulator>, usage: Usage | null) {
  total.turns++;
  if (!usage) return;
  let reported = false;
  for (const field of tokenFields) {
    const value = usage[field];
    if (value == null) continue;
    reported = true;
    total.tokens[field] = (total.tokens[field] ?? 0) + value;
    total.coverage[field]++;
  }
  if (reported) total.coverage.any++;
  if (usage.inputTokens != null && usage.inputTokens > 0 && usage.cachedReadTokens != null) {
    total.comparableInput += usage.inputTokens;
    total.comparableRead += usage.cachedReadTokens;
    total.coverage.cacheHitRate++;
  }
}

function totals({ turns, tokens, coverage, comparableRead, comparableInput }: ReturnType<typeof accumulator>) {
  return { turns, ...tokens, cacheHitRate: comparableInput > 0 ? comparableRead / comparableInput : null, coverage };
}

export function startUsage(ctx: Ctx) {
  const entry = ctx.get('entry');
  const a2a = ctx.get('a2a'), instances = ctx.get('instances');
  const members = ctx.get('members'), topics = ctx.get('topics');
  const label = (dimension: Dimension, id: string) =>
    dimension === 'member' ? members.get(id)?.name ?? '' : dimension === 'topic' ? topics.get(id)?.title ?? id : id;

  ctx.effect(entry.op({
    name: 'ops.usage', workload: 'local',
    about: '按客户端、模型、成员、主题或日期汇总已结束的尝试。自定义日期包含起止两日，缓存命中率仅用可比较的样本。',
    http: ['GET', '/api/ops/usage'],
    input,
    run(query) {
      const groupBy = query.groupBy ?? 'client';
      const range = usageRange(query);
      const day = query.day;
      if (day !== undefined) parseDay(day);
      const topicIds = query.scopeTopicId && query.scope !== 'all'
        ? new Set(topics.scopeIds(query.scopeTopicId, query.scope ?? 'topic')) : undefined;
      const filters = dimensions.filter((dimension) => query[dimensionParams[dimension]] !== undefined);
      const choices = Object.fromEntries(dimensions.map((d) => [d, new Set<string>()])) as Record<Dimension, Set<string>>;
      const sessions = new Map<string, string>();
      const total = accumulator();
      const groups = new Map<string, ReturnType<typeof accumulator>>();
      let unrecordedTurns = 0, lastUnrecordedAt: number | null = null;
      for (const turn of a2a.settledUsage(range.since, range.until)) {
        if (topicIds && !topicIds.has(turn.topicId)) continue;
        let client = turn.client ?? '';
        if (turn.client === null && turn.sessionId) {
          const key = JSON.stringify([turn.topicId, turn.memberId, turn.sessionId]);
          client = sessions.get(key) ?? instances.storedSessionAdapter(turn.topicId, turn.memberId, turn.sessionId) ?? '';
          sessions.set(key, client);
        }
        const values = {
          client, model: turn.model ?? '', member: turn.memberId, topic: turn.topicId, day: dayKey(new Date(turn.endedAt)),
        };
        for (const dimension of dimensions) choices[dimension].add(values[dimension]);
        if (filters.some((dimension) => values[dimension] !== query[dimensionParams[dimension]])) continue;
        if (!client) {
          unrecordedTurns++;
          lastUnrecordedAt = Math.max(lastUnrecordedAt ?? turn.endedAt, turn.endedAt);
        }
        const key = values[groupBy];
        const group = groups.get(key) ?? accumulator();
        if (!groups.has(key)) groups.set(key, group);
        add(group, turn.usage);
        add(total, turn.usage);
      }
      return {
        groupBy, range, total: totals(total),
        unrecordedClient: {
          turns: unrecordedTurns, lastDay: lastUnrecordedAt === null ? null : dayKey(new Date(lastUnrecordedAt)),
        },
        groups: [...groups].map(([id, group]) => ({ id, label: label(groupBy, id), ...totals(group) }))
          .sort((a, b) => groupBy === 'day' ? b.id.localeCompare(a.id) : a.label.localeCompare(b.label) || a.id.localeCompare(b.id)),
        choices: Object.fromEntries(dimensions.map((dimension) => [dimension, [...choices[dimension]]
          .map((id) => ({ id, label: label(dimension, id) }))
          .sort((a, b) => dimension === 'day' ? b.id.localeCompare(a.id) : a.label.localeCompare(b.label))])),
      };
    },
  }));
}
