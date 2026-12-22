import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs/promises";
import path from "node:path";
import { Redactor, scrubPaths } from "./security.js";

import { BridgeError } from "./errors.js";
export { BridgeError };

export function ok(data: unknown): CallToolResult {
  const structured =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data };
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: structured,
  };
}

export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Wrap a tool handler so BridgeErrors become clean tool errors instead of protocol errors. */
export function safe<A>(handler: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await handler(args);
    } catch (err) {
      if (err instanceof BridgeError) return fail(err.message);
      // Detail goes to stderr (never to the client): credentials and absolute paths are stripped first.
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[mcp-bridge] internal tool error: " + scrubPaths(new Redactor([]).redact(detail)));
      return fail("The tool hit an unexpected internal error. Details are in the server log.");
    }
  };
}

// ---------------------------------------------------------------- dates

const pad = (n: number) => String(n).padStart(2, "0");

export function formatDateOnly(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local-time ISO-8601 string with UTC offset, e.g. 2026-12-21T09:30:00-05:00 */
export function toLocalISO(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${formatDateOnly(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d: Date, n: number): Date {
  const r = new Date(d.getTime());
  r.setDate(r.getDate() + n);
  return r;
}

const REL_RE = /^(today|[+-]?\d+d)(?:[ T](\d{2}):(\d{2}))?$/;

/**
 * Demo data uses relative dates ("-12d", "+2d 09:30", "today 14:00") so the sample
 * business always looks current. Real data uses normal ISO dates and passes through untouched.
 * Returns undefined if the value is not a relative date.
 */
export function resolveRelative(value: string, now: Date): Date | undefined {
  const m = REL_RE.exec(value.trim());
  if (!m) return undefined;
  const offset = m[1] === "today" ? 0 : parseInt(m[1]!.slice(0, -1), 10);
  const day = addDays(startOfDay(now), offset);
  if (m[2] === undefined) return day;
  day.setHours(parseInt(m[2], 10), parseInt(m[3]!, 10), 0, 0);
  return day;
}

/** Resolve a relative demo date column to YYYY-MM-DD; pass real dates through. */
export function resolveDateColumn(value: string, now: Date): string {
  if (!value) return "";
  const rel = resolveRelative(value, now);
  return rel ? formatDateOnly(rel) : value.trim().slice(0, 10);
}

/**
 * Parse a user/AI supplied date or date-time.
 * - "2026-12-21"             -> local midnight (or end of day with endOfDay)
 * - "2026-12-21T09:30"       -> local time
 * - "2026-12-21T09:30:00Z"   -> as specified
 * - relative demo strings    -> resolved against now
 */
export function parseDateInput(value: string, now: Date, opts: { endOfDay?: boolean } = {}): Date {
  const v = value.trim();
  const rel = resolveRelative(v, now);
  if (rel) return opts.endOfDay && !/[ T]\d{2}:\d{2}/.test(v) ? addDays(rel, 1) : rel;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (dateOnly) {
    const d = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    if (Number.isNaN(d.getTime())) throw new BridgeError(`Invalid date: "${value}"`);
    return opts.endOfDay ? addDays(d, 1) : d;
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw new BridgeError(`Invalid date: "${value}". Use ISO format such as 2026-12-21 or 2026-12-21T09:30.`);
  }
  return d;
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}

// ---------------------------------------------------------------- csv / json tables

/** Minimal RFC-4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  const [header, ...body] = rows;
  if (!header) return [];
  const keys = header.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

/** Read `<dir>/<name>.csv` or `<dir>/<name>.json` into an array of records. */
export async function readTable(dir: string, name: string): Promise<Record<string, unknown>[]> {
  const csv = path.join(dir, `${name}.csv`);
  const json = path.join(dir, `${name}.json`);
  try {
    return parseCsv(await fs.readFile(csv, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  try {
    const data: unknown = JSON.parse(await fs.readFile(json, "utf8"));
    if (!Array.isArray(data)) throw new BridgeError(`${name}.json must contain an array`);
    return data as Record<string, unknown>[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new BridgeError(`Business data file not found: expected ${name}.csv or ${name}.json in the business data folder.`);
    }
    throw e;
  }
}

export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
}

export async function writeJsonFile(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await fs.rename(tmp, file);
}

export function includesAll(haystack: string, terms: string[]): boolean {
  const h = haystack.toLowerCase();
  return terms.every((t) => h.includes(t));
}

export function terms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}
