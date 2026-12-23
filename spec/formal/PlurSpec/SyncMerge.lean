/-!
# SyncMerge — a sync never loses a memory nobody removed

**Property:** a memory this machine has had stays here, and one the remote has had stays there,
unless somebody removed it: whatever step a sync is killed at, and whoever saves or pushes in between.
A removal that nothing records is taken over only in small numbers, added up over syncs. In a shared
repository a row leaves only by a forget, or when its author withdraws it or moves it away.
**Model:** §0 to §3 merge three versions record by record in memory (`sync-store.ts`) and refuse a
result that drops too much (`sync-loss.ts`). §4 is the sequence around it (`sync.ts`): read the live
file and the remote's commit, check, push that one commit unforced, replace the live file if it is
still what was read, move the branch last. §5 is the shared rule.
**Why:** 0.22.0 to 0.24.1 took a failed read of a store over 1 MB for an empty one, and emptied it
(`failed_read_as_empty`).

How §4 reads the code: one memory, seen as there or not there in three places: the live file, the
last commit both sides had, the remote. The merge treats memories one by one, so this is
every memory. `stale` flags say the live file or the remote changed since the read.

Assumptions and limits, not tied to code:
* a fresh id is new to all three versions, and a push git accepts was based on the remote's tip;
* an id stands for another memory when both its text and its date of making differ. One of the two
  alone is an edit;
* "recorded" is an input: the row says retired, a machine compacted it, or the commit that removed it
  names it. Two machines that edit one memory keep one text of it; that memory is not lost;
* a program that takes no lock and writes between the last comparison and the rename;
* packs are taken over whole, and are not in the model. A pack changed on two machines, a text that
  lost a conflict, and the few rows removed without a record are kept in `backups/` and named;
* a memory waiting in the queue for a team server has left the live file and counts as there.

Replayed on real code by `sync-steps.test.ts` (stopped at every step), `sync-gaps.test.ts`,
`sync-large-store.test.ts`, `sync-marks.test.ts`, `sync-join.test.ts`, `sync-two-devices-offline.test.ts`.

Checked against 0.25.1 structural slim-down (wave 3): still holds. `sync.ts` and
`sync-merge.ts` changed only their `isPlainObject` import from `plain-object.ts` to
`canonical-json.ts`; no merge or sync branch changed.

Checked against 0.25.1 structural slim-down (wave 2a-1): still holds. `sync.ts` and
`sync-join.ts` changed only `SyncStoreUnreadableError` and `SyncJoinNeededError` to
extend `PlurError`; no merge or sync branch changed.

Checked against 0.26.0 (2026-12-21): still holds. `sync.ts` added personal-only
(`!rules.shared`) 3-way row merge of `packs/projected-engrams.yaml` via `mergeStore`
(excluding it from whole-pack `planPacks`) and moved `storeFileMode`/`SIBLING_STRIP_FILES`
to leaf modules (re-exported unchanged); `engrams.yaml` merge, loss check, and shared-repo
filtering are unchanged.
-/

namespace PlurSpec.SyncMerge

structure Rec where
  id : Nat
  text : Nat
  /-- When it was made (`created_at`). -/
  made : Nat := 0
  deriving DecidableEq, Repr

def has (l : List Rec) (i : Nat) : Bool := l.any (·.id == i)

theorem has_iff (l : List Rec) (i : Nat) : has l i = true ↔ ∃ r ∈ l, r.id = i := by
  simp [has]

/-! ## 0. Two memories under one id in one file

The first keeps the id, a later different one gets a fresh one (`withUniqueIds`). -/

def split (fresh : Nat → Nat) : List Nat → List Rec → List Rec
  | _, [] => []
  | seen, r :: rs =>
    if r.id ∈ seen then { r with id := fresh rs.length } :: split fresh seen rs
    else r :: split fresh (r.id :: seen) rs

/-- **Both are kept**: no memory of the file disappears. -/
theorem split_keeps (fresh : Nat → Nat) (l : List Rec) : ∀ seen, ∀ r ∈ l,
    ∃ r' ∈ split fresh seen l, r'.text = r.text ∧ r'.made = r.made := by
  induction l with
  | nil => intro _ r hr; cases hr
  | cons x xs ih =>
    intro seen r hr
    simp only [split]
    rcases List.mem_cons.mp hr with rfl | hr
    · split
      · exact ⟨_, List.mem_cons_self .., rfl, rfl⟩
      · exact ⟨_, List.mem_cons_self .., rfl, rfl⟩
    · split
      · obtain ⟨r', h1, h2⟩ := ih seen r hr; exact ⟨r', List.mem_cons_of_mem _ h1, h2⟩
      · obtain ⟨r', h1, h2⟩ := ih (x.id :: seen) r hr; exact ⟨r', List.mem_cons_of_mem _ h1, h2⟩

/-! ## 1. The record merge -/

/-- Added on both machines under one id, as two different memories. -/
def clash (b t : List Rec) (r : Rec) : Bool :=
  !has b r.id && t.any (fun x => x.id == r.id && x.text != r.text)

/-- The memory not pushed yet takes a fresh id. -/
def rename (b t : List Rec) (fresh : Nat → Nat) (r : Rec) : Rec :=
  if clash b t r then { r with id := fresh r.id } else r

/-- Theirs, unless this machine deleted it; then ours that are new. -/
def mergeLists (b o t : List Rec) : List Rec :=
  t.filter (fun r => has o r.id || !has b r.id) ++ o.filter (fun r => !has t r.id && !has b r.id)

def merge (fresh : Nat → Nat) (b o t : List Rec) : List Rec := mergeLists b (o.map (rename b t fresh)) t

/-- Fresh ids are new to everybody. -/
def Fresh (fresh : Nat → Nat) (b t : List Rec) : Prop := ∀ i, has b (fresh i) = false ∧ has t (fresh i) = false

/-- The other machine removed it: both started with it, and it is not there any more. -/
def RemovedBy (other b : List Rec) (r : Rec) : Prop := has b r.id = true ∧ has other r.id = false

/-- **Ours are kept.** Each memory of this machine that the other did not remove is in the result,
under its id; one whose id the other machine also used is there with its own text, under a new id. -/
theorem ours_kept (fresh : Nat → Nat) (b o t : List Rec) (hf : Fresh fresh b t) (r : Rec) (hr : r ∈ o)
    (hn : ¬ RemovedBy t b r) :
    if clash b t r then ({ r with id := fresh r.id } : Rec) ∈ merge fresh b o t
    else has (merge fresh b o t) r.id = true := by
  have hm : rename b t fresh r ∈ o.map (rename b t fresh) := List.mem_map_of_mem hr
  split
  · rename_i hc
    simp only [rename, hc, ite_true] at hm
    refine List.mem_append.mpr (Or.inr (List.mem_filter.mpr ⟨hm, ?_⟩))
    simp [(hf r.id).1, (hf r.id).2]
  · rename_i hc
    simp only [rename, hc] at hm
    rw [has_iff]
    cases ht : has t r.id with
    | true =>
      obtain ⟨x, hx, hxi⟩ := (has_iff t r.id).mp ht
      refine ⟨x, List.mem_append.mpr (Or.inl (List.mem_filter.mpr ⟨hx, ?_⟩)), hxi⟩
      have : has (o.map (rename b t fresh)) x.id = true := (has_iff _ _).mpr ⟨r, by simpa using hm, hxi.symm⟩
      simp [this]
    | false =>
      have hb : has b r.id = false := by
        cases hb : has b r.id with
        | false => rfl
        | true => exact absurd ⟨hb, ht⟩ hn
      exact ⟨r, List.mem_append.mpr (Or.inr (List.mem_filter.mpr ⟨by simpa using hm, by simp [ht, hb]⟩)), rfl⟩

/-- **Theirs are kept**: each memory of the other machine that this one did not remove. -/
theorem theirs_kept (fresh : Nat → Nat) (b o t : List Rec) (r : Rec) (hr : r ∈ t) (hn : ¬ RemovedBy o b r) :
    r ∈ merge fresh b o t := by
  refine List.mem_append.mpr (Or.inl (List.mem_filter.mpr ⟨hr, ?_⟩))
  cases hb : has b r.id with
  | false => simp
  | true =>
    have ho : has o r.id = true := by
      cases ho : has o r.id with
      | true => rfl
      | false => exact absurd ⟨hb, ho⟩ hn
    obtain ⟨x, hx, hxi⟩ := (has_iff o r.id).mp ho
    have hc : clash b t x = false := by simp [clash, hxi, hb]
    have : has (o.map (rename b t fresh)) r.id = true :=
      (has_iff _ _).mpr ⟨x, List.mem_map.mpr ⟨x, hx, by simp [rename, hc]⟩, hxi⟩
    simp [this]

/-- **A join loses nothing**, on either side: with nothing in common, nothing counts as removed. -/
theorem join_keeps_theirs (fresh : Nat → Nat) (o t : List Rec) (r : Rec) (hr : r ∈ t) : r ∈ merge fresh [] o t :=
  theirs_kept fresh [] o t r hr (by simp [RemovedBy, has])

/-! ## 2. The whole step: reads, merge, loss check -/

/-- What reading a version from git gave. -/
inductive Read where
  | file (l : List Rec)
  | absent
  | failed
  deriving DecidableEq, Repr

/-- `blobText`: absent only when git says so. A failed read stops the sync. -/
def rows : Read → Option (List Rec)
  | .file l => some l
  | .absent => some []
  | .failed => none

/-- `isOther`: an emptied store gives out the day's ids again. -/
def other (a b : Rec) : Bool := a.text != b.text && a.made != b.made

/-- Is this memory still there, itself or edited? -/
def still (res : List Rec) (r : Rec) : Bool := res.any fun x => x.id == r.id && !other r x

/-- What `res` no longer has of `side`, and nothing records as removed. -/
def unrecorded (recorded : Rec → Bool) (side res : List Rec) : List Rec :=
  side.filter fun r => !still res r && !recorded r

/-- `assertNoUnrecordedLoss`: at most two, or a tenth. -/
def small (recorded : Rec → Bool) (side res : List Rec) : Bool :=
  decide ((unrecorded recorded side res).length ≤ max 2 (side.length / 10))

/-- The new store, or `none`: the sync stopped and the store is as it was. -/
def sync (fresh : Nat → Nat) (recorded : Rec → Bool) (b o t : Read) : Option (List Rec) :=
  match rows b, rows o, rows t with
  | some b, some o, some t =>
    let o' := o.map (rename b t fresh)
    let res := merge fresh b o t
    if small recorded o' res && small recorded t res then some res else none
  | _, _, _ => none

/-- **A read that failed never becomes a store.** -/
theorem failed_read_stops (fresh : Nat → Nat) (recorded : Rec → Bool) (b o t : Read)
    (h : b = .failed ∨ o = .failed ∨ t = .failed) : sync fresh recorded b o t = none := by
  rcases h with h | h | h <;> subst h
  · simp [sync, rows]
  · cases b <;> simp [sync, rows]
  · cases b <;> cases o <;> simp [sync, rows]

/-- **A sync never loses a memory nobody removed.** When it goes through: every memory of this
machine is there or the other machine removed it; every one of the other machine is there or
this one removed it; and of either side at most two, or a tenth, went without a record. -/
theorem never_loses (fresh : Nat → Nat) (recorded : Rec → Bool) (b o t res : List Rec) (hf : Fresh fresh b t)
    (h : sync fresh recorded (.file b) (.file o) (.file t) = some res) :
    (∀ r ∈ o, RemovedBy t b r ∨ has res r.id = true ∨ ({ r with id := fresh r.id } : Rec) ∈ res) ∧
    (∀ r ∈ t, RemovedBy o b r ∨ r ∈ res) ∧
    (unrecorded recorded (o.map (rename b t fresh)) res).length ≤ max 2 (o.length / 10) ∧
    (unrecorded recorded t res).length ≤ max 2 (t.length / 10) := by
  simp only [sync, rows] at h
  split at h
  · rename_i hs; cases h
    simp only [small, Bool.and_eq_true, decide_eq_true_eq, List.length_map] at hs
    refine ⟨fun r hr => ?_, fun r hr => ?_, hs.1, hs.2⟩
    · by_cases hn : RemovedBy t b r
      · exact Or.inl hn
      · have := ours_kept fresh b o t hf r hr hn
        split at this
        · exact Or.inr (Or.inr this)
        · exact Or.inr (Or.inl this)
    · by_cases hn : RemovedBy o b r
      · exact Or.inl hn
      · exact Or.inr (theirs_kept fresh b o t r hr hn)
  · cases h

/-! ### Small losses add up

What went without a record in earlier syncs is written down before the push and counted again. -/

def passes (earlier lost size : Nat) : Bool := decide (earlier + lost ≤ max 2 ((size + earlier) / 10))

/-- **However many syncs it takes**, at most two or a tenth of what there was go without a record. -/
theorem losses_add_up (earlier lost size : Nat) (h : passes earlier lost size = true) :
    earlier + lost ≤ max 2 ((size + earlier) / 10) := of_decide_eq_true h

/-- Two at a time used to empty a store of eight. The second time is refused now. -/
theorem two_at_a_time_refused : passes 0 2 8 = true ∧ passes 2 2 6 = false := by decide

/-- **A push takes no more from the remote than that**: the memories both sides last agreed on,
against the store here. -/
theorem push_keeps (recorded : Rec → Bool) (agreed here : List Rec) (h : small recorded agreed here = true) :
    (agreed.filter fun r => !still here r && !recorded r).length ≤ max 2 (agreed.length / 10) := by
  exact of_decide_eq_true h

/-! ### Conflicting marks -/

/-- Most private first (`MARKS`). Absent is treated as private, and says less than `private_`. -/
inductive Mark where
  | private_ | absent | template | public_
  deriving DecidableEq, Repr

def rank : Mark → Nat
  | .private_ => 0 | .absent => 1 | .template => 2 | .public_ => 3

def narrower (a b : Mark) : Mark := if rank a ≤ rank b then a else b

/-- **The more private mark wins, whichever machine syncs.** -/
theorem private_wins (a b : Mark) : narrower a b = narrower b a ∧ rank (narrower a b) ≤ rank a ∧
    rank (narrower a b) ≤ rank b ∧ narrower .private_ b = .private_ := by
  cases a <;> cases b <;> decide

/-- Two lists of named readers: who is on both (`narrowerReaders`). -/
theorem readers_on_both (a b : List Nat) (p : Nat) (h : p ∈ a.filter (b.contains ·)) : p ∈ a ∧ p ∈ b := by
  simpa using h

/-! ## 3. Not vacuous, and both protections are needed -/

def store (n : Nat) : List Rec := (List.range n).map fun i => ⟨i, i, 0⟩
def up (i : Nat) : Nat := i + 1000
def nothing (_ : Rec) : Bool := false

/-- Both machines saved something offline, under one id; one of them also removed a memory. -/
theorem merges : sync up nothing (.file (store 3)) (.file (store 3 ++ [⟨3, 70, 1⟩]))
    (.file [⟨0, 0, 0⟩, ⟨1, 1, 0⟩, ⟨3, 80, 2⟩]) = some [⟨0, 0, 0⟩, ⟨1, 1, 0⟩, ⟨3, 80, 2⟩, ⟨1003, 70, 1⟩] := by decide

/-- The 0.22.0 to 0.24.1 behaviour: a failed read counts as an empty file. -/
def rowsOld : Read → List Rec
  | .file l => l
  | _ => []

/-- Needed: telling a failed read from an absent file. The merge of a store with a "read" that failed
removes everything. -/
theorem failed_read_as_empty : merge up (store 30) (store 30) (rowsOld .failed) = [] := by decide

/-- Needed: the loss check. A store another machine emptied that way is refused; a recorded
removal goes through. -/
theorem emptied_store_refused :
    sync up nothing (.file (store 30)) (.file (store 30)) (.file []) = none ∧
    sync up (fun _ => true) (.file (store 30)) (.file (store 30)) (.file []) = some [] := by decide

/-- An emptied store that filled up again is refused too, under new ids and under the old ones. An
edit of every memory is not a loss. -/
theorem refilled_store_refused :
    sync up nothing (.file (store 5)) (.file (store 5)) (.file ((store 5).map fun r => ⟨r.id + 50, 9, 9⟩)) = none ∧
    sync up nothing (.file (store 5)) (.file (store 5)) (.file ((store 5).map fun r => ⟨r.id, r.id + 70, 9⟩)) = none ∧
    (sync up nothing (.file (store 5)) (.file (store 5)) (.file ((store 5).map fun r => ⟨r.id, r.id + 70, 0⟩))).isSome = true := by
  decide

/-! ## 4. The sequence: crashes, other writers, other machines -/

namespace Steps

/-- Protections of the code. -/
structure Env where
  /-- The live file is replaced only if it is still what was read. -/
  comparesLive : Bool := true
  /-- The push is unforced: refused when the remote has moved on. -/
  unforced : Bool := true
  /-- The branch moves after the push and the replacement, not before. -/
  branchLast : Bool := true
  /-- A read of the remote that failed stops the sync. -/
  failStops : Bool := true
  /-- The plan is checked before anything is pushed. -/
  checksFirst : Bool := true

structure Plan where
  live : Bool     -- the memory is in the live file, as read
  remote : Bool   -- and in the remote's commit, as read
  liveStale : Bool := false
  remoteStale : Bool := false
  checked : Bool := false
  pushed : Bool := false
  replaced : Bool := false
  deriving DecidableEq, Repr

structure S where
  live   : Bool := false
  base   : Bool := false  -- in the last commit both sides had, as this machine's branch knows it
  remote : Bool := false
  plan   : Option Plan := none
  /-- History, for the property: was it ever here, ever there, did anybody remove it, and did
  an unchecked plan ever get pushed? -/
  hadHere   : Bool := false
  hadThere  : Bool := false
  removed   : Bool := false
  unchecked : Bool := false
  deriving DecidableEq, Repr

/-- The merge for one memory: on both sides, or new on one. -/
def merged (b l t : Bool) : Bool := (l && t) || (!b && (l || t))

inductive Act where
  | save           -- another process here saves it
  | removeHere
  | pushElsewhere  -- another machine adds it to the remote
  | removeElsewhere
  | touch          -- another machine pushes something else
  | write          -- another process here writes something else
  | read
  | readFails      -- the remote's version could not be read
  | check
  | push
  | replace
  | moveBranch
  | crash
  deriving DecidableEq, Repr

def stale (s : S) (l r : Bool) : Option Plan :=
  s.plan.map fun p => { p with liveStale := p.liveStale || l, remoteStale := p.remoteStale || r }

def step (e : Env) (s : S) : Act → Option S
  | .save => if s.hadHere || s.removed then none
      else some { s with live := true, hadHere := true, plan := stale s true false }
  | .removeHere => some { s with live := false, removed := true, plan := stale s true false }
  | .pushElsewhere => if s.removed then none
      else some { s with remote := true, hadThere := true, plan := stale s false true }
  | .removeElsewhere => some { s with remote := false, removed := true, plan := stale s false true }
  | .touch => some { s with plan := stale s false true }
  | .write => some { s with plan := stale s true false }
  | .read => some { s with plan := some { live := s.live, remote := s.remote } }
  | .readFails => if e.failStops then some { s with plan := none }
      else some { s with plan := some { live := s.live, remote := false } }
  | .check => s.plan.map fun p => { s with plan := some { p with checked := true } }
  | .push => match s.plan with
    | some p =>
      if (e.checksFirst && !p.checked) || p.pushed then none
      -- Refused by git: start again from the fetch.
      else if e.unforced && p.remoteStale then some { s with plan := none }
      else
        let m := merged s.base p.live p.remote
        some { s with remote := m, hadThere := s.hadThere || m, unchecked := s.unchecked || !p.checked,
                      plan := some { p with pushed := true, remoteStale := false } }
    | none => none
  | .replace => match s.plan with
    | some p =>
      if !p.pushed || p.replaced then none
      else if e.comparesLive && p.liveStale then some { s with plan := none }
      else
        let m := merged s.base p.live p.remote
        some { s with live := m, hadHere := s.hadHere || m, plan := some { p with replaced := true, liveStale := false } }
    | none => none
  | .moveBranch => match s.plan with
    | some p =>
      if !p.pushed || (e.branchLast && !p.replaced) then none
      else some { s with base := merged s.base p.live p.remote, plan := none }
    | none => none
  | .crash => some { s with plan := none }

def run (e : Env) : S → List Act → Option S
  | s, [] => some s
  | s, a :: as => (step e s a).bind fun s' => run e s' as

inductive Reach (e : Env) : S → Prop
  | init : Reach e {}
  | step (s s' : S) (a : Act) : Reach e s → step e s a = some s' → Reach e s'

structure Sound (e : Env) : Prop where
  comparesLive : e.comparesLive = true
  unforced : e.unforced = true
  branchLast : e.branchLast = true
  failStops : e.failStops = true
  checksFirst : e.checksFirst = true

/-- The property, for one memory. -/
def Kept (s : S) : Prop :=
  s.removed = false → (s.hadHere = true → s.live = true) ∧ (s.hadThere = true → s.remote = true)

structure Inv (s : S) : Prop where
  kept : Kept s
  base : s.removed = false → s.base = true → s.live = true ∧ s.remote = true
  plan : ∀ p, s.plan = some p → s.removed = false →
    (s.base = true → p.live = true ∧ p.remote = true) ∧
    (p.liveStale = false → p.replaced = false → p.live = s.live) ∧
    (p.remoteStale = false → p.pushed = false → p.remote = s.remote) ∧
    (p.pushed = true → merged s.base p.live p.remote = true → s.remote = true) ∧
    (p.replaced = true → merged s.base p.live p.remote = true → s.live = true)

theorem inv_step (e : Env) (he : Sound e) (s s' : S) (a : Act) (hi : Inv s) (h : step e s a = some s') : Inv s' := by
  obtain ⟨h1, h2, h3, h4, h5⟩ := he
  obtain ⟨kept, base, plan⟩ := hi
  unfold Kept at kept
  cases hp : s.plan with
  | none => cases a <;> simp [step, stale, hp, h4] at h <;> constructor <;> grind [Kept]
  | some p =>
    have plan := plan p hp
    cases a <;> simp [step, stale, hp, h1, h2, h3, h4, h5] at h <;> constructor <;> grind [Kept, merged]

theorem inv_reach (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : Inv s := by
  induction hr with
  | init => constructor <;> simp [Kept]
  | step s s' a _ h ih => exact inv_step e he s s' a ih h

/-- **A sync never loses a memory nobody removed**, over the whole sequence: killed at any step, with
saves by other processes here and pushes by other machines at any step, any number of times. -/
theorem sequence_never_loses (e : Env) (he : Sound e) (s : S) (hr : Reach e s) : Kept s :=
  (inv_reach e he s hr).kept

/-- **What is pushed was checked.** -/
theorem pushed_was_checked (e : Env) (he : e.checksFirst = true) (s : S) (hr : Reach e s) : s.unchecked = false := by
  induction hr with
  | init => rfl
  | step s s' a _ h ih =>
    cases hp : s.plan <;> cases a <;> simp [step, stale, hp, he] at h <;> grind

/-- (live, remote, removed) after a schedule. -/
def see (e : Env) (as : List Act) : Option (Bool × Bool × Bool) := (run e {} as).map fun s => (s.live, s.remote, s.removed)

def all : List Act := [.read, .check, .push, .replace, .moveBranch]

/-- A save reaches the remote, a pulled memory arrives, a removal goes through; and a sync killed after
its push is finished by the next. -/
theorem works :
    see {} (.save :: all) = some (true, true, false) ∧
    see {} (.pushElsewhere :: all) = some (true, true, false) ∧
    see {} ((.save :: all) ++ (.removeHere :: all)) = some (false, false, true) ∧
    see {} ([.pushElsewhere, .read, .check, .push, .crash] ++ all) = some (true, true, false) := by
  refine ⟨?_, ?_, ?_, ?_⟩ <;> decide

/-- Needed, each one: a save during the sync is overwritten; another machine's push is overwritten; a
kill after an early branch move turns "not here yet" into "removed here"; a failed read empties
the store; an unchecked plan is pushed. -/
theorem each_needed :
    see { comparesLive := false } [.read, .save, .check, .push, .replace] = some (false, false, false) ∧
    see { unforced := false } [.read, .pushElsewhere, .check, .push] = some (false, false, false) ∧
    see { branchLast := false } ([.pushElsewhere, .read, .check, .push, .moveBranch, .crash] ++ all) = some (false, false, false) ∧
    see { failStops := false } ((.save :: all) ++ [.readFails, .check, .push, .replace]) = some (false, false, false) ∧
    (run { checksFirst := false } {} [.read, .push]).map (·.unchecked) = some true := by
  refine ⟨?_, ?_, ?_, ?_, ?_⟩ <;> decide

end Steps

/-! ## 5. A shared repository -/

namespace Shared

/-- What this machine has of a row that is in the shared repository. -/
inductive Here where
  /-- Not in the live file, and no record says why. -/
  | gone
  /-- Not in the live file: waiting in the queue for a team server. -/
  | waiting
  /-- Not in the live file: on record as forgotten and compacted. -/
  | compacted
  /-- Delivered to a server, or retired by a move. -/
  | movedAway
  | shareable
  /-- Forgotten. -/
  | retired
  /-- Private, for named readers, a draft, or in a personal scope. -/
  | heldBack
  deriving DecidableEq, Repr

/-- Does this machine's sync take the row out? (`mergeStore`, shared.) -/
def takesOut (mine : Bool) : Here → Bool
  | .gone | .waiting | .shareable => false
  | .compacted | .retired => true
  | .movedAway | .heldBack => mine

/-- **A row leaves a shared repository only by a recorded forget, or when its author withdraws it or
moves it away.** -/
theorem leaves_only_by_right (mine : Bool) (h : Here) (ht : takesOut mine h = true) :
    h = .retired ∨ h = .compacted ∨ ((h = .heldBack ∨ h = .movedAway) ∧ mine = true) := by
  cases h <;> simp_all [takesOut]

/-- A teammate's mark or move changes nothing there, and a row that went missing here, or waits in
the queue, is not taken out. -/
theorem others_stay : takesOut false .heldBack = false ∧ takesOut false .movedAway = false ∧
    ∀ mine, takesOut mine .gone = false ∧ takesOut mine .waiting = false :=
  ⟨rfl, rfl, fun _ => ⟨rfl, rfl⟩⟩

/-- Non-vacuity: the author can withdraw. -/
theorem author_withdraws : takesOut true .heldBack = true := rfl

end Shared

end PlurSpec.SyncMerge
