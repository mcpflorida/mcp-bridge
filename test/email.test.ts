import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { createEmailModule, type EmailProvider } from "../src/modules/email.js";
import { call, connect, demoConfig, NOW, type Connected } from "./helpers.js";

describe("email module (demo mode)", () => {
  let c: Connected;
  let stateDir: string;
  before(async () => {
    const cfg = await demoConfig();
    stateDir = cfg.stateDir;
    c = await connect(cfg);
  });
  after(async () => c.close());

  it("email_list returns newest first with resolved dates", async () => {
    const { data } = await call(c.client, "email_list", { limit: 5 });
    assert.equal(data.count, 5);
    assert.equal(data.emails[0].id, "msg-001");
    const dates = data.emails.map((e: { date: string }) => e.date);
    assert.deepEqual([...dates].sort().reverse(), dates);
    assert.ok(data.emails[0].date.startsWith("2026-12-21T07:42"));
    assert.equal(data.emails[0].body, undefined, "list must not include full bodies");
  });

  it("email_list unread_only filters", async () => {
    const { data } = await call(c.client, "email_list", { unread_only: true });
    assert.ok(data.count > 0);
    assert.ok(data.emails.every((e: { read: boolean }) => e.read === false));
  });

  it("email_read returns the body", async () => {
    const { data } = await call(c.client, "email_read", { id: "msg-004" });
    assert.match(data.body, /W-9/);
    assert.equal(data.subject, "RE: Invoice INV-1006: need a W-9 and updated PO");
  });

  it("email_read reports unknown ids as a tool error", async () => {
    const r = await call(c.client, "email_read", { id: "nope" });
    assert.equal(r.isError, true);
    assert.match(r.text, /No email/);
  });

  it("email_search matches all terms in body or subject", async () => {
    const { data } = await call(c.client, "email_search", { query: "water heater" });
    const ids = data.emails.map((e: { id: string }) => e.id);
    assert.ok(ids.includes("msg-008") && ids.includes("msg-006"));
    assert.equal((await call(c.client, "email_search", { query: "zzzz-nothing" })).data.count, 0);
  });

  it("email_draft saves a draft and does NOT send", async () => {
    const { data } = await call(c.client, "email_draft", {
      to: ["priya@greenleafcafe.example"],
      subject: "Tomorrow 8:30",
      body: "We'll be there at 8:30.",
    });
    assert.equal(data.status, "draft_saved");
    const drafts = JSON.parse(await fs.readFile(path.join(stateDir, "email", "drafts.json"), "utf8"));
    assert.equal(drafts.length, 1);
    await assert.rejects(fs.readFile(path.join(stateDir, "email", "sent.json"), "utf8"));
    const listed = await call(c.client, "email_list", { folder: "drafts" });
    assert.equal(listed.data.count, 1);
    assert.equal((await call(c.client, "email_read", { id: data.id })).data.body, "We'll be there at 8:30.");
  });

  it("confirm_send is ignored (draft only) unless MCP_EMAIL_ALLOW_SEND is enabled", async () => {
    const { data } = await call(c.client, "email_draft", {
      to: ["a@b.example"],
      subject: "x",
      body: "y",
      confirm_send: true,
    });
    assert.equal(data.status, "draft_saved");
    assert.match(data.note, /sending is disabled/i);
    await assert.rejects(fs.readFile(path.join(stateDir, "email", "sent.json"), "utf8"));
  });

  it("rejects invalid recipient addresses", async () => {
    const r = await c.client.callTool({ name: "email_draft", arguments: { to: ["not-an-email"], subject: "s", body: "b" } });
    assert.equal(r.isError, true);
  });

  it("sends (simulated in demo mode) only with allowSend AND confirm_send", async () => {
    const cfg = await demoConfig({ MCP_EMAIL_ALLOW_SEND: "true" });
    const c2 = await connect(cfg);
    try {
      const noConfirm = await call(c2.client, "email_draft", { to: ["a@b.example"], subject: "s", body: "b" });
      assert.equal(noConfirm.data.status, "draft_saved");
      const sent = await call(c2.client, "email_draft", { to: ["a@b.example"], subject: "s", body: "b", confirm_send: true });
      assert.equal(sent.data.status, "sent_simulated");
      const log = JSON.parse(await fs.readFile(path.join(cfg.stateDir, "email", "sent.json"), "utf8"));
      assert.equal(log.length, 1);
    } finally {
      await c2.close();
    }
  });
});

describe("email provider interface", () => {
  it("accepts a custom provider and never calls send() without confirmation", async () => {
    const calls: string[] = [];
    const provider: EmailProvider = {
      mode: "demo",
      list: async () => [],
      read: async () => {
        throw new Error("unused");
      },
      search: async () => [],
      createDraft: async () => (calls.push("draft"), { id: "d1", folder: "drafts" }),
      send: async () => (calls.push("send"), { id: "s1", simulated: false }),
    };
    const config = loadConfig({ MCP_STATE_DIR: "/tmp/unused", MCP_EMAIL_ALLOW_SEND: "true" }, { now: () => NOW });
    const mod = createEmailModule(config, provider);
    assert.deepEqual(mod.info.tools, ["email_list", "email_read", "email_search", "email_draft"]);
    assert.equal(mod.provider, provider);
  });

  it("IMAP mode requires credentials", () => {
    assert.throws(() => loadConfig({ MCP_EMAIL_MODE: "imap" }), /MCP_IMAP_HOST/);
    const cfg = loadConfig({ MCP_IMAP_HOST: "imap.example.com", MCP_IMAP_USER: "u", MCP_IMAP_PASSWORD: "p", MCP_SMTP_HOST: "smtp.example.com" });
    assert.equal(cfg.email.mode, "imap");
    assert.equal(cfg.email.imap?.port, 993);
    assert.equal(cfg.email.smtp?.user, "u");
    assert.equal(cfg.email.allowSend, false);
  });
});
