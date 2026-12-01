import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

// the data directory is read at import time, so set it before loading the modules under test
const DATA = mkdtempSync(join(tmpdir(), 'tina-staff-portal-'));
process.env.TINA_DATA_DIR = DATA;
const {Portal, CALLBACK_PATH} = await import('../src/portal/client.js');
const {StaffPortals, START_PATH} = await import('../src/portal/staff.js');
const {secretKey, userVault, writeVault, readVault} = await import('../src/portal/vault.js');
const {runAgent} = await import('../src/core/agent.js');
const {runChecks} = await import('../src/doctor.js');
const {loadOrg} = await import('../src/store.js');
const {fakeModel, fakePortal, lastToolResult, say, use} = await import('./fakes.js');

const base = loadOrg();
// one member of staff whose name would break a careless page
const org = {...base, users: base.users.map((u) => (u.id === 'teacher.2' ? {...u, name: 'Bo <script>alert(1)</script> & "Co"'} : u))};
const principal = org.users.find((u) => u.role === 'principal')!;
const amy = org.users.find((u) => u.id === 'teacher.1')!;
const bo = org.users.find((u) => u.id === 'teacher.2')!;
const KEY = secretKey(randomBytes(32).toString('base64'));
const ORIGIN = 'https://portal.test';
const PUBLIC = 'https://tina.test';
const AMY = 'amy@tcs.test'; const BO = 'bo@tcs.test';
const auditLog = () => (existsSync(join(DATA, 'audit.jsonl')) ? readFileSync(join(DATA, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

let clock = Date.parse('2026-11-30T02:00:00Z');
const now = () => clock;
const fake = fakePortal(now, ORIGIN);
const mk = (profile: 'principal' | 'tina') => new Portal({profile, mcpUrl: `${ORIGIN}/api/mcp`, publicUrl: PUBLIC, key: KEY, http: fake.http, now});
const asPrincipal = mk('principal'); const asTina = mk('tina');
const staff = new StaffPortals({mcpUrl: `${ORIGIN}/api/mcp`, publicUrl: PUBLIC, key: KEY, org: () => org, http: fake.http, now, profiles: {principal: asPrincipal, tina: asTina}});

/** The cookie a browser keeps from an answer, as it would send it back. */
const cookieFrom = (a: any): string => String(a?.headers?.['set-cookie'] ?? '').split(';')[0];
const get = (u: string, cookie?: string) => staff.http('GET', new URL(u), undefined, cookie);
const press = (u: string) => staff.http('POST', new URL(START_PATH, PUBLIC), new URLSearchParams({t: new URL(u).searchParams.get('t')!}));
const decide = (state: string, what: 'connect' | 'cancel', cookie?: string) => staff.http('POST', new URL(CALLBACK_PATH, PUBLIC), new URLSearchParams({state, do: what}), cookie);
const tokenCalls = () => fake.state.requests.filter((r: string) => r === 'POST /api/mcp-oauth/token').length;
/** What a person's browser does with a link from Tina: open it, press Continue, sign in at the portal, come back, press Connect. */
async function connect(link: string, email: string) {
  const go = await press(link);
  assert.equal(go!.status, 303);
  const cookie = cookieFrom(go);
  const back = fake.signIn(go!.headers.location, email);
  const asked = await get(`${PUBLIC}${CALLBACK_PATH}?${back}`, cookie);
  assert.equal(asked!.status, 200); assert.match(asked!.body, /Connect this account\?/);
  return decide(back.get('state')!, 'connect', cookie);
}
const ask = async (user: typeof amy, text: string, script: any[]) => {
  const model = fakeModel(script);
  const out = await runAgent(model, {org, user, channel: 'telegram', text, attachments: [], history: [], portal: asPrincipal, portalTina: asTina, staffPortals: staff});
  return {model, out};
};
const toolNames = (call: any) => call.tools.map((t: any) => t.name);

test('Existing sign-ins: the principal\'s and Tina\'s vault files keep their names and still open', async () => {
  for (const [p, email] of [[asPrincipal, 'principal@tcs.test'], [asTina, 'tina@tcs.test']] as const) {
    const back = fake.signIn(await p.beginConnect(), email);
    assert.equal((await p.completeCallback(back)).ok, true);
  }
  assert.deepEqual(readdirSync(DATA).filter((f) => f.endsWith('.vault')).sort(), ['portal-tina.vault', 'portal.vault']);
  // a fresh process, as after `tina update`: the same files, the same key
  assert.equal(mk('principal').status().state, 'connected');
  assert.equal(mk('tina').status().state, 'connected');
  assert.equal((await mk('principal').listTools()).length, 3);
  // a vault written the old way (no profile argument) is the principal's
  writeVault(KEY, readVault(KEY));
  assert.equal(mk('principal').connected(), true);
  // any id becomes a safe, distinct file name
  for (const id of ['amy.lee', '../../etc/passwd', 'A B', 'a.b', 'a-b', '', '王小明']) assert.match(userVault(id), /^portal-user-[a-z0-9-]+-[0-9a-f]{10}$/);
  assert.notEqual(userVault('a.b'), userVault('a-b'));
});

test('Not connected: staff are told how to connect, and the link is added by code in their own reply', async () => {
  const {model, out} = await ask(amy, 'How many students are absent today?', [use('portal_connect', {}), use('portal_connect', {}), say('I can\'t look that up for you yet. Here is your link.')]);
  assert.deepEqual(toolNames(model.calls[0]), ['whoami', 'request_meeting', 'leave_message', 'my_requests', 'portal_connect', 'portal_status', 'portal_disconnect']);
  assert.match(model.calls[0].system[1].text, /has not connected their own portal account/);
  assert.match(model.calls[0].system[1].text, /connect my portal/);
  // the model never sees the link, so it cannot alter it or hand it to anyone else
  assert.doesNotMatch(JSON.stringify(model.calls), /oauth\/portal\/start/);
  assert.match(lastToolResult(model.calls[1]).content, /WILL BE ADDED to the end of your reply/);
  assert.match(lastToolResult(model.calls[2]).content, /already made/);
  const links = out.text.match(/https:\/\/tina\.test\/oauth\/portal\/start\?t=[A-Za-z0-9_-]{40,}/g)!;
  assert.equal(links.length, 1);
  assert.match(out.text, new RegExp(`For ${amy.name} only`));
  // nothing reached the portal, and the stored record holds only a hash of the link
  assert.ok(!fake.state.calls.some((c) => c.email === AMY));
  assert.ok(!readFileSync(join(DATA, 'portal-starts.json'), 'utf8').includes(new URL(links[0]).searchParams.get('t')!));
  assert.ok(auditLog().some((e) => e.user === amy.id && e.tool === 'telegram:portal:connect_link' && e.args.profile === `user:${amy.id}`));

  // the principal is not offered these: an administrator connects the principal's sign-in
  const p = await ask(principal, 'hi', [say('ok')]);
  for (const n of ['portal_connect', 'portal_status', 'portal_disconnect']) assert.ok(!toolNames(p.model.calls[0]).includes(n), n);
});

test('Connecting: Tina\'s page names the person, Continue uses the link up, and the sign-in binds to that person only', async () => {
  const linkA = staff.issueLink(amy).url;
  const linkB = staff.issueLink(bo).url;

  // opening the link changes nothing (link previews fetch it); it names who the connection is for
  for (let i = 0; i < 2; i++) {
    const page = await get(linkA);
    assert.equal(page!.status, 200);
    assert.match(page!.body, new RegExp(`connecting <span class="who">your own</span> TCS Portal account to Tina for <span class="who">${amy.name}</span>`));
    assert.match(page!.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(page!.headers['cache-control'], 'no-store');
    assert.match(page!.body, /name="viewport"/);
  }
  // a name is shown as text, never as markup
  const pageB = await get(linkB);
  assert.ok(!pageB!.body.includes('<script>alert(1)</script>'));
  assert.match(pageB!.body, /Bo &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;Co&quot;/);
  // junk and guesses get the same "no longer valid" page
  assert.equal((await get(`${PUBLIC}${START_PATH}?t=guess`))!.status, 410);
  assert.equal((await staff.http('POST', new URL(START_PATH, PUBLIC), new URLSearchParams({t: 'guess'})))!.status, 410);
  assert.equal(staff.for(amy).status().state, 'not_connected');

  // Amy presses Continue and is sent to the portal; Bo too
  const goA = await press(linkA); const goB = await press(linkB);
  assert.equal(goA!.status, 303); assert.ok(goA!.headers.location.startsWith(`${ORIGIN}/api/mcp-oauth/authorize?`));
  assert.equal((await press(linkA))!.status, 410, 'a link works once');
  assert.equal((await get(linkA))!.status, 410);

  // Continue ties the sign-in to this browser with a cookie the page's scripts cannot read
  assert.match(goA!.headers['set-cookie'], /^__Host-tina_portal=[\w-]{40,}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  const cookieA = cookieFrom(goA); const cookieB = cookieFrom(goB);
  assert.notEqual(cookieA, cookieB);
  assert.ok(!readFileSync(join(DATA, 'portal-starts.json'), 'utf8').includes(cookieA.split('=')[1]), 'only a hash of the cookie is kept');

  // Bo's state cannot finish Amy's sign-in: a code obtained for Amy's sign-in, sent back under Bo's state, connects nobody as Amy
  const backA = fake.signIn(goA!.headers.location, AMY);
  const backB = fake.signIn(goB!.headers.location, BO);
  const crossedAsk = await get(`${PUBLIC}${CALLBACK_PATH}?${new URLSearchParams({code: backA.get('code')!, state: backB.get('state')!})}`, cookieB);
  assert.equal(crossedAsk!.status, 200); assert.match(crossedAsk!.body, /will be connected to Tina for <span class="who">Bo &lt;script&gt;/);
  const crossed = await decide(backB.get('state')!, 'connect', cookieB);
  assert.equal(crossed!.status, 400);
  assert.match(crossed!.body, /Nothing was connected for <span class="who">Bo &lt;script&gt;/);
  assert.equal(staff.for(amy).connected(), false);
  assert.equal(staff.for(bo).connected(), false);
  // a state nobody is waiting for connects nothing
  assert.equal((await get(`${PUBLIC}${CALLBACK_PATH}?code=x&state=unknown`, cookieA))!.status, 400);
  // and a portal address that did not come from Tina's own page (no Continue was pressed for it) is refused by the pages
  const pUrl = await asPrincipal.beginConnect();
  assert.equal((await get(`${PUBLIC}${CALLBACK_PATH}?${fake.signIn(pUrl)}`, cookieA))!.status, 400);
  asPrincipal.abandon(new URL(pUrl).searchParams.get('state'));

  // Bo's state was used up by the crossed attempt (and so was that code, as at the real portal); Amy's own
  // sign-in is untouched and still good, once
  const backA2 = fake.signIn(goA!.headers.location, AMY);
  const before = tokenCalls();
  const asked = await get(`${PUBLIC}${CALLBACK_PATH}?${backA2}`, cookieA);
  assert.equal(asked!.status, 200); assert.match(asked!.body, new RegExp(`will be connected to Tina for <span class="who">${amy.name}</span>`));
  assert.equal(tokenCalls(), before, 'nothing is exchanged with the portal until Connect is pressed');
  assert.equal(staff.for(amy).connected(), false);
  const done = await decide(backA2.get('state')!, 'connect', cookieA);
  assert.equal(done!.status, 200);
  assert.match(done!.body, new RegExp(`Tina will now answer <span class="who">${amy.name}</span>`));
  assert.match(done!.headers['set-cookie'], /^__Host-tina_portal=; Path=\/; Max-Age=0;/);
  assert.equal((await get(`${PUBLIC}${CALLBACK_PATH}?${backA2}`, cookieA))!.status, 400, 'the callback works once');
  assert.equal((await decide(backA2.get('state')!, 'connect', cookieA))!.status, 400);
  assert.equal(staff.for(amy).connected(), true);
  assert.deepEqual(staff.connected().map((u) => u.id), [amy.id]);
  // her sign-in has its own encrypted file, and no token is readable in the data directory
  const files = readdirSync(DATA);
  assert.ok(files.includes(`${userVault(amy.id)}.vault`));
  for (const f of files) { const raw = readFileSync(join(DATA, f), 'latin1'); for (const t of fake.state.issued) assert.ok(!raw.includes(t), `${f} must not hold a token in the clear`); }
  assert.ok(auditLog().some((e) => e.user === amy.id && e.tool === 'portal:connect' && e.ok && e.args.profile === `user:${amy.id}`));

  // an expired link is refused
  const late = staff.issueLink(bo).url;
  clock += 11 * 60_000;
  assert.equal((await get(late))!.status, 410);
  assert.equal((await press(late))!.status, 410);
});

test('Connected: a person\'s look-ups run under their own sign-in and no other, with no second try as anyone else', async () => {
  const before = fake.state.calls.length;
  const {model} = await ask(amy, 'When is the holiday?', [use('portal_school_calendar_lookup', {from: '2026-12-01'}), say('25 December.')]);
  assert.match(model.calls[0].system[1].text, /connected as this person's OWN portal account/);
  for (const n of ['portal_school_calendar_lookup', 'portal_room_book', 'portal_connect', 'portal_status', 'portal_disconnect', 'confirm_action', 'cancel_action']) assert.ok(toolNames(model.calls[0]).includes(n), n);
  assert.deepEqual(fake.state.calls.slice(before).map((c) => [c.name, c.email]), [['school_calendar_lookup', AMY]]);
  assert.match(lastToolResult(model.calls[1]).content, /<portal_result tool="school_calendar_lookup">/);
  assert.ok(auditLog().some((e) => e.user === amy.id && e.tool === 'telegram:portal:call:school_calendar_lookup' && e.args.as === `user:${amy.id}`));

  // the portal refuses Amy's account: Tina says so and does not ask again as Tina or as the principal
  fake.state.deny = (_n, email) => email === AMY;
  const n = fake.state.calls.length;
  const refused = await ask(amy, 'again', [use('portal_school_calendar_lookup', {}), say('The portal does not allow that for your account.')]);
  assert.equal(lastToolResult(refused.model.calls[1]).is_error, true);
  assert.deepEqual(fake.state.calls.slice(n).map((c) => c.email), [AMY]);
  fake.state.deny = undefined;

  // someone who has not connected gets nothing from anyone's sign-in
  const m = fake.state.calls.length;
  const other = await ask(bo, 'When is the holiday?', [use('portal_school_calendar_lookup', {}), say('I cannot look that up for you yet.')]);
  assert.match(lastToolResult(other.model.calls[1]).content, /No such tool/);
  assert.equal(fake.state.calls.length, m);

  // the principal is served exactly as before: general look-ups as Tina, never as a member of staff
  const k = fake.state.calls.length;
  const p = await ask(principal, 'When is the holiday?', [use('portal_school_calendar_lookup', {}), say('25 December.')]);
  assert.deepEqual(fake.state.calls.slice(k).map((c) => c.email), ['tina@tcs.test']);
  assert.match(p.model.calls[0].system[1].text, /run in the portal as the principal/);
});

test('Changes: prepared under the person\'s own sign-in, and carried out only after that same person\'s yes in a later message', async () => {
  const before = fake.state.calls.length;
  const t1 = await ask(amy, 'Book room 301 on Friday', [use('portal_room_book', {room: '301', date: '2026-12-04'}), use('confirm_action', {id: 'A001'}), say('Shall I book room 301 on Friday?')]);
  assert.match(lastToolResult(t1.model.calls[1]).content, /NOT DONE YET/);
  assert.match(lastToolResult(t1.model.calls[1]).content, /tell the person you are talking to/);
  assert.match(lastToolResult(t1.model.calls[2]).content, /same message/);
  assert.match(t1.out.text, /Waiting for your confirmation/);
  assert.equal(fake.state.calls.length, before, 'nothing has been booked');

  // another member of staff cannot confirm it, and neither can the principal
  for (const who of [bo, principal]) {
    const x = await ask(who, 'yes', [use('confirm_action', {id: 'A001'}), say('No.')]);
    const r = lastToolResult(x.model.calls[1]);
    assert.ok(/No such tool|no pending action A001 for this person/.test(r.content), r.content);
  }
  assert.equal(fake.state.calls.length, before);

  const t2 = await ask(amy, 'yes', [use('confirm_action', {id: 'A001'}), say('Booked.')]);
  assert.match(t2.model.calls[0].system[1].text, /Pending actions awaiting this person's yes: A001 room_book/);
  assert.match(lastToolResult(t2.model.calls[1]).content, /Action A001 was carried out/);
  assert.deepEqual(fake.state.calls.slice(before).map((c) => [c.name, c.email]), [['room_book', AMY]]);
  const log = auditLog();
  assert.ok(log.some((e) => e.user === amy.id && e.tool === 'telegram:portal:confirmed' && e.args.action === 'A001'));
  assert.ok(log.some((e) => e.user === amy.id && e.tool === 'telegram:portal:call:room_book' && e.args.as === `user:${amy.id}` && e.args.action === 'A001'));

  // (that an unconfirmed change lapses after 15 minutes is the shared rule, tested in portal.test.ts)
});

test('Lost and disconnected: a sign-in the portal stops accepting ends with a clear instruction; disconnect is the person\'s own', async () => {
  // Bo connects too, so there are two people to tell apart
  assert.equal((await connect(staff.issueLink(bo).url, BO))!.status, 200);
  assert.deepEqual(staff.connected().map((u) => u.id).sort(), [amy.id, bo.id]);

  // Amy asks to disconnect: only hers goes
  const d = await ask(amy, 'disconnect my portal', [use('portal_disconnect', {}), say('Done.')]);
  assert.match(lastToolResult(d.model.calls[1]).content, /forgotten this portal sign-in/);
  assert.equal(staff.for(amy).connected(), false);
  assert.equal(staff.for(bo).connected(), true);
  assert.equal(asPrincipal.connected(), true); assert.equal(asTina.connected(), true);
  assert.ok(!existsSync(join(DATA, `${userVault(amy.id)}.vault`)));
  assert.ok(auditLog().some((e) => e.user === amy.id && e.tool === 'telegram:portal:disconnect' && e.args.profile === `user:${amy.id}`));
  const after = await ask(amy, 'status?', [use('portal_status', {}), say('Not connected.')]);
  assert.ok(!toolNames(after.model.calls[0]).includes('portal_school_calendar_lookup'));
  assert.match(lastToolResult(after.model.calls[1]).content, /have not connected/);

  // the portal stops accepting Bo's sign-in (an account deactivated, say): his next question says so
  const v = readVault<any>(KEY, userVault(bo.id));
  writeVault(KEY, {...v, tokens: {...v.tokens, accessToken: 'gone', refreshToken: 'gone', expiresAt: 0}}, userVault(bo.id));
  const lost = await ask(bo, 'When is the holiday?', [say('Your portal sign-in has stopped working.')]);
  assert.match(lost.model.calls[0].system[1].text, /cannot be used right now|has stopped working/);
  assert.match(lost.model.calls[0].system[1].text, /connect my portal/);
  assert.equal(staff.for(bo).connected(), false);
  const next = await ask(bo, 'and now?', [say('Still not connected.')]);
  assert.match(next.model.calls[0].system[1].text, /own portal sign-in has stopped working/);
  assert.deepEqual(staff.connected(), []);

  // an administrator can remove one person's sign-in, and it is recorded as theirs
  assert.equal((await connect(staff.issueLink(amy).url, AMY))!.status, 200);
  staff.disconnect(amy, {id: 'admin', role: 'admin'}, 'admin');
  assert.equal(staff.for(amy).connected(), false);
  assert.ok(auditLog().some((e) => e.user === 'admin' && e.tool === 'admin:portal:disconnect' && e.args.profile === `user:${amy.id}`));
  // the principal cannot be connected this way
  assert.throws(() => staff.issueLink(principal), /Only a member of staff/);
});

test('Setup check: one line says how many staff have connected their own account', async () => {
  const probes = {claude: async () => 'ok', telegram: async () => 'ok', teams: async () => 'ok', imap: async () => ({unseen: 0, authserv: 'mx.google.com'}), smtp: async () => undefined};
  const env = {ANTHROPIC_API_KEY: 'k', PORTAL_MCP_URL: `${ORIGIN}/api/mcp`, TINA_PUBLIC_URL: PUBLIC, TINA_SECRET_KEY: randomBytes(32).toString('base64')};
  const cs = await runChecks(env, {...probes, portalStaff: async () => ({connected: 2, of: 46})});
  const line = cs.find((c: any) => c.name === 'Portal as staff')!;
  assert.equal(line.status, 'ok');
  assert.match(line.detail, /2 of 46 staff have connected their own portal account/);
});

test('A passed-on portal address connects nothing: the sign-in must come back in the browser that pressed Continue', async () => {
  // Bo presses Continue on his own link, keeps the portal's address, and gets the principal to sign in at it.
  // The principal's browser never pressed Continue, so it carries no cookie (or some other one).
  staff.disconnect(bo);
  const tokens = () => fake.state.issued.length;
  for (const victimCookie of [undefined, '__Host-tina_portal=not-the-one', cookieFrom(await press(staff.issueLink(amy).url))]) {
    const go = await press(staff.issueLink(bo).url);
    const mine = cookieFrom(go);
    const back = fake.signIn(go!.headers.location, 'principal@tcs.test');
    const issued = tokens(); const calls = tokenCalls();
    const refused = await get(`${PUBLIC}${CALLBACK_PATH}?${back}`, victimCookie);
    assert.equal(refused!.status, 400);
    assert.match(refused!.body, /started in a different browser/);
    assert.ok(!/Connect this account/.test(refused!.body));
    assert.equal((await decide(back.get('state')!, 'connect', victimCookie))!.status, 400);
    // the sign-in is over for good: not even Bo's own browser can finish it with the code the principal's sign-in produced
    assert.equal((await get(`${PUBLIC}${CALLBACK_PATH}?${back}`, mine))!.status, 400);
    assert.equal((await decide(back.get('state')!, 'connect', mine))!.status, 400);
    assert.equal(staff.for(bo).expects(back.get('state')), false);
    assert.equal(tokenCalls(), calls, 'the code was never exchanged');
    assert.equal(tokens(), issued);
    assert.equal(staff.for(bo).connected(), false);
    assert.ok(!existsSync(join(DATA, `${userVault(bo.id)}.vault`)) || !readVault<any>(KEY, userVault(bo.id)).tokens);
  }
  assert.ok(auditLog().some((e) => e.user === bo.id && e.tool === 'portal:connect' && e.ok === false && /different browser/.test(e.error)));
});

test('The principal\'s and Tina\'s own sign-ins go through the same pages, and Cancel connects nothing', async () => {
  for (const [who, portal, email, names] of [['principal', asPrincipal, 'principal@tcs.test', new RegExp(`the principal, ${principal.name}`)], ['tina', asTina, 'tina@tcs.test', /Tina herself/]] as const) {
    portal.disconnect();
    const link = staff.issueProfileLink(who).url;
    assert.ok(link.startsWith(`${PUBLIC}${START_PATH}?t=`), 'the administrator is given Tina\'s page, never the portal\'s address');
    assert.match((await get(link))!.body, names);

    // Cancel on the last page: nothing is exchanged and nothing is stored
    const go1 = await press(link); const c1 = cookieFrom(go1);
    const back1 = fake.signIn(go1!.headers.location, email);
    assert.match((await get(`${PUBLIC}${CALLBACK_PATH}?${back1}`, c1))!.body, names);
    const calls = tokenCalls();
    const cancelled = await decide(back1.get('state')!, 'cancel', c1);
    assert.equal(cancelled!.status, 400); assert.match(cancelled!.body, /nothing was connected/);
    assert.equal(tokenCalls(), calls);
    assert.equal(portal.connected(), false);
    assert.equal((await decide(back1.get('state')!, 'connect', c1))!.status, 400, 'a cancelled sign-in cannot be revived');
    assert.equal(portal.connected(), false);

    // without the cookie it is refused, exactly as for staff
    const go2 = await press(staff.issueProfileLink(who).url);
    const back2 = fake.signIn(go2!.headers.location, email);
    assert.match((await get(`${PUBLIC}${CALLBACK_PATH}?${back2}`))!.body, /started in a different browser/);
    assert.equal(portal.connected(), false);

    // the whole flow in one browser connects
    const done = await connect(staff.issueProfileLink(who).url, email);
    assert.equal(done!.status, 200); assert.match(done!.body, /Connected/);
    assert.equal(portal.connected(), true);
  }
  assert.deepEqual(readdirSync(DATA).filter((f) => /^portal(-tina)?\.vault$/.test(f)).sort(), ['portal-tina.vault', 'portal.vault']);
});
