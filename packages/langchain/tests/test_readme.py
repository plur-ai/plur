"""Every Python block in the README runs, in order, against the stub CLI."""
import re
import runpy
import sys
import types
from pathlib import Path

from langchain_core.runnables import RunnableLambda

import plur_langchain

from .test_middleware import fake

PACKAGE = Path(__file__).parents[1]


def test_readme_snippets_run(stub):
    text = (PACKAGE / "README.md").read_text("utf-8")
    blocks = re.findall(r"```python\n(.*?)```", text, re.S)
    assert len(blocks) >= 5
    names = {"model": fake(*["ok"] * 9), "large_model": fake(*["ok"] * 9), "chain": RunnableLambda(lambda x: "ok")}
    for n, block in enumerate(blocks):
        exec(compile(block, f"README.md block {n + 1}", "exec"), names)


def test_python_sdk_example_runs(stub, monkeypatch, capsys):
    module = types.ModuleType("langchain_openai")
    module.ChatOpenAI = lambda **_: fake("the answer")
    monkeypatch.setitem(sys.modules, "langchain_openai", module)
    runpy.run_path(str(PACKAGE.parent / "python/examples/langchain_memory.py"), run_name="__main__")
    assert "the answer" in capsys.readouterr().out


def test_removed_class_and_version():
    assert not hasattr(plur_langchain, "PlurMemory")
    assert "PlurMemory" not in (PACKAGE / "README.md").read_text("utf-8")
    assert f'version = "{plur_langchain.__version__}"' in (PACKAGE / "pyproject.toml").read_text("utf-8")
