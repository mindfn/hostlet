import type { When } from 'hostlet/sdk';
const MINUTE = 60_000;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** The first time it is due after `t`. Nothing for a single time that has passed. */
export function nextAfter(when: When, t: number): number | null {
  if (when.kind === 'once') return when.at > t ? when.at : null;
  if (when.kind === 'every') {
    const step = when.minutes * MINUTE;
    return when.from + Math.max(1, Math.floor((t - when.from) / step) + 1) * step;
  }
  const [hours, minutes] = when.time.split(':').map(Number) as [number, number];
  const day = new Date(t);
  for (let i = 0; i <= 7; i++) {
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i, hours, minutes);
    if (at.getTime() > t && (!when.days || when.days.includes(at.getDay()))) return at.getTime();
  }
  return null;
}

/** Every time it is due from `from` up to, not including, `to`. */
export function between(when: When, from: number, to: number, limit = Infinity): number[] {
  const out: number[] = [];
  for (let at = nextAfter(when, from - 1); at !== null && at < to && out.length < limit; at = nextAfter(when, at)) out.push(at);
  return out;
}

/** It was due at `next` and it is `now`: the last time it was due up to now, and how many times before that were passed over. */
export function lastDue(when: When, next: number, now: number): { due: number; missed: number } {
  if (when.kind === 'once') return { due: next, missed: 0 };
  if (when.kind === 'every') {
    const missed = Math.floor((now - next) / (when.minutes * MINUTE));
    return { due: next + missed * when.minutes * MINUTE, missed };
  }
  let due = next;
  let missed = 0;
  for (let at = nextAfter(when, due); at !== null && at <= now; at = nextAfter(when, at)) {
    due = at;
    missed++;
  }
  return { due, missed };
}

/** What a person or a member asked for, checked once. `now` is when they asked. */
export function readWhen(input: unknown, now: number): When {
  const given = (input ?? {}) as Record<string, unknown>;
  if (given.kind === 'once') {
    const at = typeof given.at === 'string' ? Date.parse(given.at) : Number(given.at);
    if (!Number.isFinite(at)) throw new Error('一次性的任务要给一个时刻（at：毫秒时间戳，或 2026-11-23T18:00 这样的时间）');
    if (at <= now) throw new Error('这个时间已经过了');
    return { kind: 'once', at };
  }
  if (given.kind === 'every') {
    const minutes = Number(given.minutes);
    if (!Number.isFinite(minutes) || minutes < 1) throw new Error('每隔多久要给分钟数（minutes），最少 1 分钟');
    const from = given.from === undefined ? now : Number(given.from);
    if (!Number.isFinite(from)) throw new Error('from 要是毫秒时间戳');
    return { kind: 'every', minutes, from };
  }
  if (given.kind === 'daily') {
    const time = String(given.time ?? '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('几点几分要写成 HH:MM，比如 09:00');
    if (given.days === undefined) return { kind: 'daily', time };
    const days = Array.isArray(given.days) ? [...new Set(given.days.map(Number))].sort() : [];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('周几要给 0（周日）到 6（周六）里的至少一个');
    return days.length === 7 ? { kind: 'daily', time } : { kind: 'daily', time, days };
  }
  throw new Error('什么时候（when.kind）只有三种：once（一次）、every（每隔几分钟）、daily（每天或每周几的几点）');
}

/** The rule in words. */
export function describe(when: When): string {
  if (when.kind === 'once') return `一次，${new Date(when.at).toLocaleString()}`;
  if (when.kind === 'every') return when.minutes % 60 === 0 ? `每隔 ${when.minutes / 60} 小时` : `每隔 ${when.minutes} 分钟`;
  return `${when.days ? `每周${when.days.map((d) => WEEKDAYS[d]).join('、')}` : '每天'} ${when.time}`;
}
