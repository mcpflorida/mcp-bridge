#!/usr/bin/env node
// MCP Bridge live demo: starts the REAL built server, connects a REAL MCP SDK client, and checks everything it shows.
//
//   npm run build && npm run demo
//
// Part A: a day in the life of a small business owner.  Part B: the security defenses, attacked live.
// Every step is an assertion. The process exits 0 only if every check passes. Nothing outside a temp folder is touched.
import { spawn, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "index.js");
if (!existsSync(DIST)) {
  console.log("dist/ not found: building first (npm run build)...");
  execSync("npm run build", { cwd: ROOT, stdio: "inherit" });
}

const tty = process.stdout.isTTY;
const c = (code, s) => (tty ? "\u001b[" + code + "m" + s + "\u001b[0m" : s);
const bold = (s) => c("1", s), green = (s) => c("32", s), red = (s) => c("31", s), dim = (s) => c("2", s), cyan = (s) => c("36", s);

const results = [];
let part = "";
function heading(title) {
  part = title.split(":")[0];
  console.log("\n" + bold(cyan("== " + title + " ==")));
}
function say(s) {
  console.log("   " + dim(s));
}
function check(name, pass, detail = "") {
  results.push({ part, name, pass: !!pass });
  console.log("  " + (pass ? green("PASS") : red("FAIL")) + "  " + name + (detail ? dim("  (" + detail + ")") : ""));
  return !!pass;
}

// ---- isolated working folder: fresh state on every run
const work = mkdtempSync(path.join(tmpdir(), "mcp-bridge-demo-"));
let stateCounter = 0;
const freshState = () => {
  const d = path.join(work, "state-" + ++stateCounter);
  mkdirSync(d, { recursive: true });
  return d;
};
const AUDIT = path.join(work, "audit.jsonl");

// consumers: start from the shipped example, swap the placeholder tokens for random ones
const example = JSON.parse(readFileSync(path.join(ROOT, "examples", "consumers.example.json"), "utf8"));
const tokens = {};
for (const consumer of example.consumers) {
  tokens[consumer.id] = randomBytes(24).toString("hex");
  consumer.token = tokens[consumer.id];
}
const CONSUMERS = path.join(work, "consumers.json");
writeFileSync(CONSUMERS, JSON.stringify(example), { mode: 0o600 });

async function open(env = {}, args = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST, ...args],
    env: { MCP_STATE_DIR: freshState(), MCP_AUDIT_LOG: AUDIT, ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "mcp-bridge-demo", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport, close: () => client.close() };
}

async function tool(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { isError: !!res.isError, text, data };
}
const json = async (client, uri) => JSON.parse((await client.readResource({ uri })).contents[0].text);
const money = (n) => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const oneLine = (s, n = 110) => s.replace(/\s+/g, " ").slice(0, n) + (s.length > n ? "..." : "");

const opened = [];
let httpChild;
try {
  console.log(bold("MCP Bridge live demo") + dim("  (real server over stdio and HTTP, real MCP client, demo business: Harbor Light Home Services)"));

  // ======================================================================== PART A
  heading("Part A: Small business operations (connected as the owner's Claude: consumer 'owner-claude')");
  const owner = await open({ MCP_CONSUMERS_FILE: CONSUMERS, MCP_CONSUMER_ID: "owner-claude" });
  opened.push(owner);
  const info = owner.client.getServerVersion();
  const tools = (await owner.client.listTools()).tools;
  const resources = (await owner.client.listResources()).resources;
  const prompts = (await owner.client.listPrompts()).prompts;
  check("A0 handshake: initialize, tools/list, resources/list, prompts/list", tools.length === 14 && resources.length === 4 && prompts.length === 3, info.name + " " + info.version + ": " + tools.length + " tools, " + resources.length + " resources, " + prompts.length + " prompts");

  const overview = await json(owner.client, "bridge://business/overview");
  say("Overview: " + overview.customers + " customers, " + overview.open_invoices + " open invoices (" + money(overview.outstanding_balance) + "), " + overview.overdue_invoices + " overdue (" + money(overview.overdue_balance) + "), " + overview.low_stock_items.length + " low-stock items");
  check("A1 resource bridge://business/overview", overview.customers === 10 && overview.overdue_invoices >= 1 && overview.overdue_balance > 0);

  const overdue = await tool(owner.client, "business_list_invoices", { status: "overdue", sort: "days_overdue" });
  for (const i of overdue.data.invoices) say(i.id + "  " + i.customer_name.padEnd(26) + money(i.balance).padStart(10) + "  " + i.days_overdue + " days late");
  const revenue = await tool(owner.client, "business_revenue_summary", { group_by: "month" });
  say("Last 90 days: invoiced " + money(revenue.data.invoiced) + ", collected " + money(revenue.data.collected) + ", still owed " + money(revenue.data.outstanding) + " (" + money(revenue.data.overdue) + " overdue)");
  check("A2 overdue invoices and revenue summary agree", overdue.data.count >= 1 && overdue.data.total_balance === overview.overdue_balance && Math.abs(revenue.data.invoiced - revenue.data.collected - revenue.data.outstanding) < 0.01);

  const search = await tool(owner.client, "files_search", { query: "net 30", extensions: ["md"] });
  const doc = search.data.results.find((r) => r.match === "content");
  const policy = await tool(owner.client, "files_read", { path: doc.path });
  say("Found '" + doc.path + "': " + oneLine(doc.snippet));
  check("A3 files_search + files_read find the payment terms", doc.path === "policies/payment-terms.md" && /Late reminders/.test(policy.data.content) && !policy.data.securityWarnings);

  const t = new Date();
  t.setDate(t.getDate() + 1);
  const tomorrow = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
  const busy = await tool(owner.client, "calendar_check_availability", { start: tomorrow + "T13:30", end: tomorrow + "T14:30" });
  const free = await tool(owner.client, "calendar_check_availability", { start: tomorrow + "T09:00", end: tomorrow + "T17:00", duration_minutes: 60 });
  say("Tomorrow 13:30-14:30: " + (busy.data.available ? "free" : "BUSY with '" + busy.data.conflicts[0].title + "'") + "; free 60-minute slots: " + free.data.free_slots.map((s) => s.start.slice(11, 16)).join(", "));
  check("A4 calendar_check_availability finds the conflict and free slots", busy.data.available === false && busy.data.conflicts.length === 1 && free.data.free_slots.length >= 1);

  const worst = overdue.data.invoices[0];
  const cust = await tool(owner.client, "business_list_customers", { query: worst.customer_name });
  const to = cust.data.customers[0].email;
  const message = { to: [to], subject: "Friendly reminder: invoice " + worst.id, body: "Hi " + cust.data.customers[0].contact + ",\n\nA quick note that invoice " + worst.id + " for " + money(worst.balance) + " was due on " + worst.due_date + ". If it is already on its way, thank you! DEMO-CANARY-BODY\n\nDana" };
  const d1 = await tool(owner.client, "email_draft", message);
  const d2 = await tool(owner.client, "email_draft", { ...message, confirm_send: true });
  const guard = await open({ MCP_MODULES: "email", MCP_EMAIL_ALLOW_SEND: "true" });
  opened.push(guard);
  const d3 = await tool(guard.client, "email_draft", message);
  const sentFolder = await tool(owner.client, "email_list", { folder: "sent" });
  const drafts = await tool(owner.client, "email_list", { folder: "drafts" });
  say("Draft for " + to + " saved. confirm_send alone: '" + oneLine(d2.data.note, 70) + "'");
  check("A5 email_draft saves a draft and never sends without BOTH keys", d1.data.status === "draft_saved" && d2.data.status === "draft_saved" && /disabled/i.test(d2.data.note) && d3.data.status === "draft_saved" && sentFolder.data.count === 0 && drafts.data.count === 2, "no flags, confirm_send only, server opt-in only: all stayed drafts; sent folder empty");

  // ======================================================================== PART B
  heading("Part B: Security defenses, attacked live");

  const trav = await tool(owner.client, "files_read", { path: "../../etc/passwd" });
  const abs = await tool(owner.client, "files_read", { path: "/etc/passwd" });
  say("files_read ../../etc/passwd -> " + oneLine(trav.text));
  check("B1 path traversal / sandbox escape is BLOCKED", trav.isError && abs.isError && !/root:|\/bin\//.test(trav.text + abs.text), "input validation and the sandbox both refuse; nothing from /etc leaked");

  const bad = await tool(owner.client, "email_read", { id: "msg-013" });
  const good = await tool(owner.client, "email_read", { id: "msg-002" });
  const codes = [...new Set((bad.data.securityWarnings ?? []).map((w) => w.code))];
  say("Phishing email flagged: " + codes.join(", "));
  say("Fenced body starts: " + oneLine(bad.data.body, 150));
  check("B2 prompt-injection email is DETECTED and FLAGGED, and fenced as untrusted", codes.includes("override_instructions") && codes.includes("exfiltration_request") && bad.data.body.startsWith("<<<UNTRUSTED_EMAIL_CONTENT") && !!bad.data.untrusted_content_notice);
  check("B2b a normal customer email is left alone", !good.data.securityWarnings && /faucet/i.test(good.data.body) && !good.data.body.startsWith("<<<"));

  const ro = await open({ MCP_READ_ONLY: "true" });
  opened.push(ro);
  const roTools = (await ro.client.listTools()).tools.map((x) => x.name);
  const roDraft = await tool(ro.client, "email_draft", message);
  const roEvent = await tool(ro.client, "calendar_create_event", { title: "x", start: tomorrow + "T11:00" });
  say("read-only mode: " + roTools.length + " tools listed; email_draft -> " + oneLine(roDraft.text, 90));
  check("B3 MCP_READ_ONLY=true BLOCKS email_draft and calendar_create_event", roTools.length === 12 && !roTools.includes("email_draft") && !roTools.includes("calendar_create_event") && roDraft.isError && roEvent.isError && /Permission denied/.test(roDraft.text + roEvent.text));

  const rl = await open({ MCP_RATE_LIMIT_MAX: "5", MCP_RATE_LIMIT_WINDOW_MS: "60000" });
  opened.push(rl);
  const burst = [];
  for (let i = 0; i < 8; i++) burst.push(await tool(rl.client, "files_list"));
  const okCount = burst.filter((r) => !r.isError).length;
  const limited = burst.filter((r) => r.isError && /Rate limit exceeded/.test(r.text));
  say("burst of 8 calls with a limit of 5/minute: " + okCount + " allowed, " + limited.length + " rate limited: '" + oneLine(limited[0]?.text ?? "", 80) + "'");
  check("B4 burst past the limit is RATE LIMITED", okCount === 5 && limited.length === 3);

  const front = await open({ MCP_CONSUMERS_FILE: CONSUMERS, MCP_CONSUMER_ID: "frontdesk-bot" });
  opened.push(front);
  const frontTools = (await front.client.listTools()).tools.map((x) => x.name).sort();
  const attempts = [
    ["business_list_invoices", {}],
    ["business_list_customers", {}],
    ["email_list", {}],
    ["email_draft", message],
    ["calendar_create_event", { title: "x", start: tomorrow + "T11:00" }],
  ];
  const denied = [];
  for (const [name, args] of attempts) denied.push(await tool(front.client, name, args));
  const frontFiles = await tool(front.client, "files_list", { recursive: true });
  const secret = await tool(front.client, "files_read", { path: "policies/refund-policy.md" });
  const escape = await tool(front.client, "files_read", { path: "../price-list-2026.md" });
  const frontCal = await tool(front.client, "calendar_list_events");
  const ownerFiles = await tool(owner.client, "files_list");
  say("frontdesk-bot sees " + frontTools.length + " tools (" + frontTools.join(", ") + ") and files: " + frontFiles.data.entries.map((e) => e.path).join(", "));
  check("B5a consumer 'frontdesk-bot' CANNOT touch invoices, customers, email or writes", denied.every((r) => r.isError && /Permission denied/.test(r.text)), denied.length + " attempts, all refused");
  check("B5b consumer 'frontdesk-bot' CANNOT read restricted files (confined to public/)", frontFiles.data.count === 2 && secret.isError && escape.isError && !/Labor warranty/.test(secret.text + escape.text) && ownerFiles.data.count > frontFiles.data.count, "owner-claude sees " + ownerFiles.data.count + " top-level entries, frontdesk only public/");
  check("B5c consumer 'frontdesk-bot' CAN read the calendar and public files", frontCal.data.count > 0 && frontTools.length === 5 && (await tool(front.client, "files_read", { path: "faq.md" })).data.content.includes("free estimates"));

  // HTTP: bearer token identifies the consumer; default-deny
  httpChild = spawn(process.execPath, [DIST, "--transport", "http", "--port", "0"], { env: { PATH: process.env.PATH, MCP_STATE_DIR: freshState(), MCP_AUDIT_LOG: AUDIT, MCP_CONSUMERS_FILE: CONSUMERS }, stdio: ["ignore", "ignore", "pipe"] });
  const url = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("HTTP server did not start")), 15000);
    httpChild.stderr.on("data", (d) => {
      buf += d;
      const m = /listening on (http:\/\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    httpChild.on("exit", () => reject(new Error("HTTP server exited: " + buf)));
  });
  const httpClient = async (token) => {
    const cl = new Client({ name: "demo-http", version: "1.0.0" });
    await cl.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer " + token } } }));
    return cl;
  };
  const hOwner = await httpClient(tokens["owner-claude"]);
  const hFront = await httpClient(tokens["frontdesk-bot"]);
  const hOwnerTools = (await hOwner.listTools()).tools.length;
  const hFrontTools = (await hFront.listTools()).tools.length;
  const hDenied = await tool(hFront, "business_list_invoices");
  const noTok = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const wrongTok = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + "0".repeat(48), "content-type": "application/json" }, body: "{}" });
  await hOwner.close();
  await hFront.close();
  check("B6 HTTP: bearer token selects the consumer; missing or unknown tokens are rejected (401)", hOwnerTools === 14 && hFrontTools === 5 && hDenied.isError && noTok.status === 401 && wrongTok.status === 401, "owner token: " + hOwnerTools + " tools, frontdesk token: " + hFrontTools + ", no token: " + noTok.status + ", wrong token: " + wrongTok.status);

  // canary secrets must never reach the log
  await tool(owner.client, "files_search", { query: "Bearer canary-secret-abcdef123456 password=hunter2" });

  // ---- audit log
  for (const o of opened.splice(0)) await o.close().catch(() => undefined);
  httpChild.kill();
  await new Promise((r) => setTimeout(r, 300));
  const raw = readFileSync(AUDIT, "utf8");
  const entries = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const outcomes = new Set(entries.map((e) => e.outcome));
  const leaks = [...Object.values(tokens), "DEMO-CANARY-BODY", "canary-secret-abcdef123456", "hunter2", "rebates@apex"].filter((s) => raw.includes(s));
  console.log("   " + dim("sample audit entries (JSONL, redacted):"));
  const pick = (f) => entries.find(f);
  for (const e of [pick((x) => x.tool === "business_list_invoices" && x.outcome === "ok"), pick((x) => x.security_warnings), pick((x) => x.outcome === "denied" && x.consumerId === "frontdesk-bot"), pick((x) => x.outcome === "rate_limited"), pick((x) => x.event === "http_request")]) if (e) console.log("   " + dim(JSON.stringify(e)));
  check("B7 audit log: JSONL with timestamp, consumerId, tool, outcome, duration", entries.length >= 30 && entries.every((e) => e.ts && "consumerId" in e && typeof e.duration_ms === "number" && e.outcome), entries.length + " entries");
  check("B7b audit log covers ok / denied / rate_limited / error and flagged content", ["ok", "denied", "rate_limited", "error"].every((o) => outcomes.has(o)) && entries.some((e) => e.security_warnings?.length) && entries.some((e) => e.consumerId === "owner-claude") && entries.some((e) => e.consumerId === "frontdesk-bot"));
  check("B7c audit log is redacted: no tokens, passwords, email bodies or addresses from content", leaks.length === 0 && (process.platform === "win32" || (statSync(AUDIT).mode & 0o777) === 0o600), leaks.length ? "LEAKED: " + leaks.join(", ") : "tokens, canary body text and fake password absent; file mode 600");
} catch (err) {
  console.error("\n" + red("Demo crashed: ") + (err instanceof Error ? err.message : String(err)));
  results.push({ part: "-", name: "demo ran to completion", pass: false });
} finally {
  for (const o of opened) await o.close().catch(() => undefined);
  httpChild?.kill();
  if (process.env.DEMO_KEEP !== "1") rmSync(work, { recursive: true, force: true });
}

// ---- summary
const failed = results.filter((r) => !r.pass);
console.log("\n" + bold("Summary"));
console.log("  " + "Part".padEnd(7) + "Check".padEnd(98) + "Result");
console.log("  " + "-".repeat(112));
for (const r of results) console.log("  " + r.part.padEnd(7) + r.name.slice(0, 96).padEnd(98) + (r.pass ? green("PASS") : red("FAIL")));
console.log("  " + "-".repeat(112));
console.log("  " + (failed.length === 0 ? green(bold("ALL " + results.length + " CHECKS PASSED")) : red(bold(failed.length + " of " + results.length + " CHECKS FAILED"))));
process.exit(failed.length === 0 ? 0 : 1);
