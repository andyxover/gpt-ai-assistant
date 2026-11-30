import assert from 'node:assert/strict';
import {createSign, generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

const DATA = mkdtempSync(join(tmpdir(), 'tina-teams-'));
process.env.TINA_DATA_DIR = DATA;
const {Teams, OPENID_URL} = await import('../src/channels/teams.js');
const {handle} = await import('../src/core/router.js');
const {issueCode, resolveUser} = await import('../src/core/identity.js');
const {loadOrg} = await import('../src/store.js');

const org = loadOrg();
const CFG = {appId: 'app-123', appPassword: 'app-secret', tenantId: 'TENANT-TCS'};
const SERVICE = 'https://smba.trafficmanager.net/apac/';
const NOW = 1_795_000_000_000;

// The Connector's signing key, and an attacker's key that is not in the published key set.
const connector = generateKeyPairSync('rsa', {modulusLength: 2048});
const attacker = generateKeyPairSync('rsa', {modulusLength: 2048});
const jwk = (kid: string, endorsements?: string[]) => ({...connector.publicKey.export({format: 'jwk'}), kid, use: 'sig', ...(endorsements ? {endorsements} : {})});
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: Record<string, unknown> = {}, o: {kid?: string; alg?: string; key?: typeof connector.privateKey} = {}): string {
  const body = `${b64({alg: o.alg ?? 'RS256', typ: 'JWT', kid: o.kid ?? 'k1'})}.${b64({iss: 'https://api.botframework.com', aud: CFG.appId, serviceUrl: SERVICE, nbf: NOW / 1000 - 10, exp: NOW / 1000 + 600, ...claims})}`;
  return `Bearer ${body}.${createSign('RSA-SHA256').update(body).sign(o.key ?? connector.privateKey).toString('base64url')}`;
}

/** A stand-in for Microsoft: OpenID metadata, signing keys, the tenant's token endpoint, the Connector, and file hosts. */
function fakeMicrosoft(files: Record<string, {data: Buffer; type?: string}> = {}) {
  const calls: {url: string; method: string; auth?: string; body?: any}[] = [];
  let tokens = 0;
  const http = (async (url: any, init?: any) => {
    const u = String(url);
    const raw = init?.body as string | undefined;
    calls.push({url: u, method: init?.method ?? 'GET', auth: init?.headers?.authorization, body: raw?.startsWith('{') ? JSON.parse(raw) : raw});
    if (u === OPENID_URL) return Response.json({issuer: 'https://api.botframework.com', jwks_uri: 'https://login.botframework.com/v1/.well-known/keys', id_token_signing_alg_values_supported: ['RS256']});
    if (u.endsWith('/.well-known/keys')) return Response.json({keys: [jwk('k1', ['msteams', 'webchat']), jwk('k-other-channel', ['webchat'])]});
    if (u.startsWith('https://login.microsoftonline.com/')) {
      const form = new URLSearchParams(raw);
      if (form.get('client_secret') !== CFG.appPassword) return Response.json({error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.\nTrace ID: x'}, {status: 401});
      return Response.json({token_type: 'Bearer', expires_in: 3600, access_token: `bot-token-${++tokens}`});
    }
    if (files[u]) return new Response(new Uint8Array(files[u].data), {headers: files[u].type ? {'content-type': files[u].type!} : {}});
    if (u.startsWith(SERVICE)) return Response.json({id: 'sent-1'}, {status: 201});
    return new Response('not found', {status: 404});
  }) as typeof fetch;
  return {http, calls, sends: () => calls.filter((c) => c.url.startsWith(SERVICE))};
}
const activity = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'message', id, timestamp: '2026-11-18T01:00:00.000Z', serviceUrl: SERVICE, channelId: 'msteams', text: 'Hello Tina',
  from: {id: '29:abc', name: 'Demo Teacher A', aadObjectId: 'AAD-USER-1'}, conversation: {id: 'a:conv1', conversationType: 'personal', tenantId: 'tenant-tcs'},
  recipient: {id: '28:app-123'}, channelData: {tenant: {id: 'tenant-tcs'}}, ...extra,
});
const say = (text: string) => ({stop_reason: 'end_turn', content: [{type: 'text', text}]});

test('Teams: only calls signed by the Connector, for this bot, about this activity, from our tenant are accepted', async () => {
  const ms = fakeMicrosoft();
  const teams = new Teams(CFG, ms.http, () => NOW);
  const a = activity('1');
  assert.equal(await teams.verify(jwt(), a), undefined);
  // signing keys are fetched once and reused
  await teams.verify(jwt(), a);
  assert.equal(ms.calls.filter((c) => c.url.endsWith('/keys')).length, 1);

  assert.equal(await teams.verify(undefined, a), 'no bearer token');
  assert.equal(await teams.verify('Bearer not-a-jwt', a), 'no bearer token');
  assert.equal(await teams.verify(jwt({}, {key: attacker.privateKey}), a), 'bad signature'); // right key id, wrong key
  assert.equal(await teams.verify(jwt({}, {kid: 'made-up'}), a), 'unknown signing key');
  assert.match((await teams.verify(jwt({}, {alg: 'none'}), a))!, /unsupported algorithm/);
  const good = jwt(); // a genuine token whose payload is then edited no longer verifies
  const [h, , sig] = good.slice(7).split('.');
  assert.equal(await teams.verify(`Bearer ${h}.${b64({iss: 'https://api.botframework.com', aud: CFG.appId, serviceUrl: SERVICE, exp: NOW / 1000 + 99999})}.${sig}`, a), 'bad signature');
  assert.equal(await teams.verify(jwt({iss: 'https://evil.example'}), a), 'wrong issuer');
  assert.equal(await teams.verify(jwt({aud: 'someone-elses-bot'}), a), 'token is for a different bot');
  assert.equal(await teams.verify(jwt({exp: NOW / 1000 - 301}), a), 'token expired');
  assert.equal(await teams.verify(jwt({exp: NOW / 1000 - 200}), a), undefined); // within the allowed clock difference
  assert.equal(await teams.verify(jwt({nbf: NOW / 1000 + 900, exp: NOW / 1000 + 1800}), a), 'token not yet valid');
  // a valid token replayed with a body that points replies at another server
  assert.equal(await teams.verify(jwt(), activity('1', {serviceUrl: 'https://evil.example/'})), 'serviceUrl does not match the token');
  assert.equal(await teams.verify(jwt({serviceUrl: undefined}), a), 'serviceUrl does not match the token');
  assert.equal(await teams.verify(jwt({serviceUrl: undefined, serviceurl: SERVICE}), a), undefined); // claim casing varies
  assert.match((await teams.verify(jwt(), activity('1', {channelId: 'webchat'})))!, /not Teams/);
  assert.equal(await teams.verify(jwt({}, {kid: 'k-other-channel'}), a), 'signing key is not endorsed for Teams');
  // a genuine Teams message, but from a different organisation
  assert.equal(await teams.verify(jwt(), activity('1', {channelData: {tenant: {id: 'other-tenant'}}, conversation: {id: 'a:x', conversationType: 'personal', tenantId: 'other-tenant'}})), 'message is from another organisation');
  assert.equal(await teams.verify(jwt(), activity('1', {channelData: undefined, conversation: {id: 'a:x', conversationType: 'personal'}})), 'message is from another organisation');
});

test('Teams: a staff member pairs, is answered in the same conversation, and files are read', async () => {
  const fileUrl = 'https://tcs-my.sharepoint.com/personal/x/_layouts/15/download.aspx?UniqueId=1&tempauth=abc';
  const imageUrl = `${SERVICE}v3/attachments/att1/views/original`;
  const ms = fakeMicrosoft({[fileUrl]: {data: Buffer.from('name,room\nA,101'), type: 'application/octet-stream'}, [imageUrl]: {data: Buffer.from('PNGDATA'), type: 'image/png'}});
  const teams = new Teams(CFG, ms.http, () => NOW);
  const calls: any[] = [];
  const script = [say('Hello, how can I help?'), say('I received the room list and a screenshot.')];
  const model = {messages: {create: async (p: any) => { calls.push(p); const r = script.shift(); if (!r) throw new Error('model script exhausted'); return r as any; }}};
  const deps = {org, model, adapters: {teams}};
  const inbound = async (a: ReturnType<typeof activity>) => (await teams.toInbound(a))!;

  // 1. unknown Teams account: no model call, pairing prompt posted as a reply into the conversation
  assert.equal(await handle(deps, await inbound(activity('1'))), 'unknown');
  assert.equal(calls.length, 0);
  const first = ms.sends().at(-1)!;
  assert.equal(first.url, `${SERVICE}v3/conversations/a%3Aconv1/activities/1`);
  assert.equal(first.method, 'POST');
  assert.equal(first.auth, 'Bearer bot-token-1');
  assert.deepEqual([first.body.type, first.body.textFormat, first.body.replyToId], ['message', 'xml', '1']);
  assert.match(first.body.text, /6-digit pairing code/);
  // the token came from the school's own tenant, by client credentials, for the Bot Framework scope
  const tokenCall = ms.calls.find((c) => c.url.startsWith('https://login.microsoftonline.com/'))!;
  assert.equal(tokenCall.url, 'https://login.microsoftonline.com/TENANT-TCS/oauth2/v2.0/token');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(tokenCall.body)), {grant_type: 'client_credentials', client_id: 'app-123', client_secret: 'app-secret', scope: 'https://api.botframework.com/.default'});

  // 2. pairing links the Entra user id, not the display name
  assert.equal(await handle(deps, await inbound(activity('2', {text: issueCode(org, 'teacher.1')}))), 'paired');
  assert.equal(resolveUser(org, 'teams', 'aad-user-1')?.id, 'teacher.1');

  // 3. answered under that identity, with a typing signal first
  assert.equal(await handle(deps, await inbound(activity('3', {text: 'Hello Tina'}))), 'answered');
  assert.match(calls[0].system[1].text, /Demo Teacher A \(teacher\.1, role teacher\)/);
  assert.match(calls[0].system[1].text, /Microsoft Teams personal chat/);
  assert.deepEqual(ms.sends().slice(-2).map((c) => [c.url.split('/activities')[1], c.body.type, c.body.text]), [['', 'typing', undefined], ['/3', 'message', 'Hello, how can I help?']]);
  assert.equal(ms.calls.filter((c) => c.url.startsWith('https://login.microsoftonline.com/')).length, 1); // token reused

  // 4. files: an uploaded file comes as a pre-authorised link (fetched with no token); an inline image needs the bot's token
  const withFiles = activity('4', {text: 'Here is the room list', attachments: [
    {contentType: 'application/vnd.microsoft.teams.file.download.info', name: 'rooms.csv', contentUrl: 'https://tcs-my.sharepoint.com/personal/x/Documents/rooms.csv', content: {downloadUrl: fileUrl, uniqueId: '1', fileType: 'csv'}},
    {contentType: 'image/*', contentUrl: imageUrl},
    {contentType: 'text/html', content: '<div>Here is the room list</div>'},
  ]});
  const m = await inbound(withFiles);
  assert.deepEqual(m.attachments.map((x) => [x.filename, x.mime, x.size]), [['rooms.csv', 'text/csv', 15], ['image-2.png', 'image/png', 7]]);
  assert.equal(ms.calls.find((c) => c.url === fileUrl)!.auth, undefined);
  assert.equal(ms.calls.find((c) => c.url === imageUrl)!.auth, 'Bearer bot-token-1');
  assert.equal(await handle(deps, m), 'answered');
  const blocks = calls[1].messages.at(-1).content;
  assert.match(blocks[0].text, /^<attachment filename="rooms\.csv" type="text">\nname,room\nA,101/);
  assert.equal(blocks[1].type, 'image');

  // 5. redelivery is ignored; group chats, channels, non-message activities and anonymous senders are not handled
  assert.equal(await handle(deps, await inbound(activity('3'))), 'duplicate');
  assert.equal(await teams.toInbound(activity('9', {conversation: {id: '19:team', conversationType: 'channel', tenantId: 'tenant-tcs'}})), undefined);
  assert.equal(await teams.toInbound(activity('9', {conversation: {id: '19:grp', conversationType: 'groupChat', tenantId: 'tenant-tcs'}})), undefined);
  assert.equal(await teams.toInbound(activity('9', {type: 'conversationUpdate'})), undefined);
  assert.equal(await teams.toInbound(activity('9', {from: {id: '29:abc', name: 'No Entra id'}})), undefined);

  // 6. starting a message later uses the remembered conversation; someone who never wrote cannot be reached
  await teams.push('AAD-USER-1', {text: 'A reminder'});
  const pushed = ms.sends().at(-1)!;
  assert.equal(pushed.url, `${SERVICE}v3/conversations/a%3Aconv1/activities`);
  assert.equal(pushed.body.text, 'A reminder');
  assert.deepEqual(JSON.parse(readFileSync(join(DATA, 'teams-conversations.json'), 'utf8')), {'aad-user-1': {serviceUrl: SERVICE, conversationId: 'a:conv1'}});
  await assert.rejects(teams.push('aad-user-2', {text: 'x'}), /has not messaged Tina in Teams yet/);
});

test('Teams: a rejected secret and a failed send are reported, not swallowed', async () => {
  const ms = fakeMicrosoft();
  const wrong = new Teams({...CFG, appPassword: 'wrong'}, ms.http, () => NOW);
  await assert.rejects(wrong.me(), /teams token: 401 invalid_client AADSTS7000215: Invalid client secret provided\.$/);

  // the token is refreshed once it is close to expiry
  let now = NOW;
  const teams = new Teams(CFG, ms.http, () => now);
  assert.equal(await teams.accessToken(), 'bot-token-1');
  now += 30 * 60 * 1000;
  assert.equal(await teams.accessToken(), 'bot-token-1');
  now += 30 * 60 * 1000;
  assert.equal(await teams.accessToken(), 'bot-token-2');

  const down = new Teams(CFG, (async (url: any, init?: any) => (String(url).startsWith(SERVICE) ? new Response('{"error":{"code":"ServiceError"}}', {status: 500}) : ms.http(url, init))) as typeof fetch, () => NOW);
  const m = (await down.toInbound(activity('20')))!;
  await assert.rejects(down.send(m, {text: 'hi'}), /teams send failed: 500/);
});

test('Teams text: lines stay on separate lines and nothing the model wrote is treated as markup', async () => {
  const {body} = await import('../src/channels/teams.js');
  assert.deepEqual(body('I can help with:\n- Meetings\r\n- Messages <b>&</b> more'), {text: 'I can help with:<br>- Meetings<br>- Messages &lt;b&gt;&amp;&lt;/b&gt; more', textFormat: 'xml'});
});
