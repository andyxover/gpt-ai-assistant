import {appendFileSync, mkdirSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Org} from './types.js';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..');
export const DATA_DIR = process.env.TINA_DATA_DIR ?? join(ROOT, 'data');
const CONFIG_DIR = process.env.TINA_CONFIG_DIR ?? join(ROOT, 'config');

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
export const orgFile = (): string => join(CONFIG_DIR, 'org.json');
export const loadOrg = (): Org => readJson<Org>(orgFile());

/** Who may approve outgoing messages, and which channel to prefer when starting a message to someone. */
export interface NotifyConfig { approval: 'required' | 'auto'; approverRoles: string[]; channelPreference: string[] }
export const loadNotifyConfig = (): NotifyConfig => readJson<NotifyConfig>(join(CONFIG_DIR, 'notifications.json'));

/** Portal tools that only look things up. Anything not named here is treated as a change and needs the principal's confirmation. */
export const loadPortalReadTools = (): Set<string> => loadPortalTools().read;
/**
 * `read`: look-ups (see above). `asPrincipal`: look-ups that must be made with the principal's own sign-in even
 * when Tina has her own portal account, because the answer depends on who is asking.
 */
export function loadPortalTools(): {read: Set<string>; asPrincipal: Set<string>} {
  const j = readJson<{read: string[]; asPrincipal?: string[]}>(join(CONFIG_DIR, 'portal-tools.json'));
  return {read: new Set(j.read), asPrincipal: new Set(j.asPrincipal ?? [])};
}

export interface AuditEntry { at: string; user: string; role: string; tool: string; args: unknown; ok: boolean; result?: string; error?: string }
/** Append-only audit trail: who asked, what was run, and what happened. */
export function audit(e: AuditEntry): void {
  mkdirSync(DATA_DIR, {recursive: true});
  appendFileSync(join(DATA_DIR, 'audit.jsonl'), `${JSON.stringify(e)}\n`);
}
