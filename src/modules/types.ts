import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export interface ModuleInfo {
  name: string;
  description: string;
  /** "demo" when running on bundled sample data, "live" when pointed at the user's own data. */
  mode: "demo" | "live";
  tools: string[];
}

export interface BridgeModule {
  info: ModuleInfo;
  register(server: McpServer): void;
  /** Release connections/handles (optional). */
  close?(): Promise<void>;
}
