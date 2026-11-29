#!/usr/bin/env node
import {createServer} from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import {ImapFlow} from 'imapflow';
import nodemailer from 'nodemailer';
import {Email, parseEmail} from './channels/email.js';
import {Line, verifySignature} from './channels/line.js';
import {Telegram} from './channels/telegram.js';
import {type Deps, handle} from './core/router.js';
import {type NotifyDeps, flush, tick} from './notify.js';
import {loadCalendar, loadNotifyConfig, loadOrg} from './store.js';

const env = process.env;
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

/**
 * Fina's front door. Starts whichever channels have credentials configured:
 *   Telegram  TELEGRAM_BOT_TOKEN                               (long polling; no public URL needed)
 *   LINE      LINE_CHANNEL_SECRET + LINE_CHANNEL_ACCESS_TOKEN  (webhook at POST /webhooks/line; needs public HTTPS)
 *   Email     EMAIL_ADDRESS + EMAIL_PASSWORD + EMAIL_IMAP_HOST + EMAIL_SMTP_HOST (IMAP polling)
 */
const deps: Deps = {org: loadOrg(), cal: loadCalendar(), model: new Anthropic(), adapters: {}, log};
const started: string[] = [];

if (env.TELEGRAM_BOT_TOKEN) {
  const tg = new Telegram(env.TELEGRAM_BOT_TOKEN);
  deps.adapters.telegram = tg;
  void tg.poll((m) => handle(deps, m).then((o) => log(`[telegram] ${m.senderKey} → ${o}`)), undefined, log);
  started.push('telegram');
}

let line: Line | undefined;
if (env.LINE_CHANNEL_SECRET && env.LINE_CHANNEL_ACCESS_TOKEN) {
  line = new Line(env.LINE_CHANNEL_ACCESS_TOKEN);
  deps.adapters.line = line;
  started.push('line');
}

if (env.EMAIL_ADDRESS && env.EMAIL_PASSWORD && env.EMAIL_IMAP_HOST && env.EMAIL_SMTP_HOST) {
  const self = env.EMAIL_ADDRESS;
  const auth = {user: env.EMAIL_USER ?? self, pass: env.EMAIL_PASSWORD};
  const mailer = nodemailer.createTransport({host: env.EMAIL_SMTP_HOST, port: Number(env.EMAIL_SMTP_PORT ?? 465), secure: (env.EMAIL_SMTP_PORT ?? '465') === '465', auth});
  deps.adapters.email = new Email(mailer, self);
  const every = Number(env.EMAIL_POLL_SECONDS ?? 30) * 1000;
  const check = async () => {
    const imap = new ImapFlow({host: env.EMAIL_IMAP_HOST!, port: Number(env.EMAIL_IMAP_PORT ?? 993), secure: true, auth, logger: false});
    try {
      await imap.connect();
      const lock = await imap.getMailboxLock('INBOX');
      try {
        const unseen = await imap.search({seen: false}, {uid: true});
        for (const uid of unseen || []) {
          const m = await imap.fetchOne(String(uid), {source: true}, {uid: true});
          await imap.messageFlagsAdd(String(uid), ['\\Seen'], {uid: true}); // mark first: a crash must not cause a reply loop
          if (!m || !m.source) continue;
          const inbound = await parseEmail(m.source, String(uid), {self, trustedAuthserv: env.EMAIL_TRUSTED_AUTHSERV});
          if (inbound) void handle(deps, inbound).then((o) => log(`[email] ${inbound.senderKey} → ${o}`)).catch((e) => log(`[email] handler failed: ${e}`));
        }
      } finally { lock.release(); }
      await imap.logout();
    } catch (e) { log(`[email] poll error: ${e}`); }
  };
  void check();
  setInterval(() => void check(), every);
  started.push('email');
}

const port = Number(env.PORT ?? 8787);
createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') { res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify({ok: true, channels: started})); return; }
  if (req.method === 'POST' && req.url === '/webhooks/line' && line) {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (!verifySignature(raw, req.headers['x-line-signature'] as string | undefined, env.LINE_CHANNEL_SECRET!)) { res.writeHead(401); res.end(); return; }
      res.writeHead(200); res.end(); // acknowledge immediately; LINE retries slow webhooks
      void (async () => {
        for (const m of await line!.toInbound(JSON.parse(raw.toString('utf8')))) await handle(deps, m).then((o) => log(`[line] ${m.senderKey} → ${o}`));
      })().catch((e) => log(`[line] handler failed: ${e}`));
    });
    return;
  }
  res.writeHead(404); res.end();
}).on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') { console.error(`\n另一個 Fina 閘道已經在執行（連接埠 ${port} 被占用）。請先關掉舊的再啟動：\n  lsof -ti :${port} | xargs kill\n`); process.exit(1); }
  throw e;
}).listen(port, env.HOST ?? '0.0.0.0', () => log(`Fina gateway listening on :${port}｜channels: ${started.join(', ') || 'none configured'}`));

// Outgoing messages: draft the daily tracking once a day, send whatever has been approved.
const notify: NotifyDeps = {org: deps.org, cal: deps.cal, cfg: loadNotifyConfig(), adapters: deps.adapters, log};
deps.onAnswered = () => void flush(notify).catch((e) => log(`[outbox] flush failed: ${e}`)); // an approval given in chat goes out right away
if (env.FINA_OUTBOUND !== 'off') setInterval(() => void tick(notify).catch((e) => log(`[outbox] tick failed: ${e}`)), 60_000);
log(`Outgoing messages: ${env.FINA_OUTBOUND === 'off' ? 'off' : `daily at ${notify.cfg.daily.time} Taipei on working days, approval ${notify.cfg.approval}`}`);

if (!started.length) log('No channel credentials found. Set TELEGRAM_BOT_TOKEN, LINE_* or EMAIL_* (see .env.example).');
