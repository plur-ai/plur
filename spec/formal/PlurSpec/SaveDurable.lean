import PlurSpec.KernelLock

/-!
# SaveDurable — an acknowledged save is there

**Property:** `Properties.NoAcknowledgedSaveLost`, stated there without any model.
**Model:** writers of `engrams.yaml` running inside the lock of `KernelLock.lean` (the same state
machine, not a summary of it). A writer reads the whole file, writes the whole file under a
temporary name, checks that the lock file is still its own (`assertLockHeld`; 0.25 only), renames,
and only then answers. Crashes come at any step, of 0.25 and 0.24 writers alike.
**Result:** `no_acknowledged_save_lost`. It does not assume that nobody loses the lock. It assumes:
* `windowQuiet`: no takeover lands between a 0.25 writer's check and its rename. That takes a stall
  of 60 s right there, or a takeover that had already decided when the writer woke and that
  then finishes, and reads the store, inside those few instructions;
* `oldAwake`: a 0.24 writer is not taken over while it lives. It has no check.
Where the lock itself is sound, neither is needed: `sound_lock_suffices`. §3 removes each
protection and shows the lost save.

Covers `atomic-write.ts`, and the order load, change, `atomicWrite`, answer in the callers of
`_withStoreLock`.

How the model reads the code:
* Attempt `p` with `op p = .save` saves memory `p`. The answer may come after the lock is
  released, as in `learn`. A failed check throws: nothing is renamed or answered, and a retry is
  another attempt.
* A forget counts at its rename, and only an acknowledged memory is forgotten: until the
  answer, nobody has been told its id. Bulk jobs that remove rows without an owner's forget
  (compaction, a delivered team save) are not in this model; the second is in `OutboxQueue.lean`.

Replayed on real code by `lock-lost.test.ts` (a stalled holder gives up or tries again, and the
other's save is kept), `concurrency-write-path.test.ts` (many writers, every save present),
`kernel-lock.test.ts` (holders killed while holding), and `outbox-per-machine.test.ts`.
Not tied to code: that a rename is atomic and that fsync makes it survive power loss; a lock file
that exists but cannot be read, which the check lets pass; and git, which replaces files itself
during a sync. There the check runs before each command, so a stall of 60 s inside one counts.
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
  /-- A 0.25 writer looks at its lock file before the rename. A protection of the code. -/
  checks : Bool := true
  /-- Nobody takes the lock file between that look and the rename. -/
  windowQuiet : Bool := true
  /-- Nobody takes the lock file of a live 0.24 writer. -/
  oldAwake : Bool := true
  /-- The answer is given after the rename. A protection of the code. -/
  ackAfterReplace : Bool := true

inductive Phase where
  | fresh
  | loaded (snap : Nat → Bool)
  | checked (snap : Nat → Bool)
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

/-- A live attempt whose lock file must stay in place: a 0.25 writer between its check and its
rename, or a 0.24 writer from the moment it published (`v p` says `p` is 0.25). -/
def Needs (e : Env) (v : Nat → Bool) (s : S) (L : KernelLock.S) (p : Nat) : Prop :=
  L.dead p = false ∧
    ((e.windowQuiet = true ∧ L.pc p = .inside ∧ ∃ snap, s.ph p = .checked snap) ∨
     (e.oldAwake = true ∧ v p = false ∧ (L.pc p).owns = true))

inductive Step (e : Env) (k v : Nat → Bool) (op : Nat → Op) (s : S) : S → Prop
  /-- Any step of the lock, a crash and a takeover included, that the two assumptions allow. -/
  | lock (p : Nat) (a : Act) (L' : KernelLock.S) : KernelLock.step e.lock k s.L p a = some L' →
      (∀ q, Needs e v s L' q → L'.file = some q) → Step e k v op s { s with L := L' }
  | load (p : Nat) : Inside s p → s.ph p = .fresh →
      Step e k v op s { s with ph := upd s.ph p (.loaded s.disk) }
  /-- `assertLockHeld`. A 0.24 writer passes without looking. -/
  | check (p : Nat) (snap : Nat → Bool) : Inside s p → s.ph p = .loaded snap →
      (v p = true → e.checks = true → s.L.file = some p) →
      Step e k v op s { s with ph := upd s.ph p (.checked snap) }
  | save (p : Nat) (snap : Nat → Bool) : Inside s p → s.ph p = .checked snap → op p = .save →
      Step e k v op s { s with disk := upd snap p true, ph := upd s.ph p .replaced }
  | forget (p q : Nat) (snap : Nat → Bool) : Inside s p → s.ph p = .checked snap → op p = .forget q →
      op q = .save → s.ph q = .answered →
      Step e k v op s { s with disk := upd snap q false, ph := upd s.ph p .answered,
                               gone := upd s.gone q true, log := s.log ++ [.forgot q] }
  | answer (p : Nat) : s.L.dead p = false → op p = .save → (s.ph p = .replaced ∨ e.ackAfterReplace = false) →
      s.gone p = false → Step e k v op s { s with ph := upd s.ph p .answered, log := s.log ++ [.saved p ()] }
  /-- A write that is not atomic can be cut half way. -/
  | torn (p : Nat) : Inside s p → e.atomicReplace = false →
      Step e k v op s { s with disk := fun _ => false }
  /-- Power loss. (Processes die by lock steps.) -/
  | power : Step e k v op s { s with disk := if e.durable then s.disk else fun _ => false,
                                     log := s.log ++ [.restarted] }
  | look (id : Nat) : Step e k v op s { s with log := s.log ++ [.lookedUp id (s.disk id)] }

inductive Reach (e : Env) (k v : Nat → Bool) (op : Nat → Op) : S → Prop
  | init : Reach e k v op init
  | step (s s' : S) : Reach e k v op s → Step e k v op s s' → Reach e k v op s'

/-! ## 2. The proof -/

/-- Nothing about the lock's own assumptions (`KernelLock.Sound`) is asked for. -/
structure Sound (e : Env) : Prop where
  atomicReplace : e.atomicReplace = true
  durable : e.durable = true
  ackAfterReplace : e.ackAfterReplace = true
  checks : e.checks = true
  windowQuiet : e.windowQuiet = true
  oldAwake : e.oldAwake = true

/-- Before it publishes. -/
def early : Pc → Bool
  | .idle | .ready | .guarding _ | .armed _ | .dropping _ => true
  | _ => false

/-- It holds a copy of the store. -/
def Phase.snap : Phase → Option (Nat → Bool)
  | .loaded s | .checked s => some s
  | _ => none

structure Inv (v : Nat → Bool) (op : Nat → Op) (s : S) : Prop where
  late   : ∀ p, s.ph p ≠ .fresh → (s.ph p).snap ≠ none → early (s.L.pc p) = false
  /-- While the lock file is its own, its copy is the store. -/
  snap   : ∀ p snap, Inside s p → (s.ph p).snap = some snap → s.L.file = some p → snap = s.disk
  win    : ∀ p snap, Inside s p → s.ph p = .checked snap → s.L.file = some p
  old    : ∀ p, s.L.dead p = false → v p = false → (s.L.pc p).owns = true → s.L.file = some p
  kept   : ∀ q, op q = .save → (s.ph q = .replaced ∨ s.ph q = .answered) → s.gone q = false → s.disk q = true
  logged : ∀ q, Since (· = (.saved q () : Seen)) (· = .forgot q) s.log →
             op q = .save ∧ s.ph q = .answered ∧ s.gone q = false

/-- A lock file once lost does not come back: an attempt publishes once. And only one that
has published can be inside. -/
theorem lock_late (e : KernelLock.Env) (k : Nat → Bool) (L L' : KernelLock.S) (p q : Nat) (a : Act)
    (h : KernelLock.step e k L p a = some L') (hq : early (L.pc q) = false) :
    early (L'.pc q) = false ∧ (L'.file = some q → L.file = some q) := by
  obtain ⟨_, h⟩ := step_cases e k L L' p a h
  cases h <;> grind [early]

/-- Entering. -/
theorem lock_inside (e : KernelLock.Env) (k : Nat → Bool) (L L' : KernelLock.S) (p q : Nat) (a : Act)
    (h : KernelLock.step e k L p a = some L') (hq : L'.dead q = false ∧ L'.pc q = .inside) :
    L.dead q = false ∧ (L.pc q = .inside ∨ L.pc q = .published) := by
  obtain ⟨_, h⟩ := step_cases e k L L' p a h
  cases h <;> grind

/-- A copy of the store is only ever held by one that has been inside. -/
def Been (s : S) : Prop := ∀ p, (s.ph p).snap ≠ none →
  s.L.pc p = .inside ∨ s.L.pc p = .unlinking ∨ s.L.pc p = .closing ∨ s.L.pc p = .done

theorem been_lock (e : KernelLock.Env) (k : Nat → Bool) (s : S) (L' : KernelLock.S) (p : Nat) (a : Act)
    (h : KernelLock.step e k s.L p a = some L') (hb : Been s) : Been { s with L := L' } := by
  intro q hq
  have := hb q hq
  obtain ⟨_, h⟩ := step_cases e k s.L L' p a h
  cases h <;> grind

theorem been_reach (e : Env) (k v : Nat → Bool) (op : Nat → Op) (s : S) (hr : Reach e k v op s) : Been s := by
  induction hr with
  | init => intro p h; exact absurd rfl h
  | step s s' _ h ih =>
    cases h with
    | lock p a L' h _ => exact been_lock e.lock k s L' p a h ih
    | _ => intro q hq; have := ih q; grind [Phase.snap, Inside]

theorem inv_step (e : Env) (k v : Nat → Bool) (op : Nat → Op) (he : Sound e) (s s' : S) (hbn : Been s)
    (hi : Inv v op s) (h : Step e k v op s s') : Inv v op s' := by
  obtain ⟨hlate, hsnap, hwin, hold, hkept, hlog⟩ := hi
  cases h with
  | lock p a L' h hn =>
    refine ⟨fun q h1 h2 => (lock_late _ _ _ _ _ _ _ h (hlate q h1 h2)).1, ?_, ?_, ?_, hkept, hlog⟩
    · intro q sn hq hs hf
      have hne : (s.ph q).snap ≠ none := by rw [hs]; simp
      have hfr : s.ph q ≠ .fresh := by intro h; rw [h] at hne; exact hne rfl
      have h0 := (lock_late _ _ _ _ _ _ _ h (hlate q hfr hne)).2 hf
      have h1 := lock_inside _ _ _ _ _ _ _ h hq
      refine hsnap q sn ⟨h1.1, ?_⟩ hs h0
      have := hbn q hne; grind
    · intro q sn hq hs; exact hn q ⟨hq.1, Or.inl ⟨he.windowQuiet, hq.2, sn, hs⟩⟩
    · intro q hd hv ho; exact hn q ⟨hd, Or.inr ⟨he.oldAwake, hv, ho⟩⟩
  | load p hin hf =>
    refine ⟨?_, ?_, ?_, hold, ?_, ?_⟩
    · intro q; have := hlate q; have := hin.2; grind [early]
    · intro q sn hq hs; have := hsnap q sn hq; grind [Phase.snap]
    · intro q sn hq hs; have := hwin q sn hq; grind
    · intro q; have := hkept q; grind
    · intro q hq; have := hlog q hq; grind
  | check p sn0 hin hs0 hc =>
    have hf : s.L.file = some p := by
      cases hv : v p with
      | true => exact hc hv he.checks
      | false => exact hold p hin.1 hv (by rw [hin.2]; rfl)
    refine ⟨?_, ?_, ?_, hold, ?_, ?_⟩
    · intro q; have := hlate q; grind [Phase.snap]
    · intro q sn hq hs; have := hsnap q sn hq; grind [Phase.snap]
    · intro q sn hq hs; have := hwin q sn hq; grind
    · intro q; have := hkept q; grind
    · intro q hq; have := hlog q hq; grind
  | save p snap hin hs ho =>
    have hf := hwin p snap hin hs
    have hd := hsnap p snap hin (by rw [hs]; rfl) hf
    refine ⟨?_, ?_, ?_, hold, ?_, ?_⟩
    · intro q; have := hlate q; grind [Phase.snap]
    · intro q sn hq hs' hf'; simp only at hf'; rw [hf] at hf'; cases hf'; simp [upd, Phase.snap] at hs'
    · intro q sn hq hs'; have := hwin q sn hq; grind
    · intro q; have := hkept q; grind
    · intro q hq; have := hlog q hq; grind
  | forget p q snap hin hs ho hoq ha =>
    have hf := hwin p snap hin hs
    have hd := hsnap p snap hin (by rw [hs]; rfl) hf
    refine ⟨?_, ?_, ?_, hold, ?_, ?_⟩
    · intro r; have := hlate r; grind [Phase.snap]
    · intro r sn hq hs' hf'; simp only at hf'; rw [hf] at hf'; cases hf'; simp [upd, Phase.snap] at hs'
    · intro r sn hr hs'; have := hwin r sn hr; grind
    · intro r; have := hkept r; grind
    · intro r hr; have := hlog r; grind [since_snoc]
  | answer p hd ho hph hg =>
    have := he.ackAfterReplace
    refine ⟨?_, ?_, ?_, hold, ?_, ?_⟩
    · intro r; have := hlate r; grind [Phase.snap]
    · intro r sn hr hs' hf; have := hsnap r sn hr; grind [Phase.snap]
    · intro r sn hr hs'; have := hwin r sn hr; grind
    · intro r; have := hkept r; grind
    · intro r hr; have := hlog r; grind [since_snoc]
  | torn p _ h => rw [he.atomicReplace] at h; cases h
  | power =>
    have hd := he.durable
    refine ⟨hlate, ?_, hwin, hold, ?_, ?_⟩
    · intro r sn hr hs' hf; simpa [hd] using hsnap r sn hr hs' hf
    · intro r; simpa [hd] using hkept r
    · intro r hr; have := hlog r; grind [since_snoc]
  | look id =>
    refine ⟨hlate, hsnap, hwin, hold, hkept, ?_⟩
    intro r hr; have := hlog r; grind [since_snoc]

theorem inv_reach (e : Env) (k v : Nat → Bool) (op : Nat → Op) (he : Sound e) (s : S)
    (hr : Reach e k v op s) : Inv v op s := by
  induction hr with
  | init =>
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro p h; exact absurd rfl h
    · intro p sn _ h; cases h
    · intro p sn _ h; cases h
    · intro p _ _ h; cases h
    · intro q _ h; rcases h with h | h <;> cases h
    · intro q h; exact absurd h (since_nil _ _)
  | step s s' hr h ih => exact inv_step e k v op he s s' (been_reach e k v op s hr) ih h

/-- **No acknowledged save is lost**: the property of `Properties.lean`, for every trace of the
model. Any number of writers of both versions, any interleaving, crashes, power loss, and stalled
0.25 writers that lose their lock. -/
theorem no_acknowledged_save_lost (e : Env) (k v : Nat → Bool) (op : Nat → Op) (he : Sound e) :
    Holds (fun t : Trace Nat Unit Unit => ∃ s, Reach e k v op s ∧ s.log = t) NoAcknowledgedSaveLost := by
  rintro t ⟨s, hr, rfl⟩
  have main : ∀ q, OnlyAfter (· = (.saved q () : Seen)) (· = .lookedUp q false) (· = .forgot q) s.log := by
    intro q
    induction hr with
    | init => exact onlyAfter_nil _ _ _
    | step s s' hr h ih =>
      have hi := inv_reach e k v op he s hr
      cases h with
      | lock => exact ih
      | load => exact ih
      | check => exact ih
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

/-- **Where the lock is sound, the two timing assumptions come for free**: nobody takes a live
holder's lock file, so every behaviour is already one they allow. -/
theorem sound_lock_suffices (e : Env) (k v : Nat → Bool) (op : Nat → Op) (hl : KernelLock.Sound e.lock)
    (s : S) (hr : Reach e k v op s) : Reach { e with windowQuiet := true, oldAwake := true } k v op s := by
  have both : KernelLock.Reach e.lock k s.L ∧ Reach { e with windowQuiet := true, oldAwake := true } k v op s := by
    induction hr with
    | init => exact ⟨.init, .init⟩
    | step s s' _ h ih =>
      obtain ⟨hL, hR⟩ := ih
      cases h with
      | lock p a L' h hn =>
        have hL' := KernelLock.Reach.step _ _ _ _ hL h
        refine ⟨hL', .step _ _ hR (.lock p a L' h fun q hq => ?_)⟩
        refine (KernelLock.inv_reach e.lock k hl L' hL').own q hq.1 ?_
        rcases hq.2 with ⟨_, h, _⟩ | ⟨_, _, h⟩
        · rw [h]; rfl
        · exact h
      | load p a b => exact ⟨hL, .step _ _ hR (.load p a b)⟩
      | check p sn a b c => exact ⟨hL, .step _ _ hR (.check p sn a b c)⟩
      | save p sn a b c => exact ⟨hL, .step _ _ hR (.save p sn a b c)⟩
      | forget p q sn a b c d f => exact ⟨hL, .step _ _ hR (.forget p q sn a b c d f)⟩
      | answer p a b c d => exact ⟨hL, .step _ _ hR (.answer p a b c d)⟩
      | torn p a b => exact ⟨hL, .step _ _ hR (.torn p a b)⟩
      | power => exact ⟨hL, .step _ _ hR .power⟩
      | look id => exact ⟨hL, .step _ _ hR (.look id)⟩
  exact both.2

/-! ## 3. Not vacuous, and every protection is needed

`exec` runs one step. It leaves the two timing assumptions to the schedule: a schedule shows
what happens, and its name says which assumption it breaks. `exec_sound` ties it to `Step`.
Attempts 0 to 9 are 0.25 writers, 10 and up are 0.24 clients. -/

inductive Do where
  | lock (p : Nat) (a : Act)
  | load (p : Nat) | check (p : Nat) | save (p : Nat) | forget (p : Nat) | answer (p : Nat) | torn (p : Nat)
  | power
  | look (id : Nat)

/-- Attempt 9 forgets memory 1; every other attempt saves. -/
def ops (p : Nat) : Op := if p = 9 then .forget 1 else .save

def exec (e : Env) (s : S) : Do → Option S
  | .lock p a => (KernelLock.step e.lock mixed s.L p a).map fun L => { s with L := L }
  | .load p => match s.L.dead p, s.L.pc p, s.ph p with
    | false, .inside, .fresh => some { s with ph := upd s.ph p (.loaded s.disk) }
    | _, _, _ => none
  | .check p => match s.L.dead p, s.L.pc p, s.ph p with
    | false, .inside, .loaded snap =>
      if mixed p = true → e.checks = true → s.L.file = some p then some { s with ph := upd s.ph p (.checked snap) }
      else none
    | _, _, _ => none
  | .save p => match s.L.dead p, s.L.pc p, s.ph p, ops p with
    | false, .inside, .checked snap, .save => some { s with disk := upd snap p true, ph := upd s.ph p .replaced }
    | _, _, _, _ => none
  | .forget p => match s.L.dead p, s.L.pc p, s.ph p, ops p with
    | false, .inside, .checked snap, .forget q => match ops q, s.ph q with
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

theorem exec_sound (e : Env) (h1 : e.windowQuiet = false) (h2 : e.oldAwake = false) (s s' : S) (d : Do)
    (h : exec e s d = some s') : Step e mixed mixed ops s s' := by
  cases d with
  | lock p a =>
    simp only [exec, Option.map_eq_some_iff] at h
    obtain ⟨L, hL, rfl⟩ := h; exact .lock p a L hL (by rintro q ⟨_, h | h⟩ <;> simp_all)
  | load p => simp only [exec] at h; split at h <;> cases h; exact .load p ⟨‹_›, ‹_›⟩ ‹_›
  | check p =>
    simp only [exec] at h
    split at h
    · split at h
      · cases h; exact .check p _ ⟨‹_›, ‹_›⟩ ‹_› ‹_›
      · cases h
    · cases h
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

/-- Load, check, rename. -/
def write (p : Nat) : List Do := [.load p, .check p, .save p]

/-- A new and a 0.24 writer, a kill after the rename, power loss, a forget: everything
acknowledged is found, and the forgotten one is not. -/
theorem saves_survive :
    see {} (enter 1 ++ write 1 ++ leave 1 ++ [.answer 1] ++
            enter 10 ++ write 10 ++ [.answer 10, .lock 10 .die, .power] ++
            take 9 ++ [.look 1, .load 9, .check 9, .forget 9, .look 1, .look 10]) =
      some [("saved", 1), ("saved", 10), ("found", 1), ("forgot", 1), ("missing", 1), ("found", 10)] := by decide

/-- The lock's clock assumption is off in the next four. -/
def stall : Env := { lock := { heartbeatInTime := false } }

/-- **A stalled 0.25 writer gives up.** It loaded, stalled, and a 0.24 client took the lock by age and
saved. Its check fails (the schedule cannot go on), and the other's save is there. -/
theorem stalled_holder_gives_up :
    see stall (enter 1 ++ [.load 1] ++ take 10 ++ write 10 ++ [.answer 10, .check 1]) = none ∧
    see stall (enter 1 ++ [.load 1] ++ take 10 ++ write 10 ++ [.answer 10, .look 10]) =
      some [("saved", 10), ("found", 10)] := by decide

/-- Needed: the check. Without it the stalled writer drops the acknowledged memory. -/
theorem age_takeover_loses_save :
    see { stall with checks := false }
      (enter 1 ++ [.load 1] ++ take 10 ++ write 10 ++ [.answer 10, .check 1, .save 1, .answer 1, .look 10]) =
      some [("saved", 10), ("saved", 1), ("missing", 10)] := by decide

/-- Needed: `windowQuiet`. The takeover lands between the check and the rename. -/
theorem takeover_in_window_loses_save :
    see stall (enter 1 ++ [.load 1, .check 1] ++ take 10 ++ write 10 ++ [.answer 10, .save 1, .answer 1, .look 10]) =
      some [("saved", 10), ("saved", 1), ("missing", 10)] := by decide

/-- Needed: `oldAwake`. A stalled 0.24 writer, taken over by a 0.25 one, wakes and writes. -/
theorem stalled_old_writer_loses_save :
    see stall (enter 10 ++ [.load 10] ++ take 1 ++ write 1 ++ [.answer 1, .check 10, .save 10, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

/-- A write in place, cut by a crash. -/
theorem torn_write_loses_save :
    see { atomicReplace := false }
      (enter 1 ++ write 1 ++ [.answer 1] ++ leave 1 ++ enter 2 ++ [.load 2, .torn 2, .lock 2 .die, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

/-- No fsync, then power loss. -/
theorem no_fsync_loses_save :
    see { durable := false } (enter 1 ++ write 1 ++ [.answer 1, .power, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

/-- An answer before the rename, then a crash. -/
theorem early_answer_loses_save :
    see { ackAfterReplace := false } (enter 1 ++ [.load 1, .answer 1, .lock 1 .die, .look 1]) =
      some [("saved", 1), ("missing", 1)] := by decide

end PlurSpec.SaveDurable
