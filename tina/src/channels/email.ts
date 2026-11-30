import {simpleParser, type ParsedMail} from 'mailparser';
import type {ChannelAdapter, Inbound, Outbound} from '../core/types.js';

/**
 * Decide whether the mailbox provider authenticated the sender's domain. The From header is trivial to
 * forge, so identity on email rests on the receiving server's Authentication-Results verdict, not on From.
 * Only the first (topmost) header counts, and only when stamped by the provider we trust.
 */
export function senderAuthenticated(mail: ParsedMail, from: string, trustedAuthserv?: string): boolean {
  const raw = mail.headers.get('authentication-results');
  const first = Array.isArray(raw) ? raw[0] : raw;
  const value = typeof first === 'string' ? first : first ? String((first as {value?: string}).value ?? first) : '';
  if (!value) return false;
  const authserv = value.split(';')[0].trim().toLowerCase();
  if (trustedAuthserv && authserv !== trustedAuthserv.toLowerCase()) return false;
  if (/\bdmarc=pass\b/i.test(value)) return true;
  const domain = from.split('@')[1]?.toLowerCase();
  const dkim = value.match(/\bdkim=pass\b[^;]*header\.(?:d|i)=@?([^\s;]+)/i);
  return !!domain && !!dkim && (dkim[1].toLowerCase() === domain || dkim[1].toLowerCase().endsWith(`.${domain}`) || domain.endsWith(`.${dkim[1].toLowerCase()}`));
}

/** Auto-replies, bounces and mailing-list traffic must never get an answer, or two robots will talk forever. */
export function isAutomated(mail: ParsedMail): boolean {
  const h = (k: string) => String(mail.headers.get(k) ?? '').toLowerCase();
  return (h('auto-submitted') !== '' && h('auto-submitted') !== 'no') || /bulk|junk|list/.test(h('precedence')) || mail.headers.has('list-id') || mail.headers.has('list') || mail.headers.has('x-autoreply') || /mailer-daemon|postmaster|no-?reply/.test(mail.from?.value[0]?.address?.toLowerCase() ?? '');
}

/** Strip the quoted earlier thread so Tina reads only what was just written. */
export function newText(body: string): string {
  const lines = body.replace(/\r/g, '').split('\n');
  const cut = lines.findIndex((l) => /^(On .+ wrote:|.+於 .+寫道[:：]|-{2,}\s*(Original Message|原始郵件|原始訊息)\s*-{2,}|寄件者[:：]|From:\s.+@)/i.test(l.trim()));
  const kept = (cut === -1 ? lines : lines.slice(0, cut)).filter((l) => !l.startsWith('>'));
  return kept.join('\n').trim();
}

export async function parseEmail(raw: Buffer | string, uid: string, opts: {self: string; trustedAuthserv?: string}): Promise<Inbound | undefined> {
  const mail = await simpleParser(raw);
  const from = mail.from?.value[0]?.address?.toLowerCase();
  if (!from || from === opts.self.toLowerCase() || isAutomated(mail)) return undefined;
  return {
    channel: 'email', messageId: mail.messageId ?? `uid-${uid}`, senderKey: from, senderVerified: senderAuthenticated(mail, from, opts.trustedAuthserv),
    senderLabel: mail.from?.value[0]?.name || from, subject: mail.subject ?? '', text: newText(mail.text ?? ''),
    attachments: mail.attachments.filter((a) => !a.related).map((a) => ({filename: a.filename ?? 'attachment', mime: a.contentType, size: a.size, data: a.content})),
    receivedAt: (mail.date ?? new Date()).toISOString(),
    replyRef: {to: from, messageId: mail.messageId, references: [...(Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : []), ...(mail.messageId ? [mail.messageId] : [])]},
  };
}

export interface Mailer { sendMail(m: {from: string; to: string; subject: string; text: string; inReplyTo?: string; references?: string[]; headers?: Record<string, string>; attachments?: {filename: string; content: Buffer; contentType: string}[]}): Promise<unknown> }
const files = (msg: Outbound) => (msg.attachments?.length ? {attachments: msg.attachments.map((a) => ({filename: a.filename, content: a.data, contentType: a.mime}))} : {});

export class Email implements ChannelAdapter {
  name = 'email' as const;
  constructor(private mailer: Mailer, private self: string, private displayName = 'Tina 校長特助') {}
  async send(to: Inbound, msg: Outbound): Promise<void> {
    const ref = to.replyRef as {to: string; messageId?: string; references: string[]};
    const subject = msg.subject ? (/^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`) : 'Reply from Tina';
    await this.mailer.sendMail({from: `"${this.displayName}" <${this.self}>`, to: ref.to, subject, text: msg.text, inReplyTo: ref.messageId, references: ref.references, headers: {'Auto-Submitted': 'auto-replied'}, ...files(msg)});
  }
  async push(address: string, msg: Outbound): Promise<void> {
    await this.mailer.sendMail({from: `"${this.displayName}" <${this.self}>`, to: address, subject: msg.subject ?? 'Message from Tina', text: msg.text, headers: {'Auto-Submitted': 'auto-generated'}, ...files(msg)});
  }
}
