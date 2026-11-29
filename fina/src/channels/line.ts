import {createHmac, timingSafeEqual} from 'node:crypto';
import {chunk} from '../core/router.js';
import type {Attachment, ChannelAdapter, Inbound} from '../core/types.js';

type Fetch = typeof fetch;
interface LineEvent { type: string; webhookEventId?: string; timestamp: number; replyToken?: string; source?: {type: string; userId?: string}; message?: {id: string; type: string; text?: string; fileName?: string; fileSize?: number} }

/** LINE signs each webhook body with the channel secret; reject anything that does not match. */
export function verifySignature(rawBody: Buffer | string, signature: string | undefined, channelSecret: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', channelSecret).update(rawBody).digest();
  const got = Buffer.from(signature, 'base64');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export class Line implements ChannelAdapter {
  name = 'line' as const;
  constructor(private accessToken: string, private http: Fetch = fetch) {}
  private headers = () => ({authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json'});

  private async content(messageId: string, filename: string, mime: string): Promise<Attachment> {
    const r = await this.http(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {headers: {authorization: `Bearer ${this.accessToken}`}});
    if (!r.ok) return {filename, mime, size: 0};
    const data = Buffer.from(await r.arrayBuffer());
    return {filename, mime: r.headers.get('content-type') ?? mime, size: data.length, data};
  }

  /** Parse a verified webhook body. Only one-to-one chats with a person are handled. */
  async toInbound(body: {events?: LineEvent[]}): Promise<Inbound[]> {
    const out: Inbound[] = [];
    for (const e of body.events ?? []) {
      if (e.type !== 'message' || !e.message || e.source?.type !== 'user' || !e.source.userId) continue;
      const m = e.message;
      const attachments: Attachment[] = [];
      if (m.type === 'image') attachments.push(await this.content(m.id, `photo-${m.id}.jpg`, 'image/jpeg'));
      else if (m.type === 'file') attachments.push(await this.content(m.id, m.fileName ?? `file-${m.id}`, 'application/octet-stream'));
      else if (m.type !== 'text') continue; // stickers, audio, video, location: not handled yet
      out.push({channel: 'line', messageId: e.webhookEventId ?? m.id, senderKey: e.source.userId, senderVerified: true, text: m.text ?? '', attachments, receivedAt: new Date(e.timestamp).toISOString(), replyRef: {replyToken: e.replyToken, userId: e.source.userId}});
    }
    return out;
  }

  async send(to: Inbound, msg: {text: string}): Promise<void> {
    const ref = to.replyRef as {replyToken?: string; userId: string};
    const messages = chunk(msg.text, 4900).slice(0, 5).map((text) => ({type: 'text', text}));
    // Reply tokens are free but single-use and short-lived; fall back to a push message when one has expired.
    if (ref.replyToken) {
      const r = await this.http('https://api.line.me/v2/bot/message/reply', {method: 'POST', headers: this.headers(), body: JSON.stringify({replyToken: ref.replyToken, messages})});
      ref.replyToken = undefined;
      if (r.ok) return;
    }
    const r = await this.http('https://api.line.me/v2/bot/message/push', {method: 'POST', headers: this.headers(), body: JSON.stringify({to: ref.userId, messages})});
    if (!r.ok) throw new Error(`line push failed: ${r.status} ${await r.text()}`);
  }
  async push(address: string, msg: {text: string}): Promise<void> {
    const r = await this.http('https://api.line.me/v2/bot/message/push', {method: 'POST', headers: this.headers(), body: JSON.stringify({to: address, messages: chunk(msg.text, 4900).slice(0, 5).map((text) => ({type: 'text', text}))})});
    if (!r.ok) throw new Error(`line push failed: ${r.status} ${await r.text()}`);
  }
  /** Identify the official account; used by the setup check. */
  async me(): Promise<{displayName: string; basicId: string}> {
    const r = await this.http('https://api.line.me/v2/bot/info', {headers: this.headers()});
    if (!r.ok) throw new Error(`line info failed: ${r.status} ${await r.text()}`);
    return (await r.json()) as {displayName: string; basicId: string};
  }
  async typing(to: Inbound): Promise<void> {
    const ref = to.replyRef as {userId: string};
    await this.http('https://api.line.me/v2/bot/chat/loading/start', {method: 'POST', headers: this.headers(), body: JSON.stringify({chatId: ref.userId, loadingSeconds: 30})});
  }
}
