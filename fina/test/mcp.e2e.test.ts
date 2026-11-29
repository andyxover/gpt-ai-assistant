import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const dataDir = mkdtempSync(join(tmpdir(), 'fina-e2e-'));

async function connect(user?: string) {
  const env: Record<string, string> = {...(process.env as Record<string, string>), FINA_DATA_DIR: dataDir};
  if (user) env.FINA_USER = user; else delete env.FINA_USER;
  const transport = new StdioClientTransport({command: 'npx', args: ['tsx', 'src/server.ts'], env, stderr: 'pipe'});
  const client = new Client({name: 'e2e', version: '0'});
  await client.connect(transport);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await c.callTool({name, arguments: args})) as {isError?: boolean; content: {type: string; text: string}[]};
  return {error: !!r.isError, text: r.content[0].text};
};

test('end to end over MCP: roles, writes and audit trail', async () => {
  const clients: Client[] = [];
  const open = async (u: string) => { const c = await connect(u); clients.push(c); return c; };
  try {
  const cfo = await open('cfo');
  const tools = (await cfo.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ['close_daily_brief', 'close_get_calendar', 'close_get_matrix', 'close_list_delays', 'close_open_period', 'close_review', 'close_update_step', 'whoami']);

  // nothing opened yet
  assert.match((await call(cfo, 'close_get_matrix', {period: '2026-11'})).text, /尚未開立/);
  const opened = await call(cfo, 'close_open_period', {period: '2026-11'});
  assert.equal(opened.error, false);
  assert.match(opened.text, /D0=2026-11-30，14 家影城 × 9 個步驟/);
  assert.match((await call(cfo, 'close_open_period', {period: '2026-11'})).text, /不可重複開立/);
  assert.equal((await call(cfo, 'close_get_matrix', {period: '2026-13'})).error, true); // schema rejects a bad month

  // a cinema accountant reports progress for their own cinema only
  const a3 = await open('acct.c03');
  assert.match((await call(a3, 'whoami')).text, /可查看：C03/);
  const ok = await call(a3, 'close_update_step', {period: '2026-11', cinema_id: 'C03', step_id: 'S1', status: 'done', done_on: '2026-11-25'});
  assert.match(ok.text, /not_started → done（完成日 2026-11-25）/);
  const denied = await call(a3, 'close_update_step', {period: '2026-11', cinema_id: 'C04', step_id: 'S1', status: 'done'});
  assert.equal(denied.error, true);
  assert.match(denied.text, /沒有更新 C04 進度的權限/);
  assert.match((await call(a3, 'close_open_period', {period: '2026-12'})).text, /只有財務長與總部會計/);
  assert.match((await call(a3, 'close_review', {period: '2026-11'})).text, /僅提供財務長/);
  const mine = await call(a3, 'close_get_matrix', {period: '2026-11', as_of: '2026-12-02'});
  assert.match(mine.text, /影城 03/);
  assert.doesNotMatch(mine.text, /影城 04/);

  // executives can read but not write
  const gm = await open('gm');
  assert.equal((await call(gm, 'close_update_step', {period: '2026-11', cinema_id: 'C03', step_id: 'S2', status: 'done'})).error, true);
  assert.equal((await call(gm, 'close_review', {period: '2026-11', as_of: '2026-12-02'})).error, false);

  // the CFO sees everything, including the delays that follow from the above
  const delays = await call(cfo, 'close_list_delays', {period: '2026-11', as_of: '2026-11-27'});
  assert.match(delays.text, /影城 01｜S1/);
  assert.doesNotMatch(delays.text, /影城 03｜S1/); // C03 reported S1 done
  assert.match((await call(cfo, 'close_daily_brief', {period: '2026-11', as_of: '2026-11-27'})).text, /月結每日追蹤/);

  // every write and every refusal is in the audit trail with the real identity
  const log = readFileSync(join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.tool === 'mcp:close_open_period' && e.user === 'cfo' && e.ok));
  assert.ok(log.some((e) => e.tool === 'mcp:close_update_step' && e.user === 'acct.c03' && e.ok));
  assert.ok(log.some((e) => e.tool === 'mcp:close_update_step' && e.user === 'acct.c03' && !e.ok && /C04/.test(e.error)));
  assert.ok(log.some((e) => e.tool === 'mcp:close_update_step' && e.user === 'gm' && !e.ok));

  } finally {
    await Promise.all(clients.map((c) => c.close())); // never leave server processes behind, even on failure
  }
});

test('the server refuses to start without an identity', async () => {
  await assert.rejects(connect(undefined));
});
