import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BridgeConfig, ImapSettings, SmtpSettings } from "../config.js";
import {
  BridgeError,
  ok,
  readJsonFile,
  resolveRelative,
  safe,
  includesAll,
  terms,
  toLocalISO,
  truncate,
  writeJsonFile,
} from "../util.js";
import { Redactor, scanText, scrubPaths, secureOutput, type Finding, type SecurityWarning } from "../security.js";
import type { BridgeModule } from "./types.js";

export interface EmailSummary {
  id: string;
  folder: string;
  from: string;
  to: string[];
  subject: string;
  date: string;
  read: boolean;
  snippet: string;
  /** Findings from scanning the FULL body (the snippet is only a short preview). Set by providers that have the body at list time. */
  bodyFlags?: Finding[];
}
export interface EmailMessage extends EmailSummary {
  cc: string[];
  body: string;
}
export interface DraftInput {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}
export interface ListOptions {
  folder: string;
  limit: number;
  unreadOnly: boolean;
}

/**
 * The provider interface. Implement this to plug in Gmail API, Microsoft Graph, etc.
 * Providers must NEVER send mail from createDraft(); send() is only called after the module has
 * verified the explicit confirmation flag and the server-level MCP_EMAIL_ALLOW_SEND switch.
 */
export interface EmailProvider {
  readonly mode: "demo" | "imap";
  list(opts: ListOptions): Promise<EmailSummary[]>;
  read(id: string): Promise<EmailMessage>;
  search(query: string, opts: { folder: string; limit: number }): Promise<EmailSummary[]>;
  createDraft(draft: DraftInput): Promise<{ id: string; folder: string }>;
  send(draft: DraftInput): Promise<{ id: string; simulated: boolean }>;
}

const MAX_BODY_CHARS = 20_000;
const out = (data: object) => ok(secureOutput(data, "email"));

/** Result for list/search: scans subjects and previews, and also surfaces findings from each message's full body. */
function listOut(base: Record<string, unknown>, items: EmailSummary[]) {
  const extra: SecurityWarning[] = [];
  const emails = items.map((item, i) => {
    const { bodyFlags, ...rest } = item;
    if (!bodyFlags?.length) return rest;
    for (const f of bodyFlags) extra.push({ ...f, location: "emails[" + i + "].body (full text; open it with email_read)" });
    return { ...rest, suspicious: true, snippet: "[withheld: message flagged as suspicious; open it with email_read to see it fenced]" };
  });
  const res = secureOutput({ ...base, emails }, "email");
  if (extra.length) res.securityWarnings = [...(res.securityWarnings ?? []), ...extra];
  return ok(res);
}

// ------------------------------------------------------------------ demo provider

interface DemoEmailRecord {
  id: string;
  from: string;
  to?: string[] | string;
  cc?: string[] | string;
  subject: string;
  date: string;
  body: string;
  read?: boolean;
}

const asList = (v: string[] | string | undefined): string[] => (Array.isArray(v) ? v : v ? [v] : []);

export class DemoEmailProvider implements EmailProvider {
  readonly mode = "demo" as const;
  private draftsFile: string;
  private sentFile: string;

  constructor(
    private demoFile: string,
    stateDir: string,
    private now: () => Date,
  ) {
    this.draftsFile = path.join(stateDir, "email", "drafts.json");
    this.sentFile = path.join(stateDir, "email", "sent.json");
  }

  private async load(folder: string): Promise<EmailMessage[]> {
    const f = folder.toLowerCase();
    if (f === "inbox") {
      const raw = await readJsonFile<DemoEmailRecord[]>(this.demoFile, []);
      const now = this.now();
      return raw.map((r) => {
        const rel = resolveRelative(r.date, now);
        const date = rel ? toLocalISO(rel) : new Date(r.date).toISOString();
        return {
          id: r.id,
          folder: "inbox",
          from: r.from,
          to: asList(r.to),
          cc: asList(r.cc),
          subject: r.subject,
          date,
          read: r.read ?? false,
          snippet: truncate(r.body.replace(/\s+/g, " "), 120),
          body: r.body,
        };
      });
    }
    if (f === "drafts" || f === "sent") {
      return readJsonFile<EmailMessage[]>(f === "drafts" ? this.draftsFile : this.sentFile, []);
    }
    throw new BridgeError('Demo mode has the folders "inbox", "drafts" and "sent".');
  }

  private static summary(m: EmailMessage): EmailSummary {
    const { body, cc: _c, ...rest } = m;
    const bodyFlags = scanText(body);
    return bodyFlags.length ? { ...rest, bodyFlags } : rest;
  }

  async list({ folder, limit, unreadOnly }: ListOptions): Promise<EmailSummary[]> {
    const all = await this.load(folder);
    return all
      .filter((m) => !unreadOnly || !m.read)
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit)
      .map(DemoEmailProvider.summary);
  }

  async read(id: string): Promise<EmailMessage> {
    for (const folder of ["inbox", "drafts", "sent"]) {
      const hit = (await this.load(folder)).find((m) => m.id === id);
      if (hit) return { ...hit, body: truncate(hit.body, MAX_BODY_CHARS) };
    }
    throw new BridgeError(`No email with id "${id}".`);
  }

  async search(query: string, { folder, limit }: { folder: string; limit: number }): Promise<EmailSummary[]> {
    const t = terms(query);
    return (await this.load(folder))
      .filter((m) => includesAll([m.from, m.to.join(" "), m.subject, m.body].join("\n"), t))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit)
      .map(DemoEmailProvider.summary);
  }

  private toRecord(draft: DraftInput, folder: string, id: string): EmailMessage {
    return {
      id,
      folder,
      from: "me@demo.local",
      to: draft.to,
      cc: draft.cc ?? [],
      subject: draft.subject,
      date: toLocalISO(this.now()),
      read: true,
      snippet: truncate(draft.body.replace(/\s+/g, " "), 120),
      body: draft.body,
    };
  }

  async createDraft(draft: DraftInput) {
    const id = `draft-${randomUUID().slice(0, 8)}`;
    const drafts = await readJsonFile<EmailMessage[]>(this.draftsFile, []);
    drafts.push(this.toRecord(draft, "drafts", id));
    await writeJsonFile(this.draftsFile, drafts);
    return { id, folder: "drafts" };
  }

  /** Demo "send" only records the message in the local sent log; nothing leaves this machine. */
  async send(draft: DraftInput) {
    const id = `sent-${randomUUID().slice(0, 8)}`;
    const sent = await readJsonFile<EmailMessage[]>(this.sentFile, []);
    sent.push(this.toRecord(draft, "sent", id));
    await writeJsonFile(this.sentFile, sent);
    return { id, simulated: true };
  }
}

// ------------------------------------------------------------------ IMAP / SMTP provider

type Addr = { name?: string; address?: string };
export interface ImapFetchMessage {
  uid: number;
  flags?: Set<string>;
  envelope?: { date?: Date | string; subject?: string; from?: Addr[]; to?: Addr[] };
  source?: Buffer;
}
/** The small slice of the imapflow client that the provider uses (lets tests inject a mock). */
export interface ImapClientLike {
  connect(): Promise<unknown>;
  logout(): Promise<unknown>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  readonly mailbox: unknown;
  fetch(range: string, query: Record<string, unknown>, options?: Record<string, unknown>): AsyncIterable<ImapFetchMessage>;
  fetchOne(seq: string, query: Record<string, unknown>, options?: Record<string, unknown>): Promise<ImapFetchMessage | false>;
  search(query: Record<string, unknown>, options?: Record<string, unknown>): Promise<number[] | false>;
  append(path: string, content: Buffer, flags?: string[]): Promise<{ uid?: number } | false>;
}
export interface MailerLike {
  sendMail(message: Record<string, unknown>): Promise<{ messageId?: string; message?: unknown }>;
}
export interface ParsedMailLike {
  from?: { text: string };
  to?: { text: string } | { text: string }[];
  cc?: { text: string } | { text: string }[];
  subject?: string;
  date?: Date;
  text?: string;
}
export interface ImapDeps {
  createClient(settings: ImapSettings): Promise<ImapClientLike>;
  createMailer(options: Record<string, unknown>): Promise<MailerLike>;
  parseMail(source: Buffer): Promise<ParsedMailLike>;
}

/** Real implementations: imapflow, nodemailer and mailparser, loaded on demand (they are optional dependencies). */
export const defaultImapDeps: ImapDeps = {
  async createClient(s) {
    const mod = await import("imapflow").catch(() => {
      throw new BridgeError('IMAP mode needs the optional "imapflow" package. Run: npm install imapflow');
    });
    return new mod.ImapFlow({
      host: s.host,
      port: s.port,
      secure: s.secure,
      auth: { user: s.user, pass: s.password },
      logger: false,
    }) as unknown as ImapClientLike;
  },
  async createMailer(options) {
    const nodemailer = await import("nodemailer").catch(() => {
      throw new BridgeError('Drafting and sending need the optional "nodemailer" package. Run: npm install nodemailer');
    });
    return nodemailer.createTransport(options as never) as unknown as MailerLike;
  },
  async parseMail(source) {
    const { simpleParser } = await import("mailparser").catch(() => {
      throw new BridgeError('Reading IMAP mail needs the optional "mailparser" package. Run: npm install mailparser');
    });
    return (await simpleParser(source)) as unknown as ParsedMailLike;
  },
};

/**
 * Real mailbox access via IMAP (read, search, save drafts) and SMTP (send, only when explicitly allowed).
 * Connections are opened per operation, which is simple and robust for low-volume assistant use.
 * Every error that leaves this class has had the configured credentials removed.
 */
export class ImapEmailProvider implements EmailProvider {
  readonly mode = "imap" as const;
  private redact: (s: string) => string;

  constructor(
    private imap: ImapSettings,
    private smtp: SmtpSettings | undefined,
    private deps: ImapDeps = defaultImapDeps,
  ) {
    this.redact = new Redactor([imap.password, smtp?.password]).redact;
  }

  private clean(e: unknown): string {
    return scrubPaths(this.redact(e instanceof Error ? e.message : String(e)));
  }

  private async withClient<T>(fn: (client: ImapClientLike) => Promise<T>): Promise<T> {
    let client: ImapClientLike;
    try {
      client = await this.deps.createClient(this.imap);
      await client.connect();
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      if ((e as { authenticationFailed?: boolean }).authenticationFailed) {
        throw new BridgeError("IMAP login failed. Check MCP_IMAP_USER and MCP_IMAP_PASSWORD (most providers need an app password).");
      }
      throw new BridgeError("Could not connect to the IMAP server: " + this.clean(e));
    }
    try {
      return await fn(client);
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      throw new BridgeError("The mail server reported an error: " + this.clean(e));
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  private static mailbox(folder: string): string {
    return folder.toLowerCase() === "inbox" ? "INBOX" : folder;
  }

  private static addr(a: Addr | undefined): string {
    if (!a) return "";
    return a.name ? a.name + " <" + (a.address ?? "") + ">" : (a.address ?? "");
  }

  private async fetchSummaries(client: ImapClientLike, folder: string, range: string, byUid: boolean) {
    const out: EmailSummary[] = [];
    for await (const msg of client.fetch(range, { uid: true, envelope: true, flags: true }, { uid: byUid })) {
      out.push({
        id: folder + ":" + msg.uid,
        folder,
        from: ImapEmailProvider.addr(msg.envelope?.from?.[0]),
        to: (msg.envelope?.to ?? []).map(ImapEmailProvider.addr),
        subject: msg.envelope?.subject ?? "(no subject)",
        date: msg.envelope?.date ? toLocalISO(new Date(msg.envelope.date)) : "",
        read: msg.flags?.has("\\Seen") ?? false,
        snippet: "",
      });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  async list({ folder, limit, unreadOnly }: ListOptions) {
    return this.withClient(async (client) => {
      const lock = await client.getMailboxLock(ImapEmailProvider.mailbox(folder));
      try {
        if (unreadOnly) {
          const uids = (await client.search({ seen: false }, { uid: true })) || [];
          if (uids.length === 0) return [];
          return await this.fetchSummaries(client, folder, uids.slice(-limit).join(","), true);
        }
        const mb = client.mailbox as { exists?: number } | false;
        const exists = mb ? (mb.exists ?? 0) : 0;
        if (!exists) return [];
        return await this.fetchSummaries(client, folder, Math.max(1, exists - limit + 1) + ":*", false);
      } finally {
        lock.release();
      }
    });
  }

  private static parseId(id: string): { folder: string; uid: number } {
    const m = /^(.+):(\d+)$/.exec(id);
    if (!m) throw new BridgeError('IMAP email ids look like "INBOX:1234" (use an id returned by email_list or email_search).');
    return { folder: m[1]!, uid: Number(m[2]) };
  }

  async read(id: string): Promise<EmailMessage> {
    const { folder, uid } = ImapEmailProvider.parseId(id);
    return this.withClient(async (client) => {
      const lock = await client.getMailboxLock(ImapEmailProvider.mailbox(folder));
      try {
        const msg = await client.fetchOne(String(uid), { source: true, flags: true }, { uid: true });
        if (!msg || !msg.source) throw new BridgeError('No email with id "' + id + '".');
        const parsed = await this.deps.parseMail(msg.source);
        const list = (a: ParsedMailLike["to"]) => (a ? (Array.isArray(a) ? a : [a]).map((x) => x.text) : []);
        const body = parsed.text ?? "";
        return {
          id,
          folder,
          from: parsed.from?.text ?? "",
          to: list(parsed.to),
          cc: list(parsed.cc),
          subject: parsed.subject ?? "(no subject)",
          date: parsed.date ? toLocalISO(parsed.date) : "",
          read: msg.flags?.has("\\Seen") ?? false,
          snippet: truncate(body.replace(/\s+/g, " "), 120),
          body: truncate(body, MAX_BODY_CHARS),
        };
      } finally {
        lock.release();
      }
    });
  }

  async search(query: string, { folder, limit }: { folder: string; limit: number }) {
    return this.withClient(async (client) => {
      const lock = await client.getMailboxLock(ImapEmailProvider.mailbox(folder));
      try {
        const uids = (await client.search({ or: [{ subject: query }, { from: query }, { body: query }] }, { uid: true })) || [];
        if (uids.length === 0) return [];
        return await this.fetchSummaries(client, folder, uids.slice(-limit).join(","), true);
      } finally {
        lock.release();
      }
    });
  }

  private async compose(draft: DraftInput, from: string): Promise<Buffer> {
    const mailer = await this.deps.createMailer({ streamTransport: true, buffer: true });
    const info = await mailer.sendMail({ from, to: draft.to, cc: draft.cc, subject: draft.subject, text: draft.body, inReplyTo: draft.inReplyTo });
    return info.message as Buffer;
  }

  async createDraft(draft: DraftInput) {
    let raw: Buffer;
    try {
      raw = await this.compose(draft, this.smtp?.from ?? this.imap.user);
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      throw new BridgeError("Could not build the draft: " + this.clean(e));
    }
    return this.withClient(async (client) => {
      const res = await client.append(this.imap.draftsFolder, raw, ["\\Draft", "\\Seen"]);
      return { id: this.imap.draftsFolder + ":" + ((res && res.uid) ?? "?"), folder: this.imap.draftsFolder };
    });
  }

  async send(draft: DraftInput) {
    if (!this.smtp) throw new BridgeError("Sending is not configured: set MCP_SMTP_HOST (and related MCP_SMTP_* variables).");
    const smtp = this.smtp;
    try {
      const mailer = await this.deps.createMailer({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: { user: smtp.user, pass: smtp.password },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
      const info = await mailer.sendMail({ from: smtp.from, to: draft.to, cc: draft.cc, subject: draft.subject, text: draft.body, inReplyTo: draft.inReplyTo });
      return { id: String(info.messageId), simulated: false };
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      throw new BridgeError("Sending failed: " + this.clean(e));
    }
  }
}

// ------------------------------------------------------------------ module

export function createEmailProvider(config: BridgeConfig, deps?: ImapDeps): EmailProvider {
  if (config.email.mode === "imap" && config.email.imap) return new ImapEmailProvider(config.email.imap, config.email.smtp, deps);
  return new DemoEmailProvider(config.email.demoFile, config.stateDir, config.now);
}

export interface EmailModule extends BridgeModule {
  provider: EmailProvider;
}

export function createEmailModule(config: BridgeConfig, provider: EmailProvider = createEmailProvider(config)): EmailModule {
  const MAX_RECIPIENTS = 20;
  return {
    provider,
    info: {
      name: "email",
      description: "Read, search and draft email. Sending is off unless explicitly enabled and confirmed.",
      mode: provider.mode === "demo" ? "demo" : "live",
      tools: ["email_list", "email_read", "email_search", "email_draft"],
    },
    register(server: McpServer) {
      const folderField = z.string().default("inbox").describe(
        provider.mode === "demo" ? 'Folder: "inbox", "drafts" or "sent".' : 'Mailbox name, e.g. "inbox", "Sent", "Drafts".',
      );

      server.registerTool(
        "email_list",
        {
          title: "List emails",
          description: "List recent emails (newest first) with sender, subject, date and read status.",
          inputSchema: {
            folder: folderField,
            limit: z.number().int().min(1).max(100).default(20),
            unread_only: z.boolean().default(false),
          },
          annotations: { readOnlyHint: true, openWorldHint: provider.mode !== "demo" },
        },
        safe(async ({ folder, limit, unread_only }) => {
          const items = await provider.list({ folder, limit, unreadOnly: unread_only });
          return listOut({ folder, count: items.length }, items);
        }),
      );

      server.registerTool(
        "email_read",
        {
          title: "Read an email",
          description: "Read the full text of one email by the id returned from email_list or email_search.",
          inputSchema: { id: z.string().min(1) },
          annotations: { readOnlyHint: true, openWorldHint: provider.mode !== "demo" },
        },
        safe(async ({ id }) => out(await provider.read(id))),
      );

      server.registerTool(
        "email_search",
        {
          title: "Search emails",
          description: "Search emails by words in the sender, recipients, subject or body (all words must match in demo mode).",
          inputSchema: {
            query: z.string().min(1),
            folder: folderField,
            limit: z.number().int().min(1).max(100).default(20),
          },
          annotations: { readOnlyHint: true, openWorldHint: provider.mode !== "demo" },
        },
        safe(async ({ query, folder, limit }) => {
          const items = await provider.search(query, { folder, limit });
          return listOut({ query, folder, count: items.length }, items);
        }),
      );

      server.registerTool(
        "email_draft",
        {
          title: "Create an email draft",
          description:
            "Save an email as a DRAFT for the owner to review. This never sends anything by default. " +
            "Sending requires BOTH confirm_send=true on this call AND the server operator enabling MCP_EMAIL_ALLOW_SEND. " +
            "Only set confirm_send after the user has explicitly approved the exact recipients and text.",
          inputSchema: {
            to: z.array(z.email()).min(1).max(MAX_RECIPIENTS),
            cc: z.array(z.email()).max(MAX_RECIPIENTS).optional(),
            subject: z.string().min(1).max(300),
            body: z.string().min(1).max(50_000),
            in_reply_to: z.string().optional().describe("Message-ID being replied to, if any."),
            confirm_send: z.boolean().default(false).describe("Explicit confirmation that this email may be sent now. Default false = save draft only."),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: provider.mode !== "demo" },
        },
        safe(async ({ to, cc, subject, body, in_reply_to, confirm_send }) => {
          const draft: DraftInput = { to, cc, subject, body, inReplyTo: in_reply_to };
          if (confirm_send && config.email.allowSend) {
            const res = await provider.send(draft);
            return out({
              status: res.simulated ? "sent_simulated" : "sent",
              id: res.id,
              note: res.simulated ? "Demo mode: recorded in the local sent log; nothing was actually delivered." : "Email sent.",
            });
          }
          const saved = await provider.createDraft(draft);
          return out({
            status: "draft_saved",
            id: saved.id,
            folder: saved.folder,
            note: confirm_send
              ? "confirm_send was set, but sending is disabled on this server (MCP_EMAIL_ALLOW_SEND is not true). Saved as a draft instead."
              : "Saved as a draft. Nothing was sent. Ask the owner to review it before it goes out.",
          });
        }),
      );
    },
  };
}
