# @plur-ai/ext-harness-audit

First-party PLUR extension (`plur-harness-audit`) for auditing working-memory files across AI coding harnesses (Claude Code, Cursor, Hermes, OpenClaw) against PLUR engrams and running safe dry-run/apply consistency reconciliation.

> Core contradiction detection and tension lifecycle (`plur tensions`, `scanForTensions`) stay in `@plur-ai/core`. This extension handles harness-specific file readers and cross-harness reconciliation.

## Operations

- `audit`: inspect Claude Code, Hermes, Cursor, or all detected harness working memories against PLUR engrams (`conflict`, `duplicate`, `snapshot`, `orphan`, `durable`).
- `reconcile`: generate a reconciliation plan from an audit report; with `apply: true`, promote unmatched durable/orphan rules as draft engrams and queue conflicts for review.

Operation answers stay under the 64 KB limit for an extension's answer. They hold summaries (classification, source, topic, file path, matched engram ids, reason), not note bodies or candidate statements. The totals are exact, and each list says how many items it left out (`findings_omitted`, `actions_omitted`, `skipped_omitted`, `warnings_omitted`). Findings are listed most actionable first (conflict, duplicate, snapshot, orphan, durable). With `apply: true`, `result.applied` lists every draft written and every tension linked. Conflicts are written before drafts. Writes stop before that list would not fit, or when less than 15 seconds or twice the slowest write so far is left before the time limit (`audit` 3 minutes, `reconcile` 5 minutes). A write whose matched engram id is over 120 characters is skipped. The actions left undone are counted in `result.not_applied`, with `not_applied_reason`. For every finding with its body, run `plur audit --json`, or read the file at the summary's `filepath`.

## Jobs & Checks

- Job `audit-harnesses` (`0 5 * * 0`): weekly multi-harness consistency audit; reports the same summary as `audit` (time limit 5 minutes).
- Check `harness-consistency`: reports detected harness memory sources for `plur extensions doctor`.
