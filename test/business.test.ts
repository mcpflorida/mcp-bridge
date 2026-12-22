import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { parseCsv, resolveRelative } from "../src/util.js";
import { call, connect, demoConfig, NOW, tmpDir, type Connected } from "./helpers.js";

describe("business module (demo data)", () => {
  let c: Connected;
  before(async () => void (c = await connect(await demoConfig())));
  after(async () => c.close());

  it("business_list_customers lists, searches and filters by tag", async () => {
    const all = await call(c.client, "business_list_customers");
    assert.equal(all.data.count, 10);
    const q = await call(c.client, "business_list_customers", { query: "riverside" });
    assert.equal(q.data.customers[0].id, "C006");
    assert.equal(q.data.customers[0].outstanding_balance, 4850);
    const tag = await call(c.client, "business_list_customers", { tag: "maintenance-plan" });
    assert.deepEqual(tag.data.customers.map((x: { id: string }) => x.id).sort(), ["C002", "C008"]);
  });

  it("business_list_invoices status=overdue computes days overdue from the clock", async () => {
    const { data } = await call(c.client, "business_list_invoices", { status: "overdue", sort: "days_overdue" });
    assert.deepEqual(data.invoices.map((i: { id: string }) => i.id), ["INV-1006", "INV-1007", "INV-1008", "INV-1010", "INV-1016"]);
    assert.equal(data.invoices[0].days_overdue, 25);
    const partial = data.invoices.find((i: { id: string }) => i.id === "INV-1008");
    assert.equal(partial.balance, 480);
    assert.equal(data.total_balance, 2890 + 640 + 480 + 420 + 150);
  });

  it("business_list_invoices unpaid includes overdue plus not-yet-due; paid/draft/void are separate", async () => {
    const unpaid = await call(c.client, "business_list_invoices", { status: "unpaid" });
    assert.equal(unpaid.data.total_matching, 7);
    assert.ok(unpaid.data.invoices.some((i: { status: string }) => i.status === "unpaid"));
    const paid = await call(c.client, "business_list_invoices", { status: "paid" });
    assert.ok(paid.data.invoices.every((i: { balance: number }) => i.balance === 0));
    assert.equal((await call(c.client, "business_list_invoices", { status: "draft" })).data.total_matching, 1);
    assert.equal((await call(c.client, "business_list_invoices", { status: "void" })).data.total_matching, 1);
  });

  it("business_list_invoices filters by customer id or name", async () => {
    assert.equal((await call(c.client, "business_list_invoices", { customer: "C006" })).data.total_matching, 3);
    assert.equal((await call(c.client, "business_list_invoices", { customer: "summit" })).data.total_matching, 2);
  });

  it("business_revenue_summary totals and groups", async () => {
    const { data } = await call(c.client, "business_revenue_summary", { from: "2026-01-01", to: "2026-12-31", group_by: "customer" });
    // 17 invoices minus draft (1017) and void (1018) = 16
    assert.equal(data.invoices, 16);
    assert.equal(data.invoiced, 16088);
    assert.equal(data.collected, 7673);
    assert.equal(data.outstanding, 8415);
    assert.equal(data.overdue, 4580);
    assert.equal(Math.round((data.invoiced - data.collected) * 100) / 100, data.outstanding);
    assert.equal(data.groups[0].customer, "Riverside Apartments LLC");
    const monthly = await call(c.client, "business_revenue_summary", { group_by: "month" });
    assert.ok(monthly.data.groups.length >= 2);
    assert.equal(monthly.data.period.to, "2026-12-21");
    const none = await call(c.client, "business_revenue_summary", { group_by: "none" });
    assert.equal(none.data.groups, undefined);
  });

  it("business_search_inventory searches, filters type and low stock", async () => {
    const filters = await call(c.client, "business_search_inventory", { query: "furnace filter" });
    assert.equal(filters.data.count, 2);
    const low = await call(c.client, "business_search_inventory", { low_stock_only: true });
    assert.deepEqual(low.data.items.map((i: { sku: string }) => i.sku).sort(), ["P-1001", "P-1003", "P-1006", "P-1009"]);
    const services = await call(c.client, "business_search_inventory", { type: "service" });
    assert.equal(services.data.count, 7);
    assert.equal(services.data.items[0].qty_on_hand, null);
  });
});

describe("business data helpers and custom folders", () => {
  it("parseCsv handles quotes, commas, escaped quotes and CRLF", () => {
    const rows = parseCsv('a,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,,z\r\n');
    assert.deepEqual(rows, [
      { a: "1", b: "x, y", c: 'say "hi"' },
      { a: "2", b: "", c: "z" },
    ]);
  });

  it("resolveRelative resolves relative demo dates only", () => {
    assert.equal(resolveRelative("-1d 08:30", NOW)?.getDate(), 20);
    assert.equal(resolveRelative("30d", NOW)?.getMonth(), 0);
    assert.equal(resolveRelative("2026-12-21", NOW), undefined);
  });

  it("supports JSON files in a custom MCP_BUSINESS_DIR and reports missing files clearly", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "customers.json"), JSON.stringify([{ id: "X1", name: "Acme", email: "a@acme.example", tags: ["vip"] }]));
    await fs.writeFile(
      path.join(dir, "invoices.json"),
      JSON.stringify([{ id: "I-1", customer_id: "X1", issue_date: "2026-11-01", due_date: "2026-11-15", amount: 100, amount_paid: 0, status: "unpaid" }]),
    );
    const c = await connect(await demoConfig({ MCP_BUSINESS_DIR: dir }));
    try {
      const inv = await call(c.client, "business_list_invoices", { status: "overdue" });
      assert.equal(inv.data.invoices[0].days_overdue, 36);
      assert.equal(inv.data.invoices[0].customer_name, "Acme");
      assert.equal((await call(c.client, "business_list_customers")).data.customers[0].tags[0], "vip");
      const missing = await call(c.client, "business_search_inventory");
      assert.equal(missing.isError, true);
      assert.match(missing.text, /inventory\.csv or inventory\.json/);
    } finally {
      await c.close();
    }
  });
});
