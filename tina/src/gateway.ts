#!/usr/bin/env node
import {createServer} from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import {ImapFlow} from 'imapflow';
import nodemailer from 'nodemailer';
import {Email, parseEmail} from './channels/email.js';
import {Teams, type TeamsActivity} from './channels/teams.js';
import {Telegram} from './channels/telegram.js';
import {type Deps, handle} from './core/router.js';
import {GOOGLE_CALLBACK, googleFromEnv} from './google/client.js';
import {CALLBACK_PATH, portalFromEnv} from './portal/client.js';
import {type HttpAnswer, START_PATH, staffPortalsFromEnv} from './portal/staff.js';
import {type OutboundDeps, flush, tick} from './outbound.js';
import {loadNotifyConfig, loadOrg} from './store.js';

const env = process.env;
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const MAX_BODY = 1024 * 1024; // a Teams activity is small; files are fetched separately

/**
 * Tina's front door. Starts whichever channels have credentials configured:
 *   Telegram  TELEGRAM_BOT_TOKEN                                  (long polling; no public URL needed)
 *   Teams     TEAMS_APP_ID + TEAMS_APP_PASSWORD + TEAMS_TENANT_ID (webhook at POST /webhooks/teams; needs public HTTPS)
 *   Email     EMAIL_ADDRESS + EMAIL_PASSWORD + EMAIL_IMAP_HOST + EMAIL_SMTP_HOST (IMAP polling)
 * and, when PORTAL_MCP_URL is set, the TCS portal connections (the principal's sign-in, Tina's own, and each
 * member of staff's own, started from GET/POST /oauth/portal/start; all come back to GET /oauth/portal/callback;
 * needs public HTTPS),
 * and, when GOOGLE_OAUTH_* and TINA_GOOGLE_ACCOUNT are set, Tina's own Google account
 * (the sign-in comes back to GET /oauth/google/callback, or is finished from the admin command).
 */
const deps: Deps = {org: loadOrg(), model: new Anthropic(), adapters: {}, log};
const started: string[] = [];
try {
  deps.portal = portalFromEnv(env, 'principal'); deps.portalTina = portalFromEnv(env, 'tina');
  if (deps.portal) log(`Portal as the principal: ${deps.portal.status().detail}`);
  if (deps.portalTina) log(`Portal as Tina: ${deps.portalTina.status().detail}`);
  deps.staffPortals = staffPortalsFromEnv(() => deps.org, env);
  if (deps.staffPortals) log(`Portal as staff themselves: ${deps.staffPortals.connected().length} connected`);
} catch (e) { log(`Portal disabled: ${e instanceof Error ? e.message : e}`); }
try { deps.google = googleFromEnv(env); if (deps.google) log(`Google: ${deps.google.status().detail}`); } catch (e) { log(`Google disabled: ${e instanceof Error ? e.message : e}`); }

if (env.TELEGRAM_BOT_TOKEN) {
  const tg = new Telegram(env.TELEGRAM_BOT_TOKEN);
  deps.adapters.telegram = tg;
  void tg.poll((m) => handle(deps, m).then((o) => log(`[telegram] ${m.senderKey} → ${o}`)), undefined, log);
  started.push('telegram');
}

let teams: Teams | undefined;
if (env.TEAMS_APP_ID && env.TEAMS_APP_PASSWORD && env.TEAMS_TENANT_ID) {
  teams = new Teams({appId: env.TEAMS_APP_ID, appPassword: env.TEAMS_APP_PASSWORD, tenantId: env.TEAMS_TENANT_ID});
  deps.adapters.teams = teams;
  started.push('teams');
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
  const url = new URL(req.url ?? '/', 'http://tina.invalid');
  // Sign-ins coming back. These addresses are public, so each page says only what happened and never echoes the request.
  const signIn = url.pathname === CALLBACK_PATH
    // two portal sign-ins share one address; the one-time `state` says which of them this is
    ? ([deps.portalTina, deps.portal].find((p) => p?.expects(url.searchParams.get('state'))) ?? deps.portal)
    : url.pathname === GOOGLE_CALLBACK ? deps.google : undefined;
  // A member of staff connecting their own portal account: Tina's page that names them, its Continue button, and
  // the portal sending them back. Anything that is not one of these falls through to the routes below.
  if ((url.pathname === START_PATH || url.pathname === CALLBACK_PATH) && deps.staffPortals && (req.method === 'GET' || (req.method === 'POST' && url.pathname === START_PATH))) {
    const staff = deps.staffPortals;
    const answer = (a: HttpAnswer) => { res.writeHead(a.status, a.headers); res.end(a.body); };
    const failed = (e: unknown) => { log(`[portal] staff sign-in page failed: ${e instanceof Error ? e.message : e}`); if (!res.headersSent) { res.writeHead(500, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'}); res.end('Something went wrong. Ask Tina for a new link.'); } };
    if (req.method === 'POST') {
      const chunks: Buffer[] = []; let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size > 4096) { res.writeHead(413); res.end(); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { if (size <= 4096) void staff.http('POST', url, new URLSearchParams(Buffer.concat(chunks).toString('utf8'))).then((a) => answer(a ?? {status: 404, headers: {}, body: ''}), failed); });
      return;
    }
    void staff.http('GET', url).then((a) => {
      if (a) { if (url.pathname === CALLBACK_PATH) log(`[portal] staff sign-in ${a.status === 200 ? 'completed' : 'not completed'}`); answer(a); return; }
      if (url.pathname === CALLBACK_PATH) finishSignIn(); else { res.writeHead(404); res.end(); }
    }, failed);
    return;
  }
  if (req.method === 'GET' && signIn) { finishSignIn(); return; }
  function finishSignIn(): void {
    if (!signIn) { res.writeHead(404); res.end(); return; }
    const what = url.pathname === GOOGLE_CALLBACK ? 'google' : 'portal';
    void signIn.completeCallback(url.searchParams).then((r) => r, (e) => ({ok: false, message: `The connection could not be completed: ${e instanceof Error ? e.message : e}`})).then((r) => {
      log(`[${what}] sign-in ${r.ok ? 'completed' : 'not completed'}`);
      res.writeHead(r.ok ? 200 : 400, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'});
      res.end(`${r.message}\n\nYou can close this window.`);
    });
  }
  if (req.method === 'POST' && req.url === '/webhooks/teams' && teams) {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_BODY) { res.writeHead(413); res.end(); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      void (async () => {
        let activity: TeamsActivity;
        try { activity = JSON.parse(Buffer.concat(chunks).toString('utf8')) as TeamsActivity; } catch { res.writeHead(400); res.end(); return; }
        const refused = await teams!.verify(req.headers.authorization, activity).catch((e) => `could not check the token: ${e}`);
        if (refused) { log(`[teams] refused: ${refused}`); res.writeHead(401); res.end(); return; }
        res.writeHead(200); res.end(); // acknowledge immediately; the Connector retries slow webhooks
        if (await teams!.onInvoke(activity)) return; // someone accepted or declined a file Tina offered
        const m = await teams!.toInbound(activity);
        if (m) await handle(deps, m).then((o) => log(`[teams] ${m.senderKey} → ${o}`));
      })().catch((e) => { log(`[teams] handler failed: ${e}`); if (!res.headersSent) { res.writeHead(500); res.end(); } });
    });
    return;
  }
  res.writeHead(404); res.end();
}).on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') { console.error(`\nAnother Tina gateway is already running (port ${port} is in use). Stop the old one first:\n  lsof -ti :${port} | xargs kill\n`); process.exit(1); }
  throw e;
}).listen(port, env.HOST ?? '0.0.0.0', () => log(`Tina gateway listening on :${port} | channels: ${started.join(', ') || 'none configured'}`));

// Outgoing messages: ask approvers about new drafts and send whatever has been approved.
const outbound: OutboundDeps = {org: deps.org, cfg: loadNotifyConfig(), adapters: deps.adapters, log};
deps.onAnswered = () => void flush(outbound).catch((e) => log(`[outbox] flush failed: ${e}`)); // an approval given in chat goes out right away
if (env.TINA_OUTBOUND !== 'off') setInterval(() => void tick(outbound).catch((e) => log(`[outbox] tick failed: ${e}`)), 60_000);
log(`Outgoing messages: ${env.TINA_OUTBOUND === 'off' ? 'off' : `approval ${outbound.cfg.approval}`}`);

if (!started.length) log('No channel credentials found. Set TELEGRAM_BOT_TOKEN, TEAMS_* or EMAIL_* (see .env.example).');
