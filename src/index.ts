#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PACKAGE_INFO, loadConfig } from "./config.js";
import { startHttpServer } from "./http.js";
import { createServer } from "./server.js";

const HELP = `${PACKAGE_INFO.name} v${PACKAGE_INFO.version}: one MCP server for your files, email, calendar and business data.

Usage: mcp-bridge [options]

Options:
  -t, --transport <stdio|http>   Transport (default: stdio, or $MCP_TRANSPORT)
  -p, --port <number>            HTTP port (default: 3333, or $MCP_HTTP_PORT)
      --host <address>           HTTP bind address (default: 127.0.0.1, or $MCP_HTTP_HOST)
  -m, --modules <list>           Comma-separated: files,email,calendar,business (default: all)
      --read-only                Block every tool that changes data (email_draft, calendar_create_event)
      --allow-tools <list>       Only expose these tools (comma-separated)
      --deny-tools <list>        Never expose these tools (comma-separated)
      --consumers-file <path>    Per-client access policies (JSON). Default-deny once set
      --consumer <id>            For stdio: which consumer from that file this client is
  -h, --help                     Show this help
  -v, --version                  Show version

With no configuration it runs on bundled demo data for a fictional small business.
See .env.example and the README for every setting.`;

function loadDotEnv() {
  const file = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(file) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(file); // never overrides variables that are already set
    } catch {
      /* ignore malformed .env */
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      transport: { type: "string", short: "t" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      modules: { type: "string", short: "m" },
      "read-only": { type: "boolean" },
      "allow-tools": { type: "string" },
      "deny-tools": { type: "string" },
      "consumers-file": { type: "string" },
      consumer: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.version) return void console.log(PACKAGE_INFO.version);

  loadDotEnv();
  const env: Record<string, string | undefined> = { ...process.env };
  if (values.transport) env.MCP_TRANSPORT = values.transport;
  if (values.port) env.MCP_HTTP_PORT = values.port;
  if (values.host) env.MCP_HTTP_HOST = values.host;
  if (values.modules) env.MCP_MODULES = values.modules;
  if (values["read-only"]) env.MCP_READ_ONLY = "true";
  if (values["allow-tools"]) env.MCP_ALLOWED_TOOLS = values["allow-tools"];
  if (values["deny-tools"]) env.MCP_DENIED_TOOLS = values["deny-tools"];
  if (values["consumers-file"]) env.MCP_CONSUMERS_FILE = values["consumers-file"];
  if (values.consumer) env.MCP_CONSUMER_ID = values.consumer;
  const config = loadConfig(env);

  // stdout is the protocol channel in stdio mode, so all logging goes to stderr.
  const log = (msg: string) => console.error(`[mcp-bridge] ${msg}`);

  if (config.transport === "http") {
    const running = await startHttpServer(config, log);
    log(`Streamable HTTP listening on ${running.url}${config.http.token ? " (bearer token required)" : ""}`);
    const stop = () => void running.close().finally(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } else {
    const bridge = await createServer(config);
    await bridge.server.connect(new StdioServerTransport());
    const demo = bridge.modules.filter((m) => m.info.mode === "demo").map((m) => m.info.name);
    log(`ready on stdio${config.consumerId ? ` as consumer "${config.consumerId}"` : ""}${config.security.readOnly ? " (read-only)" : ""}. Modules: ${bridge.modules.map((m) => m.info.name).join(", ")}${demo.length ? ` (demo data: ${demo.join(", ")})` : ""}`);
    const stop = () => void bridge.close().finally(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
}

main().catch((err) => {
  console.error(`[mcp-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
