# ADR-0007: Installed Pack Projection, Target Scope, and Versioned Updates

- **Status:** Accepted
- **Date:** 2026-12-20
- **Related:** [#1023](https://github.com/plur-ai/plur/issues/1023), [#1024](https://github.com/plur-ai/plur/issues/1024), [#1026](https://github.com/plur-ai/plur/issues/1026), [ADR-0003](ADR-0003-primary-store-capability.md)

## Context

Previously, installing a pack copied the received directory into `~/.plur/packs/<dir>/` and re-read its `engrams.yaml` on every recall and injection, stamping a transient `_pack` marker at load time. That caused six compounding defects:

1. **Feedback broke integrity.** Rating a pack engram wrote `feedback_signals` back into `~/.plur/packs/<dir>/engrams.yaml`, which is covered by the §5.5 integrity hash, immediately flipping `plur packs list` from `ok` to `MODIFIED`.
2. **No embeddings.** Auto-embedding skipped transient `_pack` rows, leaving pack content BM25-only.
3. **No decay.** Runtime strength fading skipped `_pack` rows.
4. **No first-class lifecycle.** `forget`, `rescope`, and `sync` only resolved rows in the primary and configured stores, so pack engram IDs returned "not found".
5. **No scope assignment.** Pack engrams kept whatever scope the author shipped (including `global`), with no way to import a pack into a team or project scope (`group:{org}/{team}`, `project:{name}`) or prevent unasked writes into `global`.
6. **No versioned updates.** Re-installing blindly overwrote the directory, discarded accumulated feedback, vanished removed IDs without tombstones, and never compared versions.

ADR-0003 established that packs on disk are YAML artifacts by definition. That stays true of the *artifact*. What was missing was a clear distinction between a **pack artifact** (immutable, verifiable) and an **installed pack** (artifact + store projection).

## Decisions

### 1. Immutable Artifact + Dedicated Projected-Pack Store (#1023, PCK-3)

- The directory under `~/.plur/packs/<dir>/` is **immutable** after install. Nothing in runtime operation (`feedback`, `decay`, `forget`, `rescope`) ever writes to it. Its §5.5 integrity hash continues to verify the received artifact byte-for-byte.
- On install, the guarded, sanitized, and namespaced engrams (`packEngramId(id, manifestName)`) are **projected** into a dedicated projected-pack store (`~/.plur/packs/projected-engrams.yaml`) carrying `pack: <manifestName>` and the assigned `scope`.
- Keeping projections in `~/.plur/packs/projected-engrams.yaml` rather than mutating `~/.plur/engrams.yaml` preserves promise **PCK-3** ("installing or removing a pack never changes or deletes my own memories") byte-for-byte on the user's personal memory file while still giving projected pack rows first-class runtime lifecycle (embeddings, feedback, individual `forget`, `rescope`, versioned updates, and retirement tombstones).
- **Trade-off accepted:** Duplicate bytes exist on disk (the immutable artifact plus the projected rows). This buys intact integrity verification, untouched personal `engrams.yaml`, vector search, individual forgetting, and team-store distribution.
- **Authority preserved:** Projected rows carry persisted `pack: <name>`. Read, injection, tension, pinning, and export paths treat `engram.pack` with the same authority boundary as `_pack` (lower pin rank, pack attribution note, excluded from re-export, gated by `on_request` policy).

### 2. Target Scope & Global-Scope Refusal (#1024)

- `installPack` accepts a target `scope` (`--scope <scope>` in CLI, `scope` in MCP).
- **Refusing implicit `global`:** Passing `scope: 'global'` without `acceptGlobal: true` refuses. Interactive entry points (CLI `plur packs install`, MCP `plur_packs_install`) set `requireScope: true`, refusing any pack containing `global`-scoped engrams unless the caller either names a target `--scope` or passes `--accept-global` (`accept_global: true`).
- **Differing author scopes are flattened:** When a target `scope` is named, every projected engram from the pack takes that scope. A pack is imported as a unit; an author's internal scope vocabulary does not travel across recipients. Any author scopes that differed from the target are reported in `flattened_scopes`.

### 3. Version Comparison, State-Preserving Updates, and Downgrades (#1026)

- Pack versions are ordered using SemVer core precedence (`major.minor.patch` plus prerelease identifiers; build metadata is ignored per SemVer and `encode#32`).
- **Upgrades preserve state:** Projection is keyed on the stable namespaced pack ID (`packEngramId`). Surviving IDs receive updated content fields from the new pack while retaining accumulated `feedback_signals`, `activation`, `injection_count`, and `usage`.
- **Departed IDs are tombstoned:** Previously active projected rows for the pack whose IDs are absent from the new version are retired in place (`status: 'retired'`, `structured_data.pack_tombstone: { retired_at, reason: 'pack_updated:<pack>:<from>-><to>' }`), never silently deleted.
- **Downgrades refuse by default:** Installing a lower SemVer version over a newer installed version refuses unless `allowDowngrade: true` (`--allow-downgrade`), in which case the report flags `downgraded: true`.
- **Update entry points:** `plur.updatePack(name, opts)`, `plur packs update <name>`, and `plur_packs_update` re-install from the recorded (or overridden) source, inherit the recorded `target_scope` unless overridden, and report `added`, `removed`, `modified`, and `unchanged`.

### 4. Uninstall = Retire-with-Tombstone (#1023, #1026)

- Uninstalling removes the artifact directory and registry entry, and retires every active projected row for that pack in the primary store (`status: 'retired'`, `structured_data.pack_tombstone: { retired_at, reason: 'pack_uninstalled:<pack>' }`).
- Loaders inspect projected pack membership across **all** primary rows (including retired rows), ensuring an individually forgotten or uninstalled pack engram is never resurrected from disk.

### 5. Migration & Backward Compatibility

- Stores containing packs installed prior to projection continue to read unprojected packs from `~/.plur/packs/` without error.
- `plur.migratePackProjections()` idempotently projects pre-existing unprojected packs into the primary store without modifying any artifact on disk.
- If feedback targets a legacy unprojected pack engram, it projects that row into the primary store with the rating applied instead of mutating `~/.plur/packs/<dir>/engrams.yaml`.
