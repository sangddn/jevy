"""Check the installed Python package against every shared fixture."""

import json
import math
from pathlib import Path

import jevy


def equal(a, b):
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(equal(v, b[k]) for k, v in a.items())
    if isinstance(a, list):
        return isinstance(b, list) and len(a) == len(b) and all(equal(x, y) for x, y in zip(a, b))
    if type(a) in (int, float):
        return type(b) in (int, float) and math.isclose(a, b, rel_tol=1e-12)
    return type(a) is type(b) and a == b


def evaluate(source, options, case):
    media = {}
    counts = {}

    def next_reply(node):
        entry = case["responses"][node]
        if isinstance(entry, list):
            idx = counts.get(node, 0)
            counts[node] = idx + 1
            return entry[min(idx, len(entry) - 1)]
        return entry

    class Adapter:
        def judge(self, request):
            node = request["nodeId"]
            if "media" in request:
                media[node] = request["media"]
            return next_reply(node)

        escalate = judge

        def probe(self, request):
            return next_reply(request["nodeId"])

    try:
        resumes = list(case.get("resumes", []))
        step = jevy.start(source, case["input"], Adapter(), **options)
        while step["status"] == "suspended" and resumes:
            wakeup = resumes.pop(0)
            step = jevy.resume(source, step["checkpoint"], wakeup, Adapter(), **options)
        if step["status"] == "suspended":
            cp = dict(step["checkpoint"])
            cp.pop("flowHash", None)
            result = {"status": "suspended", "checkpoint": cp, "trace": step["trace"]}
        else:
            result = {"output": step["output"], "trace": step["trace"]}
    except jevy.FlowError as error:
        result = {"error": error.error}
    if media:
        result["requestMedia"] = media
    return result


def check(path):
    fixture = json.loads(path.read_text(encoding="utf-8"))
    source = fixture.get("source")
    cases = fixture.get("cases", [fixture])
    for case in cases:
        expected = case["expected"]
        if path.parent.name == "check":
            actual = jevy.check(source, fixture.get("policy"))
        elif path.parent.name == "parse":
            actual = jevy.parse(source)["program"]
        elif path.parent.name == "normalize":
            actual = jevy.normalize(case.get("raw", jevy.MISSING), case["question"])
        else:
            options = {**fixture.get("options", {}), **case.get("options", {})}
            actual = evaluate(source, options, case)
            if "requestMedia" in case:
                expected = {**expected, "requestMedia": case["requestMedia"]}
        if not equal(actual, expected):
            raise AssertionError(f"{path.name} {case.get('name', '')}: {actual!r} != {expected!r}")
    return len(cases)


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    count = sum(check(path) for path in sorted(root.glob("*/*.json")))
    print(f"Python {jevy.__version__} passed {count} cases")
