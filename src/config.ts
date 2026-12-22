import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveConsumerConfig, loadConsumersFile } from "./consumers.js";
import { KNOWN_TOOLS } from "./security.js";
import { fileURLToPath } from "node:url";

/** Root of the installed package (works from both src/ and dist/). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEMO_DATA = path.join(PACKAGE_ROOT, "demo-data");

export const MODULE_NAMES = ["files", "email", "calendar", "business"] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];

export const PACKAGE_INFO: { name: string; version: string } = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
    // The MCP server identity stays "mcp-bridge" regardless of the npm package name
    // (which may be scoped, e.g. "@mcpflorida/mcp-bridge").
    const name = String(pkg.name).replace(/^@[^/]+\//, "");
    return { name, version: String(pkg.version) };
  } catch {
    return { name: "mcp-bridge", version: "0.0.0" };
  }
})();

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  draftsFolder: string;
}
export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

export interface SecuritySettings {
  maxArgLength: number;
  readOnly: boolean;
  allowedTools?: string[];
  deniedTools: string[];
  rateLimit: { max: number; windowMs: number; httpMax: number };
  audit: { file?: string; stderr: boolean };
}

/** One AI client's access policy (loaded from MCP_CONSUMERS_FILE). */
export interface ConsumerPolicy {
  id: string;
  /** Bearer token for HTTP. Omit for stdio-only consumers. */
  token?: string;
  modules?: ModuleName[];
  allowTools?: string[];
  denyTools?: string[];
  readOnly?: boolean;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  /** Restrict this consumer's files access to this sub-folder of the files root. */
  filesSubdir?: string;
}

export interface BridgeConfig {
  transport: "stdio" | "http";
  http: { host: string; port: number; path: string; token?: string; allowedHosts?: string[] };
  modules: ModuleName[];
  /** Writable folder for drafts, sent log and (when using bundled demo data) created calendar events. */
  stateDir: string;
  files: { root: string; isDemo: boolean; maxReadBytes: number; allowHidden: boolean };
  email: {
    mode: "demo" | "imap";
    demoFile: string;
    allowSend: boolean;
    imap?: ImapSettings;
    smtp?: SmtpSettings;
  };
  calendar: {
    /** Local JSON event store. Undefined = bundled demo data seeded into stateDir. */
    file?: string;
    ics?: string;
    workHours: { start: string; end: string };
  };
  business: { dir: string; isDemo: boolean };
  security: SecuritySettings;
  /** Loaded per-consumer policies. When non-empty the server is default-deny: every client must be a known consumer. */
  consumers?: ConsumerPolicy[];
  /** The consumer this (derived) config belongs to; undefined when no consumer policies are configured. */
  consumerId?: string;
  support: { contact?: string };
  /** Injectable clock (tests). */
  now: () => Date;
}

type Env = Record<string, string | undefined>;

const bool = (v: string | undefined, dflt: boolean): boolean =>
  v === undefined || v === "" ? dflt : ["1", "true", "yes", "on"].includes(v.toLowerCase());

const int = (v: string | undefined, dflt: number, name: string): number => {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer (got "${v}")`);
  return n;
};

export function loadConfig(env: Env = process.env, overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  const transport = (env.MCP_TRANSPORT ?? "stdio").toLowerCase();
  if (transport !== "stdio" && transport !== "http") {
    throw new Error(`MCP_TRANSPORT must be "stdio" or "http" (got "${env.MCP_TRANSPORT}")`);
  }

  const modules = (env.MCP_MODULES ?? MODULE_NAMES.join(","))
    .split(",")
    .map((m) => m.trim().toLowerCase())
    .filter(Boolean) as ModuleName[];
  for (const m of modules) {
    if (!MODULE_NAMES.includes(m)) throw new Error(`Unknown module "${m}" in MCP_MODULES. Valid: ${MODULE_NAMES.join(", ")}`);
  }
  if (modules.length === 0) throw new Error("MCP_MODULES enables no modules");

  const imapHost = env.MCP_IMAP_HOST;
  const emailMode = (env.MCP_EMAIL_MODE ?? (imapHost ? "imap" : "demo")).toLowerCase();
  if (emailMode !== "demo" && emailMode !== "imap") throw new Error(`MCP_EMAIL_MODE must be "demo" or "imap"`);

  let imap: ImapSettings | undefined;
  let smtp: SmtpSettings | undefined;
  if (emailMode === "imap") {
    if (!imapHost || !env.MCP_IMAP_USER || !env.MCP_IMAP_PASSWORD) {
      throw new Error("IMAP mode needs MCP_IMAP_HOST, MCP_IMAP_USER and MCP_IMAP_PASSWORD");
    }
    imap = {
      host: imapHost,
      port: int(env.MCP_IMAP_PORT, 993, "MCP_IMAP_PORT"),
      secure: bool(env.MCP_IMAP_SECURE, true),
      user: env.MCP_IMAP_USER,
      password: env.MCP_IMAP_PASSWORD,
      draftsFolder: env.MCP_IMAP_DRAFTS_FOLDER ?? "Drafts",
    };
    if (env.MCP_SMTP_HOST) {
      smtp = {
        host: env.MCP_SMTP_HOST,
        port: int(env.MCP_SMTP_PORT, 587, "MCP_SMTP_PORT"),
        secure: bool(env.MCP_SMTP_SECURE, false),
        user: env.MCP_SMTP_USER ?? imap.user,
        password: env.MCP_SMTP_PASSWORD ?? imap.password,
        from: env.MCP_EMAIL_FROM ?? imap.user,
      };
    }
  }

  const filesRootEnv = env.MCP_FILES_ROOT;
  const businessDirEnv = env.MCP_BUSINESS_DIR;
  const hours = (env.MCP_WORK_HOURS ?? "09:00-17:00").split("-");
  if (hours.length !== 2 || !hours.every((h) => /^\d{2}:\d{2}$/.test(h.trim()))) {
    throw new Error('MCP_WORK_HOURS must look like "09:00-17:00"');
  }

  const csv = (v: string | undefined): string[] | undefined => {
    const list = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return list.length ? list : undefined;
  };
  const allowedTools = csv(env.MCP_ALLOWED_TOOLS);
  const deniedTools = csv(env.MCP_DENIED_TOOLS) ?? [];
  for (const [name, list] of [["MCP_ALLOWED_TOOLS", allowedTools ?? []], ["MCP_DENIED_TOOLS", deniedTools]] as const) {
    for (const t of list) {
      if (!KNOWN_TOOLS.includes(t)) throw new Error(`Unknown tool "${t}" in ${name}. Known tools: ${KNOWN_TOOLS.join(", ")}`);
    }
  }
  const rateMax = int(env.MCP_RATE_LIMIT_MAX, 60, "MCP_RATE_LIMIT_MAX");
  const rateWindow = int(env.MCP_RATE_LIMIT_WINDOW_MS, 60_000, "MCP_RATE_LIMIT_WINDOW_MS");
  if (rateWindow < 1) throw new Error("MCP_RATE_LIMIT_WINDOW_MS must be at least 1");

  const config: BridgeConfig = {
    transport,
    http: {
      host: env.MCP_HTTP_HOST ?? "127.0.0.1",
      port: int(env.MCP_HTTP_PORT ?? env.PORT, 3333, "MCP_HTTP_PORT"),
      path: env.MCP_HTTP_PATH ?? "/mcp",
      token: env.MCP_HTTP_TOKEN || undefined,
      allowedHosts: env.MCP_HTTP_ALLOWED_HOSTS ? env.MCP_HTTP_ALLOWED_HOSTS.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    },
    modules,
    stateDir: path.resolve(env.MCP_STATE_DIR ?? path.join(os.homedir(), ".mcp-bridge")),
    files: {
      root: path.resolve(filesRootEnv ?? path.join(DEMO_DATA, "files")),
      isDemo: !filesRootEnv,
      maxReadBytes: int(env.MCP_FILES_MAX_BYTES, 200_000, "MCP_FILES_MAX_BYTES"),
      allowHidden: bool(env.MCP_FILES_ALLOW_HIDDEN, false),
    },
    email: {
      mode: emailMode,
      demoFile: path.resolve(env.MCP_EMAIL_DEMO_FILE ?? path.join(DEMO_DATA, "email", "inbox.json")),
      allowSend: bool(env.MCP_EMAIL_ALLOW_SEND, false),
      imap,
      smtp,
    },
    calendar: {
      file: env.MCP_CALENDAR_FILE ? path.resolve(env.MCP_CALENDAR_FILE) : undefined,
      ics: env.MCP_CALENDAR_ICS || undefined,
      workHours: { start: hours[0]!.trim(), end: hours[1]!.trim() },
    },
    business: {
      dir: path.resolve(businessDirEnv ?? path.join(DEMO_DATA, "business")),
      isDemo: !businessDirEnv,
    },
    security: {
      maxArgLength: int(env.MCP_MAX_ARG_LENGTH, 50_000, "MCP_MAX_ARG_LENGTH"),
      readOnly: bool(env.MCP_READ_ONLY, false),
      allowedTools,
      deniedTools,
      rateLimit: { max: rateMax, windowMs: rateWindow, httpMax: int(env.MCP_HTTP_RATE_LIMIT_MAX, Math.max(rateMax * 5, 0), "MCP_HTTP_RATE_LIMIT_MAX") },
      audit: { file: env.MCP_AUDIT_LOG ? path.resolve(env.MCP_AUDIT_LOG) : undefined, stderr: bool(env.MCP_AUDIT_STDERR, false) },
    },
    support: { contact: env.MCP_SUPPORT_CONTACT || undefined },
    now: () => new Date(),
  };

  let result: BridgeConfig = { ...config, ...overrides };
  if (env.MCP_CONSUMERS_FILE) {
    result.consumers = loadConsumersFile(path.resolve(env.MCP_CONSUMERS_FILE));
    if (result.transport === "stdio") {
      // Default-deny: with consumer policies configured, a stdio client must say who it is.
      const id = env.MCP_CONSUMER_ID;
      if (!id) throw new Error("Consumer policies are configured (MCP_CONSUMERS_FILE), so stdio needs --consumer <id> or MCP_CONSUMER_ID. Refusing to start without one.");
      const consumer = result.consumers.find((c) => c.id === id);
      if (!consumer) throw new Error(`Unknown consumer "${id}". Known consumers: ${result.consumers.map((c) => c.id).join(", ")}`);
      result = deriveConsumerConfig(result, consumer);
    } else if (result.http.token) {
      throw new Error("Set either MCP_HTTP_TOKEN or MCP_CONSUMERS_FILE, not both. With consumer policies, each consumer has its own token.");
    }
  } else if (env.MCP_CONSUMER_ID) {
    throw new Error("MCP_CONSUMER_ID is set but MCP_CONSUMERS_FILE is not.");
  }
  return result;
}
