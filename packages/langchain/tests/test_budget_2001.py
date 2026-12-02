"""#2001 — LangChain: without an explicit budget the inject call carries none,
so the CLI uses config.yaml ``injection_budget`` (default 4000) like every
other harness. The chat history rebuilds its memory SystemMessage on every
read, so pins (offered by default) are in every block."""
from unittest.mock import MagicMock, patch

from langchain_core.messages import HumanMessage


def _history(**kwargs):
    with patch("plur_langchain.chat_history.make_bridge") as mock_make:
        bridge = MagicMock()
        bridge.inject.return_value = {"directives": "[ENG-PIN] PINNED", "constraints": "", "consider": ""}
        mock_make.return_value = bridge
        from plur_langchain.chat_history import PlurChatMessageHistory
        return PlurChatMessageHistory(**kwargs), bridge


def test_default_budget_is_left_to_config():
    history, bridge = _history()
    history.add_message(HumanMessage(content="how do I deploy?"))
    history.messages
    assert bridge.inject.call_args.kwargs.get("budget") is None


def test_explicit_budget_passes_through():
    history, bridge = _history(inject_budget=777)
    history.add_message(HumanMessage(content="how do I deploy?"))
    history.messages
    assert bridge.inject.call_args.kwargs.get("budget") == 777


def test_every_read_carries_the_pinned_block():
    history, bridge = _history()
    history.add_message(HumanMessage(content="how do I deploy?"))
    for _ in range(2):
        assert "PINNED" in history.messages[0].content


def test_memory_default_budget_is_left_to_config():
    with patch("plur_langchain.memory.make_bridge") as mock_make:
        bridge = MagicMock()
        bridge.inject.return_value = {"directives": "x", "constraints": "", "consider": ""}
        mock_make.return_value = bridge
        from plur_langchain.memory import PlurMemory
        m = PlurMemory()
        m.load_memory_variables({"input": "deploy"})
    assert bridge.inject.call_args.kwargs.get("budget") is None
