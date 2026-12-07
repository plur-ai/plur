# Installing PLUR (for Cline and other agents)

PLUR is a local-first shared-memory MCP server. Engrams (memories) are stored as
plain YAML under `~/.plur/`. No account, no API key, nothing phones home.

## Setup (recommended)

```
npm install -g @plur-ai/plur
plur init
```

`plur init` sets up the editors it finds (Claude Code, Claude Desktop, Cursor,
Codex, Antigravity, opencode), creates `~/.plur/` and installs the embedding
library. `plur uninstall` takes it back out.

If npm's global folder needs root (`EACCES`), do not use sudo. Once:
`npm config set prefix ~/.local`, and have `~/.local/bin` on PATH.

## Manual MCP config

For a client `plur init` does not set up (for Cline: `cline_mcp_settings.json`),
use the launcher `plur init` installed, with its full path:

```json
{
  "mcpServers": {
    "plur": {
      "command": "/home/you/.plur/bin/plur-mcp",
      "args": []
    }
  }
}
```

Without a global install, use npx with an exact version, the output of
`npm view @plur-ai/plur version`. An entry without one is resolved again on
every release and can fail while npx replaces its cache.

```json
{
  "mcpServers": {
    "plur": {
      "command": "npx",
      "args": ["-y", "@plur-ai/plur@<version>", "mcp"]
    }
  }
}
```

- **Transport:** stdio.
- **Env vars:** none required. Optional: `PLUR_PATH` to relocate the store (default `~/.plur`).
- **Requirements:** Node.js 22.13+.

## Verify

After the server connects, call the `plur_status` tool. A healthy install returns
an engram count and store path. Then try `plur_learn` (store a memory) and
`plur_recall` (retrieve it).

## What you get

- `plur_learn` / `plur_recall` — write and search memories (local BM25 + embeddings)
- `plur_session_start` / `plur_session_end` — session bookends that inject/capture context
- `plur_feedback` — rate which memories helped
- Full tool list and the open engram format: https://plur.ai/spec.html

Docs: https://plur.ai · Source: https://github.com/plur-ai/plur
