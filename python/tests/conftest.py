from __future__ import annotations

from collections.abc import Iterator

import pytest

import querybudget.runtime as runtime

pytest_plugins = ["pytester"]


@pytest.fixture(autouse=True)
def _fresh_runtime(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Every test starts with a fresh runtime and no capture environment."""
    for name in ("QUERYBUDGET_CAPTURE", "QUERYBUDGET_DIR", "QUERYBUDGET_RUN_ID"):
        monkeypatch.delenv(name, raising=False)
    saved = runtime._state
    runtime.reset_runtime()
    runtime.configure(runtime.Settings())
    yield
    runtime._state = saved
