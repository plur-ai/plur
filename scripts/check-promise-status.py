#!/usr/bin/env python3
"""The promises file must describe the product as the recorded results do.

Checks, with no test run:
  1. every promise whose `today` is `holds` is green in evals/baseline.json, and every
     promise green in the baseline says `holds` (a status left at `broken` after a fix,
     or `holds` with no recorded result, is how the file drifted before 2026-12-06);
  2. every planted bug in evals/mutants/*.patch still applies to the code and does not
     target deprecated `selectAndSpread` lines in `packages/core/src/inject.ts`;
  3. every promise in a security/integrity capability (`privacy`, `folders`, `team`,
     `sync`, `packs`, `durability`, `provenance`, `extensions`, `security`) declares
     valid `surfaces` and `covered_surfaces` (a subset of `surfaces`), and any declared
     `threat_model` uses known adversary names. Partial surface coverage is printed
     explicitly (and fails under `--strict-surfaces`).

Exit 0 when all checks hold, 1 otherwise, 2 when a file could not be read (never "nothing to check").
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent

VALID_SURFACES = frozenset({
    "core",
    "cli",
    "mcp",
    "hooks",
    "dsh",
    "claw",
    "opencode",
    "python",
    "hermes",
    "ui",
})

VALID_THREAT_MODELS = frozenset({
    "benign",
    "hostile-pack",
    "dishonest-server",
    "untrusted-repo",
    "multi-process",
    "agent-misuse",
    "tampered-store",
})

SURFACE_REQUIRED_CAPABILITIES = frozenset({
    "privacy",
    "folders",
    "team",
    "sync",
    "packs",
    "durability",
    "provenance",
    "extensions",
    "security",
})

HUNK_RE = re.compile(r"^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@(.*)$")
# Helper functions in inject.ts (lines < 530, e.g. skipForApproval / isReplacedByDeliverable)
# are still shared with inject-unified.ts. Everything from line 530 onward is legacy
# selectAndSpread scoring/selection that unified injection bypasses.
DEPRECATED_INJECT_LINE = 530


def _deprecated_inject_hunks(patch_text: str) -> list[str]:
    issues: list[str] = []
    in_legacy_inject = False
    for line in patch_text.splitlines():
        if line.startswith("+++ "):
            target = line[4:].split("\t", 1)[0].strip()
            in_legacy_inject = target in ("b/packages/core/src/inject.ts", "packages/core/src/inject.ts")
            continue
        if in_legacy_inject and line.startswith("@@ "):
            m = HUNK_RE.match(line)
            if m:
                start_line = int(m.group(1))
                ctx = m.group(2)
                if start_line >= DEPRECATED_INJECT_LINE or "selectAndSpread" in ctx:
                    issues.append(f"targets deprecated inject.ts line {start_line} (not reached by default unified injection)")
    return issues


def validate_promises(doc: dict, green: set[str], *, strict_surfaces: bool = False) -> tuple[list[str], dict[str, int]]:
    problems: list[str] = []
    stats = {"full": 0, "partial": 0, "unmeasured": 0}
    seen_ids: set[str] = set()
    for cap in doc.get("capabilities", []):
        cap_key = str(cap.get("key", ""))
        require_surfaces = cap_key in SURFACE_REQUIRED_CAPABILITIES
        for p in cap.get("promises", []):
            pid = str(p["id"])
            if pid in seen_ids:
                problems.append(f"{pid}: duplicate promise id")
            seen_ids.add(pid)
            today = p.get("today")
            in_baseline = pid.replace("-", "") in green
            if in_baseline and today != "holds":
                problems.append(f"{pid}: green in the baseline but `today: {today}`")
            if today == "holds" and not in_baseline:
                problems.append(f"{pid}: `today: holds` but not green in the baseline")

            has_surfaces = "surfaces" in p
            has_covered = "covered_surfaces" in p
            if require_surfaces and not has_surfaces:
                problems.append(f"{pid}: capability `{cap_key}` requires `surfaces` metadata")
            if require_surfaces and not has_covered:
                problems.append(f"{pid}: capability `{cap_key}` requires `covered_surfaces` metadata")

            surfaces = p.get("surfaces")
            covered = p.get("covered_surfaces")
            if has_surfaces:
                if not isinstance(surfaces, list) or not surfaces:
                    problems.append(f"{pid}: `surfaces` must be a non-empty list")
                else:
                    bad = [s for s in surfaces if s not in VALID_SURFACES]
                    if bad:
                        problems.append(f"{pid}: unknown surface(s) in `surfaces`: {', '.join(map(str, bad))}")
            if has_covered:
                if not isinstance(covered, list):
                    problems.append(f"{pid}: `covered_surfaces` must be a list")
                else:
                    bad = [s for s in covered if s not in VALID_SURFACES]
                    if bad:
                        problems.append(f"{pid}: unknown surface(s) in `covered_surfaces`: {', '.join(map(str, bad))}")
                    if isinstance(surfaces, list):
                        extra = [s for s in covered if s not in surfaces]
                        if extra:
                            problems.append(f"{pid}: `covered_surfaces` contains surface(s) not in `surfaces`: {', '.join(map(str, extra))}")
                    if today == "holds" and len(covered) == 0:
                        problems.append(f"{pid}: `today: holds` cannot declare empty `covered_surfaces`")

            if has_surfaces and has_covered and isinstance(surfaces, list) and isinstance(covered, list):
                if len(covered) == 0:
                    stats["unmeasured"] += 1
                elif set(covered) == set(surfaces):
                    stats["full"] += 1
                else:
                    stats["partial"] += 1
                    if strict_surfaces and today == "holds":
                        missing = [s for s in surfaces if s not in covered]
                        problems.append(f"{pid}: partial surface coverage (missing: {', '.join(missing)})")

            if "threat_model" in p:
                tm = p["threat_model"]
                if not isinstance(tm, list) or not tm:
                    problems.append(f"{pid}: `threat_model` must be a non-empty list")
                else:
                    bad_tm = [t for t in tm if t not in VALID_THREAT_MODELS]
                    if bad_tm:
                        problems.append(f"{pid}: unknown threat_model value(s): {', '.join(map(str, bad_tm))}")
    return problems, stats


def check_repo(root: Path, *, strict_surfaces: bool = False) -> tuple[int, list[str], dict[str, int]]:
    try:
        doc = yaml.safe_load((root / "evals/promises.yaml").read_text(encoding="utf-8"))
        green = set(json.loads((root / "evals/baseline.json").read_text(encoding="utf-8"))["green"])
    except Exception as e:  # unreadable input is its own outcome
        return 2, [f"could not tell: {e}"], {"full": 0, "partial": 0, "unmeasured": 0}
    problems, stats = validate_promises(doc, green, strict_surfaces=strict_surfaces)
    mutants_dir = root / "evals/mutants"
    if mutants_dir.is_dir():
        for patch in sorted(mutants_dir.glob("*.patch")):
            r = subprocess.run(["git", "apply", "--check", str(patch)], cwd=root, capture_output=True, text=True)
            if r.returncode != 0:
                problems.append(f"{patch.name}: the planted bug no longer applies to the code")
            for issue in _deprecated_inject_hunks(patch.read_text(encoding="utf-8", errors="replace")):
                problems.append(f"{patch.name}: {issue}")
    return (1 if problems else 0), problems, stats


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=str(ROOT))
    ap.add_argument("--strict-surfaces", action="store_true",
                    help="Fail when a holding promise with surface metadata has partial surface coverage.")
    args = ap.parse_args(argv)
    code, problems, stats = check_repo(Path(args.root), strict_surfaces=args.strict_surfaces)
    for line in problems:
        print(line)
    if code != 2:
        print(
            f"surface coverage: {stats['full']} full-surface, "
            f"{stats['partial']} partial-surface, {stats['unmeasured']} unmeasured"
        )
        print(f"promise status: {len(problems)} problem(s)")
    return code


if __name__ == "__main__":
    sys.exit(main())
