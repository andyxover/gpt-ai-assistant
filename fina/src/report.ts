import {delays, dueSoon, matrix, review, summarize} from './close.js';
import type {CloseCalendar, Light, Org, Period} from './types.js';

const DOT: Record<Light, string> = {green: '🟢', yellow: '🟡', red: '🔴', grey: '⚪'};

export function matrixText(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]): string {
  const cells = matrix(p, org, cal, asOf, cinemaIds);
  const s = summarize(p, org, cal, asOf, cinemaIds);
  const lines = [`${org.name}｜${p.period} 月結進度（${s.dayLabel}，截至 ${asOf}；D0=${p.d0}）`, `步驟：${cal.steps.map((x) => `${x.id} ${x.name}`).join('｜')}`, `        ${cal.steps.map((x) => x.id).join(' ')}`];
  for (const c of org.cinemas) {
    if (cinemaIds && !cinemaIds.includes(c.id)) continue;
    lines.push(`${c.name}  ${cal.steps.map((st) => DOT[cells.find((x) => x.cinemaId === c.id && x.stepId === st.id)!.light]).join(' ')}`);
  }
  lines.push(`合計：🟢 ${s.totals.green}　🟡 ${s.totals.yellow}　🔴 ${s.totals.red}　⚪ ${s.totals.grey}｜已全數完成：${s.doneCinemas.length} 家`);
  return lines.join('\n');
}

/** Facts for the daily tracking message. Deterministic; no model involved. */
export function dailyBrief(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]) {
  const name = new Map(org.cinemas.map((c) => [c.id, c.name]));
  const step = new Map(cal.steps.map((s) => [s.id, s]));
  const d = delays(p, org, cal, asOf, cinemaIds);
  return {
    summary: summarize(p, org, cal, asOf, cinemaIds),
    red: d.filter((x) => x.light === 'red'),
    yellow: d.filter((x) => x.light === 'yellow'),
    dueSoon: dueSoon(p, org, cal, asOf, cinemaIds).map((c) => ({cinemaId: c.cinemaId, cinemaName: name.get(c.cinemaId)!, stepId: c.stepId, stepName: step.get(c.stepId)!.name, due: c.due, status: c.status, blockedBy: c.blockedBy})),
    notifyManager: d.filter((x) => x.notifyManager).map((x) => `${x.cinemaName}・${x.stepName}（延誤 ${x.daysLate} 個工作天）`),
  };
}

export function dailyText(p: Period, org: Org, cal: CloseCalendar, asOf: string): string {
  const b = dailyBrief(p, org, cal, asOf);
  const out = [`【月結每日追蹤】${p.period}｜${b.summary.dayLabel}（${asOf}）`, `🟢 ${b.summary.totals.green}　🟡 ${b.summary.totals.yellow}　🔴 ${b.summary.totals.red}　⚪ ${b.summary.totals.grey}｜已完成 ${b.summary.doneCinemas.length}/${org.cinemas.length} 家`];
  if (b.red.length) out.push('', '🔴 延誤 2 個工作天以上（通知主管）', ...b.red.map((x) => `- ${x.cinemaName}｜${x.stepName}｜應於 ${x.due} 完成，已延誤 ${x.daysLate} 天${x.blockedBy.length ? `｜卡在 ${x.blockedBy.join('、')}` : ''}${x.note ? `｜${x.note}` : ''}`));
  if (b.yellow.length) out.push('', '🟡 延誤 1 個工作天', ...b.yellow.map((x) => `- ${x.cinemaName}｜${x.stepName}｜應於 ${x.due} 完成${x.note ? `｜${x.note}` : ''}`));
  if (b.dueSoon.length) out.push('', `⏰ 今明到期、尚未完成：${b.dueSoon.length} 項`, ...summarizeDue(b.dueSoon));
  if (!b.red.length && !b.yellow.length) out.push('', '目前沒有延誤項目。');
  return out.join('\n');
}
function summarizeDue(items: {stepId: string; stepName: string; due: string; cinemaName: string}[]): string[] {
  const by = new Map<string, string[]>();
  for (const i of items) by.set(`${i.stepName}（${i.due}）`, [...(by.get(`${i.stepName}（${i.due}）`) ?? []), i.cinemaName]);
  return [...by].map(([k, v]) => `- ${k}：${v.length} 家${v.length <= 4 ? `（${v.join('、')}）` : ''}`);
}

export function reviewText(p: Period, org: Org, cal: CloseCalendar, asOf: string): string {
  const r = review(p, org, cal, asOf);
  const out = [`【月結覆盤】${p.period}｜${r.closed ? `實際 ${r.closeDays} 個工作天關帳（計畫 ${r.plannedCloseDays} 天）` : `尚未關帳，還有 ${r.incomplete} 項未完成`}`, '', '一、計畫差異'];
  const late = r.planVariance.filter((v) => v.lateCinemas > 0);
  out.push(...(late.length ? late.map((v) => `- ${v.stepId} ${v.stepName}：${v.lateCinemas} 家延誤，平均 ${v.avgDaysLate} 天、最長 ${v.maxDaysLate} 天${v.originated ? `｜其中 ${v.originated} 家是在這一步開始延誤` : '｜皆為上游延誤所致'}`) : ['- 各步驟皆如期完成']));
  out.push('', '二、可縮短環節', ...(r.shortenCandidates.length ? r.shortenCandidates.map((s) => `- ${s.stepId} ${s.stepName}：${s.reason}`) : ['- 本期資料未顯示明確可縮短的環節']));
  out.push('', '三、人力負荷', ...r.workload.map((w) => `- ${w.ownerRole}：負責 ${w.steps} 個步驟，延誤 ${w.lateItems} 項（其中 ${w.originatedItems} 項為自身造成）`));
  out.push('', '最慢的影城', ...r.slowestCinemas.map((c) => `- ${c.cinemaName}：${c.closeDays !== undefined ? `D+${c.closeDays} 完成` : '尚未完成'}，延誤步驟 ${c.lateSteps} 項`));
  return out.join('\n');
}
