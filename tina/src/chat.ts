#!/usr/bin/env node
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import Anthropic from '@anthropic-ai/sdk';
import {runAgent} from './core/agent.js';
import {history, remember} from './core/conversations.js';
import {registerFile} from './core/files.js';
import {googleFromEnv} from './google/client.js';
import {portalFromEnv} from './portal/client.js';
import type {Attachment} from './core/types.js';
import {DATA_DIR, loadOrg} from './store.js';
import type {User} from './types.js';

/**
 * Talk to Tina in this terminal, with no channel set up. You choose who you are with --as, which is exactly
 * what the gateway's sender verification decides for real messages.
 *   npm run chat                     as the principal
 *   npm run chat -- --as teacher.1   as a teacher
 * Commands: /file <path> attaches a file to your next message, /as <userId> switches person, /quit leaves.
 */
const MIME: Record<string, string> = {pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', csv: 'text/csv', txt: 'text/plain'};

const org = loadOrg();
const arg = process.argv.indexOf('--as');
const first = org.users.find((u) => u.id === (arg > -1 ? process.argv[arg + 1] : 'principal'));
if (!first) { console.error(`No such user. Available: ${org.users.map((u) => u.id).join(', ')}`); process.exit(1); }
if (!process.env.ANTHROPIC_API_KEY) { console.error('ANTHROPIC_API_KEY is not set. Put the key in tina/.env (see .env.example) and run this again.'); process.exit(1); }

let user: User = first;
const client = new Anthropic();
let portal: ReturnType<typeof portalFromEnv>; let portalTina: ReturnType<typeof portalFromEnv>; let google: ReturnType<typeof googleFromEnv>;
try { portal = portalFromEnv(process.env, 'principal'); portalTina = portalFromEnv(process.env, 'tina'); } catch (e) { console.log(`Portal not available: ${e instanceof Error ? e.message : e}\n`); }
try { google = googleFromEnv(); } catch (e) { console.log(`Google not available: ${e instanceof Error ? e.message : e}\n`); }
const rl = createInterface({input: process.stdin, output: process.stdout});
let pending: Attachment[] = [];
console.log(`You are ${user.name} (${user.id}). Type to talk to Tina; /file <path> attaches a file, /as <userId> switches person, /quit leaves.\n`);

for (;;) {
  const line: string = (await rl.question(`${user.name}> `).catch(() => '/quit')).trim();
  if (!line) continue;
  if (line === '/quit' || line === '/exit') break;
  if (line.startsWith('/as ')) {
    const next = org.users.find((u) => u.id === line.slice(4).trim());
    if (next) { user = next; console.log(`Now ${user.name} (${user.id})\n`); } else console.log(`Not found. Available: ${org.users.map((u) => u.id).join(', ')}\n`);
    continue;
  }
  if (line.startsWith('/file ')) {
    const p = resolve(line.slice(6).trim().replace(/^["']|["']$/g, ''));
    if (!existsSync(p) || !statSync(p).isFile()) { console.log('File not found.\n'); continue; }
    const data = readFileSync(p);
    const mime = MIME[p.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';
    pending.push({id: registerFile(user.id, basename(p), mime, data.length, p, new Date().toISOString()), filename: basename(p), mime: MIME[p.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream', size: data.length, data});
    console.log(`Attached ${basename(p)}; it goes with your next message.\n`);
    continue;
  }
  try {
    const out = await runAgent(client, {org, user, channel: 'local', text: line, attachments: pending, history: history(user.id), portal, portalTina, google});
    remember(user.id, {role: 'user', text: `${line}${pending.length ? `\n[attachments: ${pending.map((a) => a.filename).join(', ')}]` : ''}`, at: new Date().toISOString(), channel: 'local'}, {role: 'assistant', text: out.text, at: new Date().toISOString(), channel: 'local'});
    console.log(`\nTina> ${out.text}\n${out.toolsUsed.length ? `      (used: ${out.toolsUsed.join(', ')})\n` : ''}`);
    for (const f of out.files) { // on a real channel these go as attachments; here they are written to disk
      const dir = join(DATA_DIR, 'chat-files'); mkdirSync(dir, {recursive: true});
      writeFileSync(join(dir, f.filename), f.data);
      console.log(`      (file from Tina saved to ${join(dir, f.filename)})\n`);
    }
  } catch (e) {
    const {explain} = await import('./doctor.js');
    console.log(`\n⚠️  ${explain(e)}\n`);
  }
  pending = [];
}
rl.close();
