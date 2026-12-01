import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import type {Google} from '../google/client.js';
import type {Portal} from '../portal/client.js';
import type {StaffPortals} from '../portal/staff.js';
import {DATA_DIR, audit} from '../store.js';
import type {Org} from '../types.js';
import {type ModelClient, runAgent} from './agent.js';
import {history, remember} from './conversations.js';
import {redeemCode, resolveUser} from './identity.js';
import {firstTime, store} from './inbox.js';
import type {ChannelAdapter, Inbound} from './types.js';

export interface Deps { org: Org; model: ModelClient; adapters: Partial<Record<Inbound['channel'], ChannelAdapter>>; portal?: Portal; portalTina?: Portal; staffPortals?: StaffPortals; google?: Google; log?: (line: string) => void; /** runs after each answered message */ onAnswered?: () => void }
export type Outcome = 'duplicate' | 'unverified' | 'paired' | 'unknown' | 'answered' | 'failed';

const queues = new Map<string, Promise<unknown>>();
const logInteraction = (e: Record<string, unknown>) => { mkdirSync(DATA_DIR, {recursive: true}); appendFileSync(join(DATA_DIR, 'interactions.jsonl'), `${JSON.stringify(e)}\n`); };

/**
 * The single path every message takes, whatever the channel:
 * drop duplicates → check the sender is who they claim → identify the person → keep what they sent →
 * let Tina answer with that person's permissions → reply on the same channel → log it.
 */
export async function handle(deps: Deps, msg: Inbound): Promise<Outcome> {
  const adapter = deps.adapters[msg.channel];
  if (!adapter) throw new Error(`no adapter for ${msg.channel}`);
  if (!firstTime(msg.channel, msg.messageId)) return 'duplicate';

  if (!msg.senderVerified) {
    store(msg, undefined);
    audit({at: msg.receivedAt, user: `${msg.channel}:${msg.senderKey}`, role: 'unverified', tool: `${msg.channel}:inbound`, args: {subject: msg.subject}, ok: false, error: 'sender not verified'});
    await adapter.send(msg, {subject: msg.subject, text: 'I could not confirm who sent this email, so I have not acted on it. Please write to me directly from your school mailbox; if you think this is a mistake, contact the system administrator.\n我無法確認這封信的寄件人身分，所以沒有處理內容。請從學校信箱直接寄給我。\n\nTina｜校長特助'});
    return 'unverified';
  }

  let user = resolveUser(deps.org, msg.channel, msg.senderKey);
  // A chat account that is already linked can be moved to another person with a fresh code from the
  // administrator (a wrong first pairing, or a change of role). Anything that is not a valid code is an ordinary message.
  const moved = user && msg.channel !== 'email' ? redeemCode(deps.org, msg.channel, msg.senderKey, msg.text) : undefined;
  if (moved) {
    store(msg, moved.id);
    audit({at: msg.receivedAt, user: moved.id, role: moved.role, tool: `${msg.channel}:pair`, args: {senderKey: msg.senderKey, movedFrom: user!.id}, ok: true});
    await adapter.send(msg, {text: `Linked. Hello ${moved.name}, I am Tina, the principal's assistant. You can message me here from now on.\n綁定完成，之後可以直接在這裡傳訊息給我。`});
    return 'paired';
  }
  if (!user) {
    const paired = msg.channel === 'email' ? undefined : redeemCode(deps.org, msg.channel, msg.senderKey, msg.text);
    store(msg, paired?.id);
    if (paired) {
      audit({at: msg.receivedAt, user: paired.id, role: paired.role, tool: `${msg.channel}:pair`, args: {senderKey: msg.senderKey}, ok: true});
      await adapter.send(msg, {text: `Linked. Hello ${paired.name}, I am Tina, the principal's assistant. You can message me here from now on.\n綁定完成，之後可以直接在這裡傳訊息給我。`});
      return 'paired';
    }
    audit({at: msg.receivedAt, user: `${msg.channel}:${msg.senderKey}`, role: 'unknown', tool: `${msg.channel}:inbound`, args: {}, ok: false, error: 'unknown sender'});
    await adapter.send(msg, {subject: msg.subject, text: msg.channel === 'email'
      ? 'This mailbox is not on my contact list yet, so I have not acted on this email. Please ask the system administrator to register it, then send it again.\n這個信箱還沒有登記在我的通訊名單裡，所以我沒有處理這封信。\n\nTina｜校長特助'
      : 'Hello, I am Tina. I do not know this account yet.\nPlease ask the system administrator for a 6-digit pairing code and send it to me here.\n我還不認識這個帳號，請向系統管理員索取 6 位數綁定碼，直接傳給我。'});
    return 'unknown';
  }

  const who = user;
  const run = async (): Promise<Outcome> => {
    const started = Date.now();
    const saved = store(msg, who.id);
    try {
      await adapter.typing?.(msg).catch(() => undefined);
      const out = await runAgent(deps.model, {org: deps.org, user: who, channel: msg.channel, text: msg.text, subject: msg.subject, attachments: saved, history: history(who.id), portal: deps.portal, portalTina: deps.portalTina, staffPortals: deps.staffPortals, google: deps.google});
      await adapter.send(msg, {text: out.text, subject: msg.subject, ...(out.files.length ? {attachments: out.files} : {})});
      const files = saved.length ? `\n[attachments: ${saved.map((a) => a.filename).join(', ')}]` : '';
      remember(who.id, {role: 'user', text: `${msg.subject ? `Subject: ${msg.subject}\n` : ''}${msg.text}${files}`, at: msg.receivedAt, channel: msg.channel}, {role: 'assistant', text: `${out.text}${out.files.length ? `\n[files sent: ${out.files.map((f) => f.filename).join(', ')}]` : ''}`, at: new Date().toISOString(), channel: msg.channel});
      logInteraction({at: msg.receivedAt, channel: msg.channel, user: who.id, attachments: saved.length, sent: out.files.length, tools: out.toolsUsed, stop: out.stop, ms: Date.now() - started});
      deps.onAnswered?.();
      return 'answered';
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      deps.log?.(`[${msg.channel}] ${who.id} failed: ${err}`);
      logInteraction({at: msg.receivedAt, channel: msg.channel, user: who.id, error: err, ms: Date.now() - started});
      await adapter.send(msg, {subject: msg.subject, text: 'Something went wrong on my side. Your message and attachments have been filed; please try again shortly, and tell the system administrator if it keeps happening.\n我這邊處理時出了問題，訊息與附件都已存檔，請稍後再試一次。'}).catch(() => undefined);
      return 'failed';
    }
  };
  // one message at a time per person, so replies stay in order and history is consistent
  const next = (queues.get(who.id) ?? Promise.resolve()).then(run, run);
  queues.set(who.id, next.catch(() => undefined));
  return next;
}

/** Split long replies at paragraph boundaries for channels with a per-message limit. */
export function chunk(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.4) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
