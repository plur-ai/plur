import PlurSpec.KernelLock

/-!
# SaveDurable — an acknowledged save is there

**Property:** `Properties.NoAcknowledgedSaveLost`, stated there without any model.
**Model:** writers of `engrams.yaml` running inside the lock of `KernelLock.lean` (the same state
machine, not a summary of it). A writer reads the whole file, writes the whole file under a
temporary name, renames it into place, and only then answers. Crashes come at any step, of 0.25
and 0.24 writers alike.
**Result:** `no_acknowledged_save_lost`. §3 removes each protection and shows the lost save.

Covers `atomic-write.ts`, and the order load, change, `atomicWrite`, answer in the callers of
`_withStoreLock`.

How the model reads the code:
* Attempt `p` with `op p = .save` saves memory `p`. The answer may come after the lock is
  released, as in `learn`.
* A forget counts at its rename, and only an acknowledged memory is forgotten: until the
  answer, nobody has been told its id. Bulk jobs that remove rows without an owner's forget
  (compaction, a delivered team save) are not in this model; the second is in `OutboxQueue.lean`.

Replayed on real code by `concurrency-write-path.test.ts` (many writers, every save present),
`kernel-lock.test.ts` (holders killed while holding), and `outbox-per-machine.test.ts` ("a crash
before, during or after any write of the move").
Not tied to code: that a rename is atomic and that fsync makes it survive power loss. On a
platform where a folder cannot be fsynced, `durable` is an assumption, not a fact.
-/

namespace PlurSpec.SaveDurable

open PlurSpec.Properties PlurSpec.Trace PlurSpec.KernelLock

inductive Op where
  | save
  | forget (id : Nat)
  deriving DecidableEq, Repr

structure Env where
  lock : KernelLock.Env := {}
  /-- A reader or a crash sees the old file or the new one, nothing between (`rename`). -/
  atomicReplace : Bool := true
  /-- A renamed file survives power loss (fsync of the file and its folder). -/
  durable : Bool := true
  /-- The answer is given after the rename. A protection of the code. -/
  ackAfterReplace : Bool := true

inductive Phase where
  | fresh
  | loaded (snap : Nat → Bool)
  | replaced
  | answered

abbrev Seen := Event Nat Unit Unit

structure S where
  L    : KernelLock.S
  disk : Nat → Bool
  ph   : Nat → Phase
  gone : Nat → Bool
  log  : List Seen

def init : S := ⟨KernelLock.init, fun _ => false, fun _ => .fresh, fun _ => false, []⟩

def Inside (s : S) (p : Nat) : Prop := s.L.dead p = false ∧ s.L.pc p = .inside

inductive Step (e : Env) (k : Nat → Bool) (op : Nat → Op) (s : S) : S → Prop
  /-- Any step of the lock, a crash included. -/
  | lock (p : Nat) (a : Act) (L' : KernelLock.S) : KernelLock.step e.lock k s.L p a = some L' →
      Step e k op s { s with L := L' }
  | load (p : Nat) : Inside s p → s.ph p = .fresh →
      Step e k op s { s with ph := upd s.ph p (.loaded s.disk) }
  | save (p : Nat) (snap : Nat → Bool) : Inside s p → s.ph p = .loaded snap → op p = .save →
      Step e k op s { s with disk := upd snap p true, ph := upd s.ph p .replaced }
  | forget (p q : Nat) (snap : Nat → Bool) : Inside s p → s.ph p = .loaded snap → op p = .forget q →
      op q = .save → s.ph q = .answered →
      Step e k op s { s with disk := upd snap q false, ph := upd s.ph p .answered,
                             gone := upd s.gone q true, log := s.log ++ [.forgot q] }
  | answer (p : Nat) : s.L.dead p = false → op p = .save → (s.ph p = .replaced ∨ e.ackAfterReplace = false) →
      s.gone p = false → Step e k op s { s with ph := upd s.ph p .answered, log := s.log ++ [.saved p ()] }
  /-- A write that is not atomic can be cut half way. -/
  | torn (p : Nat) : Inside s p → e.atomicReplace = false →
      Step e k op s { s with disk := fun _ => false }
  /-- Power loss. (Processes die by lock steps.) -/
  | power : Step e k op s { s with disk := if e.durable then s.disk else fun _ => false,
                                   log := s.log ++ [.restarted] }
  | look (id : Nat) : Step e k op s { s with log := s.log ++ [.lookedUp id (s.disk id)] }

inductive Reach (e : Env) (k : Nat → Bool) (op : Nat → Op) : S → Prop
  | init : Reach e k op init
  | step (s s' : S) : Reach e k op s → Step e k op s s' → Reach e k op s'

/-! ## 2. The proof -/

structure Sound (e : Env) : Prop where
  lock : KernelLock.Sound e.lock
  atomicReplace : e.atomicReplace = true
  durable : e.durable = true
  ackAfterReplace : e.ackAfterReplace = true

/-- It has been inside, so it will not enter again. -/
def past : Pc → Bool
  | .inside | .unlinking | .closing | .done => true
  | _ => false

structure Inv (e : Env) (k : Nat → Bool) (op : Nat → Op) (s : S) : Prop where
  lock   : KernelLock.Reach e.lock k s.L
  past   : ∀ p, (∃ snap, s.ph p = .loaded snap) → past (s.L.pc p) = true
  snap   : ∀ p snap, Inside s p → s.ph p = .loaded snap → snap = s.disk
  kept   : ∀ q, op q = .save → (s.ph q = .replaced ∨ s.ph q = .answered) → s.gone q = false → s.disk q = true
  logged : ∀ q, Since (· = (.saved q () : Seen)) (· = .forgot q) s.log →
             op q = .save ∧ s.ph q = .answered ∧ s.gone q = false

/-- A lock step leaves a past attempt past, and only `enter` brings one inside. -/
theorem lock_past (e : KernelLock.Env) (k : Nat → Bool) (L L' : KernelLock.S) (p q : Nat) (a : Act)
    (h : KernelLock.step e k L p a = some L') (hq : past (L.pc q) = true) :
    past (L'.pc q) = true ∧ (L'.dead q = false ∧ L'.pc q = .inside → L.dead q = false ∧ L.pc q = .inside) := by
  obtain ⟨_, h⟩ := step_cases e k L L' p a h
  cases h <;> grind [past]

theorem inv_step (e : Env) (k : Nat → Bool) (op : Nat → Op) (he : Sound e) (s s' : S)
    (hi : Inv e k op s) (h : Step e k op s s') : Inv e k op s' := by
  obtain ⟨hl, hpast, hsnap, hkept, hlog⟩ := hi
  have one := one_inside e.lock k he.lock s.L hl
  cases h with
  | lock p a L' h =>
    refine ⟨.step _ _ _ _ hl h, fun q hq => (lock_past _ _ _ _ _ _ _ h (hpast q hq)).1, ?_, hkept, hlog⟩
    intro q snap hq hs
    exact hsnap q snap ((lock_past _ _ _ _ _ _ _ h (hpast q ⟨_, hs⟩)).2 hq) hs
  | load p hin hf =>
    refine ⟨hl, ?_, ?_, ?_, ?_⟩
    · intro q hq; have := hpast q; have := hin.2; grind [past]
    · intro q snap hq hs; have := hsnap q snap hq; grind
    · intro q; have := hkept q; grind
    · intro q hq; have := hlog q hq; grind
  | save p snap hin hs ho =>
    have hd := hsnap p snap hin hs
    refine ⟨hl, ?_, ?_, ?_, ?_⟩
    · intro q; have := hpast q; grind
    · intro q sn hq hs'
      have := one p q hin hq
      grind
    · intro q; have := hkept q; grind
    · intro q hq; have := hlog q hq; grind
  | forget p q snap hin hs ho hoq ha =>
    have hd := hsnap p snap hin hs
    refine ⟨hl, ?_, ?_, ?_, ?_⟩
    · intro r; have := hpast r; grind
    · intro r sn hr hs'
      have := one p r hin hr
      grind
    · intro r; have := hkept r; grind
    · intro r hr; have := hlog r; grind [since_snoc]
  | answer p hd ho hph hg =>
    have := he.ackAfterReplace
    refine ⟨hl, ?_, ?_, ?_, ?_⟩
    · intro r; have := hpast r; grind
    · intro r sn hr hs'; have := hsnap r sn hr; grind
    · intro r; have := hkept r; grind
    · intro r hr; have := hlog r; grind [since_snoc]
  | torn p _ h => rw [he.atomicReplace] at h; cases h
  | power =>
    have hd := he.durable
    refine ⟨hl, hpast, ?_, ?_, ?_⟩
    · intro r sn hr hs'; simpa [hd] using hsnap r sn hr hs'
    · intro r; simpa [hd] using hkept r
    · intro r hr; have := hlog r; grind [since_snoc]
  | look id =>
    refine ⟨hl, hpast, hsnap, hkept, ?_⟩
    intro r hr; have := hlog r; grind [since_snoc]

theorem inv_reach (e : Env) (k : Nat → Bool) (op : Nat → Op) (he : Sound e) (s : S)
    (hr : Reach e k op s) : Inv e k op s := by
  induction hr with
  | init =>
    refine ⟨.init, ?_, ?_, ?_, ?_⟩
    · rintro p ⟨_, h⟩; cases h
    · intro p sn _ h; cases h
    · intro q _ h; rcases h with h | h <;> cases h
    · intro q h; exact absurd h (since_nil _ _)
  | step s s' _ h ih => exact inv_step e k op he s s' ih h

/-- **No acknowledged save is lost**: the property of `Properties.lean`, for every trace of the
model. Any number of writers of both versions, any interleaving, crashes and power loss anywhere. -/
theorem no_acknowledged_save_lost (e : Env) (k : Nat → Bool) (op : Nat → Op) (he : Sound e) :
    Holds (fun t : Trace Nat Unit Unit => ∃ s, Reach e k op s ∧ s.log = t) NoAcknowledgedSaveLost := by
  rintro t ⟨s, hr, rfl⟩
  have main : ∀ q, OnlyAfter (· = (.saved q () : Seen)) (· = .lookedUp q false) (· = .forgot q) s.log := by
    intro q
    induction hr with
    | init => exact onlyAfter_nil _ _ _
    | step s s' hr h ih =>
      have hi := inv_reach e k op he s hr
      cases h with
      | lock => exact ih
      | load => exact ih
      | save => exact ih
      | torn => exact ih
      | forget => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | answer => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | power => exact onlyAfter_snoc _ _ _ _ _ ih (by intro h; cases h)
      | look id =>
        refine onlyAfter_snoc _ _ _ _ _ ih ?_
        intro hb hs
        obtain ⟨h1, h2, h3⟩ := hi.logged q hs
        have := hi.kept q h1 (Or.inr h2) h3
        injection hb with h4 h5
        subst h4; rw [this] at h5; cases h5
  intro id scope i j hij hi hj
  obtain ⟨n, c, h1, h2, h3, rfl⟩ := main id i j _ _ hij hi rfl hj rfl
  exact ⟨n, h1, h2, h3⟩

/-! ## 3. Not vacuous, and every protection is needed

An executable copy of the steps, checked against `Step` by `exec_sound`. -/

inductive Do where
  | lock (p : Nat) (a : Act)
  | load (p : Nat) | save (p : Nat) | forget (p : Nat) | answer (p : Nat) | torn (p : Nat)
  | power
  | look (id : Nat)

/-- Attempt 9 forgets memory 1; every other attempt saves. -/
def ops (p : Nat) : Op := if p = 9 then .forget 1 else .save

def exec (e : Env) (s : S) : Do → Option S
  | .lock p a => (KernelLock.step e.lock mixed s.L p a).map fun L => { s with L := L }
  | .load p => match s.L.dead p, s.L.pc p, s.ph p with
    | false, .inside, .fresh => some { s with ph := upd s.ph p (.loaded s.disk) }
    | _, _, _ => none
  | .save p => match s.L.dead p, s.L.pc p, s.ph p, ops p with
    | false, .inside, .loaded snap, .save => some { s with disk := upd snap p true, ph := upd s.ph p .replaced }
    | _, _, _, _ => none
  | .forget p => match s.L.dead p, s.L.pc p, s.ph p, ops p with
    | false, .inside, .loaded snap, .forget q => match ops q, s.ph q with
      | .save, .answered => some { s with disk := upd snap q false, ph := upd s.ph p .answered,
                                          gone := upd s.gone q true, log := s.log ++ [.forgot q] }
      | _, _ => none
    | _, _, _, _ => none
  | .answer p => match s.L.dead p, ops p, s.ph p, e.ackAfterReplace, s.gone p with
    | false, .save, .replaced, _, false | false, .save, _, false, false =>
      some { s with ph := upd s.ph p .answered, log := s.log ++ [.saved p ()] }
    | _, _, _, _, _ => none
  | .torn p => match s.L.dead p, s.L.pc p, e.atomicReplace with
    | false, .inside, false => some { s with disk := fun _ => false }
    | _, _, _ => none
  | .power => some { s with disk := if e.durable then s.disk else fun _ => false, log := s.log ++ [.restarted] }
  | .look id => some { s with log := s.log ++ [.lookedUp id (s.disk id)] }

theorem exec_sound (e : Env) (s s' : S) (d : Do) (h : exec e s d = some s') : Step e mixed ops s s' := by
  cases d with
  | lock p a =>
    simp only [exec, Option.map_eq_some_iff] at h
    obtain ⟨L, hL, rfl⟩ := h; exact .lock p a L hL
  | load p => simp only [exec] at h; split at h <;> cases h; exact .load p ⟨‹_›, ‹_›⟩ ‹_›
  | save p => simp only [exec] at h; split at h <;> cases h; exact .save p _ ⟨‹_›, ‹_›⟩ ‹_› ‹_›
  | forget p =>
    simp only [exec] at h
    split at h
    · split at h <;> cases h
      exact .forget p _ _ ⟨‹_›, ‹_›⟩ ‹_› ‹_› ‹_› ‹_›
    · cases h
  | answer p =>
    simp only [exec] at h
    split at h <;> cases h
    · exact .answer p ‹_› ‹_› (Or.inl ‹_›) ‹_›
    · exact .answer p ‹_› ‹_› (Or.inr ‹_›) ‹_›
  | torn p => simp only [exec] at h; split at h <;> cases h; exact .torn p ⟨‹_›, ‹_›⟩ ‹_›
  | power => cases h; exact .power
  | look id => cases h; exact .look id

def runs (e : Env) : S → List Do → Option S
  | s, [] => some s
  | s, d :: ds => (exec e s d).bind fun s' => runs e s' ds

/-- What an observer saw: (what, which memory, found). -/
def brief : Seen → Option (String × Nat)
  | .saved id _ => some ("saved", id)
  | .forgot id => some ("forgot", id)
  | .lookedUp id true => some ("found", id)
  | .lookedUp id false => some ("missing", id)
  | _ => none

def see (e : Env) (ds : List Do) : Option (List (String × Nat)) :=
  (runs e init ds).map fun s => s.log.filterMap brief

def enter (p : Nat) : List Do := (acquire p).map fun x => .lock x.1 x.2
def leave (p : Nat) : List Do := (release p).map fun x => .lock x.1 x.2
def take (p : Nat) : List Do :=
  ([(p, Act.start)] ++ steal p ++ [(p, Act.publish), (p, Act.enter)]).map fun x => .lock x.1 x.2

/-- A new and a 0.24 writer, a kill after the rename, power loss, a forget: everything
acknowledged is found, and the forgotten one is not. -/
theorem saves_survive :
    see {} (enter 1 ++ [.load 1, .save 1] ++ leave 1 ++ [.answer 1] ++
            enter 10 ++ [.load 10, .save 10, .answer 10, .lock 10 .die, .power] ++
            take 9 ++ [.look 1, .load 9, .forget 9, .look 1, .look 10]) =
      some [("saved", 1), ("saved", 10), ("found", 1), ("forgot", 1), ("missing", 1), ("found", 10)] := by decide

/-- **The age takeover loses a save.** The two holders of `age_takeover_two_holders` both read the
file before either writes it; the second rename drops the first one's acknowledged memory. -/
theorem age_takeover_loses_save :
    see { lock := { heartbeatInTime := false } }
      (enter 1 ++ [.load 1] ++ take 10 ++ [.load 10, .save 10, .answer 10, .save 1, .answer 1, .look 10]) =
      some [("saved", 10), ("saved", 1), ("missing", 10)] := by decide

/-- A write in place, cut by a crash. -/
theorem torn_write_loses_save :
    see { atomicReplace := false }
      (enter 1 ++ [.load 1, .save 1, .answer 1] ++ leave 1 ++ enter 2 ++ [.load 2, .torn 2, .lock 2 .die, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

/-- No fsync, then power loss. -/
theorem no_fsync_loses_save :
    see { durable := false } (enter 1 ++ [.load 1, .save 1, .answer 1, .power, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

/-- An answer before the rename, then a crash. -/
theorem early_answer_loses_save :
    see { ackAfterReplace := false } (enter 1 ++ [.load 1, .answer 1, .lock 1 .die, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

end PlurSpec.SaveDurable
