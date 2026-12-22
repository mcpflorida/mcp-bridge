import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MODULE_NAMES, type BridgeConfig, type ConsumerPolicy, type ModuleName } from "./config.js";
import { KNOWN_TOOLS } from "./security.js";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLACEHOLDER_RE = /replace|change-?me|example|your-token|xxxx/i;
const KNOWN_KEYS = new Set(["id", "token", "modules", "allowTools", "denyTools", "readOnly", "rateLimitMax", "rateLimitWindowMs", "filesSubdir", "description"]);

function fail(msg: string): never {
  throw new Error(`Invalid consumers file: ${msg}`);
}

function stringList(v: unknown, label: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(`${label} must be an array of strings`);
  return v as string[];
}

/** Parse and strictly validate a consumers JSON file ({"consumers":[...]}). Unknown fields are rejected so typos cannot silently widen access. */
export function parseConsumers(json: unknown): ConsumerPolicy[] {
  const list = Array.isArray(json) ? json : (json as { consumers?: unknown })?.consumers;
  if (!Array.isArray(list) || list.length === 0) fail('expected {"consumers": [ ... ]} with at least one entry');
  const out: ConsumerPolicy[] = [];
  for (const [i, raw] of list.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`entry ${i} must be an object`);
    const e = raw as Record<string, unknown>;
    for (const k of Object.keys(e)) if (!KNOWN_KEYS.has(k)) fail(`entry ${i} has unknown field "${k}"`);
    if (typeof e.id !== "string" || !ID_RE.test(e.id)) fail(`entry ${i}: id must match ${ID_RE} (lowercase letters, digits, - and _)`);
    const id = e.id;
    if (out.some((c) => c.id === id)) fail(`duplicate consumer id "${id}"`);
    if (e.token !== undefined) {
      if (typeof e.token !== "string" || e.token.length < 16) fail(`consumer "${id}": token must be a string of at least 16 characters (use: openssl rand -hex 32)`);
      if (PLACEHOLDER_RE.test(e.token)) fail(`consumer "${id}": token still looks like a placeholder. Generate a real one with: openssl rand -hex 32`);
      if (out.some((c) => c.token === e.token)) fail(`consumer "${id}": token duplicates another consumer's token`);
    }
    const modules = stringList(e.modules, `consumer "${id}" modules`);
    for (const m of modules ?? []) if (!MODULE_NAMES.includes(m as ModuleName)) fail(`consumer "${id}": unknown module "${m}"`);
    const allowTools = stringList(e.allowTools, `consumer "${id}" allowTools`);
    const denyTools = stringList(e.denyTools, `consumer "${id}" denyTools`);
    for (const t of [...(allowTools ?? []), ...(denyTools ?? [])]) if (!KNOWN_TOOLS.includes(t)) fail(`consumer "${id}": unknown tool "${t}"`);
    if (e.readOnly !== undefined && typeof e.readOnly !== "boolean") fail(`consumer "${id}": readOnly must be true or false`);
    for (const k of ["rateLimitMax", "rateLimitWindowMs"] as const) {
      if (e[k] !== undefined && (!Number.isInteger(e[k]) || (e[k] as number) < 0)) fail(`consumer "${id}": ${k} must be a non-negative integer`);
    }
    if (e.rateLimitWindowMs === 0) fail(`consumer "${id}": rateLimitWindowMs must be at least 1`);
    if (e.filesSubdir !== undefined) {
      if (typeof e.filesSubdir !== "string" || e.filesSubdir === "" || path.isAbsolute(e.filesSubdir) || /(^|[\\/])\.\.([\\/]|$)/.test(e.filesSubdir)) {
        fail(`consumer "${id}": filesSubdir must be a relative folder name inside the files root (no "..")`);
      }
    }
    out.push({
      id,
      token: e.token as string | undefined,
      modules: modules as ModuleName[] | undefined,
      allowTools,
      denyTools,
      readOnly: e.readOnly as boolean | undefined,
      rateLimitMax: e.rateLimitMax as number | undefined,
      rateLimitWindowMs: e.rateLimitWindowMs as number | undefined,
      filesSubdir: e.filesSubdir as string | undefined,
    });
  }
  return out;
}

export function loadConsumersFile(file: string): ConsumerPolicy[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error("Could not read the consumers file (MCP_CONSUMERS_FILE).");
  }
  try {
    return parseConsumers(JSON.parse(text));
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error("Invalid consumers file: not valid JSON.");
    throw e;
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** Find the consumer whose token matches. Constant-time: every consumer is compared, with no early exit. */
export function authenticateToken(consumers: ConsumerPolicy[], presented: string | undefined): ConsumerPolicy | undefined {
  if (!presented) return undefined;
  const p = sha(presented);
  let match: ConsumerPolicy | undefined;
  for (const c of consumers) {
    if (c.token && timingSafeEqual(p, sha(c.token))) match = c;
  }
  return match;
}

/**
 * Narrow the base configuration to what one consumer may do. A consumer can only ever have LESS access than the server-wide
 * settings: modules are intersected, allow-lists intersected, deny-lists unioned, read-only is sticky.
 */
export function deriveConsumerConfig(base: BridgeConfig, consumer: ConsumerPolicy): BridgeConfig {
  const modules = consumer.modules ? base.modules.filter((m) => consumer.modules!.includes(m)) : base.modules;
  let allowedTools = base.security.allowedTools;
  if (consumer.allowTools) allowedTools = allowedTools ? allowedTools.filter((t) => consumer.allowTools!.includes(t)) : consumer.allowTools;
  const rateMax = consumer.rateLimitMax ?? base.security.rateLimit.max;

  let filesRoot = base.files.root;
  if (consumer.filesSubdir) {
    try {
      const real = fs.realpathSync(base.files.root);
      const sub = fs.realpathSync(path.resolve(real, consumer.filesSubdir));
      const rel = path.relative(real, sub);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("outside");
      if (!fs.statSync(sub).isDirectory()) throw new Error("not a directory");
      filesRoot = sub;
    } catch {
      throw new Error(`Consumer "${consumer.id}": filesSubdir "${consumer.filesSubdir}" must be an existing folder inside the files root.`);
    }
  }
  return {
    ...base,
    consumerId: consumer.id,
    modules,
    files: { ...base.files, root: filesRoot },
    security: {
      ...base.security,
      readOnly: base.security.readOnly || consumer.readOnly === true,
      allowedTools,
      deniedTools: [...new Set([...base.security.deniedTools, ...(consumer.denyTools ?? [])])],
      rateLimit: { ...base.security.rateLimit, max: rateMax, windowMs: consumer.rateLimitWindowMs ?? base.security.rateLimit.windowMs },
    },
  };
}
