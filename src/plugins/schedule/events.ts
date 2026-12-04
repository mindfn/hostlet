import { ArgsError } from 'hostlet/sdk';

export interface EventReminder {
  /** Millisecond timestamp when the reminder fires. */
  at: number;
  /** Optional minutes before event start when configured relatively. */
  beforeMinutes?: number;
  /** Optional topic message recipients (member IDs for agent-created events). */
  targets?: string[];
  /** Optional custom reminder text. */
  content?: string;
  /** Timestamp when the reminder was delivered (or skipped for archived topic). */
  sentAt?: number;
  /** Destination address opened by the reminder (e.g. message or event ref). */
  open?: string;
  /** Last delivery error, if sending failed. */
  error?: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  note?: string;
  allDay: boolean;
  /** Inclusive YYYY-MM-DD when `allDay === true`. */
  startDate?: string;
  endDate?: string;
  /** Millisecond timestamps when `allDay === false`. */
  start?: number;
  end?: number;
  topicId?: string;
  ref?: string;
  /** Optional idempotency key for plugin/app/member upsert. */
  key?: string;
  /** Optional source plugin or app label. */
  source?: string;
  by: string;
  remind?: EventReminder;
  createdAt: number;
  updatedAt: number;
}

export type EventSpan =
  | { allDay: true; startDate: string; endDate: string }
  | { allDay: false; start: number; end: number };

export type DaySpanPos = 'single' | 'start' | 'mid' | 'end';

const DAY_RE = /^(\d{4})-(\d\d)-(\d\d)$/;
const MINUTE = 60_000;

export function parseYmd(text: string): Date {
  const parts = DAY_RE.exec(text);
  if (!parts) throw new ArgsError('日期要写成 YYYY-MM-DD');
  const y = Number(parts[1]), m = Number(parts[2]), d = Number(parts[3]);
  const day = new Date(y, m - 1, d);
  if (day.getFullYear() !== y || day.getMonth() !== m - 1 || day.getDate() !== d) {
    throw new ArgsError(`无效的日期：${text}`);
  }
  return day;
}

export function formatYmd(day: Date): string {
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
}

export function formatHm(at: number): string {
  const d = new Date(at);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function parseTimestamp(raw: unknown, label: string): number {
  const value = typeof raw === 'string' ? Date.parse(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(value)) throw new ArgsError(`${label}需要是毫秒时间戳或日期时间字符串`);
  return value;
}

export interface EventSpanInput {
  allDay?: boolean;
  startDate?: string;
  endDate?: string;
  start?: number | string;
  end?: number | string;
}

export function readEventSpan(input: EventSpanInput): EventSpan {
  const hasDate = input.startDate !== undefined || input.endDate !== undefined;
  const hasTime = input.start !== undefined || input.end !== undefined;
  const allDay = input.allDay ?? (hasDate && !hasTime);
  if (allDay) {
    if (hasTime) throw new ArgsError('全天日程请使用 startDate / endDate，不要同时传 start / end');
    if (typeof input.startDate !== 'string') throw new ArgsError('全天日程必须提供 startDate（YYYY-MM-DD）');
    parseYmd(input.startDate);
    const endDate = input.endDate ?? input.startDate;
    parseYmd(endDate);
    if (endDate < input.startDate) throw new ArgsError('结束日期不能早于开始日期');
    return { allDay: true, startDate: input.startDate, endDate };
  }
  if (hasDate) throw new ArgsError('精确时间段日程请使用 start / end，不要同时传 startDate / endDate');
  if (input.start === undefined) throw new ArgsError('请提供开始时间（start）或全天开始日期（startDate）');
  const start = parseTimestamp(input.start, '开始时间');
  const end = input.end === undefined ? start : parseTimestamp(input.end, '结束时间');
  if (end < start) throw new ArgsError('结束时间不能早于开始时间');
  return { allDay: false, start, end };
}

/** Local-time anchor for relative reminders: 09:00 on startDate for all-day events, exact start otherwise. */
export function eventAnchorStart(span: EventSpan): number {
  if (!span.allDay) return span.start;
  const day = parseYmd(span.startDate);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0).getTime();
}

export interface EventReminderInput {
  at?: number | string;
  beforeMinutes?: number;
  targets?: string[];
  content?: string;
}

export function readEventReminder(
  raw: EventReminderInput | null | undefined,
  span: EventSpan,
  now: number,
  opts?: { allowPast?: boolean },
): EventReminder | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ArgsError('remind 需要是对象或 null');
  let at: number;
  let beforeMinutes: number | undefined;
  if (raw.at !== undefined) {
    at = parseTimestamp(raw.at, '提醒时间');
  } else {
    beforeMinutes = raw.beforeMinutes === undefined ? 0 : Number(raw.beforeMinutes);
    if (!Number.isFinite(beforeMinutes) || beforeMinutes < 0) {
      throw new ArgsError('提前提醒分钟数（beforeMinutes）须为不小于 0 的数字');
    }
    at = eventAnchorStart(span) - beforeMinutes * MINUTE;
  }
  if (!opts?.allowPast && at <= now) {
    throw new ArgsError('提醒时间已经过了，请调整提醒时间或关闭提醒');
  }
  const content = typeof raw.content === 'string' && raw.content.trim() ? raw.content.trim() : undefined;
  const targets = Array.isArray(raw.targets) && raw.targets.length ? raw.targets : undefined;
  return {
    at,
    ...(beforeMinutes !== undefined ? { beforeMinutes } : {}),
    ...(targets ? { targets } : {}),
    ...(content ? { content } : {}),
  };
}

export function eventCoversDay(event: CalendarEvent, ymd: string, dayStart: number, dayEnd: number): boolean {
  if (event.allDay) {
    return ymd >= event.startDate! && ymd <= event.endDate!;
  }
  const start = event.start!;
  const end = event.end ?? start;
  return end === start ? (start >= dayStart && start < dayEnd) : (start < dayEnd && end > dayStart);
}

export function eventOverlapsRange(
  event: CalendarEvent,
  fromYmd: string,
  toYmd: string,
  rangeStart: number,
  rangeEnd: number,
): boolean {
  if (event.allDay) {
    return event.startDate! <= toYmd && event.endDate! >= fromYmd;
  }
  const start = event.start!;
  const end = event.end ?? start;
  return end === start ? (start >= rangeStart && start < rangeEnd) : (start < rangeEnd && end > rangeStart);
}

export function eventSpanPosition(event: CalendarEvent, ymd: string): DaySpanPos {
  let firstYmd: string;
  let lastYmd: string;
  if (event.allDay) {
    firstYmd = event.startDate!;
    lastYmd = event.endDate!;
  } else {
    const start = event.start!;
    const end = event.end ?? start;
    firstYmd = formatYmd(new Date(start));
    lastYmd = end > start ? formatYmd(new Date(end - 1)) : firstYmd;
  }
  if (firstYmd === lastYmd) return 'single';
  if (ymd === firstYmd) return 'start';
  if (ymd === lastYmd) return 'end';
  return 'mid';
}

export function combineDaySpan(positions: DaySpanPos[]): DaySpanPos | undefined {
  if (!positions.length) return undefined;
  const hasPrev = positions.some((p) => p === 'mid' || p === 'end');
  const hasNext = positions.some((p) => p === 'start' || p === 'mid');
  if (hasPrev && hasNext) return 'mid';
  if (hasNext) return 'start';
  if (hasPrev) return 'end';
  return 'single';
}

export function eventSortKey(event: CalendarEvent): number {
  if (event.allDay) return parseYmd(event.startDate!).getTime();
  return event.start!;
}

export function describeEventSpan(event: CalendarEvent): string {
  if (event.allDay) {
    return event.startDate === event.endDate ? event.startDate! : `${event.startDate} ~ ${event.endDate}`;
  }
  const start = event.start!;
  const end = event.end ?? start;
  const startDay = formatYmd(new Date(start));
  const startHm = formatHm(start);
  if (end === start) return `${startDay} ${startHm}`;
  const endDay = formatYmd(new Date(end));
  const endHm = formatHm(end);
  return startDay === endDay ? `${startDay} ${startHm} ~ ${endHm}` : `${startDay} ${startHm} ~ ${endDay} ${endHm}`;
}
