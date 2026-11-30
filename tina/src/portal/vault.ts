import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';

/**
 * Everything Tina holds for the portal connection, kept in one file that is encrypted at rest
 * (AES-256-GCM, key from TINA_SECRET_KEY). The key lives in the environment, not in the data directory,
 * so a copy of the data directory alone does not yield a usable token.
 */
export interface Vault {
  /** Tina's registration with the portal's authorization server */
  client?: {mcpUrl: string; issuer: string; authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint: string; scope: string; clientId: string; redirectUri: string; registeredAt: string};
  /** a sign-in that has been started and not yet finished */
  pending?: {state: string; verifier: string; expiresAt: number};
  tokens?: {accessToken: string; refreshToken: string; expiresAt: number; connectedAt: string; refreshedAt: string};
  /** why the connection was dropped, if it was */
  lost?: {at: string; reason: string};
}

const MAGIC = Buffer.from('TINA1');
const file = () => join(DATA_DIR, 'portal.vault');

/** TINA_SECRET_KEY must be exactly 32 random bytes, written as base64 (openssl rand -base64 32) or 64 hex characters. */
export function secretKey(raw: string | undefined = process.env.TINA_SECRET_KEY): Buffer {
  const s = raw?.trim();
  const how = 'Generate one with: openssl rand -base64 32';
  if (!s) throw new Error(`TINA_SECRET_KEY is not set. ${how}`);
  const key = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : /^[A-Za-z0-9+/_-]{43}=?$/.test(s) ? Buffer.from(s, 'base64') : undefined;
  if (!key || key.length !== 32) throw new Error(`TINA_SECRET_KEY must be 32 random bytes in base64 or hex. ${how}`);
  return key;
}

export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

export function unseal(key: Buffer, blob: Buffer): string {
  if (blob.length < MAGIC.length + 28 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a Tina vault file');
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(5, 17));
  d.setAAD(MAGIC);
  d.setAuthTag(blob.subarray(17, 33));
  return Buffer.concat([d.update(blob.subarray(33)), d.final()]).toString('utf8');
}

export const vaultExists = (): boolean => existsSync(file());

export function readVault(key: Buffer): Vault {
  if (!existsSync(file())) return {};
  try { return JSON.parse(unseal(key, readFileSync(file()))) as Vault; } catch {
    throw new Error('The stored portal connection could not be decrypted. TINA_SECRET_KEY is probably not the key it was saved with; restore the old key, or run "npm run admin -- portal disconnect" and connect again.');
  }
}

export function writeVault(key: Buffer, v: Vault): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${file()}.tmp`, seal(key, JSON.stringify(v)), {mode: 0o600});
  renameSync(`${file()}.tmp`, file());
}

export const deleteVault = (): void => rmSync(file(), {force: true});
