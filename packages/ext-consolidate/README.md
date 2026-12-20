# @plur-ai/ext-consolidate

First-party PLUR extension (`plur-consolidate`) implementing store consolidation:

- Scope/author/reader-blocked candidate generation (exact or random-hyperplane LSH)
- Complete-linkage clustering with polarity safety checks
- Host-model MERGE / SPLIT decision pass (`consolidatePlan`)
- Journalled, undoable cluster merging (`consolidateApply`) via PLUR's core change journal

## Extension Operations

- `plur ext plur-consolidate preview` — find near-duplicate clusters in the store without mutating anything.
- `plur ext plur-consolidate plan` — build a consolidation plan and ask the host LLM for MERGE/SPLIT decisions.

## Scheduled Job

- `nightly-plan` (recommended daily `0 3 * * *`) — inspects recently changed and queued near-paraphrases for consolidation candidates.
