# Getting help

MCP Bridge is software. It is not a person, it does not pretend to be one, and neither should any AI assistant built on it.

## How help works

1. **Read the docs.** The [README](README.md) has a quickstart, a configuration table and a list of known limitations.
2. **Run the self-check.** `npm run demo` starts the real server against sample data and tells you exactly which checks pass or fail on your machine. Include its output when you ask for help.
3. **Ask a human.** Open an issue at [github.com/mcpflorida/mcp-bridge/issues](https://github.com/mcpflorida/mcp-bridge/issues), or contact whoever set up your server (the owner can publish a contact with `MCP_SUPPORT_CONTACT`, which your AI assistant can read from the `bridge://support/help` resource).

## What to expect

- An AI assistant may help you with first answers (it will say it is an AI). If it is not solving your problem, or you simply prefer a person, say "I want to talk to a person" and use step 3. You never need a reason.
- A human maintainer reads every issue. There is no paid support or guaranteed response time for this open-source project yet; the maintainer will tell you plainly if something cannot be fixed.
- Security problems: please do not post details publicly. Report them privately through [GitHub Security Advisories](https://github.com/mcpflorida/mcp-bridge/security/advisories/new), which only the maintainer can see.

## Please include

Your Node version (`node -v`), your operating system, which AI client you use (Claude Desktop, Cursor, Windsurf, ...), and the relevant lines of the audit log (it is already redacted; check it anyway before sharing).
