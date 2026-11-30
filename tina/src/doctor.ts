#!/usr/bin/env node
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Teams} from './channels/teams.js';
import {Telegram} from './channels/telegram.js';
import {linkCount} from './core/identity.js';
import {googleFromEnv} from './google/client.js';
import {Portal} from './portal/client.js';
import {secretKey} from './portal/vault.js';
import {DATA_DIR, loadNotifyConfig, loadOrg, loadPortalReadTools} from './store.js';

/** One line of the setup report. `skip` means that piece is simply not configured. */
export interface Check { name: string; status: 'ok' | 'fail' | 'warn' | 'skip'; detail: string }
type Env = Record<string, string | undefined>;

/** Turn a technical failure into what the person should do about it. */
export function explain(e: unknown): string {
  const err = e as {status?: number; code?: string; message?: string; authenticationFailed?: boolean; responseText?: string; responseCode?: number; cause?: {code?: string}};
  const msg = `${err?.message ?? e} ${err?.responseText ?? ''}`;
  const code = err?.code ?? err?.cause?.code ?? '';
  if (/teams token/i.test(msg)) {
    if (/invalid_client|AADSTS7000215|AADSTS7000222/i.test(msg)) return 'Microsoft rejected the client secret. Check TEAMS_APP_PASSWORD is the secret value (not its ID) and has not expired.';
    if (/unauthorized_client|AADSTS700016|AADSTS90002|invalid_request/i.test(msg)) return 'Microsoft does not know this app in this tenant. Check TEAMS_APP_ID and TEAMS_TENANT_ID match the bot\'s Configuration page, and that the bot is single-tenant.';
    return `Microsoft refused to issue a token: ${msg.slice(0, 200)}`;
  }
  if (err?.status === 401 || /invalid x-api-key|authentication_error/i.test(msg)) return 'The key is not valid. Check you pasted the whole key, with no spaces or quotes around it.';
  if (err?.status === 403) return 'The key is valid but not permitted. Check that its workspace may use this model.';
  if (err?.status === 404) return 'Model name not found. Remove TINA_MODEL from .env, or set it to a model the account can use.';
  if (err?.status === 429 || /credit balance|billing/i.test(msg)) return 'The account is out of credit or rate limited. Check billing and usage limits in the Claude Console.';
  if (err?.authenticationFailed || err?.responseCode === 535 || /AUTHENTICATIONFAILED|Invalid credentials|Username and Password not accepted|535/i.test(msg)) return 'The mailbox refused the login. Common causes: (1) a normal password was used instead of an app password; (2) two-step verification is off, so no app password can exist; (3) an administrator disabled IMAP or app passwords.';
  if (/Unauthorized|401/.test(msg)) return 'The credential is not valid; copy the token again.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Host not found. Check the host name for typos and that this machine has internet access.';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /timeout/i.test(msg)) return 'Could not connect to the host. The port may be wrong, or a firewall is blocking outgoing connections.';
  return `Unexpected error: ${String(err?.message ?? e).slice(0, 200)}`;
}

/** Collaborators the checks talk to; the real ones are wired in `main`, tests pass fakes. */
export interface Probes {
  claude(): Promise<string>;
  telegram(token: string): Promise<string>;
  teams(): Promise<string>;
  imap(): Promise<{unseen: number; authserv?: string}>;
  smtp(): Promise<void>;
  /** reaches the portal and, when signed in, lists its tools */
  portal?(): Promise<{server: string; connected: boolean; detail: string; tools?: string[]}>;
  /** Tina's own portal account, used for general look-ups */
  portalTina?(): Promise<{connected: boolean; detail: string}>;
  /** how many staff have connected their own portal account, out of how many could */
  portalStaff?(): Promise<{connected: number; of: number}>;
  /** Tina's Google account: is she signed in, and can she reach what has been shared with her */
  google?(): Promise<GoogleProbe>;
}
export interface GoogleProbe { connected: boolean; detail: string; /** her role on the principal's calendar, or why it could not be read */ calendar?: {role?: string; error?: string}; /** folders she can work in */ folders?: {count?: number; readOnly?: number; error?: string}; mail?: {error?: string} }

export async function runChecks(env: Env, probe: Probes): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => out.push({name, status, detail});
  const tryIt = async (name: string, fn: () => Promise<string>) => { try { add(name, 'ok', await fn()); } catch (e) { add(name, 'fail', explain(e)); } };

  try {
    const org = loadOrg(); const cfg = loadNotifyConfig();
    add('Config', 'ok', `${org.users.length} people; outgoing-message approval ${cfg.approval}, approvers: ${cfg.approverRoles.join(', ')}`);
    if (/demo/i.test(org.name) || org.users.some((u) => /demo/i.test(u.name))) add('Staff list', 'warn', 'config/org.json still contains demo people. Replace it with the real staff list before going live.');
  } catch (e) { add('Config', 'fail', `Could not read the files under config/: ${e instanceof Error ? e.message : e}`); }

  try { mkdirSync(DATA_DIR, {recursive: true}); const f = join(DATA_DIR, '.write-test'); writeFileSync(f, 'ok'); rmSync(f); add('Data folder', 'ok', `${DATA_DIR} is writable; ${linkCount()} account(s) linked`); } catch { add('Data folder', 'fail', `${DATA_DIR} is not writable; check the folder permissions.`); }

  if (env.ANTHROPIC_API_KEY) await tryIt('Claude', probe.claude); else add('Claude', 'fail', 'ANTHROPIC_API_KEY is not set. Tina cannot answer anything without it.');
  if (env.TELEGRAM_BOT_TOKEN) await tryIt('Telegram', () => probe.telegram(env.TELEGRAM_BOT_TOKEN!)); else add('Telegram', 'skip', 'TELEGRAM_BOT_TOKEN not set');

  const teams = ['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID'];
  const noTeams = teams.filter((k) => !env[k]);
  if (noTeams.length === teams.length) add('Teams', 'skip', 'TEAMS_* not set');
  else if (noTeams.length) add('Teams', 'fail', `Still missing: ${noTeams.join(', ')}`);
  else await tryIt('Teams', probe.teams);

  const mail = ['EMAIL_ADDRESS', 'EMAIL_PASSWORD', 'EMAIL_IMAP_HOST', 'EMAIL_SMTP_HOST'];
  const missing = mail.filter((k) => !env[k]);
  if (missing.length === mail.length) add('Email', 'skip', 'EMAIL_* not set');
  else if (missing.length) add('Email', 'fail', `Still missing: ${missing.join(', ')}`);
  else {
    try {
      const r = await probe.imap();
      add('Email receiving', 'ok', `Signed in; ${r.unseen} unread in the inbox. Note: once the gateway starts it handles every unread message and marks it read.`);
      const trusted = env.EMAIL_TRUSTED_AUTHSERV;
      if (!r.authserv) add('Email sender check', 'warn', 'No message in the inbox carries Authentication-Results, so the setting cannot be confirmed. Send one email to this mailbox and run the check again.');
      else if (!trusted) add('Email sender check', 'fail', `EMAIL_TRUSTED_AUTHSERV is not set, so every incoming email would be refused as unverified. This mailbox is stamped by "${r.authserv}"; set it to that value.`);
      else if (trusted.toLowerCase() !== r.authserv.toLowerCase()) add('Email sender check', 'fail', `EMAIL_TRUSTED_AUTHSERV is "${trusted}", but this mailbox is stamped by "${r.authserv}". Unless changed, every incoming email will be refused.`);
      else add('Email sender check', 'ok', `Stamped by ${r.authserv}, matching the setting`);
    } catch (e) { add('Email receiving', 'fail', explain(e)); }
    try { await probe.smtp(); add('Email sending', 'ok', 'Signed in'); } catch (e) { add('Email sending', 'fail', explain(e)); }
  }
  if (!env.PORTAL_MCP_URL) add('Portal', 'skip', 'PORTAL_MCP_URL not set');
  else {
    let keyOk = true;
    try { secretKey(env.TINA_SECRET_KEY); } catch (e) { keyOk = false; add('Portal key', 'fail', e instanceof Error ? e.message : String(e)); }
    if (!/^https:\/\//.test(env.TINA_PUBLIC_URL ?? '')) add('Portal sign-in address', 'fail', 'TINA_PUBLIC_URL must be Tina\'s public https address (for example https://tina.example.org). The portal sends the principal\'s sign-in back to it.');
    if (keyOk && probe.portal) {
      try {
        const r = await probe.portal();
        if (!r.connected) add('Portal', 'warn', `Reached ${r.server}. ${r.detail} Connect with: npm run admin -- portal connect`);
        else {
          const read = loadPortalReadTools();
          const tools = r.tools ?? [];
          add('Portal', 'ok', `Reached ${r.server}. ${r.detail} ${tools.length} tools: ${tools.filter((t) => read.has(t)).length} run straight away as look-ups, ${tools.filter((t) => !read.has(t)).length} need the principal's confirmation.`);
        }
      } catch (e) { add('Portal', 'fail', e instanceof Error ? e.message : String(e)); }
    }
    if (keyOk && probe.portalTina) {
      try {
        const r = await probe.portalTina();
        add('Portal as Tina', r.connected ? 'ok' : 'warn', r.connected ? `${r.detail} General look-ups are made under Tina's own portal account.` : `${r.detail} Optional: until Tina's own portal account is connected, every look-up is made as the principal. Connect with: npm run admin -- portal connect tina`);
      } catch (e) { add('Portal as Tina', 'fail', e instanceof Error ? e.message : String(e)); }
    }
    if (keyOk && probe.portalStaff) {
      try {
        const r = await probe.portalStaff();
        add('Portal as staff', 'ok', `${r.connected} of ${r.of} staff have connected their own portal account. Each asks Tina to "connect my portal"; she answers them only with what their own account may see.`);
      } catch (e) { add('Portal as staff', 'fail', e instanceof Error ? e.message : String(e)); }
    }
  }

  const g = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'TINA_GOOGLE_ACCOUNT'];
  const noG = g.filter((k) => !env[k]);
  if (noG.length === g.length) add('Google', 'skip', 'GOOGLE_OAUTH_* and TINA_GOOGLE_ACCOUNT not set');
  else if (noG.length) add('Google', 'fail', `Still missing: ${noG.join(', ')}`);
  else {
    let ready = true;
    try { secretKey(env.TINA_SECRET_KEY); googleFromEnv(env); } catch (e) { ready = false; add('Google', 'fail', e instanceof Error ? e.message : String(e)); }
    if (ready && probe.google) {
      try {
        const r = await probe.google();
        if (!r.connected) add('Google', 'warn', `${r.detail} Connect with: npm run admin -- google connect${/^https:\/\//.test(env.TINA_PUBLIC_URL ?? '') ? '' : ' --loopback'}`);
        else {
          add('Google', 'ok', r.detail);
          if (r.mail?.error) add('Google mail', 'fail', `Tina's mailbox could not be read: ${r.mail.error}`); else add('Google mail', 'ok', `Tina can read and send from ${env.TINA_GOOGLE_ACCOUNT}`);
          if (!env.GOOGLE_PRINCIPAL_CALENDAR_ID) add('Google calendar', 'warn', 'GOOGLE_PRINCIPAL_CALENDAR_ID is not set, so Tina has no calendar to work on. Set it to the principal\'s school email address.');
          else if (r.calendar?.error) add('Google calendar', 'fail', `Tina cannot open the principal's calendar (${r.calendar.error}). The principal must share it with ${env.TINA_GOOGLE_ACCOUNT}: Calendar settings, "Share with specific people", permission "Make changes to events".`);
          else if (r.calendar?.role !== 'writer' && r.calendar?.role !== 'owner') add('Google calendar', 'fail', `The principal's calendar is shared with Tina as "${r.calendar?.role}", so she can read it but not book. The principal must change her permission to "Make changes to events".`);
          else add('Google calendar', 'ok', `Tina can read and book on ${env.GOOGLE_PRINCIPAL_CALENDAR_ID}`);
          if (r.folders?.error) add('Google Drive', 'fail', `Drive could not be read: ${r.folders.error}`);
          else if (!r.folders?.count) add('Google Drive', 'warn', `No Drive folder or shared drive is shared with ${env.TINA_GOOGLE_ACCOUNT} yet, so she has nowhere to file documents.`);
          else add('Google Drive', r.folders.readOnly ? 'warn' : 'ok', `${r.folders.count} folder(s) ${env.GOOGLE_DRIVE_FOLDERS ? 'named in GOOGLE_DRIVE_FOLDERS' : 'shared with Tina'}${r.folders.readOnly ? `; ${r.folders.readOnly} of them read-only, so she cannot file there until she is made an editor` : ', all open for filing'}`);
        }
      } catch (e) { add('Google', 'fail', e instanceof Error ? e.message : String(e)); }
    }
  }
  return out;
}

const ICON = {ok: '✅', fail: '❌', warn: '⚠️ ', skip: '➖'} as const;
export function reportText(checks: Check[]): string {
  const fails = checks.filter((c) => c.status === 'fail').length;
  const channels = checks.filter((c) => ['Telegram', 'Teams', 'Email receiving'].includes(c.name) && c.status === 'ok').length;
  const verdict = fails ? `${fails} item(s) need attention.` : channels ? 'Ready to start: npm run gateway' : 'Claude works, but no message channel is set up yet. You can still talk to Tina locally with npm run chat.';
  return `${checks.map((c) => `${ICON[c.status]} ${c.name}: ${c.detail}`).join('\n')}\n\n${verdict}`;
}

async function main(): Promise<void> {
  const env = process.env;
  const [flag, target] = process.argv.slice(2);
  const {default: Anthropic} = await import('@anthropic-ai/sdk');
  const {ImapFlow} = await import('imapflow');
  const {default: nodemailer} = await import('nodemailer');
  const {simpleParser} = await import('mailparser');
  const {MODEL} = await import('./core/agent.js');
  const auth = {user: env.EMAIL_USER ?? env.EMAIL_ADDRESS ?? '', pass: env.EMAIL_PASSWORD ?? ''};
  const transport = () => nodemailer.createTransport({host: env.EMAIL_SMTP_HOST, port: Number(env.EMAIL_SMTP_PORT ?? 465), secure: (env.EMAIL_SMTP_PORT ?? '465') === '465', auth});
  const checks = await runChecks(env, {
    claude: async () => { const r = await new Anthropic().messages.create({model: MODEL, max_tokens: 16, messages: [{role: 'user', content: 'Reply with the single word: ready'}]}); return `Key is valid; model ${r.model} answered`; },
    telegram: async (t) => { const me = await new Telegram(t).me(); return `Bot @${me.username} (${me.first_name}). Staff find Tina by searching for this account in Telegram.`; },
    teams: async () => { await new Teams({appId: env.TEAMS_APP_ID!, appPassword: env.TEAMS_APP_PASSWORD!, tenantId: env.TEAMS_TENANT_ID!}).me(); return 'Microsoft accepted the app ID, secret and tenant. This does not test incoming messages: set the bot\'s messaging endpoint to https://<host>/webhooks/teams and send Tina a message in Teams.'; },
    imap: async () => {
      const imap = new ImapFlow({host: env.EMAIL_IMAP_HOST!, port: Number(env.EMAIL_IMAP_PORT ?? 993), secure: true, auth, logger: false});
      await imap.connect();
      const lock = await imap.getMailboxLock('INBOX');
      try {
        const unseen = (await imap.search({seen: false}, {uid: true})) || [];
        const all = (await imap.search({all: true}, {uid: true})) || [];
        let authserv: string | undefined;
        for (const uid of all.slice(-5).reverse()) { // read-only peek at the newest few messages
          const m = await imap.fetchOne(String(uid), {headers: ['authentication-results']}, {uid: true});
          const h = m && m.headers ? (await simpleParser(m.headers)).headers.get('authentication-results') : undefined;
          const first = (Array.isArray(h) ? h[0] : h) as string | undefined;
          if (first) { authserv = String(first).split(';')[0].trim().split(/\s+/)[0]; break; }
        }
        return {unseen: unseen.length, authserv};
      } finally { lock.release(); await imap.logout(); }
    },
    smtp: async () => { await transport().verify(); },
    portal: async () => {
      const p = new Portal({mcpUrl: env.PORTAL_MCP_URL!, publicUrl: env.TINA_PUBLIC_URL, key: secretKey(env.TINA_SECRET_KEY)});
      const info = await p.initialize();
      const s = p.status();
      return {server: `${info.name} ${info.version}`.trim(), connected: s.state === 'connected', detail: s.detail, tools: s.state === 'connected' ? (await p.listTools(true)).map((t) => t.name) : undefined};
    },
    portalTina: async () => {
      const s = new Portal({profile: 'tina', mcpUrl: env.PORTAL_MCP_URL!, publicUrl: env.TINA_PUBLIC_URL, key: secretKey(env.TINA_SECRET_KEY)}).status();
      return {connected: s.state === 'connected', detail: s.detail};
    },
    portalStaff: async () => {
      const {staffPortalsFromEnv} = await import('./portal/staff.js');
      const org = loadOrg();
      const staff = staffPortalsFromEnv(() => org, env);
      if (!staff) throw new Error('Staff cannot connect their own portal account until TINA_PUBLIC_URL is Tina\'s public https address.');
      return {connected: staff.connected().length, of: org.users.filter((u) => u.role !== 'principal').length};
    },
    google: async () => {
      const g = googleFromEnv(env)!;
      const s = g.status();
      if (s.state !== 'connected') return {connected: false, detail: s.detail};
      const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
      const {listEvents} = await import('./google/calendar.js');
      const {folders} = await import('./google/drive.js');
      const now = new Date();
      return {
        connected: true, detail: s.detail,
        mail: await g.call('GET', 'https://gmail.googleapis.com/gmail/v1/users/me/profile').then(() => ({}), (e) => ({error: why(e)})),
        calendar: g.settings.calendarId ? await listEvents(g, {from: now.toISOString(), to: new Date(now.getTime() + 24 * 3600_000).toISOString(), max: 1}).then((r) => ({role: r.accessRole}), (e) => ({error: why(e)})) : undefined,
        folders: await folders(g).then((f) => ({count: f.length, readOnly: f.filter((x) => !x.canAdd).length}), (e) => ({error: why(e)})),
      };
    },
  });
  console.log(reportText(checks));
  if (flag === '--send-test' && target) {
    try { await transport().sendMail({from: `"Tina 校長特助" <${env.EMAIL_ADDRESS}>`, to: target, subject: 'Tina test email', text: 'This is a test email from Tina\'s setup check. Receiving it means sending works.\n\nTina｜校長特助'}); console.log(`\n✅ Test email sent to ${target}`); } catch (e) { console.log(`\n❌ Could not send the test email: ${explain(e)}`); }
  }
  process.exit(checks.some((c) => c.status === 'fail') ? 1 : 0);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) void main();
