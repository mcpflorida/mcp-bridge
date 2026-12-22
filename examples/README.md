# Examples

| File | What it is |
|---|---|
| `consumers.example.json` | Per-client access policies. Copy to `consumers.json`, give every consumer its own random token (`openssl rand -hex 32`), keep it private (`chmod 600`). |
| `claude_desktop_config.json` | Claude Desktop (Settings > Developer > Edit Config), connects as consumer `owner-claude`. |
| `cursor-mcp.json` | Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`), connects as `bookkeeper-cursor`: business data, read-only. |
| `windsurf-mcp.json` | Windsurf (`~/.codeium/windsurf/mcp_config.json`), connects as `frontdesk-bot`: public files and the calendar, read-only. |
| `remote-http-mcp.json` | Remote Streamable HTTP clients (generic JSON config and the OpenAI API MCP tool). Each client sends its own consumer's bearer token. |
| `http-client.mjs` | Tiny Node program that connects over Streamable HTTP, lists tools, and prints overdue invoices. |
| `demo.mjs` | The live end-to-end demo and self-check (`npm run demo`). |

How scoping works: the AI client never chooses its own permissions. Over stdio the client config names a consumer (`MCP_CONSUMER_ID`); over HTTP the bearer token identifies the consumer. The consumer's entry in `consumers.json` decides the modules, tools, read-only flag, rate limit and files sub-folder. Unknown consumers and tokens are refused.

Important honesty notes:
- For stdio, the consumer id is set in the client's own config, so it is only as trustworthy as that config file. Anyone who can edit it can pick a more powerful consumer. Use HTTP tokens when the client is not fully trusted.
- `frontdesk-bot` expects a `public/` folder inside your files folder (the demo data has one).
- ChatGPT's own connector screen cannot send a static bearer token at the time of writing; see the notes inside `remote-http-mcp.json`.

Delete the `env` lines you don't need. With no `env` at all, MCP Bridge runs on its bundled demo business. Once the package is on npm you can replace `"command": "node", "args": [".../dist/index.js"]` with `"command": "npx", "args": ["-y", "@mcpflorida/mcp-bridge"]`.
