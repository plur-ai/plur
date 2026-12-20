# Remote store contract

## `GET /api/v1/me` — identity and scope discovery

Called once per session to resolve the token's identity and authorized scope set
(#292). Scope-independent: the `/me` endpoint is keyed on the token alone.

### Success `200`

```json
{
  "username": "alice",
  "org_id": "acme",
  "role": "developer",
  "scopes": ["user:acme:alice", "group:acme/team", "project:acme/team/backend"],
  "scopes_status": "ok",
  "scope_metadata": [ /* array of scope metadata objects */ ],
  "scope_metadata_status": "ok",
  "gitlab_host": "gitlab.example.com",
  "code_host": "code.example.com",
  "project_paths": { "project:acme/team/backend": "team/backend" },
  "key_expires_at": null
}
```

Field details:

| Field | Type | Notes |
|---|---|---|
| `username` | string | Login name. |
| `org_id` | string | Organization identifier; used as the org-prefix for scope validation. |
| `role` | string | `"developer"`, `"admin"`, etc. |
| `scopes` | string[] | All scopes the token may read and write. Validated to `/^[\w:./-]+$/` at the client trust boundary (#426). |
| `scopes_status` | `"ok"` \| `"not_synced"` | `"ok"` = list is complete; `"not_synced"` = user not yet in the sync graph, list is `[]`. **Absent** on older servers → client treats as `"absent"`. |
| `scope_metadata` | object[] | Self-describing metadata per scope (#345). Optional; `[]` when absent. |
| `scope_metadata_status` | `"ok"` \| `"unavailable"` | `"unavailable"` = metadata read failed, `scope_metadata` is `[]`. **Absent** on older servers. |
| `gitlab_host` | string \| null | Legacy field: hostname of the connected GitLab instance (no scheme, no port unless non-default); `null` when GitLab is not configured; **absent** when not applicable. Validated to `/^[a-z0-9.-]+(:\d{1,5})?$/` (or canonical bracketed IPv6) (#426). Kept for backward compatibility with older clients and servers. |
| `code_host` | string \| null | Host-neutral hostname of the code host whose repositories `project_paths` belong to (no scheme, no port unless non-default; preferred over `gitlab_host` when present, #1980). Validated by the exact same `isSafeHost` grammar as `gitlab_host`. |
| `project_paths` | object | Maps each `project:` scope in `scopes` to its `owner/repository` (or GitLab `path_with_namespace`) path. Entries whose key is not in `scopes` or whose value fails the path grammar are dropped at the client (#426). |
| `key_expires_at` | string \| null | ISO-8601 expiry of the API key; `null` = no expiry; **absent** = unknown (e.g. authenticated with a JWT, not a key). **Absent and null are different values** — clients must not treat an absent field as `null`. |

`capabilities` (string[], optional) lists what the server supports beyond this
contract. The client reads:

| Name | Meaning |
|---|---|
| `feedback.source` | `POST /engrams/:id/feedback` takes `source: "auto"`. |
| `commitment.draft` | `POST /engrams` takes `commitment: "draft"`: the memory goes to the review queue and is given to nobody else before it is approved. Without it, the client sends no draft. |

### Scope-read failure `503`

```json
{ "error": "scope_lookup_failed" }
```

The server could not read the scope list from the directory service. The client
must not replace a non-empty cached scope list with an empty one on a 503 response.

### Non-2xx

Any non-2xx response causes the client to throw `RemoteHttpError(status, message)`.
Callers treat 401/403 as an auth failure and other errors as transient.

---

## `POST /api/v1/write-check` — permission evidence without a save

The request is `{ "scopes": ["project:example/team/app"] }`, with one to fifty
scopes. The response is `{ "results": [{ "scope": "project:example/team/app",
"writable": true, "review_held": false }] }`. Results must match the requested
scope count and order, with boolean permission fields. A refusal may include a
string `reason`. A review-held write is permitted but awaits review.

Doctor checks all configured enterprise servers: reachability, key acceptance,
credential-file protection, cached scope freshness, the client route and server
write permission, and queued operations. Larger scope lists use ordered chunks
of fifty; no team/project scopes means no permission request. Missing evidence,
including an older server's 404, is **could not check** and fails overall health.
Probes do not refresh grants, send queued saves or repair file permissions.

The CLI also reports hook execution for Claude Code, Codex and Cursor when their
PLUR hooks and MCP registration are both present. Init records installation time;
doctor requires a session-start run after that time. Changed hooks need a
new run. Missing evidence prompts a new session; Codex also needs `/hooks` and
explicit trust. MCP doctor checks the engine/server, not editor hook trust.

---

## `POST /api/v1/recall` — what triggered the read

Every recall the client sends to a team server carries two request headers
(#1973), so a server can tell automatic memory (a hook) from an agent's tool
call and from a person at a terminal:

| Header | Value |
|---|---|
| `X-Plur-Client` | `plur-core/<version>`, or `plur-core` when the version is not known |
| `X-Plur-Source` | one value from the fixed list below; absent when the caller named no trigger |

The fixed list for `X-Plur-Source`:

| Value | Sent by |
|---|---|
| `hook:prompt` | a hook or plugin that runs when the user sends a prompt (Claude Code first-prompt injection, Codex and Antigravity prompt hooks, OpenClaw/opencode/dsh/LangChain prompt middleware) |
| `hook:session-start` | a hook that runs when a session starts or resumes (Claude Code after compaction, Codex and Cursor session-start hooks) |
| `hook:event` | the other event hooks: a skill, an agent, plan mode, a subagent |
| `tool` | the agent called a tool: `plur_recall`, `plur_inject`, `plur_session_start` |
| `cli` | a person typed `plur recall`, `plur inject`, or `plur audit` |

The client never sends a value outside this list. A tool call never sends a
`hook:` value. A read with no `X-Plur-Source` (an older client, a library caller
that named no trigger, or a plugin that does not set one yet) should be counted
as "any source", never as a hook or a tool call. Programs that run `plur recall`
or `plur inject` on someone's behalf (bridges to other agents) report `cli`.

**Why `plur_session_start` reports `tool` (#2049).** Even when an agent's
instructions or a guard hook prompt it to call `plur_session_start` at session
start, the transport event is still an MCP tool invocation — never a host hook.
Keeping `plur_session_start` on `tool` preserves the invariant that `hook:*`
always means host-initiated injection and `tool` always means an MCP tool call.
Servers measuring automatic hook coverage should count `hook:*` separately from
`tool` and note that MCP-only hosts without editor hooks appear under `tool`.

**Privacy.** The headers say only what triggered the request and which client
version sent it. They carry nothing about the query, the folder, the project or
the user; the query is in the body as before, and the user is the token. They
are not written to the local store.

A server that does not know the headers ignores them: the request body is
unchanged.

# Remote store: retried writes

How the client retries a write to a team store, and what a server does to make
those retries safe. Everything here is additive: a server that ignores it keeps
working, at the cost of duplicate rows when a write is retried (below).

## The idempotency key

Every `POST /api/v1/engrams` from the client carries a key:

- as the `Idempotency-Key` request header, and
- as `idempotency_key` in the JSON body.

The key is exactly this:

- **Unique per logical write.** It is a random UUID (version 4), minted once
  when the write is created. Two different writes never share a key, not even
  from two machines using the same token, or two writes of the same statement.
  It is never derived from an engram id, a statement or a timestamp.
- **Persisted before the first POST.** It is stored on the queued write's
  outbox row before that write is first posted. A row queued by an older
  client that has no key gets one minted and stored before it is posted.
- **Stable across retries.** Every retry of *that* write sends the same key,
  including a retry after the client failed to record an earlier outcome.
- **One body per key.** The JSON body is built for the first attempt, stored with
  the key, and sent byte for byte by every retry. A write that supersedes another
  queued write is first sent once that one has an id on the server. Editing a
  queued write makes a new write with a new key; if a server holds the earlier
  version, the new one names it in `supersedes`.

A server may answer `409` when a key returns with a different body. When the 409
body carries the `id` stored under that key, the client counts the write as
delivered; without it, the write is shown as needing action. A 409 does not count
toward the client's breaker for the host.

## Retries

A push that timed out, was cut short by a time budget, or failed with an
error is not treated as "maybe delivered". It stays queued and is **retried**
on the next flush, **with the same key**. The client does not look for the
write on the server before retrying.

Two local writers never push the same queued write, at once or one after the
other. Before pushing, the client takes a claim on the write: a file created
with O_EXCL. A claim made on this machine is held for as long as its process is
alive, however long the push takes (a hard cap of 15 minutes guards against a
recycled process id); a claim from another machine sharing the store directory
is held for a 60-second lease. Taking over a stale claim is also decided by
O_EXCL: the one writer that creates the takeover marker for that exact stale
claim renames a new claim over it, so exactly one writer wins and the claim is
never absent during a takeover. A marker left by a writer that died is judged
by the same liveness rule as a claim, so it cannot block the write. After
taking the claim, the client re-reads the queued write and skips it when it is
gone or carries a different key: another writer delivered it in the meantime.

## What the server does with the key

1. **A key-honouring server must deduplicate by key.** For a key it has already
   accepted from the same token, it returns the original response (status and
   `id`) instead of creating a second engram. The window must be at least as
   long as the client keeps retrying a queued write: 7 days. On such a server
   every write is stored exactly once, however many times it is retried.
2. **A key-ignoring server gets one extra row per attempt it stored but the
   client never heard back from.** There is no fixed bound per write. Each
   such attempt (cut by the flush time budget, timed out, or lost with its
   answer) is followed by a retry, and on a server that ignores the key every
   retry is a new row. Measured: 3 flushes cut after the server stored the
   write, then 1 flush that completed, left **4 rows**. The same scenario on a
   key-honouring server left 1. Concurrent local writers add no duplicates:
   with the claim and the re-read, 2 or 3 racing flushes, and a flush racing
   `learn()`'s background push, each sent exactly one POST per write. The
   client never deletes its queued copy before a push is confirmed, so writes
   are never lost this way, only duplicated.
3. **Recommended:** record the key with the engram and return it as
   `data.idempotency_key` in list responses, so an operator can find and merge
   such duplicates. The client reads it too: after an edit that follows an
   attempt with no answer, it looks the old key up and corrects what landed. Without a recorded key it cannot
   tell its own row from a teammate's with the same text: it then leaves that row
   alone and reports a possible duplicate.
