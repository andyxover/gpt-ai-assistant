import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';

/**
 * The principal's queue: what staff have asked of the principal through Tina. A meeting request or a message
 * left here changes nothing anywhere else. The principal reads the queue and decides; only then, and only for
 * an approved meeting, is a calendar event made.
 */
export type RequestKind = 'meeting' | 'message';
export type RequestStatus = 'waiting' | 'approved' | 'declined' | 'noted';
export interface Slot { start: string; end: string }
export interface StaffRequest {
  id: string; kind: RequestKind; /** who asked: always the verified sender, never a name typed in a message */ from: string;
  /** what the meeting is about, or the message itself, in the person's own words */ text: string;
  /** times the person offered, for a meeting */ times: Slot[];
  status: RequestStatus; createdAt: string; decidedAt?: string; decidedBy?: string;
  /** a line from the principal, shown to the person who asked */ note?: string;
  /** the meeting as booked */ event?: {id: string; start: string; end: string};
}
interface Book { seq: number; items: StaffRequest[] }

export const MAX_OPEN_PER_PERSON = 8;
const file = () => join(DATA_DIR, 'requests.json');
const load = (): Book => (existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Book) : {seq: 0, items: []});
function save(b: Book): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${file()}.tmp`, JSON.stringify(b, null, 2), {mode: 0o600});
  renameSync(`${file()}.tmp`, file());
}

export function addRequest(r: Pick<StaffRequest, 'kind' | 'from' | 'text' | 'times'>, now: string): StaffRequest {
  const b = load();
  if (b.items.filter((x) => x.from === r.from && x.status === 'waiting').length >= MAX_OPEN_PER_PERSON) throw new Error(`This person already has ${MAX_OPEN_PER_PERSON} requests waiting for the principal. No more can be added until some are answered.`);
  const req: StaffRequest = {...r, id: `R${String(++b.seq).padStart(3, '0')}`, status: 'waiting', createdAt: now};
  b.items.push(req);
  save(b);
  return req;
}
export const allRequests = (status?: RequestStatus): StaffRequest[] => load().items.filter((r) => !status || r.status === status);
/** A person's own requests, newest first. Nobody can see what someone else asked. */
export const requestsFrom = (userId: string, limit = 10): StaffRequest[] => load().items.filter((r) => r.from === userId).reverse().slice(0, limit);
export const findRequest = (id: string): StaffRequest | undefined => load().items.find((r) => r.id === id.trim().toUpperCase());
export function patchRequest(id: string, patch: Partial<StaffRequest>): StaffRequest | undefined {
  const b = load();
  const r = b.items.find((x) => x.id === id);
  if (r) { Object.assign(r, patch); save(b); }
  return r;
}
