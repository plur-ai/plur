/-!
# SyncMerge — a sync never loses a memory nobody removed

**Property:** after a sync, every memory of either machine is there, unless it was removed: it was
in the version both started from and one machine no longer has it. A removal that nothing
records is taken over only in small numbers.
**Model:** what a sync does with `engrams.yaml`: read three versions from git, merge them record by
record (`withUniqueIds`, `renameLocalClashes`, `mergeRecordLists`), and refuse the result when it
drops too much (`assertNoUnrecordedLoss`, `sync-loss.ts`). The same check guards a push, of what
both sides last agreed on against the store here. Two marks that conflict become the more private one. A read that failed is not an absent file (`committedFile`).
**Why:** 0.22.0 to 0.24.1 took a failed read of a store over 1 MB for an empty one, and emptied it
(`failed_read_as_empty`).

Covers `sync.ts` (the pull and the merge) and `sync-join.ts` (a join is a merge with nothing in
common). The records kept back for privacy across a pull are `Persistence.Sync`.

Assumptions and limits, not tied to code:
* a fresh id is new to all three versions;
* an id stands for another memory when both its text and its date of making differ. One of the two
  alone is an edit;
* the check is per sync: small unrecorded removals, sync after sync, each pass;
* git itself merges files only where a record merge would give the same;
* "recorded" is an input: the row says retired, this machine compacted it, or it was a queued team
  save. Two machines that edit one memory keep one text of it; that memory is not lost;
* who may change a shared store is not modelled: anyone who can push can forget.

Replayed on real code by the sync tests for large stores, unrecorded removals and joins.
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

/-- `committedFile`: absent only when git says so. A failed read stops the sync. -/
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

end PlurSpec.SyncMerge
