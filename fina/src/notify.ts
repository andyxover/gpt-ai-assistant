import {isWorkday} from './calendar.js';
import {delays, dueDate, matrix, summarize} from './close.js';
import {remember} from './core/conversations.js';
import {addressesFor} from './core/identity.js';
import {type Draft, addDraft, alerted, allDrafts, hasDraft, lastDailyRun, patchDraft, setLastDailyRun} from './core/outbox.js';
import type {ChannelAdapter, Outbound} from './core/types.js';
import {dailyText} from './report.js';
import {type NotifyConfig, audit, listPeriods, loadPeriod} from './store.js';
import type {CloseCalendar, Org, Period} from './types.js';

export interface NotifyDeps { org: Org; cal: CloseCalendar; cfg: NotifyConfig; adapters: Partial<Record<string, ChannelAdapter>>; log?: (s: string) => void }
type Candidate = Omit<Draft, 'id' | 'createdAt'> & {alertKeys: string[]};

/** Date and clock time in Taipei, which is what "09:00" in the config means. */
export function taipei(now: Date): {day: string; hhmm: string} {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now).map((x) => [x.type, x.value]));
  return {day: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`};
}

/** Periods worth writing about today: opened, not closed, the calendar has started and something is still open. */
export function activePeriods(org: Org, cal: CloseCalendar, asOf: string): Period[] {
  return listPeriods().map((x) => loadPeriod(x)!).filter((p) => !p.closedOn && asOf >= cal.steps.map((s) => dueDate(p, s, org)).sort()[0] && matrix(p, org, cal, asOf).some((c) => c.status !== 'done'));
}

/** What Fina would send today. Deterministic: every figure comes from the tracker, no model involved. */
export function compose(org: Org, cal: CloseCalendar, cfg: NotifyConfig, asOf: string): Candidate[] {
  const out: Candidate[] = [];
  const auto = (userRole: string): Draft['status'] => (cfg.approval === 'auto' || cfg.approverRoles.includes(userRole) ? 'approved' : 'pending');
  const dailyTo = org.users.filter((u) => cfg.daily.roles.includes(u.role));
  const seen = alerted();
  for (const p of activePeriods(org, cal, asOf)) {
    const label = summarize(p, org, cal, asOf).dayLabel;
    for (const u of dailyTo) out.push({key: `daily:${p.period}:${asOf}:${u.id}`, kind: 'daily', period: p.period, asOf, to: u.id, subject: `月結每日追蹤 ${p.period}｜${label}`, text: dailyText(p, org, cal, asOf), status: auto(u.role), alertKeys: []});
    // People who get the daily message already see red items there; everyone else on the red-alert list gets a short notice, once per item.
    const fresh = delays(p, org, cal, asOf).filter((d) => d.notifyManager && !seen.has(`${p.period}:${d.cinemaId}:${d.stepId}`));
    if (!fresh.length) continue;
    const text = [`【月結紅燈通知】${p.period}｜${label}（${asOf}）`, '以下項目延誤已達 2 個工作天以上：', ...fresh.map((x) => `- ${x.cinemaName}｜${x.stepName}｜應於 ${x.due} 完成，已延誤 ${x.daysLate} 個工作天${x.note ? `｜${x.note}` : ''}`), '', '這是依同仁回報的進度產生的通知。'].join('\n');
    const alertKeys = fresh.map((d) => `${p.period}:${d.cinemaId}:${d.stepId}`);
    for (const u of org.users.filter((x) => cfg.redAlert.roles.includes(x.role) && !dailyTo.includes(x))) out.push({key: `red:${p.period}:${asOf}:${u.id}`, kind: 'red_alert', period: p.period, asOf, to: u.id, subject: `月結紅燈通知 ${p.period}｜${fresh.length} 項`, text, status: auto(u.role), alertKeys});
  }
  return out.filter((c) => !hasDraft(c.key));
}

/** Save today's drafts. Safe to call repeatedly: a message that already exists is not drafted again. */
export function generate(org: Org, cal: CloseCalendar, cfg: NotifyConfig, asOf: string, now = new Date().toISOString()): Draft[] {
  return compose(org, cal, cfg, asOf).map(({alertKeys, ...c}) => addDraft(c, now, alertKeys)).filter((d): d is Draft => !!d);
}

/** Send to a person on the first linked channel that is running, in the configured order of preference. */
export async function deliver(deps: NotifyDeps, userId: string, msg: Outbound): Promise<string> {
  const rank = (c: string) => { const i = deps.cfg.channelPreference.indexOf(c); return i === -1 ? 99 : i; };
  const routes = addressesFor(userId).filter((a) => deps.adapters[a.channel]?.push).sort((a, b) => rank(a.channel) - rank(b.channel));
  if (!routes.length) throw new Error('這位同仁還沒有綁定任何已啟用的管道');
  let last: unknown;
  for (const r of routes) {
    try { await deps.adapters[r.channel]!.push!(r.address, msg); return r.channel; } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Send everything that has been approved. */
export async function flush(deps: NotifyDeps): Promise<{sent: number; failed: number}> {
  let sent = 0; let failed = 0;
  for (const d of allDrafts('approved')) {
    const at = new Date().toISOString();
    try {
      const via = await deliver(deps, d.to, {subject: d.subject, text: d.text});
      patchDraft(d.id, {status: 'sent', sentAt: at, sentVia: via});
      remember(d.to, {role: 'assistant', text: d.text, at, channel: via}); // so the person can reply "what about cinema 09?" and Fina knows the context
      audit({at, user: 'fina', role: 'system', tool: `${via}:outbound`, args: {id: d.id, kind: d.kind, to: d.to, approvedBy: d.decidedBy ?? 'policy'}, ok: true});
      sent++;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      patchDraft(d.id, {status: 'failed', error});
      audit({at, user: 'fina', role: 'system', tool: 'outbound', args: {id: d.id, kind: d.kind, to: d.to}, ok: false, error});
      deps.log?.(`[outbox] ${d.id} to ${d.to} failed: ${error}`);
      failed++;
    }
  }
  return {sent, failed};
}

/** Tell each approver what is waiting, with the full text, so they can approve by replying. */
export async function requestApproval(deps: NotifyDeps, drafts: Draft[]): Promise<void> {
  const pending = drafts.filter((d) => d.status === 'pending');
  if (!pending.length) return;
  const name = (id: string) => deps.org.users.find((u) => u.id === id)?.name ?? id;
  const byText = new Map<string, Draft[]>();
  for (const d of pending) byText.set(d.text, [...(byText.get(d.text) ?? []), d]);
  const text = [`有 ${pending.length} 則訊息等你核准後才會送出：`, ...[...byText].map(([body, ds]) => `\n▍${ds.map((d) => `${d.id} 給 ${name(d.to)}`).join('、')}\n${body}`), '', '回覆「全部核准」就會送出；也可以告訴我只核准或取消哪幾則。沒有核准的不會送出。'].join('\n');
  for (const u of deps.org.users.filter((x) => deps.cfg.approverRoles.includes(x.role))) {
    try {
      const via = await deliver(deps, u.id, {subject: `待核准：${pending.length} 則月結訊息`, text});
      remember(u.id, {role: 'assistant', text, at: new Date().toISOString(), channel: via});
    } catch (e) { deps.log?.(`[outbox] could not reach approver ${u.id}: ${e instanceof Error ? e.message : e}. Use: npm run admin -- outbox`); }
  }
}

/** Called every minute by the gateway: draft the day's messages once the configured time has passed on a working day, then send what is approved. */
export async function tick(deps: NotifyDeps, now = new Date()): Promise<{created: number; sent: number; failed: number}> {
  const {day, hhmm} = taipei(now);
  let created = 0;
  if (isWorkday(day, deps.org) && hhmm >= deps.cfg.daily.time && lastDailyRun() !== day) {
    const drafts = generate(deps.org, deps.cal, deps.cfg, day, now.toISOString());
    setLastDailyRun(day);
    created = drafts.length;
    if (created) deps.log?.(`[outbox] drafted ${created} message(s) for ${day}: ${drafts.filter((d) => d.status === 'pending').length} awaiting approval`);
    await requestApproval(deps, drafts);
  }
  return {created, ...(await flush(deps))};
}
