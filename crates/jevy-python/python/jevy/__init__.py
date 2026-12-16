"""jevy: statically checked decision flows. The model reads; your code decides.

    import jevy
    report = jevy.check(source)                      # {"ok", "diagnostics", "analysis"}
    output, trace = jevy.run(source, {"alert": "..."}, adapter=my_provider, model="typesafe/jev-1.14")

An adapter is a callable ``judge(request) -> response`` or an object with ``judge`` and an
optional ``escalate`` method. It does the HTTP; jevy-core normalizes, routes, and traces.
"""
from __future__ import annotations

import json
from typing import Any, Callable, Dict, Optional, Tuple

from . import _jevy

__all__ = ["FlowError", "check", "parse", "normalize", "run", "MISSING", "__version__"]
__version__: str = _jevy.__version__
Json = Dict[str, Any]
MISSING = object()


class FlowError(Exception):
    """A run stopped without output. ``kind`` is compile, input, execution, or protocol."""

    def __init__(self, error: Json) -> None:
        super().__init__(error.get("message", "jevy run failed"))
        self.kind: Optional[str] = error.get("kind")
        self.error = error


def _call(fn: Callable[..., str], *args: Optional[str]) -> Json:
    result = json.loads(fn(*args))
    if isinstance(result, dict) and result.get("error", {}).get("kind") == "argument":
        raise ValueError(result["error"]["message"])
    return result


def _dump(value: Any) -> Optional[str]:
    return None if value is None else json.dumps(value)


def check(source: str, policy: Optional[Json] = None) -> Json:
    return _call(_jevy.check_json, source, _dump(policy))


def parse(source: str) -> Json:
    return _call(_jevy.parse_json, source)


def normalize(raw: Any, question: Json) -> Json:
    """Use MISSING for an omitted answer. None is an explicit JSON null."""
    return _call(_jevy.normalize_json, None if raw is MISSING else json.dumps(raw), json.dumps(question))


def run(source: str, input: Json, adapter: Any, **options: Any) -> Tuple[Any, Json]:
    """Run a flow to completion. Options: model, escalation_model, provider, session_id, include_state, policy."""
    camel = {k.split("_")[0] + "".join(w.title() for w in k.split("_")[1:]): v for k, v in options.items()}
    handlers = {"need_judgment": getattr(adapter, "judge", adapter), "need_escalation": getattr(adapter, "escalate", None)}
    envelope = _call(_jevy.start_session_json, source, json.dumps(input), json.dumps(camel))
    while True:
        step = envelope["step"]
        if step["status"] == "done":
            return step["output"], step["trace"]
        if step["status"] == "failed":
            raise FlowError(step["error"])
        handler = handlers[step["status"]]
        try:
            response = handler(step["request"]) if handler else {"error": "unsupported"}
        except Exception as error:  # Any adapter failure takes the flow's failure branch.
            response = {"error": getattr(error, "code", "network")}
        envelope = _call(_jevy.step_session_json, json.dumps(envelope["session"]), json.dumps(response))
