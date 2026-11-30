import {issueCode, link} from './core/identity.js';
import {allDrafts, decide, retryFailed} from './core/outbox.js';
import {portalFromEnv} from './portal/client.js';
import {loadOrg} from './store.js';

/** Administrator commands: `pair <userId>` issues a chat pairing code; `link email <address> <userId>` registers a mailbox; `portal …` manages the TCS portal sign-in. */
const org = loadOrg();
const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === 'pair' && a) {
  const u = org.users.find((x) => x.id === a);
  if (!u) { console.error(`No such user: ${a}. Available: ${org.users.map((x) => x.id).join(', ')}`); process.exit(1); }
  console.log(`Pairing code ${issueCode(org, a)} (valid for 30 minutes, single use)\nAsk ${u.name} to send these 6 digits to Tina on Telegram or Teams.`);
} else if (cmd === 'link' && (a === 'email' || a === 'telegram' || a === 'teams') && b && c) {
  link(org, a, b, c);
  console.log(`Registered ${a}:${b} → ${c}`);
} else if (cmd === 'portal' && (a === 'connect' || a === 'status' || a === 'disconnect')) {
  try {
    const portal = portalFromEnv();
    if (!portal) throw new Error('PORTAL_MCP_URL is not set. Put the portal\'s MCP address in tina/.env (see .env.example).');
    if (a === 'status') console.log(portal.status().detail);
    else if (a === 'disconnect') console.log(portal.disconnect());
    else {
      const url = await portal.beginConnect();
      console.log(`The PRINCIPAL must open this address in a browser and sign in with their own school Google account.\nWhoever signs in is who Tina will act as in the portal. It works once and expires in 10 minutes.\n\n${url}\n\nThe gateway must be running and reachable at ${portal.redirectUri} for the sign-in to finish.\nAfterwards: npm run admin -- portal status`);
    }
  } catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
} else if (cmd === 'outbox') {
  const list = allDrafts().filter((d) => a === 'all' || d.status === 'pending' || d.status === 'approved' || d.status === 'failed');
  console.log(list.length ? list.map((d) => `${d.id} | ${d.status} | ${d.kind} | to ${d.to} | ${d.subject}${d.error ? ` | error: ${d.error}` : ''}${d.sentVia ? ` | sent via ${d.sentVia}` : ''}\n${d.text}\n`).join('\n') : 'Nothing is waiting. (Add "all" to see the full record.)');
} else if ((cmd === 'approve' || cmd === 'cancel') && a) {
  const r = decide(a === 'all' ? 'all' : process.argv.slice(3), cmd, 'admin', new Date().toISOString());
  console.log(`${cmd === 'approve' ? 'Approved' : 'Cancelled'}: ${r.changed.map((d) => d.id).join(', ') || 'none'}${r.skipped.length ? ` | skipped: ${r.skipped.join(', ')}` : ''}${cmd === 'approve' && r.changed.length ? '\nIf the gateway is running, they go out within a minute.' : ''}`);
} else if (cmd === 'retry') {
  console.log(`Queued again: ${retryFailed().map((d) => d.id).join(', ') || 'none'}`);
} else {
  console.log('Usage:\n  npm run admin -- pair <userId>\n  npm run admin -- link email <address> <userId>\n  npm run admin -- outbox [all]                  list messages awaiting approval or sending\n  npm run admin -- approve <id…|all>\n  npm run admin -- cancel <id…|all>\n  npm run admin -- retry                         resend failed messages\n  npm run admin -- portal connect|status|disconnect   the TCS portal sign-in Tina uses for the principal');
}
