import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type {OutFile} from '../core/types.js';
import type {Google} from './client.js';

/**
 * Tina's own mailbox through the Gmail API: search, read, send. Never the principal's mailbox.
 * https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages
 */
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export interface MailSummary { id: string; thread: string; from: string; to: string; subject: string; date: string; snippet: string }
export interface MailFull extends MailSummary { cc: string; text: string; attachments: string[]; cut: boolean }
const MAX_TEXT = 30_000;

const header = (m: any, name: string): string => String((m?.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name)?.value ?? '');
const summary = (m: any): MailSummary => ({id: String(m.id), thread: String(m.threadId ?? ''), from: header(m, 'from'), to: header(m, 'to'), subject: header(m, 'subject'), date: header(m, 'date'), snippet: String(m.snippet ?? '')});

export async function searchMail(g: Google, query: string, max = 10): Promise<MailSummary[]> {
  const list = await g.call('GET', `${API}/messages`, {query: {q: query, maxResults: Math.min(Math.max(max, 1), 25)}});
  const out: MailSummary[] = [];
  for (const m of list?.messages ?? []) out.push(summary(await g.call('GET', `${API}/messages/${encodeURIComponent(m.id)}`, {query: {format: 'metadata'}})));
  return out;
}

const decode = (data: string | undefined) => (data ? Buffer.from(data, 'base64url').toString('utf8') : '');
const strip = (html: string) => html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/\n{3,}/g, '\n\n').trim();

export async function readMail(g: Google, id: string): Promise<MailFull> {
  const m = await g.call('GET', `${API}/messages/${encodeURIComponent(id)}`, {query: {format: 'full'}});
  let plain = ''; let html = ''; const attachments: string[] = [];
  const walk = (p: any): void => {
    if (!p) return;
    if (p.filename) attachments.push(String(p.filename));
    else if (p.mimeType === 'text/plain') plain += decode(p.body?.data);
    else if (p.mimeType === 'text/html') html += decode(p.body?.data);
    for (const c of p.parts ?? []) walk(c);
  };
  walk(m.payload);
  const text = (plain.trim() || strip(html)).replace(/\r/g, '');
  return {...summary(m), cc: header(m, 'cc'), text: text.slice(0, MAX_TEXT), attachments, cut: text.length > MAX_TEXT};
}

const address = (s: string): string => { const v = s.trim(); if (!/^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/.test(v)) throw new Error(`Not an email address: ${s}`); return v; };

export interface NewMail { to: string[]; cc?: string[]; subject: string; text: string; attachments?: OutFile[] }
/** Send from Tina's own address, under her own name. */
export async function sendMail(g: Google, m: NewMail, displayName = 'Tina 校長特助'): Promise<{id: string}> {
  if (!m.to.length) throw new Error('No recipient was given.');
  const mail = new MailComposer({from: {name: displayName, address: g.account}, to: m.to.map(address), cc: (m.cc ?? []).map(address), subject: m.subject, text: m.text, attachments: (m.attachments ?? []).map((a) => ({filename: a.filename, content: a.data, contentType: a.mime}))});
  const raw: Buffer = await new Promise((resolve, reject) => mail.compile().build((e: Error | null, b: Buffer) => (e ? reject(e) : resolve(b))));
  const r = await g.call('POST', `${API}/messages/send`, {json: {raw: raw.toString('base64url')}});
  return {id: String(r?.id ?? '')};
}
