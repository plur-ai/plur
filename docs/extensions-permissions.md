# Who may read and write which memory

Three layers decide. Each can only take away from the one before it.

| Layer | What it enforces | Where it runs |
|---|---|---|
| **PLUR itself** | The folder decision (on, off, ask, remote-only). The scopes a call may read. Forgotten, replaced, expired and waiting-for-review memories are not given automatically. Saves are checked for credentials, size and, for inferred text, prompt injection. Locked memories and pins need the owner. | Your machine |
| **An extension** | Your own rules: refuse a save or hold it for review (`beforeWrite`), narrow a search (`beforeServe`), withhold memories (`filterServed`). | Your machine |
| **A PLUR Enterprise server** | Which signed-in person may read or write which team scope. | The server |

## What an extension cannot do

- Give a memory the call may not read. Ids it asks for pass the same rule as a search result. Unknown ids and extra scopes are ignored and appear in the result's `extensions.report.warnings`.
- Weaken another extension. When one withholds a memory, the others cannot bring it back.
- Fail open. If `beforeWrite` throws or is late, the save is refused. If `filterServed` throws or is late, nothing is served.
- Stop you from forgetting or rating a memory.

## Example: an access list

[`access-list.test.ts`](../packages/core/test/extensions/access-list.test.ts) is a complete extension in about 25 lines, with its tests: agents neither read nor write the scopes you list, and you do both. It withholds memories it did not see being saved.

## What this is not

- **Not a separation between people on one machine.** Anyone who can run programs as you can read the files in `~/.plur`. For people who must not see each other's memories, use a server, or a store per person.
- **Not an identity check.** `ctx.actor` says whether PLUR was started for the owner or for an agent. Hints come from the caller, who can write anything in them.
