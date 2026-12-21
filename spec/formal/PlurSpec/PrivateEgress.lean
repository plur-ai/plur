import PlurSpec.Trace

/-!
# PrivateEgress — every way a memory's text leaves, and what each one checks

**Property:** `Properties.PrivateNeverLeaves`: after a memory is marked private, its text goes to a
destination only if the owner released it to that destination in between.
**Model:** the stored `visibility` of each memory, and one constructor of `Path` per way the
product sends text. `dest`, `basis` and `admits` are written without a catch-all, so a new sending
path does not compile until somebody says where it goes, what it decides on and what it checks,
and the proof then demands that this is strong enough.
**Result:** `private_never_leaves`. §3 opens one path at a time and shows the leak.

Covers `visibility.ts`, `store/remote-errors.ts` (`assertMaySend`, the last check before a POST),
`store/remote-store.ts` (which calls it first in `appendAndGetServerId` and `patch`), `sync.ts`
(`pushKeep`), `packs/privacy.ts`, and the senders listed at `Path`.

Corrected 2026-12-10 (0.25.1 release audit): the slim-down moved `assertMaySend`, with
`isFileStoreRow` and the three "not sent" error classes, from `store/remote-store.ts` to
`store/remote-errors.ts`; its body is unchanged. That file was not on this model's watch list
in `verify.yaml`, so an edit to the last check raised no drift. It is on the list now.

Checked against 0.25.1 structural slim-down (wave 3): still holds. `store/remote-store.ts`
extracted error classes/endpoint helpers into `store/remote-errors.ts` and `/me` parsing
into `store/remote-me.ts`, while `sync.ts` updated its `isPlainObject` import to
`canonical-json.ts`; every `staysHere` / visibility check before POST/PATCH and `pushKeep`
is unchanged.

Checked against 0.25.1 structural slim-down (wave 2a-1): still holds. `sync.ts` changed
only `SyncStoreUnreadableError` to extend `PlurError`; `pushKeep` and every egress
visibility check are unchanged.

Checked against 0.25.1 structural slim-down (wave 2a-2): still holds. `store/remote-store.ts`
moved capability caching from module globals into `RemoteCapabilityCache` (runtime-scoped
when constructed via `EngineRuntime`, with a standalone fallback); `assertMaySend`, `staysHere`,
and every visibility check before POST/PATCH are unchanged.

Checked against 0.25.1 structural slim-down (wave 2a-3): still holds. `store/remote-store.ts`
extracted read-only response reading, schema-drift row salvage/reshaping, and page loading
into `store/remote-pagination.ts` and replaced `any` casts in `buildWireBody`/`appendAndGetServerId`/`patch`
with typed accessors; `assertMaySend`, `staysHere`, and every visibility check before POST/PATCH
are unchanged.

Checked against 0.26.0 (2026-12-21): still holds. `store/remote-store.ts` added optional
v2.1 fields (`verticals`, `epistemic`, `reconsider_when`) to `buildWireBody` after `assertMaySend`;
`sync.ts` added personal-only (`!rules.shared`) 3-way merge of `packs/projected-engrams.yaml`
through `mergeStore` (applying `pushKeep`) and re-exported `storeFileMode` from `store-access.ts`.
Every visibility / `staysHere` / `assertMaySend` egress gate is unchanged.

How the model reads the code:
* visibility is stored only when stated. `none` goes to the team server of its scope, and counts
  as private for a shared repository and a pack (`effectiveVisibility`);
* `include_private` (upload, rescope, flush) is the owner's release to the team server. It removes
  the mark, so the other two destinations stay closed;
* setting `public` (or `template`) releases to all three;
* holding back sensitive content also writes `private`, and counts as a mark.

**The window that remains.** A path looks at the stored mark one last time and then hands the text
to the network; the model takes the two as one step. A mark that lands after that look lands while
the text is on the wire, and cannot call it back. When the server answers, the row stays here and
the server's copy is queued for retirement.

Replayed on real code by `private-at-send-time.test.ts` (marked during a flush, between a save and
its push, on the wire; a PATCH of a private row; a row of a local file store),
`private-stays-on-this-machine.test.ts` (every way of saving, upload, rescope, flush, the driver;
each with a control save that does arrive), `visibility-asserted-not-defaulted.test.ts`, and the
sync and pack export tests.

Limits. These are assumptions, not tied to code:
* `handedRow`: an update, a failure report and a pack export decide on the row their caller read.
  It is taken to say what is stored;
* one `sent` is one memory's text. Add-ons, embedding and language-model services, text derived
  from a memory, and the owner's personal sync remote are outside the model.
-/

namespace PlurSpec.PrivateEgress

open PlurSpec.Properties PlurSpec.Trace

/-- The stored field. `open_` stands for `public` and `template`. -/
inductive Vis where
  | private_
  | open_
  deriving DecidableEq, Repr

/-- Every way the product sends a memory's text. Add a sender here first. -/
inductive Path where
  | learnPush      -- `learn`: the push after the local save (plur/learn.ts)
  | learnRouted    -- `learnRouted`, `learnBatch`, `learnAsync`: POST first (plur/learn.ts)
  | flush          -- a queued save, `plur upload` included (plur/outbox.ts)
  | rescope        -- a move to a team scope (plur/forget-rescope.ts)
  | updatePatch    -- `updateEngram` of a server memory (plur/feedback-pin.ts)
  | failurePatch   -- `reportFailure` rewriting a server memory (plur/status-report.ts)
  | sharedSync     -- git sync to a shared remote (sync.ts)
  | packExport     -- a pack (packs/export.ts)
  deriving DecidableEq, Repr

def dest : Path → Dest
  | .learnPush | .learnRouted | .flush | .rescope | .updatePatch | .failurePatch => .teamServer
  | .sharedSync => .sharedRepo
  | .packExport => .pack

/-- Where the visibility a path decides on comes from. -/
inductive Basis where
  /-- Read again from the store, right before the send. -/
  | stored
  /-- The memory is not stored yet, so nobody can have marked it: the caller's own words. -/
  | unsaved
  /-- Every commit the push would send, each memory in it judged as it is stored now. -/
  | history
  /-- A row the caller read earlier. -/
  | handed
  deriving DecidableEq, Repr

def basis : Path → Basis
  | .learnPush | .flush | .rescope => .stored
  | .learnRouted => .unsaved
  | .sharedSync => .history
  | .updatePatch | .failurePatch | .packExport => .handed

/-- `isStoredPrivate` is false. -/
def notStoredPrivate (r : Option Vis) : Bool := r != some .private_

/-- `effectiveVisibility` is not private. -/
def statedOpen (r : Option Vis) : Bool := r == some .open_

def admits : Path → Option Vis → Bool
  | .learnPush, r | .learnRouted, r | .flush, r | .rescope, r | .updatePatch, r | .failurePatch, r => notStoredPrivate r
  | .sharedSync, r | .packExport, r => statedOpen r

abbrev Seen := Event Nat Unit Unit

structure S where
  vis : Nat → Option Vis
  saved : Nat → Bool
  log : List Seen

def init : S := ⟨fun _ => none, fun _ => false, []⟩

def set {β : Type} (f : Nat → β) (i : Nat) (v : β) : Nat → β := fun j => if j = i then v else f j

@[grind =] theorem set_apply {β : Type} (f : Nat → β) (i j : Nat) (v : β) :
    set f i v j = if j = i then v else f j := rfl

structure Env where
  /-- The last look before a send. A protection of the code. -/
  looksAgain : Bool := true
  /-- A shared push reads every commit it would send. A protection of the code. -/
  readsHistory : Bool := true
  /-- A row handed in by a caller says what is stored. An assumption. -/
  handedRow : Bool := true

/-- May path `p` decide on `r` for memory `id`? -/
def Told (e : Env) (s : S) (id : Nat) (r : Option Vis) : Basis → Prop
  | .stored => e.looksAgain = true → r = s.vis id
  | .unsaved => s.saved id = false
  | .history => e.readsHistory = true → r = s.vis id
  | .handed => e.handedRow = true → r = s.vis id

inductive Step (e : Env) (admits : Path → Option Vis → Bool) (s : S) : S → Prop
  | save (id : Nat) : Step e admits s { s with saved := set s.saved id true }
  | mark (id : Nat) : s.saved id = true →
      Step e admits s { s with vis := set s.vis id (some .private_), log := s.log ++ [.markedPrivate id] }
  /-- `include_private`. -/
  | release (id : Nat) : s.vis id = some .private_ →
      Step e admits s { s with vis := set s.vis id none, log := s.log ++ [.released id .teamServer] }
  | open_ (id : Nat) :
      Step e admits s { s with vis := set s.vis id (some .open_),
                               log := s.log ++ [.released id .teamServer] ++ [.released id .sharedRepo] ++ [.released id .pack] }
  | send (p : Path) (id : Nat) (r : Option Vis) : admits p r = true → Told e s id r (basis p) →
      Step e admits s { s with log := s.log ++ [.sent id (dest p)] }

inductive Reach (e : Env) (admits : Path → Option Vis → Bool) : S → Prop
  | init : Reach e admits init
  | step (s s' : S) : Reach e admits s → Step e admits s s' → Reach e admits s'

/-! ## 2. The proof -/

/-- What a destination requires of a memory under an open private mark. -/
def Closed (s : S) (id : Nat) (d : Dest) : Prop :=
  s.saved id = true ∧ match d with
    | .teamServer => s.vis id = some .private_
    | .sharedRepo | .pack => s.vis id ≠ some .open_

structure Sound (e : Env) : Prop where
  looksAgain : e.looksAgain = true
  readsHistory : e.readsHistory = true
  handedRow : e.handedRow = true

/-- No path admits a memory its destination is closed to. One case per path. -/
theorem path_respects (e : Env) (he : Sound e) (p : Path) (s : S) (id : Nat) (r : Option Vis)
    (hc : Closed s id (dest p)) (ht : Told e s id r (basis p)) : admits p r = false := by
  obtain ⟨h1, h2, h3⟩ := he
  cases p <;> simp_all [admits, dest, basis, Told, Closed, notStoredPrivate, statedOpen]

theorem marked_closed (e : Env) (s : S) (hr : Reach e admits s) (id : Nat) (d : Dest)
    (hs : Since (· = (.markedPrivate id : Seen)) (· = .released id d) s.log) : Closed s id d := by
  induction hr with
  | init => exact absurd hs (since_nil _ _)
  | step s s' _ h ih =>
    cases h <;> simp only [since_snoc] at hs <;> cases d <;> simp only [Closed] at ih ⊢ <;> grind

/-- **Nothing private leaves without a release**: the property of `Properties.lean`, over every
sending path, in any order, any number of times. -/
theorem private_never_leaves (e : Env) (he : Sound e) :
    Holds (fun t : Trace Nat Unit Unit => ∃ s, Reach e admits s ∧ s.log = t) PrivateNeverLeaves := by
  rintro t ⟨s, hr, rfl⟩
  have main : ∀ id d, OnlyAfter (· = (.markedPrivate id : Seen)) (· = .sent id d) (· = .released id d) s.log := by
    intro id d
    induction hr with
    | init => exact onlyAfter_nil _ _ _
    | step s s' hr h ih =>
      cases h with
      | save => exact ih
      | mark => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | release => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | open_ =>
        refine onlyAfter_snoc _ _ _ _ _ (onlyAfter_snoc _ _ _ _ _ (onlyAfter_snoc _ _ _ _ _ ih ?_) ?_) ?_ <;>
          (intro h; cases h)
      | send p id' r ha ht =>
        refine onlyAfter_snoc _ _ _ _ _ ih ?_
        intro hb hs
        injection hb with hid hd
        subst hid; subst hd
        have := path_respects e he p s id' r (marked_closed e s hr id' _ hs) ht
        rw [this] at ha; cases ha
  intro id d i j hij hi hj
  obtain ⟨n, c, a, b, hc, rfl⟩ := main id d i j _ _ hij hi rfl hj rfl
  exact ⟨n, a, b, hc⟩

/-! ## 3. Not vacuous, and every check is needed -/

/-- An unmarked memory is sent; a marked one is sent once released, to the team server. -/
theorem released_is_sent : ∃ s, Reach {} admits s ∧
    s.log = [.sent 1 .teamServer, .markedPrivate 7, .released 7 .teamServer, .sent 7 .teamServer] := by
  have r1 := Reach.step _ _ (.init (e := {}) (admits := admits)) (.send .learnRouted 1 none rfl rfl)
  have r2 := Reach.step _ _ (.step _ _ r1 (.save 7)) (.mark 7 rfl)
  have r3 := Reach.step _ _ r2 (.release 7 rfl)
  have r4 := Reach.step _ _ r3 (.send .flush 7 none rfl (fun _ => rfl))
  exact ⟨_, r4, rfl⟩

theorem marked_then_sent_violates (d : Dest) :
    ¬ PrivateNeverLeaves ([.markedPrivate 7, .sent 7 d] : Trace Nat Unit Unit) := by
  intro h
  obtain ⟨k, _, _, _⟩ := h 7 d 0 1 (by decide) rfl rfl
  omega

/-- A saved memory, marked. -/
theorem marked (e : Env) (f : Path → Option Vis → Bool) :
    ∃ s, Reach e f s ∧ s.log = [.markedPrivate 7] ∧ s.vis 7 = some .private_ :=
  ⟨_, .step _ _ (.step _ _ .init (.save 7)) (.mark 7 rfl), rfl, rfl⟩

/-- Take the check away from any path that can meet a stored memory, and a marked one leaves by it. -/
theorem unchecked_path_leaks (p : Path) (hp : basis p ≠ .unsaved) : ∃ s,
    Reach {} (fun q r => if q = p then true else admits q r) s ∧ s.log = [.markedPrivate 7, .sent 7 (dest p)] := by
  obtain ⟨s, hr, hl, hv⟩ := marked {} (fun q r => if q = p then true else admits q r)
  refine ⟨_, .step _ _ hr (.send p 7 (some .private_) (by simp) ?_), by simp [hl]⟩
  cases p <;> simp_all [basis, Told]

/-- The environment without the one thing path `p` rests on. -/
def without (p : Path) : Env :=
  ⟨decide (basis p ≠ .stored), decide (basis p ≠ .history), decide (basis p ≠ .handed)⟩

/-- Needed: each of the three, by every path that rests on it. -/
theorem stale_knowledge_leaks (p : Path) (hp : basis p ≠ .unsaved) : ∃ s,
    Reach (without p) admits s ∧ s.log = [.markedPrivate 7, .sent 7 (dest p)] := by
  obtain ⟨s, hr, hl, _⟩ := marked (without p) admits
  refine ⟨_, .step _ _ hr (.send p 7 (some .open_) (by cases p <;> rfl) ?_), by simp [hl]⟩
  cases p <;> simp_all [basis, Told, without]

/-! ## 4. Memories that name their readers, and drafts

`may-leave.ts` `staysHere` is the one rule for a team server: named readers stay, a stored `private`
stays, a draft stays unless the server says it takes drafts. It is asked when a save is queued, at
the last look before the send, and in the client, so named readers rest on the same `basis` as the
private mark. A shared remote (`pushKeep`) and a pack (the serving rule) refuse named readers and
drafts. Replayed by `outbox-withdrawn.test.ts`, `private-at-send-time.test.ts` and the sync tests. -/

/-- The fields the rule reads. -/
structure Leaving where
  vis : Option Vis := none
  named : Bool := false
  draft : Bool := false

/-- May a path send this row? A PATCH changes a memory the server already has, so a draft there is
the server's own. -/
def mayLeave (takesDrafts : Bool) : Path → Leaving → Bool
  | .learnPush, r | .learnRouted, r | .flush, r | .rescope, r =>
    !r.named && notStoredPrivate r.vis && (!r.draft || takesDrafts)
  | .updatePatch, r | .failurePatch, r => !r.named && notStoredPrivate r.vis
  | .sharedSync, r | .packExport, r => !r.named && !r.draft && statedOpen r.vis

/-- **A row that names its readers leaves by no path**, whatever else it says. -/
theorem named_readers_stay (t : Bool) (p : Path) (r : Leaving) (h : r.named = true) : mayLeave t p r = false := by
  cases p <;> simp [mayLeave, h]

/-- **A draft leaves only to a server that takes drafts**: no shared remote, no pack. -/
theorem draft_needs_capability (t : Bool) (p : Path) (r : Leaving) (hd : r.draft = true)
    (hp : p ≠ .updatePatch ∧ p ≠ .failurePatch) (h : mayLeave t p r = true) : t = true ∧ dest p = .teamServer := by
  cases p <;> simp_all [mayLeave, dest]

/-- This rule is never weaker than the one §2 is proved for. -/
theorem mayLeave_admits (t : Bool) (p : Path) (r : Leaving) (h : mayLeave t p r = true) : admits p r.vis = true := by
  cases p <;> simp_all [mayLeave, admits]

/-- Non-vacuity. -/
theorem some_leave : mayLeave false .flush {} = true ∧ mayLeave true .flush { draft := true } = true ∧
    mayLeave false .sharedSync { vis := some .open_ } = true := by decide

end PlurSpec.PrivateEgress
