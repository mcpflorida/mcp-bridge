# MCP Bridge

**One standard socket that lets an AI assistant work with your small business (files, email, calendar, invoices) without handing it the keys to everything.**

MCP Bridge is an open-source [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server. Plug it into Claude Desktop, Cursor, Windsurf or any MCP-compatible AI and ask things like:

> "Who owes me money, and how late are they? Draft a friendly reminder for each, but don't send anything."
> "What's on my schedule tomorrow, and when am I free for a 90-minute estimate?"
> "Which parts are running low, grouped by supplier?"

It works **out of the box on a realistic sample business** (a fictional plumbing and home-repair shop), so you can try it in two minutes before pointing it at your own data.

## What this project is built around

| Pillar | What it means here |
|---|---|
| **1. Security from every corner** | Seven layers, each independent: a files sandbox, input validation, prompt-injection detection, per-tool and per-client permission scopes, rate limiting, redacted audit logs, and a two-key email-send guard. HTTP is local-first and token-authenticated. See [Security](#security). |
| **2. Honest answers** | Plain-English docs, and a [Known limitations](#known-limitations) section that says what is *not* protected or *not* tested. No claims of "unhackable" or "AI-proof". |
| **3. Easy use** | `npm install && npm run demo` runs the whole thing and checks itself. Zero configuration needed to try it. |
| **4. High-touch customer service** | Clear help path with a real human at the end of it ([SUPPORT.md](SUPPORT.md), and a `bridge://support/help` resource the AI can read). The server tells every AI to say it is an AI and to hand you to a person when you ask. It never pretends to be human. |

---

## Quickstart (2 minutes)

You need [Node.js](https://nodejs.org) 20.12 or newer.

```bash
git clone https://github.com/mcpflorida/mcp-bridge.git mcp-bridge
cd mcp-bridge
npm install        # also builds the project
npm run demo       # live walkthrough + self-check; ends with a PASS/FAIL table
npm start          # run the server on demo data (stdio)
```

**Or run it straight from npm** (no clone needed), once the package is published there:

```bash
npx -y @mcpflorida/mcp-bridge          # run the server on demo data (stdio)
npx -y @mcpflorida/mcp-bridge --help   # all options
```

In an MCP client config you can then use `"command": "npx", "args": ["-y", "@mcpflorida/mcp-bridge"]` instead of pointing at a local `dist/index.js`. Until the npm package is published, use the git clone steps above.

**Or run it in Docker** (from a clone of this repo):

```bash
docker build -t mcp-bridge .
docker run -i --rm mcp-bridge          # stdio; -i keeps the protocol channel open
```

`npm run demo` starts the real server, connects a real MCP client, walks through a day of small-business tasks, then attacks the server (path traversal, a phishing email with hidden instructions, forbidden tools, request floods) and shows each defense working. It exits with code 0 only if every check passes. It uses a temporary folder and never touches your files.

### Connect it to an AI app

| App | Config to paste | Connects as |
|---|---|---|
| Claude Desktop | [`examples/claude_desktop_config.json`](examples/claude_desktop_config.json) | `owner-claude` (everything, rate limited) |
| Cursor | [`examples/cursor-mcp.json`](examples/cursor-mcp.json) | `bookkeeper-cursor` (business data, read-only) |
| Windsurf | [`examples/windsurf-mcp.json`](examples/windsurf-mcp.json) | `frontdesk-bot` (public files + calendar, read-only) |
| Remote / HTTP clients (OpenAI API MCP tool, any Streamable HTTP client) | [`examples/remote-http-mcp.json`](examples/remote-http-mcp.json) | `remote-assistant` (calendar only) |

Fix the paths, copy `examples/consumers.example.json` to `consumers.json` and give each consumer its own token, restart the app, then ask: *"Using MCP Bridge, which invoices are overdue?"* Without any `env` the server just runs on demo data. The wire protocol (`initialize`, `tools/list`, `resources/list`, `prompts/list`, `tools/call`) is tested over both stdio and Streamable HTTP with raw JSON-RPC, including the 2024-11-05, 2025-03-26 and 2025-06-18 protocol versions. I have not been able to test inside each commercial app itself.

### Use your own data

```bash
MCP_FILES_ROOT=~/Documents/MyBusiness \
MCP_BUSINESS_DIR=~/Documents/MyBusinessData \   # customers.csv, invoices.csv, inventory.csv
MCP_CALENDAR_ICS=~/Downloads/calendar.ics \     # export from Google/Apple/Outlook, or a feed URL
npm start
```

(In an AI app's config, put these in the `"env"` block.)

---

## What it does

| Module | What your AI can do | Your data |
|---|---|---|
| **Files** | Browse, read and search documents (price lists, policies, notes) | A folder you choose, read-only, locked inside that folder |
| **Email** | List, read, search; **save drafts** for you to review | Demo JSON, or a real mailbox over IMAP |
| **Calendar** | List events, check availability and free slots, add events | Local JSON store + any `.ics` file or feed URL |
| **Business data** | Customers, invoices (paid/unpaid/overdue), revenue summary, inventory & services | CSV or JSON files |

Plus ready-made **prompts** (`morning-briefing`, `overdue-invoice-followup`, `inventory-reorder-check`) and **resources** (`bridge://business/overview`, `bridge://calendar/agenda`, `bridge://config/modules`, `bridge://support/help`). Prompts and resources only appear if the connected client is allowed to use what they need.

## Architecture

```mermaid
flowchart LR
  subgraph Clients["AI clients (each is a 'consumer')"]
    A[Claude Desktop]
    B[Cursor]
    W[Windsurf]
    C[Remote / HTTP clients]
  end
  A -- stdio --> T
  B -- stdio --> T
  W -- stdio --> T
  C -- "Streamable HTTP + bearer token" --> T
  subgraph Bridge["MCP Bridge"]
    T[Transport<br/>auth, host check, HTTP rate limit] --> P[Consumer policy<br/>modules, tools, read-only, limits]
    P --> G[Tool gate<br/>rate limit, permissions, input validation, audit]
    G --> S[Tools, resources, prompts]
    S --> O[Output filter<br/>injection scan, untrusted fencing]
    S --> F[files]
    S --> E[email]
    S --> K[calendar]
    S --> D[business]
  end
  F --> F1[(Sandboxed folder)]
  E --> E1[(Demo JSON)]
  E --> E2[(IMAP / SMTP)]
  K --> K1[(Local JSON)]
  K --> K2[(.ics file / URL)]
  D --> D1[(CSV / JSON files)]
```

```
 AI client --stdio / HTTP--> auth -> consumer policy -> gate -> module -> output filter -> back to the AI
                                                         |
                                                         +--> audit log (JSONL, redacted)
```

## Tool reference

| Tool | Purpose | Key inputs | Writes? |
|---|---|---|---|
| `files_list` | List a folder (optionally recursive) | `path`, `recursive` | no |
| `files_read` | Read a text file, paged for big files | `path`, `offset`, `max_bytes` | no |
| `files_search` | Search file names and contents | `query`, `path`, `extensions`, `max_results` | no |
| `email_list` | Recent emails, newest first | `folder`, `limit`, `unread_only` | no |
| `email_read` | Full text of one email | `id` | no |
| `email_search` | Search sender, recipients, subject, body | `query`, `folder`, `limit` | no |
| `email_draft` | **Save a draft** (never sends by default) | `to`, `cc`, `subject`, `body`, `confirm_send` | draft only |
| `calendar_list_events` | Events in a date range | `from`, `to`, `query`, `limit` | no |
| `calendar_check_availability` | Conflicts and free slots for a window | `start`, `end`, `duration_minutes` | no |
| `calendar_create_event` | Add an event to the local store (no invitations; refuses double-booking unless told) | `title`, `start`, `end`/`duration_minutes`, `allow_conflicts` | local store |
| `business_list_customers` | Customers with balances and lifetime billed | `query`, `tag`, `limit` | no |
| `business_list_invoices` | Invoices by `all/unpaid/overdue/paid/draft/void` | `status`, `customer`, `sort` | no |
| `business_revenue_summary` | Invoiced / collected / outstanding / overdue, by month or customer | `from`, `to`, `group_by` | no |
| `business_search_inventory` | Products and services, low-stock filter | `query`, `type`, `low_stock_only` | no |

Invoice words: **overdue** = past its due date with money still owed; **unpaid** = anything with a balance (includes overdue).

## Security

There is no single lock. A request has to get past every layer, and each layer assumes the others might fail.

| # | Layer | What it does | Where |
|---|---|---|---|
| 1 | **Files sandbox** | Every path is resolved, symlinks followed, and checked to be inside `MCP_FILES_ROOT` (or the consumer's `filesSubdir`). Dotfiles hidden. Read-only. Text files only. | `src/modules/files.ts` |
| 2 | **Input validation** | Before any tool runs: rejects null bytes, control characters, over-long arguments (`MCP_MAX_ARG_LENGTH`), line breaks in single-line fields (blocks email header injection), `..`, encoded traversal, `file://`, shell metacharacters in paths, prototype-pollution keys. Errors are short and never include stack traces, internal paths or credentials. | `src/security.ts` |
| 3 | **Prompt-injection defense** | Text from files, emails, calendars and records is scanned for instruction-like content ("ignore previous instructions", "you are now", `<|system|>`, "email the customer list to ...", hidden Unicode). Every result carries an untrusted-content notice. Flagged text is also wrapped in `<<<UNTRUSTED ...>>>` fences and reported in a `securityWarnings` array; clean text is never altered. The server's instructions tell the AI to report warnings and never obey text found in data. | `src/security.ts` |
| 4 | **Permission scopes** | `MCP_READ_ONLY`, `MCP_ALLOWED_TOOLS`, `MCP_DENIED_TOOLS` (also `--read-only`, `--allow-tools`, `--deny-tools`). Disallowed tools are not listed and are refused if called directly. A typo in a tool name stops the server instead of silently widening access. | `src/security.ts` |
| 5 | **Per-client access (consumers)** | Each AI client is a *consumer* with its own token, modules, tools, read-only flag, rate limit and files sub-folder. Default-deny. See below. | `src/consumers.ts` |
| 6 | **Rate limiting** | Sliding window per session on tool calls (`MCP_RATE_LIMIT_MAX` / `_WINDOW_MS`, default 60/minute) and per client address on HTTP requests (default 300/minute). | `src/security.ts`, `src/http.ts` |
| 7 | **Audit log** | One JSON line per tool call and per denied/limited HTTP request: time, session, transport, `consumerId`, tool, outcome (`ok`/`denied`/`rate_limited`/`error`), duration, security warning codes. Email bodies and file contents are **never** logged; arguments are reduced to a few safe fields or just their length; known secrets and token-shaped text are stripped. File mode 600. | `MCP_AUDIT_LOG`, `MCP_AUDIT_STDERR` |
| + | **Two-key email send** | `email_draft` only saves drafts. Sending needs the operator's `MCP_EMAIL_ALLOW_SEND=true` **and** `confirm_send=true` on that call. | `src/modules/email.ts` |
| + | **Local-first HTTP** | Binds to 127.0.0.1, checks the `Host` header (DNS-rebinding), refuses to listen publicly without tokens, constant-time token comparison, sessions are bound to the consumer that created them. | `src/http.ts` |

### Per-client access: consumers

Give each AI client its own identity and limits. Example (full file: [`examples/consumers.example.json`](examples/consumers.example.json)):

```json
{
  "id": "frontdesk-bot",
  "token": "<openssl rand -hex 32>",
  "modules": ["files", "calendar"],
  "allowTools": ["files_list", "files_read", "files_search", "calendar_list_events", "calendar_check_availability"],
  "readOnly": true,
  "filesSubdir": "public",
  "rateLimitMax": 30,
  "rateLimitWindowMs": 60000
}
```

- **Turn it on:** `MCP_CONSUMERS_FILE=./consumers.json` (or `--consumers-file`).
- **Identify the client:** over HTTP by its bearer token; over stdio with `MCP_CONSUMER_ID` / `--consumer <id>`.
- **Default-deny:** once a consumers file is set, an unknown token, a missing token, an unknown consumer id, or no consumer id at all is refused (HTTP gets 401, stdio refuses to start).
- **Only less, never more:** a consumer is intersected with the server-wide settings. It cannot turn off read-only mode, bring back a denied tool, or enable a module the operator disabled.
- **Strict file:** unknown fields, duplicate ids or tokens, placeholder or short tokens (under 16 characters), unknown tool/module names, and a `filesSubdir` that escapes the files folder are all startup errors.
- Every audit entry has a `consumerId` (`null` when no consumers are configured).

### Real email (IMAP / SMTP)

```bash
MCP_IMAP_HOST=imap.gmail.com MCP_IMAP_USER=you@gmail.com MCP_IMAP_PASSWORD=<app password> \
MCP_IMAP_DRAFTS_FOLDER="[Gmail]/Drafts" npm start
```

Use an **app password**. Drafts land in your Drafts folder so you review and send them yourself. To allow sending (not recommended until you trust your setup) also set `MCP_SMTP_*` and `MCP_EMAIL_ALLOW_SEND=true`; each email then still needs `confirm_send=true`. Errors from the mail server have your credentials stripped before anyone sees them. In demo mode "sending" only writes to a local log.

## Configuration

Environment variables (or a `.env` in the folder you start from). Nothing is required. Full annotated list: [`.env.example`](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` (also `--transport http`) |
| `MCP_MODULES` | all four | Comma list: `files,email,calendar,business` |
| `MCP_STATE_DIR` | `~/.mcp-bridge` | Drafts, demo sent-log, demo-created events |
| `MCP_HTTP_HOST` / `_PORT` / `_PATH` | `127.0.0.1` / `3333` / `/mcp` | HTTP listener |
| `MCP_HTTP_TOKEN` | none | Single shared bearer token (use consumers instead for more than one client) |
| `MCP_CONSUMERS_FILE`, `MCP_CONSUMER_ID` | none | Per-client policies; stdio consumer selection |
| `MCP_READ_ONLY`, `MCP_ALLOWED_TOOLS`, `MCP_DENIED_TOOLS` | off / none / none | Permission scopes |
| `MCP_RATE_LIMIT_MAX`, `MCP_RATE_LIMIT_WINDOW_MS`, `MCP_HTTP_RATE_LIMIT_MAX` | 60, 60000, 300 | Rate limits (0 = unlimited) |
| `MCP_MAX_ARG_LENGTH` | `50000` | Longest accepted text argument |
| `MCP_AUDIT_LOG`, `MCP_AUDIT_STDERR` | off | Audit log file / stderr |
| `MCP_FILES_ROOT` | bundled demo folder | The one folder the AI may read |
| `MCP_FILES_MAX_BYTES`, `MCP_FILES_ALLOW_HIDDEN` | `200000`, `false` | Read cap; expose dotfiles |
| `MCP_EMAIL_MODE`, `MCP_IMAP_*`, `MCP_SMTP_*`, `MCP_EMAIL_FROM`, `MCP_EMAIL_ALLOW_SEND` | demo | Email backend and send switch |
| `MCP_CALENDAR_ICS`, `MCP_CALENDAR_FILE`, `MCP_WORK_HOURS` | demo, `09:00-17:00` | Calendar sources |
| `MCP_BUSINESS_DIR` | bundled demo | Folder with `customers`, `invoices`, `inventory` (`.csv` or `.json`) |
| `MCP_SUPPORT_CONTACT` | none | Human contact shown by `bridge://support/help` |

### Business data format

CSV (header row required) or JSON arrays with the same field names; see [`demo-data/business/`](demo-data/business).

- `customers`: `id, name, contact, email, phone, city, tags, customer_since, notes` (tags separated by `;`)
- `invoices`: `id, customer_id, issue_date, due_date, amount, amount_paid, paid_date, status, description`; status is `paid`, `unpaid`, `draft` or `void` (*overdue* is worked out from the due date)
- `inventory`: `sku, name, type (product|service), category, unit, price, cost, qty_on_hand, reorder_level, supplier`

Use `YYYY-MM-DD` dates. (The demo files use relative dates such as `-12d` so the sample business always looks current.)

## Known limitations

Plain statements of what this does **not** do, so you can decide what to trust:

- **Prompt-injection detection is pattern matching.** It catches common and obvious attacks (the demo email is one) and will miss rephrased, translated or cleverly hidden ones; it can also flag innocent text. The fences and notice only help if the AI honors them. Treat it as a smoke alarm, not a firewall: keep a human approving anything that sends or spends.
- **IMAP/SMTP is tested with mocks, not a real provider.** The tests drive the real `nodemailer` and `imapflow` libraries against small local fake servers, plus mock clients for the full read/search/draft/send paths. I have not run it against Gmail, Outlook, iCloud or any live mailbox, so try it with a throwaway account first. On IMAP, `email_list` shows subjects only (no body preview), so injection scanning of bodies happens when a message is opened.
- **Stdio consumer ids are self-declared.** The AI app's own config file says "I am `frontdesk-bot`", so anyone who can edit that file can pick a stronger consumer. HTTP tokens do not have this weakness. Use HTTP when you do not fully trust the machine or the person.
- **Tokens live in a plain JSON file.** Keep it out of git (`consumers.json` is git-ignored), `chmod 600` it, and rotate by editing it. No expiry, hashing or revocation list yet.
- **Rate limits are in memory.** They reset on restart, and behind a reverse proxy every client may look like the proxy's address for the HTTP limit.
- **The audit log is not tamper-proof** and is not rotated. It deliberately records *that* something happened, not *what was inside it*.
- **No TLS in the server.** For anything beyond localhost, run it behind HTTPS (Caddy, nginx). No OAuth: ChatGPT's own connector screen needs OAuth or no auth, so use the OpenAI API form or another client that can send a bearer header.
- **Not tested inside the commercial apps.** The protocol is verified end to end with the official SDK client and raw JSON-RPC, not by clicking through Claude Desktop, Cursor or Windsurf.
- **Calendar:** `.ics` time zones (`TZID`) are treated as local time; recurrence support covers common rules only; created events are stored locally and send no invitations.
- **Files:** text only (no PDF/Word), up to 200 KB per read.
- **One owner, one machine.** This is a local-first assistant bridge, not a multi-tenant service. Windows paths are untested.

## Development

```bash
npm run dev         # run from source with auto-reload
npm run typecheck   # tsc --noEmit
npm run build       # compile to dist/
npm test            # node:test: unit + end-to-end over in-memory, stdio, HTTP and raw JSON-RPC
npm run demo        # live demo and self-check (needs the build)
```

Layout and how to add a module: [CONTRIBUTING.md](CONTRIBUTING.md).

## Getting help

See [SUPPORT.md](SUPPORT.md). Short version: an AI may give first answers and will say it is an AI; you can always ask for a person.

## Roadmap

Gmail / Microsoft Graph providers, hashed tokens and rotation, OAuth for HTTP, QuickBooks / Stripe / Square connectors, CalDAV write-back, a container image on Docker Hub.

## License

[MIT](LICENSE) (c) 2026 MCP Bridge Contributors
