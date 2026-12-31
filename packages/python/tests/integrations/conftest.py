"""One temporary PLUR per test: the real CLI, or the stub CLI for the failure cases."""
import json
import os
import shlex
import sys
from pathlib import Path

import pytest

PACKAGES = Path(__file__).resolve().parents[3]
CLI = PACKAGES / "cli/dist/index.js"
STUB_CLI = PACKAGES / "langchain/tests/stub_cli.py"

# Before any framework is imported: some start telemetry on import.
os.environ.update({
    "ADK_DISABLE_TELEMETRY": "true",
    "AGNO_TELEMETRY": "false",
    "CREWAI_DISABLE_TELEMETRY": "true",
    "CREWAI_TRACING_ENABLED": "false",
    "OPENAI_AGENTS_DISABLE_TRACING": "1",
    "OTEL_SDK_DISABLED": "true",
})


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    """HOME, PLUR_PATH and the working directory in a temporary folder where memory is on."""
    plur = tmp_path / "plur"
    plur.mkdir()
    here = json.dumps(os.path.realpath(tmp_path))
    (plur / "folders.yaml").write_text(f"version: 1\nfolders:\n  - path: {here}\n    plur: on\n", "utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PLUR_PATH", str(plur))
    # Search by keyword, so a test does not depend on the embedding model.
    monkeypatch.setenv("PLUR_DISABLE_EMBEDDINGS", "1")
    return tmp_path


@pytest.fixture
def real(home, monkeypatch) -> Path:
    """The built CLI of this repository."""
    if not os.environ.get("PLUR_CLI"):
        if not CLI.exists():
            pytest.skip("build the CLI first: pnpm --filter '@plur-ai/cli...' build")
        monkeypatch.setenv("PLUR_CLI", shlex.join(["node", str(CLI)]))
    return home


class Stub:
    """The stub CLI's state file."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def read(self) -> dict:
        return json.loads(self.path.read_text("utf-8")) if self.path.exists() else {}

    def set(self, **values) -> None:
        self.path.write_text(json.dumps({**self.read(), **values}), "utf-8")

    def calls(self, command: str) -> list:
        return [c for c in self.read().get("calls", []) if c[0] == command]


@pytest.fixture
def stub(home, monkeypatch) -> Stub:
    state = home / "stub.json"
    monkeypatch.setenv("PLUR_CLI", shlex.join([sys.executable, str(STUB_CLI)]))
    monkeypatch.setenv("STUB_STATE", str(state))
    return Stub(state)
