"""Formatting helpers for exploration summary counts."""

from typing import Any

_REQUIRED_KEYS = frozenset({"sources", "tests", "total"})


def _validate_count(field_name: str, value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field_name} must be a non-negative integer")
    return value


def format_exploration(data: dict) -> str:
    if not isinstance(data, dict):
        raise ValueError("data must be a dict")
    if data.keys() != _REQUIRED_KEYS:
        raise ValueError(
            "data must contain exactly the keys 'sources', 'tests', and 'total'"
        )

    sources = _validate_count("sources", data["sources"])
    tests = _validate_count("tests", data["tests"])
    total = _validate_count("total", data["total"])

    if total != sources + tests:
        raise ValueError("total must equal sources + tests")

    return f"SOURCES={sources} TESTS={tests} TOTAL={total}"
