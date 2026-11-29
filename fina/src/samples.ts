#!/usr/bin/env node
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import ExcelJS from 'exceljs';
import {ROOT} from './store.js';

/**
 * Made-up files for trying the revenue reconciliation: one cinema, one month, four payment channels.
 * The layouts are invented stand-ins, NOT the real export formats of any ticketing system, bank or payment provider.
 * Planted differences: a card shortfall on the 12th, a cash shortage on the 18th, mobile payouts missing from the 24th on,
 * and one day where the card fee does not match the contract rate.
 */
export interface Samples { sales: Buffer; card: Buffer; mobile: Buffer; bank: Buffer }

export async function buildSamples(cinema = '影城 09', year = 2026, month = 11): Promise<Samples> {
  let seed = 9;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const iso = (d: number) => `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const next = (d: number, n: number) => new Date(Date.UTC(year, month - 1, d + n)).toISOString().slice(0, 10);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('每日銷售');
  ws.addRow([`${cinema}｜${year} 年 ${month} 月 每日銷售報表（示範資料）`]);
  ws.addRow([]);
  ws.addRow(['營業日', '影城', '類別', '付款方式', '金額']);
  const card = ['交易日,影城,卡別,請款金額,手續費,實撥金額,撥款日'];
  const mobile = ['交易日,影城,支付別,交易金額,手續費,撥款金額,撥款日'];
  const bank = ['日期,影城,摘要,存入金額'];
  for (let d = 1; d <= days; d++) {
    const weekend = [0, 6].includes(new Date(Date.UTC(year, month - 1, d)).getUTCDay()) ? 1.6 : 1;
    const day: Record<string, number> = {};
    for (const [cat, base] of [['票房', 1], ['販賣部', 0.45]] as const) for (const [ch, share] of [['現金', 0.24], ['信用卡', 0.36], ['LINE Pay', 0.1], ['街口支付', 0.05], ['電子票券', 0.06]] as const) {
      if (cat === '販賣部' && ch === '電子票券') continue;
      const amt = Math.round((180000 * base * share * weekend * (0.85 + rnd() * 0.3)) / 10) * 10;
      ws.addRow([new Date(Date.UTC(year, month - 1, d)), cinema, cat, ch, amt]);
      day[ch] = (day[ch] ?? 0) + amt;
    }
    const cardGross = day['信用卡'] - (d === 12 ? 1200 : 0); // a refund keyed at the terminal but not in the sales system
    const cardFee = Math.round(cardGross * 0.018) + (d === 20 ? 350 : 0);
    card.push([iso(d), cinema, 'VISA/MASTER/JCB', cardGross, cardFee, cardGross - cardFee, next(d, 2)].join(','));
    if (d < 24) for (const ch of ['LINE Pay', '街口支付']) { const fee = Math.round(day[ch] * 0.022); mobile.push([iso(d), cinema, ch, day[ch], fee, day[ch] - fee, next(d, 3)].join(',')); }
    bank.push([iso(d), cinema, '現金', `"${(day['現金'] - (d === 18 ? 500 : 0)).toLocaleString('en-US')}"`].join(','));
    bank.push([iso(d), cinema, '電子票券', `"${day['電子票券'].toLocaleString('en-US')}"`].join(','));
  }
  ws.getColumn(1).width = 12; ws.getColumn(4).width = 12; ws.getColumn(5).numFmt = '#,##0'; ws.getRow(3).font = {bold: true};
  return {sales: Buffer.from(await wb.xlsx.writeBuffer()), card: Buffer.from(`﻿${card.join('\n')}\n`), mobile: Buffer.from(`﻿${mobile.join('\n')}\n`), bank: Buffer.from(`﻿${bank.join('\n')}\n`)};
}
export const SAMPLE_NAMES = {sales: '影城09_2026-11_每日銷售報表.xlsx', card: '影城09_2026-11_信用卡請款明細.csv', mobile: '影城09_2026-11_行動支付撥款明細.csv', bank: '影城09_2026-11_銀行存入明細.csv'} as const;

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = join(ROOT, 'samples');
  mkdirSync(out, {recursive: true});
  const s = await buildSamples();
  for (const k of Object.keys(SAMPLE_NAMES) as (keyof Samples)[]) writeFileSync(join(out, SAMPLE_NAMES[k]), s[k]);
  console.log(`已產生 4 個示範檔案於 ${out}`);
}
