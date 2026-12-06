#!/usr/bin/env bash
# The judge is exactly as committed (fourth audit A4-01). Run after install and
# build, which ran the change's package scripts: none of them may have rewritten
# a judge file or added one. Covers every judge path -- the evals and their
# runner, every script (this one, the checkers, the harness tests), the root
# manifest, workspace/build/test configs, the workflows, and the shared test
# helpers evals import -- and counts untracked files too, so a new file
# shadowing a helper is caught.
#
# Optional runtime guard against build scripts tampering with gitignored
# `node_modules/vitest`:
#   scripts/judge-intact.sh --snapshot-runtime <file>   (after install, before build)
#   scripts/judge-intact.sh --verify-runtime   <file>   (after build, before gate)
set -euo pipefail
shopt -s nullglob

hash_runtime() {
  python3 - "$1" <<'PY'
import hashlib, os, sys
from pathlib import Path

mode_file = Path(sys.argv[1])
targets = []
for rel in ("node_modules/.bin/vitest", "node_modules/vitest"):
    p = Path(rel)
    if p.is_file() or p.is_symlink():
        targets.append(p)
    elif p.is_dir():
        for root, dirs, files in os.walk(p):
            dirs.sort()
            for f in sorted(files):
                targets.append(Path(root) / f)
h = hashlib.sha256()
for t in sorted(set(targets)):
    h.update(str(t).encode("utf-8") + b"\0")
    if t.is_symlink():
        h.update(b"L:" + os.readlink(t).encode("utf-8") + b"\0")
    elif t.is_file():
        h.update(b"F:" + t.read_bytes() + b"\0")
digest = f"{len(targets)} {h.hexdigest()}\n"
print(digest, end="")
PY
}

if [ "${1:-}" = "--snapshot-runtime" ]; then
  if [ -z "${2:-}" ]; then echo "usage: judge-intact.sh --snapshot-runtime <file>" >&2; exit 2; fi
  hash_runtime "$2" > "$2"
  echo "judge runtime snapshot written: $2"
  exit 0
fi

if [ "${1:-}" = "--verify-runtime" ]; then
  if [ -z "${2:-}" ] || [ ! -f "$2" ]; then
    echo "could not tell: runtime snapshot missing: ${2:-<none>}" >&2
    exit 1
  fi
  expected="$(cat "$2")"
  actual="$(hash_runtime "$2")"
  if [ "$expected" != "$actual" ]; then
    echo "The test runner in node_modules/vitest changed during build:"
    echo "  before: $expected"
    echo "  after:  $actual"
    exit 1
  fi
  shift 2
fi

paths=(.evals evals scripts package.json pnpm-workspace.yaml vitest.config.ts .github spec/formal/formal_check.py spec/formal/test_formal_check.py)
for d in packages/*/test/helpers; do paths+=("$d"); done
for f in packages/*/vitest.config.ts packages/*/tsup.config.ts; do paths+=("$f"); done
changed="$(git status --porcelain --untracked-files=all -- "${paths[@]}")"
if [ -n "$changed" ]; then
  echo "The judge is not as committed after install and build:"
  echo "$changed"
  exit 1
fi
echo "judge intact: ${paths[*]}"
