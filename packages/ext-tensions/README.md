# @plur-ai/ext-tensions

First-party PLUR extension (`plur-tensions`) for contradiction scanning, multi-harness working-memory auditing (Claude Code, Hermes, Cursor), and safe dry-run/apply consistency reconciliation between harness files and PLUR engrams.

## Operations

- `scan`: scan active engrams for contradictions using the host LLM and queue findings in PLUR's tension review list.
- `audit`: inspect Claude Code, Hermes, Cursor, or all detected harness working memories against PLUR engrams (`conflict`, `duplicate`, `snapshot`, `orphan`, `durable`).
- `reconcile`: generate a reconciliation plan from an audit report; with `apply: true`, promote unmatched durable/orphan rules as draft engrams and queue conflicts for review.

## Jobs & Checks

- Job `scan-tensions` (`0 4 * * *`): scheduled contradiction scan.
- Job `audit-harnesses` (`0 5 * * 0`): weekly multi-harness consistency audit.
- Check `harness-consistency`: reports detected harness memory sources for `plur extensions doctor`.
