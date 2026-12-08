import PlurSpec.Properties

/-!
# Trace — from a model's state to a property of everything it was seen to do

The properties in `Properties.lean` speak about positions in a trace: "after A, no B, unless C
came in between". A model is a state machine that appends events to a log. This file turns the
first form into one a state machine can carry along, and proves the two forms equivalent.
Nothing here knows about PLUR.
-/

namespace PlurSpec.Trace

variable {E : Type}

/-- `A` happened in `t`, and no `C` since. -/
def Since (A C : E → Prop) (t : List E) : Prop :=
  ∃ (i : Nat) (a : E), t[i]? = some a ∧ A a ∧ ∀ k c, i < k → t[k]? = some c → ¬ C c

/-- After `A`, a `B` happens only with a `C` in between. -/
def OnlyAfter (A B C : E → Prop) (t : List E) : Prop :=
  ∀ (i j : Nat) (a b : E), i < j → t[i]? = some a → A a → t[j]? = some b → B b →
    ∃ k c, i < k ∧ k < j ∧ t[k]? = some c ∧ C c

theorem get_snoc (t : List E) (e x : E) (i : Nat) :
    (t ++ [e])[i]? = some x ↔ t[i]? = some x ∨ (i = t.length ∧ e = x) := by
  by_cases h : i < t.length
  · rw [List.getElem?_append_left h]
    constructor
    · exact Or.inl
    · rintro (h' | ⟨rfl, _⟩)
      · exact h'
      · omega
  · have hn : t[i]? = none := List.getElem?_eq_none (by omega)
    rw [List.getElem?_append_right (by omega), hn]
    by_cases hi : i = t.length
    · subst hi; simp
    · have : ([e] : List E)[i - t.length]? = none := List.getElem?_eq_none (by simp; omega)
      rw [this]; simp [hi]

theorem get_lt {t : List E} {i : Nat} {x : E} (h : t[i]? = some x) : i < t.length := by
  rcases Nat.lt_or_ge i t.length with h' | h'
  · exact h'
  · rw [List.getElem?_eq_none h'] at h; cases h

theorem since_nil (A C : E → Prop) : ¬ Since A C [] := by
  rintro ⟨i, a, h, _⟩; simp at h

theorem since_snoc (A C : E → Prop) (t : List E) (e : E) :
    Since A C (t ++ [e]) ↔ A e ∨ (Since A C t ∧ ¬ C e) := by
  constructor
  · rintro ⟨i, a, hi, ha, hc⟩
    rcases (get_snoc t e a i).mp hi with h | ⟨_, rfl⟩
    · refine Or.inr ⟨⟨i, a, h, ha, fun k c hk hkc => hc k c hk ((get_snoc t e c k).mpr (Or.inl hkc))⟩, ?_⟩
      exact hc t.length e (get_lt h) ((get_snoc t e e _).mpr (Or.inr ⟨rfl, rfl⟩))
    · exact Or.inl ha
  · rintro (ha | ⟨⟨i, a, hi, ha, hc⟩, hce⟩)
    · refine ⟨t.length, e, (get_snoc t e e _).mpr (Or.inr ⟨rfl, rfl⟩), ha, ?_⟩
      intro k c hk hkc
      have := get_lt hkc
      simp at this; omega
    · refine ⟨i, a, (get_snoc t e a i).mpr (Or.inl hi), ha, ?_⟩
      intro k c hk hkc
      rcases (get_snoc t e c k).mp hkc with h | ⟨_, rfl⟩
      · exact hc k c hk h
      · exact hce

theorem onlyAfter_nil (A B C : E → Prop) : OnlyAfter A B C [] := by
  intro i j a b _ h; simp at h

/-- The step a state machine has to justify: the event it appends is not a `B` while an `A`
is open. -/
theorem onlyAfter_snoc (A B C : E → Prop) (t : List E) (e : E)
    (ht : OnlyAfter A B C t) (he : B e → ¬ Since A C t) : OnlyAfter A B C (t ++ [e]) := by
  intro i j a b hij hi ha hj hb
  rcases (get_snoc t e b j).mp hj with h | ⟨rfl, rfl⟩
  · have hi' : t[i]? = some a := by
      rcases (get_snoc t e a i).mp hi with h' | ⟨rfl, _⟩
      · exact h'
      · have := get_lt h; omega
    obtain ⟨k, c, h1, h2, h3, h4⟩ := ht i j a b hij hi' ha h hb
    exact ⟨k, c, h1, h2, (get_snoc t e c k).mpr (Or.inl h3), h4⟩
  · have hi' : t[i]? = some a := by
      rcases (get_snoc t e a i).mp hi with h' | ⟨h', _⟩
      · exact h'
      · omega
    refine Classical.byContradiction fun hno => he hb ⟨i, a, hi', ha, ?_⟩
    intro k c hk hkc hc
    exact hno ⟨k, c, hk, get_lt hkc, (get_snoc t e c k).mpr (Or.inl hkc), hc⟩

end PlurSpec.Trace
