# Planted bugs checked by hand

`bite.py` reads only `evals/mutants/*.patch`. The patches here are kept out of
that folder for one of three reasons:

- the eval runs the built server (`packages/mcp/dist`), so the patch only takes
  effect after a rebuild that `bite.py` does not do; or
- the patch was checked and **survived**, and the owner has to decide how the
  eval changes; or
- it was written for a promise that is red today, and moves to `evals/mutants/`
  once the promise is green.

To check one: apply it, `pnpm --filter @plur-ai/mcp build`, run the eval, then
reverse the patch and rebuild.

| Patch | Promise | Result | Open question |
|---|---|---|---|
| BEH-2-1 | a correction sticks in the next session (BEH-2) | **survived** (2026-10-15, 1 run) | The correction text ends "Remember that.", and the server's "never Y → save it" rule also fits, so removing the correction instructions changes nothing. Either drop "Remember that." from the scenario, or plant a bug on the save path instead. |
| BEH-2-2 | a correction (BEH-2) or a fact I asked it to remember (BEH-3) is saved and used next session | not yet run with real agents (written 2026-10-17). Checked without an agent: with the patch, `plur_learn` over MCP answers with an id and the statement, and the reopened store does not hold it; the grader unit test rejects exactly that transcript (`agent-behaviour-graders.unit.test.ts`, "acknowledge without persisting") | Expected: BEH-2 and BEH-3 turn red in session 1 ("…the server said it succeeded, but no memory … is in the store when it is reopened"). Confirm in the paid run. |
| BEH-2-1 (re-check) | BEH-2 | the survival above was with "Remember that." in the scenario; that sentence is now gone (audit B-02) | Re-run with the paid agent evals: without it, removing the correction instructions should now matter. |
| DUR-7-1 | a tampered snapshot is restored only with my own yes (DUR-7) | **killed** by hand (2026-12-06, on `feat/025-store-lane` 4e9027fa: 7 of 7 cases green without it, 2 red with it) | The terminal check it removes is not on this branch. Move it to `evals/mutants/` once that code is here. |
| PRV-12-1, PRV-13-1, PRV-13-2, FGT-4-1 to FGT-4-4, COR-6-1, COR-6-2, LRN-11-1, LRN-11-2 | agent isolation, named readers, forget by content, replaced memories, facts about me | all **killed** by hand (2026-12-06, on `feat/025-benchmark-issues` c417d8ce, where the evals are green without them; CLI cases left out, they run the built core) | The code they break is not on this branch. Move them to `evals/mutants/` once it is. |
