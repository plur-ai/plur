#!/usr/bin/env python3
"""The promises file must describe the product as the recorded results do.

Checks, with no test run:
  1. every promise whose `today` is `holds` is green in evals/baseline.json, and every
     promise green in the baseline says `holds` (a status left at `broken` after a fix,
     or `holds` with no recorded result, is how the file drifted before 2026-12-06);
  2. every planted bug in evals/mutants/*.patch still applies to the code.

Exit 0 when both hold, 1 otherwise, 2 when a file could not be read (never "nothing to check").
"""
import json
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    try:
        doc = yaml.safe_load((ROOT / "evals/promises.yaml").read_text(encoding="utf-8"))
        green = set(json.loads((ROOT / "evals/baseline.json").read_text(encoding="utf-8"))["green"])
    except Exception as e:  # unreadable input is its own outcome
        print(f"could not tell: {e}")
        return 2
    problems = []
    for cap in doc.get("capabilities", []):
        for p in cap.get("promises", []):
            pid, today = str(p["id"]), p.get("today")
            in_baseline = pid.replace("-", "") in green
            if in_baseline and today != "holds":
                problems.append(f"{pid}: green in the baseline but `today: {today}`")
            if today == "holds" and not in_baseline:
                problems.append(f"{pid}: `today: holds` but not green in the baseline")
    for patch in sorted((ROOT / "evals/mutants").glob("*.patch")):
        r = subprocess.run(["git", "apply", "--check", str(patch)], cwd=ROOT, capture_output=True, text=True)
        if r.returncode != 0:
            problems.append(f"{patch.name}: the planted bug no longer applies to the code")
    for line in problems:
        print(line)
    print(f"promise status: {len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
