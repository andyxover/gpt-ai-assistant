import {z} from 'zod';
import {type Skill, type ToolResult, tool} from '../skills.js';
import {loadNotifyConfig} from '../store.js';
import {allDrafts, decide} from './outbox.js';

/** Tools for reviewing Tina's outgoing drafts. Only people in an approver role get them at all. */
export const buildOutboxTools: Skill = (ctx) => {
  const {org, user} = ctx;
  let approvers: string[];
  try { approvers = loadNotifyConfig().approverRoles; } catch { return []; }
  if (!approvers.includes(user.role)) return [];
  const name = (id: string) => org.users.find((u) => u.id === id)?.name ?? id;
  return [
    tool(ctx, 'outbox_list', 'Messages awaiting approval', 'Lists the messages Tina has drafted that will not be sent until approved, with recipient and full text.', false, {}, () => {
      const p = allDrafts('pending');
      return {text: p.length ? p.map((d) => `${d.id} | ${d.kind} | to ${name(d.to)} | ${d.subject}\n${d.text}`).join('\n\n———\n\n') : 'No messages are awaiting approval.', data: p.map(({text: _t, ...rest}) => rest)};
    }),
    tool(ctx, 'outbox_decide', 'Approve or cancel messages', 'Approves or cancels messages awaiting approval. Approved messages are sent to their recipients within about a minute; cancelled ones are never sent. Call this only when the person you are talking to has clearly said to approve or cancel.', true,
      {ids: z.array(z.string()).min(1).max(50).describe('Message ids, e.g. ["M002","M003"]; use ["all"] for every pending message'), decision: z.enum(['approve', 'cancel'])},
      (a: {ids: string[]; decision: 'approve' | 'cancel'}): ToolResult => {
        const r = decide(a.ids.some((i) => i.toLowerCase() === 'all') ? 'all' : a.ids, a.decision, user.id, new Date().toISOString());
        const verb = a.decision === 'approve' ? 'Approved' : 'Cancelled';
        return {text: `${r.changed.length ? `${verb} ${r.changed.map((d) => `${d.id} (to ${name(d.to)})`).join(', ')}${a.decision === 'approve' ? '; sending within about a minute.' : '.'}` : 'No message was changed.'}${r.skipped.length ? `\nSkipped (not found or already handled): ${r.skipped.join(', ')}` : ''}`, isError: !r.changed.length};
      }),
  ];
};
