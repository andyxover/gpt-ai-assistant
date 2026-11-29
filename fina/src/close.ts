import {addWorkdays, lastWorkdayOfMonth, workdaysBetween} from './calendar.js';
import type {Cell, CloseCalendar, Light, Org, Period, StepDef, StepState, StepStatus} from './types.js';

export const YELLOW_AFTER = 1; // working days late
export const RED_AFTER = 2;

export function newPeriod(period: string, org: Org, cal: CloseCalendar, openedBy: string, now: string, d0?: string): Period {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(`期間格式須為 YYYY-MM：${period}`);
  const cells: Period['cells'] = {};
  for (const c of org.cinemas) {
    cells[c.id] = {};
    for (const s of cal.steps) cells[c.id][s.id] = {status: 'not_started'};
  }
  return {period, d0: d0 ?? lastWorkdayOfMonth(period, org), openedBy, openedAt: now, cells};
}

export const dueDate = (p: Period, step: StepDef, org: Org): string => addWorkdays(p.d0, step.offset, org);

export function lightFor(state: StepState, due: string, asOf: string, org: Org): {light: Light; daysLate: number} {
  if (state.status === 'done') {
    const late = state.doneOn ? workdaysBetween(due, state.doneOn, org) : 0;
    return {light: 'green', daysLate: late};
  }
  const late = workdaysBetween(due, asOf, org);
  if (late >= RED_AFTER) return {light: 'red', daysLate: late};
  if (late >= YELLOW_AFTER) return {light: 'yellow', daysLate: late};
  return {light: 'grey', daysLate: 0};
}

export function matrix(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]): Cell[] {
  const out: Cell[] = [];
  for (const c of org.cinemas) {
    if (cinemaIds && !cinemaIds.includes(c.id)) continue;
    for (const s of cal.steps) {
      const st = p.cells[c.id]?.[s.id] ?? {status: 'not_started' as StepStatus};
      const due = dueDate(p, s, org);
      const {light, daysLate} = lightFor(st, due, asOf, org);
      const blockedBy = st.status === 'done' ? [] : s.dependsOn.filter((d) => p.cells[c.id]?.[d]?.status !== 'done');
      out.push({cinemaId: c.id, stepId: s.id, due, status: st.status, light, daysLate, doneOn: st.doneOn, note: st.note, blockedBy});
    }
  }
  return out;
}

export interface Summary {
  period: string; d0: string; asOf: string; dayLabel: string;
  totals: Record<Light, number>; doneCinemas: string[]; redCinemas: string[]; yellowCinemas: string[];
  slowest?: {cinemaId: string; openSteps: number; worstDaysLate: number};
}
export function dayLabel(d0: string, asOf: string, org: Org): string {
  if (asOf === d0) return 'D0';
  if (asOf > d0) return `D+${workdaysBetween(d0, asOf, org)}`;
  return `D-${workdaysBetween(asOf, d0, org)}`;
}
export function summarize(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]): Summary {
  const cells = matrix(p, org, cal, asOf, cinemaIds);
  const totals: Record<Light, number> = {green: 0, yellow: 0, red: 0, grey: 0};
  const by = new Map<string, Cell[]>();
  for (const c of cells) { totals[c.light]++; by.set(c.cinemaId, [...(by.get(c.cinemaId) ?? []), c]); }
  const doneCinemas: string[] = []; const redCinemas: string[] = []; const yellowCinemas: string[] = [];
  let slowest: Summary['slowest'];
  for (const [id, cs] of by) {
    if (cs.every((c) => c.status === 'done')) doneCinemas.push(id);
    if (cs.some((c) => c.light === 'red')) redCinemas.push(id);
    else if (cs.some((c) => c.light === 'yellow')) yellowCinemas.push(id);
    const open = cs.filter((c) => c.status !== 'done');
    const worst = Math.max(0, ...open.map((c) => c.daysLate));
    if (open.length && (!slowest || worst > slowest.worstDaysLate || (worst === slowest.worstDaysLate && open.length > slowest.openSteps))) slowest = {cinemaId: id, openSteps: open.length, worstDaysLate: worst};
  }
  return {period: p.period, d0: p.d0, asOf, dayLabel: dayLabel(p.d0, asOf, org), totals, doneCinemas, redCinemas, yellowCinemas, slowest};
}

export interface Delay { cinemaId: string; cinemaName: string; stepId: string; stepName: string; ownerRole: string; due: string; daysLate: number; light: Light; status: StepStatus; note?: string; blockedBy: string[]; notifyManager: boolean }
/** Open steps that are past due. Red items (>= 2 working days) are flagged for manager notification. */
export function delays(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]): Delay[] {
  const name = new Map(org.cinemas.map((c) => [c.id, c.name]));
  const step = new Map(cal.steps.map((s) => [s.id, s]));
  return matrix(p, org, cal, asOf, cinemaIds)
    .filter((c) => c.status !== 'done' && c.daysLate >= YELLOW_AFTER)
    .map((c) => ({cinemaId: c.cinemaId, cinemaName: name.get(c.cinemaId)!, stepId: c.stepId, stepName: step.get(c.stepId)!.name, ownerRole: step.get(c.stepId)!.ownerRole, due: c.due, daysLate: c.daysLate, light: c.light, status: c.status, note: c.note, blockedBy: c.blockedBy, notifyManager: c.light === 'red'}))
    .sort((a, b) => b.daysLate - a.daysLate || a.cinemaId.localeCompare(b.cinemaId) || a.stepId.localeCompare(b.stepId));
}

/** Steps due on `asOf` or the next working day that are not done yet. */
export function dueSoon(p: Period, org: Org, cal: CloseCalendar, asOf: string, cinemaIds?: string[]): Cell[] {
  const next = addWorkdays(asOf, 1, org);
  return matrix(p, org, cal, asOf, cinemaIds).filter((c) => c.status !== 'done' && (c.due === asOf || c.due === next));
}

export function updateStep(p: Period, cal: CloseCalendar, cinemaId: string, stepId: string, status: StepStatus, by: string, now: string, today: string, note?: string, doneOn?: string): {before: StepState; after: StepState; warnings: string[]} {
  const row = p.cells[cinemaId];
  if (!row) throw new Error(`找不到影城：${cinemaId}`);
  const def = cal.steps.find((s) => s.id === stepId);
  if (!def || !row[stepId]) throw new Error(`找不到結帳步驟：${stepId}`);
  if (p.closedOn) throw new Error(`期間 ${p.period} 已關帳，不可再更新進度`);
  const before = {...row[stepId]};
  const warnings: string[] = [];
  if (status === 'done') {
    const open = def.dependsOn.filter((d) => row[d]?.status !== 'done');
    if (open.length) warnings.push(`上游步驟尚未完成：${open.join('、')}`);
    if (doneOn && doneOn > today) throw new Error('完成日期不可晚於今天');
  }
  const after: StepState = {status, note: note ?? before.note, updatedBy: by, updatedAt: now};
  if (status === 'done') after.doneOn = doneOn ?? today;
  row[stepId] = after;
  return {before, after, warnings};
}

export interface Review {
  period: string; d0: string; closed: boolean; closeDays?: number; plannedCloseDays: number;
  /** `originated` = cinemas where the delay first appeared (or grew) at this step, as opposed to being inherited from an upstream step. */
  planVariance: {stepId: string; stepName: string; due: string; lateCinemas: number; avgDaysLate: number; maxDaysLate: number; originated: number}[];
  shortenCandidates: {stepId: string; stepName: string; reason: string}[];
  workload: {ownerRole: string; steps: number; lateItems: number; originatedItems: number; totalDaysLate: number}[];
  slowestCinemas: {cinemaId: string; cinemaName: string; finishedOn?: string; closeDays?: number; lateSteps: number}[];
  incomplete: number;
}
/** Post-close review: plan variance, steps that could be shortened, and workload by owner. Facts only; the narrative is the assistant's job. */
export function review(p: Period, org: Org, cal: CloseCalendar, asOf: string): Review {
  const cells = matrix(p, org, cal, asOf);
  const planned = Math.max(...cal.steps.map((s) => s.offset));
  const names = new Map(org.cinemas.map((c) => [c.id, c.name]));
  const lateOf = new Map(cells.map((c) => [`${c.cinemaId}/${c.stepId}`, c.daysLate]));
  /** Extra delay added at this step beyond what its upstream steps already carried. */
  const added = (c: Cell, s: StepDef) => c.daysLate - Math.max(0, ...s.dependsOn.map((d) => lateOf.get(`${c.cinemaId}/${d}`) ?? 0));
  const planVariance = cal.steps.map((s) => {
    const cs = cells.filter((c) => c.stepId === s.id);
    const late = cs.filter((c) => c.daysLate > 0);
    const sum = late.reduce((a, c) => a + c.daysLate, 0);
    return {stepId: s.id, stepName: s.name, due: dueDate(p, s, org), lateCinemas: late.length, avgDaysLate: late.length ? +(sum / late.length).toFixed(2) : 0, maxDaysLate: Math.max(0, ...late.map((c) => c.daysLate)), originated: late.filter((c) => added(c, s) > 0).length};
  });
  // candidates: steps that most cinemas finished early, and steps that started a chain of delays
  const shortenCandidates: Review['shortenCandidates'] = [];
  for (const s of cal.steps) {
    const cs = cells.filter((c) => c.stepId === s.id && c.status === 'done' && c.doneOn);
    if (!cs.length) continue;
    const early = cs.filter((c) => c.doneOn! < c.due).length;
    if (early / cs.length >= 0.6) shortenCandidates.push({stepId: s.id, stepName: s.name, reason: `${early}/${cs.length} 家提前完成，可考慮把期限往前移 1 天`});
    const v = planVariance.find((x) => x.stepId === s.id)!;
    const downstream = cal.steps.filter((d) => d.dependsOn.includes(s.id));
    if (v.originated >= Math.ceil(org.cinemas.length / 4) && downstream.length) shortenCandidates.push({stepId: s.id, stepName: s.name, reason: `延誤在這一步開始或擴大的有 ${v.originated} 家，並卡住下游 ${downstream.map((d) => d.id).join('、')}；是縮短整體天數的優先環節`});
  }
  const wl = new Map<string, {steps: number; lateItems: number; originatedItems: number; totalDaysLate: number}>();
  for (const s of cal.steps) {
    const w = wl.get(s.ownerRole) ?? {steps: 0, lateItems: 0, originatedItems: 0, totalDaysLate: 0};
    w.steps++;
    for (const c of cells.filter((x) => x.stepId === s.id && x.daysLate > 0)) { w.lateItems++; w.totalDaysLate += c.daysLate; if (added(c, s) > 0) w.originatedItems++; }
    wl.set(s.ownerRole, w);
  }
  const slowestCinemas = org.cinemas.map((c) => {
    const cs = cells.filter((x) => x.cinemaId === c.id);
    const allDone = cs.every((x) => x.status === 'done');
    const finishedOn = allDone ? cs.map((x) => x.doneOn!).sort().pop() : undefined;
    return {cinemaId: c.id, cinemaName: names.get(c.id)!, finishedOn, closeDays: finishedOn ? workdaysBetween(p.d0, finishedOn, org) : undefined, lateSteps: cs.filter((x) => x.daysLate > 0).length};
  }).sort((a, b) => (b.closeDays ?? 99) - (a.closeDays ?? 99) || b.lateSteps - a.lateSteps).slice(0, 5);
  const finishes = org.cinemas.map((c) => cells.filter((x) => x.cinemaId === c.id));
  const closed = finishes.every((cs) => cs.every((x) => x.status === 'done'));
  const last = closed ? cells.map((x) => x.doneOn!).sort().pop()! : undefined;
  return {period: p.period, d0: p.d0, closed, closeDays: last ? workdaysBetween(p.d0, last, org) : undefined, plannedCloseDays: planned, planVariance, shortenCandidates, workload: [...wl].map(([ownerRole, w]) => ({ownerRole, ...w})), slowestCinemas, incomplete: cells.filter((c) => c.status !== 'done').length};
}
