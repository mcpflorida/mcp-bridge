import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BridgeConfig } from "../config.js";
import { BridgeError, ok, safe, toLocalISO, truncate } from "../util.js";
import { secureOutput } from "../security.js";
const out = (data: object) => ok(secureOutput(data, "files"));
import type { BridgeModule } from "./types.js";

const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_DEPTH = 6;

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * All file access goes through a Sandbox. It guarantees that every path the AI asks for
 * resolves (after following symlinks) to somewhere inside the configured root.
 */
export class Sandbox {
  private constructor(
    readonly root: string,
    readonly allowHidden: boolean,
  ) {}

  static async create(root: string, allowHidden: boolean): Promise<Sandbox> {
    let real: string;
    try {
      real = await fs.realpath(root);
    } catch {
      throw new BridgeError(`MCP_FILES_ROOT does not exist: ${root}`);
    }
    const st = await fs.stat(real);
    if (!st.isDirectory()) throw new BridgeError(`MCP_FILES_ROOT is not a directory: ${root}`);
    return new Sandbox(real, allowHidden);
  }

  private checkHidden(rel: string): void {
    if (this.allowHidden) return;
    const hidden = rel.split(path.sep).some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..");
    if (hidden) throw new BridgeError("Hidden files and folders (names starting with '.') are not accessible.");
  }

  /** Resolve a user supplied path to an absolute, real path inside the root. */
  async resolve(userPath: string): Promise<{ abs: string; rel: string }> {
    if (userPath.includes("\0")) throw new BridgeError("Invalid path.");
    const candidate = path.resolve(this.root, userPath === "" ? "." : userPath);
    if (!isInside(this.root, candidate)) {
      throw new BridgeError("Access denied: path is outside the allowed files folder.");
    }
    this.checkHidden(path.relative(this.root, candidate));
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch {
      throw new BridgeError(`Not found: ${userPath}`);
    }
    if (!isInside(this.root, real)) {
      throw new BridgeError("Access denied: path is outside the allowed files folder.");
    }
    return { abs: real, rel: path.relative(this.root, real).split(path.sep).join("/") || "." };
  }

  relOf(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join("/") || ".";
  }

  /** Children of a directory, skipping hidden entries and symlinks that escape the root. */
  async children(dirAbs: string): Promise<{ name: string; abs: string; isDir: boolean; size: number; mtime: Date }[]> {
    const out: { name: string; abs: string; isDir: boolean; size: number; mtime: Date }[] = [];
    const names = (await fs.readdir(dirAbs)).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (!this.allowHidden && name.startsWith(".")) continue;
      const abs = path.join(dirAbs, name);
      try {
        const real = await fs.realpath(abs);
        if (!isInside(this.root, real)) continue;
        const st = await fs.stat(real);
        if (!st.isDirectory() && !st.isFile()) continue;
        out.push({ name, abs: real, isDir: st.isDirectory(), size: st.size, mtime: st.mtime });
      } catch {
        /* broken symlink etc. */
      }
    }
    return out;
  }
}

async function readSlice(file: string, offset: number, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  if (length <= 0) return Buffer.alloc(0);
  const stream = createReadStream(file, { start: offset, end: offset + length - 1 });
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export async function createFilesModule(config: BridgeConfig): Promise<BridgeModule> {
  const sandbox = await Sandbox.create(config.files.root, config.files.allowHidden);
  const maxBytes = config.files.maxReadBytes;

  async function walk(
    dirAbs: string,
    depth: number,
    visit: (entry: { abs: string; name: string; isDir: boolean; size: number; mtime: Date }) => boolean,
  ): Promise<boolean> {
    for (const child of await sandbox.children(dirAbs)) {
      if (!visit(child)) return false;
      if (child.isDir && depth < MAX_DEPTH) {
        if (!(await walk(child.abs, depth + 1, visit))) return false;
      }
    }
    return true;
  }

  return {
    info: {
      name: "files",
      description: "Sandboxed read-only access to a local folder of documents.",
      mode: config.files.isDemo ? "demo" : "live",
      tools: ["files_list", "files_read", "files_search"],
    },
    register(server: McpServer) {
      server.registerTool(
        "files_list",
        {
          title: "List files",
          description:
            "List files and folders inside the business documents folder. Paths are relative to the folder root. Hidden files are never listed.",
          inputSchema: {
            path: z.string().default(".").describe("Folder to list, relative to the root. Default: the root."),
            recursive: z.boolean().default(false).describe("Include sub-folders (up to " + MAX_DEPTH + " levels deep)."),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ path: p, recursive }) => {
          const { abs, rel } = await sandbox.resolve(p);
          const st = await fs.stat(abs);
          if (!st.isDirectory()) throw new BridgeError(`Not a folder: ${p}`);
          const entries: Record<string, unknown>[] = [];
          let truncated = false;
          const visit = (e: { abs: string; name: string; isDir: boolean; size: number; mtime: Date }) => {
            if (entries.length >= MAX_LIST_ENTRIES) {
              truncated = true;
              return false;
            }
            entries.push({
              path: sandbox.relOf(e.abs),
              type: e.isDir ? "directory" : "file",
              ...(e.isDir ? {} : { size_bytes: e.size }),
              modified: toLocalISO(e.mtime),
            });
            return true;
          };
          if (recursive) await walk(abs, 0, visit);
          else for (const c of await sandbox.children(abs)) if (!visit(c)) break;
          return out({ path: rel, count: entries.length, truncated, entries });
        }),
      );

      server.registerTool(
        "files_read",
        {
          title: "Read a text file",
          description: `Read a text file (txt, md, csv, json, etc.) from the documents folder. Returns at most ${maxBytes} bytes per call; use offset to page through larger files. Binary files (PDF, images) are not supported.`,
          inputSchema: {
            path: z.string().min(1).describe("File path relative to the root, e.g. policies/refund-policy.md"),
            offset: z.number().int().min(0).default(0).describe("Byte offset to start reading from."),
            max_bytes: z.number().int().min(1).max(maxBytes).optional().describe("Maximum bytes to return."),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ path: p, offset, max_bytes }) => {
          const { abs, rel } = await sandbox.resolve(p);
          const st = await fs.stat(abs);
          if (!st.isFile()) throw new BridgeError(`Not a file: ${p}`);
          const limit = Math.min(max_bytes ?? maxBytes, maxBytes);
          const buf = await readSlice(abs, offset, Math.min(limit, Math.max(0, st.size - offset)));
          if (buf.includes(0)) throw new BridgeError("This looks like a binary file; only text files can be read.");
          return out({
            path: rel,
            size_bytes: st.size,
            offset,
            bytes_returned: buf.length,
            truncated: offset + buf.length < st.size,
            content: buf.toString("utf8"),
          });
        }),
      );

      server.registerTool(
        "files_search",
        {
          title: "Search files",
          description:
            "Search file names and text contents (case-insensitive substring match) under a folder. Returns matching file paths with line numbers and snippets.",
          inputSchema: {
            query: z.string().min(1).describe("Text to look for."),
            path: z.string().default(".").describe("Folder to search in, relative to the root."),
            extensions: z.array(z.string()).optional().describe("Only search these extensions, e.g. ['md','txt']."),
            max_results: z.number().int().min(1).max(100).default(25),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ query, path: p, extensions, max_results }) => {
          const { abs } = await sandbox.resolve(p);
          const st = await fs.stat(abs);
          if (!st.isDirectory()) throw new BridgeError(`Not a folder: ${p}`);
          const needle = query.toLowerCase();
          const exts = extensions?.map((e) => e.replace(/^\./, "").toLowerCase());
          const results: { path: string; match: "name" | "content"; line?: number; snippet: string }[] = [];
          let truncated = false;
          const candidates: string[] = [];
          await walk(abs, 0, (e) => {
            if (e.isDir) return true;
            if (exts && !exts.includes(path.extname(e.name).slice(1).toLowerCase())) return true;
            if (candidates.length >= MAX_SEARCH_FILES) return false;
            candidates.push(e.abs);
            return true;
          });
          for (const file of candidates) {
            if (results.length >= max_results) {
              truncated = true;
              break;
            }
            const rel = sandbox.relOf(file);
            if (path.basename(file).toLowerCase().includes(needle)) {
              results.push({ path: rel, match: "name", snippet: path.basename(file) });
            }
            const fst = await fs.stat(file);
            if (fst.size > MAX_SEARCH_FILE_BYTES) continue;
            const buf = await fs.readFile(file);
            if (buf.includes(0)) continue;
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i]!.toLowerCase().includes(needle)) {
                if (results.length >= max_results) {
                  truncated = true;
                  break;
                }
                results.push({ path: rel, match: "content", line: i + 1, snippet: truncate(lines[i]!.trim(), 240) });
              }
            }
          }
          return out({ query, count: results.length, truncated, results });
        }),
      );
    },
  };
}
