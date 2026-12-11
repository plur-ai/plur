"""Python <-> JS PlurStore parity fixture tests.

Verifies that:
1. Python's ``plur_langchain.store`` wire encoding (``_statement``, ``_digest``,
   ``_parse``) matches JS ``@plur-ai/langchain`` ``PlurStore`` byte-for-byte
   across deterministic fixtures (nested unsorted keys, Unicode, line breaks,
   punctuation in keys, and tamper rejection).
2. Both sides read and write compatible records against the same local PLUR
   engram store on disk (JS ``PlurStore`` -> Python ``plur_ai.Plur`` + parser,
   and Python ``plur_ai.Plur`` -> JS ``PlurStore.get``), offline and without
   touching ``~/.plur``.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
from pathlib import Path
from typing import Any

import pytest

from plur_ai import Plur

REPO = Path(__file__).resolve().parents[3]
CLI_DIST = REPO / "packages" / "cli" / "dist" / "index.js"
LANGCHAIN_JS_DIST = REPO / "packages" / "langchain-js" / "dist" / "index.js"
PY_STORE_PATH = REPO / "packages" / "langchain" / "plur_langchain" / "store.py"

PARITY_FIXTURES: list[tuple[str, str, dict[str, Any]]] = [
    ("project:parity:users:alice", "prefs", {"theme": "dark", "tabs": 2}),
    (
        "project:parity:nested",
        "unsorted-keys",
        {"z": 1, "a": {"d": [True, None, 3.5], "b": "hello"}},
    ),
    (
        "project:parity:unicode",
        'key: "quoted" \\ slash',
        {"greeting": "café ☕ 日本語", "breaks": "a\u0085b\u2028c\u2029d"},
    ),
]


def _load_py_store_module():
    """Load ``plur_langchain/store.py`` without requiring langgraph installed."""
    injected: list[str] = []
    if "langgraph.store.base" not in sys.modules:
        try:
            import langgraph.store.base  # noqa: F401
        except ModuleNotFoundError:
            lg = types.ModuleType("langgraph")
            lg_store = types.ModuleType("langgraph.store")
            lg_base = types.ModuleType("langgraph.store.base")
            for name in (
                "BaseStore",
                "GetOp",
                "InvalidNamespaceError",
                "Item",
                "ListNamespacesOp",
                "Op",
                "PutOp",
                "Result",
                "SearchItem",
                "SearchOp",
            ):
                setattr(lg_base, name, type(name, (Exception if "Error" in name else object,), {}))
            for mod_name, mod in (
                ("langgraph", lg),
                ("langgraph.store", lg_store),
                ("langgraph.store.base", lg_base),
            ):
                sys.modules[mod_name] = mod
                injected.append(mod_name)

    pkg_dir = PY_STORE_PATH.parent
    if "plur_langchain" not in sys.modules:
        pkg = types.ModuleType("plur_langchain")
        pkg.__path__ = [str(pkg_dir)]
        sys.modules["plur_langchain"] = pkg
        injected.append("plur_langchain")
    if "plur_langchain._utils" not in sys.modules:
        utils = types.ModuleType("plur_langchain._utils")
        utils.make_bridge = lambda *_a, **_kw: None  # type: ignore[attr-defined]
        sys.modules["plur_langchain._utils"] = utils
        injected.append("plur_langchain._utils")

    spec = importlib.util.spec_from_file_location("plur_langchain.store", PY_STORE_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
        return mod
    finally:
        for name in injected:
            sys.modules.pop(name, None)


def _node_eval(script: str, env: dict[str, str] | None = None) -> str:
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        timeout=15,
        env=env,
    )
    assert proc.returncode == 0, f"node failed: {proc.stderr}\n{proc.stdout}"
    return proc.stdout.strip()


def _has_built_js() -> bool:
    return bool(shutil.which("node") and CLI_DIST.is_file() and LANGCHAIN_JS_DIST.is_file())


def test_python_store_wire_format_roundtrip_and_tamper_rejection():
    store_mod = _load_py_store_module()
    for scope, key, value in PARITY_FIXTURES:
        stmt = store_mod._statement(scope, key, value)
        assert "\u0085" not in stmt and "\u2028" not in stmt and "\u2029" not in stmt
        parsed = store_mod._parse({"id": "ENG-2026-12-09-001", "scope": scope, "statement": stmt})
        assert parsed is not None
        assert parsed.key == key
        assert parsed.value == value
        # Wrong scope or tampered digest must be rejected.
        assert store_mod._parse({"id": "ENG-2026-12-09-001", "scope": scope + ":other", "statement": stmt}) is None
        assert store_mod._parse({"id": "ENG-2026-12-09-001", "scope": scope, "statement": stmt[:-1] + ("0" if stmt[-1] != "0" else "1")}) is None


def test_client_flag_injection_guard_strips_leading_whitespace(monkeypatch):
    from plur_ai import bridge

    seen: dict[str, Any] = {}

    def fake(cmd, *, env, timeout, input=None):
        seen["cmd"] = cmd
        seen["input"] = input
        return subprocess.CompletedProcess(cmd, 0, '{"id":"ENG-1"}\n', "")

    monkeypatch.setattr(bridge, "_run_in_process_group", fake)
    p = Plur(binary="plur")
    p.learn("  --path=/elsewhere leading-space flag")
    assert seen["input"] == "  --path=/elsewhere leading-space flag"
    assert "  --path=/elsewhere leading-space flag" not in seen["cmd"]
    with pytest.raises(ValueError):
        p.extensions.call(" --bad", "op")
    with pytest.raises(ValueError):
        p.extensions.call("ext", " -op")


@pytest.mark.skipif(not _has_built_js(), reason="built node CLI / langchain-js dist not available")
def test_python_js_plur_store_bidirectional_parity():
    store_mod = _load_py_store_module()
    tmp_dir = os.path.realpath(tempfile.mkdtemp(prefix="plur-store-parity-"))
    try:
        Path(tmp_dir, "config.yaml").write_text("embeddings:\n  enabled: false\nindex: false\n")
        cwd_real = os.path.realpath(os.getcwd())
        Path(tmp_dir, "folders.yaml").write_text(
            f"version: 1\nfolders:\n  - path: {json.dumps(cwd_real)}\n    plur: on\n"
        )
        shim = Path(tmp_dir, "plur")
        shim.write_text(f'#!/bin/sh\nexec node "{CLI_DIST}" "$@"\n')
        shim.chmod(0o755)

        env = dict(os.environ, HOME=tmp_dir, PLUR_PATH=tmp_dir)

        # 1. JS PlurStore writes all fixture items into the local PLUR store.
        js_write = f"""
        import {{ PlurStore }} from {json.dumps(LANGCHAIN_JS_DIST.as_uri())};
        const fixtures = {json.dumps(PARITY_FIXTURES)};
        const store = new PlurStore('project:parity', {{ plurPath: {json.dumps(tmp_dir)} }});
        for (const [scope, key, value] of fixtures) {{
          const ns = scope.slice('project:parity:'.length).split(':');
          await store.put(ns, key, value);
        }}
        console.log('ok');
        """
        assert _node_eval(js_write, env=env).split("\n")[-1] == "ok"

        # 2. Python reads the same store via plur_ai.Plur and parses via plur_langchain.store.
        py_client = Plur(path=tmp_dir, binary=str(shim), timeout=30)
        rows = py_client.list(scope="project:parity", domain="langgraph.store")
        parsed_by_scope_key = {}
        for row in rows:
            parsed = store_mod._parse(row)
            assert parsed is not None, f"Python failed to parse JS-written row: {row!r}"
            parsed_by_scope_key[(parsed.scope, parsed.key)] = (parsed.value, row["statement"])

        for scope, key, value in PARITY_FIXTURES:
            assert (scope, key) in parsed_by_scope_key
            py_val, js_stmt = parsed_by_scope_key[(scope, key)]
            assert py_val == value
            # Exact wire-format statement parity (including digest + escaping).
            assert js_stmt == store_mod._statement(scope, key, value)

        # 3. Python writes a new PlurStore-formatted item; JS PlurStore.get() reads it back.
        py_scope = "project:parity:pywriter:bob"
        py_key = "py-written"
        py_value = {"from": "python", "nested": {"k": [1, 2, 3]}, "line": "x\u2028y"}
        py_stmt = store_mod._statement(py_scope, py_key, py_value)
        py_client.learn(py_stmt, scope=py_scope, domain="langgraph.store", source="langchain:PlurStore")

        js_read = f"""
        import {{ PlurStore }} from {json.dumps(LANGCHAIN_JS_DIST.as_uri())};
        const store = new PlurStore('project:parity', {{ plurPath: {json.dumps(tmp_dir)} }});
        const item = await store.get(['pywriter', 'bob'], {json.dumps(py_key)});
        console.log(JSON.stringify(item ? item.value : null));
        """
        js_val = json.loads(_node_eval(js_read, env=env).split("\n")[-1])
        assert js_val == py_value
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
