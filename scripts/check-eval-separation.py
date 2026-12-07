#!/usr/bin/env python3
"""Fail a pull request that changes an eval and the code it judges together.

Everything that decides a verdict is the judge: all of evals/** (promises, evals,
helpers, config, gold, mutants, baseline), .evals/**, this checker and its test, the
harness tests, the evals workflow and CODEOWNERS, the root package.json (its scripts
run before the gate), and fixtures under packages/*/test/helpers/ that evals
import (the team stub server). Source under packages/*/src is the defendant. A change to both in one pull request is how a
judge gets loosened on the day it would have gone red -- Datacore's first evals
were weakened exactly that way. Eval changes go in their own pull request,
approved by a code owner.

Usage: check-eval-separation.py <base-ref> [--strict]   (reads `git diff --name-only --no-renames -z <base>...HEAD`)
Exit 1 when both kinds changed; prints the files.

--strict is for the overnight agent's stacked pull requests (fourth audit A4-01): the
change may hold ONLY product source and product tests (packages/*/src,
packages/*/test outside test/helpers). A manifest, the lockfile, a build or vitest
config, a workflow, a script, a shared helper, an eval or docs are refused, alone or
not: their code runs before or around the judge, so a product author could change
the evidence through them without touching an eval.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys

# A helper, the vitest/tsup config, workspace manifest, or evals.yaml (which names the
# baseline) can loosen a verdict as surely as an eval can; leaving them out let a pull
# request point the baseline at a missing file alongside the code change (audit E-03).
# The root package.json is the judge too: its `evals*` scripts were how CI reached the
# gate, so a pull request could turn the gate into a no-op beside a source change
# (second audit R-02). CI now calls .evals/gate.py directly, and the manifest stays here
# because its install/build scripts still run before the gate.
# A sub-package's `package.json` is also treated as a judge file whenever its `"scripts"`
# section changes (checked in `package_scripts_changed`), so build-script tampering is
# caught alongside source changes without blocking routine dependency bumps.
JUDGE = re.compile(
    r"^(?:package\.json|pnpm-workspace\.yaml|vitest\.config\.ts"
    r"|evals/.+|\.evals/.+"
    r"|scripts/(?:check-eval-separation|check-promise-status|test_check_eval_separation"
    r"|test_check_promise_status|test_evals_harness)\.py"
    r"|scripts/(?:evals-local|judge-intact)\.sh"
    r"|spec/formal/(?:formal_check|test_formal_check)\.py"
    r"|\.github/workflows/evals\.yml|\.github/CODEOWNERS"
    r"|packages/[^/]+/(?:vitest|tsup)\.config\.ts"
    r"|packages/[^/]+/test/helpers/.+)$"
)
# Product code across TypeScript packages (`packages/*/src`) and Python/plugin packages
# (`packages/python/plur_ai`, `packages/hermes/plur_hermes`, `packages/langchain/plur_langchain`,
# plugin manifests).
CODE = re.compile(
    r"^(?:packages/[^/]+/src/.+"
    r"|packages/python/plur_ai/.+"
    r"|packages/hermes/(?:plur_hermes/.+|plugin\.yaml)"
    r"|packages/langchain/plur_langchain/.+"
    r"|packages/claw/openclaw\.plugin\.json)$"
)
# What a stacked pull request may change, and nothing else.
STRICT_ALLOWED = re.compile(
    r"^(?:packages/[^/]+/(?:src/.+|test/(?!helpers/).+)"
    r"|packages/python/(?:plur_ai|tests)/.+"
    r"|packages/hermes/(?:plur_hermes|test)/.+|packages/hermes/plugin\.yaml"
    r"|packages/langchain/(?:plur_langchain|tests)/.+"
    r"|packages/claw/openclaw\.plugin\.json)$"
)
SUB_PACKAGE_JSON = re.compile(r"^packages/[^/]+/package\.json$")


def classify(paths: list[str]) -> tuple[list[str], list[str]]:
    return [p for p in paths if JUDGE.match(p)], [p for p in paths if CODE.match(p)]


def _read_git_json_scripts(rev: str, path: str) -> tuple[bool, object]:
    """Return (ok, scripts_dict_or_None) for `path` at `rev`. Missing file is (True, None)."""
    out = subprocess.run(["git", "show", f"{rev}:{path}"], capture_output=True, text=True)
    if out.returncode != 0:
        # Absent at this rev (newly added or deleted manifest)
        if "does not exist" in out.stderr or "exists on disk, but not in" in out.stderr or "path" in out.stderr.lower():
            return True, None
        return False, None
    try:
        data = json.loads(out.stdout)
    except json.JSONDecodeError:
        return False, None
    if not isinstance(data, dict):
        return False, None
    return True, data.get("scripts")


def package_scripts_changed(base: str, paths: list[str]) -> list[str]:
    """Sub-package manifests whose `scripts` section changed relative to `base`.

    Fails closed when either revision cannot be parsed as JSON: an unreadable
    manifest is treated as a judge edit.
    """
    flagged: list[str] = []
    for p in paths:
        if not SUB_PACKAGE_JSON.match(p):
            continue
        ok_base, base_scripts = _read_git_json_scripts(base, p)
        ok_head, head_scripts = _read_git_json_scripts("HEAD", p)
        if not ok_base or not ok_head or base_scripts != head_scripts:
            flagged.append(p)
    return flagged


def strict_refused(paths: list[str]) -> list[str]:
    return [p for p in paths if not STRICT_ALLOWED.match(p)]


def parse_args(argv: list[str]) -> tuple[str, bool] | None:
    rest = argv[1:]
    strict = "--strict" in rest
    rest = [a for a in rest if a != "--strict"]
    return (rest[0], strict) if len(rest) == 1 else None


def main(argv: list[str]) -> int:
    parsed = parse_args(argv)
    if parsed is None:
        print(__doc__, file=sys.stderr)
        return 2
    base, strict = parsed
    # --no-renames: a moved file is listed under both its old and new path. With
    # rename detection, moving an eval out of evals/ shows only the new path, so
    # the check would pass while the runner silently drops that eval.
    # -z: paths are NUL-separated and never quoted. Without it git quotes a path
    # with non-ASCII characters, quotes or control characters, and the quoted
    # form matches neither the judge nor the source patterns.
    out = subprocess.run(["git", "diff", "--name-only", "--no-renames", "-z", f"{base}...HEAD"],
                         capture_output=True, text=True)
    if out.returncode != 0:
        print(f"could not tell: git diff failed: {out.stderr.strip()}", file=sys.stderr)
        return 1
    paths = [p for p in out.stdout.split("\0") if p.strip()]
    if strict:
        refused = strict_refused(paths)
        if refused:
            print("A stacked pull request may change only product source and product tests "
                  "(packages/*/src, packages/*/test outside test/helpers, and Python/plugin sources). Refused:")
            print("  " + ", ".join(refused[:20]))
            return 1
    judge, code = classify(paths)
    for manifest in package_scripts_changed(base, paths):
        if manifest not in judge:
            judge.append(manifest)
    if judge and code:
        print("This pull request changes evals AND the source they judge. Split it: eval changes go in their "
              "own pull request, approved by a code owner (evals/README.md).")
        print("  evals:  " + ", ".join(judge[:10]))
        print("  source: " + ", ".join(code[:10]))
        return 1
    print(f"ok: {len(judge)} eval file(s), {len(code)} source file(s) changed -- not both" + (" (strict)" if strict else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
