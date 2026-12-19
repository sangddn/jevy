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

__all__ = [
    "FlowError", "check", "parse", "normalize", "run", "start", "resume",
    "is_resume_compatible", "MISSING", "__version__",
]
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


def is_resume_compatible(old_source: str, new_source: str, policy: Optional[Json] = None) -> Json:
    return _call(_jevy.is_resume_compatible_json, old_source, new_source, _dump(policy))


def _drive(envelope: Json, adapter: Any, probe: Any = None) -> Json:
    probe_fn = getattr(probe, "probe", probe) if probe is not None else getattr(adapter, "probe", None)
    handlers = {
        "need_judgment": getattr(adapter, "judge", adapter),
        "need_escalation": getattr(adapter, "escalate", None),
        "need_probe": probe_fn,
    }
    while True:
        step = envelope["step"]
        if step["status"] in ("done", "suspended"):
            return step
        if step["status"] == "failed":
            raise FlowError(step["error"])
        handler = handlers[step["status"]]
        try:
            response = handler(step["request"]) if handler else {"error": "unsupported"}
        except Exception as error:  # Any adapter failure takes the flow's failure branch.
            response = {"error": getattr(error, "code", "network")}
        envelope = _call(_jevy.step_session_json, json.dumps(envelope["session"]), json.dumps(response))


def _camel_options(options: Dict[str, Any]) -> Json:
    return {k.split("_")[0] + "".join(w.title() for w in k.split("_")[1:]): v for k, v in options.items()}


def start(source: str, input: Json, adapter: Any, *, probe: Any = None, **options: Any) -> Json:
    """Start a flow that may complete or suspend at a ``wait`` node."""
    envelope = _call(_jevy.start_session_json, source, json.dumps(input), json.dumps(_camel_options(options)))
    return _drive(envelope, adapter, probe=probe)


def resume(source: str, checkpoint: Json, wakeup: Json, adapter: Any, *, probe: Any = None, **options: Any) -> Json:
    """Resume a suspended flow from a serialized checkpoint and wakeup input."""
    envelope = _call(
        _jevy.resume_session_json,
        source,
        json.dumps(checkpoint),
        json.dumps(wakeup),
        json.dumps(_camel_options(options)),
    )
    return _drive(envelope, adapter, probe=probe)


def run(source: str, input: Json, adapter: Any, *, probe: Any = None, **options: Any) -> Tuple[Any, Json]:
    """Run a flow to completion. Options: model, escalation_model, provider, session_id, include_state, policy."""
    step = start(source, input, adapter, probe=probe, **options)
    if step["status"] == "suspended":
        node_id = step["checkpoint"]["currentNode"]
        raise FlowError({
            "kind": "execution",
            "code": "suspended",
            "nodeId": node_id,
            "message": f'jevy stopped at "{node_id}" (suspended)',
        })
    return step["output"], step["trace"]
