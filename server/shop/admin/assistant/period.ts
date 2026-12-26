import { eraBounds, type Era } from '../../era';
import { WAT_OFFSET_MS } from '../analytics';

export const DAY_MS = 86_400_000;
const MAX_DAYS = 3650;
export const NAMED = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year', 'last_year', 'all_time'] as const;
type Named = (typeof NAMED)[number];

export interface PeriodArgs {
  days?: number;
  period?: Named;
  from?: string;
  to?: string;
}

export interface Span {
  range: { from: number; to: number };
  days: number;
  label: string;
  /** Set when the pre-launch and launch split cut the period short. */
  note?: string;
}

/** Said to the person as it is, so it never pretends another period is the one they asked for. */
export class PeriodError extends Error {}

export const lagosDay = (at: number) => new Date(at + WAT_OFFSET_MS).toISOString().slice(0, 10);
const startOf = (day: string) => Date.parse(`${day}T00:00:00Z`) - WAT_OFFSET_MS;
export const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY_MS).toISOString().slice(0, 10);
const shiftMonth = (day: string, by: number) => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + by, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + by, Math.min(d, last))).toISOString().slice(0, 10);
};
export const sayDay = (day: string, year = true) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
const sayDays = (first: string, last: string) =>
  first === last ? sayDay(first) : `${sayDay(first, first.slice(0, 4) !== last.slice(0, 4))} to ${sayDay(last)}`;

function named(period: Named, today: string): [string, string] {
  const monday = shiftDay(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  const month = `${today.slice(0, 7)}-01`;
  const year = Number(today.slice(0, 4));
  switch (period) {
    case 'today': return [today, today];
    case 'yesterday': return [shiftDay(today, -1), shiftDay(today, -1)];
    case 'this_week': return [monday, today];
    case 'last_week': return [shiftDay(monday, -7), shiftDay(monday, -1)];
    case 'this_month': return [month, today];
    case 'last_month': return [shiftMonth(month, -1), shiftDay(month, -1)];
    case 'this_year': return [`${year}-01-01`, today];
    case 'last_year': return [`${year - 1}-01-01`, `${year - 1}-12-31`];
    case 'all_time': return ['1970-01-02', today];
  }
}

const realDay = (day: string) => {
  const at = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== day) throw new PeriodError(`${day} is not a real date. Use YYYY-MM-DD.`);
  return day;
};

export function resolvePeriod(a: PeriodArgs, at: { now: number; era: Era; pageDays: number }): Span {
  const today = lagosDay(at.now);
  let from: number;
  let to = at.now + 1;
  let name = '';
  if (a.from || a.to) {
    const last = a.to ? realDay(a.to) : today;
    const first = a.from ? realDay(a.from) : last;
    if (first > last) throw new PeriodError('The first day is after the last day.');
    if (first > today) throw new PeriodError(`${sayDays(first, last)} has not happened yet. Today is ${sayDay(today)}.`);
    from = startOf(first);
    to = Math.min(startOf(shiftDay(last, 1)), to);
  } else if (a.period) {
    const [first, last] = named(a.period, today);
    from = startOf(first);
    to = Math.min(startOf(shiftDay(last, 1)), to);
    name = a.period.charAt(0).toUpperCase() + a.period.slice(1).replace('_', ' ');
  } else {
    const days = a.days ?? at.pageDays;
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new PeriodError(`I can look back from 1 to ${MAX_DAYS} days.`);
    /* The same rolling window as the page, so its figures and these agree. */
    from = at.now - days * DAY_MS;
    name = days === 1 ? 'Last 24 hours' : `Last ${days} days`;
  }

  const bounds = eraBounds(at.era, at.now);
  const kept = { from: Math.max(from, bounds.from), to: Math.min(to, bounds.to) };
  const early = at.era === 'prelaunch';
  const edge = sayDay(lagosDay(early ? bounds.to : bounds.from));
  const cut = kept.to < to || (kept.from > from && a.period !== 'all_time');
  const note = cut
    ? early
      ? `You are viewing Pre-launch, which stops at ${edge}. Switch to Launch at the top of the page for later sales.`
      : `You are viewing Launch, which starts at ${edge}. Switch to Pre-launch at the top of the page for earlier sales.`
    : undefined;
  if (kept.from >= kept.to) throw new PeriodError(`There is nothing to show for that period. ${note ?? ''}`.trim());
  const dates = a.period === 'all_time' && early ? `up to ${sayDay(lagosDay(kept.to - 1))}` : sayDays(lagosDay(kept.from), lagosDay(kept.to - 1));
  return {
    range: kept,
    days: Math.max(1, Math.round((kept.to - kept.from) / DAY_MS)),
    label: name ? `${name} (${dates})` : dates,
    note,
  };
}

const COUNTED = /\b(\d{1,4})\s*-?\s*(day|week|month|year)s?\b/gi;
const SPOKEN = /\b(today|yesterday|(?:this|last) (?:week|month|year)|all[ -]time)\b/gi;

/** The one period a question names in plain words. Nothing when it names none, or several to compare. */
export function askedPeriod(question: string, now: number): PeriodArgs | null {
  const counted = [...question.matchAll(COUNTED)];
  const spoken = [...question.matchAll(SPOKEN)];
  if (counted.length + spoken.length !== 1 || /\d{4}-\d{2}-\d{2}/.test(question)) return null;
  if (spoken[0]) return { period: spoken[0][1]!.toLowerCase().replace(/[ -]/g, '_') as Named };
  const n = Number(counted[0]![1]);
  if (n < 1) return null;
  const unit = counted[0]![2]!.toLowerCase();
  if (unit === 'day') return { days: n };
  if (unit === 'week') return { days: n * 7 };
  if (unit === 'year' && n > 10) return null;
  return { from: shiftDay(shiftMonth(lagosDay(now), -n * (unit === 'year' ? 12 : 1)), 1) };
}
