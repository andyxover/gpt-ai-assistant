import {appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {CloseCalendar, Org, Period} from './types.js';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..');
export const DATA_DIR = process.env.FINA_DATA_DIR ?? join(ROOT, 'data');
const CONFIG_DIR = process.env.FINA_CONFIG_DIR ?? join(ROOT, 'config');

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
export const loadOrg = (): Org => readJson<Org>(join(CONFIG_DIR, 'org.json'));
export const loadCalendar = (): CloseCalendar => readJson<CloseCalendar>(join(CONFIG_DIR, 'close-calendar.json'));

const periodFile = (period: string) => join(DATA_DIR, `close-${period}.json`);
export function loadPeriod(period: string): Period | undefined {
  const f = periodFile(period);
  return existsSync(f) ? readJson<Period>(f) : undefined;
}
/** Every period that has a tracking sheet, oldest first. */
export function listPeriods(): string[] {
  return existsSync(DATA_DIR) ? readdirSync(DATA_DIR).map((f) => f.match(/^close-(\d{4}-\d{2})\.json$/)?.[1]).filter((x): x is string => !!x).sort() : [];
}
export interface NotifyConfig { approval: 'required' | 'auto'; approverRoles: string[]; channelPreference: string[]; daily: {time: string; roles: string[]}; redAlert: {roles: string[]} }
export const loadNotifyConfig = (): NotifyConfig => readJson<NotifyConfig>(join(CONFIG_DIR, 'notifications.json'));
export function savePeriod(p: Period): void {
  mkdirSync(DATA_DIR, {recursive: true});
  const f = periodFile(p.period);
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, JSON.stringify(p, null, 2));
  renameSync(tmp, f); // atomic replace
}

export interface AuditEntry { at: string; user: string; role: string; tool: string; args: unknown; ok: boolean; result?: string; error?: string }
/** Append-only audit trail: who asked, what was run, and what happened. */
export function audit(e: AuditEntry): void {
  mkdirSync(DATA_DIR, {recursive: true});
  appendFileSync(join(DATA_DIR, 'audit.jsonl'), `${JSON.stringify(e)}\n`);
}
