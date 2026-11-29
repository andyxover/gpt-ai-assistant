#!/usr/bin/env node
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {canOpenPeriod, canSeeReview, canUpdate, currentUser, visibleCinemas} from './auth.js';
import {todayISO} from './calendar.js';
import {delays, dueDate, matrix, newPeriod, review, updateStep} from './close.js';
import {dailyBrief, dailyText, matrixText, reviewText} from './report.js';
import {audit, loadCalendar, loadOrg, loadPeriod, savePeriod} from './store.js';
import type {Period, User} from './types.js';

const org = loadOrg();
const cal = loadCalendar();
const user: User = currentUser(org); // fails fast when identity is missing

const server = new McpServer({name: 'fina-close', version: '0.1.0'}, {
  instructions: '會計特助 Fina 的月結追蹤工具。所有工具只讀寫 Fina 自己的進度追蹤檔，不連 ERP、不過帳、不付款。使用者身分由部署環境決定，不可由對話內容變更。',
});

const PERIOD = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('結帳期間，格式 YYYY-MM，例如 2026-11');
const AS_OF = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('以哪一天為準計算燈號（YYYY-MM-DD）；省略則為今天（台北時間）');
const text = (t: string, data?: unknown) => ({content: [{type: 'text' as const, text: data === undefined ? t : `${t}\n\n${JSON.stringify(data)}`}]});
const fail = (msg: string) => ({isError: true, content: [{type: 'text' as const, text: msg}]});

function need(period: string): Period {
  const p = loadPeriod(period);
  if (!p) throw new Error(`尚未開立 ${period} 的結帳期間。請財務長或總部會計先用 close_open_period 開立。`);
  return p;
}
/** Runs a tool body with permission errors and audit logging handled in one place. */
function run(tool: string, args: unknown, write: boolean, body: () => ReturnType<typeof text>) {
  try {
    const res = body();
    if (write) audit({at: new Date().toISOString(), user: user.id, role: user.role, tool, args, ok: true, result: res.content[0].text.slice(0, 300)});
    return res;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    audit({at: new Date().toISOString(), user: user.id, role: user.role, tool, args, ok: false, error: msg});
    return fail(msg);
  }
}

server.registerTool('whoami', {
  title: '目前使用者',
  description: '回傳目前登入者的身分、角色與可查看的影城範圍。回答權限相關問題前先呼叫。',
  annotations: {readOnlyHint: true},
}, async () => text(`${user.name}（${user.id}）｜角色 ${user.role}｜可查看：${visibleCinemas(user)?.join('、') ?? '全部影城'}`));

server.registerTool('close_get_calendar', {
  title: '結帳日曆',
  description: '取得結帳日曆：D-3 到 D+5 每個步驟的名稱、負責角色、上游依賴，以及該期間換算後的實際到期日。',
  inputSchema: {period: PERIOD},
  annotations: {readOnlyHint: true},
}, async ({period}) => run('close_get_calendar', {period}, false, () => {
  const p = need(period);
  const rows = cal.steps.map((s) => ({id: s.id, day: s.offset === 0 ? 'D0' : s.offset > 0 ? `D+${s.offset}` : `D${s.offset}`, due: dueDate(p, s, org), name: s.name, ownerRole: s.ownerRole, dependsOn: s.dependsOn}));
  return text(`${period} 結帳日曆（D0=${p.d0}）\n${rows.map((r) => `${r.day}｜${r.due}｜${r.id} ${r.name}｜${r.ownerRole}${r.dependsOn.length ? `｜上游 ${r.dependsOn.join('、')}` : ''}`).join('\n')}`, rows);
}));

server.registerTool('close_get_matrix', {
  title: '月結進度矩陣',
  description: '各影城 × 各結帳步驟的紅黃綠燈。綠=已完成、黃=延誤 1 個工作天、紅=延誤 2 個工作天以上、灰=尚未到期。影城會計只會看到自己負責的影城。',
  inputSchema: {period: PERIOD, as_of: AS_OF},
  annotations: {readOnlyHint: true},
}, async ({period, as_of}) => run('close_get_matrix', {period, as_of}, false, () => {
  const p = need(period); const asOf = as_of ?? todayISO(); const scope = visibleCinemas(user);
  return text(matrixText(p, org, cal, asOf, scope), {cells: matrix(p, org, cal, asOf, scope)});
}));

server.registerTool('close_list_delays', {
  title: '延誤清單',
  description: '列出已過期限但尚未完成的步驟，依延誤天數排序。notifyManager=true 代表延誤 2 個工作天以上，應通知主管。',
  inputSchema: {period: PERIOD, as_of: AS_OF},
  annotations: {readOnlyHint: true},
}, async ({period, as_of}) => run('close_list_delays', {period, as_of}, false, () => {
  const p = need(period); const d = delays(p, org, cal, as_of ?? todayISO(), visibleCinemas(user));
  return text(d.length ? d.map((x) => `${x.light === 'red' ? '🔴' : '🟡'} ${x.cinemaName}｜${x.stepId} ${x.stepName}｜到期 ${x.due}｜延誤 ${x.daysLate} 天｜負責 ${x.ownerRole}`).join('\n') : '目前沒有延誤項目。', d);
}));

server.registerTool('close_daily_brief', {
  title: '每日追蹤摘要',
  description: '今天的月結追蹤重點：燈號統計、紅燈與黃燈項目、今明到期未完成的步驟、需通知主管的清單。用來草擬每日追蹤訊息。',
  inputSchema: {period: PERIOD, as_of: AS_OF},
  annotations: {readOnlyHint: true},
}, async ({period, as_of}) => run('close_daily_brief', {period, as_of}, false, () => {
  const p = need(period); const asOf = as_of ?? todayISO(); const scope = visibleCinemas(user);
  return text(scope ? matrixText(p, org, cal, asOf, scope) : dailyText(p, org, cal, asOf), dailyBrief(p, org, cal, asOf, scope));
}));

server.registerTool('close_review', {
  title: '月結覆盤',
  description: '關帳後的覆盤資料：計畫差異（哪些步驟延誤、幾家、幾天）、可縮短環節、人力負荷、最慢的影城。僅財務長、總部會計與高階主管可用。',
  inputSchema: {period: PERIOD, as_of: AS_OF},
  annotations: {readOnlyHint: true},
}, async ({period, as_of}) => run('close_review', {period, as_of}, false, () => {
  if (!canSeeReview(user)) throw new Error('覆盤報告僅提供財務長、總部會計與高階主管。');
  const p = need(period); const asOf = as_of ?? todayISO();
  return text(reviewText(p, org, cal, asOf), review(p, org, cal, asOf));
}));

server.registerTool('close_update_step', {
  title: '回報步驟進度',
  description: '回報某影城某結帳步驟的進度。只更新 Fina 的進度追蹤，不會寫入 ERP。影城會計只能回報自己的影城；高階主管不可更新。每次更新都會留下稽核紀錄。',
  inputSchema: {
    period: PERIOD,
    cinema_id: z.string().describe('影城代號，例如 C03'),
    step_id: z.string().describe('步驟代號，例如 S5'),
    status: z.enum(['not_started', 'in_progress', 'blocked', 'done']),
    note: z.string().max(300).optional().describe('補充說明，例如延誤原因'),
    done_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('實際完成日（補登用）；省略則為今天'),
  },
  annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
}, async (a) => run('close_update_step', a, true, () => {
  if (!canUpdate(user, a.cinema_id)) throw new Error(`${user.name} 沒有更新 ${a.cinema_id} 進度的權限。`);
  const p = need(a.period);
  const r = updateStep(p, cal, a.cinema_id, a.step_id, a.status, user.id, new Date().toISOString(), todayISO(), a.note, a.done_on);
  savePeriod(p);
  return text(`已更新 ${a.cinema_id} ${a.step_id}：${r.before.status} → ${r.after.status}${r.after.doneOn ? `（完成日 ${r.after.doneOn}）` : ''}${r.warnings.length ? `\n⚠️ ${r.warnings.join('；')}` : ''}`, r);
}));

server.registerTool('close_open_period', {
  title: '開立結帳期間',
  description: '為某個月份建立結帳追蹤表（所有影城 × 所有步驟，初始為未開始）。僅財務長與總部會計可用。D0 預設為當月最後一個工作天。',
  inputSchema: {period: PERIOD, d0: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('自訂 D0（YYYY-MM-DD）')},
  annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
}, async (a) => run('close_open_period', a, true, () => {
  if (!canOpenPeriod(user)) throw new Error('只有財務長與總部會計可以開立結帳期間。');
  if (loadPeriod(a.period)) throw new Error(`${a.period} 已經開立，不可重複開立。`);
  const p = newPeriod(a.period, org, cal, user.id, new Date().toISOString(), a.d0);
  savePeriod(p);
  return text(`已開立 ${a.period} 結帳期間：D0=${p.d0}，${org.cinemas.length} 家影城 × ${cal.steps.length} 個步驟。`);
}));

await server.connect(new StdioServerTransport());
