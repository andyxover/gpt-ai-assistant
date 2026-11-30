import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {audit} from '../store.js';
import {deleteVault, readVault, secretKey, vaultExists, writeVault} from '../portal/vault.js';

/**
 * Tina's own Google Workspace account. She signs in as herself, once, through Google's ordinary OAuth consent
 * screen, and keeps a refresh token in the encrypted vault. She never signs in as the principal: what she can
 * reach in Google is what people have shared with her account (the principal's calendar, Drive folders) plus her
 * own mailbox. Unsharing takes it away again.
 *
 * Two ways to finish the sign-in, because a public address may not exist yet:
 *   gateway   Google sends the browser back to <TINA_PUBLIC_URL>/oauth/google/callback
 *   loopback  Google sends the browser to http://127.0.0.1:<port>/oauth/google/callback on the machine where the
 *             admin command runs; if the browser is on another machine, the admin pastes the address it landed on
 * https://developers.google.com/identity/protocols/oauth2/web-server
 * https://developers.google.com/identity/protocols/oauth2/native-app
 *
 * Tokens never appear in logs, error messages or the audit trail.
 */
export const GOOGLE_CALLBACK = '/oauth/google/callback';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
/** The only hosts Tina's Google token is ever sent to. */
const API_HOSTS = new Set(['www.googleapis.com', 'gmail.googleapis.com', 'openidconnect.googleapis.com']);

/**
 * The least that covers the job:
 *   openid, email     to check the account that signed in is Tina's
 *   calendar.events   read and write events on calendars shared with her (no calendar settings, no sharing)
 *   gmail.readonly    read and search her own mailbox
 *   gmail.send        send from her own mailbox
 *   drive             read files shared with her and add files to shared folders. Google has no narrower scope
 *                     that can read a file someone else shared; Tina's code never deletes or re-shares.
 */
export const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/drive'];
const NEEDED = SCOPES.filter((s) => s.startsWith('https://'));

const PENDING_MS = 10 * 60_000;
const SKEW_MS = 60_000;

export interface GoogleSettings {
  /** the principal's calendar as Tina sees it: normally the principal's school email address */
  calendarId?: string;
  /** Drive folders Tina files into, by the name people call them */
  folders: {name: string; id: string}[];
  timeZone: string;
  /** when the principal can be booked, local time, e.g. 08:00–17:30 */
  officeHours: {start: string; end: string};
}
export interface GoogleOptions { clientId: string; clientSecret: string; /** Tina's own address; any other account is refused */ account: string; publicUrl?: string; loopbackPort?: number; key: Buffer; settings?: Partial<GoogleSettings>; http?: typeof fetch; now?: () => number }
export type ConnectMode = 'gateway' | 'loopback';
export interface GoogleStatus { state: 'connected' | 'pending' | 'not_connected'; detail: string }

interface GVault {
  pending?: {state: string; verifier: string; redirectUri: string; expiresAt: number};
  tokens?: {accessToken: string; refreshToken: string; expiresAt: number; email: string; scope: string; connectedAt: string; refreshedAt: string};
  lost?: {at: string; reason: string};
}

const b64 = (b: Buffer) => b.toString('base64url');
export class GoogleError extends Error { constructor(message: string, readonly status: number) { super(message); } }

export class Google {
  private readonly http: typeof fetch;
  private readonly now: () => number;
  private refreshing?: Promise<string>;
  readonly account: string;
  readonly settings: GoogleSettings;

  constructor(private readonly o: GoogleOptions) {
    this.http = o.http ?? fetch;
    this.now = o.now ?? Date.now;
    this.account = o.account.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(this.account)) throw new Error('TINA_GOOGLE_ACCOUNT must be Tina\'s own Google address, for example tina@school.example');
    this.settings = {calendarId: o.settings?.calendarId, folders: o.settings?.folders ?? [], timeZone: o.settings?.timeZone ?? 'Asia/Taipei', officeHours: o.settings?.officeHours ?? {start: '08:00', end: '17:30'}};
  }

  private vault(): GVault { return readVault<GVault>(this.o.key, 'google'); }
  private save(v: GVault): void { writeVault(this.o.key, v, 'google'); }

  redirectUri(mode: ConnectMode): string {
    if (mode === 'loopback') return `http://127.0.0.1:${this.o.loopbackPort ?? 8788}${GOOGLE_CALLBACK}`;
    let u: URL;
    try { u = new URL(String(this.o.publicUrl)); } catch { throw new Error('TINA_PUBLIC_URL is not set, so Google cannot send the sign-in back to the gateway. Use: npm run admin -- google connect --loopback'); }
    if (u.protocol !== 'https:') throw new Error('TINA_PUBLIC_URL must be an https address. Without one, use: npm run admin -- google connect --loopback');
    return new URL(GOOGLE_CALLBACK, u).toString();
  }

  /** Start a sign-in. Returns the address to open in a browser signed in as Tina; it works once, for ten minutes. */
  beginConnect(mode: ConnectMode): string {
    const redirectUri = this.redirectUri(mode);
    const state = b64(randomBytes(32));
    const verifier = b64(randomBytes(48));
    this.save({...this.vault(), pending: {state, verifier, redirectUri, expiresAt: this.now() + PENDING_MS}});
    const u = new URL(AUTH_URL);
    const q: Record<string, string> = {
      client_id: this.o.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), state,
      access_type: 'offline', prompt: 'consent', // offline + consent: Google returns a refresh token every time
      login_hint: this.account, hd: this.account.split('@')[1],
      code_challenge: b64(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Is this the sign-in Tina is waiting for? */
  expects(state: string | null): boolean {
    let p: GVault['pending'];
    try { p = this.vault().pending; } catch { return false; }
    const given = Buffer.from(state ?? '');
    return Boolean(p) && given.length === Buffer.from(p!.state).length && timingSafeEqual(given, Buffer.from(p!.state));
  }

  /** The address the browser ended up on, pasted by the administrator (loopback sign-in from another machine). */
  completeFromUrl(pasted: string): Promise<{ok: boolean; message: string}> {
    let u: URL;
    try { u = new URL(pasted.trim()); } catch { return Promise.resolve({ok: false, message: 'That is not an address. Paste the whole address from the browser\'s address bar, starting with http://127.0.0.1'}); }
    return this.completeCallback(u.searchParams);
  }

  /**
   * Google sends the browser back here. Only a request carrying the exact `state` of the sign-in in progress is
   * acted on. The account that signed in must be Tina's own; anyone else's sign-in is revoked and thrown away.
   */
  async completeCallback(q: URLSearchParams): Promise<{ok: boolean; message: string}> {
    const again = 'Start again with: npm run admin -- google connect';
    if (!this.expects(q.get('state'))) return {ok: false, message: `This sign-in link is not the one Tina is waiting for. ${again}`};
    const v = this.vault();
    const p = v.pending!;
    this.save({...v, pending: undefined}); // one use, whatever happens next
    const at = new Date(this.now()).toISOString();
    const fail = (error: string, message: string) => { audit({at, user: 'system', role: 'system', tool: 'google:connect', args: {}, ok: false, error}); return {ok: false, message}; };
    if (p.expiresAt < this.now()) return {ok: false, message: `This sign-in link has expired. ${again}`};
    if (q.get('error') || !q.get('code')) return fail('sign-in was declined', 'The sign-in was not completed, so nothing was connected.');

    const res = await this.post(TOKEN_URL, {grant_type: 'authorization_code', code: q.get('code')!, code_verifier: p.verifier, redirect_uri: p.redirectUri, client_id: this.o.clientId, client_secret: this.o.clientSecret}, 'Google sign-in');
    const b = res.body ?? {};
    if (res.status !== 200 || typeof b.access_token !== 'string') return fail(`token endpoint ${res.status} ${String(b.error ?? '')}`, `Google did not accept the sign-in (${String(b.error ?? res.status)}). Check GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET, and that ${p.redirectUri} is listed as an authorised redirect URI of that client. ${again}`);
    const drop = () => this.post(REVOKE_URL, {token: String(b.refresh_token ?? b.access_token)}, 'Google sign-out').catch(() => undefined);

    // Who signed in? Asked of Google with the new token, never taken from anything in the request.
    const who = await this.http(USERINFO_URL, {headers: {authorization: `Bearer ${b.access_token}`}, redirect: 'error', signal: AbortSignal.timeout(60_000)}).then((r) => (r.ok ? r.json() : undefined), () => undefined) as {email?: string; email_verified?: boolean} | undefined;
    const email = String(who?.email ?? '').toLowerCase();
    if (!email || who?.email_verified === false || email !== this.account) {
      await drop();
      return fail(`wrong account: ${email || 'unknown'}`, `Refused: the account that signed in was ${email || 'not identified'}, but Tina's Google account is ${this.account}. Nothing was connected and that sign-in was cancelled. Sign in as ${this.account} and try again. ${again}`);
    }
    const granted = String(b.scope ?? '').split(/\s+/);
    const missing = NEEDED.filter((s) => !granted.includes(s));
    if (missing.length) { await drop(); return fail(`permissions not granted: ${missing.join(' ')}`, `Refused: not every permission was ticked on Google's consent screen (missing: ${missing.map((s) => s.split('/').pop()).join(', ')}). Tina needs all of them. ${again}`); }
    if (typeof b.refresh_token !== 'string') { await drop(); return fail('no refresh token', `Google did not return a lasting sign-in. ${again}`); }

    this.save({tokens: {accessToken: b.access_token, refreshToken: b.refresh_token, expiresAt: this.now() + (Number(b.expires_in) > 0 ? Number(b.expires_in) : 3600) * 1000, email, scope: granted.join(' '), connectedAt: at, refreshedAt: at}});
    audit({at, user: 'system', role: 'system', tool: 'google:connect', args: {account: email}, ok: true});
    return {ok: true, message: `Connected. Tina is signed in to Google as ${email}.`};
  }

  private async post(url: string, form: Record<string, string>, what: string): Promise<{status: number; body: any}> {
    let res: Response;
    try { res = await this.http(url, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json'}, body: new URLSearchParams(form).toString()}); } catch (e) {
      throw new Error(`${what}: could not reach Google (${e instanceof Error ? e.message : e})`);
    }
    const text = await res.text();
    let body: any;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    return {status: res.status, body};
  }

  private accessToken(force = false): Promise<string> {
    const v = this.vault();
    if (!v.tokens) throw new Error('Tina is not connected to Google. An administrator can connect her with: npm run admin -- google connect');
    if (!force && v.tokens.expiresAt - SKEW_MS > this.now()) return Promise.resolve(v.tokens.accessToken);
    this.refreshing ??= (async () => {
      const r = await this.post(TOKEN_URL, {grant_type: 'refresh_token', refresh_token: v.tokens!.refreshToken, client_id: this.o.clientId, client_secret: this.o.clientSecret}, 'Google sign-in');
      const at = new Date(this.now()).toISOString();
      if (r.status === 200 && typeof r.body?.access_token === 'string') {
        // Google normally keeps the same refresh token; if it ever sends a new one, that one is kept.
        this.save({...this.vault(), tokens: {...v.tokens!, accessToken: r.body.access_token, refreshToken: typeof r.body.refresh_token === 'string' ? r.body.refresh_token : v.tokens!.refreshToken, expiresAt: this.now() + (Number(r.body.expires_in) > 0 ? Number(r.body.expires_in) : 3600) * 1000, refreshedAt: at}, lost: undefined});
        return r.body.access_token as string;
      }
      if (r.status === 400 || r.status === 401) { // invalid_grant: revoked, password changed, or removed by an administrator
        this.save({...this.vault(), tokens: undefined, lost: {at, reason: 'Google no longer accepts the stored sign-in'}});
        audit({at, user: 'system', role: 'system', tool: 'google:connection_lost', args: {}, ok: false, error: String(r.body?.error ?? 'refresh refused')});
        throw new Error('Google no longer accepts Tina\'s sign-in. An administrator needs to connect her again with: npm run admin -- google connect');
      }
      throw new Error(`Google sign-in: unexpected answer while renewing (${r.status}).`);
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  /** One call to a Google API as Tina. Throws a GoogleError with Google's own explanation when refused. */
  async call(method: string, url: string, init: {query?: Record<string, string | number | boolean | undefined>; json?: unknown; body?: BodyInit; headers?: Record<string, string>; raw?: boolean} = {}): Promise<any> {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !API_HOSTS.has(u.hostname)) throw new Error(`Refusing to send Tina's Google sign-in to ${u.hostname}`);
    for (const [k, val] of Object.entries(init.query ?? {})) if (val !== undefined && val !== '') u.searchParams.set(k, String(val));
    const send = async (token: string) => {
      try {
        return await this.http(u, {method, redirect: 'error', signal: AbortSignal.timeout(120_000), headers: {authorization: `Bearer ${token}`, accept: 'application/json', ...(init.json !== undefined ? {'content-type': 'application/json'} : {}), ...init.headers}, body: init.json !== undefined ? JSON.stringify(init.json) : init.body});
      } catch (e) { throw new Error(`Could not reach Google (${e instanceof Error ? e.message : e})`); }
    };
    let res = await send(await this.accessToken());
    if (res.status === 401) res = await send(await this.accessToken(true));
    if (!res.ok) {
      const text = await res.text();
      let why = '';
      try { why = String(JSON.parse(text)?.error?.message ?? ''); } catch { why = ''; }
      throw new GoogleError(`Google refused (${res.status})${why ? `: ${why.slice(0, 300)}` : ''}`, res.status);
    }
    if (init.raw) return Buffer.from(await res.arrayBuffer());
    if (res.status === 204) return undefined;
    const text = await res.text();
    try { return text ? JSON.parse(text) : undefined; } catch { throw new Error(`Google gave an answer Tina could not read (HTTP ${res.status}).`); }
  }

  connected(): boolean { try { return Boolean(this.vault().tokens); } catch { return false; } }

  status(): GoogleStatus {
    const v = this.vault();
    if (v.tokens) return {state: 'connected', detail: `Signed in to Google as ${v.tokens.email} since ${v.tokens.connectedAt} (last renewed ${v.tokens.refreshedAt}).`};
    if (v.pending && v.pending.expiresAt > this.now()) return {state: 'pending', detail: 'A Google sign-in has been started and not finished yet.'};
    return {state: 'not_connected', detail: v.lost ? `Not connected: ${v.lost.reason} (${v.lost.at}).` : 'Not connected.'};
  }

  /** Cancel the sign-in at Google and forget it here. */
  async disconnect(): Promise<string> {
    if (!vaultExists('google')) return 'Tina was not connected to Google.';
    let revoked = false;
    try { const t = this.vault().tokens; if (t) revoked = (await this.post(REVOKE_URL, {token: t.refreshToken}, 'Google sign-out')).status === 200; } catch { revoked = false; }
    deleteVault('google');
    audit({at: new Date(this.now()).toISOString(), user: 'system', role: 'system', tool: 'google:disconnect', args: {revoked}, ok: true});
    return revoked ? 'Tina\'s Google sign-in was cancelled at Google and deleted here.' : 'Tina\'s Google sign-in was deleted here. Google did not confirm cancelling it; to be sure, remove the app at https://myaccount.google.com/permissions while signed in as Tina.';
  }
}

const parseFolders = (s: string | undefined): {name: string; id: string}[] => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.lastIndexOf('='); if (i < 1 || i === x.length - 1) throw new Error('GOOGLE_DRIVE_FOLDERS must look like: Letters=<folder id>,Minutes=<folder id>'); return {name: x.slice(0, i).trim(), id: x.slice(i + 1).trim()}; });
function parseHours(s: string | undefined): {start: string; end: string} | undefined {
  if (!s) return undefined;
  const m = /^(\d{2}:\d{2})\s*[-–]\s*(\d{2}:\d{2})$/.exec(s.trim());
  if (!m || m[1] >= m[2]) throw new Error('TINA_OFFICE_HOURS must look like 08:00-17:30');
  return {start: m[1], end: m[2]};
}

/** The Google connection described by the environment, or undefined when Google is not configured. */
export function googleFromEnv(env: Record<string, string | undefined> = process.env): Google | undefined {
  if (!env.GOOGLE_OAUTH_CLIENT_ID && !env.GOOGLE_OAUTH_CLIENT_SECRET && !env.TINA_GOOGLE_ACCOUNT) return undefined;
  const missing = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'TINA_GOOGLE_ACCOUNT'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Google is only partly configured. Still missing: ${missing.join(', ')}`);
  return new Google({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID!, clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET!, account: env.TINA_GOOGLE_ACCOUNT!, publicUrl: env.TINA_PUBLIC_URL,
    loopbackPort: env.GOOGLE_OAUTH_LOOPBACK_PORT ? Number(env.GOOGLE_OAUTH_LOOPBACK_PORT) : undefined, key: secretKey(env.TINA_SECRET_KEY),
    settings: {calendarId: env.GOOGLE_PRINCIPAL_CALENDAR_ID?.trim() || undefined, folders: parseFolders(env.GOOGLE_DRIVE_FOLDERS), timeZone: env.TINA_TIMEZONE || undefined, officeHours: parseHours(env.TINA_OFFICE_HOURS)},
  });
}
