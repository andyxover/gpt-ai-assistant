# Tina｜校長特助 — the TCS principal's assistant

Tina is a staff-only agent for TCS. Staff message her by **Email**, **Telegram** or **Microsoft Teams**; she identifies who is writing, answers with that person's permissions, and keeps a record.

Branched from `../fina/`. Today she can:

- read what people send her (including attachments), answer, summarise and draft;
- **for the principal only**: look things up and make changes in the TCS portal; read and book on the principal's Google Calendar; search, read and send email from **her own** mailbox; read and file documents in Drive folders shared with her; and send a proofread document back as a Word file;
- **for other staff**: take a meeting request or a message for the principal, say when the principal is free or busy, and report the status of that person's own requests.

Anything that changes something outside Tina waits for the principal's yes in a later message.

## What exists

```
Email ────┐
Telegram ─┼─→ verify sender → map to a staff member → file it → Tina (Claude + tools) → reply on the same channel
Teams ────┘
```

- **Three channels** (`src/channels/`), each a thin adapter over one shared core (`src/core/`).
- **Identity**: chat accounts link with a one-time 6-digit pairing code; email addresses are registered by the administrator and must pass the mailbox provider's DMARC/DKIM check. Messages from anyone unlinked or unverified never reach the model.
- **Roles**: `principal`, `admin_staff`, `teacher` (`config/org.json`). Identity comes from the channel, never from what a message claims.
- **Attachments**: images and PDFs go to the model; `.xlsx`, `.docx`, `.csv` and text files are converted to text; everything is filed under `data/inbox/`.
- **Outgoing messages with approval**: anything Tina starts herself is a draft first. Drafts for anyone but an approver (the principal) wait until the approver says so, in chat or via `npm run admin`.
- **Records**: every interaction in `data/interactions.jsonl`; every tool write, refusal and outgoing message in `data/audit.jsonl`.
- **Tools**: `whoami`; `outbox_list` / `outbox_decide` for approvers; the front desk, Google, document and portal tools described below.

## One confirmation rule for every change

`src/core/confirm.ts` and `src/core/actions.ts`. Whether a change is for the portal or for Google, calling the tool does not make it. It becomes a numbered pending action, Tina's reply ends with a line **written by code** showing exactly what is waiting, and it runs once, only if the same person confirms in a **later** message within 15 minutes. It can be cancelled, and it lapses otherwise. Arguments are checked when the action is prepared, so the principal is not asked to confirm something that cannot work.

## Tina's Google account (principal only)

Tina has her own school Google account and signs in **as herself**. She never signs in as the principal. What she reaches is what has been shared with her account, and unsharing takes it away. Code: `src/google/`.

| | Reads (run straight away) | Changes (wait for a yes) |
|---|---|---|
| **Calendar**: the principal's, shared with Tina | `calendar_events`, `calendar_free` | `calendar_create`, `calendar_update`, `calendar_cancel` (guests are told) |
| **Mail**: Tina's own mailbox only | `mail_search`, `mail_read` | `mail_send` (from her own address, under her name, with optional attachments) |
| **Drive**: folders shared with Tina | `drive_folders`, `drive_list`, `drive_search`, `drive_read` | `drive_save_file`, `drive_create_folder` |

- **Only the principal.** Other staff are never offered these tools.
- **Nothing deletes or re-shares.** There is no tool that deletes a Drive file, changes who a file is shared with, or touches any mailbox but Tina's.
- **Google output is data.** Event titles, email text and file contents reach the model inside a quoted block.
- **Only Tina's account is accepted.** After sign-in Tina asks Google which account it was; anything but `TINA_GOOGLE_ACCOUNT` is refused and that sign-in is revoked. Unticking a permission on the consent screen is refused too.
- **The sign-in is encrypted at rest** (`data/google.vault`), and her token is only ever sent to Google's API hosts.
- **Scopes requested**: `openid`, `email`, `calendar.events`, `gmail.readonly`, `gmail.send`, `drive`. Drive is the full scope because Google offers no narrower one that can read a file someone else shared; the limit is in what Tina's account has been given and in the tools above.
- **Drive reading** covers Google Docs, Sheets (first sheet, as CSV) and Slides, `.docx`, `.xlsx`, CSV and text. PDFs and images in Drive are not read; a PDF can be sent to her as an attachment instead.
- **Emails cannot be sent as the principal.** That needs the principal's own consent to their mailbox and is not built.

### What the Workspace administrator does, once

1. **Google Cloud project** (any project owned by the school's organisation): enable the **Google Calendar API**, **Gmail API** and **Google Drive API**.
2. **OAuth consent screen**: user type **Internal**. Internal apps need no Google verification and their sign-ins do not expire after 7 days.
3. **OAuth client**: type **Web application**. Authorised redirect URIs: `https://<TINA_PUBLIC_URL host>/oauth/google/callback` and `http://127.0.0.1:8788/oauth/google/callback` (the second lets you connect before a public address exists). A **Desktop app** client also works, for the loopback way only.
4. **`.env`**: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `TINA_GOOGLE_ACCOUNT` (Tina's address), `TINA_SECRET_KEY`, `GOOGLE_PRINCIPAL_CALENDAR_ID` (the principal's address), and optionally `GOOGLE_DRIVE_FOLDERS`.
5. **The principal shares their calendar** with Tina's address: Calendar settings, "Share with specific people or groups", permission **Make changes to events**.
6. **Share the Drive folders** Tina files into with her address as **Editor** (a Shared Drive: Contributor or above).
7. **Connect**, signed in to the browser as Tina:

```bash
npm run admin -- google connect              # the gateway finishes it at <TINA_PUBLIC_URL>/oauth/google/callback
npm run admin -- google connect --loopback   # no public address: finishes on this machine, or paste the address back
npm run admin -- google status
npm run admin -- google disconnect           # revokes the sign-in at Google and deletes it here
npm run doctor                               # confirms mail, calendar (with her permission on it) and Drive folders
```

With `--loopback` on a server you reach by SSH, the browser on your own computer will show "cannot connect" after you allow access. That is expected: copy the whole address from the address bar and paste it into the waiting command.

The existing IMAP/SMTP email channel is unchanged and still needs an app password. The Gmail API could replace it (it would need the wider `gmail.modify` scope to mark messages read), which would remove the app password; that is not done here.

## The front desk (staff)

`src/frontdesk.ts`, `src/core/requests.ts`. Staff other than the principal get four front-desk tools (plus `whoami` and, when the portal is set up, the tools for connecting their own portal account described further down):

- `request_meeting` and `leave_message` add to the principal's queue. They change nothing in Google or the portal. The principal is told, in words written by code.
- `my_requests` shows that person's own requests and their status, never anyone else's.
- `principal_availability` (when the calendar is connected) says when the principal is **free or busy** in office hours, as merged time blocks. Titles, places, guests and even the number of meetings never reach a staff conversation.

The principal has `requests_list` and `requests_decide`. Declining or noting takes effect at once and the person is told. **Approving a meeting is a change**: it prepares the calendar event, with the person as a guest, and is made only after the principal confirms in a later message.

## Documents

`return_document` (principal only) builds a Word `.docx` from text and attaches it to Tina's reply on the same channel: an email attachment, a Telegram document, or in Teams a file the person accepts into their OneDrive. It needs no confirmation, because it only goes back to the person she is answering. The file gets a number, so it can then be filed in Drive or attached to an email (both of which do wait for a yes).

What survives the round trip: headings, paragraphs, line breaks, simple bullets and bold. **Not carried over** from the original: fonts, sizes and colours, tables, images, headers and footers, page layout, comments and tracked changes. Tina returns a clean new document and says in her reply what she changed; she does not mark changes inside the file.

## The TCS portal (principal only)

Tina uses the portal's own MCP server and sign-in (`/api/mcp` and `/api/mcp-oauth/*` in `tcs-lms`). A person signs in once with a school Google account, and from then on Tina's calls run in the portal as that account, under the portal's permission checks, and appear in the portal's AI audit log as well as in Tina's. There is no service account, and the portal was not changed. Code: `src/portal/`.

There can be two sign-ins, stored separately:

- **The principal's** (`portal connect`). Changes, and look-ups whose answer depends on who is asking, always use this one.
- **Tina's own portal account** (`portal connect tina`), optional. Look-ups that read the same for everyone are made under it, so the portal's audit log shows Tina. If her account is refused, the same look-up is repeated as the principal. Which look-ups stay with the principal is the `asPrincipal` list in `config/portal-tools.json`; it was written from the portal's documentation and should be reviewed against the grants Tina's portal account actually has.

These rules are enforced in code, not left to the prompt:

- **The principal's and Tina's sign-ins serve only the principal.** Other staff are never answered from them; see "Staff: their own portal account" below.
- **Look-ups run straight away.** The 45 tools listed in `config/portal-tools.json` only read.
- **Changes wait for a yes.** Any tool not on that list (bookings, approvals, filing, billing, grades, anything the portal adds later) follows the confirmation rule above, and always runs as the principal.
- **Portal output is data.** Results reach the model inside a quoted block it is told never to take instructions from.
- **The sign-in is encrypted at rest** (`data/portal.vault`, AES-256-GCM, key from `TINA_SECRET_KEY`) and never written to a log.

To connect, set `PORTAL_MCP_URL`, `TINA_PUBLIC_URL` and `TINA_SECRET_KEY` in `.env` (see `.env.example`), start the gateway, then:

```bash
npm run admin -- portal connect           # prints a one-time address to Tina's own page; the PRINCIPAL opens it, continues, signs in and presses Connect
npm run admin -- portal connect tina      # optional: open it signed in as TINA's own school account
npm run admin -- portal status
npm run admin -- portal disconnect [tina]
```

Staff connect their own account from their chat with Tina, not from here (next section).

**Every portal sign-in is tied to the browser that started it.** The address `portal connect` prints, and the link Tina gives a member of staff, both open a page of Tina's own (`/oauth/portal/start`) that names who the connection is for. Pressing Continue there sets a cookie in that browser (only its hash is kept) and goes on to the portal. When the portal sends the browser back, the same cookie must come with it, and the page asks "Connect this account?" naming the person again; only pressing Connect exchanges anything with the portal. A sign-in that comes back in a different browser is refused and ended, so the portal's address cannot be passed to someone else (the principal, say) to capture their sign-in. One person does all of it in one browser: do not copy the address from the address bar to another device part-way.

The portal sends the sign-in back to `<TINA_PUBLIC_URL>/oauth/portal/callback`, so that path must reach the gateway over public HTTPS (the same reverse proxy Teams uses).

Limits to know about:

- **Tina cannot tell who signed in.** The portal has no "who am I" tool, so whoever opens the address is who Tina acts as. Make sure each address is opened by the right account.
- **The portal does not say which tools change things**, which is why the list in `config/portal-tools.json` exists. A new portal look-up asks for confirmation until it is added there.
- **The portal cannot cancel a sign-in.** `portal disconnect` deletes Tina's copy; the portal's own record stays until it expires.
- The portal's sign-in tokens are single use. If Tina's data folder is restored from an old backup, connect again.

## Staff: their own portal account

Any member of staff can connect **their own** TCS Portal account to Tina. She then answers that person with exactly what the portal allows that account, and nothing from anyone else's sign-in.

- **How:** the person asks Tina to "connect my portal". She replies with a one-time link (added to the reply by code, valid 10 minutes), in that person's own verified chat only.
- **Who is connecting is shown, because the portal cannot tell Tina who signed in.** The link opens a page of Tina's own (`/oauth/portal/start`) that says "You are connecting your own TCS Portal account to Tina for <Name>". Pressing Continue uses the link up and goes on to the portal; the page they come back to names them again.
- **Only their own sign-in is ever used for their messages.** There is no fallback: if the portal refuses their account something, Tina says so.
- **Look-ups run straight away; changes wait** for that same person's yes in a later message (the one confirmation rule).
- **Each sign-in is its own encrypted file** (`data/portal-user-<id>-<hash>.vault`). Links in progress are kept only as hashes (`data/portal-starts.json`).
- **Staff tools:** `portal_connect`, `portal_status`, `portal_disconnect` (their own only). They exist when `PORTAL_MCP_URL` and `TINA_PUBLIC_URL` are set.
- **Audit:** every link issued, connection, disconnection and portal call is logged with the person and the profile used (`user:<id>`).

```bash
npm run admin -- portal status                 # also lists which staff are connected, and since when
npm run admin -- portal disconnect <userId>    # forget one person's sign-in (use user:<id> if the id is "tina" or "principal")
```

Things to know:

- **A forwarded link is the weak point.** If a person forwards their link and someone else presses Continue and signs in, Tina would answer the first person with the second person's access. The page names who the connection is for, the link works once and expires in ten minutes, and the person can ask Tina to "disconnect my portal".
- **A connected person is offered every portal tool on each message** (about 80), which makes their replies slower and costlier than the front desk alone.
- **The portal's own audit log shows these calls as that person**, which is accurate, but it cannot tell Tina from that person's own Claude connector.

## What is not built

- Reading or sending from the principal's own mailbox.
- A morning briefing, follow-up chasing, meeting minutes.
- Marking changes inside a returned Word file, and reading PDFs from Drive.
- Real staff data: `config/org.json` holds demo people, and `prompts/tina.md` is a first persona.
- Group chats and Teams channels: only one-to-one chats are handled.

## Quick start

```bash
npm install
npm test            # 31 tests, all against mocked platforms and a scripted model
npm run doctor      # checks keys, mailbox and channel settings, and says what to fix
npm run chat        # talk to Tina in the terminal as the principal (needs only ANTHROPIC_API_KEY)
npm run chat -- --as teacher.1
```

```bash
cp .env.example .env   # fill in keys; only channels with credentials start
npm run gateway
```

| Channel | What you need | Public URL |
|---|---|---|
| Telegram | A bot from @BotFather and its token | No (long polling) |
| Email | A mailbox for Tina with IMAP/SMTP and an app password | No (polls the inbox) |
| Teams | An Azure Bot resource (single-tenant) with the Teams channel, its app ID, a client secret and the tenant ID; a Teams app package installed for staff | Yes: messaging endpoint `https://<host>/webhooks/teams` |

Keys live only in `.env` or the host's environment, never in the repository.

### Linking people

```bash
npm run admin -- pair teacher.1                               # 6-digit code, valid 30 minutes, single use
npm run admin -- link email someone@school.example teacher.1  # register a mailbox
npm run admin -- staff import staff.csv                       # many people at once; each line: email,name,role (role defaults to teacher)
npm run admin -- staff list
npm run admin -- outbox | approve all | cancel M003 | retry
```

The person sends the code to Tina on Telegram or Teams, and that account is linked to them.

### Teams specifics

The Teams app package (what an administrator uploads in the Teams admin centre) is built on the server from `TEAMS_APP_ID` and `TINA_PUBLIC_URL` in `.env`:

```bash
bash /opt/tina/tina/deploy/teams/make-app.sh   # writes /tmp/tina-teams.zip
```

The manifest (`deploy/teams/manifest.template.json`) was written from memory of Microsoft's schema and has not been uploaded to a real tenant yet.

- Incoming calls must carry a token signed by the Bot Framework Connector, issued for this bot, matching the activity's `serviceUrl`, on the Teams channel, **from the configured tenant**. Anything else gets a 401 and is logged with the reason.
- People are identified by their Entra object ID, so renaming a display name changes nothing.
- Tina can only start a Teams message to someone who has messaged her at least once.
- To receive uploaded files, and for Tina to send one back, the Teams app manifest needs `"supportsFiles": true`. Teams does not let a bot attach a file directly: Tina offers it, the person presses Accept, and it is saved to their OneDrive and shown in the chat. An offer waits 24 hours.

## Adding a skill

Write a module exporting a `Skill` (a function from the verified person to the tools they may use) and add it to `SKILLS` in `src/skills.ts`. Use the `tool()` helper so writes and refusals are audited, and check permissions in code by throwing. To send someone a message, call `draftMessage()` from `src/outbound.ts`; it goes through approval. A skill that changes something outside Tina takes the message's `Pending` (see `src/google/skill.ts`): call `pending.propose()` in place of making the change, and register how to carry it out with `pending.on()`.

## Deploying

One small Ubuntu 22.04/24.04 server. Run as root:

```bash
curl -fsSL https://raw.githubusercontent.com/andyxover/gpt-ai-assistant/claude/upbeat-allen-69i70o/tina/deploy/install.sh | bash
```

Then `tina doctor`, `tina start`, `tina logs`. Telegram and email need no inbound port. Teams and the sign-ins need an HTTPS reverse proxy forwarding `/webhooks/teams`, `/oauth/portal/start`, `/oauth/portal/callback` and `/oauth/google/callback` to `127.0.0.1:8787`. (Google can also be connected without one, with `--loopback`.)

## Not yet verified

Staff connecting their own portal account (the link, Tina's page, the sign-in coming back, and calls under a member of staff's own sign-in) has only run against the stand-in portal, not the real one.

Every channel is tested against mocked platform APIs and a scripted model. **Nothing has run against a real Claude key, mailbox, Telegram bot, Azure/Teams tenant, the real TCS portal, or real Google** (the portal and Google connections are tested against stand-ins written from the portal's source code and from Google's API reference), and the install script has not been run on a server. For Google, the sign-in, the calendar's behaviour on a calendar shared from another account (who appears as organiser, how invitations read), Gmail and Drive on a Shared Drive all still need a first real run. Sending a file in Teams follows Microsoft's file-consent flow from memory of its documentation, which could not be opened from the build environment. The Teams adapter follows Microsoft's published Connector authentication rules, but details such as how plain-text line breaks render in Teams are only confirmed once a real bot is connected.
