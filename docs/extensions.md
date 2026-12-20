# PLUR Extensions

PLUR keeps `@plur-ai/core` focused on memory storage, retrieval, feedback, forgetting, sync, packs, and the guarded extension runtime. Specialized workflows ship as first-party extensions (`@plur-ai/ext-*`) using the `apiVersion: 1` extension interface.

## First-Party Extensions

| Package | Extension Name | Purpose | Permissions | Bundled In |
|---------|---------------|---------|-------------|------------|
| `@plur-ai/ext-importers` | `plur-importers` | Import memories from Mem0, generic JSON/YAML, and GP-Engram exports | `memory-text`, `write-memories`, `operations` | `@plur-ai/cli` (`plur import`) |
| `@plur-ai/ext-meta` | `plur-meta` | 6-stage meta-engram synthesis, validation, and inventory checks | `memory-text`, `write-memories`, `model-calls`, `operations` | `@plur-ai/mcp` (`plur_validate_meta`) |
| `@plur-ai/ext-consolidate` | `plur-consolidate` | Near-duplicate clustering, LLM merge planning, trial/apply, and nightly hygiene | `memory-text`, `write-memories`, `model-calls`, `operations` | `@plur-ai/cli` (`plur consolidate`) |
| `@plur-ai/ext-tensions` | `plur-tensions` | Contradiction scanning and multi-harness memory audit/reconciliation (Claude Code, Hermes, Cursor) | `memory-text`, `write-memories`, `model-calls`, `operations` | `@plur-ai/cli` (`plur audit`) |
| `@plur-ai/ext-graph` | `plur-graph` | Self-contained offline animated knowledge-graph HTML viewer with `--anonymise` export | `memory-text`, `operations` | `@plur-ai/cli` (`plur graph`) |

## Installing and Approving Extensions

PLUR never executes an installed extension until you explicitly approve its declared permissions:

```bash
plur extensions add @plur-ai/ext-graph
plur extensions approve plur-graph
plur ext plur-graph stats
plur extensions doctor
```

Set `PLUR_EXTENSIONS=off` to run with all extensions disabled.

## Reference Examples

- [`examples/provenance-hooks/`](../examples/provenance-hooks/) — `afterWrite` hook recording a hash-chained audit trail in `ctx.records` with a `verify` operation and doctor check.
- [`examples/model-router/`](../examples/model-router/) — `beforeServe`/`afterServe` hooks and `route`/`stats` operations demonstrating serve-aware model tiering.

Machine-readable metadata for documentation and website publishing lives in [`docs/extensions-catalog.json`](./extensions-catalog.json).
