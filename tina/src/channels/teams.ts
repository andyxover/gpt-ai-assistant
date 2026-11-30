import {createPublicKey, verify as verifySig} from 'node:crypto';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {chunk} from '../core/router.js';
import type {Attachment, ChannelAdapter, Inbound, OutFile, Outbound} from '../core/types.js';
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
const FILE_CONSENT = 'application/vnd.microsoft.teams.card.file.consent';
const FILE_CARD = 'application/vnd.microsoft.teams.card.file.info';
const OFFER_MS = 24 * 60 * 60 * 1000; // how long a file Tina offered stays available to accept
const MAX_DOWNLOAD = 20 * 1024 * 1024;
const SKEW = 5 * 60; // seconds of clock difference tolerated
const KEYS_TTL = 24 * 60 * 60 * 1000;
const MIME: Record<string, string> = {pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', csv: 'text/csv', txt: 'text/plain'};

export interface TeamsConfig { appId: string; appPassword: string; tenantId: string }
interface TeamsAttachment { contentType?: string; contentUrl?: string; name?: string; content?: {downloadUrl?: string; fileType?: string} }
export interface TeamsActivity {
  type?: string; id?: string; timestamp?: string; serviceUrl?: string; channelId?: string; text?: string;
  /** for an `invoke` activity: what was invoked, and with what */
  name?: string; value?: {type?: string; action?: string; context?: {offer?: string}; uploadInfo?: {contentUrl?: string; name?: string; uploadUrl?: string; uniqueId?: string; fileType?: string}};
  from?: {id?: string; name?: string; aadObjectId?: string};
  conversation?: {id?: string; conversationType?: string; tenantId?: string};
  channelData?: {tenant?: {id?: string}};
  attachments?: TeamsAttachment[];
}
interface Jwk { kid?: string; kty?: string; n?: string; e?: string; endorsements?: string[] }
/**
 * Teams runs the lines of a plain-text message together, so a reply with a list arrives as one paragraph.
 * Send the text as escaped HTML with explicit line breaks instead; nothing in it is treated as markup.
 */
export function body(text: string): {text: string; textFormat: 'xml'} {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {text: esc.replace(/\r?\n/g, '<br>'), textFormat: 'xml'};
}

interface Ref { serviceUrl: string; conversationId: string }

const b64json = (s: string): any => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const refsFile = () => join(DATA_DIR, 'teams-conversations.json');
const offerDir = () => join(DATA_DIR, 'teams-offers');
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
  /**
   * Teams does not let a bot simply attach a file in a chat. The bot offers the file (a consent card); when the
   * person accepts, Teams gives a one-time upload address in their OneDrive, the bot uploads the bytes there and
   * then posts the file into the chat. So the file is kept here until it is accepted or the offer lapses.
   * The bot's Teams app manifest must set "supportsFiles": true.
   * https://learn.microsoft.com/microsoftteams/platform/bots/how-to/bots-filesv4
   */
  private async offer(ref: Ref, user: string, f: OutFile): Promise<void> {
    const id = randomBytes(16).toString('hex');
    mkdirSync(offerDir(), {recursive: true});
    writeFileSync(join(offerDir(), `${id}.bin`), f.data, {mode: 0o600});
    writeFileSync(join(offerDir(), `${id}.json`), JSON.stringify({user: user.toLowerCase(), filename: f.filename, mime: f.mime, size: f.data.length, ref, expires: this.now() + OFFER_MS}), {mode: 0o600});
    await this.post(ref, undefined, {type: 'message', attachments: [{contentType: FILE_CONSENT, name: f.filename, content: {description: 'A file from Tina. Accept to save it to your OneDrive and open it here.', sizeInBytes: f.data.length, acceptContext: {offer: id}, declineContext: {offer: id}}}]});
  }

  /**
   * The person's answer to a file offer. Returns true when the activity was one. Only the person the file was
   * offered to can collect it, once, and the bytes go only to the https upload address Teams supplied.
   */
  async onInvoke(a: TeamsActivity): Promise<boolean> {
    if (a.type !== 'invoke' || a.name !== 'fileConsent/invoke') return false;
    const id = String(a.value?.context?.offer ?? '');
    const meta = join(offerDir(), `${id}.json`); const bin = join(offerDir(), `${id}.bin`);
    if (!/^[0-9a-f]{32}$/.test(id) || !existsSync(meta) || !existsSync(bin)) return true;
    const o = JSON.parse(readFileSync(meta, 'utf8')) as {user: string; filename: string; mime: string; size: number; ref: Ref; expires: number};
    if (a.from?.aadObjectId?.toLowerCase() !== o.user) return true; // not theirs: leave the offer untouched
    const data = readFileSync(bin);
    rmSync(meta, {force: true}); rmSync(bin, {force: true}); // one use, whatever happens next
    const up = a.value?.uploadInfo;
    if (a.value?.action !== 'accept' || o.expires < this.now()) return true;
    if (!up?.uploadUrl || !/^https:\/\//.test(up.uploadUrl)) throw new Error('teams file upload: no https upload address was given');
    const r = await this.http(up.uploadUrl, {method: 'PUT', headers: {'content-type': 'application/octet-stream', 'content-length': String(data.length), 'content-range': `bytes 0-${data.length - 1}/${data.length}`}, body: new Uint8Array(data)});
    if (!r.ok) { await this.post(o.ref, undefined, {type: 'message', ...body(`I could not put "${o.filename}" in your OneDrive (${r.status}). Ask me to send it again.`)}); throw new Error(`teams file upload failed: ${r.status}`); }
    await this.post(o.ref, undefined, {type: 'message', attachments: [{contentType: FILE_CARD, contentUrl: up.contentUrl, name: up.name ?? o.filename, content: {uniqueId: up.uniqueId, fileType: up.fileType ?? o.filename.split('.').pop()}}]});
    return true;
  }

  async send(to: Inbound, msg: Outbound): Promise<void> {
    const ref = to.replyRef as Ref & {activityId: string};
    for (const part of chunk(msg.text, 4000)) await this.post(ref, ref.activityId, {type: 'message', ...body(part), replyToId: ref.activityId});
    for (const f of msg.attachments ?? []) await this.offer({serviceUrl: ref.serviceUrl, conversationId: ref.conversationId}, to.senderKey, f);
  }
  /** `address` is the person's Entra object id. Works only once they have messaged Tina, because Teams needs their conversation. */
  async push(address: string, msg: Outbound): Promise<void> {
    const ref = loadRefs()[address.toLowerCase()];
    if (!ref) throw new Error('this person has not messaged Tina in Teams yet, so there is no conversation to write to');
    for (const part of chunk(msg.text, 4000)) await this.post(ref, undefined, {type: 'message', ...body(part)});
    for (const f of msg.attachments ?? []) await this.offer(ref, address, f);
  }
  async typing(to: Inbound): Promise<void> {
    const ref = to.replyRef as Ref & {activityId: string};
    await this.post(ref, undefined, {type: 'typing'});
  }
  /** Used by the setup check: proves the app id, secret and tenant are accepted. */
  async me(): Promise<{appId: string}> { await this.accessToken(); return {appId: this.cfg.appId}; }
}
