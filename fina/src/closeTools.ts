import {z} from 'zod';
import {canOpenPeriod, canSeeReview, canUpdate, visibleCinemas} from './auth.js';
import {todayISO} from './calendar.js';
import {delays, dueDate, matrix, newPeriod, review, updateStep} from './close.js';
import {dailyBrief, dailyText, matrixText, reviewText} from './report.js';
import {audit, loadPeriod, savePeriod} from './store.js';
import type {CloseCalendar, Org, Period, User} from './types.js';

export interface ToolResult { text: string; data?: unknown; isError?: boolean }
export interface FinaTool {
  name: string; title: string; description: string; write: boolean;
  /** zod raw shape; empty object for no arguments */
  input: z.ZodRawShape;
  run: (args: any) => ToolResult | Promise<ToolResult>;
}
export interface ToolCtx { org: Org; cal: CloseCalendar; user: User; channel?: string }

const PERIOD = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('結帳期間，格式 YYYY-MM，例如 2026-11');
const AS_OF = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('以哪一天為準計算燈號（YYYY-MM-DD）；省略則為今天（台北時間）');

function need(period: string): Period {
  const p = loadPeriod(period);
  if (!p) throw new Error(`尚未開立 ${period} 的結帳期間。請財務長或總部會計先開立。`);
  return p;
}

/**
 * The close-tracking tools for one identified user. The same definitions back the MCP server and the
 * LINE/email agent, so permissions and audit behave identically on every channel.
 */
export function buildCloseTools({org, cal, user, channel = 'mcp'}: ToolCtx): FinaTool[] {
  const scope = () => visibleCinemas(user);
  const wrap = (name: string, write: boolean, body: (a: any) => ToolResult) => (args: any): ToolResult => {
    try {
      const res = body(args);
      if (write) audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: true, result: res.text.slice(0, 300)});
      return res;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: false, error: msg});
      return {text: msg, isError: true};
    }
  };
  const t = (name: string, title: string, description: string, write: boolean, input: z.ZodRawShape, body: (a: any) => ToolResult): FinaTool => ({name, title, description, write, input, run: wrap(name, write, body)});

  return [
    t('whoami', '目前使用者', '回傳目前對話者的身分、角色與可查看的影城範圍。回答權限相關問題前先呼叫。', false, {}, () => ({text: `${user.name}（${user.id}）｜角色 ${user.role}｜可查看：${scope()?.join('、') ?? '全部影城'}`})),
    t('close_get_calendar', '結帳日曆', '取得結帳日曆：D-3 到 D+5 每個步驟的名稱、負責角色、上游依賴，以及該期間換算後的實際到期日。', false, {period: PERIOD}, ({period}) => {
      const p = need(period);
      const rows = cal.steps.map((s) => ({id: s.id, day: s.offset === 0 ? 'D0' : s.offset > 0 ? `D+${s.offset}` : `D${s.offset}`, due: dueDate(p, s, org), name: s.name, ownerRole: s.ownerRole, dependsOn: s.dependsOn}));
      return {text: `${period} 結帳日曆（D0=${p.d0}）\n${rows.map((r) => `${r.day}｜${r.due}｜${r.id} ${r.name}｜${r.ownerRole}${r.dependsOn.length ? `｜上游 ${r.dependsOn.join('、')}` : ''}`).join('\n')}`, data: rows};
    }),
    t('close_get_matrix', '月結進度矩陣', '各影城 × 各結帳步驟的紅黃綠燈。綠=已完成、黃=延誤 1 個工作天、紅=延誤 2 個工作天以上、灰=尚未到期。影城會計只會看到自己負責的影城。', false, {period: PERIOD, as_of: AS_OF}, ({period, as_of}) => {
      const p = need(period); const asOf = as_of ?? todayISO();
      return {text: matrixText(p, org, cal, asOf, scope()), data: {cells: matrix(p, org, cal, asOf, scope())}};
    }),
    t('close_list_delays', '延誤清單', '列出已過期限但尚未完成的步驟，依延誤天數排序。notifyManager=true 代表延誤 2 個工作天以上，應通知主管。', false, {period: PERIOD, as_of: AS_OF}, ({period, as_of}) => {
      const p = need(period); const d = delays(p, org, cal, as_of ?? todayISO(), scope());
      return {text: d.length ? d.map((x) => `${x.light === 'red' ? '🔴' : '🟡'} ${x.cinemaName}｜${x.stepId} ${x.stepName}｜到期 ${x.due}｜延誤 ${x.daysLate} 天｜負責 ${x.ownerRole}`).join('\n') : '目前沒有延誤項目。', data: d};
    }),
    t('close_daily_brief', '每日追蹤摘要', '今天的月結追蹤重點：燈號統計、紅燈與黃燈項目、今明到期未完成的步驟、需通知主管的清單。用來草擬每日追蹤訊息。', false, {period: PERIOD, as_of: AS_OF}, ({period, as_of}) => {
      const p = need(period); const asOf = as_of ?? todayISO(); const sc = scope();
      return {text: sc ? matrixText(p, org, cal, asOf, sc) : dailyText(p, org, cal, asOf), data: dailyBrief(p, org, cal, asOf, sc)};
    }),
    t('close_review', '月結覆盤', '關帳後的覆盤資料：計畫差異、可縮短環節、人力負荷、最慢的影城。僅財務長、總部會計與高階主管可用。', false, {period: PERIOD, as_of: AS_OF}, ({period, as_of}) => {
      if (!canSeeReview(user)) throw new Error('覆盤報告僅提供財務長、總部會計與高階主管。');
      const p = need(period); const asOf = as_of ?? todayISO();
      return {text: reviewText(p, org, cal, asOf), data: review(p, org, cal, asOf)};
    }),
    t('close_update_step', '回報步驟進度', '回報某影城某結帳步驟的進度。只更新 Fina 的進度追蹤，不會寫入 ERP。影城會計只能回報自己的影城；高階主管不可更新。每次更新都會留下稽核紀錄。', true, {
      period: PERIOD,
      cinema_id: z.string().describe('影城代號，例如 C03'),
      step_id: z.string().describe('步驟代號，例如 S5'),
      status: z.enum(['not_started', 'in_progress', 'blocked', 'done']),
      note: z.string().max(300).optional().describe('補充說明，例如延誤原因'),
      done_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('實際完成日（補登用）；省略則為今天'),
    }, (a) => {
      if (!canUpdate(user, a.cinema_id)) throw new Error(`${user.name} 沒有更新 ${a.cinema_id} 進度的權限。`);
      const p = need(a.period);
      const r = updateStep(p, cal, a.cinema_id, a.step_id, a.status, user.id, new Date().toISOString(), todayISO(), a.note, a.done_on);
      savePeriod(p);
      return {text: `已更新 ${a.cinema_id} ${a.step_id}：${r.before.status} → ${r.after.status}${r.after.doneOn ? `（完成日 ${r.after.doneOn}）` : ''}${r.warnings.length ? `\n⚠️ ${r.warnings.join('；')}` : ''}`, data: r};
    }),
    t('close_open_period', '開立結帳期間', '為某個月份建立結帳追蹤表（所有影城 × 所有步驟，初始為未開始）。僅財務長與總部會計可用。D0 預設為當月最後一個工作天。', true, {period: PERIOD, d0: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('自訂 D0（YYYY-MM-DD）')}, (a) => {
      if (!canOpenPeriod(user)) throw new Error('只有財務長與總部會計可以開立結帳期間。');
      if (loadPeriod(a.period)) throw new Error(`${a.period} 已經開立，不可重複開立。`);
      const p = newPeriod(a.period, org, cal, user.id, new Date().toISOString(), a.d0);
      savePeriod(p);
      return {text: `已開立 ${a.period} 結帳期間：D0=${p.d0}，${org.cinemas.length} 家影城 × ${cal.steps.length} 個步驟。`};
    }),
  ];
}
