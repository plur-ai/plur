/-!
# OutboxQueue — a waiting team save: two files, one server, edits, crashes

Three questions about one memory on its way to a team server, each with its property first.
1. **The move between `engrams.yaml` and `outbox.yaml`.** Wherever a crash falls, a reader sees
   the memory as it was before the move or as it is after it, never zero times and never twice.
2. **Delivery.** On a server that honours idempotency keys: never two live copies; one key always
   carries one body; the save leaves the queue only when the server holds its latest text.
3. **Progress.** If the server eventually answers, the save is delivered or a person is told.

Covers `outbox-store.ts`, `outbox-write.ts`, `remote-failure.ts`, `plur/outbox.ts` and the push in
`plur/learn.ts`.

How the model reads the code: one memory, one target server, edits that change its text. Pushes
do not overlap (`WritePath.claimed_at_most_once_across_processes`). Store writes are atomic and
under the lock (`SaveDurable.lean`).

Replayed on real code:
* part 1: `outbox-per-machine.test.ts` ("a crash before, during or after any write of the move
  loses and duplicates nothing", "a delivered write that a merge brings back is not sent again",
  "a write forgotten on another machine is not sent from this one");
* part 2: `outbox-stable-write.test.ts` (a lost answer and two retries; an edit on the wire; an
  edit after a lost answer), `outbox-retry-decisions.test.ts`, `outbox-claim-races.test.ts`;
* part 3: `outbox-needs-action.test.ts`.

* the steps added in December: `outbox-unknown-outcome.test.ts` (a retry is marked, a kill after
  the send, a failed or short look-up, two versions that both landed, an edited correction, a target
  that is gone, a host alternating between 500 and no answer).

Not tied to code: that flushes keep running, that a lapsed claim's push has ended, a change of
scope or server, a pin or commitment change (it keeps its key), and the look-up by text on a server
that records no keys, and two queued saves that correct each other. `oneFlush` in `Env` is a finding: the code does not ensure it.
-/

namespace PlurSpec.OutboxQueue

/-! ## 1. The move between two files -/

namespace Move

/-- The memory's copy in `engrams.yaml`. -/
inductive Copy where
  /-- With a 0.24 queue marker and its key. -/
  | marked (k : Nat)
  /-- Not to be sent: forgotten, moved to another scope, or made private. -/
  | off
  deriving DecidableEq, Repr

structure Files where
  store     : Option Copy
  queue     : Option Nat      -- entry in `outbox.yaml`, by key
  delivered : List Nat := []  -- keys remembered there after delivery
  deriving DecidableEq, Repr

inductive View where
  | waiting (k : Nat)
  | kept
  deriving DecidableEq, Repr

/-- What a reader shows: one element per time the memory appears. -/
def read (f : Files) : List View :=
  match f.store, f.queue with
  | none, none => []
  | none, some k => [.waiting k]
  | some (.marked k), none => if k ∈ f.delivered then [] else [.waiting k]
  | some .off, none => [.kept]
  | some (.marked _), some k => [.waiting k]
  | some .off, some _ => [.kept]

/-- A crash after any write leaves the reader with the old answer or the new one. -/
def AllOrNothing (read : Files → List View) (first last : Files) (between : List Files) : Prop :=
  ∀ f ∈ between, read f = read first ∨ read f = read last

/-- A 0.24 row moves into the queue: the queue is written first, then the store without it. -/
theorem arriving (k : Nat) (d : List Nat) (hk : k ∉ d) :
    AllOrNothing read ⟨some (.marked k), none, d⟩ ⟨none, some k, d⟩ [⟨some (.marked k), some k, d⟩] ∧
    read ⟨some (.marked k), none, d⟩ = [.waiting k] ∧ read ⟨none, some k, d⟩ = [.waiting k] := by
  simp [AllOrNothing, read, hk]

/-- A cancelled save goes back to the store: the store is written while the queue still has it. -/
theorem leaving (k : Nat) (d : List Nat) :
    AllOrNothing read ⟨none, some k, d⟩ ⟨some .off, none, d⟩ [⟨some .off, some k, d⟩] ∧
    read ⟨none, some k, d⟩ = [.waiting k] ∧ read ⟨some .off, none, d⟩ = [.kept] := by
  simp [AllOrNothing, read]

/-- Delivery is one write, and the remembered key keeps an old copy a git merge brings back
from being sent again. -/
theorem delivered_stays_delivered (k : Nat) (d : List Nat) :
    read ⟨none, none, k :: d⟩ = [] ∧ read ⟨some (.marked k), none, k :: d⟩ = [] := by
  simp [read]

/-- Needed: the new place before the old one. Removing first loses the memory in between. -/
theorem remove_first_loses (k : Nat) :
    ¬ AllOrNothing read ⟨some (.marked k), none, []⟩ ⟨none, some k, []⟩ [⟨none, none, []⟩] := by
  simp [AllOrNothing, read]

/-- Needed: the reader's rule for two copies. Listing both shows the memory twice. -/
def readBoth (f : Files) : List View :=
  (match f.store with | some (.marked k) => [.waiting k] | some .off => [.kept] | none => []) ++
  (match f.queue with | some k => [.waiting k] | none => [])

theorem reading_both_doubles (k : Nat) :
    ¬ AllOrNothing readBoth ⟨some (.marked k), none, []⟩ ⟨none, some k, []⟩ [⟨some (.marked k), some k, []⟩] := by
  simp [AllOrNothing, readBoth]

end Move

/-! ## 2. Delivery -/

/-- A request body: which version of the text, and which server rows it corrects. -/
structure Body where
  ver : Nat
  sup : List Nat
  deriving DecidableEq, Repr

structure Row where
  key  : Nat
  body : Body
  deriving DecidableEq, Repr

/-! ### The properties -/

/-- A row nobody has corrected is live: a teammate's agent is given it. -/
def Live (rows : List Row) (r : Row) : Prop := r ∈ rows ∧ ∀ r' ∈ rows, r.key ∉ r'.body.sup

def NeverTwoLive (rows : List Row) : Prop := ∀ r r', Live rows r → Live rows r' → r = r'

def OneKeyOneBody (sent : List (Nat × Body)) : Prop :=
  ∀ k b b', (k, b) ∈ sent → (k, b') ∈ sent → b = b'

/-! ### The model -/

structure Env where
  /-- The server stores a key once. -/
  honours : Bool := true
  /-- A request the client gave up on is not stored later. An assumption about the network. -/
  noLateLanding : Bool := true
  /-- An edit takes a new key. A protection of the code. -/
  editTakesNewKey : Bool := true
  /-- The mark "may have landed" is on disk before a retry is sent. A protection of the code. -/
  marksRetry : Bool := true
  /-- A failed look-up keeps the save waiting. A protection of the code. -/
  lookupOrWait : Bool := true
  /-- No second flush, started before the mark, writes its older copy of the entry back over it.
  **Finding:** the code does not ensure this when two flushes overlap. -/
  oneFlush : Bool := true

structure S where
  rows      : List Row          -- on the server, newest first
  queued    : Bool
  ver       : Nat
  key       : Nat
  body      : Option Body       -- frozen with the key
  unknown   : Bool              -- `outcome_unknown`, on disk
  ready     : Bool              -- a flush holds it and is about to send
  earlier   : Bool              -- that flush's `earlierSend`: the mark it found, before its own
  unsettled : List Nat
  corrects  : List Nat
  wire      : Option Nat        -- stored by the server, answer on its way
  late      : List Row          -- given up by the client, may still arrive
  sent      : List (Nat × Body) -- every request ever made

def init : S := ⟨[], true, 0, 0, none, false, false, false, [], [], none, [], []⟩

def store (e : Env) (rows : List Row) (r : Row) : List Row :=
  if e.honours = true ∧ r.key ∈ rows.map (·.key) then rows else r :: rows

/-- Which of the unsettled versions the server holds. -/
def landed (s : S) : List Nat := s.unsettled.filter fun u => decide (u ∈ s.rows.map (·.key))

inductive Act where
  | prepare    -- a first attempt: look up, build the body, write it and the mark beside the key
  | lookupFails
  | retry      -- a later attempt: write the mark
  | skip       -- held back after all: its own mark comes off
  | send       -- the server stores it; the answer is on its way
  | answer
  | lose       -- no answer comes, and the flush says so on the entry
  | miss       -- sent, not stored, no answer
  | refuse     -- sent and refused
  | crash      -- the sender dies, before, during or after the send; nothing is recorded
  | edit
  | overwrite  -- an overlapping flush writes back the entry as it was before the mark
  | arrive     -- a late request lands
  deriving DecidableEq, Repr

def step (e : Env) (s : S) : Act → Option S
  | .prepare =>
    if s.queued = true ∧ s.body = none ∧ s.wire = none then
      let c := landed s ++ s.corrects
      some { s with body := some ⟨s.ver, c⟩, corrects := c, unsettled := [],
                    unknown := true, ready := true, earlier := false }
    else none
  | .lookupFails =>
    if s.queued = true ∧ s.body = none ∧ s.wire = none then
      if e.lookupOrWait then some s
      else some { s with body := some ⟨s.ver, s.corrects⟩, unsettled := [],
                         unknown := true, ready := true, earlier := false }
    else none
  | .retry =>
    if s.queued = true ∧ s.body ≠ none ∧ s.wire = none ∧ s.ready = false then
      some { s with earlier := s.unknown, unknown := s.unknown || e.marksRetry, ready := true }
    else none
  | .skip => if s.ready then some { s with ready := false, unknown := s.earlier } else none
  | .send => match s.ready, s.body with
    | true, some b =>
      some { s with rows := store e s.rows ⟨s.key, b⟩, wire := some s.key, sent := (s.key, b) :: s.sent,
                    ready := false }
    | _, _ => none
  | .answer => match s.wire with
    | some k =>
      if k = s.key then some { s with queued := false, wire := none }
      -- Edited meanwhile: the edit becomes a correction of what was stored.
      else some { s with corrects := k :: s.corrects, unsettled := s.unsettled.filter (· != k),
                         body := none, wire := none }
    | none => none
  -- What the flush records goes to the write it sent; an edit meanwhile is another write.
  | .lose => match s.wire with
    | some k => some { s with wire := none, unknown := if k = s.key then true else s.unknown }
    | none => none
  | .miss => match s.ready, s.body with
    | true, some b =>
      some { s with sent := (s.key, b) :: s.sent, ready := false, unknown := true,
                    late := if e.noLateLanding then s.late else ⟨s.key, b⟩ :: s.late }
    | _, _ => none
  -- A refusal says this send did not land, and nothing about the ones before it.
  | .refuse => match s.ready, s.body with
    | true, some b => some { s with sent := (s.key, b) :: s.sent, ready := false, unknown := s.earlier }
    | _, _ => none
  | .crash => some { s with ready := false, wire := none }
  | .edit =>
    if s.queued then
      some { s with ver := s.ver + 1, key := if e.editTakesNewKey then s.key + 1 else s.key,
                    unsettled := if s.unknown then s.key :: s.unsettled else s.unsettled,
                    body := none, unknown := false, ready := false }
    else none
  | .overwrite => if e.oneFlush then none else some { s with unknown := false }
  | .arrive => match s.late with
    | r :: rest => some { s with rows := store e s.rows r, late := rest }
    | [] => none

def run (e : Env) : S → List Act → Option S
  | s, [] => some s
  | s, a :: as => (step e s a).bind fun s' => run e s' as

inductive Reach (e : Env) : S → Prop
  | init : Reach e init
  | step (s s' : S) (a : Act) : Reach e s → step e s a = some s' → Reach e s'

/-! ### The proof

On a sound environment the server's rows form a chain: each newer row corrects the one before. -/

structure Sound (e : Env) : Prop where
  honours : e.honours = true
  noLateLanding : e.noLateLanding = true
  editTakesNewKey : e.editTakesNewKey = true
  marksRetry : e.marksRetry = true
  lookupOrWait : e.lookupOrWait = true
  oneFlush : e.oneFlush = true

def top (rows : List Row) : Option Nat := rows.head?.map (·.key)

def Chain : List Row → Prop
  | [] => True
  | r :: rest => (∀ h, top rest = some h → h ∈ r.body.sup) ∧ Chain rest

def NotThere (s : S) : Prop := ∀ r ∈ s.rows, r.key ≠ s.key

structure Inv (s : S) : Prop where
  chain  : Chain s.rows
  keys   : ∀ r ∈ s.rows, r.key ≤ s.key
  sups   : ∀ r ∈ s.rows, ∀ u ∈ r.body.sup, u < r.key
  late   : s.late = []
  older  : ∀ u, u ∈ s.unsettled ∨ u ∈ s.corrects → u < s.key
  /-- The newest row is one the client still knows about. -/
  linked : ∀ h, top s.rows = some h → (h = s.key ∧ s.unknown = true) ∨ h ∈ s.unsettled ∨ h ∈ s.corrects
  noBody : s.body = none → NotThere s ∧ s.unknown = false ∧ s.ready = false ∧ ∀ b, (s.key, b) ∉ s.sent
  body   : ∀ b, s.body = some b → b.ver = s.ver ∧ (∀ u ∈ b.sup, u < s.key) ∧
             (NotThere s ∧ (∀ h, top s.rows = some h → h ∈ b.sup) ∨ s.rows.head? = some ⟨s.key, b⟩)
  wire   : ∀ k, s.wire = some k → top s.rows = some k ∧ (k = s.key ∨ s.body = none)
  ready  : s.ready = true → s.queued = true ∧ s.wire = none ∧ s.unknown = true ∧ (s.earlier = true ∨ NotThere s)
  done   : s.queued = false → s.wire = none ∧ ∃ b, s.body = some b ∧ s.rows.head? = some ⟨s.key, b⟩
  sentLe : ∀ k b, (k, b) ∈ s.sent → k ≤ s.key
  sentB  : ∀ b, (s.key, b) ∈ s.sent → s.body = some b
  sent   : OneKeyOneBody s.sent

theorem top_mem (rows : List Row) (h : Nat) (ht : top rows = some h) : ∃ r ∈ rows, r.key = h := by
  cases rows with
  | nil => simp [top] at ht
  | cons r t => exact ⟨r, by simp, by simpa [top] using ht⟩

theorem inv_step (e : Env) (he : Sound e) (s s' : S) (a : Act) (hi : Inv s)
    (h : step e s a = some s') : Inv s' := by
  have e1 := he.honours
  have e2 := he.noLateLanding
  have e3 := he.editTakesNewKey
  have e4 := he.marksRetry
  have e5 := he.lookupOrWait
  have e6 := he.oneFlush
  have tm := top_mem s.rows
  have hi0 := hi
  obtain ⟨chain, keys, sups, late, older, linked, noBody, body, wire, ready, done, sentLe, sentB, sent⟩ := hi
  cases a with
  | prepare =>
    simp only [step] at h
    split at h
    · rename_i hc; cases h
      obtain ⟨hq, hb, hw⟩ := hc
      have hn := noBody hb
      have hc : ∀ h, top s.rows = some h → h ∈ landed s ++ s.corrects := by
        intro x hx
        obtain ⟨r, hr, hk⟩ := tm x hx
        rcases linked x hx with h | h | h
        · rw [hn.2.1] at h; simp at h
        · exact List.mem_append.mpr (Or.inl (List.mem_filter.mpr ⟨h, by simpa using ⟨r, hr, hk⟩⟩))
        · exact List.mem_append.mpr (Or.inr h)
      have ho : ∀ u ∈ landed s ++ s.corrects, u < s.key := by
        intro u hu; rcases List.mem_append.mp hu with h | h
        · exact older u (Or.inl (List.mem_filter.mp h).1)
        · exact older u (Or.inr h)
      refine ⟨chain, keys, sups, late, ?_, ?_, ?_, ?_, ?_, ?_, ?_, sentLe, ?_, sent⟩
      · intro u hu; rcases hu with h | h
        · simp at h
        · exact ho u h
      · intro x hx; exact Or.inr (Or.inr (hc x hx))
      · simp
      · intro b hb'; cases hb'; exact ⟨rfl, ho, Or.inl ⟨hn.1, hc⟩⟩
      · simp [hw]
      · intro _; exact ⟨hq, hw, rfl, Or.inr hn.1⟩
      · simp [hq]
      · intro b hb'; exact absurd hb' (hn.2.2.2 b)
    · cases h
  | lookupFails =>
    simp only [step, e5, ite_true] at h
    split at h
    · cases h; exact hi0
    · cases h
  | retry =>
    simp only [step, e4] at h
    split at h
    · rename_i hc; cases h
      obtain ⟨hq, hb, hw, hr⟩ := hc
      refine ⟨chain, keys, sups, late, older, ?_, ?_, body, wire, ?_, done, sentLe, sentB, sent⟩
      · intro x hx; have := linked x hx; simp; grind
      · intro h; exact absurd h hb
      · intro _; refine ⟨hq, hw, by simp, ?_⟩
        cases hB : s.body with
        | none => exact absurd hB hb
        | some b =>
          rcases (body b hB).2.2 with h | h
          · exact Or.inr h.1
          · left
            have ht : top s.rows = some s.key := by simp [top, h]
            rcases linked _ ht with h' | h' | h'
            · exact h'.2
            · have := older _ (Or.inl h'); omega
            · have := older _ (Or.inr h'); omega
    · cases h
  | skip =>
    simp only [step] at h
    split at h
    · rename_i hr; cases h
      have hR := ready hr
      refine ⟨chain, keys, sups, late, older, ?_, ?_, body, wire, by simp, done, sentLe, sentB, sent⟩
      · intro x hx
        obtain ⟨r, hr, hk⟩ := tm x hx
        have := linked x hx
        have := hR.2.2.2
        simp only [NotThere] at this
        grind
      · intro hb; rw [(noBody hb).2.2.1] at hr; cases hr
    · cases h
  | send =>
    simp only [step] at h
    split at h
    · rename_i b hr hb; cases h
      have hR := ready hr
      have hB := body b hb
      rcases hB.2.2 with ⟨hno, hsup⟩ | hhead
      · have hst : store e s.rows ⟨s.key, b⟩ = ⟨s.key, b⟩ :: s.rows := by
          simp only [store]; rw [ite_eq_right]; rintro ⟨_, hm⟩
          obtain ⟨r, hr, hk⟩ := List.mem_map.mp hm; exact hno r hr hk
        refine ⟨?_, ?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
        · exact ⟨hsup, chain⟩
        · grind
        · grind
        · intro x hx; left; exact ⟨by simpa [top] using hx.symm, hR.2.2.1⟩
        · grind
        · grind
        · simp [top]
        · simp
        · grind
        · grind
        · grind
        · grind [OneKeyOneBody]
      · have hst : store e s.rows ⟨s.key, b⟩ = s.rows := by
          simp only [store]; rw [ite_eq_left]; refine ⟨e1, List.mem_map.mpr ⟨⟨s.key, b⟩, ?_, rfl⟩⟩
          exact List.mem_of_mem_head? hhead
        have ht : top s.rows = some s.key := by simp [top, hhead]
        refine ⟨?_, ?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
        · exact chain
        · exact keys
        · exact sups
        · exact linked
        · grind
        · exact body
        · intro k hk; cases hk; exact ⟨ht, Or.inl rfl⟩
        · simp
        · grind
        · grind
        · grind
        · grind [OneKeyOneBody]
    · cases h
  | answer =>
    simp only [step] at h
    split at h
    · rename_i k hw
      have hW := wire k hw
      have hnr : s.ready = false := by
        cases hr : s.ready with
        | false => rfl
        | true => have := (ready hr).2.1; rw [hw] at this; cases this
      split at h
      · rename_i hk; cases h
        have hbody : ∃ b, s.body = some b ∧ s.rows.head? = some ⟨s.key, b⟩ := by
          obtain ⟨r, hr, hrk⟩ := tm k hW.1
          cases hb : s.body with
          | none => exact absurd (hrk.trans hk) ((noBody hb).1 r hr)
          | some b =>
            refine ⟨b, rfl, ?_⟩
            rcases (body b hb).2.2 with h | h
            · exact absurd (hrk.trans hk) (h.1 r hr)
            · exact h
        refine ⟨chain, keys, sups, late, older, linked, noBody, body, by simp, ?_, ?_, sentLe, sentB, sent⟩
        · simp [hnr]
        · intro _; exact ⟨rfl, hbody⟩
      · rename_i hk; cases h
        have hb : s.body = none := by grind
        have hn := noBody hb
        have hlt : k < s.key := by
          obtain ⟨r, hr, hrk⟩ := tm k hW.1
          have := keys r hr; omega
        refine ⟨chain, keys, sups, late, ?_, ?_, ?_, by simp, by simp, ?_, ?_, sentLe, ?_, sent⟩
        · intro u hu; have := older u; grind
        · intro x hx; right; right; rw [hW.1] at hx; cases hx; simp
        · intro _; exact hn
        · simp [hnr]
        · intro hq; obtain ⟨_, b, h, _⟩ := done hq; rw [hb] at h; cases h
        · intro b hb'; exact absurd hb' (hn.2.2.2 b)
    · cases h
  | lose =>
    simp only [step] at h
    split at h
    · rename_i k hw; cases h
      have hW := wire k hw
      refine ⟨chain, keys, sups, late, older, ?_, ?_, body, by simp, ?_, ?_, sentLe, sentB, sent⟩
      · intro x hx; have := linked x hx; grind
      · intro hb
        obtain ⟨r, hr, hrk⟩ := tm k hW.1
        have hn := noBody hb
        have : k ≠ s.key := fun h => hn.1 r hr (hrk.trans h)
        simpa [this, NotThere] using hn
      · intro hr; have := (ready hr).2.1; rw [hw] at this; cases this
      · intro hq; exact ⟨rfl, (done hq).2⟩
    · cases h
  | miss =>
    simp only [step] at h
    split at h
    · rename_i b hr hb; cases h
      have hR := ready hr
      refine ⟨chain, keys, sups, ?_, older, ?_, ?_, body, wire, by simp, done, ?_, ?_, ?_⟩
      · simp [e2, late]
      · intro x hx; have := linked x hx; grind
      · intro h; rw [hb] at h; cases h
      · grind
      · grind
      · grind [OneKeyOneBody]
    · cases h
  | refuse =>
    simp only [step] at h
    split at h
    · rename_i b hr hb; cases h
      have hR := ready hr
      refine ⟨chain, keys, sups, late, older, ?_, ?_, body, wire, by simp, done, ?_, ?_, ?_⟩
      · intro x hx
        obtain ⟨r, hr, hk⟩ := tm x hx
        have := linked x hx
        have := hR.2.2.2
        simp only [NotThere] at this
        grind
      · intro h; rw [hb] at h; cases h
      · grind
      · grind
      · grind [OneKeyOneBody]
    · cases h
  | crash =>
    cases h
    refine ⟨chain, keys, sups, late, older, linked, ?_, body, by simp, by simp, ?_, sentLe, sentB, sent⟩
    · intro hb; have := noBody hb; exact ⟨this.1, this.2.1, rfl, this.2.2.2⟩
    · intro hq; exact ⟨rfl, (done hq).2⟩
  | edit =>
    simp only [step, e3, ite_true] at h
    split at h
    · rename_i hq; cases h
      refine ⟨chain, ?_, sups, late, ?_, ?_, ?_, by simp, ?_, by simp, ?_, ?_, ?_, sent⟩
      · intro r hr; have := keys r hr; simp only; omega
      · intro u hu; have := older u; simp only at hu ⊢; split at hu <;> grind
      · intro x hx; have := linked x hx; simp only; split <;> grind
      · intro _; refine ⟨?_, rfl, rfl, ?_⟩
        · intro r hr; have := keys r hr; simp only; omega
        · intro b hb; have := sentLe _ _ hb; simp only at this; omega
      · intro k hk; exact ⟨(wire k hk).1, Or.inr rfl⟩
      · intro h; simp only at h; rw [hq] at h; cases h
      · intro k b hb; have := sentLe k b hb; simp only; omega
      · intro b hb; have := sentLe _ _ hb; simp only at this; omega
    · cases h
  | overwrite => simp [step, e6] at h
  | arrive => simp [step, late] at h

theorem inv_reach (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : Inv s := by
  induction hr with
  | init => constructor <;> simp [init, Chain, top, OneKeyOneBody, NotThere]
  | step s s' a _ h ih => exact inv_step e he s s' a ih h

theorem chain_live (rows : List Row) (hc : Chain rows) (r : Row) (hr : Live rows r) :
    rows.head? = some r := by
  induction rows with
  | nil => simp [Live] at hr
  | cons x t ih =>
    obtain ⟨hm, hl⟩ := hr
    rcases List.mem_cons.mp hm with rfl | hm
    · rfl
    · have := ih hc.2 ⟨hm, fun r' h' => hl r' (List.mem_cons_of_mem _ h')⟩
      exact absurd (hc.1 r.key (by simp [top, this])) (hl x (by simp))

/-- **Never doubled.** Whatever is lost, refused, retried, edited or crashed, the server never
holds two live copies of the memory. -/
theorem never_two_live (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : NeverTwoLive s.rows := by
  intro r r' h h'
  have hc := (inv_reach e he s hr).chain
  have h1 := chain_live _ hc r h
  rw [chain_live _ hc r' h'] at h1
  exact (Option.some.inj h1).symm

/-- **One key, one body**, over every request ever made. -/
theorem one_key_one_body (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : OneKeyOneBody s.sent :=
  (inv_reach e he s hr).sent

/-- **Never lost.** A memory that is not queued any more is on the server in its latest version,
and that row is live. -/
theorem off_the_queue_is_delivered (e : Env) (he : Sound e) (s : S) (hr : Reach e s)
    (hq : s.queued = false) : ∃ r, Live s.rows r ∧ r.body.ver = s.ver := by
  have hi := inv_reach e he s hr
  obtain ⟨_, b, hb, hh⟩ := hi.done hq
  refine ⟨_, ⟨List.mem_of_mem_head? hh, fun r' hr' hu => ?_⟩, (hi.body b hb).1⟩
  have h1 := hi.sups r' hr' _ hu
  have h2 := hi.keys r' hr'
  simp only at h1; omega

/-! ### Not vacuous, and every switch is needed

`see` gives the server's rows as (key, version, corrects), newest first, and whether it is still
queued. Two rows that nobody corrects are two live copies. -/

def see (e : Env) (as : List Act) : Option (List (Nat × Nat × List Nat) × Bool) :=
  (run e init as).map fun s => (s.rows.map fun r => (r.key, r.body.ver, r.body.sup), s.queued)

/-- A lost answer, then an edit. Two kills after the send, then a retry. An edit on the wire. An
attempt that never landed, then an edit. Two versions that both landed unheard. -/
theorem delivers :
    see {} [.prepare, .send, .lose, .edit, .prepare, .send, .answer] = some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .send, .crash, .retry, .send, .crash, .retry, .send, .answer] = some ([(0, 0, [])], false) ∧
    see {} [.prepare, .send, .edit, .answer, .prepare, .send, .answer] = some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .miss, .edit, .prepare, .send, .answer] = some ([(1, 1, [])], false) ∧
    see {} [.prepare, .send, .lose, .edit, .prepare, .send, .lose, .edit, .lookupFails, .prepare, .send, .answer] =
      some ([(2, 2, [1, 0]), (1, 1, [0]), (0, 0, [])], false) := by
  refine ⟨?_, ?_, ?_, ?_, ?_⟩ <;> decide

/-- The two gaps of the first 0.25 model, closed: refused, then stored unheard, then edited; and
killed after the send, then refused, then edited. The edit corrects what landed. -/
theorem closed_gaps :
    see {} [.prepare, .refuse, .retry, .send, .lose, .edit, .prepare, .send, .answer] =
      some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .send, .crash, .retry, .refuse, .edit, .prepare, .send, .answer] =
      some ([(1, 1, [0]), (0, 0, [])], false) := by
  refine ⟨?_, ?_⟩ <;> decide

/-- Needed: the mark before a retry. Refused, sent again, edited while the answer is out, lost. -/
theorem unmarked_retry_doubles :
    see { marksRetry := false } [.prepare, .refuse, .retry, .send, .edit, .lose, .prepare, .send, .answer] =
      some ([(1, 1, []), (0, 0, [])], false) := by decide

/-- **Finding (replayed on real code).** Two flushes overlap on a save that was refused before. The
second writes its older copy back over the first one's mark. Then as above: two live copies. -/
theorem overlapping_flush_doubles :
    see { oneFlush := false } [.prepare, .refuse, .retry, .send, .overwrite, .edit, .lose, .prepare, .send, .answer] =
      some ([(1, 1, []), (0, 0, [])], false) := by decide

/-- Needed: a failed look-up is not "nothing there". -/
theorem failed_lookup_doubles :
    see { lookupOrWait := false } [.prepare, .send, .lose, .edit, .lookupFails, .send, .answer] =
      some ([(1, 1, []), (0, 0, [])], false) := by decide

/-- The first request arrives after the look-up. Nothing on the client can rule this out. -/
theorem late_landing_doubles :
    see { noLateLanding := false } [.prepare, .miss, .edit, .prepare, .send, .answer, .arrive] =
      some ([(0, 0, []), (1, 1, [])], false) := by decide

/-- A server that ignores keys keeps one row per request. -/
theorem ignoring_server_doubles :
    see { honours := false } [.prepare, .send, .lose, .retry, .send, .answer] =
      some ([(0, 0, []), (0, 0, [])], false) := by decide

/-- An edit under the old key: the server keeps the old text, and the edit is lost. -/
theorem same_key_edit_lost :
    (run { editTakesNewKey := false } init [.prepare, .send, .lose, .edit, .prepare, .send, .answer]).map
      (fun s => (s.queued, s.ver, s.rows.map (·.body.ver))) = some (false, 1, [0]) := by decide

/-! ## 3. Progress

One entry over the attempts made on it. `FAILURE_POLICY` sorts every failure into these classes. -/

namespace Progress

inductive Reply where
  | stored
  /-- 401, 403, 404, 410, 409 without an id, any other 4xx, a request that cannot be built, or a
  correction whose target is neither here nor known on the server. The look-up before an edited
  save can be refused too. -/
  | refused
  /-- 500 and other 5xx, or an unusable answer: the cause may be this write. -/
  | failing
  /-- No answer, timeout, cut, 408/425/429, 502 to 504: the cause is the host. -/
  | noAnswer
  /-- Not sent: the save it corrects is itself still queued. -/
  | waiting
  deriving DecidableEq, Repr

def Reply.answered : Reply → Bool
  | .stored | .refused | .failing => true
  | _ => false

inductive St where
  | delivered
  | needsAction
  | retrying (failures : Nat)
  deriving DecidableEq, Repr

def limit : Nat := 5

/-- No answer keeps the count of failures; it does not restart it. -/
def next : St → Reply → St
  | .retrying _, .stored => .delivered
  | .retrying _, .refused => .needsAction
  | .retrying n, .failing => if n + 1 ≥ limit then .needsAction else .retrying (n + 1)
  | s, _ => s

def after (f : Nat → Reply) : Nat → St
  | 0 => .retrying 0
  | n + 1 => next (after f n) (f n)

/-- Delivered, or listed as needing a person. -/
def Settled (f : Nat → Reply) : Prop := ∃ n, after f n = .delivered ∨ after f n = .needsAction

theorem unsettled_retrying (f : Nat → Reply) (h : ¬ Settled f) (n : Nat) : ∃ m, after f n = .retrying m := by
  cases hs : after f n with
  | delivered => exact absurd ⟨n, Or.inl hs⟩ h
  | needsAction => exact absurd ⟨n, Or.inr hs⟩ h
  | retrying m => exact ⟨m, rfl⟩

/-- One clear answer settles it, whatever came before. -/
theorem clear_answer_settles (f : Nat → Reply) (n : Nat) (h : f n = .stored ∨ f n = .refused) : Settled f := by
  refine Classical.byContradiction fun hno => ?_
  obtain ⟨m, hm⟩ := unsettled_retrying f hno n
  refine hno ⟨n + 1, ?_⟩
  rcases h with h | h <;> simp [after, next, hm, h]

/-- While it is unsettled the count never falls. -/
theorem count_grows (f : Nat → Reply) (hno : ¬ Settled f) (c n : Nat) (h : ∃ m, c ≤ m ∧ after f n = .retrying m) :
    ∀ d, ∃ m, c ≤ m ∧ after f (n + d) = .retrying m := by
  intro d
  induction d with
  | zero => exact h
  | succ d ih =>
    obtain ⟨m, hc, hm⟩ := ih
    obtain ⟨m', hm'⟩ := unsettled_retrying f hno (n + d + 1)
    refine ⟨m', ?_, hm'⟩
    have hs : after f (n + d + 1) = next (.retrying m) (f (n + d)) := by rw [after, hm]
    rw [hm'] at hs
    cases hr : f (n + d) <;> simp only [hr, next] at hs
    · cases hs
    · cases hs
    · split at hs
      · cases hs
      · cases hs; omega
    · cases hs; exact hc
    · cases hs; exact hc

/-- **Progress.** If the server answers again and again, however long the gaps, the save is
delivered or reported as needing action. -/
theorem eventually_settled (f : Nat → Reply) (h : ∀ N, ∃ n, N ≤ n ∧ (f n).answered = true) : Settled f := by
  refine Classical.byContradiction fun hno => ?_
  have reach : ∀ c, ∃ n m, c ≤ m ∧ after f n = .retrying m := by
    intro c
    induction c with
    | zero => exact ⟨0, 0, Nat.le_refl _, rfl⟩
    | succ c ih =>
      obtain ⟨n, m, hc, hm⟩ := ih
      obtain ⟨n', hn, ha⟩ := h n
      obtain ⟨m', hc', hm'⟩ := count_grows f hno c n ⟨m, hc, hm⟩ (n' - n)
      rw [show n + (n' - n) = n' by omega] at hm'
      have hf : f n' = .failing := by
        cases hr : f n' with
        | stored => exact absurd (clear_answer_settles f n' (Or.inl hr)) hno
        | refused => exact absurd (clear_answer_settles f n' (Or.inr hr)) hno
        | failing => rfl
        | noAnswer => rw [hr] at ha; cases ha
        | waiting => rw [hr] at ha; cases ha
      obtain ⟨m2, hm2⟩ := unsettled_retrying f hno (n' + 1)
      have hs : after f (n' + 1) = next (.retrying m') .failing := by rw [after, hm', hf]
      rw [hm2] at hs
      simp only [next] at hs
      split at hs
      · cases hs
      · cases hs; exact ⟨n' + 1, m' + 1, by omega, hm2⟩
  obtain ⟨n, m, hc, hm⟩ := reach limit
  obtain ⟨n', hn, ha⟩ := h n
  obtain ⟨m', hc', hm'⟩ := count_grows f hno limit n ⟨m, hc, hm⟩ (n' - n)
  rw [show n + (n' - n) = n' by omega] at hm'
  refine hno ⟨n' + 1, ?_⟩
  have hl : m' + 1 ≥ limit := by omega
  cases hr : f n' <;> simp_all [after, next, Reply.answered]

/-- A host that fails on the write and drops out in turn is reported. Until December it was not. -/
theorem alternating_settles : Settled fun n => if n % 2 = 0 then .failing else .noAnswer := by
  refine eventually_settled _ fun N => ⟨2 * N, by omega, ?_⟩
  simp [Reply.answered]

/-- Needed: a server that answers. -/
theorem silence_never_settles : ¬ Settled fun _ => .noAnswer := by
  have h : ∀ n, after (fun _ => .noAnswer) n = .retrying 0 := by
    intro n
    induction n with
    | zero => rfl
    | succ n ih => simp only [after, ih, next]
  rintro ⟨n, hn⟩
  rw [h n] at hn; rcases hn with hn | hn <;> cases hn

/-! ### A save that waits for another

`f i` is the history of save `i`; `dep i` is the queued save it corrects. -/

/-- Settled, or waiting for a save of which this is true. -/
inductive Told (f : Nat → Nat → Reply) (dep : Nat → Option Nat) : Nat → Prop
  | settled (i : Nat) : Settled (f i) → Told f dep i
  | waits (i j : Nat) : dep i = some j → Told f dep j → Told f dep i

theorem delivered_stays (f : Nat → Reply) (n : Nat) (h : after f n = .delivered) (d : Nat) :
    after f (n + d) = .delivered := by
  induction d with
  | zero => exact h
  | succ d ih => rw [← Nat.add_assoc, after, ih]; rfl

/-- **No save waits unnoticed.** Saves wait only for earlier ones and only until those are
delivered. On a server that keeps answering, each is settled, or what it waits for is. -/
theorem waiting_is_told (f : Nat → Nat → Reply) (dep : Nat → Option Nat)
    (earlier : ∀ i j, dep i = some j → j < i)
    (only : ∀ i n, f i n = .waiting → ∃ j, dep i = some j ∧ after (f j) n ≠ .delivered)
    (server : ∀ i N, ∃ n, N ≤ n ∧ f i n ≠ .noAnswer) (i : Nat) : Told f dep i := by
  induction i using Nat.strongRecOn with
  | _ i ih =>
    have go : (∃ N, ∀ n, N ≤ n → f i n ≠ .waiting) → Told f dep i := by
      rintro ⟨N, hN⟩
      refine .settled i (eventually_settled _ fun M => ?_)
      obtain ⟨n, hn, ha⟩ := server i (max N M)
      refine ⟨n, by omega, ?_⟩
      have := hN n (by omega)
      cases hr : f i n <;> simp_all [Reply.answered]
    cases hd : dep i with
    | none => exact go ⟨0, fun n _ hw => by obtain ⟨j, hj, _⟩ := only i n hw; rw [hd] at hj; cases hj⟩
    | some j =>
      by_cases hdel : ∃ n, after (f j) n = .delivered
      · obtain ⟨n0, h0⟩ := hdel
        refine go ⟨n0, fun n hn hw => ?_⟩
        obtain ⟨j', hj, hne⟩ := only i n hw
        rw [hd] at hj; cases hj
        have := delivered_stays (f j) n0 h0 (n - n0)
        rw [show n0 + (n - n0) = n by omega] at this
        exact hne this
      · exact .waits i j hd (ih j (earlier i j hd))

end Progress

end PlurSpec.OutboxQueue
