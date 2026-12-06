# PLUR for Claude Desktop

A Claude Desktop extension (an MCP Bundle, `.mcpb`) that runs the PLUR memory
server. You install it in one step. You do not edit `claude_desktop_config.json`
and you do not need Node.js, because Claude Desktop ships its own.

The bundle holds the same MCP server as the `@plur-ai/plur` release it is attached
to, with its dependencies. It leaves out the optional native parts: the
embedding model runtime and the SQLite and Postgres drivers. So search in the
extension is keyword search (BM25), and memory is kept in plain YAML.

## Install

1. Download `plur-<version>.mcpb` from the
   [latest release](https://github.com/plur-ai/plur/releases/latest).
2. Open the file. Claude Desktop shows an install dialog, or you can drag the
   file onto **Settings → Extensions**.
3. Fill in the settings you need (see below) and enable the extension.

With no settings, memory stays on this computer in `~/.plur`. That is the same
store PLUR uses in your other tools, such as Claude Code and Cursor.

## Connecting to your organisation's PLUR server

There are two ways. Both end with the same server entry `plur login` writes.

- **Approve in the browser** (the way the **Add to Claude Desktop** button on
  your organisation's PLUR page is meant to work). Fill in only
  **Organisation server** and leave the key empty. When the extension starts,
  it opens the server's approve page in your browser. Sign in there if you
  are not signed in already, and click **Approve**. Until you approve, PLUR's
  tools in Claude Desktop answer with one line: approve at `<link>`, code
  `<code>`. If the browser did not open, open that link yourself; if the page
  asks for a code, enter the one shown. A code is valid for a limited time,
  which the server sets. When it has expired, the next tool call asks the
  server for a new one and opens the browser again. Each approval gives this
  computer its own key, which you can see and revoke on the server.
- **Paste a key.** Make a key on the server (or get one from your
  administrator), and put it in **Server key**, or point **Server key file**
  at a file that holds it.

## Settings

| Setting | What it does |
|---|---|
| **Organisation server** | Your organisation's PLUR server address, e.g. `https://plur.example.com`. Leave it empty for local-only memory. |
| **Server key** | Your key for that server. Claude Desktop keeps it in the system keychain. Leave it empty to approve the sign-in in the browser instead (see above). |
| **Server key file** | Use this instead of the key: a file that holds the key. |
| **Remote-only memory** | Claude Desktop's memory is kept on the organisation server, in the team scope. A save that cannot reach the server waits in a local queue until it is sent (see below). |
| **Team scope** | The team scope remote-only memory goes to, e.g. `group:example/eng`. You can leave it empty when your key grants exactly one team scope. |
| **PLUR folder** | Where PLUR keeps its files. Leave it empty for `~/.plur`. |

### What the extension does with them

Every time Claude Desktop starts the extension, the extension applies the
settings before the server starts:

- **Server and key.** It checks the key with the server (`GET /api/v1/me`),
  takes your personal scope from the answer, and saves the server's entry in
  `config.yaml`. This is the entry `plur login` writes: the key is stored in a
  file only you can read. It then fetches your team scopes. If the entry is
  already there with the same key, nothing is sent and nothing is written.
- **Server and no key.** If `config.yaml` already has an entry for that
  server (from an earlier approval, or from `plur login`), it is used as it
  is. Otherwise the server starts at once, so Claude Desktop does not wait,
  and the device sign-in (`POST /api/v1/auth/device`, the one `plur login`
  uses) runs in the background, as described above. When you approve, the key
  the server sends is applied exactly like a pasted key, and the memory
  decision below is made then.
- **Memory decision.** Claude Desktop has no project folders, so the server
  runs in a folder of its own, `<PLUR folder>/claude-desktop`. The folder map
  (`folders.yaml`) records the decision for that folder. **Remote-only memory**
  records it as `remote-only` with the team scope. Otherwise it records `on`.
  This decision covers Claude Desktop only, not your other tools. If you turn
  memory off for that folder (`plur folders set <folder> --off`), it stays off.
- **When the setup cannot finish,** the server does not start. Examples: the
  server refuses the key, the server cannot be reached for the first sign-in,
  or remote-only memory has no team scope. (With the sign-in in the browser,
  the server is already running when the approval arrives. If the setup then
  cannot finish, PLUR's tools answer with the reason instead, and you change
  the settings and restart Claude Desktop.) Claude Desktop then shows the
  extension as failed, and its log names the reason. The extension never falls
  back to local memory when you asked for remote-only.

In remote-only mode, a save with no scope goes to the team scope on the
server. A save to a personal or local scope is turned away with a message
that names the folder. A search reads the team scope and installed packs,
never the local store. This works the same way as `plur folders set <folder>
--remote-only --scope <s>` in a terminal.

What remote-only keeps on this computer: a save that cannot reach the server
(the server is down, or it no longer accepts the key) waits in a local queue,
the `engrams.yaml` file in the PLUR folder. On macOS and Linux that file is
made readable only by you (mode 0600). On Windows PLUR does not change the
file's access list: it has the access of the PLUR folder it is in. The queued
save stays there until it
is delivered, and it is sent at the next session start. To clear the queue,
fix the cause: if the key was the problem, put a working key in the
extension's settings, then restart Claude Desktop. The next session start
sends the queued save to the server and removes it from this computer.

`plur doctor` (or the `plur_doctor` tool) checks the server entry like any
other: whether the server answers, whether the key is accepted, the key
file's permissions, whether the scopes are current, whether the server
accepts writes, and whether a save is waiting in the queue.

## Handing it out in an organisation

The `.mcpb` file is the same for everyone. Each person's settings live in
their own Claude Desktop.

1. Download the `.mcpb` from the release you want, or build it yourself (see
   below). The file is not signed, so give people the file from a place you
   control and publish its checksum
   (`shasum -a 256 plur-<version>.mcpb`).
2. Give each person the server address and their own key. For keys you hand
   out as files (for example through device management), people pick the
   file under **Server key file** instead of pasting a key.
3. If the organisation's memory must not stay on laptops, tell people to turn
   on **Remote-only memory**. Name the team scope when your keys grant more
   than one. A save that cannot reach the server still waits on the laptop
   until it is delivered (see the remote-only queue above).
4. If you manage Claude Desktop centrally, check Anthropic's Claude Desktop
   documentation for your plan's admin settings for desktop extensions (for
   example, an allowlist).

A new release means a new `.mcpb`. Install it over the old one, and the
settings are kept.

## Build it yourself

From a checkout of this repository:

```sh
pnpm install --frozen-lockfile
pnpm build
node extensions/claude-desktop/build.mjs        # writes extensions/claude-desktop/dist/plur-<version>.mcpb
```

`build.mjs` copies the built `@plur-ai/mcp` and `@plur-ai/core` and their
production dependencies into `dist/bundle/server/node_modules`, then runs the
official packer (`mcpb pack`, from the pinned `@anthropic-ai/mcpb`
devDependency). The packer validates `manifest.json` before it packs. Add
`--no-pack` to stop after the bundle folder; `--out <dir>` writes elsewhere.

`scripts/release.sh` builds the bundle before it publishes anything (step
3.95) and attaches it to the GitHub release (step 7). The manifest's version
moves with every release, and `packages/mcp/test/desktop-extension.test.ts`
fails when it differs from `@plur-ai/mcp`'s.
