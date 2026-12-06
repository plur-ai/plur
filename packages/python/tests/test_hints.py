"""Hints travel as ``--hint key=value``; text that looks like JSON stays text."""
import pytest

from plur_ai.client import _hints


def test_hints_argv():
    assert _hints({"shape": "lookup", "n": 3, "v": "3", "o": {"a": 1}}) == [
        "--hint", "shape=lookup", "--hint", "n=3", "--hint", 'v="3"', "--hint", 'o={"a": 1}']
    assert _hints(None) == []


@pytest.mark.parametrize("name", ["", "-x", "a=b"])
def test_a_hint_name_cannot_be_read_as_something_else(name):
    with pytest.raises(ValueError):
        _hints({name: 1})
