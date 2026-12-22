import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BridgeConfig } from "../config.js";
import {
  BridgeError,
  addDays,
  formatDateOnly,
  includesAll,
  ok,
  parseDateInput,
  readTable,
  resolveDateColumn,
  round2,
  safe,
  startOfDay,
  terms,
} from "../util.js";
import { secureOutput } from "../security.js";
const out = (data: object) => ok(secureOutput(data, "business"));
import type { BridgeModule } from "./types.js";

export interface Customer {
  id: string;
  name: string;
  contact: string;
  email: string;
  phone: string;
  city: string;
  tags: string[];
  customer_since: string;
  notes: string;
}

export type InvoiceStatus = "paid" | "unpaid" | "overdue" | "draft" | "void";

export interface Invoice {
  id: string;
  customer_id: string;
  customer_name: string;
  issue_date: string;
  due_date: string;
  amount: number;
  amount_paid: number;
  balance: number;
  paid_date: string;
  status: InvoiceStatus;
  days_overdue: number;
  description: string;
}

export interface InventoryItem {
  sku: string;
  name: string;
  type: "product" | "service";
  category: string;
  unit: string;
  price: number;
  cost: number | null;
  qty_on_hand: number | null;
  reorder_level: number | null;
  low_stock: boolean;
  supplier: string;
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const num = (v: unknown) => {
  const n = Number(str(v).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const optNum = (v: unknown) => (str(v) === "" ? null : num(v));

export class BusinessData {
  constructor(
    private dir: string,
    private now: () => Date,
  ) {}

  get today(): string {
    return formatDateOnly(this.now());
  }

  async customers(): Promise<Customer[]> {
    const rows = await readTable(this.dir, "customers");
    const now = this.now();
    return rows.map((r) => ({
      id: str(r.id),
      name: str(r.name),
      contact: str(r.contact),
      email: str(r.email),
      phone: str(r.phone),
      city: str(r.city),
      tags: Array.isArray(r.tags) ? r.tags.map(str) : str(r.tags).split(/[;|]/).map((t) => t.trim()).filter(Boolean),
      customer_since: resolveDateColumn(str(r.customer_since), now),
      notes: str(r.notes),
    }));
  }

  async invoices(): Promise<Invoice[]> {
    const [rows, customers] = await Promise.all([readTable(this.dir, "invoices"), this.customers()]);
    const names = new Map(customers.map((c) => [c.id, c.name]));
    const now = this.now();
    const today = this.today;
    return rows.map((r) => {
      const amount = num(r.amount);
      const paid = num(r.amount_paid);
      const stored = str(r.status).toLowerCase();
      const issue = resolveDateColumn(str(r.issue_date), now);
      const due = resolveDateColumn(str(r.due_date), now);
      const balance = stored === "void" || stored === "draft" ? 0 : round2(Math.max(0, amount - paid));
      let status: InvoiceStatus;
      if (stored === "void") status = "void";
      else if (stored === "draft") status = "draft";
      else if (stored === "paid" || balance <= 0.005) status = "paid";
      else status = due && due < today ? "overdue" : "unpaid";
      const daysOverdue =
        status === "overdue" ? Math.round((startOfDay(now).getTime() - parseDateInput(due, now).getTime()) / 86_400_000) : 0;
      return {
        id: str(r.id),
        customer_id: str(r.customer_id),
        customer_name: names.get(str(r.customer_id)) ?? "(unknown customer)",
        issue_date: issue,
        due_date: due,
        amount: round2(amount),
        amount_paid: round2(paid),
        balance,
        paid_date: resolveDateColumn(str(r.paid_date), now),
        status,
        days_overdue: daysOverdue,
        description: str(r.description),
      };
    });
  }

  async inventory(): Promise<InventoryItem[]> {
    const rows = await readTable(this.dir, "inventory");
    return rows.map((r) => {
      const type = str(r.type).toLowerCase() === "service" ? "service" : "product";
      const qty = optNum(r.qty_on_hand);
      const reorder = optNum(r.reorder_level);
      return {
        sku: str(r.sku),
        name: str(r.name),
        type,
        category: str(r.category),
        unit: str(r.unit),
        price: round2(num(r.price)),
        cost: optNum(r.cost),
        qty_on_hand: type === "service" ? null : qty,
        reorder_level: type === "service" ? null : reorder,
        low_stock: type === "product" && qty !== null && reorder !== null && qty <= reorder,
        supplier: str(r.supplier),
      };
    });
  }

  async overview() {
    const [customers, invoices, inventory] = await Promise.all([this.customers(), this.invoices(), this.inventory()]);
    const open = invoices.filter((i) => i.status === "unpaid" || i.status === "overdue");
    const overdue = invoices.filter((i) => i.status === "overdue");
    const now = this.now();
    const monthStart = formatDateOnly(new Date(now.getFullYear(), now.getMonth(), 1));
    const issuedThisMonth = invoices.filter((i) => i.issue_date >= monthStart && i.status !== "draft" && i.status !== "void");
    return {
      as_of: this.today,
      customers: customers.length,
      open_invoices: open.length,
      outstanding_balance: round2(open.reduce((s, i) => s + i.balance, 0)),
      overdue_invoices: overdue.length,
      overdue_balance: round2(overdue.reduce((s, i) => s + i.balance, 0)),
      oldest_overdue: overdue.sort((a, b) => b.days_overdue - a.days_overdue).slice(0, 3).map((i) => ({
        id: i.id,
        customer: i.customer_name,
        balance: i.balance,
        days_overdue: i.days_overdue,
      })),
      invoiced_this_month: round2(issuedThisMonth.reduce((s, i) => s + i.amount, 0)),
      collected_this_month: round2(
        invoices.filter((i) => i.paid_date >= monthStart && i.amount_paid > 0).reduce((s, i) => s + i.amount_paid, 0),
      ),
      low_stock_items: inventory.filter((i) => i.low_stock).map((i) => ({ sku: i.sku, name: i.name, qty_on_hand: i.qty_on_hand, reorder_level: i.reorder_level })),
    };
  }
}

export interface BusinessModule extends BridgeModule {
  data: BusinessData;
}

export function createBusinessModule(config: BridgeConfig): BusinessModule {
  const data = new BusinessData(config.business.dir, config.now);
  const now = () => config.now();
  return {
    data,
    info: {
      name: "business",
      description: "Customers, invoices, revenue and inventory/services from local CSV or JSON files.",
      mode: config.business.isDemo ? "demo" : "live",
      tools: ["business_list_customers", "business_list_invoices", "business_revenue_summary", "business_search_inventory"],
    },
    register(server: McpServer) {
      server.registerTool(
        "business_list_customers",
        {
          title: "List customers",
          description: "List customers, optionally filtered by text (name, contact, email, city, notes) or tag. Includes each customer's outstanding balance and lifetime billed amount.",
          inputSchema: {
            query: z.string().optional(),
            tag: z.string().optional().describe("e.g. commercial, residential, maintenance-plan"),
            limit: z.number().int().min(1).max(200).default(50),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ query, tag, limit }) => {
          const [customers, invoices] = await Promise.all([data.customers(), data.invoices()]);
          const t = terms(query ?? "");
          const rows = customers
            .filter((c) => !tag || c.tags.some((x) => x.toLowerCase() === tag.toLowerCase()))
            .filter((c) => includesAll([c.name, c.contact, c.email, c.city, c.notes, c.tags.join(" ")].join("\n"), t))
            .map((c) => {
              const mine = invoices.filter((i) => i.customer_id === c.id);
              return {
                ...c,
                outstanding_balance: round2(mine.filter((i) => i.status === "unpaid" || i.status === "overdue").reduce((s, i) => s + i.balance, 0)),
                lifetime_billed: round2(mine.filter((i) => i.status !== "draft" && i.status !== "void").reduce((s, i) => s + i.amount, 0)),
              };
            });
          return out({ count: Math.min(rows.length, limit), total_matching: rows.length, customers: rows.slice(0, limit) });
        }),
      );

      server.registerTool(
        "business_list_invoices",
        {
          title: "List invoices",
          description:
            'List invoices. status: "overdue" = past due date with a balance; "unpaid" = anything with a balance still owed (includes overdue); "paid"; "draft"; "void"; or "all". Overdue invoices include days_overdue.',
          inputSchema: {
            status: z.enum(["all", "unpaid", "overdue", "paid", "draft", "void"]).default("all"),
            customer: z.string().optional().describe("Customer id (e.g. C001) or part of the customer name."),
            sort: z.enum(["due_date", "issue_date", "amount", "days_overdue"]).default("due_date"),
            limit: z.number().int().min(1).max(200).default(50),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ status, customer, sort, limit }) => {
          let rows = await data.invoices();
          if (status === "unpaid") rows = rows.filter((i) => i.status === "unpaid" || i.status === "overdue");
          else if (status !== "all") rows = rows.filter((i) => i.status === status);
          if (customer) {
            const q = customer.toLowerCase();
            rows = rows.filter((i) => i.customer_id.toLowerCase() === q || i.customer_name.toLowerCase().includes(q));
          }
          rows.sort((a, b) =>
            sort === "amount" ? b.amount - a.amount : sort === "days_overdue" ? b.days_overdue - a.days_overdue : String(a[sort]).localeCompare(String(b[sort])),
          );
          return out({
            status,
            count: Math.min(rows.length, limit),
            total_matching: rows.length,
            total_balance: round2(rows.reduce((s, i) => s + i.balance, 0)),
            invoices: rows.slice(0, limit),
          });
        }),
      );

      server.registerTool(
        "business_revenue_summary",
        {
          title: "Revenue summary",
          description:
            "Summarize billing for invoices issued in a period: invoiced, collected, outstanding and overdue amounts (drafts and voids excluded), optionally grouped by month or customer. Default period: the last 90 days.",
          inputSchema: {
            from: z.string().optional().describe("Issue date range start (YYYY-MM-DD). Default: 90 days ago."),
            to: z.string().optional().describe("Issue date range end, inclusive. Default: today."),
            group_by: z.enum(["none", "month", "customer"]).default("month"),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ from, to, group_by }) => {
          const n = now();
          const start = from ? formatDateOnly(parseDateInput(from, n)) : formatDateOnly(addDays(startOfDay(n), -90));
          const end = to ? formatDateOnly(parseDateInput(to, n)) : formatDateOnly(n);
          if (end < start) throw new BridgeError("'to' must not be before 'from'.");
          const rows = (await data.invoices()).filter(
            (i) => i.issue_date >= start && i.issue_date <= end && i.status !== "draft" && i.status !== "void",
          );
          const totals = (list: typeof rows) => {
            const invoiced = list.reduce((s, i) => s + i.amount, 0);
            const collected = list.reduce((s, i) => s + i.amount_paid, 0);
            return {
              invoices: list.length,
              invoiced: round2(invoiced),
              collected: round2(collected),
              outstanding: round2(list.reduce((s, i) => s + i.balance, 0)),
              overdue: round2(list.filter((i) => i.status === "overdue").reduce((s, i) => s + i.balance, 0)),
              collection_rate: invoiced > 0 ? round2(collected / invoiced) : null,
            };
          };
          let groups: Record<string, string | number | null>[] | undefined;
          if (group_by !== "none") {
            const buckets = new Map<string, typeof rows>();
            for (const i of rows) {
              const key = group_by === "month" ? i.issue_date.slice(0, 7) : i.customer_name;
              buckets.set(key, [...(buckets.get(key) ?? []), i]);
            }
            groups = [...buckets.entries()]
              .map(([key, list]): Record<string, string | number | null> => ({ [group_by]: key, ...totals(list) }))
              .sort((a, b) => (group_by === "month" ? String(a.month).localeCompare(String(b.month)) : Number(b.invoiced) - Number(a.invoiced)));
          }
          return out({ period: { from: start, to: end }, ...totals(rows), ...(groups ? { groups } : {}) });
        }),
      );

      server.registerTool(
        "business_search_inventory",
        {
          title: "Search inventory and services",
          description: "Search products and service offerings by name, SKU, category or supplier. Use low_stock_only to see products at or below their reorder level.",
          inputSchema: {
            query: z.string().optional(),
            type: z.enum(["all", "product", "service"]).default("all"),
            low_stock_only: z.boolean().default(false),
            limit: z.number().int().min(1).max(200).default(50),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ query, type, low_stock_only, limit }) => {
          const t = terms(query ?? "");
          const rows = (await data.inventory())
            .filter((i) => type === "all" || i.type === type)
            .filter((i) => !low_stock_only || i.low_stock)
            .filter((i) => includesAll([i.sku, i.name, i.category, i.supplier].join("\n"), t));
          return out({ count: Math.min(rows.length, limit), total_matching: rows.length, items: rows.slice(0, limit) });
        }),
      );
    },
  };
}
