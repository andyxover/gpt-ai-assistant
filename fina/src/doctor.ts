#!/usr/bin/env node
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Line} from './channels/line.js';
import {Telegram} from './channels/telegram.js';
import {linkCount} from './core/identity.js';
import {DATA_DIR, loadCalendar, loadNotifyConfig, loadOrg} from './store.js';

/** One line of the setup report. `skip` means that piece is simply not configured. */
export interface Check { name: string; status: 'ok' | 'fail' | 'warn' | 'skip'; detail: string }
type Env = Record<string, string | undefined>;

/** Turn a technical failure into what the person should do about it. */
export function explain(e: unknown): string {
  const err = e as {status?: number; code?: string; message?: string; authenticationFailed?: boolean; responseText?: string; responseCode?: number; cause?: {code?: string}};
  const msg = `${err?.message ?? e} ${err?.responseText ?? ''}`;
  const code = err?.code ?? err?.cause?.code ?? '';
  if (err?.status === 401 || /invalid x-api-key|authentication_error/i.test(msg)) return '金鑰無效。請確認貼上的是完整的金鑰，前後沒有空白或引號。';
  if (err?.status === 403) return '金鑰有效但沒有權限。請確認這把金鑰所屬的工作區可以使用這個模型。';
  if (err?.status === 404) return '找不到這個模型名稱。請拿掉 .env 裡的 FINA_MODEL，或改成帳號可用的模型。';
  if (err?.status === 429 || /credit balance|billing/i.test(msg)) return '帳號額度不足或被限流。請到 Claude Console 確認帳務與用量上限。';
  if (err?.authenticationFailed || err?.responseCode === 535 || /AUTHENTICATIONFAILED|Invalid credentials|Username and Password not accepted|535/i.test(msg)) return '信箱登入被拒。常見原因：(1) 用的是一般密碼而不是「應用程式密碼」；(2) 帳號沒開兩步驟驗證所以無法產生應用程式密碼；(3) 管理員關閉了 IMAP 或應用程式密碼。';
  if (/Unauthorized|401/.test(msg)) return '憑證無效，請重新複製 token。';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '找不到主機。請檢查主機名稱有沒有打錯，以及這台機器能不能上網。';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /timeout/i.test(msg)) return '連不上主機。可能是連接埠錯誤，或防火牆擋住了對外連線。';
  return `未預期的錯誤：${String(err?.message ?? e).slice(0, 200)}`;
}

/** Collaborators the checks talk to; the real ones are wired in `main`, tests pass fakes. */
export interface Probes {
  claude(): Promise<string>;
  telegram(token: string): Promise<string>;
  line(accessToken: string): Promise<string>;
  imap(): Promise<{unseen: number; authserv?: string}>;
  smtp(): Promise<void>;
}

export async function runChecks(env: Env, probe: Probes): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => out.push({name, status, detail});
  const tryIt = async (name: string, fn: () => Promise<string>) => { try { add(name, 'ok', await fn()); } catch (e) { add(name, 'fail', explain(e)); } };

  try {
    const org = loadOrg(); const cal = loadCalendar(); const cfg = loadNotifyConfig();
    add('設定檔', 'ok', `${org.cinemas.length} 家影城、${org.users.length} 位人員、${cal.steps.length} 個結帳步驟；每日訊息 ${cfg.daily.time}，核准模式 ${cfg.approval}`);
    const year = String(new Date().getFullYear() + (new Date().getMonth() >= 10 ? 1 : 0));
    if (org.holidays.filter((h) => h.startsWith(year)).length < 8) add('假日曆', 'warn', `config/org.json 裡 ${year} 年的假日不到 8 天。到期日與燈號會算錯，請依官方辦公日曆表補齊。`);
  } catch (e) { add('設定檔', 'fail', `讀不到 config/ 下的設定：${e instanceof Error ? e.message : e}`); }

  try { mkdirSync(DATA_DIR, {recursive: true}); const f = join(DATA_DIR, '.write-test'); writeFileSync(f, 'ok'); rmSync(f); add('資料目錄', 'ok', `${DATA_DIR} 可寫入；已綁定 ${linkCount()} 個帳號`); } catch { add('資料目錄', 'fail', `${DATA_DIR} 無法寫入，請檢查資料夾權限。`); }

  if (env.ANTHROPIC_API_KEY) await tryIt('Claude', probe.claude); else add('Claude', 'fail', '沒有設定 ANTHROPIC_API_KEY。Fina 沒有它就無法回覆任何訊息。');
  if (env.TELEGRAM_BOT_TOKEN) await tryIt('Telegram', () => probe.telegram(env.TELEGRAM_BOT_TOKEN!)); else add('Telegram', 'skip', '未設定 TELEGRAM_BOT_TOKEN');
  if (env.LINE_CHANNEL_ACCESS_TOKEN && env.LINE_CHANNEL_SECRET) await tryIt('LINE', () => probe.line(env.LINE_CHANNEL_ACCESS_TOKEN!));
  else add('LINE', env.LINE_CHANNEL_ACCESS_TOKEN || env.LINE_CHANNEL_SECRET ? 'fail' : 'skip', env.LINE_CHANNEL_ACCESS_TOKEN || env.LINE_CHANNEL_SECRET ? 'LINE 需要同時設定 LINE_CHANNEL_SECRET 與 LINE_CHANNEL_ACCESS_TOKEN。' : '未設定 LINE_*');

  const mail = ['EMAIL_ADDRESS', 'EMAIL_PASSWORD', 'EMAIL_IMAP_HOST', 'EMAIL_SMTP_HOST'];
  const missing = mail.filter((k) => !env[k]);
  if (missing.length === mail.length) add('Email', 'skip', '未設定 EMAIL_*');
  else if (missing.length) add('Email', 'fail', `還缺：${missing.join('、')}`);
  else {
    try {
      const r = await probe.imap();
      add('Email 收信', 'ok', `登入成功，收件匣有 ${r.unseen} 封未讀。注意：閘道啟動後會處理所有未讀信，並把它們標成已讀。`);
      const trusted = env.EMAIL_TRUSTED_AUTHSERV;
      if (!r.authserv) add('Email 寄件人驗證', 'warn', '收件匣裡找不到帶有 Authentication-Results 的信，無法確認設定。請先寄一封信到這個信箱，再跑一次檢查。');
      else if (!trusted) add('Email 寄件人驗證', 'fail', `沒有設定 EMAIL_TRUSTED_AUTHSERV，所有來信都會被當成未驗證而拒絕。這個信箱的驗證標記來自「${r.authserv}」，請設成這個值。`);
      else if (trusted.toLowerCase() !== r.authserv.toLowerCase()) add('Email 寄件人驗證', 'fail', `EMAIL_TRUSTED_AUTHSERV 設為「${trusted}」，但這個信箱的驗證標記來自「${r.authserv}」。不改的話所有來信都會被拒絕。`);
      else add('Email 寄件人驗證', 'ok', `驗證標記來自 ${r.authserv}，與設定相符`);
    } catch (e) { add('Email 收信', 'fail', explain(e)); }
    try { await probe.smtp(); add('Email 寄信', 'ok', '登入成功'); } catch (e) { add('Email 寄信', 'fail', explain(e)); }
  }
  return out;
}

const ICON = {ok: '✅', fail: '❌', warn: '⚠️ ', skip: '➖'} as const;
export function reportText(checks: Check[]): string {
  const fails = checks.filter((c) => c.status === 'fail').length;
  const channels = checks.filter((c) => ['Telegram', 'LINE', 'Email 收信'].includes(c.name) && c.status === 'ok').length;
  const verdict = fails ? `有 ${fails} 項需要處理。` : channels ? '可以啟動：npm run gateway' : 'Claude 可用，但還沒有任何訊息管道。可以先用 npm run chat 在本機對話。';
  return `${checks.map((c) => `${ICON[c.status]} ${c.name}：${c.detail}`).join('\n')}\n\n${verdict}`;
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
    claude: async () => { const r = await new Anthropic().messages.create({model: MODEL, max_tokens: 16, messages: [{role: 'user', content: 'Reply with the single word: ready'}]}); return `金鑰有效，模型 ${r.model} 有回應`; },
    telegram: async (t) => { const me = await new Telegram(t).me(); return `機器人 @${me.username}（${me.first_name}）。同仁在 Telegram 搜尋這個帳號就能找到 Fina。`; },
    line: async (t) => { const me = await new Line(t).me(); return `官方帳號「${me.displayName}」（${me.basicId}）。記得把 webhook 設為 https://<主機>/webhooks/line`; },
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
  });
  console.log(reportText(checks));
  if (flag === '--send-test' && target) {
    try { await transport().sendMail({from: `"Fina 會計特助" <${env.EMAIL_ADDRESS}>`, to: target, subject: 'Fina 測試信', text: '這是 Fina 的設定檢查寄出的測試信。收到代表寄信功能正常。\n\nFina｜會計特助'}); console.log(`\n✅ 測試信已寄到 ${target}`); } catch (e) { console.log(`\n❌ 測試信寄不出去：${explain(e)}`); }
  }
  process.exit(checks.some((c) => c.status === 'fail') ? 1 : 0);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) void main();
