import PlurSpec.Trace

/-!
# KernelLock — the store lock of 0.25, with 0.24 clients on the same file

**Property** (§1, written before the model): at most one attempt is inside the lock.
**Model** (§2): attempts of both versions, every interleaving, a crash between any two steps.
**Result** (§3): the property holds when five named assumptions hold (`Env`). Each is a switch,
and §4 shows a trace with two holders, or a stuck lock, for each one switched off.

Covers `store/kernel-lock.ts`, `store/async-lock.ts` (`LockAttempt`, `takeOver`), `file-lock.ts`.

Checked against 0.25.1 structural slim-down (wave 2a-1): still holds. `store/async-lock.ts`
changed only `LockLostError` to extend `PlurError` (preserving its class name, message, and
`instanceof` checks); no lock acquisition, takeover, or release branch changed.

Checked against 0.26.0 (2026-12-21): still holds. `store/async-lock.ts` removed only the
unused deprecated `publishLockFileSync` export; no lock acquisition, takeover, heartbeat,
or release branch changed.

How the model reads the code:
* One number is one acquisition (one token), not one process. A process may make many; each is
  used once. Letting attempts die one by one allows more behaviour than a process dying does.
* `k p` says attempt `p` holds the kernel lock first (0.25 with `node:sqlite`). An attempt with
  `k p = false` is a 0.24 client, or 0.25 where the kernel lock is unavailable.
* The steal guard is one owner per judged token, replaced only when the owner is dead. That the
  ladder of guard files provides this is `R2Persist.Guard.ladder_guard_excl`.
* `take` removes whatever lock file is at the path, even if it changed since the look, and never
  puts it back. The code puts it back when it can; the model assumes the worst.

Replayed on real code by `packages/core/test/kernel-lock.test.ts`: 0.24.1 and current writers over
1,000 holds with kills (`at_most_one_holder`); "a holder killed with SIGKILL is replaced … whatever
its lock file says" (`killed_holder_replaced`); "a real holder whose lock FILE was removed is
still waited for" (`kernel_holders_exclusive`); "an older client still moving a lock aside".
`formal-r2-persist-guard.test.ts` covers the guard. `async-lock-takeover-recheck.test.ts` covers
the second look under the guard.

Not tied to code by a test, or not modelled:
* the five assumptions (they are about the operating system and the clock);
* the wait for live guards before a hold starts, and the final look at the lock file. Both only
  refuse a hold, so leaving them out makes the result stronger;
* an EMPTY lock file (written by clients older than 0.24), which has no token;
* opening a `.lockdb` with ordinary file calls, which makes POSIX drop the lock. The lock database
  being deleted while held is tested, not modelled.
-/

namespace PlurSpec.KernelLock

open PlurSpec.Trace

/-! ## 1. The property -/

inductive Ev where
  | entered (p : Nat)
  | left (p : Nat)
  | died (p : Nat)
  deriving DecidableEq, Repr

/-- Once `p` is inside, nobody enters until `p` left or died. -/
def AtMostOneHolder (t : List Ev) : Prop :=
  ∀ p q, OnlyAfter (· = .entered p) (· = .entered q) (fun e => e = .left p ∨ e = .died p) t

/-! ## 2. The model -/

/-- What the lock relies on. `true` is the assumption. -/
structure Env where
  /-- Creating the lock file fails when one exists (`link`, `O_EXCL`). True on a local filesystem. -/
  atomicCreate : Bool := true
  /-- SQLite's exclusive transaction excludes every other one on that file. True on a local
  filesystem; a network mount, or two machines with one hostname, may not provide it. -/
  kernelExclusive : Bool := true
  /-- The operating system frees the kernel lock of a dead process. -/
  kernelFreesDead : Bool := true
  /-- A process reported gone is gone: one machine and one process-id namespace per hostname. -/
  goneIsGone : Bool := true
  /-- No live holder leaves its lock file untouched past the stale threshold (60 s). Age is used
  only for a holder that cannot be probed: another machine or container, or an old token.
  A suspended laptop breaks this. Saves do not rest on it: `SaveDurable.lean`. -/
  heartbeatInTime : Bool := true
  /-- The steal guard is in force. A protection of the code, not an assumption. -/
  guarded : Bool := true

inductive Pc where
  | idle
  | ready                -- kernel lock in hand, or none to be had
  | guarding (h : Nat)   -- inside the steal guard for token `h`
  | armed (h : Nat)      -- judged `h` abandoned under the guard, about to rename
  | dropping (h : Nat)   -- renamed, or changed its mind; still owns the guard
  | published            -- its lock file is in place
  | inside
  | unlinking            -- read its own token, about to remove the file
  | closing              -- lock file dealt with, kernel lock still held
  | done
  deriving DecidableEq, Repr

structure S where
  pc    : Nat → Pc
  dead  : Nat → Bool
  kern  : Option Nat
  file  : Option Nat
  guard : Nat → Option Nat
  log   : List Ev

def init : S := ⟨fun _ => .idle, fun _ => false, none, none, fun _ => none, []⟩

def upd {β : Type} (f : Nat → β) (p : Nat) (v : β) : Nat → β := fun q => if q = p then v else f q

@[simp, grind =] theorem upd_apply {β : Type} (f : Nat → β) (p q : Nat) (v : β) :
    upd f p v q = if q = p then v else f q := rfl

inductive Act where
  | start | publish | enter | guard | look | take | drop | leave | quit
  | unlink (ok : Bool)
  | close | die
  deriving DecidableEq, Repr

def ownerGone (s : S) (h : Nat) : Bool :=
  match s.guard h with
  | none => true
  | some q => s.dead q

/-- May `p` treat the lock file of `h` as abandoned? Its process is gone; or both use the kernel
lock and `p` holds it now, so `h` does not (no pid, no clock); or an assumption failed. -/
def judges (e : Env) (k : Nat → Bool) (s : S) (p h : Nat) : Bool :=
  s.dead h || (k p && k h && s.kern == some p) || !e.goneIsGone || !e.heartbeatInTime

def step (e : Env) (k : Nat → Bool) (s : S) (p : Nat) (a : Act) : Option S :=
  if s.dead p then none else
  match a, s.pc p with
  | .start, .idle =>
    if k p then
      if s.kern = none ∨ e.kernelExclusive = false then
        some { s with pc := upd s.pc p .ready, kern := some p } else none
    else some { s with pc := upd s.pc p .ready }
  | .publish, .ready =>
    if s.file = none ∨ e.atomicCreate = false then
      some { s with pc := upd s.pc p .published, file := some p } else none
  | .enter, .published => some { s with pc := upd s.pc p .inside, log := s.log ++ [.entered p] }
  | .guard, .ready =>
    match s.file with
    | some h =>
      if ownerGone s h = true ∨ e.guarded = false then
        some { s with pc := upd s.pc p (.guarding h), guard := upd s.guard h (some p) } else none
    | none => none
  | .look, .guarding h =>
    if s.file = some h ∧ judges e k s p h = true then some { s with pc := upd s.pc p (.armed h) }
    else some { s with pc := upd s.pc p (.dropping h) }
  | .take, .armed h => some { s with pc := upd s.pc p (.dropping h), file := none }
  | .drop, .dropping h =>
    some { s with pc := upd s.pc p .ready,
                  guard := upd s.guard h (if s.guard h = some p then none else s.guard h) }
  | .leave, .inside =>
    some { s with pc := upd s.pc p (if s.file = some p then .unlinking else .closing),
                  log := s.log ++ [.left p] }
  -- Giving up before the hold started.
  | .quit, .ready => some { s with pc := upd s.pc p .closing }
  | .quit, .published => some { s with pc := upd s.pc p (if s.file = some p then .unlinking else .closing) }
  -- `unlink` removes whatever is there; it may also fail and leave the file behind.
  | .unlink ok, .unlinking =>
    some { s with pc := upd s.pc p .closing, file := if ok then none else s.file }
  | .close, .closing =>
    some { s with pc := upd s.pc p .done, kern := if s.kern = some p then none else s.kern }
  | .die, _ =>
    some { s with dead := upd s.dead p true, log := s.log ++ [.died p],
                  kern := if s.kern = some p ∧ e.kernelFreesDead = true then none else s.kern }
  | _, _ => none

def run (e : Env) (k : Nat → Bool) : S → List (Nat × Act) → Option S
  | s, [] => some s
  | s, (p, a) :: as => match step e k s p a with
    | some s' => run e k s' as
    | none => none

inductive Reach (e : Env) (k : Nat → Bool) : S → Prop
  | init : Reach e k init
  | step (s s' : S) (p : Nat) (a : Act) : Reach e k s → step e k s p a = some s' → Reach e k s'

/-! ## 3. The proofs -/

/-- `step`, as one case per way it can succeed. -/
inductive Step (e : Env) (k : Nat → Bool) (s : S) (p : Nat) : S → Prop
  | startK : s.pc p = .idle → k p = true → (s.kern = none ∨ e.kernelExclusive = false) →
      Step e k s p { s with pc := upd s.pc p .ready, kern := some p }
  | startF : s.pc p = .idle → k p = false → Step e k s p { s with pc := upd s.pc p .ready }
  | publish : s.pc p = .ready → (s.file = none ∨ e.atomicCreate = false) →
      Step e k s p { s with pc := upd s.pc p .published, file := some p }
  | enter : s.pc p = .published →
      Step e k s p { s with pc := upd s.pc p .inside, log := s.log ++ [.entered p] }
  | guard (h : Nat) : s.pc p = .ready → s.file = some h → (ownerGone s h = true ∨ e.guarded = false) →
      Step e k s p { s with pc := upd s.pc p (.guarding h), guard := upd s.guard h (some p) }
  | arm (h : Nat) : s.pc p = .guarding h → s.file = some h → judges e k s p h = true →
      Step e k s p { s with pc := upd s.pc p (.armed h) }
  | unarm (h : Nat) : s.pc p = .guarding h → Step e k s p { s with pc := upd s.pc p (.dropping h) }
  | take (h : Nat) : s.pc p = .armed h →
      Step e k s p { s with pc := upd s.pc p (.dropping h), file := none }
  | drop (h : Nat) : s.pc p = .dropping h →
      Step e k s p { s with pc := upd s.pc p .ready,
                            guard := upd s.guard h (if s.guard h = some p then none else s.guard h) }
  | leave : s.pc p = .inside →
      Step e k s p { s with pc := upd s.pc p (if s.file = some p then .unlinking else .closing),
                            log := s.log ++ [.left p] }
  | quit : s.pc p = .ready → Step e k s p { s with pc := upd s.pc p .closing }
  | quitP : s.pc p = .published →
      Step e k s p { s with pc := upd s.pc p (if s.file = some p then .unlinking else .closing) }
  | unlink (ok : Bool) : s.pc p = .unlinking →
      Step e k s p { s with pc := upd s.pc p .closing, file := if ok then none else s.file }
  | close : s.pc p = .closing →
      Step e k s p { s with pc := upd s.pc p .done, kern := if s.kern = some p then none else s.kern }
  | die :
      Step e k s p { s with dead := upd s.dead p true, log := s.log ++ [.died p],
                            kern := if s.kern = some p ∧ e.kernelFreesDead = true then none else s.kern }

theorem step_cases (e : Env) (k : Nat → Bool) (s s' : S) (p : Nat) (a : Act)
    (h : step e k s p a = some s') : s.dead p = false ∧ Step e k s p s' := by
  unfold step at h
  split at h
  · cases h
  rename_i hd
  refine ⟨by simpa using hd, ?_⟩
  split at h
  · rename_i hpc
    split at h
    · split at h
      · cases h; exact .startK hpc ‹_› ‹_›
      · cases h
    · cases h; exact .startF hpc (by simpa using ‹¬ k p = true›)
  · split at h
    · cases h; exact .publish ‹_› ‹_›
    · cases h
  · cases h; exact .enter ‹_›
  · split at h
    · split at h
      · cases h; exact .guard _ ‹_› ‹_› ‹_›
      · cases h
    · cases h
  · split at h
    · rename_i hc; cases h; exact .arm _ ‹_› hc.1 hc.2
    · cases h; exact .unarm _ ‹_›
  · cases h; exact .take _ ‹_›
  · cases h; exact .drop _ ‹_›
  · cases h; exact .leave ‹_›
  · cases h; exact .quit ‹_›
  · cases h; exact .quitP ‹_›
  · cases h; exact .unlink _ ‹_›
  · cases h; exact .close ‹_›
  · cases h; exact .die
  · cases h

/-- Its lock file is in place. -/
def Pc.owns : Pc → Bool
  | .published | .inside | .unlinking => true
  | _ => false

/-- Has not published yet. -/
def Pc.early : Pc → Bool
  | .idle | .ready | .guarding _ | .armed _ | .dropping _ => true
  | _ => false

/-- The kernel lock, if it uses one, is in hand. -/
def Pc.locked : Pc → Bool
  | .idle | .done => false
  | _ => true

/-- The judged token whose guard it owns. -/
def Pc.tok : Pc → Option Nat
  | .guarding h | .armed h | .dropping h => some h
  | _ => none

/-- Every live attempt that uses the kernel lock and is past `start` holds it. Needs only that
the kernel lock excludes: no clock, no pid, no lock file. -/
def KInv (k : Nat → Bool) (s : S) : Prop :=
  ∀ p, k p = true → s.dead p = false → (s.pc p).locked = true → s.kern = some p

theorem kinv_step (e : Env) (k : Nat → Bool) (he : e.kernelExclusive = true) (s s' : S) (p : Nat)
    (a : Act) (hi : KInv k s) (h : step e k s p a = some s') : KInv k s' := by
  obtain ⟨hdp, h⟩ := step_cases e k s s' p a h
  intro q hk hd hl
  have hq := hi q hk
  have hp := hi p
  cases h <;> grind [Pc.locked]

theorem kinv_reach (e : Env) (k : Nat → Bool) (he : e.kernelExclusive = true) (s : S)
    (hr : Reach e k s) : KInv k s := by
  induction hr with
  | init => intro p _ _ h; simp [init, Pc.locked] at h
  | step s s' p a _ h ih => exact kinv_step e k he s s' p a ih h

/-- Finished for good: it can neither act inside the lock nor touch the lock file again. -/
def Gone (s : S) (h : Nat) : Prop := s.dead h = true ∨ s.pc h = .done

structure Inv (s : S) : Prop where
  own   : ∀ p, s.dead p = false → (s.pc p).owns = true → s.file = some p
  early : ∀ p, s.file = some p → (s.pc p).early = false
  guard : ∀ p h, s.dead p = false → (s.pc p).tok = some h → s.guard h = some p
  armed : ∀ p h, s.dead p = false → s.pc p = .armed h → s.file = some h ∧ Gone s h

/-- The assumptions of the main theorem, by name. -/
structure Sound (e : Env) : Prop where
  atomicCreate : e.atomicCreate = true
  kernelExclusive : e.kernelExclusive = true
  goneIsGone : e.goneIsGone = true
  heartbeatInTime : e.heartbeatInTime = true
  guarded : e.guarded = true

/-- A lock file one may judge abandoned belongs to an attempt that is finished. For the kernel
rule this is proved, not assumed: `p` holds the kernel lock, so `h` does not. -/
theorem judged_gone (e : Env) (k : Nat → Bool) (he : Sound e) (s : S) (hk : KInv k s) (hi : Inv s)
    (p h : Nat) (hp : (s.pc p).early = true) (hf : s.file = some h)
    (hj : judges e k s p h = true) : Gone s h := by
  have h1 := hk h
  have h2 := hi.early h hf
  have := he.goneIsGone
  have := he.heartbeatInTime
  unfold judges at hj
  unfold Gone
  cases hpc : s.pc h <;> grind [Pc.locked, Pc.early]

theorem inv_step (e : Env) (k : Nat → Bool) (he : Sound e) (s s' : S) (p : Nat) (a : Act)
    (hk : KInv k s) (hi : Inv s) (h : step e k s p a = some s') : Inv s' := by
  have hj := judged_gone e k he s hk hi p
  obtain ⟨own, early, guard, armed⟩ := hi
  have e1 := he.atomicCreate
  have e2 := he.guarded
  obtain ⟨hdp, h⟩ := step_cases e k s s' p a h
  constructor
  · intro q; have := own q; have := own p; have := armed p
    cases h <;> grind [Pc.owns, Gone]
  · intro q; have := early q; have := own p
    cases h <;> grind [Pc.early, Pc.owns]
  · intro q x; have := guard q x; have := guard p
    cases h <;> grind [Pc.tok, ownerGone]
  · intro q x; have := armed q x; have := armed p; have := own p; have := guard q x; have := guard p x
    cases h <;> grind [Pc.owns, Pc.tok, Pc.early, Gone]

theorem inv_reach (e : Env) (k : Nat → Bool) (he : Sound e) (s : S) (hr : Reach e k s) : Inv s := by
  induction hr with
  | init => constructor <;> simp [init, Pc.owns, Pc.tok]
  | step s s' p a hr h ih => exact inv_step e k he s s' p a (kinv_reach e k he.kernelExclusive s hr) ih h

/-- An attempt whose `entered` is still open in the log is alive and inside. -/
theorem log_open (e : Env) (k : Nat → Bool) (s : S) (hr : Reach e k s) (p : Nat)
    (ho : Since (· = .entered p) (fun x => x = .left p ∨ x = .died p) s.log) :
    s.dead p = false ∧ s.pc p = .inside := by
  induction hr with
  | init => exact absurd ho (since_nil _ _)
  | step s s' q a _ h ih =>
    obtain ⟨hdp, h⟩ := step_cases e k s s' q a h
    cases h <;> grind [since_snoc]

/-- Two live attempts are never both inside. -/
theorem one_inside (e : Env) (k : Nat → Bool) (he : Sound e) (s : S) (hr : Reach e k s) (p q : Nat)
    (hp : s.dead p = false ∧ s.pc p = .inside) (hq : s.dead q = false ∧ s.pc q = .inside) : p = q := by
  have hi := inv_reach e k he s hr
  have h1 := hi.own p hp.1 (by rw [hp.2]; rfl)
  have h2 := hi.own q hq.1 (by rw [hq.2]; rfl)
  rw [h1] at h2; exact Option.some.inj h2

/-- **At most one holder.** Any number of 0.25 and 0.24 attempts, any interleaving, a crash at
any step. -/
theorem at_most_one_holder (e : Env) (k : Nat → Bool) (he : Sound e) (s : S) (hr : Reach e k s) :
    AtMostOneHolder s.log := by
  intro p q
  induction hr with
  | init => exact onlyAfter_nil _ _ _
  | step s s' r a hr h ih =>
    have hopen := log_open e k s hr p
    have hi := inv_reach e k he s hr
    have h1 := hi.own p
    have h2 := hi.own r
    have key : ∀ x, (x = .entered q → s.pc r = .published ∧ r = q ∧ s.dead r = false) →
        OnlyAfter (· = .entered p) (· = .entered q) (fun e => e = .left p ∨ e = .died p) (s.log ++ [x]) := by
      intro x hx
      refine onlyAfter_snoc _ _ _ _ _ ih fun hb hs => ?_
      obtain ⟨a1, a2, a3⟩ := hx hb
      obtain ⟨b1, b2⟩ := hopen hs
      grind [Pc.owns]
    obtain ⟨hdr, h⟩ := step_cases e k s s' r a h
    cases h <;> first
      | exact ih
      | (apply key; intro hx; cases hx; done)
      | (apply key; intro hx; cases hx; exact ⟨‹_›, rfl, hdr⟩)

/-- **Among attempts that use the kernel lock it decides alone.** No clock, no pid probe, no lock
file and no steal guard is assumed: even when those fail, two of them are never both inside. -/
theorem kernel_holders_exclusive (e : Env) (k : Nat → Bool) (he : e.kernelExclusive = true) (s : S)
    (hr : Reach e k s) (p q : Nat) (hkp : k p = true) (hkq : k q = true)
    (hp : s.dead p = false ∧ s.pc p = .inside) (hq : s.dead q = false ∧ s.pc q = .inside) : p = q := by
  have hi := kinv_reach e k he s hr
  have h1 := hi p hkp hp.1 (by rw [hp.2]; rfl)
  have h2 := hi q hkq hq.1 (by rw [hq.2]; rfl)
  rw [h1] at h2; exact Option.some.inj h2

/-! ## 4. Not vacuous, and every assumption is needed

Attempts 0 to 9 use the kernel lock; 10 and up are 0.24 clients. `get` runs a schedule and
reports the log. -/

def mixed (p : Nat) : Bool := decide (p < 10)

def get (e : Env) (as : List (Nat × Act)) : Option (List Ev) := (run e mixed init as).map (·.log)

def acquire (p : Nat) : List (Nat × Act) := [(p, .start), (p, .publish), (p, .enter)]
def release (p : Nat) : List (Nat × Act) := [(p, .leave), (p, .unlink true), (p, .close)]
def steal (p : Nat) : List (Nat × Act) := [(p, .guard), (p, .look), (p, .take), (p, .drop)]

/-- Old and new take turns. -/
theorem turns : get {} (acquire 1 ++ release 1 ++ acquire 10 ++ release 10 ++ acquire 2) =
    some [.entered 1, .left 1, .entered 10, .left 10, .entered 2] := by decide

/-- A killed holder is replaced, by a new client and by an old one. A stealer that dies inside
the guard does not block the next. -/
theorem killed_holder_replaced :
    get {} (acquire 1 ++ [(1, .die), (2, .start)] ++ steal 2 ++ [(2, .publish), (2, .enter)]) =
      some [.entered 1, .died 1, .entered 2] ∧
    get {} (acquire 1 ++ [(1, .die), (10, .start)] ++ steal 10 ++ [(10, .publish), (10, .enter)]) =
      some [.entered 1, .died 1, .entered 10] ∧
    get {} (acquire 1 ++ [(1, .die), (10, .start), (10, .guard), (10, .look), (10, .die), (2, .start)] ++
        steal 2 ++ [(2, .publish), (2, .enter)]) =
      some [.entered 1, .died 1, .died 10, .entered 2] := by decide

/-- **Finding: the property does not survive a takeover by age.** Attempt 1 (0.25) is inside and
stalls past the threshold. Attempt 10 is a 0.24 client that cannot probe it (another container or
machine), judges the file by its age and takes it over. Both are inside. Replayed on real code.
A 0.25 holder finds out before it writes (`assertLockHeld`), so no save is lost by it:
`SaveDurable.stalled_holder_gives_up`. -/
theorem age_takeover_two_holders :
    get { heartbeatInTime := false }
      (acquire 1 ++ [(10, .start)] ++ steal 10 ++ [(10, .publish), (10, .enter)]) =
      some [.entered 1, .entered 10] := by decide

theorem two_holders_violates : ¬ AtMostOneHolder [.entered 1, .entered 10] := by
  intro h
  obtain ⟨k, c, h1, h2, _⟩ := h 1 10 0 1 _ _ (by decide) rfl rfl rfl rfl
  omega

/-- The same when a live process is reported gone (two process-id namespaces, one hostname). -/
theorem wrong_probe_two_holders :
    get { goneIsGone := false }
      (acquire 1 ++ [(10, .start)] ++ steal 10 ++ [(10, .publish), (10, .enter)]) =
      some [.entered 1, .entered 10] := by decide

/-- Without the steal guard: 10 and 11 both judge dead 1. 10 takes over and enters; 11 then
renames 10's lock file away, and 12 enters beside 10. -/
theorem unguarded_two_holders :
    get { guarded := false }
      (acquire 1 ++ [(1, .die), (10, .start), (11, .start), (10, .guard), (10, .look), (11, .guard), (11, .look),
        (10, .take), (10, .drop), (10, .publish), (10, .enter), (11, .take)] ++ acquire 12) =
      some [.entered 1, .died 1, .entered 10, .entered 12] := by decide

/-- A create that does not fail on an existing file. -/
theorem plain_create_two_holders :
    get { atomicCreate := false } (acquire 10 ++ acquire 11) = some [.entered 10, .entered 11] := by decide

/-- A filesystem whose kernel lock does not exclude: 2 holds "the" lock too, so it takes 1's lock
file for abandoned. -/
theorem broken_kernel_two_holders :
    get { kernelExclusive := false }
      (acquire 1 ++ [(2, .start)] ++ steal 2 ++ [(2, .publish), (2, .enter)]) =
      some [.entered 1, .entered 2] := by decide

/-- A kernel that kept a dead process's lock would leave every new client waiting; none could start. -/
theorem kept_lock_is_stuck :
    get { kernelFreesDead := false } (acquire 1 ++ [(1, .die), (2, .start)]) = none ∧
    (get {} (acquire 1 ++ [(1, .die), (2, .start)])).isSome = true := by decide

/-- Every schedule that runs is reachable, so the theorems above speak about these traces. -/
theorem run_reach (e : Env) (k : Nat → Bool) (as : List (Nat × Act)) :
    ∀ s s', Reach e k s → run e k s as = some s' → Reach e k s' := by
  induction as with
  | nil => intro s s' h hr; cases hr; exact h
  | cons x as ih =>
    intro s s' h hr
    obtain ⟨p, a⟩ := x
    simp only [run] at hr
    split at hr
    · rename_i s1 h1; exact ih s1 s' (.step s s1 p a h h1) hr
    · cases hr

end PlurSpec.KernelLock
