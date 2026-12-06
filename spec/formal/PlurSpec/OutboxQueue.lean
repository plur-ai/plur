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

Not tied to code: that flushes keep running, that a lapsed claim's push has ended, a
server's listing order (the code takes the LAST listed match as the newest), a change of scope or
server, and a pin or commitment change, which keeps its key. Three switches in `Env` describe
behaviour the code does not have today; they are findings, marked below.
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

/-- A request body: which version of the text, and which server row it corrects. -/
structure Body where
  ver : Nat
  sup : Option Nat
  deriving DecidableEq, Repr

structure Row where
  key  : Nat
  body : Body
  deriving DecidableEq, Repr

/-! ### The properties -/

/-- A row nobody has corrected is live: a teammate's agent is given it. -/
def Live (rows : List Row) (r : Row) : Prop := r ∈ rows ∧ ∀ r' ∈ rows, r'.body.sup ≠ some r.key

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
  /-- Every send, a retry too, marks the outcome unknown. **Finding:** only the first does. -/
  marksEverySend : Bool := true
  /-- Every send is on record before a later refusal is judged. **Finding:** a send cut by a crash is not. -/
  countsEverySend : Bool := true
  /-- The look-up before an edited save sees what the server holds, or the save waits.
  **Finding:** a failed look-up reads as "nothing there". -/
  lookupComplete : Bool := true

structure S where
  rows      : List Row          -- on the server, newest first
  queued    : Bool
  ver       : Nat
  key       : Nat
  body      : Option Body       -- frozen with the key
  unknown   : Bool              -- `outcome_unknown`
  tried     : Bool              -- `attempt_count > 0`
  unsettled : List Nat          -- `unsettled_keys`
  corrects  : Option Nat
  wire      : Option Nat        -- stored by the server, answer on its way
  late      : List Row          -- given up by the client, may still arrive
  sent      : List (Nat × Body) -- every request ever made

def init : S := ⟨[], true, 0, 0, none, false, false, [], none, none, [], []⟩

def store (e : Env) (rows : List Row) (r : Row) : List Row :=
  if e.honours = true ∧ r.key ∈ rows.map (·.key) then rows else r :: rows

def lookup (e : Env) (s : S) : Option Nat :=
  if e.lookupComplete then (s.rows.find? fun r => decide (r.key ∈ s.unsettled)).map (·.key) else none

inductive Act where
  | prepare               -- look up, build the body, write it beside the key
  | send                  -- the server stores it; the answer is on its way
  | answer
  | lose (recorded : Bool) -- the answer is lost; a crash also loses the record of the attempt
  | miss (recorded : Bool) -- sent, not stored, no answer
  | refuse                -- sent and refused
  | edit
  | arrive                -- a late request lands
  deriving DecidableEq, Repr

def step (e : Env) (s : S) : Act → Option S
  | .prepare =>
    if s.queued = true ∧ s.body = none ∧ s.wire = none then
      let c := (lookup e s).or s.corrects
      some { s with body := some ⟨s.ver, c⟩, corrects := c, unknown := true }
    else none
  | .send => match s.queued, s.body, s.wire with
    | true, some b, none =>
      some { s with rows := store e s.rows ⟨s.key, b⟩, wire := some s.key, sent := (s.key, b) :: s.sent,
                    unknown := s.unknown || e.marksEverySend }
    | _, _, _ => none
  | .answer => match s.wire with
    | some k =>
      if k = s.key then some { s with queued := false, wire := none }
      -- Edited meanwhile: the edit becomes a correction of what was stored.
      else some { s with corrects := some k, unsettled := [], body := none, wire := none }
    | none => none
  | .lose rec => match s.wire with
    | some k => some { s with wire := none,
                              tried := if k = s.key then s.tried || rec || e.countsEverySend else s.tried }
    | none => none
  | .miss rec => match s.queued, s.body, s.wire with
    | true, some b, none =>
      some { s with sent := (s.key, b) :: s.sent, tried := s.tried || rec || e.countsEverySend,
                    unknown := s.unknown || e.marksEverySend,
                    late := if e.noLateLanding then s.late else ⟨s.key, b⟩ :: s.late }
    | _, _, _ => none
  | .refuse => match s.queued, s.body, s.wire with
    | true, some b, none =>
      some { s with sent := (s.key, b) :: s.sent, tried := true,
                    unknown := if s.tried then s.unknown || e.marksEverySend else false }
    | _, _, _ => none
  | .edit =>
    if s.queued then
      some { s with ver := s.ver + 1, key := if e.editTakesNewKey then s.key + 1 else s.key,
                    unsettled := if s.unknown then s.key :: s.unsettled else s.unsettled,
                    body := none, unknown := false, tried := false }
    else none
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
  marksEverySend : e.marksEverySend = true
  countsEverySend : e.countsEverySend = true
  lookupComplete : e.lookupComplete = true

def top (rows : List Row) : Option Nat := rows.head?.map (·.key)

def Chain : List Row → Prop
  | [] => True
  | r :: rest => r.body.sup = top rest ∧ Chain rest

/-- The newest row is one the client still knows how to find. -/
def Linked (s : S) : Prop :=
  match top s.rows with
  | none => s.corrects = none
  | some h => (h = s.key ∧ s.unknown = true) ∨ h ∈ s.unsettled ∨
      (s.corrects = some h ∧ ∀ r ∈ s.rows, r.key ∉ s.unsettled)

structure Inv (s : S) : Prop where
  chain  : Chain s.rows
  keys   : ∀ r ∈ s.rows, r.key ≤ s.key
  late   : s.late = []
  older  : ∀ u ∈ s.unsettled, u < s.key
  linked : Linked s
  noBody : s.body = none → (∀ r ∈ s.rows, r.key ≠ s.key) ∧ s.unknown = false ∧ s.tried = false ∧
             (∀ b, (s.key, b) ∉ s.sent)
  body   : ∀ b, s.body = some b → b.ver = s.ver ∧
             ((∀ r ∈ s.rows, r.key ≠ s.key) ∧ b.sup = top s.rows ∨
              s.rows.head? = some ⟨s.key, b⟩)
  wire   : ∀ k, s.wire = some k → top s.rows = some k ∧ (k = s.key ∨ s.body = none)
  tried  : s.queued = true → s.wire = none → s.tried = false → ∀ r ∈ s.rows, r.key ≠ s.key
  done   : s.queued = false → s.wire = none ∧ ∃ b, s.body = some b ∧ s.rows.head? = some ⟨s.key, b⟩
  sentLe : ∀ k b, (k, b) ∈ s.sent → k ≤ s.key
  sentB  : ∀ b, (s.key, b) ∈ s.sent → s.body = some b
  sent   : OneKeyOneBody s.sent

theorem top_mem (rows : List Row) (h : Nat) (ht : top rows = some h) : ∃ r ∈ rows, r.key = h := by
  cases rows with
  | nil => simp [top] at ht
  | cons r t => exact ⟨r, by simp, by simpa [top] using ht⟩

/-- The look-up, or else the known correction, names the newest row. -/
theorem finds_top (e : Env) (he : Sound e) (s : S) (hi : Inv s) (hb : s.body = none) :
    (lookup e s).or s.corrects = top s.rows := by
  have hl := hi.linked
  have hn := (hi.noBody hb).2.1
  unfold Linked at hl
  cases hr : s.rows with
  | nil => simp [hr, top] at hl; simp [lookup, hr, top, hl]
  | cons r t =>
    simp only [hr, top, List.head?_cons, Option.map_some, hn] at hl
    rcases hl with h | h | ⟨h1, h2⟩
    · simp at h
    · simp [lookup, he.lookupComplete, hr, top, h]
    · have : (s.rows.find? fun r => decide (r.key ∈ s.unsettled)) = none := by
        rw [List.find?_eq_none]; intro x hx; simpa using h2 x (by rw [← hr]; exact hx)
      rw [hr] at this
      simp [lookup, hr, this, h1, top]

theorem inv_step (e : Env) (he : Sound e) (s s' : S) (a : Act) (hi : Inv s)
    (h : step e s a = some s') : Inv s' := by
  have hf := finds_top e he s hi
  have e1 := he.honours
  have e2 := he.noLateLanding
  have e3 := he.editTakesNewKey
  have e4 := he.marksEverySend
  have e5 := he.countsEverySend
  have tm := top_mem s.rows
  obtain ⟨chain, keys, late, older, linked, noBody, body, wire, tried, done, sentLe, sentB, sent⟩ := hi
  cases a with
  | prepare =>
    simp only [step] at h
    split at h
    · rename_i hc; cases h
      obtain ⟨hq, hb, hw⟩ := hc
      have hf := hf hb
      have hn := noBody hb
      refine ⟨chain, keys, late, older, ?_, ?_, ?_, ?_, ?_, ?_, sentLe, ?_, sent⟩
      · simp only [Linked] at linked ⊢
        rw [hf]
        cases ht : top s.rows with
        | none => rfl
        | some x =>
          simp only [ht] at linked
          rcases linked with h | h | h
          · exact Or.inl ⟨h.1, trivial⟩
          · exact Or.inr (Or.inl h)
          · exact Or.inr (Or.inr ⟨rfl, h.2⟩)
      · grind
      · grind
      · grind
      · grind
      · grind
      · intro b hb'; exact absurd hb' (hn.2.2.2 b)
    · cases h
  | send =>
    simp only [step] at h
    split at h
    · rename_i b hq hb hw; cases h
      have hB := body b hb
      rcases hB.2 with ⟨hno, hsup⟩ | hhead
      · have hst : store e s.rows ⟨s.key, b⟩ = ⟨s.key, b⟩ :: s.rows := by
          simp only [store]; rw [ite_eq_right]; rintro ⟨_, hm⟩
          obtain ⟨r, hr, hk⟩ := List.mem_map.mp hm; exact hno r hr hk
        refine ⟨?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
        · exact ⟨hsup, chain⟩
        · grind
        · simp [Linked, top, e4]
        · grind
        · grind
        · simp [top]
        · grind
        · grind
        · grind
        · grind
        · grind [OneKeyOneBody]
      · have hst : store e s.rows ⟨s.key, b⟩ = s.rows := by
          simp only [store]; rw [ite_eq_left]; refine ⟨e1, List.mem_map.mpr ⟨⟨s.key, b⟩, ?_, rfl⟩⟩
          exact List.mem_of_mem_head? hhead
        have ht : top s.rows = some s.key := by simp [top, hhead]
        refine ⟨?_, ?_, late, older, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp only [hst]
        · exact chain
        · grind
        · simp [Linked, ht, e4]
        · grind
        · grind
        · grind
        · grind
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
      split at h
      · rename_i hk; cases h
        have hbody : ∃ b, s.body = some b ∧ s.rows.head? = some ⟨s.key, b⟩ := by
          obtain ⟨r, hr, hrk⟩ := tm k hW.1
          cases hb : s.body with
          | none => exact absurd (hrk.trans hk) ((noBody hb).1 r hr)
          | some b =>
            refine ⟨b, rfl, ?_⟩
            rcases (body b hb).2 with h | h
            · exact absurd (hrk.trans hk) (h.1 r hr)
            · exact h
        refine ⟨chain, keys, late, older, linked, noBody, body, ?_, ?_, ?_, sentLe, sentB, sent⟩
        · simp
        · simp
        · intro _; exact ⟨rfl, hbody⟩
      · rename_i hk; cases h
        have hb : s.body = none := by grind
        have hn := noBody hb
        refine ⟨chain, keys, late, ?_, ?_, ?_, ?_, ?_, ?_, ?_, sentLe, ?_, sent⟩
        · simp
        · simp [Linked, hW.1]
        · grind
        · grind
        · grind
        · grind
        · grind
        · intro b hb'; exact absurd hb' (hn.2.2.2 b)
    · cases h
  | lose rec =>
    simp only [step] at h
    split at h
    · rename_i k hw; cases h
      have hW := wire k hw
      refine ⟨chain, keys, late, older, linked, ?_, body, ?_, ?_, ?_, sentLe, sentB, sent⟩
      · intro hb
        obtain ⟨r, hr, hrk⟩ := tm k hW.1
        have := noBody hb
        have := this.1 r hr
        grind
      · simp
      · intro hq _ ht
        by_cases hk : k = s.key
        · simp [hk, e5] at ht
        · have hb : s.body = none := by grind
          exact (noBody hb).1
      · grind
    · cases h
  | miss rec =>
    simp only [step] at h
    split at h
    · rename_i b hq hb hw; cases h
      refine ⟨chain, keys, ?_, older, ?_, ?_, body, wire, ?_, ?_, ?_, ?_, ?_⟩
      · simp [e2, late]
      · simp only [Linked] at linked ⊢
        cases ht : top s.rows with
        | none => simpa [ht] using linked
        | some x => simp only [ht] at linked ⊢; grind
      · grind
      · grind
      · grind
      · grind
      · grind
      · grind [OneKeyOneBody]
    · cases h
  | refuse =>
    simp only [step] at h
    split at h
    · rename_i b hq hb hw; cases h
      have hT := tried hq hw
      refine ⟨chain, keys, late, older, ?_, ?_, body, wire, ?_, ?_, ?_, ?_, ?_⟩
      · simp only [Linked] at linked ⊢
        cases ht : top s.rows with
        | none => simpa [ht] using linked
        | some x =>
          obtain ⟨r, hr, hrk⟩ := tm x ht
          simp only [ht] at linked ⊢; grind
      · grind
      · grind
      · grind
      · grind
      · grind
      · grind [OneKeyOneBody]
    · cases h
  | edit =>
    simp only [step, e3, ite_true] at h
    split at h
    · rename_i hq; cases h
      refine ⟨chain, ?_, late, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, sent⟩
      · intro r hr; have := keys r hr; simp only; omega
      · intro u hu; have := older u; simp only at hu ⊢; split at hu <;> grind
      · simp only [Linked] at linked ⊢
        cases ht : top s.rows with
        | none => simpa [ht] using linked
        | some x =>
          obtain ⟨r, hr, hrk⟩ := tm x ht
          simp only [ht] at linked ⊢
          rcases linked with h | h | h
          · right; left; simp [h.2, h.1]
          · right; left; split <;> simp [h]
          · by_cases hu : s.unknown = true
            · -- the old key may or may not be among the rows
              by_cases hx : ∃ r ∈ s.rows, r.key = s.key
              · obtain ⟨r', hr', hk'⟩ := hx
                have hbd : ∃ b, s.body = some b := by
                  cases hb : s.body with
                  | none => exact absurd hk' ((noBody hb).1 r' hr')
                  | some b => exact ⟨b, rfl⟩
                obtain ⟨b, hb⟩ := hbd
                rcases (body b hb).2 with h' | h'
                · exact absurd hk' (h'.1 r' hr')
                · have : x = s.key := by simp [top, h'] at ht; exact ht.symm
                  right; left; simp [hu, this]
              · right; right; refine ⟨h.1, ?_⟩
                intro r' hr'; simp only [hu, ite_true, List.mem_cons, not_or]
                exact ⟨fun hk => hx ⟨r', hr', hk⟩, h.2 r' hr'⟩
            · right; right; simpa [hu] using h
      · intro _; refine ⟨?_, rfl, rfl, ?_⟩
        · intro r hr; have := keys r hr; simp only; omega
        · intro b hb; have := sentLe _ _ hb; simp only at this; omega
      · grind
      · intro k hk; exact ⟨(wire k hk).1, Or.inr rfl⟩
      · intro _ _ _ r hr; have := keys r hr; simp only; omega
      · grind
      · intro k b hb; have := sentLe k b hb; simp only; omega
      · intro b hb; have := sentLe _ _ hb; simp only at this; omega
    · cases h
  | arrive => simp [step, late] at h

theorem inv_reach (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : Inv s := by
  induction hr with
  | init => constructor <;> simp [init, Chain, Linked, top, OneKeyOneBody]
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
      exact absurd (by rw [hc.1]; simp [top, this]) (hl x (by simp))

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

/-- **Never lost.** A memory that is not queued any more is on the server in its latest version. -/
theorem off_the_queue_is_delivered (e : Env) (he : Sound e) (s : S) (hr : Reach e s)
    (hq : s.queued = false) : ∃ r, s.rows.head? = some r ∧ r.body.ver = s.ver := by
  have hi := inv_reach e he s hr
  obtain ⟨_, b, hb, hh⟩ := hi.done hq
  exact ⟨_, hh, (hi.body b hb).1⟩

/-! ### Not vacuous, and every switch is needed

`see` gives the server's rows as (key, version, corrects), newest first, and whether it is still
queued. Two rows that correct nothing are two live copies. -/

def see (e : Env) (as : List Act) : Option (List (Nat × Nat × Option Nat) × Bool) :=
  (run e init as).map fun s => (s.rows.map fun r => (r.key, r.body.ver, r.body.sup), s.queued)

/-- A lost answer, then an edit: the edit corrects the copy that landed. Two lost answers, then a
retry: one row. An edit while the first version is on the wire: its correction. -/
theorem delivers :
    see {} [.prepare, .send, .lose true, .edit, .prepare, .send, .answer] = some ([(1, 1, some 0), (0, 0, none)], false) ∧
    see {} [.prepare, .send, .lose true, .send, .lose false, .send, .answer] = some ([(0, 0, none)], false) ∧
    see {} [.prepare, .send, .edit, .answer, .prepare, .send, .answer] = some ([(1, 1, some 0), (0, 0, none)], false) ∧
    see {} [.prepare, .miss true, .edit, .prepare, .send, .answer] = some ([(1, 1, none)], false) := by
  refine ⟨?_, ?_, ?_, ?_⟩ <;> decide

/-- **Finding (replayed on real code).** Refused once, then stored with the answer lost, then
edited: two live copies. The retry did not mark the outcome unknown again. -/
theorem unmarked_retry_doubles :
    see { marksEverySend := false } [.prepare, .refuse, .send, .lose true, .edit, .prepare, .send, .answer] =
      some ([(1, 1, none), (0, 0, none)], false) := by decide

/-- **Finding (from the model; not replayed).** Stored, then the process is killed before it
records the attempt; the next attempt is refused and counts as the first; then an edit. -/
theorem uncounted_send_doubles :
    see { countsEverySend := false } [.prepare, .send, .lose false, .refuse, .edit, .prepare, .send, .answer] =
      some ([(1, 1, none), (0, 0, none)], false) := by decide

/-- **Finding (replayed on real code).** The look-up fails and reads as "nothing there". -/
theorem failed_lookup_doubles :
    see { lookupComplete := false } [.prepare, .send, .lose true, .edit, .prepare, .send, .answer] =
      some ([(1, 1, none), (0, 0, none)], false) := by decide

/-- The first request arrives after the look-up. Nothing on the client can rule this out. -/
theorem late_landing_doubles :
    see { noLateLanding := false } [.prepare, .miss true, .edit, .prepare, .send, .answer, .arrive] =
      some ([(0, 0, none), (1, 1, none)], false) := by decide

/-- A server that ignores keys keeps one row per request. -/
theorem ignoring_server_doubles :
    see { honours := false } [.prepare, .send, .lose true, .send, .answer] =
      some ([(0, 0, none), (0, 0, none)], false) := by decide

/-- An edit under the old key: the server answers with the old text, and the edit is lost. -/
theorem same_key_edit_lost :
    see { editTakesNewKey := false } [.prepare, .send, .lose true, .edit, .prepare, .send, .answer] =
      some ([(0, 0, none)], false) ∧
    (run { editTakesNewKey := false } init [.prepare, .send, .lose true, .edit, .prepare, .send, .answer]).map
      (fun s => (s.ver, s.sent.map fun x => (x.1, x.2.ver))) = some (1, [(0, 1), (0, 0)]) := by decide

/-! ## 3. Progress

One entry over the attempts made on it. `FAILURE_POLICY` sorts every failure into these classes. -/

namespace Progress

inductive Reply where
  | stored
  /-- 401, 403, 404, 410, 409 without an id, any other 4xx, or a request that cannot be built. -/
  | refused
  /-- 500 and other 5xx, or an unusable answer: the cause may be this write. -/
  | failing
  /-- No answer, timeout, cut, 408/425/429, 502 to 504: the cause is the host. -/
  | noAnswer
  /-- Not sent: the memory it corrects has no id on the server that this client knows. -/
  | waiting
  deriving DecidableEq, Repr

inductive St where
  | delivered
  | needsAction
  | retrying (failures : Nat)
  deriving DecidableEq, Repr

def limit : Nat := 5

def next : St → Reply → St
  | .retrying _, .stored => .delivered
  | .retrying _, .refused => .needsAction
  | .retrying n, .failing => if n + 1 ≥ limit then .needsAction else .retrying (n + 1)
  | .retrying _, .noAnswer => .retrying 0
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

/-- **Progress.** If from some attempt on the server answers and the save may be sent, the save
is delivered or reported as needing action. -/
theorem eventually_settled (f : Nat → Reply) (N : Nat)
    (h : ∀ n, N ≤ n → f n ≠ .noAnswer ∧ f n ≠ .waiting) : Settled f := by
  refine Classical.byContradiction fun hno => ?_
  have hfail : ∀ n, N ≤ n → f n = .failing := by
    intro n hn
    have := h n hn
    cases hr : f n with
    | stored => exact absurd (clear_answer_settles f n (Or.inl hr)) hno
    | refused => exact absurd (clear_answer_settles f n (Or.inr hr)) hno
    | failing => rfl
    | noAnswer => exact absurd hr this.1
    | waiting => exact absurd hr this.2
  have grow : ∀ i, ∃ m, i ≤ m ∧ after f (N + i) = .retrying m := by
    intro i
    induction i with
    | zero => obtain ⟨m, hm⟩ := unsettled_retrying f hno N; exact ⟨m, Nat.zero_le _, hm⟩
    | succ i ih =>
      obtain ⟨m, hle, hm⟩ := ih
      obtain ⟨m', hm'⟩ := unsettled_retrying f hno (N + i + 1)
      have hs : after f (N + i + 1) = next (.retrying m) .failing := by
        simp only [after, hm, hfail (N + i) (by omega)]
      rw [hm'] at hs
      simp only [next] at hs
      split at hs
      · cases hs
      · cases hs; exact ⟨m + 1, by omega, hm'⟩
  obtain ⟨m, hle, hm⟩ := grow 4
  refine hno ⟨N + 4 + 1, Or.inr ?_⟩
  have hs : after f (N + 4 + 1) = next (.retrying m) .failing := by
    rw [after, hm, hfail (N + 4) (by omega)]
  have hl : m + 1 ≥ limit := by simp only [limit]; omega
  simp only [hs, next, hl, ite_true]

/-- Needed: `waiting` must end. **Finding (replayed on real code):** a queued correction of a
server memory, edited before delivery, waits for ever and is listed as retrying. -/
theorem waiting_never_settles : ¬ Settled fun _ => .waiting := by
  have h : ∀ n, after (fun _ => .waiting) n = .retrying 0 := by
    intro n
    induction n with
    | zero => rfl
    | succ n ih => simp only [after, ih, next]
  rintro ⟨n, hn⟩
  rw [h n] at hn; rcases hn with hn | hn <;> cases hn

/-- Needed: the server must keep answering. A host that fails on the write and drops out in turn
resets the count each time, so a person is never told. -/
theorem alternating_never_settles : ¬ Settled fun n => if n % 2 = 0 then .failing else .noAnswer := by
  have h : ∀ n, after (fun n => if n % 2 = 0 then .failing else .noAnswer) n = .retrying (n % 2) := by
    intro n
    induction n with
    | zero => rfl
    | succ n ih =>
      rcases Nat.mod_two_eq_zero_or_one n with hn | hn
      · simp [after, ih, next, hn, limit]; omega
      · simp [after, ih, next, hn]; omega
  rintro ⟨n, hn⟩
  rw [h n] at hn; rcases hn with hn | hn <;> cases hn

end Progress

end PlurSpec.OutboxQueue
