import {z} from 'zod';
import type {TinaTool, ToolCtx, ToolResult} from '../skills.js';
import {audit} from '../store.js';
import {type Action, type Via, findAction, pendingFor, propose, setAction} from './actions.js';

/**
 * The one confirmation rule for everything Tina can change, wherever the change lands (the portal, Google):
 *   a change never runs when the model asks for it. It is written down as a numbered pending action, the reply
 *   ends with a line written by code showing exactly what is waiting, and it runs only when the same person
 *   confirms it in a LATER message, within 15 minutes, once.
 * Each system registers how its own actions are carried out; nothing here knows what a portal or a calendar is.
 */
export interface TurnCtx extends ToolCtx { /** identifies the one message being answered */ turnId: string }
/** Carries out one kind of confirmed action. Returns undefined for an action that is not its own. */
export type Executor = (a: Action) => Promise<ToolResult | undefined>;
export interface Pending {
  /** changes prepared during this message */
  proposed: Action[];
  /** register something that carries out confirmed actions for one system; several may share a system */
  on(via: Via, run: Executor): void;
  /** write a change down instead of making it; the result tells the model to read it back and ask */
  propose(via: Via, tool: string, args: Record<string, unknown>): ToolResult;
  /** confirm_action and cancel_action, or nothing when no system that can change anything is connected */
  tools(): TinaTool[];
  /** one line for the system prompt about what is waiting */
  note(): string;
}

export const compact = (v: unknown, max = 600): string => { const s = JSON.stringify(v); return s.length > max ? `${s.slice(0, max)}…` : s; };
export const clock = (ms: number): string => new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false}).format(new Date(ms));

/** Appended to Tina's reply by code, so the principal always sees exactly what is waiting, whatever the model wrote. */
export function pendingFooter(actions: Action[]): string {
  if (!actions.length) return '';
  return `\n\n— Waiting for your confirmation · 等待您確認 —\n${actions.map((a) => `${a.id}: ${a.tool} ${compact(a.args)}`).join('\n')}\nNothing has been changed yet. Reply yes to go ahead or no to cancel; this lapses at ${clock(Math.min(...actions.map((a) => a.expiresAt)))}.\n尚未變更任何資料。回覆「好」即執行，回覆「取消」則作廢。`;
}

export function createPending(ctx: TurnCtx, now: () => number = Date.now): Pending {
  const {user, channel = 'local'} = ctx;
  const proposed: Action[] = [];
  // Staff who connected their own portal account confirm their own changes; the wording follows who is asking.
  const who = user.role === 'principal' ? 'the principal' : 'the person you are talking to';
  const executors = new Map<Via, Executor[]>();
  const log = (tool: string, args: unknown, ok: boolean, detail: string) => audit({at: new Date(now()).toISOString(), user: user.id, role: user.role, tool: `${channel}:${tool}`, args, ok, ...(ok ? {result: detail.slice(0, 300)} : {error: detail.slice(0, 300)})});
  const refuse = (tool: string, id: string, why: string): ToolResult => { log(tool, {action: id}, false, why); return {text: why, isError: true}; };
  /** An action this person may still decide on, or the reason they may not. */
  const mine = (what: string, id: string): Action | ToolResult => {
    const a = findAction(id, now());
    const tool = `${a?.via ?? 'portal'}:${what}`;
    if (!a || a.userId !== user.id) return refuse(tool, id, `There is no pending action ${id} for this person.`);
    if (a.status === 'expired') return refuse(tool, id, `Action ${a.id} lapsed without confirmation, so nothing was changed. If it is still wanted, prepare it again.`);
    if (a.status !== 'pending') return refuse(tool, id, `Action ${a.id} is already ${a.status}; nothing more was done.`);
    return a;
  };

  return {
    proposed,
    on: (v, run) => { executors.set(v, [...(executors.get(v) ?? []), run]); },
    propose: (v, tool, args) => {
      const a = propose({via: v, userId: user.id, role: user.role, tool, args, turnId: ctx.turnId}, now());
      proposed.push(a);
      return {text: `NOT DONE YET. This was saved as pending action ${a.id}: ${tool} ${compact(a.args, 2000)}.\nNow tell ${who} exactly what would be changed, in plain words with every detail above, and ask for a clear yes. Do not say or imply it has been done. When they confirm in their next message, call confirm_action with id "${a.id}"; if they decline, call cancel_action. It lapses at ${clock(a.expiresAt)} Taipei time.`};
    },
    tools: () => (executors.size ? [{
      name: 'confirm_action', title: 'Carry out a confirmed change', write: true, input: {id: z.string().describe('the action number, e.g. A003')},
      description: `Carries out a pending change. Use it only when ${who}, in a message after the one where the action was prepared, has clearly said yes to that specific action. It is refused in the same message in which the action was prepared.`,
      run: async ({id}: {id: string}): Promise<ToolResult> => {
        const a = mine('confirm_refused', id);
        if (!('status' in a)) return a;
        if (a.turnId === ctx.turnId) return refuse(`${a.via}:confirm_refused`, a.id, `Action ${a.id} was prepared during this same message, so it cannot be carried out yet. Read it back to ${who} and wait for their reply.`);
        const runners = executors.get(a.via);
        if (!runners) return refuse(`${a.via}:confirm_refused`, a.id, `Action ${a.id} cannot be carried out right now because Tina is not connected to ${a.via === 'google' ? 'Google' : 'the portal'}. Nothing was changed.`);
        setAction(a.id, {status: 'running', decidedAt: now()}); // marked first, so it can never run twice
        log(`${a.via}:confirmed`, {action: a.id, tool: a.tool, args: a.args}, true, user.role === 'principal' ? 'confirmed by the principal' : 'confirmed by the person who prepared it');
        let r: ToolResult | undefined;
        try { for (const run of runners) if ((r = await run(a))) break; } catch (e) { r = {text: e instanceof Error ? e.message : String(e), isError: true}; }
        r ??= {text: `Tina does not know how to carry out "${a.tool}".`, isError: true};
        setAction(a.id, {status: r.isError ? 'failed' : 'done', note: r.isError ? r.text.slice(0, 300) : undefined});
        return r.isError ? {text: `Action ${a.id} did not go through. Tell ${who} it may not have been applied and should be checked before trying again.\n${r.text}`, isError: true} : {text: `Action ${a.id} was carried out.\n${r.text}`};
      },
    }, {
      name: 'cancel_action', title: 'Cancel a pending change', write: true, input: {id: z.string().describe('the action number, e.g. A003')},
      description: `Cancels a pending change that ${who} declined or no longer wants. Nothing is changed anywhere.`,
      run: async ({id}: {id: string}): Promise<ToolResult> => {
        const a = mine('cancel_refused', id);
        if (!('status' in a)) return a;
        setAction(a.id, {status: 'cancelled', decidedAt: now()});
        log(`${a.via}:cancelled`, {action: a.id, tool: a.tool}, true, 'cancelled');
        return {text: `Action ${a.id} was cancelled. Nothing was changed.`};
      },
    }] : []),
    note: () => {
      if (!executors.size) return '';
      const waiting = pendingFor(user.id, now());
      return waiting.length ? `Pending actions awaiting ${user.role === 'principal' ? 'the principal\'s' : 'this person\'s'} yes: ${waiting.map((a) => `${a.id} ${a.tool} ${compact(a.args, 300)} (lapses ${clock(a.expiresAt)})`).join('; ')}.` : 'No change is waiting for confirmation.';
    },
  };
}
