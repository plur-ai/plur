# @plur-ai/ext-graph

First-party PLUR extension (`plur-graph`) that renders a store's engrams and association history into a single self-contained offline HTML page, with optional `--anonymise` export that strips ids, statements, scopes, domains, and store paths. An anonymised export orders and places engrams by a key made for that export and never saved, so the layout and labels do not lead back to ids, and keeps recall times to the day. Days, types and the shape of the graph stay in it.

## Operations

- `stats`: compute node count, link count, outside links, and timeline span.
- `render`: build and render the offline HTML graph (supports `anonymise`, `scope`, `domain`, `where`).

## CLI

Bundled with `@plur-ai/cli` as `plur graph [--out <file>] [--anonymise] [--no-open]`.
