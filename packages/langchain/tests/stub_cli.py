"""A stand-in for the ``plur`` CLI: no network, no real store.

Run through ``PLUR_CLI``. State is one JSON file (``STUB_STATE``). It copies the
CLI behaviours this adapter has to survive, observed on the real one:

- an unknown flag is refused (exit 1);
- ``--scope`` on a read also lets personal scopes and sub-scopes through;
- a save whose text is the same after lowercasing and dropping punctuation
  returns the existing memory, and in another scope moves that one to global;
- ids are minted once and not reused.
"""
import json
import os
import re
import sys

SHARED = ("project:", "group:", "org:", "team:", "space:")
FLAGS = {
    "learn": {"--scope", "--domain", "--tags", "--source", "--rationale", "--claim-class", "--type"},
    "recall": {"--scope", "--domain", "--limit"},
    "list": {"--scope", "--domain"},
    "forget": {"--scope"},
    "inject": {"--scope", "--budget"},
    "feedback": {"--scope"},
    "stores": set(),
}
BARE = {"--json", "--fast", "--no-with-default-protocol"}


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def norm(text):
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", "", text.lower())).strip()


def within(scope, parent):
    return scope == parent or scope.startswith((parent + ":", parent + "/"))


def visible(row, opts):
    scope, domain = opts.get("--scope"), opts.get("--domain")
    if not row["active"]:
        return False
    if scope and not within(row["scope"], scope) and row["scope"].startswith(SHARED):
        return False
    return not domain or (row["domain"] or "").startswith(domain)


def public(row):
    return {k: row[k] for k in ("id", "statement", "scope", "type", "domain", "strength")}


def main():
    path = os.environ["STUB_STATE"]
    state = json.loads(open(path, encoding="utf-8").read()) if os.path.exists(path) else {}
    rows = state.setdefault("rows", [])
    state.setdefault("calls", []).append(sys.argv[1:])
    cmd, rest = sys.argv[1], sys.argv[2:]
    allowed = FLAGS[cmd] | ({"--injection-id"} if state.get("injection_ids") else set())
    opts, words = {}, []
    while rest:
        arg = rest.pop(0)
        if arg == "--":
            words += rest[:1]
            break
        if arg in allowed:
            opts[arg] = rest.pop(0)
        elif arg in BARE:
            opts[arg] = True
        elif arg.startswith("--"):
            fail(f"Unrecognised flag:\n  {arg}")
        else:
            words.append(arg)

    def save():
        with open(path, "w", encoding="utf-8") as f:
            json.dump(state, f)

    def out(payload, code=0):
        save()
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.exit(code)

    save()
    if state.get("broken"):
        fail("stub: broken")
    if cmd == "stores":
        out({"stores": state.get("stores", [])})
    if cmd == "learn":
        text = words[0] if words else sys.stdin.read().strip()
        scope = opts.get("--scope", "global")
        delivery = state.get("delivery", "local")
        if "SECRET" in text and scope.startswith(SHARED):
            scope = "local"
        same = [r for r in rows if r["active"] and norm(r["statement"]) == norm(text)]
        hit = next((r for r in same if r["scope"] == scope), None) or (same[0] if same else None)
        if hit and hit["scope"] != scope:
            hit["scope"] = "global"
        if not hit:
            hit = {
                "id": f"ENG-2026-12-06-{len(rows) + 1:03d}", "statement": text, "scope": scope,
                "type": "behavioral", "domain": opts.get("--domain"), "strength": 0.7, "active": True,
                "tags": opts.get("--tags"), "claim_class": opts.get("--claim-class"), "source": opts.get("--source"),
            }
            rows.append(hit)
        out({**public(hit), "delivery": delivery})
    if cmd == "list":
        out({"engrams": [public(r) for r in rows if visible(r, opts)]})
    if cmd == "forget":
        row = next((r for r in rows if r["id"] == words[0] and r["active"]), None)
        if not row:
            fail(f"not found: {words[0]}")
        row["active"] = False
        out({"success": True, "retired": {"id": row["id"], "scope": opts.get("--scope")}})
    if cmd == "feedback":
        state.setdefault("feedback", []).append([*words, opts.get("--injection-id")])
        out({"id": words[0], "signal": words[1], "status": "recorded"})

    # recall and inject: rows sharing a word with the query, best first.
    query = set(norm(words[0]).split())
    hits = [(len(query & set(norm(r["statement"]).split())), r) for r in rows if visible(r, opts)]
    hits = [r for n, r in sorted(hits, key=lambda h: -h[0]) if n]
    extra = state.get("extra", {})  # what a later product adds: injection_id, extensions
    if cmd == "recall":
        hits = hits[: int(opts.get("--limit", 10))]
        out({"results": [public(r) for r in hits], "count": len(hits), **extra}, 0 if hits else 2)
    text = "\n".join(f"[{r['id']}] {r['statement']}\n  Scope: {r['scope']}" for r in hits)
    protocol = "" if "--no-with-default-protocol" in opts else "## Learning Protocol"
    out({"directives": protocol, "constraints": text, "consider": "", "count": len(hits), **extra})


main()
