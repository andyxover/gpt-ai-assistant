import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';

/** Plain-text turns kept per person, shared across channels so a Teams chat can continue by email. */
export interface Turn { role: 'user' | 'assistant'; text: string; at: string; channel: string }
const MAX_TURNS = 24;
const file = (userId: string) => join(DATA_DIR, 'conversations', `${userId.replace(/[^\w.-]/g, '_')}.json`);

export function history(userId: string): Turn[] {
  return existsSync(file(userId)) ? (JSON.parse(readFileSync(file(userId), 'utf8')) as Turn[]) : [];
}
export function remember(userId: string, ...turns: Turn[]): void {
  mkdirSync(join(DATA_DIR, 'conversations'), {recursive: true});
  const all = [...history(userId), ...turns].slice(-MAX_TURNS);
  writeFileSync(`${file(userId)}.tmp`, JSON.stringify(all, null, 2));
  renameSync(`${file(userId)}.tmp`, file(userId));
}
