"""Formatting helpers for check summary reports."""

from typing import Any

__all__ = ["format_checks"]

_REQUIRED_KEYS = frozenset({"passed", "failed", "total"})


def _validate_count(field_name: str, value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field_name} must be a non-negative int")
    return value


def format_checks(summary: Any) -> str:
    """Format a validated check summary dictionary into a report string."""
    if not isinstance(summary, dict):
        raise ValueError("summary must be a dict")

    if set(summary.keys()) != _REQUIRED_KEYS:
        raise ValueError(
            "summary must contain exactly 'passed', 'failed', and 'total'"
        )

    passed = _validate_count("passed", summary["passed"])
    failed = _validate_count("failed", summary["failed"])
    total = _validate_count("total", summary["total"])

    if passed + failed != total:
        raise ValueError("total must equal passed + failed")

    return f"PASS={passed} FAIL={failed} TOTAL={total}"
