import json
import shlex
import sys
from pathlib import Path

import pytest


class Stub:
    """The stub CLI's state file, read and written by a test."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def read(self) -> dict:
        return json.loads(self.path.read_text("utf-8")) if self.path.exists() else {}

    def set(self, **values) -> None:
        self.path.write_text(json.dumps({**self.read(), **values}), "utf-8")

    def active(self) -> list:
        return [r for r in self.read().get("rows", []) if r["active"]]

    def calls(self, command: str) -> list:
        return [c for c in self.read().get("calls", []) if c[0] == command]


@pytest.fixture
def stub(tmp_path, monkeypatch) -> Stub:
    state = tmp_path / "stub.json"
    cli = Path(__file__).with_name("stub_cli.py")
    monkeypatch.setenv("PLUR_CLI", shlex.join([sys.executable, str(cli)]))
    monkeypatch.setenv("STUB_STATE", str(state))
    monkeypatch.setenv("PLUR_PATH", str(tmp_path / "plur"))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    return Stub(state)
