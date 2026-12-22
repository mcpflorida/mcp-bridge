import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { authenticateToken, deriveConsumerConfig, loadConsumersFile, parseConsumers } from "../src/consumers.js";
import { startHttpServer } from "../src/http.js";
import { EX_CONSUMERS, call, connect, demoConfig, readAudit, tmpDir, writeConsumersFile } from "./helpers.js";

const tok = (n: string) => n + "-9f3b7c2e1d8a4650b7";

describe("consumers file validation", () => {
  it("the shipped example has placeholder tokens and is refused until they are replaced", () => {
    assert.throws(() => loadConsumersFile(EX_CONSUMERS), /placeholder/);
  });
  it("accepts a valid file; tokens are optional (stdio-only consumers)", () => {
    const list = parseConsumers({ consumers: [{ id: "a", token: tok("a") }, { id: "b", modules: ["files"], readOnly: true }] });
    assert.equal(list.length, 2);
    assert.equal(list[1]!.token, undefined);
  });
  const bad: [string, unknown, RegExp][] = [
    ["empty", { consumers: [] }, /at least one/],
    ["bad id", { consumers: [{ id: "Bad Id" }] }, /id must match/],
    ["duplicate id", { consumers: [{ id: "a" }, { id: "a" }] }, /duplicate consumer id/],
    ["short token", { consumers: [{ id: "a", token: "short" }] }, /at least 16/],
    ["duplicate token", { consumers: [{ id: "a", token: tok("t") }, { id: "b", token: tok("t") }] }, /duplicates/],
    ["unknown module", { consumers: [{ id: "a", modules: ["crm"] }] }, /unknown module/],
    ["unknown tool", { consumers: [{ id: "a", allowTools: ["email_drfat"] }] }, /unknown tool/],
    ["unknown field (typo)", { consumers: [{ id: "a", readonly: true }] }, /unknown field "readonly"/],
    ["non-boolean readOnly", { consumers: [{ id: "a", readOnly: "yes" }] }, /readOnly must be/],
    ["bad rate limit", { consumers: [{ id: "a", rateLimitMax: -1 }] }, /rateLimitMax/],
    ["subdir traversal", { consumers: [{ id: "a", filesSubdir: "../x" }] }, /filesSubdir/],
    ["absolute subdir", { consumers: [{ id: "a", filesSubdir: "/etc" }] }, /filesSubdir/],
  ];
  for (const [name, json, re] of bad) it("rejects: " + name, () => assert.throws(() => parseConsumers(json), re));

  it("invalid JSON gives a clean error without paths", async () => {
    const f = path.join(await tmpDir(), "c.json");
    await fs.writeFile(f, "{not json");
    assert.throws(() => loadConsumersFile(f), (e: Error) => /not valid JSON/.test(e.message) && !e.message.includes(f));
    assert.throws(() => loadConsumersFile(f + ".missing"), (e: Error) => /Could not read/.test(e.message) && !e.message.includes(f));
  });

  it("authenticateToken matches exactly one consumer and rejects everything else", () => {
    const list = parseConsumers({ consumers: [{ id: "a", token: tok("a") }, { id: "b", token: tok("b") }, { id: "c" }] });
    assert.equal(authenticateToken(list, tok("b"))?.id, "b");
    for (const bad of [undefined, "", "nope", tok("a") + "x", tok("a").slice(1)]) assert.equal(authenticateToken(list, bad), undefined);
  });
});

describe("stdio consumers are default-deny", () => {
  it("refuses to start without a consumer id, or with an unknown one", async () => {
    const { file } = await writeConsumersFile();
    assert.throws(() => loadConfig({ MCP_CONSUMERS_FILE: file }), /needs --consumer <id>/);
    assert.throws(() => loadConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "hacker" }), /Unknown consumer "hacker"/);
    assert.throws(() => loadConfig({ MCP_CONSUMER_ID: "owner-claude" }), /MCP_CONSUMER_ID is set/);
    assert.throws(() => loadConfig({ MCP_CONSUMERS_FILE: file, MCP_TRANSPORT: "http", MCP_HTTP_TOKEN: "abcdefghijklmnop1234" }), /not both/);
  });
  it("derives a narrowed config", async () => {
    const { file } = await writeConsumersFile();
    const cfg = loadConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "frontdesk-bot" });
    assert.equal(cfg.consumerId, "frontdesk-bot");
    assert.deepEqual(cfg.modules, ["files", "calendar"]);
    assert.equal(cfg.security.readOnly, true);
    assert.equal(cfg.security.rateLimit.max, 30);
    assert.ok(cfg.files.root.endsWith(path.join("files", "public")));
  });
  it("a consumer can never exceed the server-wide settings", async () => {
    const { file } = await writeConsumersFile((cs) => {
      cs[0]!.readOnly = false; // owner-claude asks for write access...
    });
    const cfg = loadConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "owner-claude", MCP_READ_ONLY: "true", MCP_MODULES: "files,business", MCP_DENIED_TOOLS: "files_read", MCP_ALLOWED_TOOLS: "files_list,files_read,business_list_invoices,email_list" });
    assert.equal(cfg.security.readOnly, true);
    assert.deepEqual(cfg.modules, ["files", "business"]);
    assert.deepEqual(cfg.security.deniedTools, ["files_read"]);
    const base = loadConfig({ MCP_TRANSPORT: "http", MCP_ALLOWED_TOOLS: "files_list,files_read,email_list" });
    const d = deriveConsumerConfig(base, { id: "x", allowTools: ["files_read", "business_list_invoices"] });
    assert.deepEqual(d.security.allowedTools, ["files_read"], "allow-lists intersect");
  });
  it("filesSubdir cannot be a symlink that escapes the files root", async () => {
    const base = await tmpDir();
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(root, "public"));
    const { file } = await writeConsumersFile();
    assert.throws(() => loadConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "frontdesk-bot", MCP_FILES_ROOT: root }), /filesSubdir/);
    assert.throws(() => loadConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "frontdesk-bot", MCP_FILES_ROOT: path.join(base, "nonexistent") }), /filesSubdir/);
  });
});

describe("two consumers, one bridge (in-memory)", () => {
  it("frontdesk-bot is locked to public files and the read-only calendar; owner-claude has everything", async () => {
    const { file } = await writeConsumersFile();
    const auditFile = path.join(await tmpDir(), "audit.jsonl");
    const mk = (id: string) => demoConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: id, MCP_AUDIT_LOG: auditFile });
    const owner = await connect(await mk("owner-claude"));
    const front = await connect(await mk("frontdesk-bot"));
    try {
      const ownerTools = (await owner.client.listTools()).tools.map((t) => t.name);
      const frontTools = (await front.client.listTools()).tools.map((t) => t.name).sort();
      assert.equal(ownerTools.length, 14);
      assert.deepEqual(frontTools, ["calendar_check_availability", "calendar_list_events", "files_list", "files_read", "files_search"]);

      // frontdesk: no invoices, no email, no writes
      for (const [tool, args] of [["business_list_invoices", {}], ["business_list_customers", {}], ["email_list", {}], ["email_read", { id: "msg-001" }], ["email_draft", { to: ["a@b.example"], subject: "s", body: "b" }], ["calendar_create_event", { title: "x", start: "2026-12-30T09:00" }]] as const) {
        const r = await call(front.client, tool, args);
        assert.equal(r.isError, true, tool);
        assert.match(r.text, /Permission denied/, tool);
      }
      assert.equal((await call(owner.client, "business_list_invoices", { status: "overdue" })).data.count, 5);

      // frontdesk: only the public folder
      const list = await call(front.client, "files_list", { recursive: true });
      assert.deepEqual(list.data.entries.map((e: { path: string }) => e.path).sort(), ["faq.md", "opening-hours.md"]);
      assert.match((await call(front.client, "files_read", { path: "faq.md" })).data.content, /free estimates/);
      for (const restricted of ["policies/refund-policy.md", "vendors/suppliers.txt", "price-list-2026.md", "../price-list-2026.md", "../policies/payment-terms.md"]) {
        const r = await call(front.client, "files_read", { path: restricted });
        assert.equal(r.isError, true, restricted);
        assert.doesNotMatch(r.text, /Labor warranty|Coastal|Net 30|\$95/, restricted);
      }
      assert.equal((await call(front.client, "files_search", { query: "Coastal" })).data.count, 0);
      assert.ok((await call(owner.client, "files_search", { query: "Coastal" })).data.count > 0);
      // frontdesk: calendar is read-only
      assert.ok((await call(front.client, "calendar_list_events")).data.count > 0);

      // resources and prompts are scoped too
      const frontRes = (await front.client.listResources()).resources.map((r) => r.uri);
      assert.ok(!frontRes.includes("bridge://business/overview"));
      const info = JSON.parse(((await front.client.readResource({ uri: "bridge://config/modules" })).contents[0] as { text: string }).text);
      assert.equal(info.client, "frontdesk-bot");
      assert.equal(info.unavailable_tools.business_list_invoices.includes("not enabled"), true);
      assert.deepEqual((await front.client.listPrompts()).prompts.map((p) => p.name), ["morning-briefing"]);
    } finally {
      await owner.close();
      await front.close();
    }
    const entries = await readAudit(auditFile);
    assert.ok(entries.length > 15);
    assert.ok(entries.every((e) => typeof e.consumerId === "string"), "every audit entry names its consumer");
    assert.ok(entries.some((e) => e.consumerId === "owner-claude" && e.outcome === "ok"));
    assert.ok(entries.some((e) => e.consumerId === "frontdesk-bot" && e.outcome === "denied" && e.tool === "business_list_invoices"));
  });

  it("each consumer has its own rate limit", async () => {
    const { file } = await writeConsumersFile((cs) => {
      cs[2]!.rateLimitMax = 2;
    });
    const front = await connect(await demoConfig({ MCP_CONSUMERS_FILE: file, MCP_CONSUMER_ID: "frontdesk-bot" }));
    try {
      assert.equal((await call(front.client, "files_list")).isError, false);
      assert.equal((await call(front.client, "files_list")).isError, false);
      assert.match((await call(front.client, "files_list")).text, /Rate limit exceeded: at most 2/);
    } finally {
      await front.close();
    }
  });
});

describe("two consumers over Streamable HTTP (bearer token -> consumer)", () => {
  async function setup() {
    const { file, tokens } = await writeConsumersFile();
    const auditFile = path.join(await tmpDir(), "audit.jsonl");
    const base = await demoConfig({ MCP_TRANSPORT: "http", MCP_CONSUMERS_FILE: file, MCP_AUDIT_LOG: auditFile });
    const srv = await startHttpServer({ ...base, http: { ...base.http, port: 0 } });
    const client = async (token: string) => {
      const c = new Client({ name: "t", version: "0" });
      const transport = new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { authorization: "Bearer " + token } } });
      await c.connect(transport);
      return { c, transport };
    };
    return { srv, tokens, auditFile, client };
  }

  it("scopes each token to its consumer's tools, and rejects unknown/missing tokens", async () => {
    const { srv, tokens, auditFile, client } = await setup();
    try {
      const owner = await client(tokens["owner-claude"]!);
      const front = await client(tokens["frontdesk-bot"]!);
      assert.equal((await owner.c.listTools()).tools.length, 14);
      assert.equal((await front.c.listTools()).tools.length, 5);
      assert.match((await call(front.c, "business_list_invoices")).text, /Permission denied/);
      assert.equal((await call(owner.c, "business_list_invoices", { status: "overdue" })).data.count, 5);
      assert.equal((await call(front.c, "files_list")).data.count, 2);

      assert.equal((await fetch(srv.url, { method: "POST", body: "{}" })).status, 401);
      assert.equal((await fetch(srv.url, { method: "POST", headers: { authorization: "Bearer not-a-real-token-123456" }, body: "{}" })).status, 401);
      await assert.rejects(new Client({ name: "x", version: "0" }).connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { authorization: "Bearer nope-nope-nope-nope" } } })));

      // session fixation / hijack: frontdesk's token cannot ride the owner's session
      const ownerSession = owner.transport.sessionId!;
      const hijack = await fetch(srv.url, {
        method: "POST",
        headers: { authorization: "Bearer " + tokens["frontdesk-bot"], "mcp-session-id": ownerSession, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "business_list_invoices", arguments: {} } }),
      });
      assert.equal(hijack.status, 403);
      await owner.c.close();
      await front.c.close();

      const entries = await readAudit(auditFile);
      assert.ok(entries.every((e) => "consumerId" in e));
      assert.ok(entries.some((e) => e.event === "tool_call" && e.consumerId === "frontdesk-bot" && e.outcome === "denied" && e.transport === "http"));
      assert.ok(entries.some((e) => e.event === "tool_call" && e.consumerId === "owner-claude" && e.outcome === "ok"));
      assert.ok(entries.some((e) => e.event === "http_request" && e.outcome === "denied" && e.consumerId === null && e.http.status === 401));
      assert.ok(entries.some((e) => e.event === "http_request" && e.consumerId === "frontdesk-bot" && e.http.status === 403));
      const raw = await fs.readFile(auditFile, "utf8");
      for (const t of Object.values(tokens)) assert.ok(!raw.includes(t), "audit log must never contain a token");
    } finally {
      await srv.close();
    }
  });

  it("refuses to start HTTP with consumers but no tokens, or on a public address without credentials", async () => {
    const { file } = await writeConsumersFile((cs) => cs.forEach((c) => delete c.token));
    const base = await demoConfig({ MCP_TRANSPORT: "http", MCP_CONSUMERS_FILE: file });
    await assert.rejects(startHttpServer({ ...base, http: { ...base.http, port: 0 } }), /none has a token/);
    const plain = await demoConfig({ MCP_TRANSPORT: "http" });
    await assert.rejects(startHttpServer({ ...plain, http: { ...plain.http, host: "0.0.0.0", port: 0 } }), /without credentials/);
  });
});
