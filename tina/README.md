# Tina｜校長特助 — the TCS principal's assistant (shell)

Tina is a staff-only agent for TCS. Staff message her by **Email**, **Telegram** or **Microsoft Teams**; she identifies who is writing, answers with that person's permissions, and keeps a record.

This folder is the generic shell, branched from `../fina/`. **Her actual duties are not built yet**: she has no access to calendars, student records, the TCS portal or any other school data. Today she can read what people send her (including attachments), answer, summarise and draft.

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
- **Tools**: `whoami`, plus `outbox_list` / `outbox_decide` for approvers only.

## What is not built

- Any job-specific skill. Nothing drafts outgoing messages yet, so the outbox stays empty until a skill uses it.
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

Then `tina doctor`, `tina start`, `tina logs`. Telegram and email need no inbound port. Teams needs an HTTPS reverse proxy forwarding `/webhooks/teams` to `127.0.0.1:8787`.

## Not yet verified

Every channel is tested against mocked platform APIs and a scripted model. **Nothing has run against a real Claude key, mailbox, Telegram bot, or Azure/Teams tenant**, and the install script has not been run on a server. The Teams adapter follows Microsoft's published Connector authentication rules, but details such as how plain-text line breaks render in Teams are only confirmed once a real bot is connected.
