const DAY = 86_400_000;
const clock = (at: Date) => at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = (at: Date, size: 'long' | 'short') => at.toLocaleDateString(undefined, { weekday: size });
const date = (at: Date, now: Date) =>
  at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });

/* Built from the calendar, not by taking away 24 hours, so a clock change cannot move a chat to the wrong day. */
const daysAgo = (at: Date, now: Date) =>
  Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(at.getFullYear(), at.getMonth(), at.getDate())) / DAY);
const NEAR = ['Today', 'Yesterday', 'Day before yesterday'];

/** The heading a chat sits under, and what is left to say beside it. */
export function chatWhen(ms: number, now = new Date()): { group: string; label: string } {
  const at = new Date(ms);
  const ago = Math.max(0, daysAgo(at, now));
  const near = NEAR[ago];
  if (near) return { group: near, label: clock(at) };
  /* Weeks start on Monday. */
  const intoWeek = (now.getDay() + 6) % 7;
  if (ago <= intoWeek) return { group: 'Earlier this week', label: `${weekday(at, 'short')}, ${clock(at)}` };
  if (ago <= intoWeek + 7) return { group: 'Last week', label: `${weekday(at, 'short')}, ${clock(at)}` };
  const months = (now.getFullYear() - at.getFullYear()) * 12 + now.getMonth() - at.getMonth();
  const label = date(at, now);
  if (months === 0) return { group: 'Earlier this month', label };
  if (months === 1) return { group: 'Last month', label };
  if (at.getFullYear() === now.getFullYear()) return { group: 'Earlier this year', label };
  return { group: String(at.getFullYear()), label };
}

/** The line inside a chat where a new day starts. */
export function dayLine(ms: number, now = new Date()): string {
  const at = new Date(ms);
  return `${NEAR[Math.max(0, daysAgo(at, now))] ?? `${weekday(at, 'long')}, ${date(at, now)}`}, ${clock(at)}`;
}

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
