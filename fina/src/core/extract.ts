import type {Attachment} from './types.js';

/** Text pulled out of a file so Fina can read it. `note` says in one line what the person sent and how much of it is shown. */
export interface Extracted { kind: 'spreadsheet' | 'document' | 'text'; text: string; note: string }

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_ROWS = 300; // per sheet
const MAX_COLS = 40;
const MAX_CHARS = 80_000; // per file

const ext = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '');
const cap = (s: string) => (s.length > MAX_CHARS ? {text: s.slice(0, MAX_CHARS), cut: true} : {text: s, cut: false});

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6);
  if (typeof v === 'object') {
    const o = v as {result?: unknown; richText?: {text: string}[]; text?: unknown; error?: string; formula?: string};
    if (o.richText) return o.richText.map((r) => r.text).join('');
    if (o.error) return o.error;
    if ('result' in o) return cellText(o.result);
    if (o.formula) return ''; // formula with no cached value
    if ('text' in o) return cellText(o.text);
    return '';
  }
  return String(v).replace(/[\t\r\n]+/g, ' ').trim();
}

async function spreadsheet(a: Attachment): Promise<Extracted> {
  const {default: ExcelJS} = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(a.data as unknown as ArrayBuffer);
  const parts: string[] = [];
  const notes: string[] = [];
  for (const ws of wb.worksheets) {
    const lines: string[] = [];
    let shown = 0; let total = 0; let width = 0;
    ws.eachRow({includeEmpty: false}, (row, n) => {
      const cells: string[] = [];
      row.eachCell({includeEmpty: true}, (c, col) => { if (col <= MAX_COLS) cells[col - 1] = cellText(c.value); });
      for (let i = 0; i < cells.length; i++) cells[i] ??= '';
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (!cells.length) return;
      total++;
      width = Math.max(width, row.cellCount);
      if (shown < MAX_ROWS) { lines.push(`${n}\t${cells.join('\t')}`); shown++; }
    });
    const clipped = [total > shown ? `只顯示前 ${shown} 列，共 ${total} 列有資料` : `${total} 列`, width > MAX_COLS ? `只顯示前 ${MAX_COLS} 欄，共 ${width} 欄` : ''].filter(Boolean).join('；');
    parts.push(`【工作表：${ws.name}${ws.state !== 'visible' ? '（隱藏）' : ''}｜${clipped}】\n${lines.length ? `列號\t內容（以 Tab 分欄）\n${lines.join('\n')}` : '（空白）'}`);
    if (total > shown || width > MAX_COLS) notes.push(`${ws.name} 未完整顯示`);
  }
  const c = cap(parts.join('\n\n'));
  if (c.cut) notes.push('內容過長，後段已截斷');
  return {kind: 'spreadsheet', text: c.text, note: `Excel，${wb.worksheets.length} 個工作表，內容已轉成文字附上${notes.length ? `（注意：${notes.join('；')}）` : ''}`};
}

async function word(a: Attachment): Promise<Extracted> {
  const {default: mammoth} = await import('mammoth');
  const r = await mammoth.extractRawText({buffer: a.data!});
  const c = cap(r.value.replace(/\n{3,}/g, '\n\n').trim());
  return {kind: 'document', text: c.text || '（文件沒有文字內容）', note: `Word 文件，文字已附上${c.cut ? '（注意：內容過長，後段已截斷）' : ''}；表格版面與圖片未保留`};
}

function plain(a: Attachment): Extracted {
  let s: string;
  try { s = new TextDecoder('utf-8', {fatal: true}).decode(a.data!); } catch { s = new TextDecoder('big5').decode(a.data!); } // older ERP exports are often Big5
  const c = cap(s.replace(/^﻿/, ''));
  return {kind: 'text', text: c.text, note: `文字檔，內容已附上${c.cut ? '（注意：內容過長，後段已截斷）' : ''}`};
}

/**
 * Turn an attachment into text when the format allows it. Returns a string instead when the file is a known
 * format that could not be read, so Fina can tell the sender exactly why.
 */
export async function extract(a: Attachment): Promise<Extracted | string | undefined> {
  const e = ext(a.filename);
  const known = ['xlsx', 'xlsm', 'xls', 'docx', 'doc', 'csv', 'tsv', 'txt', 'md', 'json'].includes(e);
  if (!known) return undefined;
  if (!a.data) return '檔案沒有成功下載';
  if (a.size > MAX_BYTES) return '檔案超過 15 MB，沒有解析內容';
  if (e === 'xls') return '舊版 .xls 格式無法解析，請另存為 .xlsx 再傳一次';
  if (e === 'doc') return '舊版 .doc 格式無法解析，請另存為 .docx 或 PDF 再傳一次';
  try {
    if (e === 'xlsx' || e === 'xlsm') return await spreadsheet(a);
    if (e === 'docx') return await word(a);
    return plain(a);
  } catch {
    return '檔案無法解析，可能已損毀或設有密碼';
  }
}
