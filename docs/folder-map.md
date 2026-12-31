# The folder map

`~/.plur/folders.yaml` (in your PLUR home) holds your decisions about folders:
what PLUR does in each one. Every integration reads it: the Claude Code, Codex,
Cursor and Antigravity hooks, the MCP server, and (once its folder-map support
lands) the opencode plugin. A repository cannot write it; `.plur.yaml` stays the
repository's request.

## Settings

| Setting | What it does |
|---|---|
| `plur: on` | Memory works here as usual: recall, inject and learn. |
| `plur: off` | PLUR does nothing at all here, the `plur` command included. |
| `plur: ask` | Ask once per session what to do here. |
| `scope: <s>` | The default scope for memories saved here. Implies `on`, except below an `ask` of yours. |
| `lock_scope: true` + `scope: <s>` | Every memory saved here goes to `<s>`, whatever scope an agent names. |
| `trusted: true` | This folder's `.plur.yaml` may set its scope and team server. |
| `plur: remote-only` + `scope: <s>` | Memories go only to the team server, in scope `<s>`. Your personal memories are neither read nor written there. |

An entry names a folder or a glob (`~/work/**`), by its full path or from `~`; a
relative path grants nothing, and a relative `off` keeps memory off in every
folder whose path ends that way. A plain folder also covers
everything below it. The most specific entry for a folder wins, and `off` on a
folder or on any folder above it always wins. A folder with no entry and no
project setup is asked about once per session.

## Writing it

```
plur folders list
plur folders set <folder> --on | --off | --ask | --scope <s> | --remote-only --scope <s>
                          [--lock-scope | --no-lock-scope] [--trusted | --no-trusted]
plur folders rm <folder>
plur trust <folder>        # same as: plur folders set <folder> --trusted
plur untrust <folder>
```

### Who may write it: the owner check

`set`, `rm` and `trust` take effect only when you asked for them. PLUR uses one
check for that, the same one that guards pinning under `pinning.agents:
request` or `deny`, and connecting a folder to a server with `plur remote`:

- **At an interactive terminal** the command just works. "Interactive" means
  both stdin and stdout are a terminal (a piped stdin does not count, even with
  a terminal on stdout) and the shell was not started by an agent: when a
  variable an agent harness sets is present (`CLAUDECODE`, `CODEX_SANDBOX`,
  `CODEX_THREAD_ID`, `CURSOR_AGENT`, `GEMINI_CLI`, `ANTIGRAVITY_AGENT`,
  `OPENCODE`), the command is refused and the message names the variable.
- **Anywhere else** `set`, `rm` and `trust` need the `--nonce` the folder
  question printed. A nonce works once, for exactly the folder and the answer
  it was offered for (the nonce for "yes" does not grant trust, turn memory
  off, or decide another folder), for 24 hours, and, where the editor passes
  its session to commands, only from that session. This is how an agent records
  the answer you gave in the conversation.
- `plur remote --url …` (connecting a folder to a server) is checked the same
  way. Its nonce is the one the folder question issued for this folder and the
  team scope the folder gets (the first `--scope`). The question offers only
  scopes you already have a store for, and a scope that has a store cannot be
  pointed at another server, so that nonce cannot add a server you did not
  configure. Bare `plur remote`, which only shows the connection, works
  anywhere. Scripts that ran `plur remote --url …` without a terminal
  (including with the token piped on stdin) are now refused; run it from a
  terminal. For unattended provisioning (an image, a container), write the
  store entry in `config.yaml` and the folder entry in `folders.yaml` when you
  build it.
- `plur untrust` is not checked: a revocation only removes trust.

A refused command prints one message (what was refused, why, and how you do it
yourself), exits 1 and changes nothing.

**This is friction, not a security boundary.** It stops an agent from doing one
of these by accident, or because a line in a file told it to. It does not stop
a program that runs as you and means to get around it: such a program can open
a pseudo-terminal (`script`, `expect`), clear the variables, or edit
`folders.yaml`, `config.yaml` and the memory files directly. Do not rely on it
to contain an agent you do not trust with a shell.

The first write creates `folders.yaml` with a commented example of every
setting, each with one line saying what it does. To use one, remove the `# ` in
front of its lines, and the `[]` after `folders:` if it is still there. You can
edit the file by hand: every CLI write keeps your comments and the order of
entries, and changes only the entry it is about. A `folders.yaml` PLUR cannot
read is never overwritten; fix or remove it first.

## Locking the scope

`scope` is a default: an agent that names another scope still gets it. To decide
it for good:

```
plur folders set ~/work/app --scope project:app --lock-scope
plur folders set ~/work/app --no-lock-scope     # lift it again
```

In a locked folder:

- every save goes to the folder's scope: single saves, batches, what a session
  saves when it ends, promoted episodes, ingested text and installed packs. When
  the agent named another scope, the reply says so (`scope_locked`);
- a personal scope (`global`, `local`, `user:…`, `agent:…`) is **refused** when
  the lock is a team scope, so the lock never publishes a personal note;
- text that looks sensitive is still kept off a team scope, as everywhere;
- a memory cannot be moved to another scope from there, and a pack installed for
  another scope is not updated from there;
- a session's default scope, `PLUR_SCOPE` and a repository's `.plur.yaml` change
  nothing.

The lock belongs to the entry that sets the scope. An entry of yours for a
folder further down that names its own scope decides for itself. In an editor
window with several folders, the lock holds only when all of them have the same
one, because a save does not say which folder it is about. Reading is not
affected. Summaries made by `plur_meta_extract` keep the scope they are given.
It is friction, not a security boundary, like the owner check above. A PLUR
older than 0.27 ignores the lock.

## Team scopes an agent names

The memory server refuses a save to a team scope (`group:`, `space:`, `team:`,
`org:`, `public`) that is not set up: no store has it, no memory on this machine
uses it, and neither the folder nor the session names it. The refusal lists the
team scopes that work. `global`, `local`, `project:`, `user:` and `agent:` always
work. To start a team scope that lives only on this machine, save its first
memory yourself: `plur learn "…" --scope space:mine`.

## The `plur` command

The folder decision holds for commands too, by the folder you run them in.
Every command that reads, writes or moves memories refuses, exits 1, changes
nothing and contacts no server when:

- **the folder is off**, for you at a terminal as well. The message names the
  command that turns memory on. The map in `~/.plur` counts even when `--path`
  or `PLUR_PATH` names another store;
- **nobody has decided about the folder, and an agent or a script runs the
  command** (no terminal on stdin and stdout, or an agent's variable is set:
  the owner check above). The refusal carries the folder question's words. You,
  typing at a terminal, are the one deciding, so the command works. The home
  folder, a folder above it, a filesystem root and the PLUR home itself are not
  asked about;
- **`folders.yaml` cannot be read**, in every folder. The message names the
  line and `plur folders repair`.

Settings and diagnostics work everywhere: `folders`, `trust`, `untrust`,
`status`, `doctor`, `verify`, `init`, `stores`, `scopes`, `remote`, `login`,
`extensions`, `identity`, `keys`, `packs list`, `packs preview` and
`migrate status`. (The MCP server's tools are stricter: where memory is off or
undecided they change no settings and contact no server; only `plur_doctor`
still checks your team servers in an undecided folder.) `npx @plur-ai/claw learn|recall|forget` and `plur-mcp packs`
follow the same rule.

A script or CI job that uses memory needs the folder turned on first: run
`plur folders set <folder> --on` once in a terminal, or write the entry into
`folders.yaml` when you build the image. No environment variable switches the
check off.

With `--json` (or piped output) the refusal is
`{"success": false, "code": "folder-off" | "folder-undecided" |
"folder-map-unreadable" | "folder-unresolved", "error": "…"}`. The Python SDK
and the Hermes plugin raise `PlurMemoryOffError` for it.

A `$PWD` that names the same folder through a link is checked too, so
`cd ~/work/link` follows an entry for `~/work/*`. A git worktree outside an
`off` repository is a folder of its own. Like the owner check, this is
friction, not a security boundary.

## Team servers that list their repositories

A company server tells PLUR which repositories its scopes belong to. In a git
repository whose `origin` it does not list, PLUR sends that server nothing on
its own, `dial: always` included: no search, no queued saves, no scope refresh.
A call that names one of its scopes (`--scope group:acme/eng`) still works, and
so do `plur outbox --flush` and `plur upload`. When the list is stale or git
cannot be read, only the list itself is refreshed. A team store that lists no
repositories is not affected. The MCP server refreshes the list when it starts,
by the folder it was started in, before the editor has named its folders.

## `dial: always` and personal searches

A team store with `dial: always` in `config.yaml` is searched from every
folder, with the exception above. A search or injection that names a personal
scope (`local`, `global`, `user:…`, `agent:…`) is not sent to it, or to any
team server. The one server asked is a store of your own registered for exactly
that `user:` scope. Without a scope, `always` applies.

## A repository's `.plur.yaml`

A `.plur.yaml` that requests nothing (no `scope`, `domain` or `remote_url`)
turns memory on in its repository. One that requests settings is only applied
once you trust it (`trusted: true`, `plur trust <folder>`, or "Yes, and trust"
in the folder question).

Until then, and when no entry of yours decides the folder, memory loads as if
the file requested nothing: none of its scope, domain or team server is used,
and nothing is sent to the server it names, or to any other team server unless
a call names its scope. The editor hooks add the folder
question once per session so you can trust it, keep memory on without its
settings, or turn memory off there. Your own entries still win: `off`,
`remote-only`, an `ask` you set, or a scope you set. A `folders.yaml` PLUR
cannot read still means no memory until it is fixed. (Owner decision,
2026-11-14. Before that, such a folder loaded no memory until you answered.)

## Remote-only folders

Use this for work whose memories belong on a team server rather than in your
personal store.

```
plur folders set ~/client-work --remote-only --scope group:acme/client
```

The scope must be served by a team store (a `url` store in `config.yaml`; add
one with `plur remote` or `plur stores add` first).

### Which integrations follow it

- **Followed:** the Claude Code, Codex, Cursor and Antigravity hooks; every
  `plur` command run in the folder; the MCP server (for the folders the editor
  lists as workspace roots, and the folder it was started in). If the MCP
  server cannot read the editor's workspace folders, that call reads and writes
  nothing and says so; the next call asks again.
- **Not yet:** the opencode plugin follows the folder map once its folder-map
  support (#1517) is in. The Hermes plugin reads no folder map of its own.
  (Hermes calls the `plur` CLI, which binds to the folder that process runs in, not necessarily your workspace.) Do not use those integrations for
  work that must stay off your personal store.
- **No memory there:** the OpenClaw plugin cannot keep to a team scope, so in a
  remote-only workspace (the agent's) it reads and writes nothing, and its log
  says so once. It does the same where memory is `off` or `folders.yaml` cannot
  be read. It works in a workspace nobody decided about, because installing it
  is the decision.

### What happens there

- **Saving without a scope** sends the memory to the folder's scope. That scope
  is the folder's "global".
- **Saving to a personal or local scope is refused**: `user:…`, `agent:…`,
  `global`, `local`, a `project:` scope no team store serves, or a memory marked
  private. The message names the folder and how to change it. Content the
  sensitivity guard would normally keep local is refused too.
- **Saving to another team scope you can write** still works.
- **Recall and injection** read the folder's scope from the team server and
  your installed packs. They never read your personal store.
- **Your personal memories are out of reach there.** Looking one up by id finds
  nothing; forgetting, pinning, rating, updating or rescoping one is refused.
  So are operations on the personal store as a whole: saving meta-engrams,
  exporting a pack, recording, confirming or resolving tensions, and turning a
  timeline episode into a memory. The timeline, tension list and history
  queries answer empty.
- **A save that repeats one already waiting to be sent from this folder** is
  counted on that queued save instead of being queued twice.
- **A save that cannot reach the server** waits in the outbox (`outbox.yaml` in
  your PLUR home, see `plur outbox`) and is removed once it
  is delivered. Such a queued save can only be delivered or forgotten,
  whichever PLUR session acts on it, in the folder or not: forgetting deletes
  it outright. Every other change that would make it something else is
  refused where PLUR writes the store — a different scope (local, personal,
  `user:`, or even another team scope), a status other than active, or losing
  its queue entry. Background work (procedure evolution, LLM deduplication)
  leaves it alone. If the team scope's sensitivity policy is tightened before
  it is sent, it stays queued (with the reason); it is never demoted to a local
  memory. It is only ever sent to a team scope that a writable team store in
  `config.yaml` serves (never a `user:` store).
- **A queued save that can no longer be delivered** (edited by hand, say) is
  set aside with a warning naming it, so it cannot block other saves in the
  folder. Forget it by id to remove it.
- **If the server cannot be reached at session start**, the session starts
  without memory and says so once. It never falls back to your personal store.
- **No session timeline is kept.** `plur capture`, `plur_capture` and the
  timeline entry the session-end hooks and `plur_session_end` would write are
  refused or skipped, because a timeline entry can hold session content. A
  session's end-of-session suggestions still go to the team scope.
- **Changing the scope keeps the folder remote-only.** `plur folders set
  <folder> --scope <other>` only changes the scope (it must also be served by a
  team store). It never switches the folder back to local memory. Saves already
  queued keep the scope they were queued for: they are delivered there or held,
  never moved; `plur forget <id>` removes one that can no longer be delivered.
- **An entry with no scope** (written by hand) refuses every save, and sessions
  there say no team server serves the folder.
- **Only an explicit decision of your own overrides it.** A repository's
  `.plur.yaml` or project MCP config cannot turn the folder back on, and neither
  can an entry below it that only sets `trusted` or a `scope` (`plur trust` on a
  repository inside the folder). `off`, or a more specific entry with an
  explicit mode (`--on`, `--ask`, `--off`), does. The entry also matches the
  folder under another letter case or through a symlinked parent, the way `off`
  does.

To leave remote-only you say so explicitly: `plur folders set <folder> --on`
(or `--off`, `--ask`), or `plur folders rm <folder>`.

The guarantee is enforced twice. The commands and tools refuse with a
message, and underneath them every local store a PLUR instance opens in such a
folder is wrapped so that it shows and accepts only the folder's own queued
saves (active, in a team scope). That covers PLUR's own paths: the CLI, the
hooks, the MCP server, and every `Plur` method. It does not cover:

- the API's `plur.primaryStore` handle, which is the store you passed in (or
  the default YAML store), unwrapped — code that writes through it directly
  bypasses the guard (no shipped PLUR integration does);
- programs that read the files directly (a copy of `engrams.yaml`, your
  editor, the local search index — see below). Store maintenance
(`plur compact`, reindexing, `plur sync`) is refused in the folder; run it
elsewhere.

### What is still written on this machine

Remote-only keeps your memories, and the client's, out of your personal store.
It is not a guarantee that nothing about the session touches the disk:

- the queued saves above, until they are delivered or forgotten;
- the embedding cache (`.embeddings-cache.json`): vectors for team memories
  that were ranked locally, keyed by id;
- the remote store's in-process cache of team rows (memory only, not disk);
- the daily backup of `engrams.yaml` (`backups/`), which can keep a copy of
  a queued save taken before it was delivered (whether backups should skip
  queued saves is an open owner decision);
- the local search index, when one is turned on (`index:` in config.yaml): it
  is rebuilt from `engrams.yaml`, so it can hold queued saves until they are
  delivered;
- the history log (`history.jsonl`): events about saves and injections, with
  ids and counts — in a remote-only folder the statement previews are left out;
- `plur status` statistics and the outbox's own bookkeeping (attempts, errors,
  idempotency keys).
- provenance records, when provenance recording is turned on
  (`docs/provenance.md`): one per team memory written;
- `plur sync` (run from any folder) pushes `engrams.yaml` to your git remote,
  including queued saves that have not been delivered yet.

Session checkpoints that the editor hooks write while a session runs are
dropped at session end in a remote-only folder, not captured.

### If folders.yaml cannot be read, or a folder cannot be looked up

A `folders.yaml` with a syntax error, or a value PLUR does not know, is never
read as empty: every folder behaves like `ask`, PLUR reads and writes nothing
(not even a save to an explicit team scope), and the first prompt of a session
says so, naming the file and the line, in every editor. A folder whose decision cannot be looked
up for another reason is treated the same way. A session that ends in such a
folder captures nothing. Fix
or remove the file to continue. (`plur folders set` refuses to overwrite it.)

### Update every PLUR integration together

A PLUR version older than 0.21.1 cannot read a `folders.yaml` that holds a
`remote-only` entry. It treats the whole file as unreadable and, being older,
falls back to its old behaviour: every folder asks again, your `off` entries are
not applied, and a folder with a project setup gets full local memory. Upgrade
the CLI, the MCP server and the editor plugins (opencode, OpenClaw, Hermes) to
the same version, and re-run `plur init` so pinned configs follow, before you
add a remote-only entry.
