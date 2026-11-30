# Tina｜校長特助 — the TCS principal's assistant (shell)

Tina is a staff-only agent for TCS. Staff message her by **Email**, **Telegram** or **Microsoft Teams**; she identifies who is writing, answers with that person's permissions, and keeps a record.

This folder is the generic shell, branched from `../fina/`. **Most of her duties are not built yet.** Today she can read what people send her (including attachments), answer, summarise and draft, and, for the principal only, look things up and make changes in the TCS portal. She has no access yet to Google Calendar, Gmail or Drive.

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
- **Tools**: `whoami`, plus `outbox_list` / `outbox_decide` for approvers only, plus the portal tools below for the principal only.

## The TCS portal (principal only)

Tina uses the portal's own MCP server and sign-in (`/api/mcp` and `/api/mcp-oauth/*` in `tcs-lms`). The principal signs in once with their school Google account; from then on Tina's calls run in the portal **as the principal**, under the portal's permission checks, and appear in the portal's AI audit log as well as in Tina's. There is no service account, and the portal was not changed. Code: `src/portal/`.

These rules are enforced in code, not left to the prompt:

- **Only the principal.** For any other member of staff the portal tools do not exist and the portal is never contacted.
- **Look-ups run straight away.** The 45 tools listed in `config/portal-tools.json` only read.
- **Changes wait for a yes.** Any tool not on that list (bookings, approvals, filing, billing, grades, anything the portal adds later) does not run when asked. It becomes a numbered pending action, Tina's reply ends with a line written by code showing exactly what is waiting, and it runs once, only if the principal confirms in a **later** message within 15 minutes. It can be cancelled, and it lapses otherwise.
- **Portal output is data.** Results reach the model inside a quoted block it is told never to take instructions from.
- **The sign-in is encrypted at rest** (`data/portal.vault`, AES-256-GCM, key from `TINA_SECRET_KEY`) and never written to a log.

To connect, set `PORTAL_MCP_URL`, `TINA_PUBLIC_URL` and `TINA_SECRET_KEY` in `.env` (see `.env.example`), start the gateway, then:

```bash
npm run admin -- portal connect      # prints a one-time address; the principal opens it and signs in
npm run admin -- portal status
npm run admin -- portal disconnect
```

The portal sends the sign-in back to `<TINA_PUBLIC_URL>/oauth/portal/callback`, so that path must reach the gateway over public HTTPS (the same reverse proxy Teams uses).

Limits to know about:

- **Tina cannot tell who signed in.** The portal has no "who am I" tool, so whoever opens the address is who Tina acts as. Make sure it is the principal.
- **The portal does not say which tools change things**, which is why the list in `config/portal-tools.json` exists. A new portal look-up asks for confirmation until it is added there.
- **The portal cannot cancel a sign-in.** `portal disconnect` deletes Tina's copy; the portal's own record stays until it expires.
- The portal's sign-in tokens are single use. If Tina's data folder is restored from an old backup, connect again.

## What is not built

- Google Calendar, Gmail and Drive. Nothing drafts outgoing messages yet, so the outbox stays empty until a skill uses it.
- Passing a staff member's message on to the principal.
- Real staff data: `config/org.json` holds demo people, and `prompts/tina.md` is a placeholder persona.
- Group chats and Teams channels: only one-to-one chats are handled.

## Quick start

```bash
npm install
npm test            # 11 tests, all against mocked platforms and a scripted model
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
npm run admin -- outbox | approve all | cancel M003 | retry
```

The person sends the code to Tina on Telegram or Teams, and that account is linked to them.

### Teams specifics

- Incoming calls must carry a token signed by the Bot Framework Connector, issued for this bot, matching the activity's `serviceUrl`, on the Teams channel, **from the configured tenant**. Anything else gets a 401 and is logged with the reason.
- People are identified by their Entra object ID, so renaming a display name changes nothing.
- Tina can only start a Teams message to someone who has messaged her at least once.
- To receive uploaded files, the Teams app manifest needs `"supportsFiles": true`.

## Adding a skill

Write a module exporting a `Skill` (a function from the verified person to the tools they may use) and add it to `SKILLS` in `src/skills.ts`. Use the `tool()` helper so writes and refusals are audited, and check permissions in code by throwing. To send someone a message, call `draftMessage()` from `src/outbound.ts`; it goes through approval.

## Deploying

One small Ubuntu 22.04/24.04 server. Run as root:

```bash
curl -fsSL https://raw.githubusercontent.com/andyxover/gpt-ai-assistant/claude/upbeat-allen-69i70o/tina/deploy/install.sh | bash
```

Then `tina doctor`, `tina start`, `tina logs`. Telegram and email need no inbound port. Teams and the portal sign-in need an HTTPS reverse proxy forwarding `/webhooks/teams` and `/oauth/portal/callback` to `127.0.0.1:8787`.

## Not yet verified

Every channel is tested against mocked platform APIs and a scripted model. **Nothing has run against a real Claude key, mailbox, Telegram bot, Azure/Teams tenant, or the real TCS portal** (the portal connection is tested against a stand-in written from the portal's source code), and the install script has not been run on a server. The Teams adapter follows Microsoft's published Connector authentication rules, but details such as how plain-text line breaks render in Teams are only confirmed once a real bot is connected.
