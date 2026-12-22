import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { PACKAGE_INFO, type BridgeConfig, type ConsumerPolicy } from "./config.js";
import { authenticateToken, deriveConsumerConfig } from "./consumers.js";
import { createServer, type BridgeServer } from "./server.js";
import { AuditLogger, SlidingWindowLimiter, buildRedactor, createAuditLogger } from "./security.js";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface RunningHttpServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const sha = (s: string) => createHash("sha256").update(s).digest();

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: http.ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  bridge: BridgeServer;
  consumerId: string | null;
}

/**
 * Streamable HTTP transport (MCP spec 2025-03-26+). Each client session gets its own McpServer.
 *
 * Secure by default: binds to loopback, validates the Host header (DNS-rebinding protection), rate-limits every request
 * by client address, refuses to listen on a public interface without credentials, and audits denied requests.
 * With consumer policies configured it is default-deny: the bearer token must belong to a known consumer, the session is
 * built from that consumer's narrowed policy, and later requests on the session must present the same consumer's token.
 */
export async function startHttpServer(
  config: BridgeConfig,
  log: (msg: string) => void = () => undefined,
  deps: { audit?: AuditLogger; clock?: () => number } = {},
): Promise<RunningHttpServer> {
  const { host, port, path: mcpPath, token, allowedHosts } = config.http;
  const consumers: ConsumerPolicy[] = config.consumers ?? [];
  const loopbackBind = LOOPBACK.has(host);
  const haveCredentials = consumers.some((c) => c.token) || !!token;
  if (consumers.length > 0 && !consumers.some((c) => c.token)) {
    throw new Error("Consumer policies are configured but none has a token, so nothing could authenticate over HTTP. Give at least one consumer a token.");
  }
  if (!loopbackBind && !haveCredentials) {
    throw new Error(`Refusing to listen on ${host} without credentials. Set MCP_HTTP_TOKEN (or consumer tokens), or bind to 127.0.0.1.`);
  }

  const redactor = buildRedactor(config);
  const audit = deps.audit ?? createAuditLogger(config, redactor);
  const limiter = new SlidingWindowLimiter(config.security.rateLimit.httpMax, config.security.rateLimit.windowMs, deps.clock);
  const sessions = new Map<string, Session>();

  const hostAllowed = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    const name = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0]!;
    if (allowedHosts && allowedHosts.length > 0) return allowedHosts.includes(hostHeader) || allowedHosts.includes(name);
    return loopbackBind ? LOOPBACK.has(name) : true;
  };

  const bearer = (req: http.IncomingMessage): string | undefined => /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const started = performance.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    let consumerId: string | null = null;
    const record = (outcome: "denied" | "rate_limited" | "error", status: number, reason: string) =>
      audit.log({
        event: "http_request",
        transport: "http",
        consumerId,
        outcome,
        duration_ms: Math.round((performance.now() - started) * 10) / 10,
        reason,
        http: { method, path: url.pathname, status },
      });
    try {
      const client = req.socket.remoteAddress ?? "unknown";
      const rl = limiter.hit(client);
      if (!rl.allowed) {
        const secs = Math.ceil(rl.retryAfterMs / 1000);
        record("rate_limited", 429, "http rate limit exceeded");
        return sendJson(res, 429, { error: "Too Many Requests", retry_after_seconds: secs }, { "retry-after": String(secs) });
      }
      if (!hostAllowed(req.headers.host)) {
        record("denied", 403, "unexpected Host header");
        return rpcError(res, 403, -32000, "Forbidden: unexpected Host header");
      }
      if (url.pathname === "/health") {
        return sendJson(res, 200, { status: "ok", name: PACKAGE_INFO.name, version: PACKAGE_INFO.version });
      }
      if (url.pathname !== mcpPath) return sendJson(res, 404, { error: "Not found", mcp_endpoint: mcpPath });

      // ---- authentication: default-deny whenever credentials are configured
      let consumer: ConsumerPolicy | undefined;
      const presented = bearer(req);
      if (consumers.length > 0) {
        consumer = authenticateToken(consumers, presented);
        if (!consumer) {
          record("denied", 401, presented ? "unknown token" : "missing token");
          return sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": 'Bearer realm="mcp-bridge"' });
        }
        consumerId = consumer.id;
      } else if (token && !(presented && timingSafeEqual(sha(presented), sha(token)))) {
        record("denied", 401, presented ? "invalid token" : "missing token");
        return sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": 'Bearer realm="mcp-bridge"' });
      }

      const sessionId = req.headers["mcp-session-id"];
      const sid = Array.isArray(sessionId) ? sessionId[0] : sessionId;
      const existing = sid ? sessions.get(sid) : undefined;
      if (existing && existing.consumerId !== consumerId) {
        record("denied", 403, "session belongs to a different consumer");
        return rpcError(res, 403, -32000, "Forbidden: this session belongs to a different client");
      }

      if (method === "POST") {
        const body = await readBody(req).catch((e: Error) => {
          rpcError(res, e.message.includes("too large") ? 413 : 400, -32700, e.message.includes("too large") ? e.message : "Parse error");
          return Symbol.for("handled");
        });
        if (body === Symbol.for("handled")) return;
        let entry = existing;
        if (!entry) {
          if (sid || !isInitializeRequest(body)) {
            return rpcError(res, sid ? 404 : 400, -32000, sid ? "Unknown session. Re-initialize." : "Bad Request: no valid session. Send an initialize request first.");
          }
          const sessionConfig = consumer ? deriveConsumerConfig(config, consumer) : config;
          const bridge = await createServer(sessionConfig, { audit, clock: deps.clock });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, { transport, bridge, consumerId });
              log(`session started ${id}${consumerId ? ` (consumer ${consumerId})` : ""}`);
              audit.log({ event: "session", transport: "http", consumerId, session: id, outcome: "ok", duration_ms: 0, reason: "session started" });
            },
          });
          transport.onclose = () => {
            if (transport.sessionId && sessions.delete(transport.sessionId)) log(`session closed ${transport.sessionId}`);
          };
          await bridge.server.connect(transport);
          entry = { transport, bridge, consumerId };
        }
        return await entry.transport.handleRequest(req, res, body);
      }

      if (method === "GET" || method === "DELETE") {
        if (!existing) return rpcError(res, sid ? 404 : 400, -32000, "Invalid or missing session id");
        return await existing.transport.handleRequest(req, res);
      }
      res.writeHead(405, { allow: "GET, POST, DELETE" }).end();
    } catch (err) {
      log(`request error: ${redactor.redact(err instanceof Error ? err.message : String(err))}`);
      record("error", 500, "internal error");
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error");
    }
  };

  const httpServer = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });
  const actualPort = (httpServer.address() as AddressInfo).port;
  const shownHost = host.includes(":") ? `[${host}]` : host;

  return {
    port: actualPort,
    url: `http://${shownHost}:${actualPort}${mcpPath}`,
    async close() {
      await Promise.all([...sessions.values()].map(async (s) => s.bridge.close().catch(() => undefined)));
      sessions.clear();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
