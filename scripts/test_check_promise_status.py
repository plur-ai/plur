"""Unit tests for scripts/check-promise-status.py."""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path

spec = importlib.util.spec_from_file_location("cps", Path(__file__).with_name("check-promise-status.py"))
cps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cps)


def _doc(cap_key: str, promise: dict) -> dict:
    return {"capabilities": [{"key": cap_key, "name": cap_key, "promises": [promise]}]}


def test_valid_security_promise_passes_and_tracks_partial_coverage():
    doc = _doc("privacy", {
        "id": "PRV-1",
        "promise": "Private stays local.",
        "today": "holds",
        "surfaces": ["core", "cli", "mcp"],
        "covered_surfaces": ["core"],
        "threat_model": ["benign", "agent-misuse"],
    })
    problems, stats = cps.validate_promises(doc, {"PRV1"})
    assert problems == [], problems
    assert stats == {"full": 0, "partial": 1, "unmeasured": 0}, stats
    strict_problems, _ = cps.validate_promises(doc, {"PRV1"}, strict_surfaces=True)
    assert len(strict_problems) == 1 and "missing: cli, mcp" in strict_problems[0], strict_problems


def test_security_capability_requires_surfaces_and_covered_surfaces():
    doc = _doc("security", {"id": "SEC-1", "promise": "Tokens stay safe.", "today": "unknown"})
    problems, _ = cps.validate_promises(doc, set())
    assert any("requires `surfaces`" in p for p in problems), problems
    assert any("requires `covered_surfaces`" in p for p in problems), problems


def test_covered_surfaces_must_be_subset_of_surfaces_and_valid():
    doc = _doc("privacy", {
        "id": "PRV-1",
        "promise": "x",
        "today": "holds",
        "surfaces": ["core"],
        "covered_surfaces": ["core", "cli"],
        "threat_model": ["unknown-adversary"],
    })
    problems, _ = cps.validate_promises(doc, {"PRV1"})
    assert any("not in `surfaces`: cli" in p for p in problems), problems
    assert any("unknown threat_model" in p for p in problems), problems


def test_holding_promise_cannot_have_empty_covered_surfaces():
    doc = _doc("sync", {
        "id": "SYN-1",
        "promise": "x",
        "today": "holds",
        "surfaces": ["core", "cli"],
        "covered_surfaces": [],
    })
    problems, _ = cps.validate_promises(doc, {"SYN1"})
    assert any("cannot declare empty `covered_surfaces`" in p for p in problems), problems


def test_deprecated_inject_ts_mutant_is_flagged():
    dead_patch = (
        "diff --git a/packages/core/src/inject.ts b/packages/core/src/inject.ts\n"
        "--- a/packages/core/src/inject.ts\n"
        "+++ b/packages/core/src/inject.ts\n"
        "@@ -840,7 +840,7 @@ export function selectAndSpread(\n"
        "- old\n+ new\n"
    )
    issues = cps._deprecated_inject_hunks(dead_patch)
    assert issues and "deprecated inject.ts" in issues[0], issues

    live_helper_patch = (
        "diff --git a/packages/core/src/inject.ts b/packages/core/src/inject.ts\n"
        "--- a/packages/core/src/inject.ts\n"
        "+++ b/packages/core/src/inject.ts\n"
        "@@ -247,7 +247,7 @@ export function skipForApproval(\n"
        "- return true\n+ return false\n"
    )
    assert cps._deprecated_inject_hunks(live_helper_patch) == []


def test_check_repo_fails_on_unreadable_baseline_and_broken_patch():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / "evals/mutants").mkdir(parents=True)
        (root / "evals/promises.yaml").write_text("capabilities: []\n")
        (root / "evals/baseline.json").write_text("{broken")
        code, problems, _ = cps.check_repo(root)
        assert code == 2 and "could not tell" in problems[0], (code, problems)

        subprocess.run(["git", "init", "-q", d], check=True)
        (root / "evals/baseline.json").write_text(json.dumps({"green": []}))
        (root / "evals/mutants/X-1-1.patch").write_text(
            "diff --git a/missing.ts b/missing.ts\n--- a/missing.ts\n+++ b/missing.ts\n@@ -1 +1 @@\n-a\n+b\n"
        )
        code, problems, _ = cps.check_repo(root)
        assert code == 1 and any("no longer applies" in p for p in problems), (code, problems)


if __name__ == "__main__":
    import traceback
    failed = []
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            try:
                fn()
            except Exception:   # noqa: BLE001
                failed.append(name)
                print(f"FAIL {name}\n{traceback.format_exc()}", file=sys.stderr)
    if failed:
        print(f"{len(failed)} failed: {', '.join(failed)}", file=sys.stderr)
        sys.exit(1)
    print("ok")
