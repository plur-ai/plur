"""formal_check.py unit tests: no-lake mode, --require-lean, required_theorems, and tier drift."""
from __future__ import annotations

import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import formal_check  # noqa: E402


class NoLake(unittest.TestCase):
    def run_check(self, *argv):
        out = io.StringIO()
        with mock.patch.object(formal_check, "have_lake", return_value=False), \
             mock.patch.object(formal_check, "lake", return_value="/nonexistent/lake"), \
             contextlib.redirect_stdout(out):
            code = formal_check.main(list(argv))
        return code, out.getvalue()

    def test_no_build_without_lake_skips_the_lean_checks_and_runs_the_rest(self):
        code, out = self.run_check("--no-build")
        self.assertEqual(code, 0, out)
        self.assertIn("skip axioms", out)
        self.assertIn("gaps", out)
        self.assertIn("theorems", out)
        self.assertIn("drift", out)

    def test_build_without_lake_is_skipped_not_a_traceback(self):
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("skip build", out)

    def test_require_lean_fails_when_lake_is_missing(self):
        code, out = self.run_check("--require-lean")
        self.assertEqual(code, 1, out)
        self.assertIn("FAIL build", out)
        self.assertIn("FAIL axioms", out)


class RequiredTheoremsAndTiers(unittest.TestCase):
    def _scratch(self, tmp: Path, tier: str, req_thm: str, touch_src: bool = False):
        git = lambda *a: subprocess.run(
            ["git", "-C", str(tmp), *a], check=True, capture_output=True, text=True,
        )
        git("init", "-q", "-b", "main")
        git("config", "user.email", "t@example.com")
        git("config", "user.name", "t")
        (tmp / "src").mkdir()
        (tmp / "src/lock.ts").write_text("export const lock = 1\n")
        proj = tmp / "spec/formal"
        (proj / "CoreSpec").mkdir(parents=True)
        (proj / "CoreSpec/Lock.lean").write_text(
            "namespace CoreSpec.Lock\ntheorem mutex_holds : True := trivial\nend CoreSpec.Lock\n"
        )
        (proj / "verify.yaml").write_text(
            f"libraries: [CoreSpec]\n"
            f"strict_drift: false\n"
            f"models:\n"
            f"  - model: CoreSpec/Lock.lean\n"
            f"    tier: {tier}\n"
            f"    required_theorems:\n"
            f"      - {req_thm}\n"
            f"    covers:\n"
            f"      - src/lock.ts\n"
        )
        git("add", "-A")
        git("commit", "-qm", "base")
        if touch_src:
            (tmp / "src/lock.ts").write_text("export const lock = 2\n")
            git("add", "-A")
            git("commit", "-qm", "change covered code without updating model")
        return proj

    def test_required_theorem_missing_fails_static_check(self):
        with tempfile.TemporaryDirectory() as d:
            proj = self._scratch(Path(d), "enforced", "CoreSpec.Lock.deleted_theorem")
            out = io.StringIO()
            with mock.patch.object(formal_check, "have_lake", return_value=False), \
                 contextlib.redirect_stdout(out):
                code = formal_check.main(["--project", str(proj), "--no-build"])
            self.assertEqual(code, 1, out.getvalue())
            self.assertIn("FAIL theorems", out.getvalue())
            self.assertIn("deleted_theorem", out.getvalue())

    def test_enforced_tier_drift_fails_even_when_strict_drift_is_false(self):
        with tempfile.TemporaryDirectory() as d:
            proj = self._scratch(Path(d), "enforced", "CoreSpec.Lock.mutex_holds", touch_src=True)
            out = io.StringIO()
            with mock.patch.object(formal_check, "have_lake", return_value=False), \
                 contextlib.redirect_stdout(out):
                code = formal_check.main(["--project", str(proj), "--no-build", "--base", "HEAD~1"])
            self.assertEqual(code, 1, out.getvalue())
            self.assertIn("FAIL drift", out.getvalue())
            self.assertIn("[enforced]", out.getvalue())

    def test_legacy_tier_drift_warns_unless_strict_drift_is_set(self):
        with tempfile.TemporaryDirectory() as d:
            proj = self._scratch(Path(d), "legacy", "CoreSpec.Lock.mutex_holds", touch_src=True)
            out = io.StringIO()
            with mock.patch.object(formal_check, "have_lake", return_value=False), \
                 contextlib.redirect_stdout(out):
                code = formal_check.main(["--project", str(proj), "--no-build", "--base", "HEAD~1"])
            self.assertEqual(code, 0, out.getvalue())
            self.assertIn("ok   drift", out.getvalue())
            self.assertIn("[legacy]", out.getvalue())

            out2 = io.StringIO()
            with mock.patch.object(formal_check, "have_lake", return_value=False), \
                 contextlib.redirect_stdout(out2):
                code2 = formal_check.main(["--project", str(proj), "--no-build", "--base", "HEAD~1", "--strict-drift"])
            self.assertEqual(code2, 1, out2.getvalue())

    def test_check_axioms_fails_when_compiled_lean_reports_missing_required_theorem(self):
        with tempfile.TemporaryDirectory() as d:
            proj = self._scratch(Path(d), "enforced", "CoreSpec.Lock.mutex_holds")
            fake_build = subprocess.CompletedProcess([], 0, stdout="", stderr="")
            fake_lean = subprocess.CompletedProcess(
                [], 0, stdout="formal-audit theorems=1 offenders=0 missing=1 [] [CoreSpec.Lock.mutex_holds]\n", stderr=""
            )
            with mock.patch.object(formal_check, "lake", return_value="lake"), \
                 mock.patch.object(subprocess, "run", side_effect=[fake_build, fake_lean]):
                ok, detail = formal_check.check_axioms(
                    proj, ["CoreSpec"], formal_check.DEFAULT_AXIOMS, required=["CoreSpec.Lock.mutex_holds"]
                )
            self.assertFalse(ok)
            self.assertIn("1 required theorem(s) missing", detail)


if __name__ == "__main__":
    unittest.main()
