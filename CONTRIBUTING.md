# Contributing to MCP Bridge

Thanks for helping make AI useful for small businesses! This project is small on purpose. Keep it readable.

## Setup

```bash
git clone https://github.com/mcpflorida/mcp-bridge.git   # or your fork
cd mcp-bridge
npm install
npm run typecheck && npm test
npm run dev          # runs from source with auto-reload (stdio)
```

Requires Node.js 20.12 or newer.

## Project layout

- `src/modules/*.ts`: one file per capability (files, email, calendar, business). Each exports a factory returning a `BridgeModule` (`info` + `register(server)`).
- `src/server.ts`: wires the enabled modules, resources and prompts into an `McpServer`.
- `src/http.ts`: Streamable HTTP transport. `src/index.ts`: CLI entry (stdio default).
- `demo-data/`: the sample business. Dates are *relative* (`-12d`, `+2d 09:30`, `today 14:00`) so the demo always looks current.
- `test/`: `node:test` suites. The clock is frozen to Mon 21 Dec 2026 10:00 local time via `test/helpers.ts`.

## Adding a tool or module

1. Put the logic in `src/modules/<name>.ts` and register tools with `server.registerTool`, with a `zod` input schema, a description written for an AI reader, and accurate `annotations` (`readOnlyHint` etc.).
2. Wrap handlers in `safe(...)` and return `ok(data)` / throw `BridgeError("friendly message")`.
3. Add the module name to `MODULE_NAMES` in `src/config.ts` and the `switch` in `src/server.ts`.
4. Add tests, including at least one failure case, and update the tool table in the README.

## Ground rules

- **Safe by default.** Read-only unless a tool is clearly a write. Anything that leaves the machine (sending email, calling a payment API) must need an explicit flag *and* an operator-level opt-in.
- **Sandbox everything.** Never build a file path from user input without `Sandbox.resolve`.
- **No secrets in output.** Never log or return credentials. Log to stderr only (stdout is the protocol channel in stdio mode).
- **Demo mode must keep working** with zero configuration.
- Run `npm run typecheck && npm run build && npm test` before opening a PR.

## Commit style

Short imperative subject (`Add overdue invoice prompt`), body if the reason isn't obvious.
