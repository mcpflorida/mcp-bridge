import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { startHttpServer, type RunningHttpServer } from "../src/http.js";
import { call, connect, demoConfig, tmpDir, NOW, type Connected } from "./helpers.js";

const ROOT = path.resolve(import.meta.dirname, "..");

const EXPECTED_TOOLS = [
  "business_list_customers",
  "business_list_invoices",
  "business_revenue_summary",
  "business_search_inventory",
  "calendar_check_availability",
  "calendar_create_event",
  "calendar_list_events",
  "email_draft",
  "email_list",
  "email_read",
  "email_search",
  "files_list",
  "files_read",
  "files_search",
];

async function assertFullSurface(client: Client) {
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
  for (const t of tools.tools) {
    assert.ok(t.description && t.description.length > 20, `${t.name} needs a description`);
    assert.equal(t.inputSchema.type, "object");
  }
  const files = await client.callTool({ name: "files_list", arguments: {} });
  assert.ok(!files.isError);
  assert.match((files.content as { text: string }[])[0]!.text, /price-list-2026\.md/);

  const resources = await client.listResources();
  const uris = resources.resources.map((r) => r.uri).sort();
  assert.deepEqual(uris, ["bridge://business/overview", "bridge://calendar/agenda", "bridge://config/modules", "bridge://support/help"]);

  const prompts = await client.listPrompts();
  assert.deepEqual(prompts.prompts.map((p) => p.name).sort(), ["inventory-reorder-check", "morning-briefing", "overdue-invoice-followup"]);
}

describe("end-to-end over an in-memory transport", () => {
  let c: Connected;
  before(async () => void (c = await connect(await demoConfig())));
  after(async () => c.close());

  it("listTools / callTool / listResources / listPrompts", async () => {
    await assertFullSurface(c.client);
  });

  it("server advertises name, version and instructions", () => {
    const info = c.client.getServerVersion();
    assert.equal(info?.name, "mcp-bridge");
    assert.match(info?.version ?? "", /^\d+\.\d+\.\d+/);
    assert.match(c.client.getInstructions() ?? "", /confirm_send/);
  });

  it("every tool carries safety annotations", async () => {
    const { tools } = await c.client.listTools();
    for (const t of tools) assert.equal(typeof t.annotations?.readOnlyHint, "boolean", t.name);
    const writers = tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name).sort();
    assert.deepEqual(writers, ["calendar_create_event", "email_draft"]);
  });

  it("validates tool input with zod (bad args are tool errors, not crashes)", async () => {
    const r = await c.client.callTool({ name: "files_read", arguments: {} });
    assert.equal(r.isError, true);
    const r2 = await c.client.callTool({ name: "business_list_invoices", arguments: { status: "banana" } });
    assert.equal(r2.isError, true);
    // server still healthy afterwards
    assert.equal((await call(c.client, "files_list")).isError, false);
  });

  it("returns structuredContent alongside text", async () => {
    const r = await c.client.callTool({ name: "business_list_customers", arguments: { limit: 2 } });
    assert.equal((r.structuredContent as { count: number }).count, 2);
  });

  it("reads the modules resource (no secrets)", async () => {
    const res = await c.client.readResource({ uri: "bridge://config/modules" });
    const body = JSON.parse((res.contents[0] as { text: string }).text);
    assert.deepEqual(body.modules.map((m: { name: string }) => m.name), ["files", "email", "calendar", "business"]);
    assert.ok(body.modules.every((m: { mode: string }) => m.mode === "demo"));
    assert.equal(body.email_sending_enabled, false);
  });

  it("reads the business overview resource", async () => {
    const res = await c.client.readResource({ uri: "bridge://business/overview" });
    const body = JSON.parse((res.contents[0] as { text: string }).text);
    assert.equal(body.as_of, "2026-12-21");
    assert.equal(body.customers, 10);
    assert.equal(body.overdue_invoices, 5);
    assert.equal(body.overdue_balance, 4580);
    assert.equal(body.open_invoices, 7);
    assert.equal(body.low_stock_items.length, 4);
  });

  it("reads the calendar agenda resource", async () => {
    const res = await c.client.readResource({ uri: "bridge://calendar/agenda" });
    const body = JSON.parse((res.contents[0] as { text: string }).text);
    assert.equal(body.events[0].title, "Staff stand-up");
    assert.ok(body.events.length >= 8);
  });

  it("serves prompts with arguments", async () => {
    const brief = await c.client.getPrompt({ name: "morning-briefing", arguments: { focus: "collections" } });
    const text = (brief.messages[0]!.content as { text: string }).text;
    assert.match(text, /calendar_list_events/);
    assert.match(text, /business_list_invoices/);
    assert.match(text, /collections/);
    const follow = await c.client.getPrompt({ name: "overdue-invoice-followup", arguments: { customer: "Summit", tone: "firm" } });
    const t2 = (follow.messages[0]!.content as { text: string }).text;
    assert.match(t2, /customer="Summit"/);
    assert.match(t2, /firm/);
    assert.match(t2, /confirm_send must stay false/);
  });
});

describe("module selection", () => {
  it("MCP_MODULES limits tools, resources and prompts", async () => {
    const c = await connect(await demoConfig({ MCP_MODULES: "files,calendar" }));
    try {
      const tools = (await c.client.listTools()).tools.map((t) => t.name);
      assert.ok(tools.every((n) => n.startsWith("files_") || n.startsWith("calendar_")));
      const uris = (await c.client.listResources()).resources.map((r) => r.uri).sort();
      assert.deepEqual(uris, ["bridge://calendar/agenda", "bridge://config/modules", "bridge://support/help"]);
      assert.deepEqual((await c.client.listPrompts()).prompts.map((p) => p.name), ["morning-briefing"]);
    } finally {
      await c.close();
    }
  });

  it("rejects unknown modules and bad transports", () => {
    assert.throws(() => loadConfig({ MCP_MODULES: "files,crm" }), /Unknown module "crm"/);
    assert.throws(() => loadConfig({ MCP_TRANSPORT: "carrier-pigeon" }), /MCP_TRANSPORT/);
    assert.throws(() => loadConfig({ MCP_WORK_HOURS: "nine-to-five" }), /MCP_WORK_HOURS/);
  });
});

describe("end-to-end over real stdio (spawned process)", () => {
  it("speaks MCP on stdout and logs only to stderr", async () => {
    const state = await tmpDir();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/index.ts"],
      cwd: ROOT,
      env: { ...(process.env as Record<string, string>), MCP_STATE_DIR: state, MCP_TRANSPORT: "stdio" },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    let stderr = "";
    try {
      await client.connect(transport);
      transport.stderr?.on("data", (d) => (stderr += String(d)));
      await assertFullSurface(client);
      const inv = await client.callTool({ name: "business_list_invoices", arguments: { status: "overdue" } });
      assert.ok(!inv.isError);
    } finally {
      await client.close();
    }
  });

  it("--help and --version work", async () => {
    const run = (arg: string) =>
      new Promise<string>((resolve, reject) => {
        const p = spawn(process.execPath, ["--import", "tsx", "src/index.ts", arg], { cwd: ROOT });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.on("error", reject);
        p.on("close", () => resolve(out));
      });
    assert.match(await run("--help"), /--transport <stdio\|http>/);
    assert.match(await run("--version"), /^\d+\.\d+\.\d+/);
  });
});

describe("end-to-end over Streamable HTTP", () => {
  let srv: RunningHttpServer;
  before(async () => {
    const base = await demoConfig();
    srv = await startHttpServer({ ...base, transport: "http", http: { ...base.http, port: 0 } });
  });
  after(async () => srv.close());

  it("serves the full surface to a Streamable HTTP client", async () => {
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
    try {
      await assertFullSurface(client);
      assert.equal((await call(client, "business_list_customers", { limit: 1 })).data.count, 1);
    } finally {
      await client.close();
    }
  });

  it("supports several concurrent clients with separate sessions", async () => {
    const clients = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const cl = new Client({ name: `multi-${n}`, version: "0.0.0" });
        await cl.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
        return cl;
      }),
    );
    try {
      const results = await Promise.all(clients.map((cl) => call(cl, "files_list")));
      assert.ok(results.every((r) => !r.isError));
    } finally {
      await Promise.all(clients.map((cl) => cl.close()));
    }
  });

  it("health endpoint, 404s, and bad requests", async () => {
    const base = new URL(srv.url);
    const health = await fetch(new URL("/health", base));
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { status: string }).status, "ok");
    assert.equal((await fetch(new URL("/nope", base))).status, 404);
    const noSession = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(noSession.status, 400);
    const badJson = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    assert.equal(badJson.status, 400);
  });

  it("rejects a foreign Host header (DNS-rebinding protection)", async () => {
    const res = await new Promise<number>((resolve, reject) => {
      import("node:http").then(({ default: http }) => {
        const req = http.request({ host: "127.0.0.1", port: srv.port, path: "/health", headers: { host: "evil.example.com" } }, (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    });
    assert.equal(res, 403);
  });
});

describe("HTTP security configuration", () => {
  it("refuses a public bind without a token", async () => {
    const base = await demoConfig();
    await assert.rejects(startHttpServer({ ...base, transport: "http", http: { ...base.http, host: "0.0.0.0", port: 0 } }), /MCP_HTTP_TOKEN/);
  });

  it("enforces the bearer token when configured", async () => {
    const base = await demoConfig();
    const srv = await startHttpServer({ ...base, transport: "http", http: { ...base.http, port: 0, token: "s3cret-token" } });
    try {
      const anon = new Client({ name: "anon", version: "0.0.0" });
      await assert.rejects(anon.connect(new StreamableHTTPClientTransport(new URL(srv.url))));
      const wrong = new Client({ name: "wrong", version: "0.0.0" });
      await assert.rejects(wrong.connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { authorization: "Bearer nope" } } })));
      const good = new Client({ name: "good", version: "0.0.0" });
      await good.connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { authorization: "Bearer s3cret-token" } } }));
      assert.equal((await good.listTools()).tools.length, EXPECTED_TOOLS.length);
      await good.close();
      assert.equal((await fetch(new URL("/health", srv.url))).status, 200);
    } finally {
      await srv.close();
    }
  });
});

void NOW;
