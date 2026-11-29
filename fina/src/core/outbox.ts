import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';

/**
 * Messages Fina wants to start herself (daily tracking, red-light notices). Nothing leaves without passing
 * through here: each one is a draft first, and is sent only once approved (by a person, or by policy).
 */
export type DraftStatus = 'pending' | 'approved' | 'sent' | 'failed' | 'cancelled';
export interface Draft {
  id: string; /** stable identity of the message, so the same one is never drafted twice */ key: string;
  kind: 'daily' | 'red_alert'; period: string; asOf: string; to: string; subject: string; text: string;
  status: DraftStatus; createdAt: string; decidedBy?: string; decidedAt?: string; sentAt?: string; sentVia?: string; error?: string;
}
interface Box { seq: number; lastDailyRun?: string; alerted: string[]; drafts: Draft[] }

const file = () => join(DATA_DIR, 'outbox.json');
function load(): Box { return existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Box) : {seq: 0, alerted: [], drafts: []}; }
function save(b: Box): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${file()}.tmp`, JSON.stringify(b, null, 2));
  renameSync(`${file()}.tmp`, file());
}

export const allDrafts = (status?: DraftStatus): Draft[] => load().drafts.filter((d) => !status || d.status === status);
export const hasDraft = (key: string): boolean => load().drafts.some((d) => d.key === key);
export const alerted = (): Set<string> => new Set(load().alerted);
export const lastDailyRun = (): string | undefined => load().lastDailyRun;
export function setLastDailyRun(day: string): void { const b = load(); b.lastDailyRun = day; save(b); }

export function addDraft(d: Omit<Draft, 'id' | 'createdAt'>, now: string, alertKeys: string[] = []): Draft | undefined {
  const b = load();
  if (b.drafts.some((x) => x.key === d.key)) return undefined;
  const draft: Draft = {...d, id: `M${String(++b.seq).padStart(3, '0')}`, createdAt: now};
  b.drafts.push(draft);
  b.alerted = [...new Set([...b.alerted, ...alertKeys])];
  save(b);
  return draft;
}
export function patchDraft(id: string, patch: Partial<Draft>): void {
  const b = load();
  const d = b.drafts.find((x) => x.id === id);
  if (d) { Object.assign(d, patch); save(b); }
}
/** Approve or cancel pending drafts. Only pending ones change; anything already sent or decided is left alone. */
export function decide(ids: string[] | 'all', decision: 'approve' | 'cancel', by: string, now: string): {changed: Draft[]; skipped: string[]} {
  const b = load();
  const want = ids === 'all' ? b.drafts.filter((d) => d.status === 'pending').map((d) => d.id) : ids.map((i) => i.toUpperCase());
  const changed: Draft[] = []; const skipped: string[] = [];
  for (const id of want) {
    const d = b.drafts.find((x) => x.id === id);
    if (!d || d.status !== 'pending') { skipped.push(id); continue; }
    d.status = decision === 'approve' ? 'approved' : 'cancelled'; d.decidedBy = by; d.decidedAt = now;
    changed.push(d);
  }
  save(b);
  return {changed, skipped};
}
/** Put failed sends back in the queue. */
export function retryFailed(): Draft[] {
  const b = load();
  const hit = b.drafts.filter((d) => d.status === 'failed');
  for (const d of hit) { d.status = 'approved'; d.error = undefined; }
  save(b);
  return hit;
}
