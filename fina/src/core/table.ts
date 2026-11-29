import {cellText} from './extract.js';

/** A sheet as plain rows of text, with the original row number kept so problems can be pointed at. */
export interface Table { sheet: string; rows: {n: number; cells: string[]}[] }
const MAX_ROWS = 50_000;

function csv(text: string, sep: string): string[][] {
  const out: string[][] = []; let row: string[] = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === sep) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); out.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out;
}

/** Read every sheet of a workbook, or a CSV/TSV file, in full (no display limits: this feeds calculations, not the model). */
export async function readTables(filename: string, data: Buffer): Promise<Table[]> {
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  if (ext === 'xlsx' || ext === 'xlsm') {
    const {default: ExcelJS} = await import('exceljs');
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(data as unknown as ArrayBuffer); } catch { throw new Error(`${filename} 無法開啟，可能已損毀或設有密碼。`); }
    return wb.worksheets.map((ws) => {
      const rows: Table['rows'] = [];
      ws.eachRow({includeEmpty: false}, (row, n) => {
        if (rows.length >= MAX_ROWS) return;
        const cells: string[] = [];
        row.eachCell({includeEmpty: true}, (c, col) => { cells[col - 1] = cellText(c.value); });
        for (let i = 0; i < cells.length; i++) cells[i] ??= '';
        if (cells.some(Boolean)) rows.push({n, cells});
      });
      return {sheet: ws.name, rows};
    });
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
    let text: string;
    try { text = new TextDecoder('utf-8', {fatal: true}).decode(data); } catch { text = new TextDecoder('big5').decode(data); }
    text = text.replace(/^﻿/, '');
    const sep = ext === 'tsv' || (text.split('\n')[0].split('\t').length > text.split('\n')[0].split(',').length) ? '\t' : ',';
    return [{sheet: filename, rows: csv(text, sep).slice(0, MAX_ROWS).map((cells, i) => ({n: i + 1, cells: cells.map((c) => c.trim())})).filter((r) => r.cells.some(Boolean))}];
  }
  if (ext === 'xls') throw new Error(`${filename} 是舊版 .xls 格式，請另存為 .xlsx 或 .csv 再傳一次。`);
  throw new Error(`${filename} 不是可以對帳的格式。請提供 .xlsx 或 .csv。`);
}

/** Dates as people and systems write them: 2026-11-03, 2026/11/3, 20261103, 115/11/03 (ROC year), 11/3 with a known year. */
export function parseDate(s: string, defaultYear?: number): string | undefined {
  const t = s.trim();
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/) ?? t.match(/^(\d{4})(\d{2})(\d{2})$/);
  let y: number; let mo: number; let d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = t.match(/^(\d{2,3})[-/.](\d{1,2})[-/.](\d{1,2})$/))) { y = +m[1] + 1911; mo = +m[2]; d = +m[3]; }
  else if ((m = t.match(/^(\d{1,2})[-/](\d{1,2})$/)) && defaultYear) { y = defaultYear; mo = +m[1]; d = +m[2]; }
  else return undefined;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (y < 2000 || y > 2100 || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return undefined;
  return dt.toISOString().slice(0, 10);
}
/** Amounts as they appear in exports: "1,234", "NT$1,234.00", "(500)" for negatives, "-" for zero. */
export function parseAmount(s: string): number | undefined {
  const t = s.replace(/[\s,，$＄]|NT|TWD|元/gi, '');
  if (t === '' ) return undefined;
  if (t === '-' || t === '－') return 0;
  const neg = /^\(.*\)$/.test(t) || t.startsWith('-');
  const n = Number(t.replace(/[()\-]/g, ''));
  return Number.isFinite(n) ? Math.round((neg ? -n : n) * 100) / 100 : undefined;
}
