import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type BridgeConfig } from "../src/config.js";
import { createServer, type BridgeServer } from "../src/server.js";

/** Monday 21 Dec 2026, 10:00 local time. Demo data uses dates relative to this. */
export const NOW = new Date(2026, 11, 21, 10, 0, 0);

export async function tmpDir(prefix = "mcp-bridge-test-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Config on bundled demo data with an isolated state dir and a frozen clock. */
export async function demoConfig(env: Record<string, string> = {}): Promise<BridgeConfig> {
  const stateDir = await tmpDir();
  return loadConfig({ MCP_STATE_DIR: stateDir, ...env }, { now: () => NOW });
}

export interface Connected {
  client: Client;
  bridge: BridgeServer;
  close(): Promise<void>;
}

export async function connect(config: BridgeConfig): Promise<Connected> {
  const bridge = await createServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([bridge.server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    bridge,
    async close() {
      await client.close();
      await bridge.close();
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** Call a tool and return { isError, data } where data is parsed JSON (or the raw error text). */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: Json; text: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  const text = content[0]?.text ?? "";
  let data: Json = text;
  if (!res.isError) data = JSON.parse(text);
  return { isError: !!res.isError, data, text };
}

import { randomBytes } from "node:crypto";

export const EX_CONSUMERS = path.resolve(import.meta.dirname, "..", "examples", "consumers.example.json");

/** Write a consumers file based on the shipped example, replacing every placeholder token with a random one. */
export async function writeConsumersFile(mutate?: (consumers: Record<string, unknown>[]) => void): Promise<{ file: string; tokens: Record<string, string> }> {
  const example = JSON.parse(await fs.readFile(EX_CONSUMERS, "utf8")) as { consumers: Record<string, unknown>[] };
  const tokens: Record<string, string> = {};
  for (const c of example.consumers) {
    tokens[c.id as string] = randomBytes(24).toString("hex");
    c.token = tokens[c.id as string];
  }
  mutate?.(example.consumers);
  const file = path.join(await tmpDir(), "consumers.json");
  await fs.writeFile(file, JSON.stringify(example), { mode: 0o600 });
  return { file, tokens };
}

export async function readAudit(file: string): Promise<Record<string, any>[]> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
