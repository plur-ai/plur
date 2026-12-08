"""PlurStore: exact keys, one scope per namespace."""
import asyncio

import pytest
from langgraph.store.base import PutOp

from plur_langchain import PlurStore, PlurStoreError

ALICE = ("memories", "alice")
BOB = ("memories", "bob")


@pytest.fixture
def store(stub):
    return PlurStore("project:app")


def test_round_trip(store, stub):
    value = {"text": "Likes tea,   \"quoted\"\nand ünïcode", "n": [1, 2.5, None, True]}
    store.put(ALICE, "drink", value)
    item = store.get(ALICE, "drink")
    assert (item.key, item.namespace, item.value) == ("drink", ALICE, value)
    assert item.created_at.date().isoformat() == "2026-12-06"
    row = stub.active()[0]
    assert row["scope"] == "project:app:memories:alice"
    assert row["domain"] == "langgraph.store"
    assert row["tags"].startswith("langgraph-key:")


@pytest.mark.parametrize("near", ["drinks", "Drink", "drin", "drink!", " drink", "drink "])
def test_get_and_delete_never_act_on_a_similar_key(store, near):
    store.put(ALICE, "drink", {"text": "tea"})
    assert store.get(ALICE, near) is None
    store.delete(ALICE, near)
    assert store.get(ALICE, "drink").value == {"text": "tea"}


def test_keys_and_values_that_core_would_call_duplicates_stay_apart(store):
    store.put(ALICE, "a", {"text": "Tea!"})
    store.put(ALICE, "A", {"text": "tea"})
    store.put(ALICE, "a", {"text": "tea"})
    assert store.get(ALICE, "a").value == {"text": "tea"}
    assert store.get(ALICE, "A").value == {"text": "tea"}


def test_same_item_in_two_namespaces_stays_in_both(store, stub):
    store.put(ALICE, "k", {"text": "tea"})
    store.put(BOB, "k", {"text": "tea"})
    assert {r["scope"] for r in stub.active()} == {"project:app:memories:alice", "project:app:memories:bob"}
    store.delete(BOB, "k")
    assert store.get(ALICE, "k") and store.get(BOB, "k") is None


def test_put_replaces_and_delete_removes_every_copy(store, stub):
    for text in ("one", "two", "one"):
        store.put(ALICE, "k", {"text": text})
    assert store.get(ALICE, "k").value == {"text": "one"}
    assert len(stub.active()) == 1
    store.put(ALICE, "k", {"text": "one"})
    assert len(stub.calls("learn")) == 3  # unchanged value: nothing written
    store.delete(ALICE, "k")
    assert stub.active() == []
    store.delete(ALICE, "k")  # deleting a missing key is not an error


def test_two_writers_left_two_rows_newest_wins(store, stub):
    store.put(ALICE, "k", {"text": "old"})
    store.put(ALICE, "k", {"text": "new"})
    state = stub.read()
    for row in state["rows"]:
        row["active"] = True
    stub.set(**state)
    assert store.get(ALICE, "k").value == {"text": "new"}
    assert [i.value for i in store.search(ALICE)] == [{"text": "new"}]
    store.delete(ALICE, "k")
    assert stub.active() == []


def test_a_row_moved_to_another_scope_is_not_an_item_there(store, stub):
    store.put(ALICE, "k", {"text": "tea"})
    state = stub.read()
    state["rows"][0]["scope"] = "project:app:memories:bob"
    stub.set(**state)
    assert store.get(BOB, "k") is None
    assert store.get(ALICE, "k") is None


def test_search_stays_in_the_namespace(store, stub):
    store.put(ALICE, "drink", {"text": "likes tea", "n": 1})
    store.put(ALICE, "food", {"text": "likes bread", "n": 2})
    store.put(BOB, "drink", {"text": "likes tea too"})
    store.put(("memories", "alice", "work"), "drink", {"text": "tea at work"})
    stub.set(rows=stub.read()["rows"] + [{
        "id": "ENG-2026-12-06-900", "statement": "tea tea", "scope": "user:carol", "type": "behavioral",
        "domain": "langgraph.store", "strength": 1, "active": True}])
    assert [i.key for i in store.search(ALICE, query="tea", limit=1)] == ["drink"]
    assert {i.key for i in store.search(ALICE)} == {"drink", "food"}
    assert all(i.namespace == ALICE for i in store.search(ALICE, query="likes tea bread"))
    assert store.search(("memories",)) == []
    assert [i.key for i in store.search(ALICE, filter={"n": {"$gt": 1}})] == ["food"]
    assert [i.key for i in store.search(ALICE, filter={"n": 1})] == ["drink"]
    assert len(store.search(ALICE, limit=1, offset=1)) == 1
    with pytest.raises(ValueError, match="operator"):
        store.search(ALICE, filter={"n": {"$regex": "x"}})


def test_list_namespaces(store):
    store.put(ALICE, "k", {"a": 1})
    store.put(BOB, "k", {"a": 1})
    store.put(("docs",), "k", {"a": 1})
    assert store.list_namespaces() == [("docs",), ALICE, BOB]
    assert store.list_namespaces(prefix=("memories", "*"), suffix=("bob",)) == [BOB]
    assert store.list_namespaces(max_depth=1) == [("docs",), ("memories",)]


@pytest.mark.parametrize("namespace", [(), ("a:b",), ("a/b",), ("a b",), ("é",), ("a\n",)])
def test_a_namespace_that_is_not_one_exact_scope_is_refused(store, stub, namespace):
    for call in (lambda: store.get(namespace, "k"), lambda: store.search(namespace),
                 lambda: store.delete(namespace, "k"), lambda: store.put(namespace, "k", {"a": 1})):
        with pytest.raises(ValueError):
            call()
    assert stub.read() == {}


@pytest.mark.parametrize("scope", ["global", "local", "user:alice", "group:org/team", "project:", "project:a b", "project:a:"])
def test_only_a_project_scope_can_hold_a_store(scope):
    with pytest.raises(ValueError, match="project:"):
        PlurStore(scope)


def test_a_namespace_kept_on_a_team_server_is_refused(store, stub):
    stub.set(stores=[{"url": "https://example.invalid", "scope": "project:app:memories:alice"}])
    for call in (lambda: store.get(ALICE, "k"), lambda: store.put(ALICE, "k", {"a": 1})):
        with pytest.raises(PlurStoreError, match="team server"):
            call()
    assert stub.calls("learn") == []


def test_a_value_core_moves_elsewhere_is_refused_and_not_left_behind(store, stub):
    store.put(ALICE, "k", {"text": "before"})
    with pytest.raises(PlurStoreError, match="local"):
        store.put(ALICE, "k", {"text": "SECRET"})
    assert store.get(ALICE, "k").value == {"text": "before"}
    assert len(stub.active()) == 1


def test_a_save_that_left_the_machine_is_reported(store, stub):
    stub.set(delivery="outbox")
    with pytest.raises(PlurStoreError, match="outbox"):
        store.put(ALICE, "k", {"a": 1})


def test_ttl_and_unserialisable_values_are_refused(store, stub):
    with pytest.raises(NotImplementedError):
        store.put(ALICE, "k", {"a": 1}, ttl=5)
    with pytest.raises(NotImplementedError):
        store.batch([PutOp(ALICE, "k", {"a": 1}, ttl=5)])
    for bad in ({"a": object()}, {"a": float("nan")}):
        with pytest.raises((TypeError, ValueError)):
            store.put(ALICE, "k", bad)
    assert stub.calls("learn") == []


def test_failure_is_raised_not_an_empty_answer(store, stub):
    stub.set(broken=True)
    with pytest.raises(Exception, match="stub: broken"):
        store.get(ALICE, "k")


async def test_async(store):
    await asyncio.gather(*(store.aput(ALICE, "k", {"n": n}) for n in range(4)))
    assert (await store.aget(ALICE, "k")).value["n"] in range(4)
    assert len(await store.asearch(ALICE)) == 1
    await store.adelete(ALICE, "k")
    assert await store.aget(ALICE, "k") is None
