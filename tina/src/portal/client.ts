import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {audit} from '../store.js';
import {type Vault, type VaultName, deleteVault, readVault, secretKey, userVault, vaultExists, writeVault} from './vault.js';

/**
 * Tina's connection to the TCS portal. The portal already runs an MCP server with its own OAuth flow, in
 * which a member of staff signs in with their school Google account. Tina goes through exactly that door:
 * the principal signs in once, and from then on every call Tina makes runs in the portal as the principal,
 * under the portal's own permission checks and audit log. Tina holds no service account and no shared key.
 *
 * There can be several such sign-ins, each kept apart in its own encrypted file: the principal's ("principal"),
 * Tina's own school account ("tina"), which the portal sees and audits as Tina herself, and one for each member
 * of staff who connected their own portal account ("user:<id>"). Which one a call uses is decided in skill.ts;
 * a member of staff's messages only ever use their own.
 *
 * Tokens never appear in logs, error messages or the audit trail.
 */
export interface PortalTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface PortalResult { text: string; isError: boolean }
export interface PortalStatus { state: 'connected' | 'pending' | 'not_connected'; detail: string }
export type PortalProfile = 'principal' | 'tina' | `user:${string}`;
export const userProfile = (userId: string): PortalProfile => `user:${userId}`;
export interface PortalOptions { /** whose sign-in this is; default the principal's */ profile?: PortalProfile; mcpUrl: string; /** Tina's own public https address, needed only to sign in */ publicUrl?: string; key: Buffer; http?: typeof fetch; now?: () => number; toolsTtlMs?: number }

export const CALLBACK_PATH = '/oauth/portal/callback';
export const CLIENT_NAME = 'Tina — Principal\'s Assistant';
const PROTOCOL = '2025-03-26';
const PENDING_MS = 10 * 60_000;
const SKEW_MS = 60_000;
const MAX_RESULT = 80_000;

const b64 = (b: Buffer) => b.toString('base64url');
const isLocal = (u: URL) => u.hostname === 'localhost' || u.hostname === '127.0.0.1';
function https(value: unknown, what: string, allowLocal = false): URL {
  let u: URL;
  try { u = new URL(String(value)); } catch { throw new Error(`${what} is not a valid URL`); }
  if (u.protocol !== 'https:' && !(allowLocal && u.protocol === 'http:' && isLocal(u))) throw new Error(`${what} must be an https address`);
  return u;
}

export class Portal {
  private readonly mcp: URL;
  private readonly http: typeof fetch;
  private readonly now: () => number;
  private readonly ttl: number;
  private refreshing?: Promise<string>;
  private toolCache?: {at: number; tools: PortalTool[]};
  readonly profile: PortalProfile;
  private readonly store: VaultName;
  /** the admin command for this sign-in, used in every message that tells someone what to run */
  private readonly cmd: string;
  /** true when this is a member of staff's own sign-in, started from their chat with Tina, not by an administrator */
  private readonly own: boolean;
  /** what to tell someone whose sign-in did not finish */
  private readonly again: string;

  constructor(private readonly o: PortalOptions) {
    this.mcp = https(o.mcpUrl, 'PORTAL_MCP_URL', true);
    this.http = o.http ?? fetch;
    this.now = o.now ?? Date.now;
    this.ttl = o.toolsTtlMs ?? 10 * 60_000;
    this.profile = o.profile ?? 'principal';
    this.own = this.profile.startsWith('user:');
    this.store = this.own ? userVault(this.profile.slice(5)) : this.profile === 'tina' ? 'portal-tina' : 'portal';
    this.cmd = `npm run admin -- portal connect${this.profile === 'tina' ? ' tina' : ''}`;
    this.again = this.own ? 'Ask Tina to "connect my portal" to start again.' : `Start again with: ${this.cmd}`;
  }

  get redirectUri(): string {
    if (!this.o.publicUrl) throw new Error('TINA_PUBLIC_URL is not set. The portal sends the sign-in back to Tina, so Tina needs a public https address.');
    return new URL(CALLBACK_PATH, https(this.o.publicUrl, 'TINA_PUBLIC_URL')).toString();
  }

  private vault(): Vault { return readVault<Vault>(this.o.key, this.store); }
  private save(v: Vault): void { writeVault(this.o.key, v, this.store); }

  private async json(url: URL | string, init: RequestInit, what: string): Promise<{status: number; body: any; headers: Headers}> {
    let res: Response;
    try { res = await this.http(url, {redirect: 'error', signal: AbortSignal.timeout(120_000), ...init}); } catch (e) {
      throw new Error(`${what}: could not reach ${new URL(String(url)).origin} (${e instanceof Error ? e.message : e})`);
    }
    const text = await res.text();
    let body: any;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    return {status: res.status, body, headers: res.headers};
  }

  /** Find the portal's authorization server the way an MCP client is meant to: from the 401 the endpoint itself gives. */
  private async discover(): Promise<{issuer: string; authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint: string; scope: string}> {
    const probe = await this.json(this.mcp, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'})}, 'Portal discovery');
    const hinted = /resource_metadata="([^"]+)"/.exec(probe.headers.get('www-authenticate') ?? '')?.[1];
    let metaUrl = new URL('/.well-known/oauth-protected-resource', this.mcp.origin);
    if (hinted) { const h = https(hinted, 'The portal\'s resource metadata address', true); if (h.origin === this.mcp.origin) metaUrl = h; }
    const res = await this.json(metaUrl, {headers: {accept: 'application/json'}}, 'Portal discovery');
    const servers = res.body?.authorization_servers;
    if (res.status !== 200 || !Array.isArray(servers) || !servers.length) throw new Error(`Portal discovery: ${metaUrl} did not describe an authorization server. Check PORTAL_MCP_URL is the portal's MCP address (it ends in /api/mcp).`);
    const local = isLocal(this.mcp);
    const issuer = https(servers[0], 'The portal\'s authorization server', local);
    const meta = await this.json(new URL('/.well-known/oauth-authorization-server', issuer.origin), {headers: {accept: 'application/json'}}, 'Portal discovery');
    const m = meta.body ?? {};
    if (meta.status !== 200) throw new Error('Portal discovery: the authorization server did not publish its metadata.');
    const ep = (k: string) => { const u = https(m[k], `The portal's ${k}`, local); if (u.origin !== issuer.origin) throw new Error(`The portal's ${k} is on a different host from its authorization server; refusing to use it.`); return u.toString(); };
    if (!Array.isArray(m.code_challenge_methods_supported) || !m.code_challenge_methods_supported.includes('S256')) throw new Error('The portal does not offer PKCE S256; refusing to sign in without it.');
    return {issuer: issuer.origin, authorizationEndpoint: ep('authorization_endpoint'), tokenEndpoint: ep('token_endpoint'), registrationEndpoint: ep('registration_endpoint'), scope: Array.isArray(m.scopes_supported) ? m.scopes_supported.join(' ') : ''};
  }

  /** Start a sign-in. Returns the address the principal must open in a browser; it works once, for ten minutes. */
  async beginConnect(): Promise<string> {
    const redirectUri = this.redirectUri;
    const d = await this.discover();
    const v = this.vault();
    let client = v.client;
    if (!client || client.mcpUrl !== this.mcp.toString() || client.redirectUri !== redirectUri || client.registrationEndpoint !== d.registrationEndpoint) {
      const r = await this.json(d.registrationEndpoint, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json'}, body: JSON.stringify({client_name: CLIENT_NAME, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none'})}, 'Portal registration');
      if ((r.status !== 201 && r.status !== 200) || typeof r.body?.client_id !== 'string') throw new Error(`The portal refused to register Tina (${r.status}${r.body?.error ? `, ${r.body.error}` : ''}${r.body?.error_description ? `: ${r.body.error_description}` : ''}).`);
      client = {mcpUrl: this.mcp.toString(), ...d, clientId: r.body.client_id, redirectUri, registeredAt: new Date(this.now()).toISOString()};
    } else client = {...client, ...d};
    const state = b64(randomBytes(32));
    const verifier = b64(randomBytes(48));
    this.save({...v, client, pending: {state, verifier, expiresAt: this.now() + PENDING_MS}});
    const u = new URL(client.authorizationEndpoint);
    const q = {response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri, state, code_challenge: b64(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: this.mcp.toString(), ...(client.scope ? {scope: client.scope} : {})};
    for (const [k, val] of Object.entries(q)) u.searchParams.set(k, val);
    return u.toString();
  }

  /**
   * The portal sends the browser back here. Only a request carrying the exact `state` of the sign-in in progress
   * is acted on; anything else leaves that sign-in untouched, so junk requests to this public address cannot break it.
   */
  /** Is this the sign-in this profile is waiting for? Lets the gateway hand a callback to the right profile. */
  expects(state: string | null): boolean {
    let p: Vault['pending'];
    try { p = this.vault().pending; } catch { return false; }
    const given = Buffer.from(state ?? '');
    return Boolean(p) && given.length === Buffer.from(p!.state).length && timingSafeEqual(given, Buffer.from(p!.state));
  }

  /** Drop the sign-in in progress with this `state`, so the portal's answer to it can never be used. Changes nothing else. */
  abandon(state: string | null): void {
    if (!this.expects(state)) return;
    this.save({...this.vault(), pending: undefined});
  }

  async completeCallback(q: URLSearchParams): Promise<{ok: boolean; message: string}> {
    const v = this.vault();
    const p = v.pending;
    const given = Buffer.from(q.get('state') ?? '');
    if (!p || !v.client || given.length !== Buffer.from(p.state).length || !timingSafeEqual(given, Buffer.from(p.state))) return {ok: false, message: `This sign-in link is not the one Tina is waiting for. ${this.again}`};
    this.save({...v, pending: undefined}); // one use, whatever happens next
    if (p.expiresAt < this.now()) return {ok: false, message: `This sign-in link has expired. ${this.again}`};
    if (q.get('error') || !q.get('code')) {
      audit({at: new Date(this.now()).toISOString(), user: 'system', role: 'system', tool: 'portal:connect', args: {profile: this.profile}, ok: false, error: 'sign-in was declined'});
      return {ok: false, message: 'The sign-in was not completed, so nothing was connected.'};
    }
    const t = await this.token(v.client, {grant_type: 'authorization_code', code: q.get('code')!, code_verifier: p.verifier, redirect_uri: v.client.redirectUri, client_id: v.client.clientId});
    if (!t) return {ok: false, message: `The portal did not accept the sign-in. ${this.again}`};
    const at = new Date(this.now()).toISOString();
    this.save({client: v.client, tokens: {...t, connectedAt: at, refreshedAt: at}});
    this.toolCache = undefined;
    audit({at, user: 'system', role: 'system', tool: 'portal:connect', args: {portal: this.mcp.origin, profile: this.profile}, ok: true});
    return {ok: true, message: this.own
      ? 'Connected. Tina now answers you with what the portal account that just signed in is allowed to see and do.'
      : this.profile === 'tina'
      ? 'Connected. Tina now looks things up in the TCS portal as the account that just signed in, which must be her own school account. If it was anyone else\'s, run "npm run admin -- portal disconnect tina" and connect again.'
      : 'Connected. Tina now acts in the TCS portal as the account that just signed in. If that was not the principal\'s account, run "npm run admin -- portal disconnect" and connect again.'};
  }

  /** Token endpoint. Returns undefined when the grant is refused; never includes a token or a response body in an error. */
  private async token(client: NonNullable<Vault['client']>, form: Record<string, string>): Promise<{accessToken: string; refreshToken: string; expiresAt: number} | undefined> {
    const r = await this.json(client.tokenEndpoint, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json'}, body: new URLSearchParams(form).toString()}, 'Portal sign-in');
    if (r.status === 400 || r.status === 401) return undefined;
    const b = r.body ?? {};
    if (r.status !== 200 || typeof b.access_token !== 'string' || typeof b.refresh_token !== 'string' || String(b.token_type).toLowerCase() !== 'bearer') throw new Error(`Portal sign-in: unexpected answer from the token endpoint (${r.status}).`);
    return {accessToken: b.access_token, refreshToken: b.refresh_token, expiresAt: this.now() + (Number(b.expires_in) > 0 ? Number(b.expires_in) : 3600) * 1000};
  }

  /**
   * The portal's refresh tokens are single use: each refresh replaces both tokens. So the new pair is written to
   * disk before it is used, only one refresh runs at a time in this process, and if another process (the setup
   * check, say) refreshed first, its result is picked up from disk instead of treating the connection as lost.
   */
  private accessToken(force = false): Promise<string> {
    const v = this.vault();
    if (!v.tokens || !v.client) throw new Error(this.own ? 'Your portal account is not connected to Tina. Ask her to "connect my portal".' : `Tina is not connected to the portal. An administrator can connect her with: ${this.cmd}`);
    if (!force && v.tokens.expiresAt - SKEW_MS > this.now()) return Promise.resolve(v.tokens.accessToken);
    this.refreshing ??= (async () => {
      const used = v.tokens!.refreshToken;
      const t = await this.token(v.client!, {grant_type: 'refresh_token', refresh_token: used, client_id: v.client!.clientId});
      const at = new Date(this.now()).toISOString();
      if (t) { this.save({...this.vault(), tokens: {...t, connectedAt: v.tokens!.connectedAt, refreshedAt: at}, lost: undefined}); return t.accessToken; }
      const latest = this.vault();
      if (latest.tokens && latest.tokens.refreshToken !== used && latest.tokens.expiresAt - SKEW_MS > this.now()) return latest.tokens.accessToken;
      this.save({...latest, tokens: undefined, lost: {at, reason: 'the portal no longer accepts the stored sign-in'}});
      audit({at, user: 'system', role: 'system', tool: 'portal:connection_lost', args: {profile: this.profile}, ok: false, error: 'refresh refused'});
      throw new Error(this.own ? 'The portal no longer accepts this person\'s sign-in. They need to connect their portal account again by asking Tina to "connect my portal".' : `The portal no longer accepts Tina's sign-in. An administrator needs to connect her again with: ${this.cmd}`);
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async rpc(method: string, params: Record<string, unknown> | undefined, auth: boolean): Promise<any> {
    const id = b64(randomBytes(6));
    const send = async (token?: string) => {
      let res: Response;
      try {
        res = await this.http(this.mcp, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000), headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? {authorization: `Bearer ${token}`} : {})}, body: JSON.stringify({jsonrpc: '2.0', id, method, ...(params ? {params} : {})})});
      } catch (e) { throw new Error(`Could not reach the portal (${e instanceof Error ? e.message : e})`); }
      return res;
    };
    let res = await send(auth ? await this.accessToken() : undefined);
    if (res.status === 401 && auth) res = await send(await this.accessToken(true));
    if (res.status === 401) throw new Error('The portal refused Tina\'s sign-in.');
    const text = await res.text();
    let msg: any;
    try {
      msg = (res.headers.get('content-type') ?? '').includes('text/event-stream')
        ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))).find((m) => m?.id === id)
        : JSON.parse(text);
    } catch { msg = undefined; }
    if (!msg || typeof msg !== 'object') throw new Error(`The portal gave an answer Tina could not read (HTTP ${res.status}).`);
    if (msg.error) throw new Error(`The portal reported an error: ${String(msg.error.message ?? msg.error.code).slice(0, 300)}`);
    return msg.result;
  }

  /** Answered by the portal without a sign-in; used to check the address is right. */
  async initialize(): Promise<{name: string; version: string}> {
    const r = await this.rpc('initialize', {protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: 'tina', version: '0.1.0'}}, false);
    return {name: String(r?.serverInfo?.name ?? 'unknown'), version: String(r?.serverInfo?.version ?? '')};
  }

  async listTools(fresh = false): Promise<PortalTool[]> {
    if (!fresh && this.toolCache && this.now() - this.toolCache.at < this.ttl) return this.toolCache.tools;
    const r = await this.rpc('tools/list', undefined, true);
    const tools = (Array.isArray(r?.tools) ? r.tools : [])
      .filter((t: any) => typeof t?.name === 'string' && /^[A-Za-z0-9_-]{1,56}$/.test(t.name))
      .map((t: any): PortalTool => ({name: t.name, description: String(t.description ?? ''), inputSchema: t.inputSchema && typeof t.inputSchema === 'object' && t.inputSchema.type === 'object' ? t.inputSchema : {type: 'object', properties: {}}}))
      .sort((a: PortalTool, b: PortalTool) => a.name.localeCompare(b.name)); // stable order keeps the model's prompt cache warm
    this.toolCache = {at: this.now(), tools};
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<PortalResult> {
    const r = await this.rpc('tools/call', {name, arguments: args}, true);
    const parts = Array.isArray(r?.content) ? r.content : [];
    let text = parts.map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '[content Tina cannot read was left out]')).join('\n');
    if (text.length > MAX_RESULT) text = `${text.slice(0, MAX_RESULT)}\n[cut short: the portal returned ${text.length} characters and only the first ${MAX_RESULT} are shown]`;
    return {text: text || '(the portal returned nothing)', isError: r?.isError === true};
  }

  connected(): boolean { try { return Boolean(this.vault().tokens); } catch { return false; } }
  /** When this sign-in was made, or undefined when there is none. */
  connectedSince(): string | undefined { try { return this.vault().tokens?.connectedAt; } catch { return undefined; } }
  /** Why a sign-in that used to work stopped working, if it did. */
  lostReason(): string | undefined { try { const v = this.vault(); return v.tokens ? undefined : v.lost?.reason; } catch { return undefined; } }

  status(): PortalStatus {
    const v = this.vault();
    if (v.tokens) return {state: 'connected', detail: `Connected to ${this.mcp.origin} since ${v.tokens.connectedAt} (sign-in last renewed ${v.tokens.refreshedAt}).`};
    if (v.pending && v.pending.expiresAt > this.now()) return {state: 'pending', detail: 'A sign-in has been started and not finished yet.'};
    return {state: 'not_connected', detail: v.lost ? `Not connected: ${v.lost.reason} (${v.lost.at}).` : 'Not connected.'};
  }

  /** Forget the sign-in on this machine. The portal has no way to revoke a token, so say so. */
  disconnect(): string {
    const had = vaultExists(this.store);
    deleteVault(this.store);
    this.toolCache = undefined;
    if (had) audit({at: new Date(this.now()).toISOString(), user: 'system', role: 'system', tool: 'portal:disconnect', args: {profile: this.profile}, ok: true});
    return had ? this.own ? 'Tina has forgotten this portal sign-in and can no longer use it. Note: the portal offers no way to cancel a sign-in from this side. The copy held here is deleted and cannot be recovered; its short-lived part expires on its own within an hour.' : 'Tina has forgotten her portal sign-in and can no longer use it. Note: the portal offers no way to cancel a sign-in from this side. The copy held here is deleted and cannot be recovered; its short-lived part expires on its own within an hour.' : 'Tina was not connected.';
  }
}

/** The portal connection described by the environment, or undefined when the portal is not configured. */
export function portalFromEnv(env: Record<string, string | undefined> = process.env, profile: PortalProfile = 'principal'): Portal | undefined {
  if (!env.PORTAL_MCP_URL) return undefined;
  return new Portal({profile, mcpUrl: env.PORTAL_MCP_URL, publicUrl: env.TINA_PUBLIC_URL, key: secretKey(env.TINA_SECRET_KEY)});
}
