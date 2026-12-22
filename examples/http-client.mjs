// Minimal Node client for MCP Bridge over Streamable HTTP.
//
//   Terminal 1:  npm run build && npm run start:http         (add MCP_HTTP_TOKEN=secret for auth)
//   Terminal 2:  node examples/http-client.mjs [url]         (MCP_HTTP_TOKEN=secret if you set one)
//
// Run it from the repo (or any project that has @modelcontextprotocol/sdk installed).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.argv[2] ?? "http://127.0.0.1:3333/mcp";
const token = process.env.MCP_HTTP_TOKEN;

const client = new Client({ name: "example-http-client", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(url), {
    requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
  }),
);

const { tools } = await client.listTools();
console.log(`Connected. ${tools.length} tools:`, tools.map((t) => t.name).join(", "));

const overdue = await client.callTool({ name: "business_list_invoices", arguments: { status: "overdue", sort: "days_overdue" } });
const data = JSON.parse(overdue.content[0].text);
console.log(`\nOverdue invoices: ${data.count} (total owed $${data.total_balance})`);
for (const inv of data.invoices) {
  console.log(`  ${inv.id}  ${inv.customer_name.padEnd(26)} $${String(inv.balance).padStart(8)}  ${inv.days_overdue} days late`);
}

const overview = await client.readResource({ uri: "bridge://business/overview" });
console.log("\nOverview resource:", overview.contents[0].text.slice(0, 200), "...");

await client.close();
