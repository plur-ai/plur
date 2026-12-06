# Building a learning loop

A learning loop watches which memories help, and changes what is given next time. In PLUR it is an extension: PLUR supplies the hooks and the checks, the loop supplies the judgment. A complete one, with its tests, is [`loop-conformance.test.ts`](../packages/core/test/extensions/loop-conformance.test.ts); it uses only what `@plur-ai/core` exports.

## The five steps

1. **Notice what was given.** Every recall and injection has an `injection_id`. `ctx.memory.coInjections()` lists which memories were given together.
2. **Record how it went.** A rating that names the injection reaches your `outcome` hook with your own `payload` (a value, who judged, a baseline). Keep it with `ctx.records.append('outcome', …)`; use `ctx.records.partition(key)` for one set per agent.
3. **Change the ranking.** `rank` returns nudges by memory id. PLUR caps each one, so a loop cannot bury a strong match. `beforeServe` can ask for a lesson by id with `include`.
4. **Learn something new, offline.** A `job` reads memories without counting as use, and saves with `ctx.memory.learn`. PLUR does not schedule jobs: run `plur extensions run-jobs` from cron.
5. **Let the owner decide.** Everything an extension saves is a draft, and drafts are not given automatically. The owner releases or forgets each one.

## Which idea uses which step

| You want to | Use | Issue |
|---|---|---|
| Train relevance from ratings | `outcome`, records, `rank` | [#202](https://github.com/plur-ai/plur/issues/202) |
| Rerank by similarity to memories that helped | `ctx.memory.similarity`, `rank` | [#440](https://github.com/plur-ai/plur/issues/440) |
| Find memories that are given and do not help | `coInjections` and `outcome` in a job; `noteContradiction` or a draft that supersedes the old one | [#865](https://github.com/plur-ai/plur/issues/865) |
| Treat a repeated correction as a fault in the memory | `afterWrite` to count repeats; a job proposes the rewrite | [#868](https://github.com/plur-ai/plur/issues/868) |
| Catch a mistake repeated within one session | `ctx.session` with records; `include` or `context` in `beforeServe` | [#870](https://github.com/plur-ai/plur/issues/870) |
| Bring up a lesson the task text does not resemble | `include` by id, chosen by your own trigger | [#871](https://github.com/plur-ai/plur/issues/871) |
| Merge and tidy memories overnight | a job with `similarity`; drafts with `supersedes` | [#109](https://github.com/plur-ai/plur/issues/109) |
| Learn from failed tool calls | the host reports the failure as an `outcome` payload or hint; a job writes the lesson | [#110](https://github.com/plur-ai/plur/issues/110) |

## Keep it honest

- Compare with a baseline. Without one, a loop that does nothing looks as good as one that works.
- Judge by something other than the model that gave the answer.
- Use `checks` to show in `plur doctor` that the loop still runs, and `receipt` to say what it learned.
