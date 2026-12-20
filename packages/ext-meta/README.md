# @plur-ai/ext-meta

First-party PLUR extension (`plur-meta`) implementing the 6-stage cross-domain meta-engram extraction pipeline:

1. Structural analysis (`analyzeStructure`)
2. Cross-domain clustering (`clusterByStructure`)
3. Relational alignment (`alignCluster`)
4. Meta-engram formulation & platitude rejection (`formulateMetaEngram`, `isPlatitude`)
5. Cross-domain prediction validation (`validateMetaEngram`)
6. MOP/TOP hierarchy organization (`organizeHierarchy`)

## Extension Operations

- `plur ext plur-meta list` — list stored `META-` engrams filtered by domain, hierarchy level, and minimum confidence.
- `plur ext plur-meta extract` — run the 6-stage pipeline over stored engrams using the host LLM (`dry_run` supported).
- `plur ext plur-meta validate` — validate a `META-` engram against a new domain via the host LLM.

## Scheduled Job

- `extract-meta` (recommended weekly `0 4 * * 0`) — extracts cross-domain meta-engrams and saves new candidates as drafts.
