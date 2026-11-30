import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR, audit} from '../store.js';

/**
 * Changes Tina has been asked to make (in the portal, in Google) and has not made yet. A change is written
 * down here first and carried out only when the principal confirms it in a later message; unconfirmed ones lapse.
 * This is enforced here, in code: no wording in a prompt, a document, an email or a record can skip it.
 */
export type Via = 'portal' | 'google';
export type ActionStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'expired';
export interface Action {
  id: string; /** which system the change is made in; it decides what carries it out */ via: Via; userId: string; role: string; tool: string; args: Record<string, unknown>;
  /** the message from the principal during which it was proposed; it cannot be confirmed in that same message */
  turnId: string; createdAt: number; expiresAt: number; status: ActionStatus; decidedAt?: number; note?: string;
}
interface Book { seq: number; actions: Action[] }

export const CONFIRM_WINDOW_MS = 15 * 60_000;
const file = () => join(DATA_DIR, 'actions.json');
const load = (): Book => (existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Book) : {seq: 0, actions: []});
function save(b: Book): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${file()}.tmp`, JSON.stringify(b, null, 2), {mode: 0o600});
  renameSync(`${file()}.tmp`, file());
}

/** Lapse anything past its time. Each lapse is recorded once. */
export function sweep(now: number): void {
  const b = load();
  const late = b.actions.filter((a) => a.status === 'pending' && a.expiresAt <= now);
  if (!late.length) return;
  for (const a of late) {
    a.status = 'expired'; a.decidedAt = now;
    audit({at: new Date(now).toISOString(), user: a.userId, role: a.role, tool: `${a.via}:expired`, args: {action: a.id, tool: a.tool}, ok: true});
  }
  save(b);
}

export function propose(a: Pick<Action, 'via' | 'userId' | 'role' | 'tool' | 'args' | 'turnId'>, now: number): Action {
  sweep(now);
  const b = load();
  const action: Action = {...a, id: `A${String(++b.seq).padStart(3, '0')}`, createdAt: now, expiresAt: now + CONFIRM_WINDOW_MS, status: 'pending'};
  b.actions.push(action);
  save(b);
  audit({at: new Date(now).toISOString(), user: a.userId, role: a.role, tool: `${a.via}:proposed`, args: {action: action.id, tool: a.tool, args: a.args}, ok: true});
  return action;
}

export function findAction(id: string, now: number): Action | undefined {
  sweep(now);
  return load().actions.find((a) => a.id === id.trim().toUpperCase());
}

export function setAction(id: string, patch: Partial<Action>): void {
  const b = load();
  const a = b.actions.find((x) => x.id === id);
  if (a) { Object.assign(a, patch); save(b); }
}

export const pendingFor = (userId: string, now: number): Action[] => { sweep(now); return load().actions.filter((a) => a.userId === userId && a.status === 'pending'); };
