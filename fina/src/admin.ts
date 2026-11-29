import {issueCode, link} from './core/identity.js';
import {loadOrg} from './store.js';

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
} else {
  console.log('用法：\n  npm run admin -- pair <userId>\n  npm run admin -- link email <address> <userId>');
}
