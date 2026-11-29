import type {Org} from './types.js';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const parse = (s: string) => new Date(`${s}T00:00:00Z`);

export function isWorkday(date: string, org: Pick<Org, 'holidays' | 'makeupWorkdays'>): boolean {
  if (org.makeupWorkdays.includes(date)) return true;
  if (org.holidays.includes(date)) return false;
  const dow = parse(date).getUTCDay();
  return dow !== 0 && dow !== 6;
}

/** Move `n` working days from `date` (negative = backwards). n = 0 returns `date` unchanged. */
export function addWorkdays(date: string, n: number, org: Pick<Org, 'holidays' | 'makeupWorkdays'>): string {
  const d = parse(date);
  const dir = n < 0 ? -1 : 1;
  let left = Math.abs(n);
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + dir);
    if (isWorkday(iso(d), org)) left--;
  }
  return iso(d);
}

/** Working days from `from` (exclusive) to `to` (inclusive). 0 when `to` <= `from`. */
export function workdaysBetween(from: string, to: string, org: Pick<Org, 'holidays' | 'makeupWorkdays'>): number {
  if (to <= from) return 0;
  const d = parse(from);
  let n = 0;
  while (iso(d) < to) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isWorkday(iso(d), org)) n++;
  }
  return n;
}

/** Last working day of a `YYYY-MM` month. */
export function lastWorkdayOfMonth(period: string, org: Pick<Org, 'holidays' | 'makeupWorkdays'>): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 0));
  while (!isWorkday(iso(d), org)) d.setUTCDate(d.getUTCDate() - 1);
  return iso(d);
}

export const todayISO = (): string => {
  // Asia/Taipei calendar date
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei'}).format(new Date());
};
