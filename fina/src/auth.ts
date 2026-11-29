import type {Org, User} from './types.js';

/**
 * Identity comes from the process environment set by the deployment (FINA_USER), never from tool arguments
 * or message text. "I'm the chairman" in a prompt changes nothing.
 */
export function currentUser(org: Org, id = process.env.FINA_USER): User {
  if (!id) throw new Error('未設定使用者身分（FINA_USER）。身分由登入帳號決定，不接受訊息內自述。');
  const u = org.users.find((x) => x.id === id);
  if (!u) throw new Error(`未授權的使用者：${id}`);
  return u;
}

/** Cinemas this user may see. `undefined` means all. */
export function visibleCinemas(u: User): string[] | undefined {
  return u.role === 'cinema_accounting' ? (u.cinemas ?? []) : undefined;
}
export function canUpdate(u: User, cinemaId: string): boolean {
  if (u.role === 'cfo' || u.role === 'hq_accounting') return true;
  if (u.role === 'cinema_accounting') return (u.cinemas ?? []).includes(cinemaId);
  return false; // executives read only
}
export const canOpenPeriod = (u: User): boolean => u.role === 'cfo' || u.role === 'hq_accounting';
export const canSeeReview = (u: User): boolean => u.role !== 'cinema_accounting';
