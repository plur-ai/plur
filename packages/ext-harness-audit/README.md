# @plur-ai/ext-harness-audit

First-party PLUR extension (`plur-harness-audit`) for auditing working-memory files across AI coding harnesses (Claude Code, Cursor, Hermes, OpenClaw) against PLUR engrams and running safe dry-run/apply consistency reconciliation.

> Core contradiction detection and tension lifecycle (`plur tensions`, `scanForTensions`) stay in `@plur-ai/core`. This extension handles harness-specific file readers and cross-harness reconciliation.

## Operations

- `audit`: inspect Claude Code, Hermes, Cursor, or all detected harness working memories against PLUR engrams (`conflict`, `duplicate`, `snapshot`, `orphan`, `durable`).
- `reconcile`: generate a reconciliation plan from an audit report; with `apply: true`, promote unmatched durable/orphan rules as draft engrams and queue conflicts for review.

## Jobs & Checks

- Job `audit-harnesses` (`0 5 * * 0`): weekly multi-harness consistency audit.
- Check `harness-consistency`: reports detected harness memory sources for `plur extensions doctor`.
