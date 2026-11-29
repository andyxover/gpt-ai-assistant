import assert from 'node:assert/strict';
import {existsSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

const DATA = mkdtempSync(join(tmpdir(), 'fina-recon-'));
process.env.FINA_DATA_DIR = DATA;
const {parseAmount, parseDate, readTables} = await import('../src/core/table.js');
const {parsePos, parseSettlement, reconcile} = await import('../src/recon.js');
const {buildSamples, SAMPLE_NAMES} = await import('../src/samples.js');
const {handle} = await import('../src/core/router.js');
const {link} = await import('../src/core/identity.js');
const {loadCalendar, loadOrg} = await import('../src/store.js');
const {readFileSync} = await import('node:fs');

const org = loadOrg(); const cal = loadCalendar();
const cfg = JSON.parse(readFileSync(new URL('../config/recon.json', import.meta.url), 'utf8'));
const samples = await buildSamples();

test('dates and amounts are read the way exports write them', () => {
  assert.equal(parseDate('2026/11/3'), '2026-11-03');
  assert.equal(parseDate('20261103'), '2026-11-03');
  assert.equal(parseDate('115/11/03'), '2026-11-03'); // ROC year
  assert.equal(parseDate('11/3', 2026), '2026-11-03');
  assert.equal(parseDate('11/3'), undefined); // no year known: refuse to guess
  assert.equal(parseDate('2026-02-30'), undefined);
  assert.equal(parseAmount('NT$1,234.50'), 1234.5);
  assert.equal(parseAmount('(500)'), -500);
  assert.equal(parseAmount('-'), 0);
  assert.equal(parseAmount('n/a'), undefined);
});

test('reconciliation finds exactly the planted differences and nothing else', async () => {
  const pos = parsePos(await readTables('s.xlsx', samples.sales), 's.xlsx', cfg, org);
  const settle = [];
  for (const [n, b] of [['card.csv', samples.card], ['mobile.csv', samples.mobile], ['bank.csv', samples.bank]] as const) settle.push(...parseSettlement(await readTables(n, b), n, cfg, org).rows);
  const r = reconcile(pos.rows, settle, cfg);
  assert.deepEqual(r.cinemaIds, ['C09']);
  assert.equal(r.keys, 120); // 30 days × 4 channels; the two mobile wallets are one channel
  assert.equal(r.matched, 110);
  const by = (k: string) => r.differences.filter((d) => d.kind === k).map((d) => `${d.date} ${d.channel} ${d.diff}`);
  assert.deepEqual(by('amount'), ['2026-11-12 信用卡 1200', '2026-11-18 現金 500']);
  assert.deepEqual(by('fee').map((x) => x.split(' ').slice(0, 2).join(' ')), ['2026-11-20 信用卡']);
  assert.equal(by('missing_settlement').length, 7);
  assert.ok(by('missing_settlement').every((x) => x.includes('行動支付') && x >= '2026-11-24'));
  // the totals tie out: every dollar of difference is in the list
  assert.equal(r.totals.diff, r.differences.filter((d) => d.kind === 'amount' || d.kind === 'missing_settlement').reduce((s, d) => s + d.diff, 0));
});

test('rows that cannot be used are reported, not silently dropped; other periods are kept out', async () => {
  const sales = '營業日,影城,付款方式,金額\n2026-11-01,影城 09,現金,1000\n2026-11-01,影城 09,比特幣,50\n不是日期,影城 09,現金,10\n2026-11-02,影城 99,現金,10\n合計,,,1070\n';
  const pos = parsePos(await readTables('a.csv', Buffer.from(sales)), 'a.csv', cfg, org);
  assert.equal(pos.rows.length, 2);
  assert.deepEqual(pos.reports[0].skipped.map((s) => `${s.row}:${s.why}`), ['4:營業日「不是日期」看不懂', '5:影城「影城 99」對不到']);
  assert.deepEqual(pos.reports[0].unknownChannels, ['比特幣']);
  const st = parseSettlement(await readTables('b.csv', Buffer.from('日期,影城,摘要,入帳金額\n2026-11-01,09,現金,1000\n2026-12-05,09,現金,777\n')), 'b.csv', cfg, org);
  assert.match(st.reports[0].notes[0], /只有實撥金額/);
  const r = reconcile(pos.rows, st.rows, cfg);
  assert.equal(r.outOfRange, 1); // the December line is counted, not reported as a difference
  assert.deepEqual(r.differences.map((d) => `${d.channel}:${d.kind}`), ['比特幣:missing_settlement']);
  await assert.rejects(async () => parsePos(await readTables('c.csv', Buffer.from('a,b\n1,2\n')), 'c.csv', cfg, org), /找不到標題列/);
});

test('by message: an accountant sends the four files and gets the differences; others cannot use or see them', async () => {
  link(org, 'telegram', '909', 'acct.c09'); link(org, 'telegram', '303', 'acct.c03'); link(org, 'telegram', '1', 'cfo');
  const sent: string[] = [];
  const adapter = {name: 'telegram', send: async (_to: unknown, m: {text: string}) => { sent.push(m.text); }} as any;
  const toolResults: {content: string; is_error?: boolean}[] = [];
  /** A stand-in for Claude that calls one tool with arguments built from what it was shown, then answers. */
  const model = (pick: (userText: string) => {name: string; input: unknown}) => ({messages: {create: async (p: any) => {
    const last = p.messages.at(-1).content;
    if (Array.isArray(last) && last[0]?.type === 'tool_result') { toolResults.push(last[0]); return {stop_reason: 'end_turn', content: [{type: 'text', text: '已完成。'}]} as any; }
    return {stop_reason: 'tool_use', content: [{type: 'tool_use', id: 't', ...pick(last.at(-1).text)}]} as any;
  }}});
  const ids = (t: string) => [...t.matchAll(/檔案編號 (F\d+)/g)].map((m) => m[1]);
  const files = (Object.keys(SAMPLE_NAMES) as (keyof typeof SAMPLE_NAMES)[]).map((k) => ({filename: SAMPLE_NAMES[k], mime: 'application/octet-stream', size: samples[k].length, data: samples[k]}));
  const msg = (id: string, from: string, attachments: typeof files, text: string) => ({channel: 'telegram' as const, messageId: id, senderKey: from, senderVerified: true, text, attachments, receivedAt: '2026-12-03T02:00:00.000Z', replyRef: from});
  const run = (t: string) => { const f = ids(t); return {name: 'recon_run', input: {pos_file: f[0], settlement_files: f.slice(1).map((file_id) => ({file_id}))}}; };

  // cinema 09's accountant sends everything in one message
  let seenIds: string[] = [];
  assert.equal(await handle({org, cal, model: model((t) => { seenIds = ids(t); return run(t); }), adapters: {telegram: adapter}}, msg('m1', '909', files, '幫我對 11 月的帳')), 'answered');
  assert.deepEqual(seenIds, ['F0001', 'F0002', 'F0003', 'F0004']);
  assert.match(toolResults[0].content, /【營收對帳 R0001】影城 09｜2026-11-01 ～ 2026-11-30/);
  assert.match(toolResults[0].content, /2026-11-24 ～ 2026-11-30｜行動支付｜未見入帳｜連續 7 天/);
  assert.ok(existsSync(join(DATA, 'recon', 'R0001.json')));

  // another cinema's accountant cannot point Fina at those files
  await handle({org, cal, model: model(() => ({name: 'recon_run', input: {pos_file: 'F0001', settlement_files: [{file_id: 'F0002'}]}})), adapters: {telegram: adapter}}, msg('m2', '303', [], '用 F0001 對帳'));
  assert.equal(toolResults[1].is_error, true);
  assert.match(toolResults[1].content, /只能使用你自己傳給我的檔案/);
  // nor reconcile cinema 09 by sending the files themselves
  await handle({org, cal, model: model(run), adapters: {telegram: adapter}}, msg('m3', '303', files, '幫我對這些'));
  assert.match(toolResults[2].content, /沒有 C09 的對帳權限/);
  assert.ok(!existsSync(join(DATA, 'recon', 'R0002.json')));
  // nor see the saved result; the CFO can
  await handle({org, cal, model: model(() => ({name: 'recon_get', input: {}})), adapters: {telegram: adapter}}, msg('m4', '303', [], '有哪些對帳結果'));
  assert.match(toolResults[3].content, /還沒有存檔的對帳結果/);
  await handle({org, cal, model: model(() => ({name: 'recon_get', input: {recon_id: 'R0001'}})), adapters: {telegram: adapter}}, msg('m5', '1', [], '看 R0001'));
  assert.match(toolResults[4].content, /2026-11-12｜信用卡｜金額不符/);
});
