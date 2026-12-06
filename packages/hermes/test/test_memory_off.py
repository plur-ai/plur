"""A folder where memory is off is reported as that, not as "exited with code 1"."""
import json
import stat
import sys

import pytest

from plur_hermes.bridge import PlurBridge, PlurMemoryOffError


@pytest.mark.skipif(sys.platform == "win32", reason="a shell script stands in for the CLI")
@pytest.mark.parametrize("code", ["folder-off", "folder-undecided", "folder-map-unreadable"])
def test_folder_refusal_is_its_own_error(tmp_path, code):
    refusal = json.dumps({"success": False, "code": code, "error": "run: plur folders set /work --on"})
    cli = tmp_path / "plur"
    cli.write_text(f"#!/bin/sh\ncat <<'END'\n{refusal}\nEND\necho words >&2\nexit 1\n")
    cli.chmod(cli.stat().st_mode | stat.S_IXUSR)
    b = PlurBridge()
    b._binary = str(cli)
    with pytest.raises(PlurMemoryOffError, match="memory is off here.*plur folders set /work --on") as info:
        b.call('recall', ['x'])
    assert info.value.code == code
