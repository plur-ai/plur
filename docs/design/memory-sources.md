# Memory sources — design for review

*Status: draft for the owner's review and fine-tuning. Kept separate from the extensions spec
(`extensions-v1.md`) on the owner's decision of 2026-12-05. Sources plug in as an extension kind
(extensions spec L10), but this design has its own review.*

## Why

Core is an index that points into memory. It is not the store that holds the content. A connector
that copies documents, mail or tickets into engrams turns the index into the store. A memory
source lets core hold a pointer while the content stays where it lives.

## What is already settled

Settled in the contradiction epic (#661) and on the roadmap. Not yet in code: nothing under
`packages/*/src` defines a source.

- **Everything external is a memory source.**
- **Projection.** Each source declares what it projects:
  - `episodic`: events, sessions, messages;
  - `semantic`: statements, facts, rules.
- **Capability tier.** Each source has one of three tiers, and each tier includes the one before:
  1. `project`: list records as pointers (`id`, `ref`, short statement, content hash). Core
     indexes them.
  2. `audit`: core's single contradiction judge compares records with engrams. A contradiction
     becomes a tension with a pointer side (typed-ref tensions, Stage B, #663).
  3. `resolve`: fetch a record's content on demand.

  The harness in use gets full capability. Foreign memory products are capped at `audit`.
- **No two-way sync.** Resolutions are proposed, never written into the source.
- **Done when:** a second source is added by registering an extension, with no change to core.

## Open questions for review

1. **The pointer record's shape.** Which fields core stores, and how big the statement may be
   before it counts as content.
2. **Freshness.** How core notices that a record changed or disappeared: by content hash, on
   `project` runs, or on `resolve`.
3. **Ranking.** Whether pointers take part in recall and inject next to engrams, or only through
   `beforeServe` `include`.
4. **Privacy.** A pointer can itself reveal something, such as a subject line or a file name:
   - folder rules;
   - remote-only folders;
   - which scopes a source may write pointers into.
5. **Permissions.** Which capability tier a user grants at approval (extensions spec L13).
6. **The first source.** The harness's own memory (#661, Stage C #664, and the hermes audit
   #1143), and how its Stage C alignment loop maps onto `audit` and `resolve`.
7. **Episodes.** Whether `episodic` sources share the episode seam planned in #1914.

## Related issues

- #254: multimodal memories, as just another source.
- #661 to #665: the contradiction epic.
- #1143: the hermes audit.
- #1914: the episode seam.
