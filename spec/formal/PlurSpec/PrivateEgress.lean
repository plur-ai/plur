import PlurSpec.Trace

/-!
# PrivateEgress — every way a memory's text leaves, and what each one checks

**Property:** `Properties.PrivateNeverLeaves`: after a memory is marked private, its text goes to a
destination only if the owner released it to that destination in between.
**Model:** the stored `visibility` of each memory, and one constructor of `Path` per way the
product sends text. `dest` and `admits` are written without a catch-all, so a new sending path
does not compile until somebody says where it goes and what it checks, and the proof then
demands that the check is strong enough.
**Result:** `private_never_leaves`. §3 opens one path at a time and shows the leak.

Covers `visibility.ts`, `store/remote-store.ts` (the last check before a POST), `sync.ts`
(`pushKeep`), `packs/privacy.ts`, and the senders listed at `Path`.

How the model reads the code:
* visibility is stored only when stated. `none` goes to the team server of its scope, and counts
  as private for a shared repository and a pack (`effectiveVisibility`);
* `include_private` (upload, rescope, flush) is the owner's release to the team server. It removes
  the mark, so the other two destinations stay closed;
* setting `public` (or `template`) releases to all three;
* holding back sensitive content also writes `private`, and counts as a mark.

Replayed on real code by `private-stays-on-this-machine.test.ts` (learn, learnRouted, learnBatch,
learnAsync, upload, rescope, flush, the driver; each with a control save that does arrive),
`visibility-asserted-not-defaulted.test.ts`, and the sync and pack export tests.

Limits. These are assumptions, not tied to code:
* `faithfulRead`: what a path knows about a memory when it sends is what is stored then. The
  model has no time between a check and the send;
* one `sent` is one memory's text as it is now. Add-ons, embedding and language-model services,
  and text derived from a memory are outside the model.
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

/-- What a path decides on: the visibility it read, and whether the server already holds the memory. -/
structure Read where
  vis : Option Vis
  onServer : Bool

/-- `isStoredPrivate` is false. -/
def notStoredPrivate (r : Read) : Bool := r.vis != some .private_

/-- `effectiveVisibility` is not private. -/
def statedOpen (r : Read) : Bool := r.vis == some .open_

def admits : Path → Read → Bool
  | .learnPush, r | .learnRouted, r | .flush, r | .rescope, r => notStoredPrivate r
  | .updatePatch, r | .failurePatch, r => r.onServer
  | .sharedSync, r | .packExport, r => statedOpen r

abbrev Seen := Event Nat Unit Unit

structure S where
  vis : Nat → Option Vis
  /-- Lives on the server; its local row, if any, is gone. -/
  onServer : Nat → Bool
  log : List Seen

def init : S := ⟨fun _ => none, fun _ => false, []⟩

def set {β : Type} (f : Nat → β) (i : Nat) (v : β) : Nat → β := fun j => if j = i then v else f j

@[grind =] theorem set_apply {β : Type} (f : Nat → β) (i j : Nat) (v : β) :
    set f i v j = if j = i then v else f j := rfl

structure Env where
  /-- What a path knows about a memory when it sends is what is stored at that moment. -/
  faithfulRead : Bool := true

inductive Step (e : Env) (admits : Path → Read → Bool) (s : S) : S → Prop
  /-- Only a memory kept here can be marked: the mark is a field of the local row. -/
  | mark (id : Nat) : s.onServer id = false →
      Step e admits s { s with vis := set s.vis id (some .private_), log := s.log ++ [.markedPrivate id] }
  /-- `include_private`. -/
  | release (id : Nat) : s.vis id = some .private_ →
      Step e admits s { s with vis := set s.vis id none, log := s.log ++ [.released id .teamServer] }
  | open_ (id : Nat) :
      Step e admits s { s with vis := set s.vis id (some .open_),
                               log := s.log ++ [.released id .teamServer] ++ [.released id .sharedRepo] ++ [.released id .pack] }
  /-- The hand-over after delivery. -/
  | handedOver (id : Nat) : s.vis id ≠ some .private_ →
      Step e admits s { s with onServer := set s.onServer id true }
  | send (p : Path) (id : Nat) (r : Read) : admits p r = true →
      (e.faithfulRead = true → r = ⟨s.vis id, s.onServer id⟩) →
      Step e admits s { s with log := s.log ++ [.sent id (dest p)] }

inductive Reach (e : Env) (admits : Path → Read → Bool) : S → Prop
  | init : Reach e admits init
  | step (s s' : S) : Reach e admits s → Step e admits s s' → Reach e admits s'

/-! ## 2. The proof -/

/-- What a destination requires of a memory under an open private mark. -/
def Closed (s : S) (id : Nat) : Dest → Prop
  | .teamServer => s.vis id = some .private_ ∧ s.onServer id = false
  | .sharedRepo | .pack => s.vis id ≠ some .open_

/-- No path admits a memory its destination is closed to. One case per path. -/
theorem path_respects (p : Path) (s : S) (id : Nat) (hc : Closed s id (dest p)) :
    admits p ⟨s.vis id, s.onServer id⟩ = false := by
  cases p <;> simp_all [admits, dest, Closed, notStoredPrivate, statedOpen]

theorem marked_closed (e : Env) (s : S) (hr : Reach e admits s) (id : Nat) (d : Dest)
    (hs : Since (· = (.markedPrivate id : Seen)) (· = .released id d) s.log) : Closed s id d := by
  induction hr with
  | init => exact absurd hs (since_nil _ _)
  | step s s' _ h ih =>
    cases h <;> simp only [since_snoc] at hs <;> cases d <;> simp only [Closed] at ih ⊢ <;> grind

/-- **Nothing private leaves without a release**: the property of `Properties.lean`, over every
sending path, in any order, any number of times. -/
theorem private_never_leaves (e : Env) (h1 : e.faithfulRead = true) :
    Holds (fun t : Trace Nat Unit Unit => ∃ s, Reach e admits s ∧ s.log = t) PrivateNeverLeaves := by
  rintro t ⟨s, hr, rfl⟩
  have main : ∀ id d, OnlyAfter (· = (.markedPrivate id : Seen)) (· = .sent id d) (· = .released id d) s.log := by
    intro id d
    induction hr with
    | init => exact onlyAfter_nil _ _ _
    | step s s' hr h ih =>
      cases h with
      | mark => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | release => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | open_ =>
        refine onlyAfter_snoc _ _ _ _ _ (onlyAfter_snoc _ _ _ _ _ (onlyAfter_snoc _ _ _ _ _ ih ?_) ?_) ?_ <;>
          (intro h; cases h)
      | handedOver => exact ih
      | send p id' r ha hv =>
        refine onlyAfter_snoc _ _ _ _ _ ih ?_
        intro hb hs
        injection hb with hid hd
        subst hid; subst hd
        have := path_respects p s id' (marked_closed e s hr id' _ hs)
        rw [← hv h1] at this
        rw [this] at ha; cases ha
  intro id d i j hij hi hj
  obtain ⟨n, c, a, b, hc, rfl⟩ := main id d i j _ _ hij hi rfl hj rfl
  exact ⟨n, a, b, hc⟩

/-! ## 3. Not vacuous, and every check is needed -/

/-- An unmarked memory is sent; a marked one is sent once released, to the team server. -/
theorem released_is_sent : ∃ s, Reach {} admits s ∧
    s.log = [.sent 1 .teamServer, .markedPrivate 7, .released 7 .teamServer, .sent 7 .teamServer] := by
  have r1 := Reach.step _ _ (.init (e := {}) (admits := admits))
    (.send .learnPush 1 ⟨none, false⟩ rfl (fun _ => rfl))
  have r2 := Reach.step _ _ r1 (.mark 7 rfl)
  have r3 := Reach.step _ _ r2 (.release 7 rfl)
  have r4 := Reach.step _ _ r3 (.send .flush 7 ⟨none, false⟩ rfl (fun _ => rfl))
  exact ⟨_, r4, rfl⟩

theorem marked_then_sent_violates (d : Dest) :
    ¬ PrivateNeverLeaves ([.markedPrivate 7, .sent 7 d] : Trace Nat Unit Unit) := by
  intro h
  obtain ⟨k, _, _, _⟩ := h 7 d 0 1 (by decide) rfl rfl
  omega

/-- Take the check away from any one path and a marked memory leaves by it. -/
theorem unchecked_path_leaks (p : Path) : ∃ s,
    Reach {} (fun q r => if q = p then true else admits q r) s ∧ s.log = [.markedPrivate 7, .sent 7 (dest p)] := by
  have r1 := Reach.step _ _ (.init (e := {}) (admits := fun q r => if q = p then true else admits q r)) (.mark 7 rfl)
  have r2 := Reach.step _ _ r1 (.send p 7 ⟨some .private_, false⟩ (by simp) (fun _ => rfl))
  exact ⟨_, r2, rfl⟩

/-- The assumption is needed, by every path alike: no check helps a path that is told something
else than what is stored. -/
theorem faithful_read_needed (p : Path) : ∃ s,
    Reach { faithfulRead := false } admits s ∧ s.log = [.markedPrivate 7, .sent 7 (dest p)] := by
  have r1 := Reach.step _ _ (.init (e := { faithfulRead := false }) (admits := admits)) (.mark 7 rfl)
  have r2 := Reach.step _ _ r1 (.send p 7 ⟨some .open_, true⟩ (by cases p <;> rfl) (by simp))
  exact ⟨_, r2, rfl⟩

end PlurSpec.PrivateEgress
