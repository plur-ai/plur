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
| FDB-3-2 | an unused memory never fades away completely (FDB-3) | **survived** (2026-12-06; kept in `evals/mutants/` until then) | The patch removes the fading floor. With unified injection (the default) strength after fading only orders memories that match equally; nothing leaves a memory out for low strength. A memory unused for ten years then sits at strength 0, is still given, and still ranks behind the weak fresh one, so the "never to nothing" case stays green. No fading bug on the default path can turn that case red. Observe the floor where it shows (the strength PLUR reports), or restate the promise. FDB-3-1 (the half-life) is killed. |
| OFF-2-2 | starting PLUR in an off folder touches nothing (OFF-2) | **survived** (2026-12-06, 3 runs) | The patch makes the server keep its update-check cache file in the PLUR home whatever the folder says. The eval compares the home 300 ms after start; the update check asks npm in a child process and writes the cache when that returns (about 650 ms, measured with `checkForUpdate` and a cache file), so the write lands after the comparison. Wait for the check to settle before comparing, or the eval cannot see a late startup write. OFF-2-1 in `evals/mutants/` (the startup migration) is killed. |
| INS-2-3 | the doctor never calls a connection it did not verify healthy (INS-2) | **survived** (2026-12-06) | The patch removes the rule that a skipped handshake is `unverified`. `plur doctor --no-handshake` still answers `fail` (exit 1), because straight after `plur init` the hooks "have not run yet after installation" and that fails the static checks; checked by hand in a throwaway HOME. The eval's "`overall` is not `ok`" check therefore passes for a reason unrelated to the handshake. Run a hook once before the doctor, or require `overall` to be `unverified`. |
