"""PlurMemoryProvider must be a real Hermes MemoryProvider when Hermes is present (#2003).

Hermes Agent 0.23.5 checks every registered memory provider with
``isinstance(provider, agent.memory_provider.MemoryProvider)``
(``PluginContext._wrong_type``) and ignores anything else with
"tried to register a memory provider that does not inherit from MemoryProvider".
So the class inherits from Hermes's ABC when it can import it, and from
``object`` when it cannot: plur-hermes still has no runtime dependencies.
"""
import importlib
import sys
import types
from abc import ABC, abstractmethod
from pathlib import Path

import pytest

import plur_hermes

PKG_DIR = Path(plur_hermes.__file__).parent


def _fake_hermes_abc():
    class MemoryProvider(ABC):
        @property
        @abstractmethod
        def name(self) -> str: ...

        @abstractmethod
        def is_available(self) -> bool: ...

        @abstractmethod
        def initialize(self, session_id: str, **kwargs) -> None: ...

        @abstractmethod
        def get_tool_schemas(self): ...

    MemoryProvider.__module__ = "agent.memory_provider"
    return MemoryProvider


def _reload_with_agent(monkeypatch, memory_provider_attr):
    """Reload plur_hermes.memory_provider with a stand-in ``agent`` package."""
    agent = types.ModuleType("agent")
    agent.__path__ = []
    mod = types.ModuleType("agent.memory_provider")
    if memory_provider_attr is not None:
        mod.MemoryProvider = memory_provider_attr
    monkeypatch.setitem(sys.modules, "agent", agent)
    monkeypatch.setitem(sys.modules, "agent.memory_provider", mod)
    return importlib.reload(importlib.import_module("plur_hermes.memory_provider"))


def _reload_without_agent(monkeypatch):
    monkeypatch.setitem(sys.modules, "agent", None)
    monkeypatch.setitem(sys.modules, "agent.memory_provider", None)
    return importlib.reload(importlib.import_module("plur_hermes.memory_provider"))


@pytest.fixture(autouse=True)
def _restore_module():
    yield
    # Runs after monkeypatch has put sys.modules back (autouse fixtures are set up
    # first, so torn down last): reload against the real import state.
    importlib.reload(importlib.import_module("plur_hermes.memory_provider"))


def test_inherits_from_hermes_abc_when_present(monkeypatch):
    base = _fake_hermes_abc()
    mp = _reload_with_agent(monkeypatch, base)
    assert issubclass(mp.PlurMemoryProvider, base)
    provider = mp.PlurMemoryProvider(bridge=object())  # no abstract method left unimplemented
    assert isinstance(provider, base)
    assert provider.name == "plur"


def test_imports_without_hermes(monkeypatch):
    mp = _reload_without_agent(monkeypatch)
    assert mp.PlurMemoryProvider.__mro__[1:] == (object,)
    assert mp.PlurMemoryProvider(bridge=object()).name == "plur"


@pytest.mark.parametrize("impostor", [
    pytest.param(lambda: (lambda: None), id="not-a-class"),
    pytest.param(lambda: type("MemoryProvider", (), {}), id="class-without-the-abc-contract"),
])
def test_unrelated_agent_package_is_not_used_as_base(monkeypatch, impostor):
    """A top-level ``agent`` package outside Hermes may be anything."""
    mp = _reload_with_agent(monkeypatch, impostor())
    assert mp.PlurMemoryProvider.__mro__[1:] == (object,)


def test_register_offers_a_provider_hermes_accepts(monkeypatch):
    """register() hands Hermes's isinstance gate an instance of its ABC."""
    base = _fake_hermes_abc()
    _reload_with_agent(monkeypatch, base)

    class Ctx:
        provider = None

        def register_memory_provider(self, provider):
            if not isinstance(provider, base):
                raise AssertionError("Hermes would log: does not inherit from MemoryProvider")
            self.provider = provider

        def __getattr__(self, _name):
            return lambda *a, **k: None

    class FakeBridge:
        _plur_path = None
        operator_scope = None

        def status(self):
            return {"engram_count": 0}

    monkeypatch.setattr(plur_hermes, "PlurBridge", FakeBridge)
    monkeypatch.setattr(plur_hermes, "_install_skill", lambda _d: None)
    ctx = Ctx()
    plur_hermes.register(ctx)
    assert isinstance(ctx.provider, base)


def test_real_hermes_abc_when_installed():
    """Against the installed Hermes, when this environment has one."""
    try:
        from agent.memory_provider import MemoryProvider  # type: ignore[import-not-found]
    except Exception:
        pytest.skip("Hermes Agent is not installed here")
    mp = importlib.reload(importlib.import_module("plur_hermes.memory_provider"))
    assert isinstance(mp.PlurMemoryProvider(bridge=object()), MemoryProvider)


def test_plugin_module_head_carries_no_exclusive_kind_marker():
    """Hermes classifies an entry-point plugin by scanning the first 8192 characters
    of its module source, without importing it. A memory-provider marker there
    files plur as an ``exclusive`` plugin, which the general loader skips, and the
    hooks and tools never load. Keep the provider import lazy and below that window.
    """
    head = (PKG_DIR / "__init__.py").read_text(encoding="utf-8")[:8192]
    for marker in ("register_memory_provider", "MemoryProvider", "register_cron_scheduler",
                   "CronScheduler", "register_computer_use_provider", "ComputerUseProvider"):
        assert marker not in head, f"{marker!r} in the first 8192 characters of plur_hermes/__init__.py"
