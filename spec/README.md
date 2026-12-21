# Open Engram Standard — `spec/`

This directory is the **language-agnostic standard** for engrams, packs, and the
`.plur` capsule. It is extracted from the implicit format that lives in the
`@plur-ai/core` Zod schemas, so that a third party can implement a conformant
producer/consumer in any language without reading the TypeScript.

> **Why this exists.** The format was previously *implicit* — encoded only in
> runtime Zod validators. This directory makes it an *explicit, citable
> standard*: "here is a spec a third party can implement." That is the
> credibility anchor for an NGI/NLnet grant and the basis for an interoperability
> ecosystem.

## Files

| File | What it is |
|---|---|
| `ENGRAM-STANDARD-v1.md` | The **normative spec** (currently v2.1 additive revision) — prose, byte layouts, grammars, invariants, maturity labels. Revision history is §10.5. |
| `ENGRAM-PROVENANCE-PROFILE.md` | A **companion profile** of §9 — how to record where an engram came from, as W3C PROV in JSON-LD, at engram and at pack level. Optional to follow; binding on anyone who does. |
| `engram.schema.json` | Canonical **JSON Schema (Draft 2020-12)** for the engram object. |
| `pack-manifest.schema.json` | Canonical **JSON Schema (Draft 2020-12)** for the pack manifest. |
| `scope-metadata.schema.json` | Canonical **JSON Schema (Draft 2020-12)** for scope metadata. |
| `examples/` | Worked provenance records built from a real store, plus the scripts that check them against outside implementations (`rdflib`, `prov`). |
| `vectors/` | **Conformance vectors** — golden packs and `.plur` capsules with known expected outcomes. Authored in Python, verified in TypeScript, so neither implementation grades its own work. See `vectors/README.md`. |
| `README.md` | This file. |

### Profiles

A **profile** refines one section of the standard and says exactly how that part
should work. It never replaces the section it profiles, and the standard governs
wherever the two overlap. Profiles version independently of the standard.

| Profile | Profiles | Version | Status |
|---|---|---|---|
| `ENGRAM-PROVENANCE-PROFILE.md` | §9 (the PROV-O half) | 0.9 (draft) | Proposed; implemented in the reference |

## What is normative vs proposed

Every section of the spec carries a maturity label. In short:

- **STABLE** — implemented in the reference, frozen for v1, MUST be followed to
  conform. Covers: the engram object (§4), the ID grammar (§3), serialization
  (§2), the pack format and SHA-256 pack integrity (§5.1–§5.5), the `.plur`
  capsule byte layout / format version `0x0001` / flag bits 0–1 / read+write
  algorithms / SHA-256 payload integrity (§6, §8), and the versioning policy
  (§10).
- **SPECIFIED** — normative and frozen, binding on an implementer, but not yet
  fully implemented in the reference; §5.9 lists where the reference falls
  short, with a tracking issue per row. Covers: the pack lifecycle — install,
  update and uninstall (§5.6–§5.8).
- **RESERVED** — wire space is allocated and MUST be preserved, but behavior is
  not yet specified. Covers: the **Ed25519 signing model** (§7) — the `SIGNED`
  flag, the 64-byte signature trailer, `header.signer`, and
  `provenance.signature`. A v1 implementation round-trips these but MUST NOT
  derive trust from them. Capsule flag bits 2–15 are also RESERVED.
- **PROPOSED** — planned profiles, non-normative for v1, documented so the design
  space (and the fundable remainder) is explicit. Covers: the engram `exchange`
  metadata block (§4.11) and the **PROV-O + Swarm provenance binding** (§9). The
  PROV-O half of §9 is now worked out in `ENGRAM-PROVENANCE-PROFILE.md` and
  implemented; the Swarm anchor half remains a sketch.
- **Informative** — the meta-engram (`META-`) extension (§11).

The maturity index is Appendix B of the spec.

## How the JSON Schemas relate to the Zod source

The schemas are **generated from the Zod source of truth** (#315):

- `packages/core/src/schemas/engram.ts` → `engram.schema.json`
- `packages/core/src/schemas/pack.ts` → `pack-manifest.schema.json`

Regenerate with:

```bash
pnpm --filter @plur-ai/core gen:schemas
```

**Drift is a build error.** CI runs `gen:schemas` then `git diff --exit-code spec/`,
and `spec-schema-drift.test.ts` asserts committed === generated in `pnpm test`. A
field added to the Zod schema that isn't regenerated fails the build — the
divergence risk that earlier hand-authored versions carried is gone. Field
descriptions live as Zod `.describe()` calls, so the prose travels with the code.

Intentional, documented differences from a naive Zod→JSON dump (applied by the
generator, see `packages/core/scripts/gen-spec-schemas.ts`):

- `additionalProperties: true` on the engram object and manifest — encodes the
  Zod `.passthrough()` open-world rule (unknown fields preserved).
- `activation.last_accessed` default is emitted as `""`; the reference computes
  *today's date* at object-construction time, which a static schema cannot
  express (and would make generation non-deterministic). Consumers materialize
  the runtime default per §2.3 of the spec.
- `polarity` is modelled as a nullable enum (`anyOf` of the `["do","dont"]` enum
  and `null`).
- Zod `.refine()` rules (`dual_coding` "at least one of example/analogy", the
  insight promote-requires-grounding rule) are not representable in JSON Schema
  and are omitted; they remain enforced at runtime by Zod.

## Verifying the schemas

The JSON Schema files are plain JSON and validate any engram/manifest after YAML
is parsed to JSON. Example (any Draft 2020-12 validator):

```bash
# pseudo — pick your validator (ajv, jsonschema, check-jsonschema, …)
ajv validate -s spec/engram.schema.json -d my-engram.json --spec=draft2020
```

## The fundable remainder — what makes this a *real* standard

v1 is a credible, implementable draft. Turning it into a ratified, interoperable
standard is the NGI/NLnet-fundable scope:

1. ~~**Schema generation + drift CI.**~~ ✅ **Done (#315).** `engram.schema.json` /
   `pack-manifest.schema.json` are generated from the Zod source via
   `pnpm --filter @plur-ai/core gen:schemas`; CI gates the build on equality
   (`git diff --exit-code spec/`). The divergence risk is eliminated.

2. ~~**Conformance test vectors.**~~ **Partly done (#1022).** `spec/vectors/`
   now holds 17 golden packs with known `INTEGRITY` values and declared
   install outcomes (load, refuse, report, neutralize — with every count a
   consumer must report), and 13 `.plur` capsules covering magic, version,
   flags, header, payload, SHA-256 and the `SIGNED`/`signer` agreement,
   including every §6.7 negative with the reason each MUST be refused for.
   They are authored in Python and verified in TypeScript, and CI runs both
   sides plus the drift gates. **Still missing:** per-invariant engram vectors
   (one per §4.14 invariant), and `content_hash` vectors for §4.7.1 (#1091).

3. **Ed25519 signing — finalize and implement (§7 → STABLE).** Decide and fix:
   (a) the exact capsule signed message (candidate: `preamble || header ||
   payload`), (b) engram canonicalization for `provenance.signature` (candidate:
   RFC 8785 JCS over a defined, state-excluding field subset), (c) key
   distribution / `key_id` resolution / revocation. Ship a verifying reader.

4. **PROV-O + Swarm provenance binding (§9 → STABLE).** The **PROV-O half is
   done**: `ENGRAM-PROVENANCE-PROFILE.md` specifies the mapping, the pack-level
   record and the ODRL licence binding, the reference implements it, and
   `spec/examples/` holds worked records checked against two outside
   implementations (plur-ai/plur#958). What remains is the **anchoring half** —
   fix the `anchor` field shape, the canonical bytes the Swarm reference commits
   to, and a verifier that resolves anchor → bytes → §8 hash → recorded
   integrity. That is what turns a description into tamper-evident,
   producer-independent provenance, and profile §10.6 explains why it, rather
   than local hash chaining, is the thing worth funding.

5. **Interop SDK + second implementation.** A reference reader/writer in at least
   one non-TypeScript language (e.g. Python or Rust) that passes the conformance
   vectors. A standard with two interoperating implementations is a standard;
   one is a format.

6. **Meta-engram normative spec (§11 → normative).** Promote the `META-`
   extension from informative to a specified profile (structure templates,
   evidence/falsification/confidence semantics, hierarchy).

7. **Formal publication.** Stable URLs for the `$id`s
   (`https://plur.ai/spec/v1/…`), a versioned changelog, and an editor's draft
   process (so STABLE/RESERVED/PROPOSED transitions are tracked publicly).

Items 1–2 are cheap and unlock everything else (you cannot claim conformance
without vectors). Items 3–4 are the substantive trust-and-provenance work that an
NGI/NLnet "data sovereignty / trustworthy AI memory" grant most naturally funds.
Items 5–7 graduate it from draft to ratified standard.
