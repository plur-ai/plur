# @plur-ai/ext-importers

First-party PLUR extension (`plur-importers`) for importing memories from external exports (`generic` JSON/JSONL/CSV, `mem0` JSON, and `gp-engram` SQLite) through PLUR's write gate and content-hash deduplication.

## Install as a PLUR extension

```bash
plur extensions add @plur-ai/ext-importers
plur extensions approve plur-importers
plur ext plur-importers sources
plur ext plur-importers preview --args '{"from":"mem0","file":"/path/to/export.json"}'
plur ext plur-importers import --args '{"from":"mem0","file":"/path/to/export.json","scope":"global"}'
```

Also powers `plur import --from <generic|gp-engram|mem0> --file <input-file>`.
