import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';

/** Every file an identified person has sent, numbered, so a tool can be told "use F0012" instead of being handed bytes. */
export interface FileRef { id: string; userId: string; filename: string; mime: string; size: number; path: string; at: string }
const index = () => join(DATA_DIR, 'files.jsonl');
const all = (): FileRef[] => (existsSync(index()) ? readFileSync(index(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as FileRef) : []);

export function registerFile(userId: string, filename: string, mime: string, size: number, path: string, at: string): string {
  mkdirSync(DATA_DIR, {recursive: true});
  const id = `F${String(all().length + 1).padStart(4, '0')}`;
  appendFileSync(index(), `${JSON.stringify({id, userId, filename, mime, size, path, at} satisfies FileRef)}\n`);
  return id;
}
/** A person's own recent files, newest first. Nobody can list or open what someone else sent. */
export const filesFor = (userId: string, limit = 20): FileRef[] => all().filter((f) => f.userId === userId).reverse().slice(0, limit);
export function openFile(userId: string, id: string): FileRef & {data: Buffer} {
  const f = all().find((x) => x.id === id.trim().toUpperCase() && x.userId === userId);
  if (!f) throw new Error(`File ${id} not found. Only files this person sent themselves can be used.`);
  if (!existsSync(f.path)) throw new Error(`File ${id} (${f.filename}) is no longer in storage. Please send it again.`);
  return {...f, data: readFileSync(f.path)};
}
