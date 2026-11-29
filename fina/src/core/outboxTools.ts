import {z} from 'zod';
import type {FinaTool, ToolCtx, ToolResult} from '../closeTools.js';
import {audit, loadNotifyConfig} from '../store.js';
import {allDrafts, decide} from './outbox.js';

const KIND = {daily: '每日追蹤', red_alert: '紅燈通知'} as const;

/** Tools for reviewing Fina's outgoing drafts. Only people in an approver role get them at all. */
export function buildOutboxTools({org, user, channel = 'mcp'}: ToolCtx): FinaTool[] {
  let approvers: string[];
  try { approvers = loadNotifyConfig().approverRoles; } catch { return []; }
  if (!approvers.includes(user.role)) return [];
  const name = (id: string) => org.users.find((u) => u.id === id)?.name ?? id;
  const log = (tool: string, args: unknown, res: ToolResult) => audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${tool}`, args, ok: !res.isError, result: res.text.slice(0, 300)});
  return [
    {name: 'outbox_list', title: '待核准的訊息', write: false, input: {}, description: '列出 Fina 草擬好、等待核准才會送出的訊息（每日追蹤、紅燈通知），含收件人與全文。',
      run: () => {
        const p = allDrafts('pending');
        return {text: p.length ? p.map((d) => `${d.id}｜${KIND[d.kind]}｜給 ${name(d.to)}｜${d.subject}\n${d.text}`).join('\n\n———\n\n') : '目前沒有待核准的訊息。', data: p.map(({text: _t, ...rest}) => rest)};
      }},
    {name: 'outbox_decide', title: '核准或取消訊息', write: true, description: '核准或取消待送出的訊息。核准後約一分鐘內由 Fina 送給收件人；取消的不會送出。只在對話者本人明確表示核准或取消時才呼叫。',
      input: {ids: z.array(z.string()).min(1).max(50).describe('訊息編號，例如 ["M002","M003"]；全部待核准的訊息用 ["all"]'), decision: z.enum(['approve', 'cancel'])},
      run: (a: {ids: string[]; decision: 'approve' | 'cancel'}) => {
        const r = decide(a.ids.some((i) => i.toLowerCase() === 'all') ? 'all' : a.ids, a.decision, user.id, new Date().toISOString());
        const verb = a.decision === 'approve' ? '已核准' : '已取消';
        const res: ToolResult = {text: `${r.changed.length ? `${verb} ${r.changed.map((d) => `${d.id}（給 ${name(d.to)}）`).join('、')}${a.decision === 'approve' ? '，約一分鐘內送出。' : '。'}` : '沒有任何訊息被變更。'}${r.skipped.length ? `\n略過（不存在或已處理）：${r.skipped.join('、')}` : ''}`, isError: !r.changed.length};
        log('outbox_decide', a, res);
        return res;
      }},
  ];
}
