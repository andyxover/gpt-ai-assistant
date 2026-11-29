import {type Table, parseAmount, parseDate} from './core/table.js';
import type {Org} from './types.js';

/**
 * Revenue reconciliation: what the ticketing/concession system says was sold, against what the bank, card acquirer
 * and payment providers say they paid. Everything here is arithmetic on the files as given; no model is involved.
 */
export interface ReconConfig {
  tolerance: number; feeTolerance: number;
  channels: Record<string, string[]>; feeRates: Record<string, number>;
  pos: Record<'date' | 'cinema' | 'channel' | 'amount', string[]>;
  settlement: Record<'date' | 'cinema' | 'channel' | 'gross' | 'fee' | 'net' | 'payoutDate', string[]>;
}
export interface PosRow { cinemaId: string; date: string; channel: string; amount: number }
export interface SettleRow { cinemaId: string; date: string; channel: string; gross?: number; fee?: number; net?: number; payoutDate?: string }
export interface FileReport { file: string; sheet: string; headerRow: number; dataRows: number; used: number; skipped: {row: number; why: string}[]; skippedMore: number; unknownChannels: string[]; notes: string[] }
export interface ParseOpts { cinemaId?: string; channel?: string; year?: number }

const norm = (s: string) => s.toLowerCase().replace(/[\s_（）()：:]/g, '');
const TOTAL = /合計|小計|總計|total/i;

/** Find the header row and which column holds which field. Exact header matches win over partial ones. */
function locate<F extends string>(t: Table, aliases: Record<F, string[]>, order: F[], required: (cols: Partial<Record<F, number>>) => boolean): {at: number; cols: Partial<Record<F, number>>} | undefined {
  for (let i = 0; i < Math.min(t.rows.length, 25); i++) {
    const head = t.rows[i].cells.map(norm);
    const cols: Partial<Record<F, number>> = {}; const taken = new Set<number>();
    for (const exact of [true, false]) for (const f of order) {
      if (cols[f] !== undefined) continue;
      const idx = head.findIndex((h, c) => h && !taken.has(c) && aliases[f].some((a) => (exact ? h === norm(a) : h.includes(norm(a)))));
      if (idx !== -1) { cols[f] = idx; taken.add(idx); }
    }
    if (required(cols)) return {at: i, cols};
  }
  return undefined;
}

function cinemaOf(raw: string, org: Org): string | undefined {
  const v = norm(raw); if (!v) return undefined;
  const digits = v.match(/\d+/)?.[0];
  return org.cinemas.find((c) => norm(c.id) === v || norm(c.name) === v)?.id ?? (digits ? org.cinemas.find((c) => Number(c.id.replace(/\D/g, '')) === Number(digits))?.id : undefined);
}
function channelOf(raw: string, cfg: ReconConfig): {name: string; known: boolean} {
  const v = norm(raw);
  for (const [name, al] of Object.entries(cfg.channels)) if (al.some((a) => v === norm(a))) return {name, known: true};
  for (const [name, al] of Object.entries(cfg.channels)) if (al.some((a) => v.includes(norm(a)))) return {name, known: true};
  return {name: raw.trim() || '（未標示）', known: false};
}

function walk<F extends string, R>(tables: Table[], file: string, aliases: Record<F, string[]>, order: F[], required: (c: Partial<Record<F, number>>) => boolean, missing: string, each: (get: (f: F) => string, skip: (why: string) => undefined, rep: FileReport) => R | undefined): {rows: R[]; reports: FileReport[]} {
  const rows: R[] = []; const reports: FileReport[] = [];
  for (const t of tables) {
    const h = locate(t, aliases, order, required);
    if (!h) continue;
    const rep: FileReport = {file, sheet: t.sheet, headerRow: t.rows[h.at].n, dataRows: 0, used: 0, skipped: [], skippedMore: 0, unknownChannels: [], notes: []};
    for (const r of t.rows.slice(h.at + 1)) {
      if (r.cells.some((c) => TOTAL.test(c))) continue; // subtotal and total lines are not data
      rep.dataRows++;
      let why: string | undefined;
      const row = each((f) => (h.cols[f] === undefined ? '' : (r.cells[h.cols[f]!] ?? '')), (w) => { why = w; return undefined; }, rep);
      if (row && !why) { rows.push(row); rep.used++; } else if (rep.skipped.length < 10) rep.skipped.push({row: r.n, why: why ?? '無法解析'}); else rep.skippedMore++;
    }
    reports.push(rep);
  }
  if (!reports.length) throw new Error(`${file}：找不到標題列。${missing}`);
  return {rows, reports};
}

export function parsePos(tables: Table[], file: string, cfg: ReconConfig, org: Org, o: ParseOpts = {}): {rows: PosRow[]; reports: FileReport[]} {
  return walk<'date' | 'cinema' | 'channel' | 'amount', PosRow>(tables, file, cfg.pos, ['date', 'cinema', 'channel', 'amount'], (c) => c.date !== undefined && c.channel !== undefined && c.amount !== undefined,
    `銷售報表需要「營業日、付款方式、金額」三欄（可接受的欄名見 config/recon.json）。`, (get, skip, rep) => {
      const date = parseDate(get('date'), o.year); const amount = parseAmount(get('amount'));
      const cinemaId = get('cinema') ? cinemaOf(get('cinema'), org) : o.cinemaId;
      if (!date) return skip(`營業日「${get('date')}」看不懂`);
      if (amount === undefined) return skip(`金額「${get('amount')}」看不懂`);
      if (!cinemaId) return skip(get('cinema') ? `影城「${get('cinema')}」對不到` : '沒有影城欄，也沒有指定影城');
      const ch = channelOf(get('channel'), cfg);
      if (!ch.known && !rep.unknownChannels.includes(ch.name)) rep.unknownChannels.push(ch.name);
      return {cinemaId, date, channel: ch.name, amount};
    });
}

export function parseSettlement(tables: Table[], file: string, cfg: ReconConfig, org: Org, o: ParseOpts = {}): {rows: SettleRow[]; reports: FileReport[]} {
  let netOnly = false;
  const out = walk<'date' | 'cinema' | 'channel' | 'gross' | 'fee' | 'net' | 'payoutDate', SettleRow>(tables, file, cfg.settlement, ['payoutDate', 'gross', 'fee', 'net', 'date', 'cinema', 'channel'], (c) => c.date !== undefined && (c.gross !== undefined || c.net !== undefined),
    `入帳／撥款明細需要「交易日」以及「請款金額」或「實撥金額」（可接受的欄名見 config/recon.json）。`, (get, skip, rep) => {
      const date = parseDate(get('date'), o.year);
      const gross = parseAmount(get('gross')); const fee = parseAmount(get('fee')); const net = parseAmount(get('net'));
      const cinemaId = get('cinema') ? cinemaOf(get('cinema'), org) : o.cinemaId;
      if (!date) return skip(`交易日「${get('date')}」看不懂`);
      if (gross === undefined && net === undefined) return skip('沒有金額');
      if (!cinemaId) return skip(get('cinema') ? `影城「${get('cinema')}」對不到` : '沒有影城欄，也沒有指定影城');
      const raw = get('channel') || o.channel || '';
      if (!raw) return skip('沒有通路欄，也沒有指定這個檔案的通路');
      const ch = channelOf(raw, cfg);
      if (!ch.known && !rep.unknownChannels.includes(ch.name)) rep.unknownChannels.push(ch.name);
      if (gross === undefined && fee === undefined) netOnly = true;
      return {cinemaId, date, channel: ch.name, gross, fee, net, payoutDate: parseDate(get('payoutDate'), o.year)};
    });
  if (netOnly) out.reports[0].notes.push('這個檔案只有實撥金額、沒有請款金額與手續費，所以是拿實撥金額直接比 POS；若有扣手續費，差異會包含手續費。');
  return out;
}

export type DiffKind = 'missing_settlement' | 'unexpected_settlement' | 'amount' | 'fee' | 'arithmetic';
export interface Diff { cinemaId: string; date: string; channel: string; kind: DiffKind; pos: number; settled: number; diff: number; note: string }
export interface ReconResult {
  id?: string; at?: string; by?: string;
  cinemaIds: string[]; from: string; to: string;
  totals: {pos: number; settled: number; diff: number};
  byChannel: {channel: string; pos: number; settled: number; diff: number}[];
  keys: number; matched: number; differences: Diff[];
  outOfRange: number; reports: FileReport[];
}
const r2 = (n: number) => Math.round(n * 100) / 100;

export function reconcile(pos: PosRow[], settle: SettleRow[], cfg: ReconConfig, reports: FileReport[] = []): ReconResult {
  if (!pos.length) throw new Error('銷售報表裡沒有任何可用的資料列，無法對帳。');
  const dates = pos.map((p) => p.date).sort(); const from = dates[0]; const to = dates[dates.length - 1];
  const cinemas = new Set(pos.map((p) => p.cinemaId));
  // Settlement lines for other days or other cinemas belong to a different reconciliation; count them, do not report them as differences.
  const inScope = settle.filter((s) => s.date >= from && s.date <= to && cinemas.has(s.cinemaId));
  interface Acc { pos: number; hasPos: boolean; gross: number; fee: number; net: number; hasSettle: boolean; full: boolean }
  const acc = new Map<string, Acc>();
  const at = (k: string) => acc.get(k) ?? acc.set(k, {pos: 0, hasPos: false, gross: 0, fee: 0, net: 0, hasSettle: false, full: true}).get(k)!;
  for (const p of pos) { const a = at(`${p.cinemaId}|${p.date}|${p.channel}`); a.pos += p.amount; a.hasPos = true; }
  for (const s of inScope) {
    const a = at(`${s.cinemaId}|${s.date}|${s.channel}`); a.hasSettle = true;
    const gross = s.gross ?? (s.net !== undefined ? s.net + (s.fee ?? 0) : 0);
    a.gross += gross; a.fee += s.fee ?? 0; a.net += s.net ?? gross - (s.fee ?? 0);
    if (s.gross === undefined || s.fee === undefined || s.net === undefined) a.full = false;
  }
  const differences: Diff[] = []; let matched = 0;
  const ch = new Map<string, {pos: number; settled: number}>();
  for (const [k, a] of acc) {
    const [cinemaId, date, channel] = k.split('|');
    const c = ch.get(channel) ?? ch.set(channel, {pos: 0, settled: 0}).get(channel)!; c.pos += a.pos; c.settled += a.gross;
    const base = {cinemaId, date, channel, pos: r2(a.pos), settled: r2(a.gross), diff: r2(a.pos - a.gross)};
    const before = differences.length;
    if (a.hasPos && !a.hasSettle) { if (Math.abs(a.pos) > cfg.tolerance) differences.push({...base, kind: 'missing_settlement', note: '有銷售，但入帳／撥款明細裡沒有這一筆'}); }
    else if (!a.hasPos && a.hasSettle) differences.push({...base, kind: 'unexpected_settlement', note: '有入帳，但銷售報表裡沒有對應的銷售'});
    else if (Math.abs(a.pos - a.gross) > cfg.tolerance) differences.push({...base, kind: 'amount', note: a.pos > a.gross ? '入帳比銷售少' : '入帳比銷售多'});
    if (a.hasSettle && a.full) {
      if (Math.abs(a.gross - a.fee - a.net) > cfg.tolerance) differences.push({...base, kind: 'arithmetic', diff: r2(a.gross - a.fee - a.net), note: `請款 ${a.gross} − 手續費 ${a.fee} ≠ 實撥 ${a.net}`});
      const rate = cfg.feeRates[channel];
      if (rate !== undefined && Math.abs(a.fee - a.gross * rate) > cfg.feeTolerance) differences.push({...base, kind: 'fee', diff: r2(a.fee - a.gross * rate), note: `手續費 ${a.fee}，依費率 ${(rate * 100).toFixed(2)}% 應約 ${r2(a.gross * rate)}`});
    }
    if (differences.length === before) matched++;
  }
  differences.sort((x, y) => x.date.localeCompare(y.date) || x.cinemaId.localeCompare(y.cinemaId) || x.channel.localeCompare(y.channel));
  const byChannel = [...ch].map(([channel, v]) => ({channel, pos: r2(v.pos), settled: r2(v.settled), diff: r2(v.pos - v.settled)})).sort((a, b) => b.pos - a.pos);
  const tp = byChannel.reduce((s, c) => s + c.pos, 0); const ts = byChannel.reduce((s, c) => s + c.settled, 0);
  return {cinemaIds: [...cinemas].sort(), from, to, totals: {pos: r2(tp), settled: r2(ts), diff: r2(tp - ts)}, byChannel, keys: acc.size, matched, differences, outOfRange: settle.length - inScope.length, reports};
}

const KIND: Record<DiffKind, string> = {missing_settlement: '未見入帳', unexpected_settlement: '多出的入帳', amount: '金額不符', fee: '手續費不符', arithmetic: '明細加總不符'};
const money = (n: number) => n.toLocaleString('en-US', {maximumFractionDigits: 2});

function runLine(run: Diff[], where: string): {date: string; text: string} {
  const sum = run.reduce((t, d) => t + d.pos, 0);
  return {date: run[0].date, text: run.length === 1 ? `${run[0].date}｜${where}｜未見入帳｜銷售 ${money(run[0].pos)}` : `${run[0].date} ～ ${run[run.length - 1].date}｜${where}｜未見入帳｜連續 ${run.length} 天，銷售合計 ${money(sum)}`};
}

export function reconText(r: ReconResult, org: Org, max = 40): string {
  const name = (id: string) => org.cinemas.find((c) => c.id === id)?.name ?? id;
  const out = [`【營收對帳${r.id ? ` ${r.id}` : ''}】${r.cinemaIds.map(name).join('、')}｜${r.from}${r.to !== r.from ? ` ～ ${r.to}` : ''}`,
    `銷售 ${money(r.totals.pos)}｜入帳 ${money(r.totals.settled)}｜差額 ${money(r.totals.diff)}`,
    `共比對 ${r.keys} 組（影城 × 日期 × 通路）：相符 ${r.matched} 組，有差異 ${r.keys - r.matched} 組`,
    '', '各通路', ...r.byChannel.map((c) => `- ${c.channel}：銷售 ${money(c.pos)}、入帳 ${money(c.settled)}、差額 ${money(c.diff)}`)];
  if (r.differences.length) {
    // A payout that has not arrived shows up as one missing line per day; report each unbroken run as a single line.
    const lines: {date: string; text: string}[] = [];
    const runs = new Map<string, Diff[]>();
    for (const d of r.differences) {
      const where = `${r.cinemaIds.length > 1 ? `${name(d.cinemaId)}｜` : ''}${d.channel}`;
      if (d.kind !== 'missing_settlement') { lines.push({date: d.date, text: `${d.date}｜${where}｜${KIND[d.kind]}｜${d.kind === 'fee' || d.kind === 'arithmetic' ? d.note : `銷售 ${money(d.pos)}、入帳 ${money(d.settled)}、差 ${money(d.diff)}`}`}); continue; }
      const k = `${d.cinemaId}|${d.channel}`; const run = runs.get(k);
      const nextDay = run ? new Date(Date.parse(run[run.length - 1].date) + 86400000).toISOString().slice(0, 10) : '';
      if (run && nextDay === d.date) run.push(d);
      else { if (run) lines.push(runLine(run, where)); runs.set(k, [d]); }
    }
    for (const run of runs.values()) lines.push(runLine(run, `${r.cinemaIds.length > 1 ? `${name(run[0].cinemaId)}｜` : ''}${run[0].channel}`));
    lines.sort((a, b) => a.date.localeCompare(b.date));
    out.push('', `差異明細（${r.differences.length} 筆）`, ...lines.slice(0, max).map((l) => `- ${l.text}`));
    if (lines.length > max) out.push(`- ……另有 ${lines.length - max} 行，完整清單已存檔`);
  } else out.push('', '沒有差異。');
  const warn: string[] = [];
  for (const f of r.reports) {
    const skipped = f.skipped.length + f.skippedMore;
    if (skipped) warn.push(`${f.file}${f.sheet !== f.file ? `〔${f.sheet}〕` : ''}：${skipped} 列沒有納入（${f.skipped.slice(0, 3).map((s) => `第 ${s.row} 列 ${s.why}`).join('；')}${skipped > 3 ? '……' : ''}）`);
    if (f.unknownChannels.length) warn.push(`${f.file}：付款方式「${f.unknownChannels.join('、')}」不在對應表裡，已照原名比對`);
    warn.push(...f.notes.map((n) => `${f.file}：${n}`));
  }
  if (r.outOfRange) warn.push(`入帳明細中有 ${r.outOfRange} 列不在這次銷售報表的日期或影城範圍內，未納入比對`);
  if (warn.length) out.push('', '請注意', ...warn.map((w) => `- ${w}`));
  return out.join('\n');
}
