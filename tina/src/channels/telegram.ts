import {chunk} from '../core/router.js';
import type {Attachment, ChannelAdapter, Inbound, OutFile, Outbound} from '../core/types.js';

type Fetch = typeof fetch;
const MAX_DOWNLOAD = 20 * 1024 * 1024; // Bot API download limit

interface TgFile { file_id: string; file_name?: string; mime_type?: string; file_size?: number }
interface TgMessage { message_id: number; date: number; chat: {id: number; type: string}; from?: {id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean}; text?: string; caption?: string; document?: TgFile; photo?: TgFile[] }
export interface TgUpdate { update_id: number; message?: TgMessage }

export class Telegram implements ChannelAdapter {
  name = 'telegram' as const;
  constructor(private token: string, private http: Fetch = fetch) {}
  private url = (method: string) => `https://api.telegram.org/bot${this.token}/${method}`;

  private async call<T>(method: string, body: unknown): Promise<T> {
    const r = await this.http(this.url(method), {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
    const j = (await r.json()) as {ok: boolean; result: T; description?: string};
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description ?? r.status}`);
    return j.result;
  }
  private async download(f: TgFile, fallbackName: string, fallbackMime: string): Promise<Attachment> {
    const meta: Attachment = {filename: f.file_name ?? fallbackName, mime: f.mime_type ?? fallbackMime, size: f.file_size ?? 0};
    if ((f.file_size ?? 0) > MAX_DOWNLOAD) return meta; // recorded, but too large to fetch through the Bot API
    const info = await this.call<{file_path: string; file_size?: number}>('getFile', {file_id: f.file_id});
    const r = await this.http(`https://api.telegram.org/file/bot${this.token}/${info.file_path}`);
    if (!r.ok) return meta;
    const data = Buffer.from(await r.arrayBuffer());
    return {...meta, size: data.length, data};
  }

  /** Turn one update into a normalized message. Only private chats with a person are handled. */
  async toInbound(u: TgUpdate): Promise<Inbound | undefined> {
    const m = u.message;
    if (!m || !m.from || m.from.is_bot || m.chat.type !== 'private') return undefined;
    const attachments: Attachment[] = [];
    if (m.document) attachments.push(await this.download(m.document, 'file', 'application/octet-stream'));
    if (m.photo?.length) attachments.push(await this.download(m.photo[m.photo.length - 1], `photo-${m.message_id}.jpg`, 'image/jpeg'));
    return {
      channel: 'telegram', messageId: `${m.chat.id}:${m.message_id}`, senderKey: String(m.from.id), senderVerified: true,
      senderLabel: [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username,
      text: m.text ?? m.caption ?? '', attachments, receivedAt: new Date(m.date * 1000).toISOString(), replyRef: m.chat.id,
    };
  }
  /** A file goes as a document, after the text, so it arrives as the same file the person can open. */
  private async document(chat: unknown, f: OutFile): Promise<void> {
    const form = new FormData();
    form.set('chat_id', String(chat));
    form.set('document', new Blob([new Uint8Array(f.data)], {type: f.mime}), f.filename);
    const r = await this.http(this.url('sendDocument'), {method: 'POST', body: form});
    const j = (await r.json()) as {ok: boolean; description?: string};
    if (!j.ok) throw new Error(`telegram sendDocument: ${j.description ?? r.status}`);
  }
  private async deliver(chat: unknown, msg: Outbound): Promise<void> {
    for (const part of chunk(msg.text, 4000)) await this.call('sendMessage', {chat_id: chat, text: part});
    for (const f of msg.attachments ?? []) await this.document(chat, f);
  }
  send(to: Inbound, msg: Outbound): Promise<void> { return this.deliver(to.replyRef, msg); }
  push(address: string, msg: Outbound): Promise<void> { return this.deliver(Number(address), msg); }
  /** Identify the bot; used by the setup check. */
  me(): Promise<{username: string; first_name: string}> { return this.call('getMe', {}); }
  async typing(to: Inbound): Promise<void> { await this.call('sendChatAction', {chat_id: to.replyRef, action: 'typing'}); }

  /** Long polling: needs no public URL, so the service can run from any machine with outbound internet. */
  async poll(onMessage: (m: Inbound) => Promise<unknown>, signal?: AbortSignal, log: (s: string) => void = () => undefined): Promise<void> {
    let offset = 0;
    while (!signal?.aborted) {
      try {
        const updates = await this.call<TgUpdate[]>('getUpdates', {offset, timeout: 50, allowed_updates: ['message']});
        for (const u of updates) {
          offset = u.update_id + 1;
          const inbound = await this.toInbound(u).catch((e) => { log(`telegram parse failed: ${e}`); return undefined; });
          if (inbound) void onMessage(inbound).catch((e) => log(`telegram handler failed: ${e}`));
        }
      } catch (e) {
        log(`telegram poll error: ${e}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
}
