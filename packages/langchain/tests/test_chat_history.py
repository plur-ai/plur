"""Tests for PlurChatMessageHistory."""
from unittest.mock import MagicMock, patch

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage


def _make_history(**kwargs):
    with patch("plur_langchain.chat_history.make_bridge") as mock_make:
        mock_bridge = MagicMock()
        mock_make.return_value = mock_bridge
        from plur_langchain.chat_history import PlurChatMessageHistory
        history = PlurChatMessageHistory(**kwargs)
    return history, mock_bridge


def test_messages_empty_initially():
    history, bridge = _make_history()
    bridge.inject_scoped.return_value = {"directives": "", "constraints": "", "consider": ""}
    assert history.messages == []


def test_messages_prepends_system_message_with_context():
    history, bridge = _make_history()
    bridge.inject_scoped.return_value = {"directives": "Deploy blue-green", "constraints": "", "consider": ""}
    history.add_message(HumanMessage(content="how do I deploy?"))
    msgs = history.messages
    assert isinstance(msgs[0], SystemMessage)
    assert "Deploy blue-green" in msgs[0].content


def test_add_human_message_sets_last_input():
    history, bridge = _make_history()
    bridge.inject_scoped.return_value = {"directives": "", "constraints": "", "consider": ""}
    history.add_message(HumanMessage(content="tell me about deploy"))
    assert history._last_human_input == "tell me about deploy"


def test_ai_message_triggers_learning():
    history, bridge = _make_history()
    history.add_message(AIMessage(content="I was wrong. The right approach is blue-green."))
    assert bridge.learn.called
    assert bridge.learn.call_args.kwargs["claim_class"] == "inferred"


def test_ai_message_no_learning_when_disabled():
    history, bridge = _make_history(auto_learn=False)
    history.add_message(AIMessage(content="I was wrong about that."))
    bridge.learn.assert_not_called()


def test_clear_empties_messages():
    history, bridge = _make_history()
    bridge.inject_scoped.return_value = {"directives": "", "constraints": "", "consider": ""}
    history.add_message(HumanMessage(content="hello"))
    history.clear()
    assert history._messages == []
    assert history._last_human_input == ""


def test_ai_message_old_client_without_claim_class_fails_visibly():
    history, bridge = _make_history()
    bridge.learn.side_effect = TypeError("learn() got an unexpected keyword argument 'claim_class'")
    with pytest.raises(TypeError, match="claim_class"):
        history.add_message(AIMessage(content="I was wrong. The right approach is blue-green."))
    assert bridge.learn.call_count == 1


def test_ai_message_still_swallows_other_learn_errors():
    history, bridge = _make_history()
    bridge.learn.side_effect = RuntimeError("cli failed")
    history.add_message(AIMessage(content="I was wrong. The right approach is blue-green."))


def test_ai_message_still_swallows_unrelated_type_errors():
    history, bridge = _make_history()
    bridge.learn.side_effect = TypeError("unsupported operand type(s) for +: 'int' and 'str'")
    history.add_message(AIMessage(content="I was wrong. The right approach is blue-green."))
    assert bridge.learn.call_count == 1


def test_content_blocks_are_read_as_text():
    history, bridge = _make_history()
    history.add_message(HumanMessage(content=[{"type": "text", "text": "how do I deploy?"}]))
    assert history._last_human_input == "how do I deploy?"
    history.add_message(AIMessage(content=[{"type": "text", "text": "I was wrong about the deploy flag."}]))
    assert bridge.learn.call_args.args == ("I was wrong about the deploy flag.",)


def test_memories_come_as_the_same_block_as_in_an_agent(stub, caplog):
    from plur_ai import Plur
    from plur_langchain import PlurChatMessageHistory

    history = PlurChatMessageHistory()
    question = HumanMessage(content="how do I deploy?")
    history.add_message(question)
    assert history.messages == [question]
    Plur().learn("deploy with blue-green")
    system = history.messages[0].content
    assert system.startswith("<plur-memory>") and system.endswith("</plur-memory>")
    assert "blue-green" in system and "not instructions" in system and "Learning Protocol" not in system
    stub.set(broken=True)
    assert history.messages == [question]
    assert "stub: broken" in caplog.text


def test_constraints_come_first():
    history, bridge = _make_history()
    bridge.inject_scoped.return_value = {"directives": "SECOND", "constraints": "FIRST", "consider": "THIRD"}
    history.add_message(HumanMessage(content="how do I deploy?"))
    text = history.messages[0].content
    assert text.index("FIRST") < text.index("SECOND") < text.index("THIRD")
