import type {Org} from './types.js';

const parse = (s: string) => new Date(`${s}T00:00:00Z`);

export function isWorkday(date: string, org: Pick<Org, 'holidays' | 'makeupWorkdays'>): boolean {
  if (org.makeupWorkdays.includes(date)) return true;
  if (org.holidays.includes(date)) return false;
  const dow = parse(date).getUTCDay();
  return dow !== 0 && dow !== 6;
}

/** Asia/Taipei calendar date. */
export const todayISO = (): string => new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei'}).format(new Date());
