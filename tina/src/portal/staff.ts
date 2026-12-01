import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR, audit} from '../store.js';
import type {Org, User} from '../types.js';
import {CALLBACK_PATH, Portal, userProfile} from './client.js';
import {secretKey} from './vault.js';

/**
 * Every portal sign-in goes through the pages here: a member of staff's own, the principal's and Tina's own.
 *
 * Each member of staff may connect THEIR OWN portal account to Tina. She then answers that person with exactly
 * what the portal allows that person, and never with what Tina's or the principal's sign-in could see.
 *
 * The portal cannot tell Tina who signed in, so the link Tina gives someone does not go to the portal directly.
 * It opens a page of Tina's own that names the person the connection is for; only pressing Continue there goes
 * on to the portal, and the page the portal sends them back to names the person again. A link is given only in
 * that person's own verified chat, works once, and expires after ten minutes.
 *
 * The sign-in is also tied to the browser that pressed Continue. That press sets a cookie, and only its hash is kept
 * with the sign-in in progress. When the portal sends a browser back, the same cookie must come with it, and the
 * person must then press "Connect" on a page that names who the connection is for, before anything is exchanged
 * with the portal. Without this, someone could press Continue on their own link, pass the portal's address on to a
 * colleague (the principal, say), and have that colleague's sign-in stored as their own.
 */
export const START_PATH = '/oauth/portal/start';
const TTL_MS = 10 * 60_000;
const FILE = () => join(DATA_DIR, 'portal-starts.json');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Links and sign-ins in progress. Only hashes are kept, so this file alone opens nothing. */
type Subject = 'principal' | 'tina' | `user:${string}`;
interface Ticket { subject?: Subject; /** links issued before sign-ins were tied to a browser named only a member of staff */ userId?: string; expiresAt: number }
interface Pending { subject?: Subject; /** sha256 of the cookie given to the browser that pressed Continue */ cookie?: string; expiresAt: number }
interface Starts { tickets: Record<string, Ticket>; states: Record<string, Pending> }
const subjectOf = (t: Ticket | Pending | undefined): Subject | undefined => t?.subject ?? ('userId' in (t ?? {}) && (t as Ticket).userId ? `user:${(t as Ticket).userId}` : undefined);
export const COOKIE = '__Host-tina_portal';
const cookieOf = (header: string | undefined): string => { for (const part of (header ?? '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim(); } return ''; };
const setCookie = (value: string, maxAge: number) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
function load(now: number): Starts {
  let s: Starts = {tickets: {}, states: {}};
  if (existsSync(FILE())) { try { s = {tickets: {}, states: {}, ...JSON.parse(readFileSync(FILE(), 'utf8'))}; } catch { /* a damaged file only loses links in progress */ } }
  for (const k of ['tickets', 'states'] as const) for (const [h, v] of Object.entries(s[k])) if (!v || v.expiresAt < now) delete s[k][h];
  return s;
}
function save(s: Starts): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${FILE()}.tmp`, JSON.stringify(s), {mode: 0o600});
  renameSync(`${FILE()}.tmp`, FILE());
}

export interface HttpAnswer { status: number; headers: Record<string, string>; body: string }
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;'}[c]!));
const HEADERS = {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\''};

/** One small page: a centred card in the system font that holds together on a phone. `html` must already be escaped. */
export function page(status: number, title: string, html: string): HttpAnswer {
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:#f5f5f7;color:#1d1d1f;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang TC","Noto Sans TC",sans-serif}
main{width:100%;max-width:440px;background:#fff;border:1px solid #e5e5ea;border-radius:16px;padding:28px 24px}
.eyebrow{margin:0 0 6px;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#6e6e73}
h1{margin:0 0 12px;font-size:22px;line-height:1.25;font-weight:600}
p{margin:0 0 12px}
.who{font-weight:600}
.quiet{color:#6e6e73;font-size:14px}
form{margin:20px 0 0;padding-top:20px;border-top:1px solid #e5e5ea}
button+button{margin-top:10px}
button.quietly{background:transparent;color:inherit;border:1px solid #c7c7cc}
button{width:100%;border:0;border-radius:10px;padding:12px 16px;background:#0f4c5c;color:#fff;font:inherit;font-weight:600;white-space:nowrap;cursor:pointer}
button:focus-visible{outline:3px solid #7fb7c4;outline-offset:2px}
@media (prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}main{background:#1c1c1e;border-color:#38383a}.eyebrow,.quiet{color:#98989d}form{border-color:#38383a}button{background:#2a7f93}button.quietly{background:transparent;border-color:#48484a}}
</style></head><body><main><p class="eyebrow">Tina · TCS</p>${html}</main></body></html>`;
  return {status, headers: HEADERS, body};
}

export interface StaffPortalOptions { mcpUrl: string; publicUrl: string; key: Buffer; org: () => Org; http?: typeof fetch; now?: () => number; /** the principal's and Tina's own connections, when the caller already holds them (the gateway does) */ profiles?: {principal?: Portal; tina?: Portal} }

/** Who a sign-in is for, as the pages and the audit trail name them. */
interface Who { subject: Subject; portal: Portal; /** escaped, for a page */ label: string; zh: string; auditUser: string; auditRole: string; staff: boolean }

export class StaffPortals {
  private readonly now: () => number;
  private readonly cache = new Map<string, Portal>();
  private readonly base: URL;
  /** the portal's one-time codes for sign-ins waiting for "Connect", by hashed state; memory only, never on disk */
  private readonly held = new Map<string, {code: string; expiresAt: number}>();

  constructor(private readonly o: StaffPortalOptions) {
    this.now = o.now ?? Date.now;
    this.base = new URL(o.publicUrl);
    if (this.base.protocol !== 'https:') throw new Error('TINA_PUBLIC_URL must be an https address');
  }

  /** Staff are everyone on the list who is not the principal; the principal's sign-in is set up by an administrator. */
  private staff(userId: string): User | undefined { return this.o.org().users.find((u) => u.id === userId && u.role !== 'principal'); }

  /** One person's own portal connection. The same object is kept per person, so its sign-in is renewed in one place. */
  for(user: Pick<User, 'id'>): Portal {
    let p = this.cache.get(user.id);
    if (!p) { p = new Portal({profile: userProfile(user.id), mcpUrl: this.o.mcpUrl, publicUrl: this.o.publicUrl, key: this.o.key, http: this.o.http, now: this.now}); this.cache.set(user.id, p); }
    return p;
  }

  private profile(who: 'principal' | 'tina'): Portal {
    const key = `profile:${who}`;
    let p = this.o.profiles?.[who] ?? this.cache.get(key);
    if (!p) { p = new Portal({profile: who, mcpUrl: this.o.mcpUrl, publicUrl: this.o.publicUrl, key: this.o.key, http: this.o.http, now: this.now}); this.cache.set(key, p); }
    return p;
  }

  private who(subject: Subject | undefined): Who | undefined {
    if (!subject) return undefined;
    if (subject === 'tina') return {subject, portal: this.profile('tina'), label: '<span class="who">Tina herself</span> (her own school account)', zh: 'Tina 自己的學校帳號', auditUser: 'system', auditRole: 'system', staff: false};
    if (subject === 'principal') {
      const p = this.o.org().users.find((u) => u.role === 'principal');
      return {subject, portal: this.profile('principal'), label: `<span class="who">the principal${p ? `, ${esc(p.name)}` : ''}</span>`, zh: `校長${p ? `（${esc(p.name)}）` : ''}`, auditUser: 'system', auditRole: 'system', staff: false};
    }
    const u = this.staff(subject.slice(5));
    return u && {subject, portal: this.for(u), label: `<span class="who">${esc(u.name)}</span>`, zh: esc(u.name), auditUser: u.id, auditRole: u.role, staff: true};
  }

  /** Who has connected their own account, and since when. Never includes anything that could be used to sign in. */
  connected(): {id: string; name: string; since: string}[] {
    return this.o.org().users.filter((u) => u.role !== 'principal').flatMap((u) => { const since = this.for(u).connectedSince(); return since ? [{id: u.id, name: u.name, since}] : []; });
  }

  private ticket(subject: Subject): {url: string; expiresAt: number} {
    const ticket = randomBytes(32).toString('base64url');
    const s = load(this.now());
    for (const [h, v] of Object.entries(s.tickets)) if (subjectOf(v) === subject) delete s.tickets[h]; // a new link replaces an unused older one
    const expiresAt = this.now() + TTL_MS;
    s.tickets[sha(ticket)] = {subject, expiresAt};
    save(s);
    const url = new URL(START_PATH, this.base);
    url.searchParams.set('t', ticket);
    return {url: url.toString(), expiresAt};
  }

  /** A one-time link for one person, to be given to them in their own chat with Tina and nowhere else. */
  issueLink(user: User, channel = 'local'): {url: string; expiresAt: number} {
    if (!this.staff(user.id)) throw new Error('Only a member of staff can connect their own portal account this way.');
    const link = this.ticket(userProfile(user.id));
    audit({at: new Date(this.now()).toISOString(), user: user.id, role: user.role, tool: `${channel}:portal:connect_link`, args: {profile: userProfile(user.id)}, ok: true});
    return link;
  }

  /** A one-time link for the principal's sign-in or Tina's own, issued by an administrator. It opens the same naming page. */
  issueProfileLink(who: 'principal' | 'tina', by = 'admin'): {url: string; expiresAt: number} {
    const link = this.ticket(who);
    audit({at: new Date(this.now()).toISOString(), user: by, role: 'admin', tool: 'admin:portal:connect_link', args: {profile: who}, ok: true});
    return link;
  }

  disconnect(user: User, by: {id: string; role: string} = user, channel = 'local'): string {
    const p = this.for(user);
    const had = p.connected() || Boolean(p.lostReason());
    const text = p.disconnect();
    audit({at: new Date(this.now()).toISOString(), user: by.id, role: by.role, tool: `${channel}:portal:disconnect`, args: {profile: userProfile(user.id)}, ok: true, result: had ? 'disconnected' : 'was not connected'});
    return text;
  }

  private static restart(w?: Who): string { return !w || w.staff ? 'Ask Tina to “connect my portal” and she will send you a new one.' : 'Ask the administrator for a new link.'; }
  private static gone(w?: Who): HttpAnswer {
    return page(410, 'Link no longer valid', `<h1>This link is no longer valid</h1><p>It has expired or has already been used. Each link works once, for ten minutes.</p><p class="quiet">${StaffPortals.restart(w)}</p><p class="quiet">這個連結已失效：過期了，或已經用過。請重新取得連結。</p>`);
  }
  private note(w: Who, ok: boolean, detail: string): void {
    audit({at: new Date(this.now()).toISOString(), user: w.auditUser, role: w.auditRole, tool: 'portal:connect', args: {profile: w.subject}, ok, ...(ok ? {result: detail} : {error: detail.slice(0, 300)})});
  }

  /** The sign-in a returning browser belongs to, checked against the cookie that browser must carry. */
  private returning(state: string, cookie: string | undefined): {w?: Who; refused?: HttpAnswer; key: string} {
    const key = sha(state);
    const s = load(this.now());
    const hit = state ? s.states[key] : undefined;
    const w = this.who(subjectOf(hit));
    if (!hit || !w || !w.portal.expects(state)) return {key, refused: page(400, 'Not connected', '<h1>Not connected</h1><p>This is not a sign-in Tina is waiting for. It may have expired, or been used already.</p><p class="quiet">Nothing was connected. You can close this window.</p><p class="quiet">沒有連結任何帳號，可以關閉這個視窗。</p>')};
    const given = cookieOf(cookie);
    if (!hit.cookie || !given || !same(sha(given), hit.cookie)) {
      // Whoever is here did not press Continue in this browser: the address was passed on. End the sign-in for good.
      delete s.states[key]; save(s); this.held.delete(key);
      w.portal.abandon(state);
      this.note(w, false, 'refused: the sign-in came back in a different browser from the one that started it');
      return {key, w, refused: page(400, 'Not connected', `<h1>Not connected</h1><p>This sign-in was started in a different browser, so Tina has refused it. Nothing was connected.</p><p>If someone sent you this address and asked you to sign in, do not try again: tell the school’s system administrator.</p><p class="quiet">If it was you, open the link from Tina and finish in the same browser, without copying the address anywhere. ${StaffPortals.restart(w)}</p><p class="quiet">這次登入是從另一個瀏覽器開始的，Tina 已拒絕，沒有連結任何帳號。如果是別人把這個網址傳給你，請不要再試，並告知系統管理員。</p>`)};
    }
    return {key, w};
  }

  /**
   * The pages of a portal sign-in. Returns undefined for a request that is not one of them.
   *   GET  /oauth/portal/start?t=…   says whose connection this is; changes nothing (link previews may fetch it)
   *   POST /oauth/portal/start       the Continue button: uses the link up, ties the sign-in to this browser, goes to the portal
   *   GET  /oauth/portal/callback    the portal sending them back: asks "Connect as …?"; nothing is exchanged yet
   *   POST /oauth/portal/callback    the Connect (or Cancel) button: only now is the sign-in completed
   * `cookie` is the request's Cookie header.
   */
  async http(method: string, url: URL, form?: URLSearchParams, cookie?: string): Promise<HttpAnswer | undefined> {
    for (const [k, v] of this.held) if (v.expiresAt < this.now()) this.held.delete(k);
    if (url.pathname === START_PATH && method === 'GET') {
      const t = url.searchParams.get('t') ?? '';
      const w = this.who(subjectOf(t ? load(this.now()).tickets[sha(t)] : undefined));
      if (!w) return StaffPortals.gone();
      const lead = w.staff
        ? `<p>You are connecting <span class="who">your own</span> TCS Portal account to Tina for ${w.label}.</p><p>Tina will then answer that person with what that portal account is allowed to see and do, and nothing more.</p><p class="quiet">If that is not you, close this page. On the next screen, sign in with your own school Google account.</p>`
        : w.subject === 'principal'
        ? `<p>You are connecting the TCS Portal account of ${w.label} to Tina.</p><p>Tina will then act in the portal as the account that signs in next.</p><p class="quiet">Only the principal should continue. If that is not you, close this page.</p>`
        : `<p>You are connecting the TCS Portal account of ${w.label} to Tina.</p><p>Tina will then look things up in the portal as the account that signs in next.</p><p class="quiet">Continue only in a browser signed in to Tina’s own school account. Otherwise close this page.</p>`;
      return page(200, 'Connect a TCS Portal account', `<h1>Connect a TCS Portal account</h1>${lead}<p class="quiet">這個連結是為「${w.zh}」連結校務系統帳號。如果不是你本人，請關閉這個頁面。請在同一個瀏覽器完成，不要把網址轉給別人。</p><form method="post" action="${START_PATH}"><input type="hidden" name="t" value="${esc(t)}"><button type="submit">Continue to the portal</button></form>`);
    }
    if (url.pathname === START_PATH && method === 'POST') {
      const t = form?.get('t') ?? '';
      const s = load(this.now());
      const hit = t ? s.tickets[sha(t)] : undefined;
      const w = this.who(subjectOf(hit));
      if (!hit || !w) return StaffPortals.gone();
      delete s.tickets[sha(t)]; save(s); // used up, whatever happens next
      let authorize: string;
      try { authorize = await w.portal.beginConnect(); } catch (e) {
        this.note(w, false, e instanceof Error ? e.message : String(e));
        return page(502, 'The portal could not be reached', `<h1>The portal could not be reached</h1><p>Nothing was connected. Please try again in a few minutes.</p><p class="quiet">${StaffPortals.restart(w)} If it keeps happening, tell the system administrator.</p>`);
      }
      const state = new URL(authorize).searchParams.get('state') ?? '';
      const secret = randomBytes(32).toString('base64url');
      const again = load(this.now());
      for (const [h, v] of Object.entries(again.states)) if (subjectOf(v) === w.subject) { delete again.states[h]; this.held.delete(h); }
      again.states[sha(state)] = {subject: w.subject, cookie: sha(secret), expiresAt: this.now() + TTL_MS};
      save(again);
      return {status: 303, headers: {location: authorize, 'set-cookie': setCookie(secret, TTL_MS / 1000), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'}, body: ''};
    }
    if (url.pathname === CALLBACK_PATH && method === 'GET') {
      const state = url.searchParams.get('state') ?? '';
      const {w, refused, key} = this.returning(state, cookie);
      if (refused || !w) return refused;
      const code = url.searchParams.get('code');
      if (url.searchParams.get('error') || !code) return this.finish(w, key, state, undefined);
      this.held.set(key, {code, expiresAt: this.now() + TTL_MS});
      // The address bar now holds the portal's one-time code. Nothing is done with it until Connect is pressed below.
      return page(200, 'Connect this account?', `<h1>Connect this account?</h1><p>The portal account that just signed in will be connected to Tina for ${w.label}.</p><p class="quiet">Press Connect only if you are that person and you signed in with the right account. Otherwise press Cancel and nothing is connected.</p><p class="quiet">剛才登入的校務系統帳號，將連結給「${w.zh}」使用。確定是本人、帳號也正確，再按 Connect；否則按 Cancel。</p><form method="post" action="${CALLBACK_PATH}"><input type="hidden" name="state" value="${esc(state)}"><button type="submit" name="do" value="connect">Connect</button><button type="submit" name="do" value="cancel" class="quietly">Cancel</button></form>`);
    }
    if (url.pathname === CALLBACK_PATH && method === 'POST') {
      const state = form?.get('state') ?? '';
      const {w, refused, key} = this.returning(state, cookie);
      if (refused || !w) return refused;
      const held = this.held.get(key);
      if (!held) { const s = load(this.now()); delete s.states[key]; save(s); w.portal.abandon(state); return StaffPortals.gone(w); }
      return this.finish(w, key, state, form?.get('do') === 'connect' ? held.code : undefined);
    }
    return undefined;
  }

  /** End a sign-in that came back in the right browser: complete it with the portal's code, or drop it when there is none. */
  private async finish(w: Who, key: string, state: string, code: string | undefined): Promise<HttpAnswer> {
    const s = load(this.now()); delete s.states[key]; save(s); this.held.delete(key);
    const done = (a: HttpAnswer): HttpAnswer => ({...a, headers: {...a.headers, 'set-cookie': setCookie('', 0)}});
    if (!code) {
      w.portal.abandon(state);
      this.note(w, false, 'the sign-in was not completed');
      return done(page(400, 'Not connected', `<h1>Not connected</h1><p>The sign-in was not completed, so nothing was connected for ${w.label}.</p><p class="quiet">You can close this window. 沒有連結任何帳號，可以關閉這個視窗。</p>`));
    }
    let r: {ok: boolean; message: string};
    try { r = await w.portal.completeCallback(new URLSearchParams({state, code})); } catch (e) { r = {ok: false, message: `The connection could not be completed: ${e instanceof Error ? e.message : e}`}; }
    this.note(w, r.ok, r.ok ? 'connected' : r.message);
    if (!r.ok) return done(page(400, 'Not connected', `<h1>Not connected</h1><p>${esc(r.message)}</p><p class="quiet">Nothing was connected for ${w.label}. You can close this window.</p>`));
    return done(w.staff
      ? page(200, 'Connected', `<h1>Connected</h1><p>Tina will now answer ${w.label} using the TCS Portal account that just signed in.</p><p class="quiet">If that is not you, or you signed in with someone else’s account, message Tina now and ask her to “disconnect my portal”. You can close this window.</p><p class="quiet">已連結。如果登入的不是你自己的帳號，請立刻告訴 Tina「中斷我的校務系統連結」。</p>`)
      : page(200, 'Connected', `<h1>Connected</h1><p>${esc(r.message)}</p><p class="quiet">You can close this window. 已連結，可以關閉這個視窗。</p>`));
  }
}

/** Staff sign-ins as the environment describes them, or undefined when the portal or Tina's public address is not set. */
export function staffPortalsFromEnv(org: () => Org, env: Record<string, string | undefined> = process.env, profiles?: {principal?: Portal; tina?: Portal}): StaffPortals | undefined {
  if (!env.PORTAL_MCP_URL || !/^https:\/\//.test(env.TINA_PUBLIC_URL ?? '')) return undefined;
  return new StaffPortals({mcpUrl: env.PORTAL_MCP_URL, publicUrl: env.TINA_PUBLIC_URL!, key: secretKey(env.TINA_SECRET_KEY), org, profiles});
}
