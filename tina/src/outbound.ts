import {remember} from './core/conversations.js';
import {addressesFor} from './core/identity.js';
import {type Draft, addDraft, allDrafts, patchDraft} from './core/outbox.js';
import type {ChannelAdapter, Outbound} from './core/types.js';
import {type NotifyConfig, audit} from './store.js';
import type {Org} from './types.js';

export interface OutboundDeps { org: Org; cfg: NotifyConfig; adapters: Partial<Record<string, ChannelAdapter>>; log?: (s: string) => void }

/**
 * How a skill starts a message to someone: it becomes a draft. It is approved straight away when policy says
 * so (approval is `auto`, or the recipient is an approver themselves); otherwise it waits for an approver.
 * Returns undefined when a draft with the same `key` already exists, so callers can run repeatedly.
 */
export function draftMessage(org: Org, cfg: NotifyConfig, m: {key: string; kind: string; to: string; subject: string; text: string}, now = new Date().toISOString()): Draft | undefined {
  const to = org.users.find((u) => u.id === m.to);
  if (!to) throw new Error(`Unknown recipient: ${m.to}`);
  return addDraft({...m, status: cfg.approval === 'auto' || cfg.approverRoles.includes(to.role) ? 'approved' : 'pending'}, now);
}

/** Send to a person on the first linked channel that is running, in the configured order of preference. */
export async function deliver(deps: OutboundDeps, userId: string, msg: Outbound): Promise<string> {
  const rank = (c: string) => { const i = deps.cfg.channelPreference.indexOf(c); return i === -1 ? 99 : i; };
  const routes = addressesFor(userId).filter((a) => deps.adapters[a.channel]?.push).sort((a, b) => rank(a.channel) - rank(b.channel));
  if (!routes.length) throw new Error('this person has not linked any channel that is running');
  let last: unknown;
  for (const r of routes) {
    try { await deps.adapters[r.channel]!.push!(r.address, msg); return r.channel; } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Send everything that has been approved. */
export async function flush(deps: OutboundDeps): Promise<{sent: number; failed: number}> {
  let sent = 0; let failed = 0;
  for (const d of allDrafts('approved')) {
    const at = new Date().toISOString();
    try {
      const via = await deliver(deps, d.to, {subject: d.subject, text: d.text});
      patchDraft(d.id, {status: 'sent', sentAt: at, sentVia: via});
      remember(d.to, {role: 'assistant', text: d.text, at, channel: via}); // so the person can reply and Tina knows the context
      audit({at, user: 'tina', role: 'system', tool: `${via}:outbound`, args: {id: d.id, kind: d.kind, to: d.to, approvedBy: d.decidedBy ?? 'policy'}, ok: true});
      sent++;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      patchDraft(d.id, {status: 'failed', error});
      audit({at, user: 'tina', role: 'system', tool: 'outbound', args: {id: d.id, kind: d.kind, to: d.to}, ok: false, error});
      deps.log?.(`[outbox] ${d.id} to ${d.to} failed: ${error}`);
      failed++;
    }
  }
  return {sent, failed};
}

/** Tell each approver what is newly waiting, with the full text, so they can approve by replying. Each draft is announced once. */
export async function requestApproval(deps: OutboundDeps): Promise<number> {
  const pending = allDrafts('pending').filter((d) => !d.announced);
  if (!pending.length) return 0;
  const name = (id: string) => deps.org.users.find((u) => u.id === id)?.name ?? id;
  const text = [`${pending.length} message(s) are waiting for your approval before I send them:`, ...pending.map((d) => `\n▍${d.id} to ${name(d.to)} | ${d.subject}\n${d.text}`), '', 'Reply "approve all" to send them, or tell me which ones to approve or cancel. Nothing is sent without your approval.'].join('\n');
  let reached = 0;
  for (const u of deps.org.users.filter((x) => deps.cfg.approverRoles.includes(x.role))) {
    try {
      const via = await deliver(deps, u.id, {subject: `Awaiting approval: ${pending.length} message(s)`, text});
      remember(u.id, {role: 'assistant', text, at: new Date().toISOString(), channel: via});
      reached++;
    } catch (e) { deps.log?.(`[outbox] could not reach approver ${u.id}: ${e instanceof Error ? e.message : e}. Use: npm run admin -- outbox`); }
  }
  if (reached) for (const d of pending) patchDraft(d.id, {announced: true}); // if nobody could be reached, try again next tick
  return pending.length;
}

/** Called every minute by the gateway: ask approvers about new drafts, then send what is approved. */
export async function tick(deps: OutboundDeps): Promise<{announced: number; sent: number; failed: number}> {
  const announced = await requestApproval(deps);
  return {announced, ...(await flush(deps))};
}
