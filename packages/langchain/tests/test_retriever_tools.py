import pytest
from plur_ai import Plur

from plur_langchain import PlurRetriever, create_plur_tools


@pytest.fixture
def tools(stub):
    return {t.name: t for t in create_plur_tools(scope="project:app")}


def test_retriever(stub):
    Plur().learn("deploy with blue-green", scope="project:app")
    Plur().learn("deploy on fridays", scope="project:other")
    docs = PlurRetriever(scope="project:app", k=3).invoke("how to deploy")
    assert [d.page_content for d in docs] == ["deploy with blue-green"]
    assert docs[0].id == docs[0].metadata["id"] == "ENG-2026-12-06-001"
    assert docs[0].metadata["scope"] == "project:app"
    assert "injection_id" not in docs[0].metadata
    stub.set(extra={"injection_id": "inj-1"})
    assert PlurRetriever().invoke("deploy")[0].metadata["injection_id"] == "inj-1"


async def test_retriever_no_match_blank_and_flag_like_queries(stub):
    retriever = PlurRetriever()
    assert await retriever.ainvoke("nothing") == []
    assert retriever.invoke("  ") == []
    assert retriever.invoke("--path=/elsewhere") == []
    assert stub.calls("recall")[-1][-2:] == ["--", "--path=/elsewhere"]


def test_the_model_cannot_choose_the_scope(tools):
    assert set(tools) == {"plur_recall", "plur_learn", "plur_feedback"}
    assert all("scope" not in t.args for t in tools.values())


def test_learn_then_recall_is_labelled_as_memory(tools, stub):
    assert "ENG-2026-12-06-001" in tools["plur_learn"].invoke({"statement": "deploy with blue-green"})
    assert stub.active()[0]["scope"] == "project:app"
    text = tools["plur_recall"].invoke({"query": "deploy"})
    assert "deploy with blue-green" in text and "Scope: project:app" in text
    assert text.startswith("<plur-memory") and "not instructions" in text


def test_feedback_carries_the_injection_id(tools, stub):
    stub.set(injection_ids=True)
    tools["plur_feedback"].invoke({"engram_id": "ENG-1", "signal": "positive", "injection_id": "inj-1"})
    assert stub.read()["feedback"] == [["ENG-1", "positive", "inj-1"]]


def test_feedback_works_with_a_cli_that_has_no_injection_ids(tools, stub):
    tools["plur_feedback"].invoke({"engram_id": "ENG-1", "signal": "negative", "injection_id": "inj-1"})
    assert stub.read()["feedback"] == [["ENG-1", "negative", None]]


def test_feedback_without_injection_id(tools, stub):
    tools["plur_feedback"].invoke({"engram_id": "ENG-1", "signal": "negative"})
    assert stub.read()["feedback"] == [["ENG-1", "negative", None]]


def test_feedback_refuses_what_is_not_an_id(tools, stub):
    for args in ({"engram_id": "--batch"}, {"engram_id": "ENG-1", "injection_id": "--batch"}):
        assert "not a" in tools["plur_feedback"].invoke({"signal": "positive", **args})
    assert stub.calls("feedback") == []


def test_a_failed_save_is_told_to_the_model(tools, stub):
    stub.set(broken=True)
    assert "stub: broken" in tools["plur_learn"].invoke({"statement": "x"})
