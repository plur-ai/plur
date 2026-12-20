# The Open Engram Standard

**Version:** 2.1 (additive minor; draft)
**Status:** Working Draft
**Date:** 2026-12-20
**Editors:** PLUR.ai (plur-ai)
**License:** This specification is licensed under CC-BY-4.0. Reference code is Apache-2.0.
**Companion profiles:** [Recording where an engram came from](./ENGRAM-PROVENANCE-PROFILE.md)
— profiles §9. A profile refines one part of this document; it never replaces it,
and this document remains authoritative wherever the two overlap.

Revision history is §10.5.

> An **engram** is a small, self-describing, portable assertion of learned
> knowledge for AI agents. The Open Engram Standard defines the engram object,
> the pack format that bundles engrams for sharing, the `.plur` capsule that
> seals a pack into a single integrity-checked file, and the trust model that
> lets a third party verify what they received. This document is written so that
> an independent implementer can read and write conformant engrams, packs, and
> capsules in any language, without reading the reference TypeScript.

---

## Conformance terminology

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**,
**SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** in this
document are to be interpreted as described in [RFC 2119] / [RFC 8174].

Every normative section carries a maturity label:

| Label | Meaning |
|---|---|
| **STABLE** | Implemented in the reference and frozen for v1. Implementers MUST follow it to be conformant. Breaking changes require a major version. |
| **RESERVED** | Wire space, flags, or fields are allocated and validated, but the *behavior* is not yet specified. Implementers MUST preserve the reserved space (e.g. round-trip the bytes/fields) but MUST NOT assign their own meaning to it. |
| **PROPOSED** | A planned extension or profile. Non-normative for v1. Provided so the design space is documented and the fundable remainder is explicit. Implementers MAY ignore it. |
| **SPECIFIED** | Normative and frozen for v1, but **not yet fully implemented in the reference**. Implementers MUST follow it to be conformant, exactly as for STABLE. The distinction exists because "implemented in the reference" and "binding on implementers" are different claims, and a document that conflates them cannot describe a rule written before its own implementation catches up. Where the reference falls short, this document says so and names the tracking issue. |

The maturity label of a whole section applies to everything in it unless an
inner item is labelled otherwise.

---

## 1. Scope and intent — STABLE

### 1.1 What this standard covers

1. **The Engram object** (§4) — the field set, types, value ranges, and
   invariants of a single unit of knowledge, and how one may change over time
   (§4.7.1).
2. **The ID grammar** (§3) — how engram identifiers are formed and what their
   prefixes mean.
3. **The Pack format and lifecycle** (§5) — the on-disk directory layout
   (`SKILL.md` + `engrams.yaml` + `INTEGRITY`), the manifest fields, and what a
   consumer does when it installs, updates or removes one (§5.6–§5.8).
4. **The `.plur` capsule** (§6) — the binary single-file envelope: header,
   format version, flags, payload, checksum.
5. **The integrity model** (§6, §8) — how a receiver verifies that a pack or
   capsule is intact.
6. **The signing model** (§7) — the *intended* authenticity scheme (Ed25519),
   marked RESERVED.
7. **Provenance binding** (§9) — engram/pack ↔ W3C PROV-O ↔ Swarm anchor,
   specified as a PROPOSED profile.
8. **Versioning and compatibility policy** (§10).

### 1.2 What this standard does not cover

- **Ranking, decay, and injection.** How an implementation scores, decays, or
  selects engrams for a context window is an *implementation* concern, not an
  interchange concern. The `activation`, `usage`, and `feedback_signals` fields
  carry the *state* such algorithms consume, but the algorithms themselves are
  out of scope.
- **Search.** BM25/embedding/RRF retrieval is non-normative.
- **Transport / sync.** Git sync, the REST `/api/v1/engrams` surface, and remote
  stores are implementation choices, not part of the interchange format.
- **Storage engine.** YAML is the canonical, human-readable serialization (§2);
  a conformant implementation MAY use any internal store (SQLite, a database, a
  remote service) as long as it can import and export canonical YAML losslessly.

### 1.3 Design goals

- **Implementable from this document alone**, in any language.
- **Human-readable canonical form** — an engram store is a YAML file a person
  can open, diff in git, and hand to a teammate.
- **Forward-compatible** — unknown fields are preserved, not dropped (§4.1,
  §10.3), so a new producer and an old consumer interoperate without data loss.
- **Verifiable by a third party** — integrity today (§8), authenticity next (§7).

### 1.4 Relationship to the reference implementation

The normative source of truth for v1 is the Zod schema in `@plur-ai/core`:

| Artifact | Reference file |
|---|---|
| Engram object | `packages/core/src/schemas/engram.ts` |
| Pack manifest | `packages/core/src/schemas/pack.ts` |
| Capsule header & preamble | `packages/core/src/schemas/capsule.ts` |
| Capsule reader/writer | `packages/core/src/capsule.ts` |
| Pack hashing / integrity | `packages/core/src/packs.ts`, `packages/core/src/trust.ts` |
| Meta-engram extension | `packages/core/src/schemas/meta-engram.ts` |

The canonical machine-readable schemas accompanying this document are
`engram.schema.json` and `pack-manifest.schema.json` (JSON Schema Draft
2020-12). Where this prose and the JSON Schema disagree, the JSON Schema is
authoritative for *shape*; this prose is authoritative for *semantics*.

---

## 2. Serialization and data model — STABLE

### 2.1 Canonical serialization

The canonical on-disk serialization of engrams is **YAML 1.2**, UTF-8 encoded.
An engram store is a YAML document with a top-level `engrams:` key holding a
sequence of engram objects:

```yaml
engrams:
  - id: ENG-2026-05-06-001
    statement: "toEqual() in Vitest is strict — use toMatchObject() for partial matching"
    type: behavioral
    status: active
    scope: project:my-app
    domain: dev/testing
```

JSON is a permitted equivalent transport (the YAML above maps 1:1 to JSON; the
accompanying JSON Schemas validate either after parsing). YAML is RECOMMENDED on
disk because it is the human-editable form the ecosystem expects.

### 2.2 Value types

- **Strings** are UTF-8.
- **Timestamps** are strings. Two forms appear in v1:
  - *Date* form `YYYY-MM-DD` (e.g. `activation.last_accessed`).
  - *Instant* form, an ISO 8601 / RFC 3339 timestamp with offset
    (e.g. `2026-05-06T08:30:00Z`).
  This standard does NOT impose a single timestamp type on every field, because
  the reference does not; an implementer MUST accept both forms wherever a
  timestamp string is specified, and SHOULD emit RFC 3339 instants for new
  timestamps it creates. A future minor version MAY tighten this to RFC 3339
  everywhere (§10.2).
- **Numbers** are JSON numbers. Fields documented as integer MUST be whole
  numbers; fields documented with a `[min, max]` range MUST fall within it
  inclusive.

### 2.3 Defaults

Many fields carry defaults (see §4 and the JSON Schema `default` keywords). A
producer MAY omit a field with a default; a consumer MUST treat an absent field
as if it held its default. Defaults are part of the contract: an importer that
materializes defaults and a producer that omits them MUST round-trip to the same
logical engram.

---

## 3. Identifier grammar — STABLE

### 3.1 Grammar

Every engram has an `id` matching:

```
id          = class "-" body
class       = "ENG" / "ABS" / "META"
body        = 1*( ALPHA / DIGIT / "-" )
```

As a regular expression (the reference validator):

```
^(ENG|ABS|META)-[A-Za-z0-9-]+$
```

### 3.2 Class prefixes

| Prefix | Class | Meaning |
|---|---|---|
| `ENG` | Engram | A concrete, learned assertion. The common case. |
| `ABS` | Abstraction | A generalization that concrete engrams instantiate (referenced by an engram's `abstract` field). |
| `META` | Meta-engram | A cross-domain structural pattern induced from ≥2 engrams (see §11 and `meta-engram.ts`). |

### 3.3 Canonical concrete form

While the grammar permits any `[A-Za-z0-9-]+` body, the RECOMMENDED canonical
form for a freshly minted concrete engram is date-sequenced with full ISO-8601
date separators — the SAME form whether the id is minted locally or assigned
by a server (plur-ai/plur#771):

```
ENG-YYYY-MM-DD-NNN
```

- `YYYY-MM-DD` ISO-8601 calendar date (UTC at mint time), `NNN` a zero-padded
  per-day sequence number starting at `001`.
- Example: `ENG-2026-05-06-003`.

#### 3.3.1 Legacy compact form

Reference releases before the #771 convergence minted *local* ids with a
compact date while servers assigned the full-date form above, producing two
shapes for the same logical scheme:

```
ENG-YYYY-MMDD-NNN                 e.g.  ENG-2026-0506-003   (legacy, local)
```

Compact ids remain VALID forever — they match the §3.1 grammar, existing
stores containing them need NO migration, and consumers MUST accept both the
full-date and compact forms wherever a date-sequenced id is parsed (e.g. the
reference's `engramDate()` treats the day separator as optional).
Implementations MUST NOT mint new compact ids.

#### 3.3.2 Pack form

Engrams shipped in curated packs use a dateless, human-assigned form:

```
ENG-PACK-{NAME}-NNN               e.g.  ENG-PACK-EM-006
```

where `{NAME}` is a short uppercase abbreviation of the pack name. This is an
INTENTIONAL exemption from the date-sequenced scheme: pack content is
versioned by the pack manifest, not by mint date, and ids must stay stable
across pack releases so installs and upgrades can be diffed. Pack ids match
the §3.1 grammar. The `ABS-` and `META-` class prefixes (§3.2) combine with
every form in this section the same way (e.g. `ABS-PACK-EM-001`,
`META-2026-05-06-001`).

### 3.4 Store-namespaced form

When engrams from multiple stores are merged, an implementation MAY namespace an
ID with a short store **PREFIX** to avoid collisions. The prefix is inserted
directly after the class prefix; the rest of the id — whichever §3.3 form the
source store minted — is preserved verbatim:

```
ENG-{PREFIX}-YYYY-MM-DD-NNN       e.g.  ENG-GPL-2026-07-30-032
ENG-{PREFIX}-YYYY-MMDD-NNN        e.g.  ENG-DF-2026-0401-001   (legacy source id)
```

`PREFIX` is a SHORT uppercase token derived from the source scope. Since
0.21.1 the reference derives eleven letters via `storePrefix()`: three readable
letters (`group:plur/eng` → `GPL`) followed by eight letters of a SHA-256 digest
of the whole scope (`group:plur/eng` → `GPLTBNXSCAW`). Releases up to 0.21.0
used the three letters alone, which every team scope of one org shared, so two
stores' engrams could carry one namespaced id; the reference still READS that
form (`legacyStorePrefix()`), but only for a dated id, and only where exactly
one store holds the row. It detects namespaced ids with
`^(ENG|ABS|META)-[A-Z]{2,11}-` followed by the four-digit year. An
implementation SHOULD derive a prefix that differs for different scopes, and
SHOULD NOT act on a namespaced id that two configured stores of different scope
could both claim. The namespaced form still matches the
grammar in §3.1. Implementations MUST treat the namespaced and bare forms as
referring to *different* logical engrams once namespacing has been applied
(the prefix is part of the identity in a merged view). Pack producers SHOULD
export *bare* IDs.

### 3.5 Uniqueness

Within a single store, `id` MUST be unique. On load, an implementation
encountering a duplicate ID SHOULD keep the first occurrence's ID and regenerate
IDs for the later duplicates (the reference's de-duplication behavior), rather
than fail the whole load.

---

## 4. The Engram object — STABLE (except where noted)

An engram is a map. The fields below are grouped by concern. For each: name,
JSON type, required/optional, range/enum, and semantics. Required fields are
marked **R**; all others are optional and carry the stated default when absent.

### 4.1 Open-world rule

The engram object is **open**: a consumer MUST preserve fields it does not
recognize and round-trip them unchanged. (The reference uses Zod `.passthrough()`
for exactly this reason: hand-added or future fields must not be silently
dropped.) The JSON Schema sets `additionalProperties: true` to encode this.
Conformance does NOT require understanding every field — it requires not
destroying any.

### 4.2 Identity

| Field | Type | R | Range / enum | Semantics |
|---|---|:--:|---|---|
| `id` | string | **R** | grammar §3 | Unique identifier. |
| `version` | integer | | ≥1, default `2` | Schema-shape generation of the object. Current shape is `2`. Distinct from `engram_version`. |
| `status` | string | **R** | `active` \| `dormant` \| `retired` \| `candidate` | Lifecycle state. `candidate` = proposed but not yet promoted; `dormant` = decayed out of active use; `retired` = superseded/forgotten. |
| `consolidated` | boolean | | default `false` | Whether the engram has been through consolidation reprocessing. |
| `type` | string | **R** | `behavioral` \| `terminological` \| `procedural` \| `architectural` | Top-level knowledge class. |
| `scope` | string | **R** | free-form | Hierarchical namespace. Convention: `kind:path`, e.g. `global`, `project:my-app`, `group:plur/test`. |
| `visibility` | string | | `private` \| `public` \| `template`, default `private` | Sharing posture. `private` engrams MUST NOT be exported (§5.4). `template` = shippable skeleton. |
| `created_at` | string | | RFC 3339 instant | Timestamp of first mint. Immutable. |
| `updated_at` | string | | RFC 3339 instant | Timestamp of the last mutation to content or lifecycle. |

Both timestamps are OPTIONAL and deliberately **not** defaulted. An
implementation MUST NOT synthesise `created_at` at load time for an engram that
lacks it: a default stamps the load date onto every legacy record and destroys
the provenance the field exists to carry. Absent means genuinely unknown.

`updated_at` tracks mutation of the engram's *content or lifecycle* — statement,
scope, commitment, relations, retirement. It MUST NOT be moved by reads, decay,
injection, or feedback; those change `activation` and `usage`, which are
separate state carrying their own timestamps. An implementation that bumps
`updated_at` on read makes it indistinguishable from `activation.last_accessed`
and useless for provenance.

> **Added 2026-09-07.** Before this the object had no canonical creation time.
> `sources[].stored_at` records a timestamp per write but is optional: a real
> 5,477-engram store carried one on 2,765 of them, and `temporal.learned_at` on
> 12. Consumers were left parsing the mint date out of the identifier — which is
> date-only, is absent for any id not in the canonical form of §3.3, and is
> wrong for a migrated or store-namespaced engram.

### 4.3 Content

| Field | Type | R | Range / enum | Semantics |
|---|---|:--:|---|---|
| `statement` | string | **R** | minLength 1 | The assertion. The load-bearing text. |
| `rationale` | string | | | Why it is true / why it matters. |
| `contraindications` | string[] | | | Conditions under which the statement does NOT apply. |

### 4.4 Lineage

| Field | Type | R | Range / enum | Semantics |
|---|---|:--:|---|---|
| `source` | string | | | Free-text origin (session, document). |
| `source_patterns` | string[] | | | Pattern IDs that contributed. |
| `derivation_count` | integer | | ≥0, default `1` | Number of derivation steps. |
| `pack` | string \| null | | default `null` | Owning pack name, or null. A consumer satisfying §5.6.2 by writing this SHOULD do so; absence does NOT mean an engram is not from a pack. |
| `abstract` | string \| null | | default `null` | ID of an `ABS-` abstraction this instantiates. |
| `derived_from` | string \| null | | default `null` | ID of the parent engram. |

### 4.5 Classification

| Field | Type | R | Range / enum | Semantics |
|---|---|:--:|---|---|
| `knowledge_type` | object | | see below | `{ memory_class, cognitive_level }`. |
| `domain` | string | | | Dotted/slashed domain path, e.g. `dev/testing`, `plur.session`. |
| `tags` | string[] | | default `[]` | Free-form matching tags. |

`knowledge_type.memory_class` ∈ {`semantic`, `episodic`, `procedural`,
`metacognitive`}. `knowledge_type.cognitive_level` ∈ Bloom's taxonomy
{`remember`, `understand`, `apply`, `analyze`, `evaluate`, `create`}. Both
required when `knowledge_type` is present.

### 4.6 Activation (ACT-R) — drives decay & ranking state

| Field | Type | R | Range | Semantics |
|---|---|:--:|---|---|
| `activation.retrieval_strength` | number | **R*** | `[0,1]` | Current retrievability. |
| `activation.storage_strength` | number | **R*** | `[0,1]` | Long-term storage strength. |
| `activation.frequency` | integer | **R*** | ≥0 | Access count. |
| `activation.last_accessed` | string | **R*** | date/instant | Last access time. |

(**R\*** = required *if the `activation` object is present*. The whole
`activation` object is optional at the engram level and defaults to
`{retrieval_strength:0.7, storage_strength:1.0, frequency:0, last_accessed:<today>}`.)

### 4.7 Relations & grounding

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `relations` | object | `broader`/`narrower`/`related`/`conflicts`, each string[] default `[]` | Typed graph edges to other engram IDs. |
| `associations` | object[] | each: `target_type` (`engram`\|`document`), `target` string, `strength` `[0,0.95]`, `type` (`semantic`\|`temporal`\|`causal`\|`co_accessed`), `updated_at?` | Weighted edges. Note `strength` caps at **0.95**, not 1.0. |
| `knowledge_anchors` | object[] | each: `path` (R), `relevance` (`primary`\|`supporting`\|`example`, default `supporting`), `snippet?` (≤200 chars), `snippet_extracted_at?` | Links to grounding documents. |
| `dual_coding` | object | `{ example?, analogy? }` — **at least one required** | Verbal + analogical encoding. Invariant: `example OR analogy` MUST be present if the object is present. |

`relations.supersedes` and `relations.superseded_by` are specified in §4.7.1,
which governs when they are used at all.

#### 4.7.1 Changing an engram — SPECIFIED

An engram can change in two ways, and this standard previously defined both
without ever saying which applies when:

- **In place.** The engram keeps its `id`, its content changes, and
  `engram_version` (§4.12) increments.
- **By supersession.** A new engram is created with a new `id`, carrying
  `relations.supersedes` naming the old one, and the old one is retired.

The choice is not stylistic. **An in-place edit destroys the previous
statement** — afterwards nothing anywhere holds what the engram used to say.
A supersession keeps both and links them. So the choice decides whether these
are answerable at all:

- what did this engram say when somebody acted on it last week
- was it corrected, or has it always said this
- somebody relied on the earlier claim — do they need telling

##### What this section governs

**A live store — engrams a producer holds and edits.** It does not govern a pack,
where an engram `id` means something different: §3.3.2 gives packs a dateless id
form precisely so ids stay stable across releases, which makes a pack id a
**name for a slot** rather than the identity of one claim. §5.7.2 says how a
consumer compares two releases, and the two rules are complementary rather than
in tension — see the note at the end of §5.7.2.

##### The rule

**An edit to `statement` that moves `content_hash` MUST be a supersession.
Anything else is in place.**

`content_hash` is `sha256` over the normalized `statement` (§4.3). Normalization
(version 3) composes the text (Unicode NFC), lowercases, strips punctuation and
collapses whitespace, so the hash is already invariant under capitalisation,
punctuation and spacing — the changes that genuinely alter nothing. It keeps the
marks that change what a statement says: comparisons (`<`, `>`, `=`, `≠`, `≤`,
`≥`, with `!=`, `<=` and `>=` as their ASCII spellings), `%`, a plus or a minus
attached to a number, a plus attached to a word (`C++`), and `.`, `:`, `/` and
`-` between digits. Arrows, list and quote marks and the separators of an ISO
date are punctuation. "roll back if error rate > 1%" and "… < 1%" therefore have
different hashes. Version 2 gave them one, and a stored hash carries no version,
so a match on `content_hash` alone MUST be confirmed on the statements.

`content_hash` MUST NOT be used as what an approval is bound to, or as a leaf of
an integrity tree: it covers the statement only, up to normalization.

`content_hash` is the right authority for the question this section asks, because
the producer computing `content_hash` is the party being asked. `content_hash` is
**not** an integrity check against a party who does not want a change seen — see
§4.12.1 before relying on `content_hash` for anything other than the test above.

| Change | How | Why |
|---|---|---|
| Capitalisation, punctuation, whitespace in `statement` | **In place.** | The hash does not move. Nothing a reader could have relied on has changed. |
| `rationale`, `tags`, `domain`, `summary`, `dual_coding`, `knowledge_anchors` | **In place.** `engram_version` increments. | Context around the claim, not the claim. |
| `scope`, `visibility`, `pinned`, `commitment` | **In place.** | How the engram is treated, not what it asserts. |
| `activation`, `feedback_signals`, `usage` | **In place**, and does **not** increment `engram_version`. | Derived state, rewritten on every read. |
| **Any change that moves `content_hash`** | **A new engram superseding the old — MUST.** | The previous statement would otherwise be destroyed. |

An earlier draft of this section made the test *whether the meaning changed*. That
was wrong, and this is the correction. Meaning-change is a judgement, it is
frequently subjective, and three implementations applying it independently will
disagree — which defeats the purpose of specifying it at all. `content_hash` is
mechanical, already computed on every write, and needs no interpretation.

**"An edit that moves the hash" — not "a hash that moved".** The normalization
itself is versioned, and the reference is on its third version. When a
normalizer changes, every stored hash in every store moves at once, with nobody
having edited anything. **Renormalizing or backfilling hashes is not an edit and
MUST NOT mint supersessions.** Read literally, the alternative would turn a
maintenance migration into thousands of spurious corrections.

**One blind spot, stated rather than discovered.** A statement that normalizes to
the empty string — all punctuation, all emoji — hashes to the same value as every
other such statement. Editing one into another does not move the hash, so this
rule calls it an in-place edit. The same is true of a change confined to
punctuation: `"…is idempotent."` becoming `"…is idempotent?"` keeps its hash and
is therefore in place, even though a reader might take the second to be asking
rather than asserting. Both follow from choosing a mechanical test, and they are
the price of not asking implementations to judge meaning.

The cost is accepted deliberately: **fixing a genuine typo mints a new engram**,
because "teh" and "the" hash differently. That is a small amount of churn in
exchange for a rule with no judgement in it, and the retired engram is filtered
from recall by its status. An implementation MAY retain the previous statement in
its own history as well; doing so does **not** exempt it from this rule, because
history is the implementation's to prune and the engram is not.

A producer MUST NOT rewrite a `statement` in place in a way that moves its
`content_hash`. That is precisely the operation which leaves nothing holding
what the engram used to say.

##### What each path MUST record

**In place:** `engram_version` incremented (except for derived state), and a
history event recording that the engram changed.

**By supersession:** `relations.supersedes` on the new engram naming the old, the
old engram retired rather than deleted, and — where the producer records reasons
at all — why. A producer SHOULD write `relations.superseded_by` on the old engram
as the reverse edge; a consumer MUST NOT rely on it being present, since it can
only be written where the old engram is reachable (see the provenance profile
§6.1).

##### Why this is a MUST rather than a recommendation

Because the alternative is unrecoverable. Every other under-specified choice in
this document produces something a later implementation can repair — a missing
field can be backfilled, a wrong mapping can be remapped. A statement overwritten
in place is gone, and no amount of later specification brings it back.

##### What this does not do

It does not judge significance, and deliberately so. A one-character correction
and a reversal of the claim are treated identically, because both move the hash
and the rule has no opinion beyond that.

The consequence is worth stating outright: `relations.supersedes` means *"this
replaced that"*, not *"this contradicts that"*. A reader MUST NOT infer from a
supersession chain that a claim changed substantively — only that the statement
did. Where an implementation wants to distinguish the two, that is a reason
recorded on the supersession by whoever made the change, and never something a
consumer may compute for itself.

##### Where the reference does not comply

The reference's deduplication path rewrites statements in place, and it is the
commonest way an engram changes:

| Path | What it does | Reference |
|---|---|---|
| dedup `UPDATE` | Replaces the target's `statement` outright with the incoming one and increments `engram_version`. The previous statement is retained **only in the history log**, as `old_statement` on the `engram_updated` event — not on any engram. | `packages/core/src/learn-async.ts:235-250` |
| dedup `MERGE` | Concatenates the incoming statement onto the target's, recording the incoming statement in the same history event. The seam is therefore computable rather than guessed, but again only from the log. | `packages/core/src/learn-async.ts:270-276` |

Both change what the engram asserts, and both are exactly the case §4.7.1 makes
a supersession. Neither writes `relations.supersedes`, so a reader who acted on
the earlier claim has no record on the engram that it changed.

The history retention above does not exempt either path, for the reason this
section already gives: the log is the implementation's to prune and store-local,
while the engram is neither. It does mean the earlier statement is recoverable
today by somebody who reads the log, which is a materially better position than
losing it — worth stating precisely, since an implementer building from this
document would otherwise carry a wrong fact about the reference.

This is the most consequential gap in the section, because deduplication is not
an edge case — it is what happens every time a user re-states something the store
already holds in different words. Tracked in plur-ai/plur#1041 *editing an
engram: the spec has two mechanisms and no rule for choosing between them*.

### 4.8 Provenance — STABLE (origin/chain/license); `signature` RESERVED

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `provenance.origin` | string (R within object) | | Where this engram came from. |
| `provenance.chain` | string[] | default `[]` | Derivation/transfer chain. |
| `provenance.signature` | string \| null | default `null` | **RESERVED.** Detached signature over the engram. Algorithm and canonicalization are NOT specified in v1 (§7). Producers MUST write `null`; consumers MUST round-trip whatever value is present without ascribing trust to it. |
| `provenance.license` | string | default `cc-by-sa-4.0` | License of this engram's content. |

**Who is answerable, and what kind of claim it is — PROPOSED (#961, #963)**

Both fields are optional. A producer that does not know a value MUST omit it
rather than guess. A record with no agent is valid; a record with a guessed agent
is worse than one with none.

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `attribution` | object | all sub-fields optional | Who is answerable for this engram. `asserted_by` (address of who or what asserted it), `runtime` (`name`, `version?` of the calling app or agent runtime; omitted when unknown — records written by 0.23.1 and earlier may hold the writing software here, see the profile), `model` (`name`, `prompt_id?`, `prompt_version?`, `prompt_sha256?` — prompt text is never stored), `tool` (`name`, `version?` of the tool that wrote it, such as the memory engine itself, an extractor or an importer), `on_behalf_of` (the party the runtime acted for). |
| `readers` | object | `mode`: `author`, `named` or `scope` | Who may read the engram inside its scope: its author (`attribution.asserted_by`), the `principals` and `roles` it names, or everyone in the scope. Absent means everyone in the scope. An implementation that serves engrams to more than one party MUST NOT serve an engram to a party outside its readers, nor one whose `readers` it cannot interpret. It is a filter, not access control: whoever can read the store file reads everything. Unrelated to `visibility`, which says whether the engram may be shared. |
| `claim_class` | string | `observed`, `documented`, `structural`, `asserted`, `inferred`, `revised` | What kind of claim this is. Distinguishes a statement a person made from one a model inferred and one a pattern scraped — today those are stored identically. |

`attribution.asserted_by` holds an address and deliberately does not fix its form.
A local name, a Decentralized Identifier and an identifier for a running process
are all acceptable. When no identity is configured, producers SHOULD write the
well-known value `unidentified` rather than omitting the field: absence cannot be
told apart from a record written before identity was captured at all, and the
marker distinguishes the two.

Producers MUST NOT derive an identity from the operating system account. That
would write a personal name by default, without anyone choosing to share it.

Full treatment in [the provenance profile](./ENGRAM-PROVENANCE-PROFILE.md).

### 4.9 Feedback & usage state

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `feedback_signals` | object | `{positive,negative,neutral}` integers, default `0` | Relevance counters. |
| `usage` | object | `{injections,hits,misses}` integers, `last_hit_at?` | Hit/miss tracking (Softmax-Engram-inspired). |

### 4.10 Structured extraction & temporal

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `entities` | object[] | each: `name` (R), `type` ∈ {person, organization, technology, concept, project, tool, place, event, standard, other} (R), `uri?` (URI) | Typed entity refs for graph queries. |
| `temporal` | object | `learned_at` (R), `valid_from?`, `valid_until?`, `ingested_at?` | Bi-temporal validity window. |
| `episodic` | object | `emotional_weight` `[1,10]` int default 5, `confidence` `[1,10]` int default 5, `trigger_context?`, `journal_ref?` | Episodic context. |
| `structured_data` | object | arbitrary key→value | Domain-specific extension bag. Core keys `body`, `kind`, `outcome` are validated; custom JSON keys are preserved within bounded size/depth; `_`-prefixed and reserved PLUR bookkeeping keys (`pin_request`, `enrichment`) are rejected on caller writes. |
| `verticals` | object | map of `^[a-z][a-z0-9_-]{1,31}$` → object | Namespaced domain-vertical extension bags (e.g. `verticals.trading`, `verticals.healthcare`). Core preserves namespaces opaquely across storage, packs, hooks, and wire transport (bounded ≤ 8 KB and depth ≤ 16 per namespace). |
| `epistemic` | object | `{status, failure_cause?, evidence_refs?, contradictory_refs?}` | Explicit epistemic standing (`untested`, `inconclusive`, `confirmed`, `falsified`) orthogonal to lifecycle `status` and `commitment`. Falsified and inconclusive engrams remain `status: active` so negative knowledge stays recallable and surfaces with explicit markers. |
| `reconsider_when` | string[] | optional array of trigger conditions | Conditions under which a claim or falsified experiment should be re-evaluated (e.g. "when context window exceeds 1M tokens"). |
| `polarity` | string \| null | `do` \| `dont` \| null, default `null` | Directive vs prohibition classification. |

#### 4.10.1 Convention: ETL extraction provenance (`structured_data.extraction`)

ETL extractors (e.g. the enterprise ETL CLI, enterprise#409) SHOULD carry
classifier-time provenance in `structured_data.extraction` (plur#463):

| Key | Type | Range | Semantics |
|---|---|---|---|
| `extraction.confidence` | number? | `[0,1]` | Classifier confidence at extraction time, frozen at write. |
| `extraction.source_commit` | string? | git SHA | Source repository commit at extraction time (reproducibility). |
| `extraction.extractor_version` | string? | semver | Version of the extracting tool (schema-migration handle). Complementary to the pack-level capsule `producer` field (plur#61), which carries tool+version at the envelope level. |

This is a **convention**, not a schema field: `structured_data` is already an
arbitrary extension bag, so no engram-schema change is involved. Reference
validation lives in `@plur-ai/core` as `ExtractionProvenanceSchema` /
`getExtractionProvenance(engram)` (returns `null` when absent or malformed;
unknown keys inside `extraction` are preserved for forward compatibility).
Promote to a first-class optional sub-object only when a consumer needs to
query/filter on it.

**Three distinct `confidence` semantics — implementers MUST NOT conflate them:**

1. `structured_data.extraction.confidence` — `[0,1]` **classifier** score,
   frozen at extraction time; never updated after write.
2. `computeConfidence()` — `[0,1]` score **derived from `feedback_signals`** at
   read time (+ consolidation bonus); changes as feedback accumulates.
3. `episodic.confidence` — `[1,10]` integer **subjective certainty** of an
   episodic memory (§4.10, DIP-0019).

Seeding one from another (e.g. initializing feedback-derived scores from
extraction confidence) corrupts the feedback loop.

### 4.11 Exchange metadata — PROPOSED

| Field | Type | Range | Semantics |
|---|---|---|---|
| `exchange.fitness_score` | number | `[0,1]` | Marketplace fitness. |
| `exchange.environmental_diversity` | integer | default 0 | Distinct environments adopting it. |
| `exchange.adoption_count` | integer | default 0 | Times adopted. |
| `exchange.contradiction_rate` | number | `[0,1]` default 0 | Observed contradiction rate. |

This block is **PROPOSED**: it is validated and round-tripped today, but its
semantics are expected to evolve with the exchange protocol. Implementers MAY
ignore the values.

### 4.12 Intelligence & evolution state

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `content_hash` | string | | SHA-256 of the normalized `statement` (§4.7.1). Used for deduplication, and as the test for whether an edit changed the claim. **Not an integrity check** — see §4.12.1. |
| `commitment` | string | `exploring` \| `leaning` \| `decided` \| `locked` \| `draft` | Epistemic commitment level. `draft` marks the engram as pending human approval. A conforming implementation MUST NOT deliver a `draft` engram into an agent's context automatically; it MAY return one in response to an explicit retrieval, since reviewing an engram requires reading it. Feedback MUST NOT advance `draft` — relevance is not approval. |
| `locked_at` | string | | When commitment became `locked`. |
| `locked_reason` | string | | Why locked. |
| `write_count` | integer | ≥0, default 1 | Same-scope re-learn count. Engram retires only at 0. Renamed from `reference_count` (#866); implementations MUST backfill on first parse. |
| `injection_count` | integer | ≥0, default 0 | Number of times this engram was selected into a session's injection context. Distinct from `activation.frequency` (recall events). High injection_count + low positive feedback_signals is an efficacy-failure signal (#865, #866). |
| `sources` | object[] | each: `scope` (R), `session_id?` (string\|null), `stored_at` (R, instant) | One entry per write attempt. |
| `recurrence_count` | integer | ≥0, default 0 | Different-scope re-learn count (universality evidence). |
| `engram_version` | integer | ≥1, default 1 | Content-evolution version. Incremented on an **in-place** edit (§4.7.1); NOT incremented by changes to derived state (`activation`, `feedback_signals`, `usage`); and never used for a change that moves `content_hash` — that is a supersession, which mints a new engram whose counter starts at 1. |
| `previous_version_ref` | object | `{event_id, changed_at}` | Pointer to prior content version. |
| `episode_ids` | string[] | default `[]` | Source episode IDs. |
| `summary` | string | ≤80 chars | Injection-friendly short form. |
| `pinned` | boolean | | Always-load flag; bypasses keyword gating. Tier is controlled by `pinned_tier`. Use sparingly. |
| `pinned_tier` | `"hard"` \| `"soft"` | default `"soft"` | Tier within the pinned budget; meaningful only with `pinned: true` and cleared on unpin. `"hard"`: a sub-cap inside the pinned quota (`injection.pinned_hard_ratio` of it, default 0.5), filled first within each origin; a write that would grow the hard tier past its cap is rejected, and any hard-tier engram that does not fit at injection is reported. `"soft"`: gets what the hard tier leaves of the pinned share. Pins never outrank the origin order (primary store, then stores/remote, then packs). |
| `pinned_priority` | integer | 1–100, default 50 | Soft-tier priority. Higher is selected first within an origin; ties fall back to relevance score. Ignored for `pinned_tier="hard"`. Cleared on unpin. |
| `measured_under` | object | `model?`, `source_type?`, `hardware?`, `dataset?`, `date?` (ISO date) | Measurement conditions for numeric/benchmark engrams — which model, environment type, hardware tier, dataset, and date the value was recorded under. Allows tension-aware retrieval to treat differently-measured values as refinements rather than contradictions (#869). |

#### 4.12.1 `content_hash` detects corruption, not tampering

`content_hash` is stored in the same file as the `statement` `content_hash`
covers. Anybody able to edit the statement is able to recompute `content_hash`
in the same write, and the recomputed value verifies.

So `content_hash` answers *"has the statement changed since the hash was last
computed"*, which detects a truncated write, a partial sync or a corrupted file.
`content_hash` does **not** answer *"has anybody altered this engram"*, and an
implementation MUST NOT present a `content_hash` match as evidence that an
engram is unmodified.

The distinction is easy to lose because §4.7.1 makes `content_hash` the
authority on whether an edit changed a claim. `content_hash` is a reliable
authority there — the producer computing `content_hash` is the party being asked
— and unreliable as a defence against a party who does not want the change seen.

Detecting tampering requires a value the editing party cannot rewrite in the
same operation. §5.5's pack integrity value is one, because a recipient compares
the recipient's own recomputation against a value fixed before the pack was sent.
An external anchor is another. Neither is `content_hash`, and §7 (signing) —
which would give an engram one — is RESERVED.

---

### 4.13 Required-field summary

A minimally conformant engram is exactly:

```yaml
id: ENG-2026-05-06-001         # §3 grammar
statement: "…"                # non-empty
type: behavioral              # enum §4.2
status: active                # enum §4.2
scope: project:my-app         # free-form §4.2
```

All five of `id`, `statement`, `type`, `status`, `scope` are REQUIRED. Every
other field is optional with the default given above.

> **Note on `created_at` / `updated_at`.** Both are first-class OPTIONAL fields
> as of 2026-09-07; see the §4.2 rows and the normative paragraph there. This
> note previously said `created_at` was *not* a validated field and directed
> implementers to `temporal.learned_at` instead — that text predates the change
> and contradicted it 180 lines later in the same document.
>
> `temporal.learned_at` and `sources[].stored_at` remain valid and are not
> deprecated, but neither is a substitute: on a real 5,477-engram store
> `stored_at` was present on 2,765 records and `learned_at` on 12, so a consumer
> relying on either sees most of the corpus as undated. Neither is defaulted,
> and an absent `created_at` still means genuinely unknown rather than "the day
> you loaded it".

### 4.14 Key invariants (normative)

1. `id` matches §3.1. **MUST.**
2. `statement` length ≥ 1. **MUST.**
3. `status`, `type`, `visibility`, `polarity`, all enum-typed sub-fields hold
   only their listed values. **MUST.**
4. Numeric ranges hold inclusively: `activation.*` in `[0,1]`,
   `association.strength` in `[0,0.95]`, `episodic.*` in `[1,10]`, etc. **MUST.**
5. If `dual_coding` is present, at least one of `example`/`analogy` is present.
   **MUST.**
6. Unknown fields are preserved on round-trip. **MUST.**
7. `private`-visibility engrams are excluded from pack export. **MUST** (§5.4).

---

## 5. The Pack format — STABLE

A **pack** is a portable, named, versioned bundle of engrams plus a manifest and
an integrity file.

### 5.1 Directory layout

```
<pack-name>/
├── SKILL.md          (REQUIRED — manifest as YAML frontmatter)
├── engrams.yaml      (the engrams, top-level `engrams:` sequence)
├── INTEGRITY         (pack content hash; see §5.5)
└── provenance/       (OPTIONAL — PROV records; see the provenance profile §5.3)
```

- A pack **MUST** ship a `SKILL.md`, carrying the manifest as its **YAML
  frontmatter** (delimited by `---` … `---`, with human-readable prose after it).
  The frontmatter MUST be a valid manifest (§5.2) — presence of an empty or
  invalid `SKILL.md` is not conformant.
- A standalone **`manifest.yaml`** is **DEPRECATED**. The reference loader still
  reads a `manifest.yaml`-only pack (emitting a deprecation warning) and
  **auto-upgrades it to `SKILL.md` frontmatter on install**; new packs MUST be
  published with a `SKILL.md`. `manifest.yaml` is covered by the v2 integrity
  value and not by the legacy v1 value (§5.5).
- `engrams.yaml` is a §2.1 store document.
- `INTEGRITY` is OPTIONAL on disk but RECOMMENDED for distribution; the
  authoritative integrity record at install time is the registry entry (§5.5).
- `provenance/` is OPTIONAL. When present it holds W3C PROV records describing
  where the pack and its engrams came from; its layout and contents are
  specified in §5.3 of the [provenance profile](./ENGRAM-PROVENANCE-PROFILE.md).
  These files are **not** covered by the §5.5 integrity hash, which is defined
  over `SKILL.md`, `manifest.yaml` and `engrams.yaml` only (v1: `SKILL.md` ‖
  `engrams.yaml`). A pack SHOULD declare their presence
  via `metadata.provenance` (§5.2) so a reader need not probe for the directory.

### 5.2 Manifest fields

The manifest object (see `pack-manifest.schema.json`):

| Field | Type | R | Range / enum | Semantics |
|---|---|:--:|---|---|
| `name` | string | **R** | | Pack name. Not by itself an install-registry key (§5.6.4). |
| `version` | string | **R** | SemVer recommended | Validated as opaque string, not range-checked. |
| `description` | string | | | Human description. |
| `creator` | string | | | Author/handle. |
| `license` | string | | default `cc-by-sa-4.0` | Pack license. |
| `tags` | string[] | | default `[]` | Discovery tags. |
| `metadata` | object | | see below | Preferred loader-metadata block. |
| `x-datacore` | object | | see below | **LEGACY** loader block, retained for backward compat. |

`metadata`:

| Field | Type | Range / enum | Semantics |
|---|---|---|---|
| `id` | string | | Stable machine id. |
| `injection_policy` | string | `on_match` \| `on_request` \| `always`, default `on_match` | When the loader may inject this pack. |
| `match_terms` | string[] | default `[]` | Keywords gating `on_match`. |
| `domain` | string | | Domain. |
| `engram_count` | number | | Advisory count (loaders count the real file). |
| `provenance` | boolean | default absent | The pack ships PROV records under `provenance/` (§5.1). A **declaration, not evidence**: it is written by the producer and covered by the §5.5 hash, but a reader MUST still verify the directory exists and the records parse before relying on them. Absent means "not declared", which is not the same as "none present". |

`x-datacore` is the same shape **except** `injection_policy` ∈ {`on_match`,
`on_request`} only (no `always`), `id` and `injection_policy` are required, and
`engram_count` is a non-negative integer. New packs SHOULD use `metadata`.

### 5.3 Example manifest (SKILL.md frontmatter)

```markdown
---
name: Effective Memory
version: "1.1.0"
creator: plur-ai
license: MIT
tags: [memory, learning, best-practices]
metadata:
  id: effective-memory
  injection_policy: on_match
  match_terms: [memory, learn, recall, engram, session]
  domain: plur.best-practices
  engram_count: 12
---

# Effective Memory

Prose documentation for humans goes here…
```

### 5.4 Export privacy rule — MUST

When producing a pack from a live store, a producer MUST exclude:

- engrams with `visibility: private`, and
- engrams whose content trips a secret scan (API keys, tokens, passwords).

A producer SHOULD also strip store-local state that is meaningless to a
recipient: cross-reference `relations.related`/`relations.conflicts`,
**`relations.supersedes`/`relations.superseded_by`**, `associations`, local
`knowledge_anchors`, and SHOULD reset `activation` (fresh `retrieval_strength`,
`frequency: 0`) and `feedback_signals` to zero so the recipient builds their own
usage history. (This mirrors the reference `exportPack`.)

Supersession edges are store-local in the same way the other cross-references
are: they name engram ids that mean nothing in the recipient's store, and a stale
edge landing on an id collision would suppress tension detection between
unrelated engrams.

A producer MUST also neutralize fields by which a pack could override the
recipient's own behaviour:

- **`pinned` MUST be removed.** A pinned engram bypasses the relevance gate and
  is injected unconditionally. A pack is an archive from a stranger, and letting
  its author decide what is always in front of the recipient's model is a
  privilege no producer may take.
- **`commitment: locked` MUST be downgraded to `decided`,** and `locked_at` and
  `locked_reason` removed with it. A locked engram resists dedup and correction,
  so shipping one hands the producer a claim the recipient cannot revise.

These two are stated as MUST rather than SHOULD because, unlike the strip list
above, leaving them in place is not merely untidy — it changes whose judgement
governs the recipient's store. A consumer MUST enforce both on import as well
rather than trusting the producer, since a hostile pack will not comply — the
same obligation §5.6.1 step 3 states, with the same keyword. (An earlier
revision said SHOULD here and MUST there. A consumer following this section
would have failed the conformance vectors while believing itself conformant.)

### 5.5 Pack integrity — STABLE

Pack integrity is a **SHA-256** over the pack's hashed parts. There are two
forms. **v2** is current; **v1** is legacy and remains valid to verify.

**v2** (`sha256:v2:`) hashes each part as a name, a byte length and the bytes,
in this fixed order — `SKILL.md`, `manifest.yaml`, `engrams.yaml`:

```
H2 = SHA256( part(SKILL.md) || part(manifest.yaml) || part(engrams.yaml) )

part(n) = ASCII(n) || 0x00 || ASCII(decimal byte length) || 0x00 || bytes(n)   if n exists
        = ASCII(n) || 0x00 || "-" || 0x00                                      if it does not
```

The length is the file's size in bytes, written in decimal ASCII digits with no
sign, padding or leading zeros (`0` for an empty file). Because every part is
named and length-prefixed, and an absent part is spelled differently from an
empty one, the input to SHA-256 can be parsed back unambiguously: two packs with
the same `H2` have byte-identical `SKILL.md`, `manifest.yaml` and `engrams.yaml`
(up to SHA-256 collisions). `H2` is therefore usable as a content-addressable
identifier for those parts.

**v1** (`sha256:`, legacy) is the unframed concatenation:

```
H1 = SHA256( bytes(SKILL.md)  ||  bytes(engrams.yaml) )
```

v1 is **not injective**: bytes moved across the file boundary leave `H1`
unchanged (so, for example, a trailing instruction in `SKILL.md` can move into
`engrams.yaml` and still verify), a missing `SKILL.md` hashes the same as an
empty one, and a deprecated `manifest.yaml` is not covered at all. These were
found by the formal verification of the reference (plur-ai/plur#1228); v2
exists to close them.

- A producer SHOULD record v2. A producer that records v1 is conformant but
  ships a value that cannot detect the edits above.
- The value is recorded as the string `sha256:v2:<64-lowercase-hex>` (v2) or
  `sha256:<64-lowercase-hex>` (v1) — in the `INTEGRITY` file (single line,
  trailing newline) and/or in the consumer's install registry.
- A receiver MUST accept both forms. It verifies by recomputing, over the
  received bytes, **the form the recorded value is in** — `H2` for a
  `sha256:v2:` value, `H1` for a `sha256:` value — and comparing. A mismatch,
  or a recorded value in neither form, MUST be treated as a failed integrity
  check. A receiver MUST NOT treat a v1 match as evidence against the v1
  weaknesses above.
- `SKILL.md` is REQUIRED (§5.1), so a conformant pack always has that part
  present; the absent spelling exists so that a non-conformant pack cannot
  collide with a conformant one.
- A consumer MAY re-baseline, from v1 to v2, the **installed-content value**
  it recorded itself (`integrity_installed`, §5.5.1, §5.6.4). It MUST NOT
  rewrite `integrity_shipped` or a shipped `INTEGRITY` file: those are the
  producer's values and stay verbatim (§5.5.1, §5.6.4). A pack that no longer
  matches its v1 value MUST NOT be re-baselined — re-hashing it would certify
  the change.
- A v1 match does **not** show that a pack is unchanged, because v1 cannot see
  the edits above. So a v2 value derived from a v1 match alone **carries v1's
  trust forward; it does not certify the pack**. It detects changes made after
  the re-baselining and none made before it. A consumer SHOULD instead
  re-verify the installed pack against an independent reference it still holds
  (for example the pack's recorded `source`, put through the same import
  transformations) and re-baseline on a match. A consumer that re-baselines
  without such a check MUST record that the value was carried from v1 and MUST
  NOT present it as a verified v2 value.

> **Implementation note.** The reference computes v2 with `computePackIntegrity`
> and v1 with `computePackHash` (`packs.ts`); `packIntegrityMatches` dispatches on
> the recorded form. Export and install record v2. `migratePackIntegrity`
> (`plur packs migrate-integrity`, a dry run unless `--yes`) re-baselines v1
> registry rows under the rules above: a pack whose recorded `source` is still a
> local pack directory is re-verified against what installing that source
> produces, and is left on v1 if it differs; otherwise the v2 value is recorded
> with `integrity_carried_from: v1`, and `plur packs list` / `plur_packs_list`
> report it as `baseline: carried-from-v1`. The registry's single `integrity`
> field is the installed-content value (§5.9). Hashing is over **raw file bytes**, so
> producers and consumers MUST NOT re-serialize before hashing.

#### 5.5.1 Two hashes, two questions

The rule above is about the **pack integrity value**: the hash of the bytes a
producer shipped, recorded in `INTEGRITY`, and the only value a recipient can
compare against what they received. It answers *"did this arrive as it was sent?"*
and it MUST be computed over the received bytes, unmodified.

A consumer that alters content on import — as §5.4's MUST-neutralize rules
require it to, and as §5.6 permits for sanitisation — then holds something that is
no longer those bytes. The hash of *that* is a second and different value,
answering *"has the installed copy been altered since it was installed?"*

**These MUST NOT be conflated.** An implementation that stores the post-import
hash under the name of the pack integrity value has lost the ability to answer
the first question at all, and a recipient comparing it against the producer's
`INTEGRITY` will see a mismatch that means nothing.

An implementation that neutralizes on import therefore records both, named
distinctly: the shipped value as received, and the installed-content value it
computes itself. §5.1's statement that "the authoritative integrity record at
install time is the registry entry" refers to the second — the record of what is
installed — and does not license overwriting the first.

> **Known divergence in the reference, as of this revision.** `_installPackDir`
> re-serializes `engrams.yaml` after neutralizing `pinned` and `locked`, then
> records the hash of the rewritten file as the registry's `integrity`. So for any
> pack containing a pinned or locked engram, the recorded value is the
> installed-content hash carrying the pack-integrity name, and the shipped value is
> compared at the gate and then discarded. Tracked in plur-ai/plur#1019 *resolve the seven pack contradictions*; the fix
> is to record both.

---

### 5.6 Install — SPECIFIED

§5.1 to §5.5 describe a pack as an artifact. This section describes receiving
one.

A **consumer** is any implementation that takes a pack and makes its engrams
available to a reader. The rules below are about a pack that arrived from
somewhere else. That is the only case worth specifying, because a pack a
consumer built itself needs no defending against.

#### 5.6.1 Order of operations — MUST

A consumer MUST perform these in order, and MUST NOT make any engram available
to a reader until all of them have completed:

1. **Verify integrity** (§5.5). Recompute over the received bytes and compare to
   the shipped `INTEGRITY`. A mismatch MUST abort the install unless the
   installer has explicitly overridden it for this pack.

   A pack that ships **no** `INTEGRITY` at all is a third state, not a pass:
   §5.1 makes the file optional on disk, so its absence is conformant, but it
   means nothing was verified. A consumer MUST NOT report such a pack as having
   passed an integrity check, and MUST distinguish the three outcomes wherever it
   reports one (§5.6.5).
2. **Refuse what §5.4 forbids a producer to ship.** A pack whose content trips
   a secret scan MUST be refused. A pack that ships an engram declaring
   `visibility: private` MUST be refused. §5.4 makes excluding both a producer
   obligation; a consumer cannot assume the producer complied.

   Neither refusal is overridable. There is no per-install flag, configuration
   key or confirmation that installs such a pack, because the remedy lies with
   the pack and not with the installer: a secret is removed by whoever holds
   it and a private engram by whoever exported it, and an override would only
   teach installers to look away from the finding the scan exists to make. A
   false positive — a pack that legitimately teaches credential handling and
   contains an example key — is resolved the same way, by the producer
   changing the example until it no longer reads as a live credential.

   Where the producer cannot be reached, the recipient MAY make that same
   correction themselves. Doing so changes the pack's contents and therefore
   its hash, so the corrected pack is installed by overriding **step 1**, the
   integrity mismatch — a decision about bytes the installer changed and can
   account for. It is not an override of this step, and a consumer MUST NOT
   offer one: the refusal is lifted by the finding no longer being there, never
   by a flag that installs it anyway. A consumer that offers no way at all to
   install a locally corrected pack has made the remedy in this paragraph
   unreachable, which is a defect in that consumer.

   This standard does not define the scan; a consumer SHOULD document the scan
   surface it applies so that a producer can predict it. (An earlier revision
   made the secret refusal overridable. That was withdrawn: the reference has
   never offered an override for secrets, and fail-closed is the specified
   posture.)

   An engram with **no** `visibility` field is a different case. §4.4 gives the
   field a default of `private`, so a consumer's parser assigns that value — but
   the assignment is the consumer's, not a declaration the producer made and
   then shipped regardless. A consumer MUST hold such an engram as private on
   its own side (it MUST NOT be re-exported, §5.4) and MUST report it (§5.6.5);
   it MUST NOT refuse the pack on that ground alone.
3. **Neutralize host-overriding fields** (§5.4): remove `pinned`, downgrade
   `commitment: locked` to `decided`. A consumer MUST do this even though §5.4
   also requires the producer to, and MUST report how many engrams were changed,
   per field (§5.6.5).
4. **Resolve scope** (§5.6.3).
5. **Record the install** (§5.6.4).

Ordering matters and is not merely tidy. It governs which verdict a consumer
acts on first, not the order in which it reads bytes: a consumer MAY parse the
whole pack up front to compute every verdict at once (the reference does, since
its preview reports all of them together), but a pack that fails integrity MUST
be refused *as tampered* and not as something a later step found, MUST NOT be
neutralized or recorded, and MUST NOT have any engram made available. Scanning
before neutralizing means the scan sees what was shipped rather than what was
cleaned. Recording last means a failed install leaves no record claiming
otherwise.

A consumer MAY additionally refuse a pack on grounds this standard does not
define — prompt-injection heuristics, size limits, an unrecognised producer. Such
refusals are implementation policy and MUST be reported as such rather than as
conformance failures.

#### 5.6.2 Where engrams go — implementation choice, with one requirement

This standard does not say where a consumer stores installed engrams. Keeping
them in the pack directory, merging them into a primary store, or projecting them
into a database are all conformant.

**The requirement is that the consumer MUST be able to determine, for any engram
it has made available, which pack it came from, and MUST be able to enumerate the
engrams of an installed pack.** Membership MUST be durable — it MUST survive a
restart and MUST NOT depend on the pack directory remaining on disk in a
particular shape.

Without that, §5.8 is not implementable: an installed pack cannot be removed if
nothing records what it installed. The requirement is stated as a capability
rather than a mechanism because the honest options differ by store —
the `pack` field (§4.4), a registry keyed by engram id, or an append-only
record naming the set are all sufficient.

> **Note on `pack` (§4.4).** The field is defined as *"Owning pack name, or
> null"*. A consumer that satisfies this section by writing it SHOULD do so.
> A consumer that satisfies it another way MAY leave `pack` null, but MUST NOT
> rely on the field's absence meaning an engram is not from a pack.

#### 5.6.3 Scope on import — MUST NOT decide silently

A pack's engrams arrive carrying the scopes its **producer** wrote. Those names
belong to the producer's installation. `group:acme/engineering` in a received
pack does not name the recipient's engineering group; if a group of that name
exists locally it is a different group that happens to collide.

Therefore:

- A consumer **MUST NOT** place engrams from a received pack into a shared scope
  (§4.2) on the producer's say-so alone. The installer decides.
- A consumer **MUST NOT** place them into a scope the installer is not authorized
  to **write** to. Placing engrams somewhere is a write, so read access is the
  wrong ceiling: a person who can read a team's scope but not write to it must
  not be able to put a stranger's pack into it.
- A consumer **SHOULD** let the installer name one target scope for the pack.
  Reporting the scope every engram landed in is required by §5.6.5; it is stated
  there once, as a MUST, rather than restated here with a weaker keyword.
- Where a pack declares `global` or an equivalent everyone-sees-it scope, a
  consumer **MUST** obtain explicit consent rather than adopting it.

The rule is about consent, not taxonomy. A recipient installing a pack is
agreeing to hold its contents; they are not thereby agreeing to show them to
their whole organisation.

#### 5.6.4 The install registry — normative

§5.1 and §5.5 both call the registry authoritative and neither says what it is.

An **install registry** is a durable record, held by the consumer, of the packs
it has installed. It is not part of a pack and never travels with one.

A registry entry MUST carry:

| Field | Semantics |
|---|---|
| `name` | The installed pack's manifest `name`. Not necessarily unique: two installed packs MAY share it. |
| `version` | The manifest `version` as shipped. REQUIRED — §5.7 cannot order without it. |
| `installed_at` | RFC 3339 instant. |
| `integrity_shipped` | The §5.5 value (`sha256:v2:` or legacy `sha256:`) the pack shipped, verbatim, or explicitly absent if it shipped none. This is what a later re-verification compares against (§5.5.1). |
| `source` | Where the pack came from, in a form the consumer can act on — a path, a URL, or an explicit "no longer resolvable". REQUIRED, because §5.8 makes removal reversible only if it survives. |

Each entry a consumer writes MUST identify exactly one installed pack, and
removing one pack's entry MUST NOT remove or overwrite another's. An entry
written before a consumer met this requirement may not identify its pack; the
reference note below says how the reference treats one. Keying entries by
manifest `name` alone breaks this whenever two installed packs share a name:
they share one entry, the second install overwrites the first's integrity
baseline, and uninstalling either leaves the other with none. (Found by the
formal verification of the reference, plur-ai/plur#1228.)

> **Reference note.** The reference keys entries by install directory, in an
> additive `dir` field, using the directory's name as the filesystem lists it
> (so a case-insensitive filesystem cannot split a directory from its entry).
> An entry written before `dir` existed is matched by `name`, and is claimed or
> removed on behalf of a directory only when no other installed directory could
> own it — one that carries the same manifest name and does not already own a
> `dir` entry (install staging directories are not candidates). An entry that
> two directories could own is left alone and reported as unverified for both,
> since nothing records which pack it belongs to. Uninstalling one of them keeps
> the entry and marks it `ambiguous`, so the pack left behind stays unverified
> rather than being checked against what may be the removed pack's value; a
> reinstall replaces the entry. Directory names are compared as the filesystem
> resolves them, so a case or Unicode-normalization variant finds its entry.

A registry entry SHOULD carry `integrity_installed` (§5.5.1), `creator`, the
resolved target scope (§5.6.3), and a pointer to the engram membership required
by §5.6.2.

A consumer MUST NOT treat an unreadable registry as an empty one. An empty
registry means nothing is installed; an unreadable one means the consumer does
not know, and proceeding as though nothing is installed silently duplicates
every pack the user has.

#### 5.6.5 What a consumer MUST report

An install is a change to knowledge the reader will act on. A consumer MUST
report, in a form the installer sees:

- engrams installed
- engrams neutralized under §5.6.1 step 3, and which field was changed — a
  count per field, so that a pack whose only host-overriding field was a locked
  commitment is not reported as though nothing was changed
- engrams the consumer holds as private because the shipped record carried no
  `visibility` (§5.6.1 step 2)
- the integrity verdict, including "the pack shipped none" as distinct from "it
  matched"
- the scope every engram landed in
- conflicts detected with content the consumer already held, where it detects any

A consumer that found provenance records in the pack MUST report what it found
— how many records were present against how many engrams the pack ships, how
many could not be read, how many describe an engram the pack does not contain,
and how many engrams have no record — and MUST NOT discard the `provenance/`
directory. §5.4 *receiving a pack's provenance* of
[the provenance profile](./ENGRAM-PROVENANCE-PROFILE.md) defines each of those
terms and says what a consumer may do with the records; the obligation to
report is stated here so that it binds every conformant consumer, whether or
not it follows the profile.

Silence is the failure mode this guards against. A pack that installs with no
output is indistinguishable from one that installed nothing.

---

### 5.7 Update — SPECIFIED

Replacing an installed pack with a later version of the same pack.

#### 5.7.1 Ordering versions

§5.2 validates `version` as an opaque string, which cannot be ordered. For update
to mean anything, ordering has to exist somewhere.

- A producer **SHOULD** use SemVer for `version`, and **MUST** use a scheme in
  which later releases order after earlier ones under the comparison the producer
  documents.
- SemVer **build metadata MUST NOT** be the only thing distinguishing two
  versions: SemVer ignores it for precedence, so `1.0.0+a` and `1.0.0+b` compare
  equal and a consumer cannot tell which is later.
- A consumer **MUST NOT** infer an ordering it cannot compute. Where two versions
  are not comparable, it MUST treat the operation as a replacement requiring
  explicit confirmation rather than guessing a direction.
- **A consumer MUST assume SemVer** unless the producer says otherwise, because a
  consumer holding two packs has no way to discover a scheme documented somewhere
  it cannot read. A producer using anything else MUST declare it in the manifest;
  until such a field is specified, a non-SemVer version is one a consumer cannot
  order, and the previous rule applies.

A consumer MUST distinguish three cases and MUST NOT silently perform any of
them as though it were another: **upgrade** (candidate orders after installed),
**reinstall** (equal), **downgrade** (orders before). A downgrade MAY be
permitted; if it is, it MUST be explicit.

#### 5.7.2 Which engrams correspond

Correspondence is by engram `id`, and **judgement is by `content_hash`**. A
consumer MUST compare the pair.

§3.3.2 gives packs a dateless id form so that ids stay stable across releases.
That makes a pack id a **name for a slot** — "the connection-pool limit" — rather
than the identity of one particular claim. Each engram in `engrams.yaml` carries
its own `content_hash`, so the pair is readable from the pack itself with no
extra manifest field.

For each id: present in both is a **carry-over**, new in the candidate is an
**addition**, present only in the installed version is a **departure**. And for a
carry-over, the hash says which kind:

| Carry-over | Meaning |
|---|---|
| same id, same hash | the same claim, unchanged |
| same id, **moved hash** | the same memory, **a changed claim** — the recipient should re-review it |

> **Why this does not contradict §4.7.1.** In a live store, an edit that moves the
> hash mints a new engram, because there the id *is* the identity of a claim and
> the previous statement must survive somewhere addressable.
>
> A pack release is not an edit to the recipient's store. It is a new artifact, in
> which the producer reuses a stable name for the current version of a claim.
> Requiring a new id there would be actively worse: §5.4 strips
> `relations.supersedes` from packs, so a renamed engram would reach the recipient
> as an unlinked departure plus addition, and every piece of recipient state the
> next section protects would be lost by construction — the correction arriving as
> a stranger.
>
> **Identity binds to the id; judgement binds to the hash.** Both rules then say
> the same thing in their own context: a changed claim must be visible as a
> changed claim, and never as a silent overwrite.

#### 5.7.3 Recipient-accumulated state — MUST NOT be silently discarded

A recipient accumulates state against installed engrams: feedback, usage counts,
activation, and any review or approval decisions their implementation records.
That state is the recipient's, not the producer's, and an update MUST NOT
silently destroy it.

- For a **carry-over**, a consumer MUST preserve recipient-accumulated state,
  including where the `content_hash` moved. The recipient's judgement attached to
  that slot, and the id is what identifies it.
- Where the hash moved, a consumer SHOULD additionally surface the engram for
  re-review rather than silently carrying the old judgement onto a changed claim.
  Preserving state and flagging it are not in tension: the state is the
  recipient's to keep, and the change is theirs to be told about.
- For a **departure**, a consumer MUST NOT simply drop the engram. It MUST be
  retired under §5.8's rules, so that a reader asking about it learns it was
  withdrawn by an update rather than finding nothing.
- Producer-side state in the candidate — `activation`, `feedback_signals`, which
  §5.4 has a producer reset (a SHOULD there) — MUST NOT overwrite the
  recipient's.

#### 5.7.4 What a consumer MUST report

Additions, departures and carry-overs whose content changed, with counts, and the
version transition. An update that reports only "updated" tells the reader
nothing about what they are now relying on.

---

### 5.8 Uninstall — SPECIFIED

Removing an installed pack.

#### 5.8.1 Retire, do not erase — MUST

A consumer MUST NOT make an installed pack's engrams silently disappear.

Where the consumer's model has a retired or withdrawn state, engrams from an
uninstalled pack MUST be moved into it rather than deleted, and the reason MUST
name the pack and version. A reader who later asks about one MUST be able to
learn that it existed and was withdrawn.

**A consumer that has no such state MUST record the removal some other way** — a
tombstone, a log entry, whatever its storage affords. The floor is that asking
about a removed engram MUST NOT be indistinguishable from asking about one that
never existed. Nothing here requires a particular mechanism; it requires that the
question be answerable.

The distinction matters because the alternative is indistinguishable from having
never known. A memory system whose removals leave no trace cannot answer why it
no longer believes something — and that question is the reason provenance exists.

A consumer MAY additionally offer a permanent erase, and where it does, that MUST
be a separate and explicit operation, never the default path of uninstall.

#### 5.8.2 Reversibility — SHOULD

A consumer SHOULD retain enough to reinstall: the registry entry's `source`, and
where practical the artifact itself.

A consumer MUST NOT discard the `source` before completing the removal. Removing
the record of where a pack came from as a step of removing the pack leaves the
operation irreversible by construction, which is a defect rather than a policy.

#### 5.8.3 What survives

Recipient-accumulated state MAY be discarded on uninstall, but a consumer SHOULD
retain it against the retired engrams so a reinstall does not lose the
recipient's judgement.

Content the recipient independently learned that happens to match a pack engram
is **not** part of the pack and MUST NOT be removed with it. Membership is what
§5.6.2 recorded, not similarity.

#### 5.8.4 What a consumer MUST report

Engrams retired, whether the source was retained, and what the consumer kept.

---

### 5.9 Where the reference does not yet comply

§5.6 to §5.8 were written from the behaviour a consumer needs, not from the
behaviour the reference has. It has less. Listed here rather than left for an
implementer to discover by disagreeing with us:

| Rule | Reference today | Tracked |
|---|---|---|
| §5.6.2 (pack membership) | The registry records pack names, not engram ids, and `pack` (§4.4) is never written. There is no way to enumerate an installed pack's engrams, so §5.8 (uninstall) is not implementable. | plur-ai/plur#1025 *write `engram.pack` on import*; plur-ai/plur#1023 *project pack engrams into the primary store* |
| §5.6.3 (scope on import) | No scope resolution on import at all. Engrams keep the producer's scopes, including `global`; the installer is warned and not asked. | plur-ai/plur#1024 *name a target scope at import* |
| §5.6.5 (what a consumer MUST report) | Every item is reported at install except **the scope every engram landed in**, which follows from §5.6.3: there is no scope resolution to report the result of. The four provenance counts are reported (`InstallResult.provenance`, `plur packs install`, `plur_packs_install`). | plur-ai/plur#1024 *name a target scope at import* |
| §5.6.4 (the install registry) | `integrity_shipped` is not retained — the post-neutralization hash is recorded under that name (§5.5.1, two hashes). Concretely, the reference's registry has one `integrity` field and it holds the **installed-content** value, which is the value §5.5's re-baselining rewrites; a value carried from v1 is marked `integrity_carried_from: v1`. `source` is present but removed *before* the pack directory during uninstall. | plur-ai/plur#1027 *uninstall: retire with tombstones, keep the source* |
| §5.7 (update) | No update path exists for a user-installed pack. Versions are never compared at install, so upgrade, reinstall and downgrade are indistinguishable. | plur-ai/plur#1026 *pack update: compare versions, migrate state* |
| §5.8.1 (retire, do not erase) | Uninstall deletes the pack directory. Nothing is retired, no reason is recorded, and no history event is written. | plur-ai/plur#1027 *uninstall: retire with tombstones, keep the source* |
| §5.4 (`pinned` / `commitment: locked` MUST NOT ship) | `exportPack` complies. The bundled hand-authored pack `packages/mcp/packs/effective-memory` does not: it ships 12 `pinned: true` and 11 `commitment: locked` engrams. The consumer neutralizes and reports both at install (§5.6.1 step 3, §5.6.5), so a recipient's store is unaffected, but the artifact as published is not a conformant pack. | plur-ai/plur#1030 *stripping pinned silently disabled the bundled pack's purpose* |

This table is a conformance statement, not an apology. A standard whose reference
silently diverges teaches implementers the divergence; one that names its gaps
lets them decide what to build against.

---

## 6. The `.plur` capsule — STABLE

A **capsule** seals a pack into one integrity-checked binary file. It is the
single-file distribution unit (for marketplaces, attachments, content
addressing). Reference: `schemas/capsule.ts` + `capsule.ts`.

### 6.1 Byte layout

All multi-byte integers are **little-endian (LE)**.

```
Offset  Size  Field
------  ----  -----------------------------------------------------------
0       4     MAGIC          = 0x50 0x4C 0x55 0x52  ("PLUR")
4       2     FormatVersion  uint16  (v1 = 0x0001)
6       2     Flags          uint16  (§6.3)
8       4     HeaderLen      uint32  (byte length of Header JSON; MUST be > 0)
12      H     Header         UTF-8 JSON, exactly HeaderLen bytes (§6.4)
12+H    P     Payload        opaque bytes, length = header.payload.size_compressed
12+H+P  S     Signature      present iff Flags.SIGNED; S = 64 bytes (Ed25519) — RESERVED (§7)
```

Bytes `0..12` are the **preamble** (a fixed 12-byte prefix).

### 6.2 Format version

- `FormatVersion` for this standard is `0x0001`.
- A reader MUST reject any `FormatVersion` it does not support.
- New major capsule revisions get new `FormatVersion` values; the magic is
  unchanged.

### 6.3 Flags — STABLE bits 0–1; bits 2–15 RESERVED

| Bit | Mask | Name | Meaning |
|---:|---|---|---|
| 0 | `0x0001` | `SIGNED` | A 64-byte Ed25519 signature trailer is present. (Trailer layout STABLE; signature *semantics* RESERVED — §7.) |
| 1 | `0x0002` | `COMPRESSED` | The payload is gzip-compressed. |
| 2–15 | `0xFFFC` | — | **RESERVED.** MUST be zero. A reader MUST reject a capsule with any reserved flag bit set. |

Consistency rule: the `COMPRESSED` flag MUST agree with
`header.payload.compression` (`gzip` ↔ set, `none` ↔ clear). Disagreement MUST
fail the read.

### 6.4 Header (JSON) — STABLE

The header is a JSON object (`schema: "plur.capsule/1"`):

| Field | Type | R | Semantics |
|---|---|:--:|---|
| `schema` | const `"plur.capsule/1"` | **R** | Header schema tag. |
| `product_type` | `engram-pack` \| `skill` | **R** | What the payload contains. |
| `manifest_summary` | object | **R** | `{ name (R), version (R), creator?, engram_count (R,int≥0), domain?, license (default cc-by-sa-4.0) }`. A denormalized copy of pack identity for listing without unpacking. |
| `payload` | object | **R** | `{ compression: gzip\|none, size_compressed: int≥0, size_uncompressed: int≥0, sha256: /^[0-9a-f]{64}$/ }`. |
| `created_at` | string (RFC 3339, with offset) | **R** | Capsule creation instant. |
| `producer` | object | **R** | `{ tool (R), version (R), agent_id? }` — what wrote the capsule. |
| `signer` | object \| null | | `{ algo: const "ed25519", public_key (R), key_id? }` or `null`. Default `null`. **RESERVED** when non-null (§7). |

### 6.5 Payload

The payload is opaque bytes — typically a **gzip-compressed tar** of a pack
directory (`SKILL.md` + `engrams.yaml`). The capsule format does
not constrain the internal payload structure beyond what `product_type` implies;
unpacking yields a §5 pack.

### 6.6 Size limits — STABLE

- **Soft limit:** 100 MiB (`100 * 1024 * 1024`). Producers SHOULD stay under it.
- **Hard limit:** 1 GiB (`1024 * 1024 * 1024`). `HeaderLen`, total capsule size,
  and any single dimension MUST NOT exceed the hard limit; a reader MUST reject a
  capsule (or a `HeaderLen`) above it.

### 6.7 Read algorithm (normative)

A conformant reader MUST:

1. Reject if total length > hard limit (§6.6).
2. Read the 12-byte preamble. Reject if < 12 bytes.
3. Verify `MAGIC == "PLUR"`. Reject on mismatch.
4. Read `FormatVersion`; reject if unsupported (§6.2).
5. Read `Flags`; reject if any RESERVED bit (`& 0xFFFC`) is set (§6.3).
6. Read `HeaderLen`; reject if `0` or > hard limit.
7. Read `HeaderLen` bytes of UTF-8 JSON; parse and validate against §6.4. Reject
   on malformed JSON or schema violation. Reject also if `SIGNED` disagrees with
   `header.signer` — set with `signer: null`, or clear with a signer present.
   That is §6.8 step 4 read back: an envelope whose trailer nobody can interpret
   is refused, not guessed at. (Stated in 1.7 as a clarification. §6.8 already
   forbids a writer to emit either, so no conformant capsule is affected; the
   reference used to fail such a capsule on a payload size mismatch and never
   named the defect.)
8. Determine signature length `S` = 64 if `SIGNED` set, else 0. Compute the
   payload region as `[12+HeaderLen, len-S)`. Reject on underflow.
9. Verify `len(payload) == header.payload.size_compressed`. Reject on mismatch.
10. Compute `SHA256(payload)` and compare to `header.payload.sha256`. Reject on
    mismatch (this is the integrity gate — §8).
11. Verify the `COMPRESSED` flag agrees with `header.payload.compression` (§6.3).
12. If `SIGNED`, the trailing 64 bytes are the signature. Signature
    *verification* is RESERVED (§7) — a v1 reader extracts the bytes but does not
    derive trust from them.

### 6.8 Write algorithm (normative)

A conformant writer MUST:

1. Compute `sha256 = SHA256(payload)` and set `payload.size_compressed =
   len(payload)`, `size_uncompressed` accordingly.
2. Build and validate the §6.4 header; serialize as UTF-8 JSON; set
   `HeaderLen = len(headerJson)`.
3. Set `Flags`: `COMPRESSED` iff `compression == gzip`; `SIGNED` iff a signer is
   present. All RESERVED bits zero.
4. Refuse to emit a signature without a signer, or a signer without a 64-byte
   signature (no ambiguous envelopes).
5. Concatenate `preamble || header || payload || [signature]`. Reject if total >
   hard limit.

---

## 7. Signing model (authenticity) — RESERVED

v1 specifies the *space* for signatures but not a verifiable signing scheme. The
following is RESERVED: the wire space is allocated and MUST be preserved, but no
v1 implementation derives trust from a signature, and no canonicalization is
fixed.

**Intended scheme (to be finalized in a future version):**

- **Algorithm:** Ed25519 (RFC 8032). Public keys and signatures are fixed-length
  (32-byte key, 64-byte signature).
- **Capsule signature.** When `Flags.SIGNED` is set, a 64-byte Ed25519 signature
  trailer follows the payload, and `header.signer = { algo: "ed25519",
  public_key, key_id? }`. **Open question (RESERVED):** the exact signed
  message. The natural candidate is the byte range
  `preamble || header || payload` (everything before the trailer), so the
  signature commits to format version, flags, header, and payload together.
  v1 does NOT freeze this; producers MUST set `signer: null` and MUST NOT set
  `SIGNED` until the scheme is ratified.
- **Engram-level signature.** `provenance.signature` (§4.8) is a detached
  signature over a single engram. **Open question (RESERVED):** the
  canonicalization of an engram prior to signing (e.g. JCS / RFC 8785 canonical
  JSON over a defined subset of fields, excluding volatile state like
  `activation`/`usage`/`feedback_signals`). v1 fixes neither the field subset nor
  the canonicalization; producers MUST write `null`.
- **Key distribution / revocation.** Out of scope for v1. A future profile will
  bind `key_id` to a resolvable key record.

A v1 conformant implementation:

- MUST round-trip `provenance.signature` and `header.signer` unchanged.
- MUST NOT claim a capsule or engram is "verified/authentic" on the basis of a
  signature in v1.
- SHOULD treat the presence of `SIGNED` on a v1 capsule as a producer error
  (since the scheme is not ratified) — at minimum it MUST NOT mislead the user
  into believing authenticity was checked.

---

## 8. Integrity model — STABLE

Integrity (the payload is intact and unmodified) is **separate** from
authenticity (who produced it). v1 delivers integrity; authenticity is §7.

- **Hash:** SHA-256.
- **Pack integrity:** §5.5 — `sha256:v2:` over named, length-prefixed
  `SKILL.md`, `manifest.yaml` and `engrams.yaml` (legacy `sha256:` over
  `SKILL.md` ‖ `engrams.yaml` still verifies), recorded in `INTEGRITY` /
  registry.
- **Capsule integrity:** §6.4/§6.7 step 10 — `header.payload.sha256` over the
  payload bytes, checked on every read; plus the structural checks (magic,
  version, size, flag consistency, declared sizes).
- A receiver MUST refuse to act on a pack or capsule whose recomputed hash does
  not match the recorded value.

Content addressing: because the v2 pack hash is deterministic over raw bytes
and its input is unambiguously framed (§5.5), it doubles as a content-addressable
identifier for the pack's hashed parts (and is the bridge to the Swarm anchor in
§9). The legacy v1 hash is deterministic but not injective, so it is not one.

---

## 9. Provenance binding (PROV-O + Swarm anchor) — PROPOSED

> **Elaborated in a companion profile.**
>
> This section remains part of the standard. The sketch below is worked out in
> full in [Recording where an engram came from](./ENGRAM-PROVENANCE-PROFILE.md),
> a *profile* of this section: it specifies the mapping, every way an engram can
> be created, the pack-level record, the licence binding, and what has to be
> captured first.
>
> A profile refines; it does not replace. This section keeps its normative
> standing, states the motivation concisely, and defines the Swarm anchor — which
> the profile deliberately leaves out of its own scope (profile §1.2, §2.3).
> Where the two overlap, this document governs; where the profile is more
> specific, follow the profile. An implementer building provenance should read
> the profile, and read this section for the anchoring layer above it.
>
> Two things the profile settles that this sketch left open. A record you SEND
> must stand on its own, since the recipient has none of our files. And the four
> provenance fields defined in §4.8, although marked stable, were written by
> nothing at all until that work began.


This section is a **PROPOSED profile**, non-normative for v1. It documents how an
engram or pack binds to a W3C PROV-O provenance record and to a Swarm content
anchor, so the design is explicit and fundable.

### 9.1 Motivation

The on-engram `provenance` block and the per-write `sources[]` give a *local*
account of origin. A standard provenance binding lets a third party verify an
*external, immutable* provenance trail: who derived what, from what, when, and
where the bytes are anchored.

### 9.2 PROV-O mapping (proposed)

Map engram/pack concepts onto [W3C PROV-O]:

| Engram concept | PROV-O term |
|---|---|
| an engram / a pack | `prov:Entity` |
| a learn/derive/consolidate step | `prov:Activity` |
| the agent or tool that produced it | `prov:Agent` (`prov:SoftwareAgent` for tools) |
| `derived_from`, `abstract`, `provenance.chain` | `prov:wasDerivedFrom` |
| `sources[].stored_at`, `temporal.learned_at` | `prov:generatedAtTime` |
| `producer` (capsule) | `prov:wasAttributedTo` / `prov:wasGeneratedBy` |

A pack MAY carry PROV-O records in JSON-LD, or reference an external PROV
document by URI.

> **Corrected in 1.2.** This paragraph previously read *"A pack MAY carry a
> sidecar `provenance.jsonld` (PROV-O in JSON-LD) inside the capsule payload"* —
> a single file, because it was drafted with one engram in mind. A pack needs one
> record per engram plus one for the pack itself, which a single file cannot hold.
>
> The layout is **a `provenance/` directory** containing `pack.jsonld` and one
> `<engram-id>.jsonld` per engram, specified in §5.3.1 of
> [the provenance profile](./ENGRAM-PROVENANCE-PROFILE.md) and reflected in §5.1
> above. The correction is recorded here rather than made silently because §9 of
> this document governs where it and the profile overlap, so an implementer
> reading §9 alone was being told to build the wrong thing.

### 9.3 Swarm anchor (proposed)

The pack/capsule SHA-256 (or the Swarm BMT/`bzz` reference of the uploaded
bytes) serves as an immutable **anchor**. Proposed binding fields (to live under
`structured_data` or a future `anchor` block, both engram- and pack-level):

```yaml
anchor:
  scheme: swarm          # content-addressed store
  ref: <bzz reference>   # Swarm hash of the canonical bytes
  hash_alg: sha256       # the §8 integrity hash
  recorded_at: <RFC3339>
```

The chain is then: **engram/pack** → (PROV-O activity/agent) → **content hash**
(§8) → **Swarm anchor**. A verifier resolves the anchor, fetches the bytes,
recomputes the §8 hash, and confirms it matches the engram/pack's recorded
integrity value, giving tamper-evident provenance independent of the producer.

### 9.4 Status

PROPOSED. No v1 field is required to carry an anchor. The binding, the exact
field names, and the canonicalization that the Swarm anchor commits to are part
of the fundable remainder (see the spec README).

---

## 10. Versioning & compatibility policy — STABLE

### 10.1 What "v1" labels

"Open Engram Standard v1" is the document version. It is distinct from:

- the engram **object shape** `version` field (currently `2`),
- a single engram's **content** `engram_version`,
- the **capsule** `FormatVersion` (`0x0001`),
- the **capsule header** `schema` tag (`plur.capsule/1`),
- a **pack** `version` (the pack author's SemVer).

These evolve on independent clocks; this section governs the *document* and the
compatibility guarantees it makes.

### 10.2 Change classes

- **Patch (1.0.x):** editorial clarifications, no wire change.
- **Minor (1.x):** additive only — new OPTIONAL engram fields, new RESERVED flag
  bits gaining defined behavior, new manifest fields, promotion of a documented
  PROPOSED item to STABLE or RESERVED. MUST NOT remove a field, tighten a type
  in a way that rejects previously-valid data, or change an enum's existing
  members' meaning. A minor MAY narrow timestamp acceptance only by deprecation
  with a transition window.
- **Major (2.0):** anything that can reject previously-valid v1 data — a new
  capsule `FormatVersion`, a removed/renamed field, a tightened constraint.

### 10.3 Forward/backward compatibility rules (normative)

1. **Unknown engram fields MUST be preserved** (§4.1). A v1 consumer reading a
   v1.(n+1) engram keeps the fields it does not understand.
2. **Unknown manifest fields MUST be preserved** (`additionalProperties: true`).
3. **Capsule readers MUST reject unknown `FormatVersion`** rather than guess.
4. **RESERVED flag bits MUST be zero** on write and **MUST cause rejection** on
   read if set, until a version defines them — this keeps the flag space safely
   extensible.
5. **Defaults are stable** — a field's default (§2.3) MUST NOT change in a minor
   version, because that would silently change the meaning of existing omitted
   fields.
6. **Enums grow, never repurpose** — a minor version MAY add an enum member;
   existing members keep their meaning forever.

### 10.4 Deprecation

A field/flag is deprecated by: marking it DEPRECATED in this document, keeping it
parseable (consumers still accept it), and providing the replacement. Removal
happens only at a major version. The `x-datacore` manifest block (§5.2) is the
canonical example: retained, parseable, superseded by `metadata`.

### 10.5 Revision history

Every revision of this document is recorded here, so a reader can tell which one
they are holding and what changed. Version numbers follow §10.2.

| Version | Date | Change class | What changed |
|---|---|---|---|
| 2.1 | 2026-12-20 | Minor (additive) | **§4.10: Open Engram Standard v2.1 (object `version` stays `2`).** Added three OPTIONAL top-level engram fields: `verticals` (namespaced domain-vertical extension bags keyed by `^[a-z][a-z0-9_-]{1,31}$`, preserved opaquely across storage, packs, hooks, and wire transport), `epistemic` (`status` ∈ {`untested`, `inconclusive`, `confirmed`, `falsified`}, optional `failure_cause` ∈ {`hypothesis_false`, `sample_insufficient`, `measurement_error`, `implementation_defect`}, `evidence_refs`, `contradictory_refs`), and `reconsider_when` (explicit trigger conditions for re-evaluating a claim or falsified result). Falsified and inconclusive claims remain `status: active` so negative knowledge surfaces in recall and injection with explicit display markers. Also documented bounded custom-key preservation in `structured_data` alongside strict validation of `body`/`kind`/`outcome` and rejection of `_`-prefixed and reserved keys. No field removed, no constraint tightened on existing data, no default changed. |
| 1.9 | 2026-12-06 | Minor | **§4.7.1: normalizer version 3.** Comparisons, signs, percent and separators inside numbers are kept, and the text is composed (NFC) first, so opposite statements no longer share a `content_hash`. Stored hashes are recomputed; that is not an edit. A hash match is confirmed on the statements. `content_hash` is not an approval binding or an integrity leaf (plur-ai/plur#1102). |
| 1.8 | 2026-09-26 | **Minor, but one behaviour break for consumers** | **§5.5 gains a v2 integrity value**, `sha256:v2:<hex>`: SHA-256 over `SKILL.md`, `manifest.yaml` and `engrams.yaml`, each framed as name, decimal byte length and bytes, with an absent part spelled `-`. The v1 value (`sha256:` over `SKILL.md` ‖ `engrams.yaml`) is not injective — bytes moved across the file boundary keep it, a missing `SKILL.md` equals an empty one, and a deprecated `manifest.yaml` was outside it — as the formal verification of the reference showed (plur-ai/plur#1228). Producers SHOULD record v2; receivers MUST accept both, recomputing in the recorded form. The break: a consumer that accepts only v1 now refuses packs from producers that follow the SHOULD, so a released consumer needs to add v2 before its producers switch. A consumer MAY re-baseline its own installed-content value (`integrity_installed`) from v1 to v2 — never `integrity_shipped` — and only for a pack that still verifies under v1; because a v1 match cannot see the v1 weaknesses, a value re-baselined on that match alone carries v1's trust and certifies nothing, so it MUST be recorded as carried and not presented as verified, and a consumer SHOULD re-verify against an independent reference such as the recorded source instead. §5.1 and §8 follow. **§5.6.4**'s `integrity_shipped` row names both §5.5 forms. The [provenance profile](./ENGRAM-PROVENANCE-PROFILE.md) follows: §5.3.3 says the hash covers the manifest (`SKILL.md`, or a deprecated `manifest.yaml` under v2) and `engrams.yaml`, and the pack record's `engram:packIntegrity` names both forms. §5.9 says the reference's registry `integrity` field is the installed-content value. Conformance vectors `with-integrity-v2`, `boundary-shift-v2`, `manifest-yaml-only-v2` (absent `SKILL.md`) and `no-engrams-v2` (absent `engrams.yaml`) added; every vector now declares `computed_integrity_v2`. **§5.6.4: a registry entry a consumer writes MUST identify exactly one installed pack** and removing one pack MUST NOT touch another's entry — `name` is no longer assumed unique (the reference keys rows by install directory, with a legacy fallback to `name`), and re-baselining follows the same key. |
| 1.7 | 2026-09-08 | **Minor, but one behaviour break for consumers** | Review of plur-ai/plur#1044. **§5.6.1 step 2 is no longer overridable**: a pack that trips a secret scan, or ships an engram declaring `visibility: private`, MUST be refused with no per-install override — the 1.5 text had required an override the reference never offered, and fail-closed is the specified posture; an engram with no `visibility` at all is held as private and reported, not refused, because the default is the consumer's assignment rather than the producer's declaration. **§5.4** now says MUST where it said SHOULD for enforcing neutralization on import, matching §5.6.1 step 3 (plur-ai/plur#1092). **§5.6.5** requires the neutralization count *per field* and restates the four provenance counts in this document rather than importing them from an OPTIONAL profile. §5.6.1's ordering rationale now says what it governs — which verdict a consumer acts on, not the order it reads bytes in. §5.7.3 no longer calls §5.4's SHOULD a requirement. **§5.9** gains a row for the bundled hand-authored pack, which ships `pinned` and `locked` engrams. **§6.7 step 7** states the `SIGNED`/`header.signer` agreement a reader checks, mirroring §6.8 step 4. **Second review round.** The change class above was *Minor (additive)* and is corrected here: making the declared-private refusal unconditional refuses packs that installed before, which is a break for a consumer even though no field, constraint or default on engram *data* changed — a released consumer needs a migration note. **§5.6.3** no longer restates §5.6.5's reporting obligation with a weaker keyword; it said SHOULD where §5.6.5 says MUST, which is the same contradiction class as plur-ai/plur#1092 and left a consumer conformant by one section and not the other. **§5.6.1 step 2** now says what a recipient does when the producer cannot be reached: correcting the pack yourself moves its hash, so it installs by overriding step 1, and a consumer offering no such path has made this paragraph's remedy unreachable. **§5.9** gains the row it was missing for §5.6.5. |
| 1.6 | 2026-08-28 | Minor (additive) | **§4.12.1 added**: `content_hash` detects corruption, not tampering. `content_hash` is stored in the same file as the statement `content_hash` covers, so anybody who edits the statement recomputes `content_hash` in the same write. The distinction was easy to lose because §4.7.1 makes `content_hash` the authority on whether an edit changed a claim — a reliable authority when the producer is the party being asked, and no defence at all against a party who does not want the change seen. §4.3's and §4.12's descriptions of `content_hash` now point at §4.12.1. Raised in the provenance-ladder design note. |
| 1.5 | 2026-08-28 | Minor (additive) | Review corrections to 1.4, before it was ever merged. **§4.7.1 is scoped to a live store**, resolving a contradiction with §5.7: as written, a compliant producer could never emit the changed-statement carry-over that §5.7.3 was built around, and when it complied by minting a new id, §5.4 stripped the supersedes edge so the correction reached the recipient as an unlinked stranger. **§5.7.2 now keys correspondence on the `(id, content_hash)` pair** — in a pack an id is a stable *name*, so identity binds to the id and judgement binds to the hash. The rule reads "an **edit to `statement`** that moves the hash", and renormalization is explicitly not an edit: the normalizer is versioned and already on its second version, so the earlier phrasing would have turned a maintenance migration into thousands of spurious supersessions. The empty-normalization and punctuation blind spots are stated. §5.6.1 step 1 covers a **missing** `INTEGRITY` as a third outcome; step 2's secret refusal becomes **overridable**, since an unconditional refusal on a test this document does not define would permanently lock out a pack that legitimately teaches credential handling. §5.6.3 uses **write** authorization, not read — placing engrams is a write. §5.7.1 requires a consumer to assume SemVer, since it cannot discover a scheme documented where it cannot read. §5.8.1 states the floor for a consumer with no retired state. Corrected a factual error in §4.7.1's non-compliance table: the dedup paths **do** retain the previous statement, in the history log's `old_statement`. |
| 1.4 | 2026-08-27 | Minor (additive) | **§4.7.1 added, "Changing an engram"**. The document defined two ways an engram can change — in place with `engram_version`, or by supersession with a new id — and never said which applies when, so the choice was made per code path by whoever wrote it. The test is mechanical: **a change that moves `content_hash` MUST be a supersession; anything else is in place.** A draft tested whether *the meaning* changed and was withdrawn before publication — meaning-change is a judgement, frequently subjective, and three implementations applying it independently would disagree, which defeats the purpose of specifying it. `content_hash` is already computed on every write and is invariant under capitalisation, punctuation and spacing. A producer MUST NOT rewrite a `statement` in place in a way that moves its hash, because that is the one operation leaving nothing that holds what the engram used to say. `engram_version`'s semantics expanded from six words. Nothing constrains previously-valid data; the obligation is on producers at edit time. |
| 1.3 | 2026-08-26 | Minor (additive) | **New maturity label SPECIFIED** — normative and frozen, but not yet implemented in the reference; the vocabulary previously conflated "binding on implementers" with "implemented here" and so could not describe a rule written ahead of its own implementation. **§5.6 Install, §5.7 Update and §5.8 Uninstall added** — the standard described a pack as an artifact and said nothing about receiving one. §5.6 fixes the order of operations, requires a consumer to be able to answer which pack an engram came from, forbids adopting a producer's shared scopes without the installer's consent, and **defines the install registry** that §5.1 and §5.5 already called authoritative. §5.7 requires an orderable version and forbids silently discarding recipient-accumulated state across an update. §5.8 requires retire-rather-erase and forbids discarding a pack's source as a step of removing it. §4.4's `pack` gains a consumer-side note. §5.9 lists where the reference does not yet comply. Nothing here constrains previously-valid pack *data*; the new obligations fall on consumers, which the document did not previously address at all. |
| 1.2 | 2026-08-26 | Minor (additive) | §5.4: the strip list gains `relations.supersedes`/`superseded_by`, and gains two MUST-neutralize rules for `pinned` and `commitment: locked` — both were performed by the reference and stated nowhere, and both change whose judgement governs the recipient's store rather than merely tidying. §5.5.1 added: the pack integrity value and the installed-content hash answer different questions and MUST NOT be conflated; the reference's current conflation is recorded as a known divergence. §9: the single `provenance.jsonld` sidecar corrected to the `provenance/` directory the profile specifies — §9 governs where the two overlap, so an implementer reading it alone was being told to build the wrong thing. No field removed, no constraint tightened on existing data, no default changed. |
| 1.1 | 2026-08-25 | Minor (additive) | §4.8: added the OPTIONAL `attribution` and `claim_class` engram fields, marked PROPOSED. §4.12: added `injection_count` and `measured_under`; renamed `reference_count` → `write_count` (consumers MUST backfill on first parse). §3.3: canonical id form gains full ISO-8601 date separators, with the compact form retained as permanently valid legacy (§3.3.1) and the dateless pack form documented (§3.3.2). §5.1/§5.2: an OPTIONAL `provenance/` directory and a `metadata.provenance` declaration. §9: recorded that a companion profile now elaborates it. §4.12 `commitment` gains the `draft` member. No field removed, no constraint tightened, no default changed. |
| 1.0 | 2026-06-14 | — | Initial working draft. |

**Companion profiles** version independently of this document, and their version
is stated in their own header. A profile moving to a new version does not change
this document's version, and vice versa.

| Profile | Profiles | Version |
|---|---|---|
| [Recording where an engram came from](./ENGRAM-PROVENANCE-PROFILE.md) | §9 | 0.9 (draft) |

---

## 11. Meta-engram extension (informative)

A `META-` engram is a cross-domain structural pattern induced from ≥2 concrete
engrams (`meta-engram.ts`). It carries an extra `meta` block:
`structure` (a goal/constraint/outcome template with a `structure_type`),
`evidence[]` (≥2 supporting engrams with alignment scores), `domain_coverage`,
`falsification` (Popperian test predictions), `confidence` (composite of
evidence/domain/depth/validation), and `hierarchy` (`mop`/`top` level with
parent/children). This is an *informative* extension in v1; it reuses the §3
grammar (`META-` prefix) and the §4 open-world rule. It is documented here so an
implementer recognizes `META-` IDs and preserves the `meta` block, but full
normative specification of meta-engrams is deferred (a fundable remainder item).

---

## Appendix A — Normative references

- [RFC 2119] Key words for use in RFCs. https://www.rfc-editor.org/rfc/rfc2119
- [RFC 8174] Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words.
- [RFC 3339] Date and Time on the Internet: Timestamps.
- [RFC 8032] Edwards-Curve Digital Signature Algorithm (EdDSA / Ed25519).
- [RFC 8785] JSON Canonicalization Scheme (JCS) — candidate for §7 canonicalization.
- [JSON Schema Draft 2020-12] https://json-schema.org/draft/2020-12/schema
- [W3C PROV-O] The PROV Ontology. https://www.w3.org/TR/prov-o/
- YAML 1.2 specification. https://yaml.org/spec/1.2.2/

## Appendix B — Maturity index

| Section | Topic | Maturity |
|---|---|---|
| §1 | Scope | STABLE |
| §2 | Serialization | STABLE |
| §3 | ID grammar | STABLE |
| §4 | Engram object | STABLE (exchange block PROPOSED; provenance.signature RESERVED) |
| §5 | Pack format, integrity & lifecycle | STABLE for §5.1–§5.5 (`provenance/` and `metadata.provenance` OPTIONAL); **SPECIFIED** for §5.6–§5.8, with the reference's gaps listed in §5.9 |
| §6 | `.plur` capsule | STABLE (FormatVersion 0x0001; flag bits 2–15 RESERVED) |
| §7 | Signing (Ed25519) | RESERVED |
| §8 | Integrity (SHA-256) | STABLE |
| §9 | PROV-O + Swarm binding | PROPOSED — the PROV-O half is elaborated in the [provenance profile](./ENGRAM-PROVENANCE-PROFILE.md) and implemented in the reference; the Swarm anchor half remains a sketch |
| §10 | Versioning policy | STABLE |
| §11 | Meta-engram extension | Informative |

**Companion profiles**

| Profile | Profiles | Maturity |
|---|---|---|
| [Recording where an engram came from](./ENGRAM-PROVENANCE-PROFILE.md) | §9 | PROPOSED — implemented in the reference; see its Appendix C for per-section status |
