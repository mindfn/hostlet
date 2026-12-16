import { object } from 'hostlet/sdk';
import type { Ctx, FromSchema, Usage } from 'hostlet/sdk';

const dimensions = ['client', 'model', 'member', 'topic', 'day'] as const;
type Dimension = typeof dimensions[number];
const dimensionParams = {
  client: 'client', model: 'model', member: 'memberId', topic: 'topicId', day: 'day',
} as const;
const localDate = { type: 'string', format: 'date', description: '宿主时区的自然日，YYYY-MM-DD。' } as const;
const input = object({
  groupBy: { type: 'string', enum: dimensions, description: '分组维度（client / model / member / topic / day），默认 client。' },
  period: { type: 'string', enum: ['today', 'last7', 'last30'], description: '日期预设，省略时默认近 7 天。' },
  from: localDate,
  to: localDate,
  after: { type: 'integer', description: '起始时间，Unix 毫秒，包含该时刻；在所选日期范围内收窄起点。' },
  before: { type: 'integer', description: '对账截止时间，Unix 毫秒，不包含该时刻。' },
  client: { type: 'string', description: '客户端标识，空字符串只选客户端未知。' },
  model: { type: 'string', description: '执行时的模型，空字符串只选模型未知。' },
  memberId: { type: 'string', description: '按成员筛选，支持现有成员 @句柄或成员编号（含已删除历史成员）。' },
  topicId: { type: 'string', description: '精确筛选单个主题编号；按主题子树汇总请用 scopeTopicId 配合 scope: "subtree"。' },
  scopeTopicId: { type: 'string', description: '主题范围的起点，仍可叠加 topicId 筛选；传 scope 为 topic/subtree 而省略时默认取当前主题。' },
  scope: { enum: ['topic', 'subtree', 'all'], description: '当前主题（topic）、当前与各级子主题（subtree）或全部（all）。' },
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

function usageRange({ period, from, to, after, before }: Query) {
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
  if (after !== undefined && before !== undefined && after >= before) throw new Error('起始时间须早于截止时间');
  const since = Math.max(+first, after ?? -Infinity);
  const until = Math.min(+startOfDay(last, 1), before ?? Infinity);
  return { from: dayKey(first), to: dayKey(last), since, until, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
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
    name: 'ops.usage', workload: 'local', agent: true,
    about: '按客户端、模型、成员、主题或日期汇总已结束的尝试。自定义日期包含起止两日，可用 after/before 收窄毫秒区间，缓存命中率仅用可比较的样本。',
    http: ['GET', '/api/ops/usage'],
    input,
    async run(query, caller) {
      const groupBy = query.groupBy ?? 'client';
      const range = usageRange(query);
      const day = query.day;
      if (day !== undefined) parseDay(day);
      let scopeRoot = query.scopeTopicId;
      if (!scopeRoot && query.scope && query.scope !== 'all') {
        if (query.topicId !== undefined) throw new Error('按主题范围或子树汇总请传 scopeTopicId（topicId 仅精确筛选单个主题）');
        scopeRoot = caller.topicId;
        if (!scopeRoot) throw new Error('指定 scope 时须提供 scopeTopicId');
      }
      const topicIds = scopeRoot && query.scope !== 'all'
        ? new Set(topics.scopeIds(scopeRoot, query.scope ?? 'topic')) : undefined;
      const resolvedMemberId = query.memberId === undefined
        ? undefined
        : members.resolve(query.memberId)?.id
          ?? (query.memberId.trim().startsWith('@') ? members.requireId(query.memberId) : query.memberId);
      const queryValues = { ...query, memberId: resolvedMemberId };
      const filters = dimensions.filter((dimension) => queryValues[dimensionParams[dimension]] !== undefined);
      const choices = Object.fromEntries(dimensions.map((d) => [d, new Set<string>()])) as Record<Dimension, Set<string>>;
      const sessions = new Map<string, string>();
      const total = accumulator();
      const groups = new Map<string, ReturnType<typeof accumulator>>();
      let unrecordedTurns = 0, lastUnrecordedAt: number | null = null;
      if (range.since < range.until) {
        for await (const batch of a2a.usageBatches(range.since, range.until)) {
          for (const turn of batch) {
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
            if (filters.some((dimension) => values[dimension] !== queryValues[dimensionParams[dimension]])) continue;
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
        }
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
    text(result) {
      const { choices: _choices, ...summary } = result as {
        groupBy: Dimension;
        groups: ({ id: string } & Record<string, unknown>)[];
        choices: unknown;
      } & Record<string, unknown>;
      if (summary.groupBy === 'member') {
        const handles = new Map([...members.list(), ...members.people()].map(({ id, handle }) => [id, `@${handle}`]));
        return JSON.stringify({
          ...summary,
          groups: summary.groups.map((group) => ({ ...group, id: handles.get(group.id) ?? group.id })),
        }, null, 2);
      }
      return JSON.stringify(summary, null, 2);
    },
  }));
}
