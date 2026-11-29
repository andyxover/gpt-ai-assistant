import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {canUpdate, visibleCinemas} from './auth.js';
import type {FinaTool, ToolCtx, ToolResult} from './closeTools.js';
import {filesFor, openFile} from './core/files.js';
import {readTables} from './core/table.js';
import {type FileReport, type ReconConfig, type ReconResult, type SettleRow, parsePos, parseSettlement, reconText, reconcile} from './recon.js';
import {DATA_DIR, ROOT, audit} from './store.js';

const dir = () => join(DATA_DIR, 'recon');
const loadConfig = (): ReconConfig => JSON.parse(readFileSync(join(process.env.FINA_CONFIG_DIR ?? join(ROOT, 'config'), 'recon.json'), 'utf8')) as ReconConfig;
const saved = (): ReconResult[] => (existsSync(dir()) ? readdirSync(dir()).filter((f) => /^R\d+\.json$/.test(f)).sort().map((f) => JSON.parse(readFileSync(join(dir(), f), 'utf8')) as ReconResult) : []);

/** Tools for the revenue reconciliation workflow. They work on files the person has sent; nothing is read from or written to any other system. */
export function buildReconTools({org, user, channel = 'mcp'}: ToolCtx): FinaTool[] {
  const guard = (name: string, write: boolean, body: (a: any) => Promise<ToolResult> | ToolResult) => async (args: any): Promise<ToolResult> => {
    try {
      const res = await body(args);
      if (write) audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: true, result: res.text.slice(0, 300)});
      return res;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: false, error: msg});
      return {text: msg, isError: true};
    }
  };
  const mine = (r: ReconResult) => { const v = visibleCinemas(user); return !v || r.cinemaIds.every((c) => v.includes(c)); };

  return [
    {name: 'files_list', title: '我傳過的檔案', write: false, input: {}, description: '列出對話者最近傳給 Fina 的檔案與編號（F 開頭）。要用先前傳過的檔案對帳時，先用這個查編號。',
      run: guard('files_list', false, () => {
        const f = filesFor(user.id);
        return {text: f.length ? f.map((x) => `${x.id}｜${x.filename}｜${x.at.slice(0, 10)}｜${Math.max(1, Math.round(x.size / 1024))} KB`).join('\n') : '還沒有收到你傳的檔案。', data: f.map(({path: _p, ...rest}) => rest)};
      })},
    {name: 'recon_run', title: '營收對帳', write: true,
      description: '拿銷售報表（售票／販賣部系統匯出）比對入帳與撥款明細（銀行存入、信用卡請款、行動支付撥款、電子票券），依「影城 × 營業日 × 付款方式」逐組比對，只回報差異。計算由程式完成，結果會存檔。只能使用對話者自己傳的檔案；影城會計只能對自己的影城。對完帳不會自動更新月結進度。',
      input: {
        pos_file: z.string().describe('銷售報表的檔案編號，例如 F0012'),
        settlement_files: z.array(z.object({file_id: z.string().describe('入帳或撥款明細的檔案編號'), channel: z.string().optional().describe('這個檔案若沒有通路欄，整份屬於哪個通路：現金、信用卡、行動支付或電子票券')})).min(1).max(12),
        cinema_id: z.string().optional().describe('檔案裡沒有影城欄時，這批檔案屬於哪家影城，例如 C09'),
        year: z.number().int().min(2000).max(2100).optional().describe('檔案日期只有月日時使用的西元年'),
      },
      run: guard('recon_run', true, async (a: {pos_file: string; settlement_files: {file_id: string; channel?: string}[]; cinema_id?: string; year?: number}) => {
        const cfg = loadConfig();
        const own = visibleCinemas(user);
        const cinemaId = a.cinema_id?.toUpperCase() ?? (own?.length === 1 ? own[0] : undefined);
        if (cinemaId && !org.cinemas.some((c) => c.id === cinemaId)) throw new Error(`沒有 ${cinemaId} 這家影城。`);
        const reports: FileReport[] = [];
        const pf = openFile(user.id, a.pos_file);
        const pos = parsePos(await readTables(pf.filename, pf.data), pf.filename, cfg, org, {cinemaId, year: a.year});
        reports.push(...pos.reports);
        const settle: SettleRow[] = [];
        for (const s of a.settlement_files) {
          const f = openFile(user.id, s.file_id);
          const p = parseSettlement(await readTables(f.filename, f.data), f.filename, cfg, org, {cinemaId, channel: s.channel, year: a.year});
          settle.push(...p.rows); reports.push(...p.reports);
        }
        const denied = [...new Set(pos.rows.map((r) => r.cinemaId))].filter((c) => !canUpdate(user, c));
        if (denied.length) throw new Error(`${user.name} 沒有 ${denied.join('、')} 的對帳權限。`);
        const result = reconcile(pos.rows, settle, cfg, reports);
        mkdirSync(dir(), {recursive: true});
        result.id = `R${String(saved().length + 1).padStart(4, '0')}`; result.at = new Date().toISOString(); result.by = user.id;
        writeFileSync(join(dir(), `${result.id}.json`), JSON.stringify({...result, files: [a.pos_file, ...a.settlement_files.map((s) => s.file_id)]}, null, 2));
        return {text: reconText(result, org), data: {id: result.id, totals: result.totals, keys: result.keys, matched: result.matched, differences: result.differences.slice(0, 100)}};
      })},
    {name: 'recon_get', title: '查看對帳結果', write: false, description: '查看已存檔的營收對帳結果。不給編號時列出最近幾次；影城會計只看得到自己影城的。',
      input: {recon_id: z.string().optional().describe('對帳編號，例如 R0003')},
      run: guard('recon_get', false, (a: {recon_id?: string}) => {
        const list = saved().filter(mine);
        if (a.recon_id) {
          const r = list.find((x) => x.id === a.recon_id!.toUpperCase());
          if (!r) throw new Error(`找不到對帳 ${a.recon_id}，或你沒有查看權限。`);
          return {text: reconText(r, org, 200), data: r.differences};
        }
        return {text: list.length ? list.slice(-10).reverse().map((r) => `${r.id}｜${r.at?.slice(0, 10)}｜${r.cinemaIds.join('、')}｜${r.from}～${r.to}｜差額 ${r.totals.diff}｜差異 ${r.differences.length} 筆｜由 ${r.by}`).join('\n') : '還沒有存檔的對帳結果。'};
      })},
  ];
}
