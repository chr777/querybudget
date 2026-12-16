"""Configuration shared with the Node.js tools: ``querybudget.config.json``.

Python reads the JSON file only (``.ts``/``.mjs`` configs are Node.js-only).
The runtime uses the ``capture`` and ``nPlusOne`` sections; the full file is
validated by the Node.js CLI and the GitHub Action.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from .analysis.nplusone import DEFAULT_N_PLUS_ONE

CONFIG_FILE = "querybudget.config.json"
_NODE_ONLY = (
    "querybudget.config.ts",
    "querybudget.config.mts",
    "querybudget.config.js",
    "querybudget.config.mjs",
    "querybudget.config.cjs",
)


class ConfigError(ValueError):
    """The configuration file is invalid."""


@dataclass
class CaptureSettings:
    enabled: bool = False
    directory: str = ".querybudget"
    sql: Literal["normalized", "raw"] = "normalized"
    params: Literal["none", "types", "hashed"] = "hashed"
    stack_traces: Literal["never", "repeated", "always"] = "repeated"
    max_queries_per_scope: int = 10_000
    error_messages: bool = False


@dataclass
class Settings:
    capture: CaptureSettings = field(default_factory=CaptureSettings)
    n_plus_one: dict[str, Any] = field(default_factory=lambda: dict(DEFAULT_N_PLUS_ONE))
    path: str | None = None


def find_config_file(start: str | os.PathLike[str] | None = None) -> Path | None:
    """Walk up from ``start`` (default: cwd) to the repository root looking for the config."""
    current = Path(start or os.getcwd()).resolve()
    while True:
        candidate = current / CONFIG_FILE
        if candidate.is_file():
            return candidate
        if any((current / name).is_file() for name in _NODE_ONLY):
            return None
        if (current / ".git").exists() or current.parent == current:
            return None
        current = current.parent


def _choice(section: dict[str, Any], key: str, allowed: tuple[str, ...], default: str, where: str) -> Any:
    value = section.get(key, default)
    if value not in allowed:
        raise ConfigError(f"{where}.{key}: expected one of {', '.join(allowed)}")
    return value


def _bool(section: dict[str, Any], key: str, default: bool, where: str) -> bool:
    value = section.get(key, default)
    if not isinstance(value, bool):
        raise ConfigError(f"{where}.{key}: expected true or false")
    return value


def _number(section: dict[str, Any], key: str, default: float, where: str, minimum: float) -> Any:
    value = section.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < minimum:
        raise ConfigError(f"{where}.{key}: expected a number >= {minimum}")
    return value


def parse_settings(raw: Any, path: str | None = None) -> Settings:
    if not isinstance(raw, dict):
        raise ConfigError("the configuration must be a JSON object")
    capture = raw.get("capture", {})
    n1 = raw.get("nPlusOne", {})
    if not isinstance(capture, dict) or not isinstance(n1, dict):
        raise ConfigError("capture and nPlusOne must be objects")
    settings = Settings(path=path)
    settings.capture = CaptureSettings(
        enabled=_bool(capture, "enabled", False, "capture"),
        directory=str(capture.get("directory", ".querybudget")),
        sql=_choice(capture, "sql", ("normalized", "raw"), "normalized", "capture"),
        params=_choice(capture, "params", ("none", "types", "hashed"), "hashed", "capture"),
        stack_traces=_choice(capture, "stackTraces", ("never", "repeated", "always"), "repeated", "capture"),
        max_queries_per_scope=int(_number(capture, "maxQueriesPerScope", 10_000, "capture", 1)),
        error_messages=_bool(capture, "errorMessages", False, "capture"),
    )
    ignore = n1.get("ignore", [])
    if not isinstance(ignore, list) or not all(isinstance(r, dict) for r in ignore):
        raise ConfigError("nPlusOne.ignore: expected a list of rules")
    settings.n_plus_one = {
        "enabled": _bool(n1, "enabled", True, "nPlusOne"),
        "threshold": int(_number(n1, "threshold", 5, "nPlusOne", 2)),
        "includeWrites": _bool(n1, "includeWrites", True, "nPlusOne"),
        "pollingMinIntervalMs": _number(n1, "pollingMinIntervalMs", 50, "nPlusOne", 0),
        "ignore": ignore,
    }
    return settings


def load_settings(path: str | os.PathLike[str] | None = None) -> Settings:
    """Load ``querybudget.config.json`` (found from the cwd when ``path`` is None), or defaults."""
    file = Path(path) if path is not None else find_config_file()
    if file is None:
        return Settings()
    try:
        raw = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ConfigError(f"config file not found: {file}") from None
    except json.JSONDecodeError:
        raise ConfigError(f"config file is not valid JSON: {file}") from None
    try:
        return parse_settings(raw, str(file))
    except ConfigError as error:
        raise ConfigError(f"invalid QueryBudget configuration in {file}: {error}") from None
