/**
 * Date-range and bucketing math for revenue analysis (SOW/BRD 1.18).
 *
 * The requirement is that stakeholders "view analysis of their revenues".
 * Both dashboards previously showed a single month-to-date figure, which
 * satisfies the letter of that and not the intent — a number is not an
 * analysis. This module is the shared half of the fix: parsing a requested
 * range, choosing sane buckets for it, and labelling them. The admin's
 * platform-wide view (routes/admin.ts) and the provider's own view
 * (routes/practice.ts) both build on it so "this month" cannot come to mean
 * two different windows on two screens again.
 *
 * Everything here works in the server's local timezone, matching how
 * summarizeEarnings and /admin/stats already decide what "this month" is.
 */

export type Granularity = 'day' | 'week' | 'month';

export interface ResolvedRange {
  from: Date;
  /** Exclusive upper bound — half-open [from, to), so buckets can't double-count a boundary row. */
  to: Date;
  granularity: Granularity;
  /** The equally-long window immediately before `from`, for period-over-period deltas. */
  previousFrom: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function startOfWeek(d: Date): Date {
  const day = startOfDay(d);
  // Monday-based: a "week" that splits Saturday from Sunday reads oddly in a
  // clinic's own weekly numbers.
  const shift = (day.getDay() + 6) % 7;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - shift);
}

function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

/**
 * Pick buckets that produce a readable chart for the span asked for, when the
 * caller didn't choose. Roughly: up to ~6 weeks daily, up to ~6 months weekly,
 * anything longer monthly. A year of daily bars is 365 columns nobody can read.
 */
function defaultGranularity(from: Date, to: Date): Granularity {
  const days = Math.max(1, Math.round((to.getTime() - from.getTime()) / DAY_MS));
  if (days <= 45) return 'day';
  if (days <= 190) return 'week';
  return 'month';
}

/**
 * Resolve a requested window. Both bounds are optional: with neither, the
 * range is the current calendar month, which is what both dashboards showed
 * before this existed — so an un-parameterised call still answers the same
 * question it used to.
 *
 * `to` arrives as an inclusive calendar date from the client (a date picker's
 * "through the 31st") and is converted to an exclusive next-midnight bound
 * here, so a payment taken at 4pm on the last day is inside the range.
 */
export function resolveRange(input: { from?: string; to?: string; granularity?: Granularity }): ResolvedRange {
  const now = new Date();
  const parsed = (value: string | undefined): Date | null => {
    if (!value) return null;
    // A bare yyyy-mm-dd is parsed by `new Date` as UTC midnight, which lands on
    // the PREVIOUS day everywhere west of Greenwich — a "from the 1st" range
    // would quietly start on the 31st. Date-only input is a calendar date, so
    // build it in local time; anything with a time component keeps its offset.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.exec(value);
    const d = dateOnly ? new Date(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10))) : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const from = startOfDay(parsed(input.from) ?? startOfMonth(now));
  const rawTo = parsed(input.to);
  const to = rawTo ? new Date(startOfDay(rawTo).getTime() + DAY_MS) : startOfDay(new Date(now.getTime() + DAY_MS));

  // A backwards range is a client bug, not something to serve nonsense for.
  const safeTo = to.getTime() > from.getTime() ? to : new Date(from.getTime() + DAY_MS);
  const granularity = input.granularity ?? defaultGranularity(from, safeTo);
  const span = safeTo.getTime() - from.getTime();

  return { from, to: safeTo, granularity, previousFrom: new Date(from.getTime() - span) };
}

/** The bucket a timestamp belongs to, as a sortable yyyy-mm-dd key. */
export function bucketKey(at: Date, granularity: Granularity): string {
  const start = granularity === 'month' ? startOfMonth(at) : granularity === 'week' ? startOfWeek(at) : startOfDay(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
}

/**
 * Every bucket in the range, in order — including the empty ones.
 *
 * Charting only the buckets that have data is the classic way to draw a
 * flattering trend: three scattered good days become a rising line with no
 * visible gaps. A zero-revenue Tuesday is a real data point and gets a column.
 */
export function bucketsIn(range: ResolvedRange): string[] {
  const keys: string[] = [];
  const cursor =
    range.granularity === 'month'
      ? startOfMonth(range.from)
      : range.granularity === 'week'
        ? startOfWeek(range.from)
        : startOfDay(range.from);

  while (cursor.getTime() < range.to.getTime()) {
    keys.push(bucketKey(cursor, range.granularity));
    if (range.granularity === 'month') cursor.setMonth(cursor.getMonth() + 1);
    else cursor.setDate(cursor.getDate() + (range.granularity === 'week' ? 7 : 1));
  }
  return keys;
}

/** Axis label for a bucket key — "Jul 14", "Wk of Jul 14", "Jul 2026". */
export function bucketLabel(key: string, granularity: Granularity): string {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  if (granularity === 'month') return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  const short = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return granularity === 'week' ? `Wk of ${short}` : short;
}

/** Percentage change vs. the previous period; null when there's no base to compare against. */
export function pctChange(current: number, previous: number): number | null {
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}
