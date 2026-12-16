"""Plain-text rendering of findings (same layout as the Node.js reporter)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

_LABELS = {"critical": " CRITICAL ", "error": "ERROR", "warning": "WARNING", "info": "INFO"}


def format_finding(f: Mapping[str, Any]) -> str:
    scope = f.get("scope")
    label = ""
    if scope is not None:
        label = scope["name"] if scope.get("file") is None else f"{scope['file']} > {scope['name']}"
    lines = [f"{_LABELS[f['severity']]}  {f['title']}{'' if not label else '  ' + label}", f"  {f['message']}"]
    source = f.get("source")
    if source is not None:
        column = "" if source.get("column") is None else f":{source['column']}"
        lines.append(f"  at {source['file']}:{source['line']}{column}")
    sql = f.get("sql")
    if sql is not None and sql not in f["message"]:
        lines.append(f"  SQL: {sql}")
    if f.get("remediation") is not None:
        lines.append(f"  Fix: {f['remediation']}")
    facts = []
    if f.get("fingerprint") is not None:
        facts.append(f"fingerprint {f['fingerprint']}")
    if f.get("executions") is not None:
        facts.append(f"{f['executions']} executions")
    impact = f.get("impact") or {}
    if impact.get("avoidableQueries"):
        facts.append(f"{impact['avoidableQueries']} avoidable")
    if impact.get("totalDurationMs") is not None:
        facts.append(f"{impact['totalDurationMs']} ms")
    confidence = (f.get("data") or {}).get("confidence")
    if isinstance(confidence, str):
        facts.append(f"confidence {confidence}")
    if facts:
        lines.append("  " + " · ".join(facts))
    return "\n".join(lines)
