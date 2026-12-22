import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { startHttpServer } from "../src/http.js";
import { demoConfig, tmpDir, writeConsumersFile } from "./helpers.js";

/**
 * Raw JSON-RPC conformance checks: this is exactly the conversation Claude Desktop, Cursor, Windsurf and remote HTTP
 * clients have with the server, written without the SDK client so nothing is hidden.
 */
const ROOT = path.resolve(import.meta.dirname, "..");
type Rpc = { jsonrpc: "2.0"; id?: number; result?: any; error?: { code: number; message: string } };

function parseBody(text: string, contentType: string): Rpc[] {
  if (contentType.includes("text/event-stream")) {
    return text.split(/\r?\n\r?\n/).flatMap((ev) => {
      const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
      return data ? [JSON.parse(data) as Rpc] : [];
    });
  }
  return text ? [JSON.parse(text) as Rpc] : [];
}

async function scenario(rpc: (method: string, params?: unknown) => Promise<Rpc>, notify: (method: string) => Promise<void>, version = "2025-03-26") {
  const init = await rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "raw-client", version: "1.0.0" } });
  assert.equal(init.error, undefined);
  assert.ok(typeof init.result.protocolVersion === "string");
  assert.equal(init.result.serverInfo.name, "mcp-bridge");
  assert.match(init.result.serverInfo.version, /^\d+\.\d+\.\d+/);
  assert.ok(init.result.capabilities.tools && init.result.capabilities.resources && init.result.capabilities.prompts);
  assert.match(init.result.instructions, /untrusted data/);
  await notify("notifications/initialized");

  const tools = await rpc("tools/list");
  assert.ok(tools.result.tools.length > 0);
  for (const t of tools.result.tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.ok(t.description, t.name);
  }
  const resources = await rpc("resources/list");
  assert.ok(resources.result.resources.some((r: { uri: string }) => r.uri === "bridge://config/modules"));
  const read = await rpc("resources/read", { uri: "bridge://config/modules" });
  assert.equal(read.result.contents[0].mimeType, "application/json");
  const prompts = await rpc("prompts/list");
  assert.ok(prompts.result.prompts.length > 0);
  const prompt = await rpc("prompts/get", { name: "morning-briefing", arguments: {} });
  assert.equal(prompt.result.messages[0].role, "user");

  const callRes = await rpc("tools/call", { name: "files_list", arguments: {} });
  assert.equal(callRes.result.isError ?? false, false);
  assert.equal(callRes.result.content[0].type, "text");
  assert.ok(JSON.parse(callRes.result.content[0].text).count >= 1);
  assert.ok(callRes.result.structuredContent);

  const denied = await rpc("tools/call", { name: "no_such_tool", arguments: {} });
  assert.ok(denied.error || denied.result.isError, "unknown tools are refused");
  const bad = await rpc("no/such/method");
  assert.equal(bad.error?.code, -32601);
  const ping = await rpc("ping");
  assert.deepEqual(ping.result, {});
  return { init, tools };
}

describe("MCP handshake over stdio (raw JSON-RPC, newline-delimited)", () => {
  for (const version of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
    it("protocol " + version + ": initialize, tools/list, resources/list, prompts/list, tools/call", { timeout: 30000 }, async () => {
      const state = await tmpDir();
      const p: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: ROOT, env: { ...process.env, MCP_STATE_DIR: state } });
      let buf = "";
      let nextId = 1;
      const waiting = new Map<number, (r: Rpc) => void>();
      p.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Rpc; // stdout must contain ONLY JSON-RPC
          assert.equal(msg.jsonrpc, "2.0");
          if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
        }
      });
      const rpc = (method: string, params?: unknown) =>
        new Promise<Rpc>((resolve) => {
          const id = nextId++;
          waiting.set(id, resolve);
          p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      const notify = async (method: string) => void p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
      try {
        const { init } = await scenario(rpc, notify, version);
        assert.ok(["2025-06-18", "2025-03-26", "2024-11-05"].includes(init.result.protocolVersion));
      } finally {
        p.kill();
      }
    });
  }
});

describe("MCP handshake over Streamable HTTP (raw fetch)", () => {
  async function httpScenario(token?: string, base?: Awaited<ReturnType<typeof demoConfig>>) {
    const config = base ?? (await demoConfig({ MCP_TRANSPORT: "http" }));
    const srv = await startHttpServer({ ...config, http: { ...config.http, port: 0, ...(token && !config.consumers ? { token } : {}) } });
    let sessionId: string | undefined;
    let nextId = 1;
    const headers = (): Record<string, string> => ({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" } : {}),
    });
    const rpc = async (method: string, params?: unknown): Promise<Rpc> => {
      const id = nextId++;
      const res = await fetch(srv.url, { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
      assert.equal(res.status, 200, method);
      sessionId ??= res.headers.get("mcp-session-id") ?? undefined;
      const msgs = parseBody(await res.text(), res.headers.get("content-type") ?? "");
      const hit = msgs.find((m) => m.id === id);
      assert.ok(hit, "response for " + method);
      return hit;
    };
    const notify = async (method: string) => {
      const res = await fetch(srv.url, { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", method }) });
      assert.equal(res.status, 202, "notifications are accepted with 202");
      await res.arrayBuffer();
    };
    try {
      const out = await scenario(rpc, notify);
      assert.ok(sessionId, "server assigns an Mcp-Session-Id on initialize");
      const del = await fetch(srv.url, { method: "DELETE", headers: headers() });
      assert.ok(del.status === 200 || del.status === 204);
      const after = await fetch(srv.url, { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }) });
      assert.equal(after.status, 404, "a closed session is gone");
      await after.arrayBuffer();
      return out;
    } finally {
      await srv.close();
    }
  }

  it("open loopback server: full conversation", { timeout: 30000 }, async () => {
    await httpScenario();
  });
  it("with a bearer token", { timeout: 30000 }, async () => {
    await httpScenario("handshake-token-0123456789abcdef");
  });
  it("as a scoped consumer (frontdesk-bot sees only its 5 tools)", { timeout: 30000 }, async () => {
    const { file, tokens } = await writeConsumersFile((cs) => {
      cs[2]!.modules = ["files", "calendar"];
    });
    const config = await demoConfig({ MCP_TRANSPORT: "http", MCP_CONSUMERS_FILE: file });
    // frontdesk has no morning-briefing business steps but the prompt still exists; resources: config/modules + calendar
    const out = await httpScenario(tokens["frontdesk-bot"], config);
    assert.equal(out.tools.result.tools.length, 5);
  });
  it("GET without a session is rejected cleanly", { timeout: 30000 }, async () => {
    const config = await demoConfig({ MCP_TRANSPORT: "http" });
    const srv = await startHttpServer({ ...config, http: { ...config.http, port: 0 } });
    try {
      const r = await fetch(srv.url, { headers: { accept: "text/event-stream" } });
      assert.equal(r.status, 400);
      await r.arrayBuffer();
    } finally {
      await srv.close();
    }
  });
});
