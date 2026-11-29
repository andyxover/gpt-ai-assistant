import {issueCode, link} from './core/identity.js';
import {allDrafts, decide, retryFailed} from './core/outbox.js';
import {compose, generate} from './notify.js';
import {todayISO} from './calendar.js';
import {loadCalendar, loadNotifyConfig, loadOrg} from './store.js';

/** Administrator commands: `pair <userId>` issues a chat pairing code; `link email <address> <userId>` registers a mailbox. */
const org = loadOrg();
const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === 'pair' && a) {
  const u = org.users.find((x) => x.id === a);
  if (!u) { console.error(`找不到使用者 ${a}。可用：${org.users.map((x) => x.id).join(', ')}`); process.exit(1); }
  console.log(`綁定碼 ${issueCode(org, a)}（30 分鐘內有效，限用一次）\n請 ${u.name} 在 Telegram 或 LINE 把這 6 位數字傳給 Fina。`);
} else if (cmd === 'link' && (a === 'email' || a === 'telegram' || a === 'line') && b && c) {
  link(org, a, b, c);
  console.log(`已登記 ${a}:${b} → ${c}`);
} else if (cmd === 'outbox') {
  const list = allDrafts().filter((d) => a === 'all' || d.status === 'pending' || d.status === 'approved' || d.status === 'failed');
  console.log(list.length ? list.map((d) => `${d.id}｜${d.status}｜${d.kind}｜給 ${d.to}｜${d.subject}${d.error ? `｜錯誤：${d.error}` : ''}${d.sentVia ? `｜已由 ${d.sentVia} 送出` : ''}\n${d.text}\n`).join('\n') : '沒有待處理的訊息。（加上 all 可看全部紀錄）');
} else if ((cmd === 'approve' || cmd === 'cancel') && a) {
  const r = decide(a === 'all' ? 'all' : process.argv.slice(3), cmd, 'admin', new Date().toISOString());
  console.log(`${cmd === 'approve' ? '已核准' : '已取消'}：${r.changed.map((d) => d.id).join('、') || '無'}${r.skipped.length ? `｜略過：${r.skipped.join('、')}` : ''}${cmd === 'approve' && r.changed.length ? '\n閘道執行中的話，一分鐘內送出。' : ''}`);
} else if (cmd === 'retry') {
  console.log(`重新排入：${retryFailed().map((d) => d.id).join('、') || '無'}`);
} else if (cmd === 'notify' && (a === 'preview' || a === 'draft')) {
  const asOf = b ?? todayISO();
  const cal = loadCalendar(); const cfg = loadNotifyConfig();
  const list = a === 'preview' ? compose(org, cal, cfg, asOf) : generate(org, cal, cfg, asOf);
  console.log(list.length ? list.map((d) => `${'id' in d ? `${d.id}｜` : ''}${d.kind}｜給 ${d.to}｜${d.status === 'approved' ? '不需核准' : '需核准'}｜${d.subject}\n${d.text}\n`).join('\n') : `${asOf} 沒有要送的訊息（沒有進行中的結帳期間，或今天的已經產生過）。`);
  if (a === 'preview') console.log('（預覽，未儲存、未送出）');
} else {
  console.log('用法：\n  npm run admin -- pair <userId>\n  npm run admin -- link email <address> <userId>\n  npm run admin -- notify preview [YYYY-MM-DD]   預覽今天會送出的訊息，不儲存\n  npm run admin -- notify draft [YYYY-MM-DD]     立即產生草稿\n  npm run admin -- outbox [all]                  列出待核准／待送出的訊息\n  npm run admin -- approve <編號…|all>\n  npm run admin -- cancel <編號…|all>\n  npm run admin -- retry                         重送失敗的訊息');
}
