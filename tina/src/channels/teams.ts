import {createPublicKey, verify as verifySig} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {chunk} from '../core/router.js';
import type {Attachment, ChannelAdapter, Inbound, Outbound} from '../core/types.js';
import {DATA_DIR} from '../store.js';

/**
 * Microsoft Teams, through the Bot Framework Connector REST API (no SDK).
 *   in:  Teams POSTs an Activity to /webhooks/teams with `Authorization: Bearer <JWT>` signed by the Connector.
 *   out: Tina POSTs Activities to the conversation at the activity's serviceUrl, with a token obtained
 *        from the school's own Entra tenant by client credentials (single-tenant bot).
 * https://learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-authentication
 */
type Fetch = typeof fetch;
export const OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const BOT_SCOPE = 'https://api.botframework.com/.default';
const FILE_INFO = 'application/vnd.microsoft.teams.file.download.info';
const MAX_DOWNLOAD = 20 * 1024 * 1024;
const SKEW = 5 * 60; // seconds of clock difference tolerated
const KEYS_TTL = 24 * 60 * 60 * 1000;
const MIME: Record<string, string> = {pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', csv: 'text/csv', txt: 'text/plain'};

export interface TeamsConfig { appId: string; appPassword: string; tenantId: string }
interface TeamsAttachment { contentType?: string; contentUrl?: string; name?: string; content?: {downloadUrl?: string; fileType?: string} }
export interface TeamsActivity {
  type?: string; id?: string; timestamp?: string; serviceUrl?: string; channelId?: string; text?: string;
  from?: {id?: string; name?: string; aadObjectId?: string};
  conversation?: {id?: string; conversationType?: string; tenantId?: string};
  channelData?: {tenant?: {id?: string}};
  attachments?: TeamsAttachment[];
}
interface Jwk { kid?: string; kty?: string; n?: string; e?: string; endorsements?: string[] }
interface Ref { serviceUrl: string; conversationId: string }

const b64json = (s: string): any => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const refsFile = () => join(DATA_DIR, 'teams-conversations.json');
const loadRefs = (): Record<string, Ref> => (existsSync(refsFile()) ? (JSON.parse(readFileSync(refsFile(), 'utf8')) as Record<string, Ref>) : {});

export class Teams implements ChannelAdapter {
  name = 'teams' as const;
  private keys?: {issuer: string; algs: string[]; keys: Jwk[]; at: number};
  private token?: {value: string; expires: number};
  constructor(private cfg: TeamsConfig, private http: Fetch = fetch, private now: () => number = Date.now) {}

  private async signingKeys(force = false) {
    if (this.keys && !force && this.now() - this.keys.at < KEYS_TTL) return this.keys;
    const meta = (await (await this.http(OPENID_URL)).json()) as {issuer: string; jwks_uri: string; id_token_signing_alg_values_supported?: string[]};
    if (!/^https:\/\//.test(meta.jwks_uri ?? '')) throw new Error('teams: OpenID metadata has no HTTPS jwks_uri');
    const jwks = (await (await this.http(meta.jwks_uri)).json()) as {keys: Jwk[]};
    this.keys = {issuer: meta.issuer, algs: meta.id_token_signing_alg_values_supported ?? ['RS256'], keys: jwks.keys ?? [], at: this.now()};
    return this.keys;
  }

  /**
   * Is this webhook call really from the Bot Framework Connector, for this bot, about this activity, from our tenant?
   * Returns undefined when it is, otherwise the reason it was refused (for the log; never sent to the caller).
   */
  async verify(authorization: string | undefined, activity: TeamsActivity): Promise<string | undefined> {
    const m = authorization?.match(/^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/);
    if (!m) return 'no bearer token';
    let header: {alg?: string; kid?: string}; let claims: {iss?: string; aud?: string; exp?: number; nbf?: number; serviceUrl?: string; serviceurl?: string};
    try { header = b64json(m[1]); claims = b64json(m[2]); } catch { return 'malformed token'; }
    let ks = await this.signingKeys();
    let key = ks.keys.find((k) => k.kid === header.kid);
    if (!key && this.now() - ks.at > 5 * 60 * 1000) { ks = await this.signingKeys(true); key = ks.keys.find((k) => k.kid === header.kid); } // keys rotate
    if (!key) return 'unknown signing key';
    if (header.alg !== 'RS256' || !ks.algs.includes('RS256')) return `unsupported algorithm ${header.alg}`;
    let good = false;
    try { good = verifySig('RSA-SHA256', Buffer.from(`${m[1]}.${m[2]}`), createPublicKey({key: {kty: key.kty, n: key.n, e: key.e} as any, format: 'jwk'}), Buffer.from(m[3], 'base64url')); } catch { good = false; }
    if (!good) return 'bad signature';
    const t = this.now() / 1000;
    if (claims.iss !== ks.issuer) return 'wrong issuer';
    if (claims.aud !== this.cfg.appId) return 'token is for a different bot';
    if (typeof claims.exp !== 'number' || t > claims.exp + SKEW) return 'token expired';
    if (typeof claims.nbf === 'number' && t < claims.nbf - SKEW) return 'token not yet valid';
    const svc = claims.serviceUrl ?? claims.serviceurl;
    if (!svc || !activity.serviceUrl || svc !== activity.serviceUrl || !/^https:\/\//.test(svc)) return 'serviceUrl does not match the token';
    if (activity.channelId !== 'msteams') return `channel ${activity.channelId} is not Teams`;
    if (key.endorsements && !key.endorsements.includes('msteams')) return 'signing key is not endorsed for Teams';
    const tenant = activity.channelData?.tenant?.id ?? activity.conversation?.tenantId;
    if (!tenant || tenant.toLowerCase() !== this.cfg.tenantId.toLowerCase()) return 'message is from another organisation';
    return undefined;
  }

  /** Token for calling the Connector, from the school's tenant; reused until shortly before it expires. */
  async accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expires) return this.token.value;
    const r = await this.http(`https://login.microsoftonline.com/${encodeURIComponent(this.cfg.tenantId)}/oauth2/v2.0/token`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({grant_type: 'client_credentials', client_id: this.cfg.appId, client_secret: this.cfg.appPassword, scope: BOT_SCOPE}).toString()});
    const j = (await r.json().catch(() => ({}))) as {access_token?: string; expires_in?: number; error?: string; error_description?: string};
    if (!r.ok || !j.access_token) throw new Error(`teams token: ${r.status} ${j.error ?? ''} ${(j.error_description ?? '').split('\n')[0]}`.trim());
    this.token = {value: j.access_token, expires: this.now() + ((j.expires_in ?? 3600) - 60) * 1000};
    return j.access_token;
  }

  private async download(a: TeamsAttachment, n: number): Promise<Attachment | undefined> {
    const file = a.contentType === FILE_INFO;
    const url = file ? a.content?.downloadUrl : a.contentUrl;
    if (!file && !a.contentType?.startsWith('image/')) return undefined; // cards, and the HTML copy of the text
    const sub = (t?: string | null) => t?.split(';')[0].trim().toLowerCase().match(/^image\/([a-z0-9]+)$/)?.[1]; // "image/*" names no format
    const ext = (file ? a.content?.fileType?.toLowerCase() : sub(a.contentType)) ?? '';
    const meta: Attachment = {filename: a.name ?? `image-${n}.${ext || 'png'}`, mime: (file ? MIME[ext] : ext ? `image/${ext}` : 'image/png') ?? 'application/octet-stream', size: 0};
    if (!url || !/^https:\/\//.test(url)) return meta;
    try {
      // Files arrive as a short-lived pre-authorised link (no token); inline images are fetched with the bot's token.
      const r = await this.http(url, file ? undefined : {headers: {authorization: `Bearer ${await this.accessToken()}`}});
      if (!r.ok || Number(r.headers.get('content-length') ?? 0) > MAX_DOWNLOAD) return meta;
      const data = Buffer.from(await r.arrayBuffer());
      if (data.length > MAX_DOWNLOAD) return meta;
      const type = r.headers.get('content-type')?.split(';')[0].trim();
      if (file) return {...meta, mime: MIME[ext] ?? type ?? meta.mime, size: data.length, data};
      const real = sub(type); // the response says what the image really is
      return {...meta, filename: a.name ?? `image-${n}.${real ?? ext ?? 'png'}`, mime: real ? `image/${real}` : meta.mime, size: data.length, data};
    } catch { return meta; } // recorded by name; Tina says she could not read it
  }

  /** Turn a verified activity into a normalized message. Only one-to-one chats with a signed-in person are handled. */
  async toInbound(a: TeamsActivity): Promise<Inbound | undefined> {
    if (a.type !== 'message' || a.conversation?.conversationType !== 'personal' || !a.from?.aadObjectId || !a.conversation.id || !a.serviceUrl || !a.id) return undefined;
    const ref: Ref = {serviceUrl: a.serviceUrl, conversationId: a.conversation.id};
    const refs = loadRefs();
    if (refs[a.from.aadObjectId.toLowerCase()]?.conversationId !== ref.conversationId || refs[a.from.aadObjectId.toLowerCase()]?.serviceUrl !== ref.serviceUrl) {
      // remembered so Tina can start a message to this person later
      mkdirSync(DATA_DIR, {recursive: true});
      writeFileSync(`${refsFile()}.tmp`, JSON.stringify({...refs, [a.from.aadObjectId.toLowerCase()]: ref}, null, 2));
      renameSync(`${refsFile()}.tmp`, refsFile());
    }
    const attachments: Attachment[] = [];
    for (const [i, x] of (a.attachments ?? []).entries()) { const got = await this.download(x, i + 1); if (got) attachments.push(got); }
    return {
      channel: 'teams', messageId: `${a.conversation.id}:${a.id}`, senderKey: a.from.aadObjectId.toLowerCase(), senderVerified: true, senderLabel: a.from.name,
      text: (a.text ?? '').trim(), attachments, receivedAt: a.timestamp ? new Date(a.timestamp).toISOString() : new Date(this.now()).toISOString(), replyRef: {...ref, activityId: a.id},
    };
  }

  private async post(ref: Ref, replyTo: string | undefined, activity: Record<string, unknown>): Promise<void> {
    const url = `${ref.serviceUrl.replace(/\/+$/, '')}/v3/conversations/${encodeURIComponent(ref.conversationId)}/activities${replyTo ? `/${encodeURIComponent(replyTo)}` : ''}`;
    const r = await this.http(url, {method: 'POST', headers: {authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json'}, body: JSON.stringify(activity)});
    if (!r.ok) throw new Error(`teams send failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  async send(to: Inbound, msg: Outbound): Promise<void> {
    const ref = to.replyRef as Ref & {activityId: string};
    for (const part of chunk(msg.text, 4000)) await this.post(ref, ref.activityId, {type: 'message', text: part, textFormat: 'plain', replyToId: ref.activityId});
  }
  /** `address` is the person's Entra object id. Works only once they have messaged Tina, because Teams needs their conversation. */
  async push(address: string, msg: Outbound): Promise<void> {
    const ref = loadRefs()[address.toLowerCase()];
    if (!ref) throw new Error('this person has not messaged Tina in Teams yet, so there is no conversation to write to');
    for (const part of chunk(msg.text, 4000)) await this.post(ref, undefined, {type: 'message', text: part, textFormat: 'plain'});
  }
  async typing(to: Inbound): Promise<void> {
    const ref = to.replyRef as Ref & {activityId: string};
    await this.post(ref, undefined, {type: 'typing'});
  }
  /** Used by the setup check: proves the app id, secret and tenant are accepted. */
  async me(): Promise<{appId: string}> { await this.accessToken(); return {appId: this.cfg.appId}; }
}
