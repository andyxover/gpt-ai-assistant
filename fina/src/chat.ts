#!/usr/bin/env node
import {existsSync, readFileSync, statSync} from 'node:fs';
import {basename, resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import Anthropic from '@anthropic-ai/sdk';
import {runAgent} from './core/agent.js';
import {history, remember} from './core/conversations.js';
import {registerFile} from './core/files.js';
import type {Attachment} from './core/types.js';
import {loadCalendar, loadOrg} from './store.js';
import type {User} from './types.js';

/**
 * Talk to Fina in this terminal, with no channel set up. You choose who you are with --as, which is exactly
 * what the gateway's sender verification decides for real messages.
 *   npm run chat                    as the CFO
 *   npm run chat -- --as acct.c03   as cinema 03's accountant
 * Commands: /file <path> attaches a file to your next message, /as <userId> switches person, /quit leaves.
 */
const MIME: Record<string, string> = {pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', csv: 'text/csv', txt: 'text/plain'};

const org = loadOrg();
const cal = loadCalendar();
const arg = process.argv.indexOf('--as');
const first = org.users.find((u) => u.id === (arg > -1 ? process.argv[arg + 1] : 'cfo'));
if (!first) { console.error(`找不到這位使用者。可用：${org.users.map((u) => u.id).join(', ')}`); process.exit(1); }
if (!process.env.ANTHROPIC_API_KEY) { console.error('還沒有設定 ANTHROPIC_API_KEY。請把金鑰放進 fina/.env（參考 .env.example），再執行一次。'); process.exit(1); }

let user: User = first;
const client = new Anthropic();
const rl = createInterface({input: process.stdin, output: process.stdout});
let pending: Attachment[] = [];
console.log(`你現在是 ${user.name}（${user.id}）。直接打字跟 Fina 說話；/file <路徑> 附檔、/as <userId> 換人、/quit 離開。\n`);

for (;;) {
  const line: string = (await rl.question(`${user.name}> `).catch(() => '/quit')).trim();
  if (!line) continue;
  if (line === '/quit' || line === '/exit') break;
  if (line.startsWith('/as ')) {
    const next = org.users.find((u) => u.id === line.slice(4).trim());
    if (next) { user = next; console.log(`已切換為 ${user.name}（${user.id}）\n`); } else console.log(`找不到。可用：${org.users.map((u) => u.id).join(', ')}\n`);
    continue;
  }
  if (line.startsWith('/file ')) {
    const p = resolve(line.slice(6).trim().replace(/^["']|["']$/g, ''));
    if (!existsSync(p) || !statSync(p).isFile()) { console.log('找不到這個檔案。\n'); continue; }
    const data = readFileSync(p);
    const mime = MIME[p.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';
    pending.push({id: registerFile(user.id, basename(p), mime, data.length, p, new Date().toISOString()), filename: basename(p), mime: MIME[p.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream', size: data.length, data});
    console.log(`已附上 ${basename(p)}，會跟下一則訊息一起送出。\n`);
    continue;
  }
  try {
    const out = await runAgent(client, {org, cal, user, channel: 'local', text: line, attachments: pending, history: history(user.id)});
    remember(user.id, {role: 'user', text: `${line}${pending.length ? `\n[附件：${pending.map((a) => a.filename).join('、')}]` : ''}`, at: new Date().toISOString(), channel: 'local'}, {role: 'assistant', text: out.text, at: new Date().toISOString(), channel: 'local'});
    console.log(`\nFina> ${out.text}\n${out.toolsUsed.length ? `      （用了：${out.toolsUsed.join('、')}）\n` : ''}`);
  } catch (e) {
    const {explain} = await import('./doctor.js');
    console.log(`\n⚠️  ${explain(e)}\n`);
  }
  pending = [];
}
rl.close();
