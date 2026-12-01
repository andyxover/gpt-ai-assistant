import {readFileSync} from 'node:fs';
import {issueCode, link, resolveUser} from './core/identity.js';
import {importStaff, readStaffList, saveStaff} from './staff.js';
import {allDrafts, decide, retryFailed} from './core/outbox.js';
import {createServer} from 'node:http';
import {createInterface} from 'node:readline';
import {GOOGLE_CALLBACK, googleFromEnv} from './google/client.js';
import {portalFromEnv} from './portal/client.js';
import {loadOrg} from './store.js';

/** Administrator commands: `pair <userId>` issues a chat pairing code; `link email <address> <userId>` registers a mailbox; `portal …` manages the TCS portal sign-ins; `google …` manages Tina's own Google sign-in. */
const org = loadOrg();
const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === 'pair' && a) {
  const u = org.users.find((x) => x.id === a);
  if (!u) { console.error(`No such user: ${a}. Available: ${org.users.map((x) => x.id).join(', ')}`); process.exit(1); }
  console.log(`Pairing code ${issueCode(org, a)} (valid for 30 minutes, single use)\nAsk ${u.name} to send these 6 digits to Tina on Telegram or Teams.`);
} else if (cmd === 'link' && (a === 'email' || a === 'telegram' || a === 'teams') && b && c) {
  link(org, a, b, c);
  console.log(`Registered ${a}:${b} → ${c}`);
} else if (cmd === 'staff' && a === 'import' && b) {
  // One person per line: email,name,role. Adds them to the staff list and registers their email address.
  try {
    const plan = readStaffList(readFileSync(b, 'utf8'));
    if (plan.problems.length) throw new Error(`Nothing was changed. Fix these and run it again:\n${plan.problems.join('\n')}`);
    if (!plan.rows.length) throw new Error('The file has no people in it. Each line is: email,name,role');
    const r = importStaff(org, plan.rows, (e) => resolveUser(org, 'email', e));
    saveStaff(r);
    console.log(`${plan.rows.length} people on the list: ${r.added.length} added, ${r.updated.length} updated, ${plan.rows.length - r.added.length - r.updated.length} unchanged. Their email addresses are registered.\nRestart Tina for the new staff list to take effect: tina restart`);
  } catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
} else if (cmd === 'staff' && a === 'list') {
  console.log(org.users.map((u) => `${u.id} | ${u.name} | ${u.role}`).join('\n'));
} else if (cmd === 'portal' && (a === 'connect' || a === 'status' || a === 'disconnect')) {
  // `portal connect` is the principal's sign-in; `portal connect tina` is Tina's own portal account.
  try {
    const {staffPortalsFromEnv} = await import('./portal/staff.js');
    // A member of staff's own sign-in is named by their id, or `user:<id>` when the id is "tina" or "principal".
    const staffUser = b && (b.startsWith('user:') ? org.users.find((u) => u.id === b.slice(5)) : b !== 'tina' && b !== 'principal' ? org.users.find((u) => u.id === b) : undefined);
    if (b && b !== 'tina' && b !== 'principal' && !(a === 'disconnect' && staffUser && staffUser.role !== 'principal')) throw new Error(a === 'disconnect' ? `No member of staff with the id "${b}". Use: portal disconnect [tina|<userId>]` : 'Use: portal connect|status [tina]   (staff connect their own account by asking Tina to "connect my portal")');
    const one = (who: 'principal' | 'tina') => { const p = portalFromEnv(process.env, who); if (!p) throw new Error('PORTAL_MCP_URL is not set. Put the portal\'s MCP address in tina/.env (see .env.example).'); return p; };
    if (a === 'status') {
      for (const who of b ? [b as 'principal' | 'tina'] : ['principal', 'tina'] as const) console.log(`${who === 'tina' ? 'As Tina herself' : 'As the principal'}: ${one(who).status().detail}`);
      if (!b) {
        const staff = staffPortalsFromEnv(() => org);
        const list = staff?.connected() ?? [];
        console.log(staff ? `Staff who connected their own account: ${list.length}${list.map((u) => `\n  ${u.id} | ${u.name} | since ${u.since}`).join('')}` : 'Staff cannot connect their own account until TINA_PUBLIC_URL is set.');
      }
    } else if (a === 'disconnect' && staffUser) {
      const staff = staffPortalsFromEnv(() => org);
      if (!staff) throw new Error('PORTAL_MCP_URL and TINA_PUBLIC_URL must be set in tina/.env.');
      console.log(`${staffUser.name} (${staffUser.id}): ${staff.disconnect(staffUser, {id: 'admin', role: 'admin'}, 'admin')}`);
    } else if (a === 'disconnect') console.log(one(b === 'tina' ? 'tina' : 'principal').disconnect());
    else {
      const who = b === 'tina' ? 'tina' : 'principal';
      const portal = one(who);
      const pages = staffPortalsFromEnv(() => org);
      if (!pages) throw new Error('TINA_PUBLIC_URL must be set to Tina\'s public https address in tina/.env. The portal sends the sign-in back to Tina there.');
      const {url} = pages.issueProfileLink(who);
      const rules = 'It opens a page of Tina\'s that says who the connection is for. The same person must press Continue, sign in at the portal, and press Connect, all in that one browser: a sign-in that comes back in a different browser is refused.\nThe link works once and expires in 10 minutes.';
      console.log(who === 'tina'
        ? `Open this address in a browser signed in as TINA'S OWN school Google account, and sign in to the portal as her.\nWhoever signs in is who the portal will record for Tina's general look-ups.\n${rules}\n\n${url}\n\nThe gateway must be running and reachable at ${portal.redirectUri} for the sign-in to finish.\nAfterwards: npm run admin -- portal status`
        : `The PRINCIPAL must open this address in a browser and sign in with their own school Google account.\nWhoever signs in is who Tina will act as in the portal. Give the link to the principal only.\n${rules}\n\n${url}\n\nThe gateway must be running and reachable at ${portal.redirectUri} for the sign-in to finish.\nAfterwards: npm run admin -- portal status`);
    }
  } catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
} else if (cmd === 'google' && (a === 'connect' || a === 'status' || a === 'disconnect')) {
  try {
    const google = googleFromEnv();
    if (!google) throw new Error('Google is not set up. Put GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and TINA_GOOGLE_ACCOUNT in tina/.env (see .env.example).');
    if (a === 'status') console.log(google.status().detail);
    else if (a === 'disconnect') console.log(await google.disconnect());
    else if (b !== '--loopback' && process.env.TINA_PUBLIC_URL) {
      const url = google.beginConnect('gateway');
      console.log(`Open this address in a browser signed in as ${google.account} (Tina's own account, not the principal's) and allow access.\nAny other account is refused. It works once and expires in 10 minutes.\n\n${url}\n\nThe gateway must be running and reachable at ${google.redirectUri('gateway')} for the sign-in to finish.\nNo public address yet? Use: npm run admin -- google connect --loopback\nAfterwards: npm run admin -- google status`);
    } else {
      // No public address needed: Google sends the browser to this machine. If the browser is on another
      // machine the page will not load there; the address in its address bar is pasted here instead.
      const back = new URL(google.redirectUri('loopback'));
      const url = google.beginConnect('loopback');
      const result = await new Promise<{ok: boolean; message: string}>((resolve) => {
        const rl = createInterface({input: process.stdin});
        const server = createServer((req, res) => {
          const u = new URL(req.url ?? '/', back.origin);
          if (req.method !== 'GET' || u.pathname !== GOOGLE_CALLBACK) { res.writeHead(404); res.end(); return; }
          void google.completeCallback(u.searchParams).then((r) => r, (e) => ({ok: false, message: String(e instanceof Error ? e.message : e)})).then((r) => { res.writeHead(r.ok ? 200 : 400, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'}); res.end(`${r.message}\n\nYou can close this window.`); finish(r); });
        });
        // A stray or mistyped address leaves the sign-in open, so keep waiting for the right one.
        const finish = (r: {ok: boolean; message: string}) => { if (!r.ok && google.status().state === 'pending') { console.log(`${r.message}\n(Still waiting for the right address.)`); return; } rl.close(); server.close(); resolve(r); };
        server.on('error', () => console.log(`(Port ${back.port} is in use here, so paste the address instead.)`));
        server.listen(Number(back.port), '127.0.0.1');
        rl.on('line', (line) => { if (line.trim()) void google.completeFromUrl(line).then((r) => r, (e) => ({ok: false, message: String(e instanceof Error ? e.message : e)})).then(finish); });
        console.log(`Open this address in a browser signed in as ${google.account} (Tina's own account, not the principal's) and allow access.\nAny other account is refused. It works once and expires in 10 minutes.\n\n${url}\n\nGoogle then sends the browser to ${back.origin}${GOOGLE_CALLBACK}.\n- Browser on this machine: it finishes by itself.\n- Browser on another machine: the page will fail to load. Copy the whole address from its address bar and paste it here, then press Enter.\n`);
      });
      console.log(result.message);
      process.exit(result.ok ? 0 : 1);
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
  console.log('Usage:\n  npm run admin -- pair <userId>\n  npm run admin -- link email <address> <userId>\n  npm run admin -- staff import <file.csv>       add many people at once; each line: email,name,role\n  npm run admin -- staff list\n  npm run admin -- outbox [all]                  list messages awaiting approval or sending\n  npm run admin -- approve <id…|all>\n  npm run admin -- cancel <id…|all>\n  npm run admin -- retry                         resend failed messages\n  npm run admin -- portal connect|status|disconnect          the principal\'s TCS portal sign-in\n  npm run admin -- portal connect|status|disconnect tina     Tina\'s own portal account, for general look-ups\n  npm run admin -- portal disconnect <userId>                a member of staff\'s own portal sign-in (they connect it by asking Tina)\n  npm run admin -- google connect [--loopback]|status|disconnect   Tina\'s own Google account');
}
