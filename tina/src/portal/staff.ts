import {createHash, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR, audit} from '../store.js';
import type {Org, User} from '../types.js';
import {CALLBACK_PATH, Portal, userProfile} from './client.js';
import {secretKey} from './vault.js';

/**
 * Each member of staff may connect THEIR OWN portal account to Tina. She then answers that person with exactly
 * what the portal allows that person, and never with what Tina's or the principal's sign-in could see.
 *
 * The portal cannot tell Tina who signed in, so the link Tina gives someone does not go to the portal directly.
 * It opens a page of Tina's own that names the person the connection is for; only pressing Continue there goes
 * on to the portal, and the page the portal sends them back to names the person again. A link is given only in
 * that person's own verified chat, works once, and expires after ten minutes.
 */
export const START_PATH = '/oauth/portal/start';
const TTL_MS = 10 * 60_000;
const FILE = () => join(DATA_DIR, 'portal-starts.json');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Links and sign-ins in progress. Only hashes are kept, so this file alone opens nothing. */
interface Starts { tickets: Record<string, {userId: string; expiresAt: number}>; states: Record<string, {userId: string; expiresAt: number}> }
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
button{width:100%;border:0;border-radius:10px;padding:12px 16px;background:#0f4c5c;color:#fff;font:inherit;font-weight:600;white-space:nowrap;cursor:pointer}
button:focus-visible{outline:3px solid #7fb7c4;outline-offset:2px}
@media (prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}main{background:#1c1c1e;border-color:#38383a}.eyebrow,.quiet{color:#98989d}form{border-color:#38383a}button{background:#2a7f93}}
</style></head><body><main><p class="eyebrow">Tina · TCS</p>${html}</main></body></html>`;
  return {status, headers: HEADERS, body};
}

export interface StaffPortalOptions { mcpUrl: string; publicUrl: string; key: Buffer; org: () => Org; http?: typeof fetch; now?: () => number }

export class StaffPortals {
  private readonly now: () => number;
  private readonly cache = new Map<string, Portal>();
  private readonly base: URL;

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

  /** Who has connected their own account, and since when. Never includes anything that could be used to sign in. */
  connected(): {id: string; name: string; since: string}[] {
    return this.o.org().users.filter((u) => u.role !== 'principal').flatMap((u) => { const since = this.for(u).connectedSince(); return since ? [{id: u.id, name: u.name, since}] : []; });
  }

  /** A one-time link for one person, to be given to them in their own chat with Tina and nowhere else. */
  issueLink(user: User, channel = 'local'): {url: string; expiresAt: number} {
    if (!this.staff(user.id)) throw new Error('Only a member of staff can connect their own portal account this way.');
    const ticket = randomBytes(32).toString('base64url');
    const s = load(this.now());
    for (const [h, v] of Object.entries(s.tickets)) if (v.userId === user.id) delete s.tickets[h]; // a new link replaces an unused older one
    const expiresAt = this.now() + TTL_MS;
    s.tickets[sha(ticket)] = {userId: user.id, expiresAt};
    save(s);
    audit({at: new Date(this.now()).toISOString(), user: user.id, role: user.role, tool: `${channel}:portal:connect_link`, args: {profile: userProfile(user.id)}, ok: true});
    const url = new URL(START_PATH, this.base);
    url.searchParams.set('t', ticket);
    return {url: url.toString(), expiresAt};
  }

  disconnect(user: User, by: {id: string; role: string} = user, channel = 'local'): string {
    const p = this.for(user);
    const had = p.connected() || Boolean(p.lostReason());
    const text = p.disconnect();
    audit({at: new Date(this.now()).toISOString(), user: by.id, role: by.role, tool: `${channel}:portal:disconnect`, args: {profile: userProfile(user.id)}, ok: true, result: had ? 'disconnected' : 'was not connected'});
    return text;
  }

  private static gone(): HttpAnswer {
    return page(410, 'Link no longer valid', '<h1>This link is no longer valid</h1><p>It has expired or has already been used. Each link works once, for ten minutes.</p><p class="quiet">Ask Tina to “connect my portal” and she will send you a new one.</p>');
  }

  /**
   * The three pages of a member of staff's sign-in. Returns undefined for a request that is not one of them,
   * so the gateway carries on to its other routes.
   *   GET  /oauth/portal/start?t=…   says whose connection this is; changes nothing (link previews may fetch it)
   *   POST /oauth/portal/start       the Continue button: uses the link up and goes on to the portal
   *   GET  /oauth/portal/callback    the portal sending them back; names the person again
   */
  async http(method: string, url: URL, form?: URLSearchParams): Promise<HttpAnswer | undefined> {
    if (url.pathname === START_PATH && method === 'GET') {
      const t = url.searchParams.get('t') ?? '';
      const hit = t ? load(this.now()).tickets[sha(t)] : undefined;
      const user = hit && this.staff(hit.userId);
      if (!user) return StaffPortals.gone();
      const name = esc(user.name);
      return page(200, 'Connect your TCS Portal account', `<h1>Connect your TCS Portal account</h1><p>You are connecting <span class="who">your own</span> TCS Portal account to Tina for <span class="who">${name}</span>.</p><p>Tina will then answer ${name} with what that portal account is allowed to see and do, and nothing more.</p><p class="quiet">If you are not ${name}, close this page. On the next screen, sign in with your own school Google account.</p><form method="post" action="${START_PATH}"><input type="hidden" name="t" value="${esc(t)}"><button type="submit">Continue to the portal</button></form>`);
    }
    if (url.pathname === START_PATH && method === 'POST') {
      const t = form?.get('t') ?? '';
      const s = load(this.now());
      const hit = t ? s.tickets[sha(t)] : undefined;
      const user = hit && this.staff(hit.userId);
      if (!hit || !user) return StaffPortals.gone();
      delete s.tickets[sha(t)]; save(s); // used up, whatever happens next
      let authorize: string;
      try { authorize = await this.for(user).beginConnect(); } catch (e) {
        audit({at: new Date(this.now()).toISOString(), user: user.id, role: user.role, tool: 'portal:connect', args: {profile: userProfile(user.id)}, ok: false, error: e instanceof Error ? e.message : String(e)});
        return page(502, 'The portal could not be reached', '<h1>The portal could not be reached</h1><p>Nothing was connected. Please try again in a few minutes.</p><p class="quiet">Ask Tina to “connect my portal” for a new link. If it keeps happening, tell the system administrator.</p>');
      }
      const state = new URL(authorize).searchParams.get('state') ?? '';
      const again = load(this.now());
      for (const [h, v] of Object.entries(again.states)) if (v.userId === user.id) delete again.states[h];
      again.states[sha(state)] = {userId: user.id, expiresAt: this.now() + TTL_MS};
      save(again);
      return {status: 303, headers: {location: authorize, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'}, body: ''};
    }
    if (url.pathname === CALLBACK_PATH && method === 'GET') {
      const state = url.searchParams.get('state') ?? '';
      const s = load(this.now());
      const hit = state ? s.states[sha(state)] : undefined;
      const user = hit && this.staff(hit.userId);
      if (!hit || !user) return undefined; // not a member of staff's sign-in: the principal's or Tina's, or junk
      const portal = this.for(user);
      if (!portal.expects(state)) return undefined;
      delete s.states[sha(state)]; save(s);
      const name = esc(user.name);
      let r: {ok: boolean; message: string};
      try { r = await portal.completeCallback(url.searchParams); } catch (e) { r = {ok: false, message: `The connection could not be completed: ${e instanceof Error ? e.message : e}`}; }
      audit({at: new Date(this.now()).toISOString(), user: user.id, role: user.role, tool: 'portal:connect', args: {profile: userProfile(user.id)}, ok: r.ok, ...(r.ok ? {result: 'connected'} : {error: r.message.slice(0, 300)})});
      return r.ok
        ? page(200, 'Connected', `<h1>Connected</h1><p>Tina will now answer <span class="who">${name}</span> using the TCS Portal account that just signed in.</p><p class="quiet">If you are not ${name}, or you signed in with someone else’s account, message Tina now and ask her to “disconnect my portal”. You can close this window.</p>`)
        : page(400, 'Not connected', `<h1>Not connected</h1><p>${esc(r.message)}</p><p class="quiet">Nothing was connected for ${name}. You can close this window.</p>`);
    }
    return undefined;
  }
}

/** Staff sign-ins as the environment describes them, or undefined when the portal or Tina's public address is not set. */
export function staffPortalsFromEnv(org: () => Org, env: Record<string, string | undefined> = process.env): StaffPortals | undefined {
  if (!env.PORTAL_MCP_URL || !/^https:\/\//.test(env.TINA_PUBLIC_URL ?? '')) return undefined;
  return new StaffPortals({mcpUrl: env.PORTAL_MCP_URL, publicUrl: env.TINA_PUBLIC_URL!, key: secretKey(env.TINA_SECRET_KEY), org});
}
