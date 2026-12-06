"""A memory's text can hold line separators that JSON does not escape (U+2028,
U+2029, U+0085). They are data, not the end of an output line."""
import json

from plur_ai.bridge import _parse_json_tail


def test_line_separators_inside_a_memory_do_not_split_the_json():
    payload = {"results": [{"statement": "a\u2028[]\u2028b\u2029{}\u2029c\x85d"}], "count": 1}
    out = "a log line\n" + json.dumps(payload, ensure_ascii=False)
    assert _parse_json_tail(out) == payload
