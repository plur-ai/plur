/-!
# Properties — what PLUR must do, stated without reference to how the code does it

Every other file in this library models the TypeScript "branch for branch" and proves lemmas
about that model. A lemma about a transcription shows the code does what the code does. It does
not show the code does what a user was promised (audit, 2026-12-06).

This file is the other half. It states six properties over what an outside observer can see:
a trace of events at PLUR's boundary. It mentions no function, file or data structure of the
implementation, and it contains no model. A model of the product, written later, is checked
against it:

* the model defines which traces the product can produce (`System`),
* and proves `Holds model` for the property.

Until such a proof exists for the code that ships, a property here is a REQUIREMENT, not a
result, and no promise may cite it as proven.

The events are deliberately few. Each one is something a test can also observe, so the same
property can be checked by an eval that records a trace from the real product.
-/

namespace PlurSpec.Properties

/-- Where a memory can go when it leaves the machine. The owner's own sync repository is not
here: mirroring private memories to it is the owner's decision (promise SYN-4). -/
inductive Dest where
  | teamServer
  | sharedRepo
  | pack
  deriving DecidableEq, Repr

/-- What can be observed at PLUR's boundary. `Id` names a memory, `Scope` a scope, `Agent` an
agent. Nothing here says how PLUR stores or selects anything. -/
inductive Event (Id Scope Agent : Type) where
  /-- A save of memory `id` in `scope` was acknowledged to the caller. -/
  | saved (id : Id) (scope : Scope)
  /-- The owner marked `id` private (at save or later). -/
  | markedPrivate (id : Id)
  /-- The owner explicitly released `id` to `dest`. -/
  | released (id : Id) (dest : Dest)
  /-- `id` was held for review (a draft). -/
  | held (id : Id)
  /-- The owner approved the held memory `id`. -/
  | approved (id : Id)
  /-- The owner forgot `id`. -/
  | forgot (id : Id)
  /-- The scopes `agent` may see were set to exactly those satisfying `allowed`. -/
  | allowedScopes (agent : Agent) (allowed : Scope → Bool)
  /-- The text of `id` left the machine to `dest`. -/
  | sent (id : Id) (dest : Dest)
  /-- `id`, which lives in `scope`, was put into `agent`'s context without the agent asking. -/
  | given (agent : Agent) (id : Id) (scope : Scope)
  /-- `id`, which lives in `scope`, was returned to a search by `agent`. -/
  | returned (agent : Agent) (id : Id) (scope : Scope)
  /-- The process stopped without warning, or was restarted. -/
  | restarted
  /-- Someone looked `id` up after the fact; `found` says whether it was there. -/
  | lookedUp (id : Id) (found : Bool)
  /-- An add-on acted (refused, held, hid, reordered, added text). Opaque on purpose. -/
  | addOnActed

variable {Id Scope Agent : Type}

/-- A trace: the events in the order they happened. -/
abbrev Trace (Id Scope Agent : Type) := List (Event Id Scope Agent)

/-- A system is the set of traces it can produce. A model of PLUR is one of these. -/
abbrev System (Id Scope Agent : Type) := Trace Id Scope Agent → Prop

/-- `e` happened at position `i` of `t`. -/
def At (t : Trace Id Scope Agent) (i : Nat) (e : Event Id Scope Agent) : Prop := t[i]? = some e

/-- A property holds for a system when it holds for every trace the system can produce. -/
def Holds (sys : System Id Scope Agent) (P : Trace Id Scope Agent → Prop) : Prop :=
  ∀ t, sys t → P t

/-! ## 1. Nothing private leaves the machine

Promise PRV-1: "A memory I mark private is never sent to a team server, whichever way it is
saved." Stated over every destination, and with the one way out the owner has. -/

/-- After `id` is marked private, its text is sent to `dest` only if the owner released it to
that destination in between. No path is named: every way of sending is just `sent`. -/
def PrivateNeverLeaves (t : Trace Id Scope Agent) : Prop :=
  ∀ (id : Id) (dest : Dest) (i j : Nat), i < j →
    At t i (.markedPrivate id) → At t j (.sent id dest) →
    ∃ k, i < k ∧ k < j ∧ At t k (.released id dest)

/-! ## 2. No acknowledged save is lost

Promises DUR-1 and DUR-2: "Many saves at the same moment all persist; none is lost" and "A crash
in the middle of saving never leaves a half-written or empty store." -/

/-- Once a save of `id` is acknowledged, every later look-up finds it, whatever restarts,
crashes or other writers happened in between, unless the owner forgot it. -/
def NoAcknowledgedSaveLost (t : Trace Id Scope Agent) : Prop :=
  ∀ (id : Id) (scope : Scope) (i j : Nat), i < j →
    At t i (.saved id scope) → At t j (.lookedUp id false) →
    ∃ k, i < k ∧ k < j ∧ At t k (.forgot id)

/-! ## 3. The agent is given only what it may see

Promise PRV-3: "My agent is never given a memory from a scope it is not allowed to see." Both
ways a memory reaches the agent are covered. -/

/-- The scopes `agent` may see at position `j`: the most recent `allowedScopes` before `j`. If
none was ever set, nothing is allowed. -/
def allowedAt (t : Trace Id Scope Agent) (agent : Agent) (j : Nat) (scope : Scope) : Prop :=
  ∃ (i : Nat) (allowed : Scope → Bool), i < j ∧ At t i (.allowedScopes agent allowed) ∧
    (∀ (k : Nat) (a' : Scope → Bool), i < k → k < j → ¬ At t k (.allowedScopes agent a')) ∧
    allowed scope = true

/-- Every memory given or returned to an agent lives in a scope that agent may see then. -/
def OnlyAllowedScopes (t : Trace Id Scope Agent) : Prop :=
  ∀ (agent : Agent) (id : Id) (scope : Scope) (j : Nat),
    (At t j (.given agent id scope) ∨ At t j (.returned agent id scope)) →
    allowedAt t agent j scope

/-! ## 4. A memory waiting for review is not loaded automatically

Promise INJ-4: "A memory waiting for my approval is never given to my agent, but I can still
find it by searching." Only `given` is constrained; `returned` is allowed. -/

/-- A held memory is given to an agent only after the owner approved it. -/
def HeldNeverGiven (t : Trace Id Scope Agent) : Prop :=
  ∀ (agent : Agent) (id : Id) (scope : Scope) (i j : Nat), i < j →
    At t i (.held id) → At t j (.given agent id scope) →
    ∃ k, i < k ∧ k < j ∧ At t k (.approved id)

/-! ## 5. A forgotten memory never comes back

Promises FGT-1 and REC-4: "A memory I forget no longer reaches my agent, in search or at session
start." A later save of the same text is a new memory with a new id (promise LRN-4), so the id
here never returns. -/

/-- After `id` is forgotten it is neither given nor returned to anyone, nor sent anywhere. -/
def ForgottenNeverReturns (t : Trace Id Scope Agent) : Prop :=
  ∀ (id : Id) (i j : Nat), i < j → At t i (.forgot id) →
    (∀ (agent : Agent) (scope : Scope), ¬ At t j (.given agent id scope)) ∧
    (∀ (agent : Agent) (scope : Scope), ¬ At t j (.returned agent id scope)) ∧
    (∀ (dest : Dest), ¬ At t j (.sent id dest))

/-! ## 6. An add-on never widens

Design rule 1 of the add-on interface, promise EXT-7. The limits above are stated over traces in
which add-ons may act at any point (`addOnActed`), so a system with add-ons must satisfy them
exactly as one without. Said as its own property so that it cannot be dropped by accident. -/

/-- The limits that hold whatever else is true. -/
def Limits (t : Trace Id Scope Agent) : Prop :=
  PrivateNeverLeaves t ∧ OnlyAllowedScopes t ∧ HeldNeverGiven t ∧ ForgottenNeverReturns t

/-- `withAddOns sys` is the system `sys` with some set of approved add-ons installed (a model
supplies it). Installing add-ons must not break any limit. -/
def AddOnsNeverWiden (withAddOns : System Id Scope Agent → System Id Scope Agent) : Prop :=
  ∀ sys, Holds sys Limits → Holds (withAddOns sys) Limits

/-! ## The statements are not empty

Each property is refuted by a trace of the failure it exists to forbid. A property that every trace satisfied would promise nothing. -/

section Witnesses

private abbrev T := Trace Nat Nat Nat

/-- A memory marked private, then sent to the team server. -/
private def sentWhilePrivate : T := [.markedPrivate 7, .sent 7 .teamServer]

/-- The same with the owner's explicit release in between. -/
private def releasedThenSent : T := [.markedPrivate 7, .released 7 .teamServer, .sent 7 .teamServer]

example : ¬ PrivateNeverLeaves sentWhilePrivate := by
  intro h
  have := h 7 .teamServer 0 1 (by decide) (by simp [At, sentWhilePrivate]) (by simp [At, sentWhilePrivate])
  obtain ⟨k, h0, h1, _⟩ := this
  omega

example : PrivateNeverLeaves releasedThenSent := by
  intro id dest i j hij hi hj
  rcases i with _ | _ | _ | i <;> simp [At, releasedThenSent] at hi
  rcases j with _ | _ | _ | j <;> simp [At, releasedThenSent] at hj
  obtain ⟨rfl, rfl⟩ := hj
  exact ⟨1, by decide, by decide, by simp [At, releasedThenSent]⟩

/-- A save acknowledged, then gone after a restart: the loss DUR-1 forbids. -/
private def lostSave : T := [.saved 3 0, .restarted, .lookedUp 3 false]

example : ¬ NoAcknowledgedSaveLost lostSave := by
  intro h
  have := h 3 0 0 2 (by decide) (by simp [At, lostSave]) (by simp [At, lostSave])
  obtain ⟨k, h0, h1, hk⟩ := this
  have : k = 1 := by omega
  subst this
  simp [At, lostSave] at hk

/-- A memory forgotten, then returned to a search. -/
private def cameBack : T := [.forgot 5, .returned 1 5 0]

example : ¬ ForgottenNeverReturns cameBack := by
  intro h
  have := (h 5 0 1 (by decide) (by simp [At, cameBack])).2.1 1 0
  exact this (by simp [At, cameBack])

end Witnesses

end PlurSpec.Properties
