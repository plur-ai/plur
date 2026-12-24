/-!
# OutboxQueue — a waiting team save: two files, one server, edits, crashes

Four questions about one memory on its way to a team server, each with its property first.
1. **The move between `engrams.yaml` and `outbox.yaml`.** Wherever a crash falls, a reader sees
   the memory as it was before the move or as it is after it, never zero times and never twice.
2. **Delivery.** On a server that honours idempotency keys: never two live copies; one key always
   carries one body; the save leaves the queue only when the server holds its latest text.
3. **Withdrawal.** After it, the server copy is gone or the removal is still listed. Only a row
   stored under our own key is ever corrected or removed.
4. **Progress.** If the server eventually answers, the save is delivered or a person is told.

Covers `outbox-store.ts`, `outbox-write.ts`, `remote-failure.ts`, `outbox-claims.ts`,
`outbox-push.ts` (which holds the push right after a save, `launchImmediateOutboxPush`),
`outbox-flush.ts` and `plur/outbox.ts`.

Checked against 0.25.1 structural slim-down (wave 2): still holds. `outbox-store.ts`
restored `inSavedOrder()` in `compose()` so queued rows and primary rows preserve
chronological save order; `plur/outbox.ts` was decomposed into `outbox-claims.ts`,
`outbox-push.ts` (shared `reconcileDeliveredRow` + `launchImmediateOutboxPush`),
`outbox-flush.ts`, and a thin facade with no change to move, delivery, withdrawal,
or progress invariants.

Checked against 0.25.1 structural slim-down (wave 3): still holds. `plur/outbox.ts`
re-exports `queueRetireRemote`, `stillQueued`, and `stillQueuedFor` from
`outbox-push.ts` (replacing forwarding wrappers on `Plur`); no outbox logic changed.

Checked against 0.25.1 structural slim-down (wave 2a-1): still holds. `outbox-flush.ts`
was decomposed into `outbox/{types,inspect,select,retire-pass,push-pass,merge-back}.ts`
with explicit typed state and `remote-failure.ts` reads `RemoteHttpError.serverCode`
(preserving identical HTTP failure classification); key-before-POST, claim exclusion,
withdrawal, retirement, and locked merge-back semantics are unchanged.

Checked against 0.26.0 pre-release audit fix (`unsent-content.ts`): still holds and
strengthens `Moves.NotLost`. Custom `structured_data` keys are now qualified as
`structured_data.<key>` (keeping built-in `body`/`outcome` unqualified) and numeric/boolean
values count as content, so custom keys that collide with top-level wire/label keys or hold
numeric/boolean values are reported by `unsentContent`/`lacksContent` and hashed by
`movedContent` rather than dropped on move.

How the model reads the code: one memory, one target server, edits that change its text. Pushes
do not overlap (`WritePath.claimed_at_most_once_across_processes`). Store writes are atomic and
under the lock (`SaveDurable.lean`).

Replayed on real code:
* part 1: `outbox-per-machine.test.ts` ("a crash before, during or after any write of the move
  loses and duplicates nothing", "a delivered write that a merge brings back is not sent again",
  "a write forgotten on another machine is not sent from this one");
* part 2: `outbox-stable-write.test.ts` (a lost answer and two retries; an edit on the wire; an
  edit after a lost answer), `outbox-retry-decisions.test.ts`, `outbox-claim-races.test.ts`;
* part 3: `outbox-withdrawn.test.ts`;
* part 4: `outbox-needs-action.test.ts`.

* the steps added in December: `outbox-unknown-outcome.test.ts` (a retry is marked, a kill after
  the send, a failed or short look-up, two versions that both landed, an edited correction, a target
  that is gone, a host alternating between 500 and no answer).

A body kept for a retry is scanned again before it is sent; one the scope's rules forbid now is
replaced like an edit.

Not tied to code: that flushes keep running, that a lapsed claim's push has ended, a change of
scope or server, a pin or commitment change (it keeps its key), and two queued saves that correct
each other. A 429, 408, 425 or 503 is taken to mean the server did not store the request.
Part 3 takes the server's list as complete and final: a copy held for review and left out of the
list, and a request that lands after its sender gave up or died and the look-up was made, are
outside it. So are a move, and a retirement by update, in a store that is not PLUR's own file
store. A move to a team scope is in it too: its key is on record before the request
(`move-record.ts`), and a withdrawal of a memory still in the store turns the record into a removal.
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
  /-- A send is counted on disk before it is made. A protection of the code. -/
  countsFirst : Bool := true
  /-- A failed look-up keeps the save waiting. A protection of the code. -/
  lookupOrWait : Bool := true
  /-- A flush adds its result to the entry on disk, not to the copy it read. A protection of the code. -/
  addsOnDisk : Bool := true

structure S where
  rows      : List Row          -- on the server, newest first
  queued    : Bool
  ver       : Nat
  key       : Nat
  body      : Option Body       -- frozen with the key
  sends     : Nat               -- sends counted under this key, on disk
  notStored : Nat               -- of those, known not to have been stored
  hands     : Nat               -- counted by a flush (any number of them) and not made yet
  unsettled : List Nat
  corrects  : List Nat
  wire      : Option Nat        -- stored by the server, answer on its way
  late      : List Row          -- given up by the client, may still arrive
  sent      : List (Nat × Body) -- every request ever made

def init : S := ⟨[], true, 0, 0, none, 0, 0, 0, [], [], none, [], []⟩

def store (e : Env) (rows : List Row) (r : Row) : List Row :=
  if e.honours = true ∧ r.key ∈ rows.map (·.key) then rows else r :: rows

/-- `mayHaveLanded`. -/
def S.open_ (s : S) : Bool := decide (s.notStored < s.sends)

/-- Which of the unsettled versions the server holds. Found by key, never by text. -/
def landed (s : S) : List Nat := s.unsettled.filter fun u => decide (u ∈ s.rows.map (·.key))

inductive Act where
  | prepare    -- a first attempt: look up, build the body, write it beside the key, count the send
  | lookupFails
  | count      -- a later attempt, by this flush or another one: count the send
  | skip       -- held back after all: its count is taken back
  | send       -- the server stores it; the answer is on its way
  | answer
  | lose       -- no answer comes, or the sender died
  | miss       -- sent, not stored, no answer
  | refuse     -- sent and refused
  | crash      -- a flush dies between its count and its send
  | edit
  | overwrite  -- a flush writes back the counts as it read them, before the last one
  | arrive     -- a late request lands
  deriving DecidableEq, Repr

def step (e : Env) (s : S) : Act → Option S
  | .prepare =>
    if s.queued = true ∧ s.body = none ∧ s.wire = none then
      let c := landed s ++ s.corrects
      some { s with body := some ⟨s.ver, c⟩, corrects := c, unsettled := [], sends := 1, notStored := 0, hands := 1 }
    else none
  | .lookupFails =>
    if s.queued = true ∧ s.body = none ∧ s.wire = none then
      if e.lookupOrWait then some s
      else some { s with body := some ⟨s.ver, s.corrects⟩, unsettled := [], sends := 1, notStored := 0, hands := 1 }
    else none
  | .count =>
    if s.queued = true ∧ s.body ≠ none then
      some { s with sends := if e.countsFirst then s.sends + 1 else s.sends, hands := s.hands + 1 }
    else none
  | .skip => if 0 < s.hands then some { s with hands := s.hands - 1, sends := s.sends - 1 } else none
  -- One push at a time: the claim.
  | .send => match s.body, s.wire with
    | some b, none =>
      if s.queued = true ∧ 0 < s.hands then
        some { s with rows := store e s.rows ⟨s.key, b⟩, wire := some s.key, sent := (s.key, b) :: s.sent,
                      hands := s.hands - 1 }
      else none
    | _, _ => none
  | .answer => match s.wire with
    | some k =>
      if k = s.key then some { s with queued := false, wire := none }
      -- Edited meanwhile: the edit becomes a correction of what was stored.
      else some { s with corrects := k :: s.corrects, unsettled := s.unsettled.filter (· != k),
                         body := none, wire := none }
    | none => none
  -- The count stays, so nothing needs to be recorded.
  | .lose => match s.wire with
    | some _ => some { s with wire := none }
    | none => none
  | .miss => match s.body, s.wire with
    | some b, none =>
      if s.queued = true ∧ 0 < s.hands then
        some { s with sent := (s.key, b) :: s.sent, hands := s.hands - 1,
                      late := if e.noLateLanding then s.late else ⟨s.key, b⟩ :: s.late }
      else none
    | _, _ => none
  -- A refusal says this send did not land, and nothing about the others.
  | .refuse => match s.body, s.wire with
    | some b, none =>
      if s.queued = true ∧ 0 < s.hands then
        some { s with sent := (s.key, b) :: s.sent, hands := s.hands - 1, notStored := s.notStored + 1 }
      else none
    | _, _ => none
  | .crash => if 0 < s.hands then some { s with hands := s.hands - 1 } else none
  | .edit =>
    if s.queued then
      some { s with ver := s.ver + 1, key := if e.editTakesNewKey then s.key + 1 else s.key,
                    unsettled := if s.open_ then s.key :: s.unsettled else s.unsettled,
                    body := none, sends := 0, notStored := 0, hands := 0 }
    else none
  | .overwrite => if e.addsOnDisk then none else some { s with sends := s.sends - 1 }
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
  countsFirst : e.countsFirst = true
  lookupOrWait : e.lookupOrWait = true
  addsOnDisk : e.addsOnDisk = true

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
  /-- Counts in hand and counts of a stored send are never written off. -/
  counts : s.notStored + s.hands ≤ s.sends
  landed : ∀ r ∈ s.rows, r.key = s.key → s.notStored + s.hands < s.sends
  /-- The client knows about every row of this memory on the server. -/
  known  : ∀ r ∈ s.rows, r.key = s.key ∨ r.key ∈ s.unsettled ∨ r.key ∈ s.corrects
  noBody : s.body = none → NotThere s ∧ s.sends = 0 ∧ ∀ b, (s.key, b) ∉ s.sent
  body   : ∀ b, s.body = some b → b.ver = s.ver ∧ (∀ u ∈ b.sup, u < s.key) ∧
             (NotThere s ∧ (∀ h, top s.rows = some h → h ∈ b.sup) ∨ s.rows.head? = some ⟨s.key, b⟩)
  wire   : ∀ k, s.wire = some k → top s.rows = some k ∧ (k = s.key ∨ s.body = none)
  done   : s.queued = false → s.wire = none ∧ ∃ b, s.body = some b ∧ s.rows.head? = some ⟨s.key, b⟩
  sentLe : ∀ k b, (k, b) ∈ s.sent → k ≤ s.key
  sentB  : ∀ b, (s.key, b) ∈ s.sent → s.body = some b
  sent   : OneKeyOneBody s.sent
  /-- What a body corrects was stored under a key of this client. -/
  ownC   : ∀ u ∈ s.corrects, ∃ r ∈ s.rows, r.key = u
  ownB   : ∀ b, s.body = some b → ∀ u ∈ b.sup, ∃ r ∈ s.rows, r.key = u
  ownR   : ∀ r ∈ s.rows, ∀ u ∈ r.body.sup, ∃ r' ∈ s.rows, r'.key = u

theorem top_mem (rows : List Row) (h : Nat) (ht : top rows = some h) : ∃ r ∈ rows, r.key = h := by
  cases rows with
  | nil => simp [top] at ht
  | cons r t => exact ⟨r, by simp, by simpa [top] using ht⟩

/-- Steps that touch only the counts and the log of requests. -/
theorem inv_counts (s : S) (hi : Inv s) (sends notStored hands : Nat) (sent : List (Nat × Body))
    (hc : notStored + hands ≤ sends)
    (hl : ∀ r ∈ s.rows, r.key = s.key → notStored + hands < sends)
    (hb : s.body ≠ none)
    (hs : sent = s.sent ∨ ∃ b, s.body = some b ∧ sent = (s.key, b) :: s.sent) :
    Inv { s with sends := sends, notStored := notStored, hands := hands, sent := sent } := by
  obtain ⟨chain, keys, sups, late, older, _, _, known, noBody, body, wire, done, sentLe, sentB, sent0, ownC, ownB, ownR⟩ := hi
  refine ⟨chain, keys, sups, late, older, hc, hl, known, fun h => absurd h hb, body, wire, done, ?_, ?_, ?_, ownC, ownB, ownR⟩
  · intro k b; have := sentLe k b; simp only; grind
  · intro b; have := sentB b; simp only; grind
  · rcases hs with rfl | ⟨b, hb', rfl⟩
    · exact sent0
    · intro k c c' h h'; have := sent0 k c c'; have := sentB c; have := sentB c'; grind

theorem inv_step (e : Env) (he : Sound e) (s s' : S) (a : Act) (hi : Inv s)
    (h : step e s a = some s') : Inv s' := by
  have e1 := he.honours
  have e2 := he.noLateLanding
  have e3 := he.editTakesNewKey
  have e4 := he.countsFirst
  have e5 := he.lookupOrWait
  have e6 := he.addsOnDisk
  have tm := top_mem s.rows
  have hi0 := hi
  have hbz : 0 < s.hands → s.body ≠ none := by
    intro h0 hb; have := (hi.noBody hb).2.1; have := hi.counts; omega
  obtain ⟨chain, keys, sups, late, older, counts, landed_, known, noBody, body, wire, done, sentLe, sentB, sent, ownC, ownB, ownR⟩ := hi
  cases a with
  | prepare =>
    simp only [step] at h
    split at h
    · rename_i hc; cases h
      obtain ⟨hq, hb, hw⟩ := hc
      have hn := noBody hb
      have hc : ∀ r ∈ s.rows, r.key ∈ landed s ++ s.corrects := by
        intro r hr
        rcases known r hr with h | h | h
        · exact absurd h (hn.1 r hr)
        · exact List.mem_append.mpr (Or.inl (List.mem_filter.mpr ⟨h, by simpa using ⟨r, hr, rfl⟩⟩))
        · exact List.mem_append.mpr (Or.inr h)
      have ho : ∀ u ∈ landed s ++ s.corrects, u < s.key := by
        intro u hu; rcases List.mem_append.mp hu with h | h
        · exact older u (Or.inl (List.mem_filter.mp h).1)
        · exact older u (Or.inr h)
      have hown : ∀ u ∈ landed s ++ s.corrects, ∃ r ∈ s.rows, r.key = u := by
        intro u hu; rcases List.mem_append.mp hu with h | h
        · simpa using (List.mem_filter.mp h).2
        · exact ownC u h
      refine ⟨chain, keys, sups, late, ?_, by simp, ?_, ?_, by simp, ?_, ?_, ?_, sentLe, ?_, sent, hown, ?_, ownR⟩
      · intro u hu; rcases hu with h | h
        · simp at h
        · exact ho u h
      · intro r hr hk; exact absurd hk (hn.1 r hr)
      · intro r hr; exact Or.inr (Or.inr (hc r hr))
      · intro b hb'; cases hb'
        refine ⟨rfl, ho, Or.inl ⟨hn.1, fun x hx => ?_⟩⟩
        obtain ⟨r, hr, hk⟩ := tm x hx; exact hk ▸ hc r hr
      · simp [hw]
      · simp [hq]
      · intro b hb'; exact absurd hb' (hn.2.2 b)
      · intro b hb'; cases hb'; exact hown
    · cases h
  | lookupFails =>
    simp only [step, e5, ite_true] at h
    split at h
    · cases h; exact hi0
    · cases h
  | count =>
    simp only [step, e4, ite_true] at h
    split at h
    · rename_i hc; cases h
      exact inv_counts s hi0 _ _ _ _ (by omega) (fun r hr hk => by have := landed_ r hr hk; omega) hc.2 (Or.inl rfl)
    · cases h
  | skip =>
    simp only [step] at h
    split at h
    · rename_i h0; cases h
      exact inv_counts s hi0 _ _ _ _ (by omega) (fun r hr hk => by have := landed_ r hr hk; omega) (hbz h0) (Or.inl rfl)
    · cases h
  | crash =>
    simp only [step] at h
    split at h
    · rename_i h0; cases h
      exact inv_counts s hi0 _ _ _ _ (by omega) (fun r hr hk => by have := landed_ r hr hk; omega) (hbz h0) (Or.inl rfl)
    · cases h
  | miss =>
    simp only [step, e2, ite_true] at h
    split at h
    · rename_i b hb hw
      split at h
      · rename_i h0; cases h
        exact inv_counts s hi0 _ _ _ _ (by omega) (fun r hr hk => by have := landed_ r hr hk; omega) (hbz h0.2) (Or.inr ⟨b, hb, rfl⟩)
      · cases h
    · cases h
  | refuse =>
    simp only [step] at h
    split at h
    · rename_i b hb hw
      split at h
      · rename_i h0; cases h
        exact inv_counts s hi0 _ _ _ _ (by omega) (fun r hr hk => by have := landed_ r hr hk; omega) (hbz h0.2) (Or.inr ⟨b, hb, rfl⟩)
      · cases h
    · cases h
  | send =>
    simp only [step] at h
    split at h
    · rename_i b hb hw
      split at h
      · rename_i h0; cases h
        have hB := body b hb
        have hb0 := ownB b hb
        rcases hB.2.2 with ⟨hno, hsup⟩ | hhead
        · have hst : store e s.rows ⟨s.key, b⟩ = ⟨s.key, b⟩ :: s.rows := by
            simp only [store]; rw [ite_eq_right]; rintro ⟨_, hm⟩
            obtain ⟨r, hr, hk⟩ := List.mem_map.mp hm; exact hno r hr hk
          have up : ∀ u, (∃ r ∈ s.rows, r.key = u) → ∃ r ∈ (⟨s.key, b⟩ :: s.rows : List Row), r.key = u :=
            fun u ⟨r, hr, hk⟩ => ⟨r, List.mem_cons_of_mem _ hr, hk⟩
          refine ⟨?_, ?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
          · exact ⟨hsup, chain⟩
          · grind
          · grind
          · omega
          · intro _ _ _; omega
          · intro r hr; rcases List.mem_cons.mp hr with rfl | hr
            · exact Or.inl rfl
            · exact known r hr
          · intro h; rw [hb] at h; cases h
          · intro b' hb'; rw [hb] at hb'; cases hb'; exact ⟨hB.1, hB.2.1, Or.inr rfl⟩
          · simp [top]
          · intro hq; rw [h0.1] at hq; cases hq
          · grind
          · grind
          · grind [OneKeyOneBody]
          · exact fun u hu => up u (ownC u hu)
          · exact fun b' hb' u hu => up u (ownB b' hb' u hu)
          · intro r hr u hu; rcases List.mem_cons.mp hr with rfl | hr
            · exact up u (hb0 u hu)
            · exact up u (ownR r hr u hu)
        · have hst : store e s.rows ⟨s.key, b⟩ = s.rows := by
            simp only [store]; rw [ite_eq_left]; refine ⟨e1, List.mem_map.mpr ⟨⟨s.key, b⟩, ?_, rfl⟩⟩
            exact List.mem_of_mem_head? hhead
          have ht : top s.rows = some s.key := by simp [top, hhead]
          refine ⟨?_, ?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
          · exact chain
          · exact keys
          · exact sups
          · omega
          · intro _ _ _; omega
          · exact known
          · intro h; rw [hb] at h; cases h
          · exact body
          · intro k hk; cases hk; exact ⟨ht, Or.inl rfl⟩
          · intro hq; rw [h0.1] at hq; cases hq
          · grind
          · grind
          · grind [OneKeyOneBody]
          · exact ownC
          · exact ownB
          · exact ownR
      · cases h
    · cases h
  | answer =>
    simp only [step] at h
    split at h
    · rename_i k hw
      have hW := wire k hw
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
        exact ⟨chain, keys, sups, late, older, counts, landed_, known, noBody, body, by simp,
          fun _ => ⟨rfl, hbody⟩, sentLe, sentB, sent, ownC, ownB, ownR⟩
      · rename_i hk; cases h
        have hb : s.body = none := by grind
        have hn := noBody hb
        have hlt : k < s.key := by
          obtain ⟨r, hr, hrk⟩ := tm k hW.1
          have := keys r hr; omega
        refine ⟨chain, keys, sups, late, ?_, counts, landed_, ?_, fun _ => hn, by simp, by simp, ?_, sentLe, ?_, sent, ?_, by simp, ownR⟩
        · intro u hu; have := older u; grind
        · intro r hr; have := known r hr; grind
        · intro hq; obtain ⟨_, b, h, _⟩ := done hq; rw [hb] at h; cases h
        · intro b hb'; exact absurd hb' (hn.2.2 b)
        · intro u hu; rcases List.mem_cons.mp hu with rfl | hu
          · exact tm u hW.1
          · exact ownC u hu
    · cases h
  | lose =>
    simp only [step] at h
    split at h
    · cases h
      exact ⟨chain, keys, sups, late, older, counts, landed_, known, noBody, body, by simp,
        fun hq => ⟨rfl, (done hq).2⟩, sentLe, sentB, sent, ownC, ownB, ownR⟩
    · cases h
  | edit =>
    simp only [step, e3, ite_true] at h
    split at h
    · rename_i hq; cases h
      refine ⟨chain, ?_, sups, late, ?_, by simp, ?_, ?_, ?_, by simp, ?_, ?_, ?_, ?_, sent, ownC, by simp, ownR⟩
      · intro r hr; have := keys r hr; simp only; omega
      · intro u hu; have := older u; simp only at hu ⊢; split at hu <;> grind
      · intro r hr hk; have := keys r hr; simp only at hk; omega
      · intro r hr
        have := known r hr
        by_cases hk : r.key = s.key
        · have : s.open_ = true := by have := landed_ r hr hk; simp only [S.open_, decide_eq_true_eq]; omega
          right; left; simp [this, hk]
        · right; simp only; split <;> grind
      · intro _; refine ⟨?_, rfl, ?_⟩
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

/-- **Only our own is corrected.** Every row a stored version corrects was stored under a key of
this client. A row that merely has the same text is a teammate's, and is left alone. -/
theorem corrects_only_own (e : Env) (he : Sound e) (s : S) (hr : Reach e s) :
    ∀ r ∈ s.rows, ∀ u ∈ r.body.sup, ∃ r' ∈ s.rows, r'.key = u := (inv_reach e he s hr).ownR

/-! ### Not vacuous, and every switch is needed

`see` gives the server's rows as (key, version, corrects), newest first, and whether it is still
queued. Two rows that nobody corrects are two live copies. -/

def see (e : Env) (as : List Act) : Option (List (Nat × Nat × List Nat) × Bool) :=
  (run e init as).map fun s => (s.rows.map fun r => (r.key, r.body.ver, r.body.sup), s.queued)

/-- A lost answer, then an edit. Two kills after the send, then a retry. An edit on the wire. An
attempt that never landed, then an edit. Two versions that both landed unheard. -/
theorem delivers :
    see {} [.prepare, .send, .lose, .edit, .prepare, .send, .answer] = some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .send, .lose, .count, .send, .lose, .count, .send, .answer] = some ([(0, 0, [])], false) ∧
    see {} [.prepare, .send, .edit, .answer, .prepare, .send, .answer] = some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .miss, .edit, .prepare, .send, .answer] = some ([(1, 1, [])], false) ∧
    see {} [.prepare, .send, .lose, .edit, .prepare, .send, .lose, .edit, .lookupFails, .prepare, .send, .answer] =
      some ([(2, 2, [1, 0]), (1, 1, [0]), (0, 0, [])], false) := by
  refine ⟨?_, ?_, ?_, ?_, ?_⟩ <;> decide

/-- The gaps of the first two rounds, closed. Refused, then stored unheard, then edited; killed
after the send, then refused, then edited; and two overlapping flushes: both count, one is refused,
the other lands unheard while the save is edited. The edit corrects what landed. -/
theorem closed_gaps :
    see {} [.prepare, .refuse, .count, .send, .lose, .edit, .prepare, .send, .answer] =
      some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .send, .lose, .count, .refuse, .edit, .prepare, .send, .answer] =
      some ([(1, 1, [0]), (0, 0, [])], false) ∧
    see {} [.prepare, .refuse, .count, .count, .refuse, .send, .edit, .lose, .prepare, .send, .answer] =
      some ([(1, 1, [0]), (0, 0, [])], false) := by
  refine ⟨?_, ?_, ?_⟩ <;> decide

/-- Needed: the count before the send. -/
theorem uncounted_retry_doubles :
    see { countsFirst := false } [.prepare, .refuse, .count, .send, .edit, .lose, .prepare, .send, .answer] =
      some ([(1, 1, []), (0, 0, [])], false) := by decide

/-- Needed: results are added to the entry on disk. A flush that writes back what it read takes
another one's count away. -/
theorem written_back_count_doubles :
    see { addsOnDisk := false } [.prepare, .refuse, .count, .send, .overwrite, .edit, .lose, .prepare, .send, .answer] =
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
    see { honours := false } [.prepare, .send, .lose, .count, .send, .answer] =
      some ([(0, 0, []), (0, 0, [])], false) := by decide

/-- An edit under the old key: the server keeps the old text, and the edit is lost. -/
theorem same_key_edit_lost :
    (run { editTakesNewKey := false } init [.prepare, .send, .lose, .edit, .prepare, .send, .answer]).map
      (fun s => (s.queued, s.ver, s.rows.map (·.body.ver))) = some (false, 1, [0]) := by decide

/-! ## 3. Withdrawal

The memory is forgotten, marked private, moved away or retired while a server may hold a copy of it.

**Property:** after a withdrawal, the server copy is gone or the removal is still listed. -/

namespace Withdraw

/-- What the client knows it may have on the server: rows by id, sends by key (`openSends`). -/
def known (s : S) : List Nat := (if s.open_ then [s.key] else []) ++ s.unsettled ++ s.corrects

/-- Nothing is missed at the start: every version that is on the server, the corrected ones too,
goes into the removal. -/
theorem removal_covers (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : ∀ r ∈ s.rows, r.key ∈ known s := by
  intro r h
  have hi := inv_reach e he s hr
  rcases hi.known r h with hk | hk | hk
  · have := hi.landed r h hk
    have ho : s.open_ = true := by simp only [S.open_, decide_eq_true_eq]; omega
    simp [known, ho, hk]
  · simp [known, hk]
  · simp [known, hk]

/-- A row in the server's list. `mine` is the truth about who sent it, which the client cannot
see; it sees the id, the key if the server records one, and whether the text is the withdrawn one. -/
structure SRow where
  id : Nat
  key : Option Nat
  sameText : Bool
  mine : Bool
  deriving DecidableEq, Repr

/-- The listed removal: rows known by id, sends to look up by key. -/
structure W where
  rows : List SRow
  ids  : List Nat
  keys : List Nat
  /-- A send of ours still under way when the memory was withdrawn: its claim is held. -/
  wire : Option Nat := none
  /-- The owner said, in a terminal, that the rows nobody can attribute are not theirs. -/
  dismissed : Bool := false

def Listed (w : W) : Prop := w.ids ≠ [] ∨ w.keys ≠ []

def GoneOrListed (w : W) : Prop := (∀ r ∈ w.rows, r.mine = false) ∨ Listed w ∨ w.dismissed = true

/-- `K` holds every key this client ever sent the memory under. -/
def hit (keys : List Nat) (r : SRow) : Bool := match r.key with | some k => decide (k ∈ keys) | none => false

/-- A row without a key and with the withdrawn text: nobody can tell whose it is. -/
def unclear (r : SRow) : Bool := r.key == none && r.sameText

inductive Step (K : List Nat) (w : W) : W → Prop
  /-- The server confirmed that the row is gone. -/
  | removed (i : Nat) : i ∈ w.ids →
      Step K w { w with rows := w.rows.filter (·.id != i), ids := w.ids.filter (· != i) }
  /-- The whole list was read and every row under one of our keys removed. Not while a send of ours
  is under way: "not there" would prove nothing. While an unclear row is there the removal stays,
  for a person to decide. A failed look-up is no step at all. -/
  | looked : w.wire = none →
      Step K w { w with rows := w.rows.filter (!hit w.keys ·), keys := if w.rows.any unclear then w.keys else [] }
  /-- The send under way is stored. -/
  | lands (k : Nat) (r : SRow) : w.wire = some k → r.mine = true →
      (r.key = some k ∨ (r.key = none ∧ r.sameText = true)) → Step K w { w with rows := r :: w.rows }
  /-- It ends, heard or not, and its claim is let go. Without a usable answer its key is listed again. -/
  | ends (k : Nat) : w.wire = some k → Step K w { w with wire := none, keys := k :: w.keys }
  /-- `plur outbox --dismiss`: only while an unclear row is there. -/
  | dismiss : w.rows.any unclear = true → Step K w { w with keys := [], dismissed := true, wire := none }
  /-- The answer to a send that was on the wire names the row it stored. -/
  | answered (r : SRow) : r ∈ w.rows → r.mine = true → Step K w { w with ids := r.id :: w.ids }
  /-- It names a row the server already had, without saying that our key stored it. -/
  | maybeTheirs (k : Nat) : k ∈ K → Step K w { w with keys := k :: w.keys }
  /-- A teammate saves something, the same text perhaps. -/
  | teammate (r : SRow) : r.mine = false → hit K r = false → r.id ∉ w.ids →
      Step K w { w with rows := r :: w.rows }

structure Inv (K : List Nat) (w : W) : Prop where
  cover : w.dismissed = false → ∀ r ∈ w.rows, r.mine = true → r.id ∈ w.ids ∨ hit w.keys r = true ∨ (unclear r = true ∧ w.keys ≠ [])
  own   : ∀ r ∈ w.rows, r.mine = false → r.id ∉ w.ids ∧ hit K r = false
  keys  : ∀ k ∈ w.keys, k ∈ K
  wire  : ∀ k, w.wire = some k → k ∈ w.keys

theorem hit_mono (K keys : List Nat) (h : ∀ k ∈ keys, k ∈ K) (r : SRow) (hr : hit keys r = true) : hit K r = true := by
  unfold hit at *; split <;> simp_all

/-- Ids name one row each. -/
def Distinct (w : W) : Prop := ∀ r ∈ w.rows, ∀ r' ∈ w.rows, r.id = r'.id → r.mine = r'.mine

theorem inv_step (K : List Nat) (w w' : W) (hd : Distinct w) (hi : Inv K w) (h : Step K w w') : Inv K w' := by
  obtain ⟨cover, own, keys, wire⟩ := hi
  cases h with
  | removed i _ =>
    refine ⟨?_, ?_, keys, wire⟩
    · intro hq r hr hm; have := cover hq r; simp at hr ⊢; grind
    · intro r hr hm; have := own r; simp at hr ⊢; grind
  | looked hw =>
    refine ⟨?_, ?_, ?_, by simp [hw]⟩
    · intro hq r hr hm
      simp only [List.mem_filter] at hr
      rcases cover hq r hr.1 hm with h | h | h
      · exact Or.inl h
      · simp [h] at hr
      · have : w.rows.any unclear = true := List.any_eq_true.mpr ⟨r, hr.1, h.1⟩
        simp only [this, ite_true]; exact Or.inr (Or.inr h)
    · intro r hr hm; exact own r (List.mem_filter.mp hr).1 hm
    · intro k hk; simp only at hk; split at hk
      · exact keys k hk
      · simp at hk
  | lands k r0 hw hm0 hk0 =>
    have hk := wire k hw
    refine ⟨?_, ?_, keys, wire⟩
    · intro hq r hr hm; rcases List.mem_cons.mp hr with rfl | hr
      · right
        rcases hk0 with h | ⟨h1, h2⟩
        · left; simp [hit, h, hk]
        · right; exact ⟨by simp [unclear, h1, h2], List.ne_nil_of_mem hk⟩
      · exact cover hq r hr hm
    · intro r hr hm; rcases List.mem_cons.mp hr with rfl | hr
      · rw [hm0] at hm; cases hm
      · exact own r hr hm
  | ends k hw =>
    have hk := keys k (wire k hw)
    refine ⟨?_, own, ?_, by simp⟩
    · intro hq r hr hm; rcases cover hq r hr hm with h | h | h
      · exact Or.inl h
      · exact Or.inr (Or.inl (hit_mono _ _ (fun x hx => List.mem_cons_of_mem _ hx) r h))
      · exact Or.inr (Or.inr ⟨h.1, by simp⟩)
    · intro x hx; rcases List.mem_cons.mp hx with rfl | hx
      · exact hk
      · exact keys x hx
  | dismiss _ => exact ⟨by simp, own, by simp, by simp⟩
  | answered r0 h0 hm0 =>
    refine ⟨?_, ?_, keys, wire⟩
    · intro hq r hr hm; rcases cover hq r hr hm with h | h
      · exact Or.inl (List.mem_cons_of_mem _ h)
      · exact Or.inr h
    · intro r hr hm
      refine ⟨fun h => ?_, (own r hr hm).2⟩
      rcases List.mem_cons.mp h with h | h
      · have := hd r hr r0 h0 h; rw [hm, hm0] at this; cases this
      · exact (own r hr hm).1 h
  | maybeTheirs k hk =>
    refine ⟨?_, own, ?_, fun x hx => List.mem_cons_of_mem _ (wire x hx)⟩
    · intro hq r hr hm; rcases cover hq r hr hm with h | h | h
      · exact Or.inl h
      · exact Or.inr (Or.inl (hit_mono _ _ (fun x hx => List.mem_cons_of_mem _ hx) r h))
      · exact Or.inr (Or.inr ⟨h.1, by simp⟩)
    · intro x hx; rcases List.mem_cons.mp hx with rfl | hx
      · exact hk
      · exact keys x hx
  | teammate r0 hm0 hh0 hid =>
    refine ⟨?_, ?_, keys, wire⟩
    · intro hq r hr hm; rcases List.mem_cons.mp hr with rfl | hr
      · rw [hm0] at hm; cases hm
      · exact cover hq r hr hm
    · intro r hr hm; rcases List.mem_cons.mp hr with rfl | hr
      · exact ⟨hid, hh0⟩
      · exact own r hr hm

inductive Reach (K : List Nat) (w0 : W) : W → Prop
  | start : Reach K w0 w0
  | step (w w' : W) : Reach K w0 w → Step K w w' → Distinct w → Reach K w0 w'

theorem inv_reach (K : List Nat) (w0 w : W) (h0 : Inv K w0) (hr : Reach K w0 w) : Inv K w := by
  induction hr with
  | start => exact h0
  | step w w' _ h hd ih => exact inv_step K w w' hd ih h

/-- **After a withdrawal, the server copy is gone or the removal is still listed.** At every moment,
whatever fails or is retried, with a send of ours still under way, and on a server that records no
keys too. The one way out is the owner dismissing it. -/
theorem gone_or_listed (K : List Nat) (w0 w : W) (h0 : Inv K w0) (hr : Reach K w0 w) : GoneOrListed w := by
  have hi := inv_reach K w0 w h0 hr
  by_cases h : ∀ r ∈ w.rows, r.mine = false
  · exact Or.inl h
  · simp only [Classical.not_forall] at h
    obtain ⟨r, hr, hm⟩ := h
    right
    cases hq : w.dismissed with
    | true => exact Or.inr rfl
    | false =>
    left
    rcases hi.cover hq r hr (by simpa using hm) with h | h | h
    · left; intro h'; rw [h'] at h; simp at h
    · right; intro h'; simp only [hit, h'] at h; split at h <;> simp at h
    · exact Or.inr h.2

/-- **A teammate's memory is never removed**, whatever its text. -/
theorem teammate_untouched (K : List Nat) (w0 w w' : W) (h0 : Inv K w0) (hr : Reach K w0 w) (h : Step K w w')
    (r : SRow) (hm : r ∈ w.rows) (ht : r.mine = false) : r ∈ w'.rows := by
  have hi := inv_reach K w0 w h0 hr
  have ho := hi.own r hm ht
  cases h with
  | removed i hin =>
    refine List.mem_filter.mpr ⟨hm, ?_⟩
    simp only [bne_iff_ne]; rintro rfl; exact ho.1 hin
  | lands => exact List.mem_cons_of_mem _ hm
  | ends => exact hm
  | dismiss => exact hm
  | looked =>
    refine List.mem_filter.mpr ⟨hm, ?_⟩
    cases hh : hit w.keys r with
    | false => rfl
    | true => have := hit_mono K w.keys hi.keys r hh; rw [ho.2] at this; cases this
  | answered => exact hm
  | maybeTheirs => exact hm
  | teammate => exact List.mem_cons_of_mem _ hm

/-- Not vacuous: one look-up removes our copy and ends the removal; the teammate's row with the
same text under another key stays. -/
theorem look_settles : ∃ w, Reach [7] ⟨[⟨1, some 7, true, true⟩, ⟨2, some 9, true, false⟩], [], [7], none, false⟩ w ∧
    w.rows = [⟨2, some 9, true, false⟩] ∧ ¬ Listed w :=
  ⟨_, .step _ _ .start (.looked rfl) (by simp [Distinct]), rfl, by simp [Listed, unclear]⟩

/-- Needed: a complete and final list. This is what is left when a look-up did not see the copy: it
is there and nothing is listed. -/
theorem unseen_copy_breaks : ¬ GoneOrListed ⟨[⟨1, some 7, true, true⟩], [], [], none, false⟩ := by
  simp [GoneOrListed, Listed]

end Withdraw

/-! ### A move to a team scope

`rescope` to a server: put the key on record, look at the memory one last time, send, and retire
the local original only if it is still the version that was sent (`plur/forget-rescope.ts`,
`move-record.ts`, `unsent-content.ts`). An edit, a withdrawal (forget, private, named readers, a move
elsewhere) or a kill can come at any step.

Assumed: a move sent again after an edit is a row of its own on the server, so one content is one run
of this model; a removal is settled while no request of that move is under way; a request does not
land after its sender died. Replayed by the move tests in `packages/core/test`. -/

namespace Moves

inductive Phase where
  | idle | recorded | sent | landed
  deriving DecidableEq, Repr

structure S where
  active    : Bool := true   -- the original is here
  edited    : Bool := false  -- and no longer says what was put on record
  withdrawn : Bool := false  -- forgotten, held back, or moved elsewhere since
  forgot    : Bool := false
  server    : Bool := false  -- the copy is on the server
  record    : Bool := false  -- the key is on record; listed in the outbox once nobody runs the move
  removal   : Bool := false  -- a removal is listed
  phase     : Phase := .idle
  deriving DecidableEq, Repr

inductive Act where
  | start | send | lands | refused | unheard | answered | crash | edit | holdBack | forget | settle
  deriving DecidableEq, Repr

/-- `onlySent`: only the version that was sent is retired. `lastLook`: the memory is read again right
before the request. Both are protections of the code. -/
def step (onlySent lastLook : Bool) (s : S) : Act → Option S
  | .start => if s.active && !s.withdrawn && !s.removal && !(s.record && s.edited) && s.phase == .idle then
      some { s with record := true, edited := false, phase := .recorded } else none
  | .send => if s.phase != .recorded then none
      else if !lastLook || (!s.withdrawn && !s.edited) then some { s with phase := .sent }
      else some { s with phase := .idle, record := s.record && s.server }
  | .lands => if s.phase == .sent then some { s with server := true, phase := .landed } else none
  | .refused => if s.phase == .sent then some { s with phase := .idle } else none
  -- No answer: withdrawn meanwhile, the removal is listed again.
  | .unheard => if s.phase == .sent || s.phase == .landed then
      some { s with phase := .idle, removal := s.removal || !s.record } else none
  | .answered => if s.phase != .landed then none
      else if s.withdrawn then some { s with phase := .idle, removal := true, record := false }
      else if s.edited && onlySent then some { s with phase := .idle }
      else some { s with phase := .idle, active := false, record := false }
  | .crash => some { s with phase := .idle }
  | .edit => if s.active then some { s with edited := true } else none
  | .holdBack => if s.active then
      some { s with withdrawn := true, removal := s.removal || s.record, record := false } else none
  | .forget => if s.active then
      some { s with withdrawn := true, forgot := true, active := false, removal := s.removal || s.record, record := false } else none
  | .settle => if s.removal && (s.phase == .idle || s.phase == .recorded) then
      some { s with server := false, removal := false } else none

inductive Reach (onlySent lastLook : Bool) : S → Prop
  | init : Reach onlySent lastLook {}
  | step (s s' : S) (a : Act) : Reach onlySent lastLook s → step onlySent lastLook s a = some s' → Reach onlySent lastLook s'

/-- The memory, as the user last had it, is somewhere, unless it was forgotten. -/
def NotLost (s : S) : Prop := s.forgot = false → s.active = true ∨ (s.server = true ∧ s.edited = false ∧ s.removal = false)

/-- A copy on the server beside an original here, or of a withdrawn memory, is never unknown: a move is
running, or the outbox lists it. -/
def Known (s : S) : Prop := s.server = true → (s.active = true ∨ s.withdrawn = true) →
  s.record = true ∨ s.removal = true ∨ s.phase = .sent ∨ s.phase = .landed

structure Inv (s : S) : Prop where
  notLost : NotLost s
  known   : Known s
  held    : s.withdrawn = true → s.record = false
  sent    : s.phase = .landed → s.server = true
  running : s.phase ≠ .idle → s.withdrawn = false → s.active = true ∧ s.record = true
  one     : s.withdrawn = false → s.removal = false
  gone    : s.active = false → s.withdrawn = false → s.phase = .idle ∧ s.record = false
  out     : s.phase = .sent ∨ s.phase = .landed → s.withdrawn = true → s.removal = true

theorem inv_step (s s' : S) (a : Act) (hi : Inv s) (h : step true true s a = some s') : Inv s' := by
  obtain ⟨h1, h2, h3, h4, h5, h6, h7, h8⟩ := hi
  unfold NotLost at h1
  unfold Known at h2
  cases hp : s.phase <;> cases a <;> simp [step, hp] at h <;> constructor <;> grind [NotLost, Known]

theorem inv_reach (s : S) (hr : Reach true true s) : Inv s := by
  induction hr with
  | init => constructor <;> simp [NotLost, Known]
  | step s s' a _ h ih => exact inv_step s s' a ih h

/-- **A move loses nothing and leaves nothing unknown**: an edit, a withdrawal or a kill at any step. -/
theorem move_is_safe (s : S) (hr : Reach true true s) : NotLost s ∧ Known s :=
  ⟨(inv_reach s hr).notLost, (inv_reach s hr).known⟩

def run (a b : Bool) : S → List Act → Option S
  | s, [] => some s
  | s, x :: xs => (step a b s x).bind fun s' => run a b s' xs

/-- (here, on the server, listed) -/
def see (a b : Bool) (as : List Act) : Option (Bool × Bool × Bool) :=
  (run a b {} as).map fun s => (s.active, s.server, s.record || s.removal)

/-- A plain move; one killed after it landed and run again; one withdrawn on the wire. -/
theorem moves :
    see true true [.start, .send, .lands, .answered] = some (false, true, false) ∧
    see true true [.start, .send, .lands, .crash, .start, .send, .lands, .answered] = some (false, true, false) ∧
    see true true [.start, .send, .lands, .holdBack, .answered, .settle] = some (true, false, false) := by decide

/-- Needed: retiring only what was sent. An edit on the wire would be lost. Needed: the last look. A
memory held back before the request would be sent. -/
theorem both_needed :
    (run false true {} [.start, .send, .edit, .lands, .answered]).map (fun s => (s.active, s.edited)) = some (false, true) ∧
    see true true [.start, .holdBack, .send] = some (true, false, true) ∧
    see true false [.start, .holdBack, .send, .lands] = some (true, true, true) := by decide

end Moves

/-! ## 4. Progress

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
