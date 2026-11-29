import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR, audit} from '../store.js';
import type {CloseCalendar, Org} from '../types.js';
import {type ModelClient, runAgent} from './agent.js';
import {history, remember} from './conversations.js';
import {redeemCode, resolveUser} from './identity.js';
import {firstTime, store} from './inbox.js';
import type {ChannelAdapter, Inbound} from './types.js';

export interface Deps { org: Org; cal: CloseCalendar; model: ModelClient; adapters: Partial<Record<Inbound['channel'], ChannelAdapter>>; log?: (line: string) => void; /** runs after each answered message */ onAnswered?: () => void }
export type Outcome = 'duplicate' | 'unverified' | 'paired' | 'unknown' | 'answered' | 'failed';

const queues = new Map<string, Promise<unknown>>();
const logInteraction = (e: Record<string, unknown>) => { mkdirSync(DATA_DIR, {recursive: true}); appendFileSync(join(DATA_DIR, 'interactions.jsonl'), `${JSON.stringify(e)}\n`); };

/**
 * The single path every message takes, whatever the channel:
 * drop duplicates → check the sender is who they claim → identify the person → keep what they sent →
 * let Fina answer with that person's permissions → reply on the same channel → log it.
 */
export async function handle(deps: Deps, msg: Inbound): Promise<Outcome> {
  const adapter = deps.adapters[msg.channel];
  if (!adapter) throw new Error(`no adapter for ${msg.channel}`);
  if (!firstTime(msg.channel, msg.messageId)) return 'duplicate';

  if (!msg.senderVerified) {
    store(msg, undefined);
    audit({at: msg.receivedAt, user: `${msg.channel}:${msg.senderKey}`, role: 'unverified', tool: `${msg.channel}:inbound`, args: {subject: msg.subject}, ok: false, error: 'sender not verified'});
    await adapter.send(msg, {subject: msg.subject, text: '我無法確認這封信的寄件人身分，所以沒有處理內容。請從公司信箱直接寄給我；如果你認為這是誤判，請聯絡系統管理員。\n\nFina｜會計特助'});
    return 'unverified';
  }

  let user = resolveUser(deps.org, msg.channel, msg.senderKey);
  if (!user) {
    const paired = msg.channel === 'email' ? undefined : redeemCode(deps.org, msg.channel, msg.senderKey, msg.text);
    store(msg, paired?.id);
    if (paired) {
      audit({at: msg.receivedAt, user: paired.id, role: paired.role, tool: `${msg.channel}:pair`, args: {senderKey: msg.senderKey}, ok: true});
      await adapter.send(msg, {text: `綁定完成。${paired.name}你好，我是 Fina，財務長的會計特助。\n之後可以直接在這裡問我月結進度，或回報你負責的步驟。`});
      return 'paired';
    }
    audit({at: msg.receivedAt, user: `${msg.channel}:${msg.senderKey}`, role: 'unknown', tool: `${msg.channel}:inbound`, args: {}, ok: false, error: 'unknown sender'});
    await adapter.send(msg, {subject: msg.subject, text: msg.channel === 'email'
      ? '這個信箱還沒有登記在我的通訊名單裡，所以我沒有處理這封信。請聯絡系統管理員登記後再寄一次。\n\nFina｜會計特助'
      : '你好，我是 Fina。我還不認識這個帳號。\n請向系統管理員索取 6 位數綁定碼，直接傳給我就能完成綁定。'});
    return 'unknown';
  }

  const who = user;
  const run = async (): Promise<Outcome> => {
    const started = Date.now();
    const saved = store(msg, who.id);
    try {
      await adapter.typing?.(msg).catch(() => undefined);
      const out = await runAgent(deps.model, {org: deps.org, cal: deps.cal, user: who, channel: msg.channel, text: msg.text, subject: msg.subject, attachments: msg.attachments, history: history(who.id)});
      await adapter.send(msg, {text: out.text, subject: msg.subject});
      const files = saved.length ? `\n[附件：${saved.map((a) => a.filename).join('、')}]` : '';
      remember(who.id, {role: 'user', text: `${msg.subject ? `主旨：${msg.subject}\n` : ''}${msg.text}${files}`, at: msg.receivedAt, channel: msg.channel}, {role: 'assistant', text: out.text, at: new Date().toISOString(), channel: msg.channel});
      logInteraction({at: msg.receivedAt, channel: msg.channel, user: who.id, attachments: saved.length, tools: out.toolsUsed, stop: out.stop, ms: Date.now() - started});
      deps.onAnswered?.();
      return 'answered';
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      deps.log?.(`[${msg.channel}] ${who.id} failed: ${err}`);
      logInteraction({at: msg.receivedAt, channel: msg.channel, user: who.id, error: err, ms: Date.now() - started});
      await adapter.send(msg, {subject: msg.subject, text: '我這邊處理時出了問題，訊息與附件都已存檔。請稍後再試一次；如果持續發生，請通知系統管理員。'}).catch(() => undefined);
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
