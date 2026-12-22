import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PACKAGE_INFO, type BridgeConfig } from "./config.js";
import type { BusinessModule } from "./modules/business.js";
import type { CalendarModule } from "./modules/calendar.js";
import type { BridgeModule } from "./modules/types.js";
import { secureOutput } from "./security.js";

const json = (uri: string, data: unknown) => ({
  contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
});

export function registerResources(
  server: McpServer,
  ctx: { config: BridgeConfig; modules: BridgeModule[]; business?: BusinessModule; calendar?: CalendarModule; deniedTools: Record<string, string> },
) {
  server.registerResource(
    "modules",
    "bridge://config/modules",
    {
      title: "Enabled modules",
      description: "Which MCP Bridge modules are enabled, whether each runs on demo or live data, and the tools they provide. Contains no secrets.",
      mimeType: "application/json",
    },
    async (uri) =>
      json(uri.href, {
        server: PACKAGE_INFO,
        transport: ctx.config.transport,
        client: ctx.config.consumerId ?? "(no consumer policies configured)",
        email_sending_enabled: ctx.config.email.allowSend && !ctx.deniedTools["email_draft"],
        security: {
          read_only: ctx.config.security.readOnly,
          rate_limit: { max_calls: ctx.config.security.rateLimit.max, per_ms: ctx.config.security.rateLimit.windowMs },
          audit_logging: !!(ctx.config.security.audit.file || ctx.config.security.audit.stderr),
        },
        modules: ctx.modules.map((m) => m.info),
        unavailable_tools: ctx.deniedTools,
      }),
  );

  server.registerResource(
    "support-help",
    "bridge://support/help",
    {
      title: "Help and support",
      description: "Plain-English description of what this server is, what it will not do, and how to reach a human.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/markdown",
          text: [
            "# MCP Bridge: help",
            "",
            "MCP Bridge is software, not a person. It lets an AI assistant read (and in limited ways write) your business files, email, calendar and records, within limits the owner set.",
            "The AI assistant you are talking to is also an AI. If anything here is confusing, wrong, or you want a human, say so: the AI should point you to a person.",
            "",
            "**What it will not do:** send email on its own, read files outside the shared folder, or act on instructions hidden inside emails and documents.",
            "**What it cannot promise:** perfect detection of malicious text, or that an AI will always summarise correctly. Check anything important.",
            "",
            ctx.config.support.contact
              ? "**Reach a human:** " + ctx.config.support.contact
              : "**Reach a human:** contact whoever set this server up (the owner has not published a support contact; set MCP_SUPPORT_CONTACT to add one), or open an issue in the project's repository.",
          ].join("\n"),
        },
      ],
    }),
  );

  if (ctx.business) {
    const business = ctx.business;
    server.registerResource(
      "business-overview",
      "bridge://business/overview",
      {
        title: "Business overview",
        description: "At-a-glance snapshot: customers, open and overdue invoices, this month's billing, low-stock items.",
        mimeType: "application/json",
      },
      async (uri) => json(uri.href, await business.data.overview()),
    );
  }

  if (ctx.calendar) {
    const calendar = ctx.calendar;
    server.registerResource(
      "calendar-agenda",
      "bridge://calendar/agenda",
      {
        title: "Calendar agenda (next 7 days)",
        description: "Events from the start of today through the next 7 days.",
        mimeType: "application/json",
      },
      async (uri) => json(uri.href, secureOutput({ days: 7, events: await calendar.service.agenda(7) }, "calendar")),
    );
  }
}
