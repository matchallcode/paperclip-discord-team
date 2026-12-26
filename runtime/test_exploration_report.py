"""Unit tests for exploration_report.format_exploration."""

from decimal import Decimal
import types
from typing import Any, Iterable, Tuple
import unittest

from exploration_report import format_exploration


class TestFormatExploration(unittest.TestCase):
    def _assert_invalid_cases(self, cases: Iterable[Tuple[str, Any]]) -> None:
        for label, payload in cases:
            with self.subTest(case=label, payload=payload):
                with self.assertRaises(ValueError):
                    format_exploration(payload)

    def test_valid_empty_counts(self) -> None:
        result = format_exploration({"sources": 0, "tests": 0, "total": 0})
        self.assertEqual(result, "SOURCES=0 TESTS=0 TOTAL=0")

    def test_valid_repeated_sources_only(self) -> None:
        self.assertEqual(
            format_exploration({"sources": 1, "tests": 0, "total": 1}),
            "SOURCES=1 TESTS=0 TOTAL=1",
        )
        self.assertEqual(
            format_exploration({"sources": 3, "tests": 0, "total": 3}),
            "SOURCES=3 TESTS=0 TOTAL=3",
        )

    def test_valid_repeated_tests_only(self) -> None:
        self.assertEqual(
            format_exploration({"sources": 0, "tests": 1, "total": 1}),
            "SOURCES=0 TESTS=1 TOTAL=1",
        )
        self.assertEqual(
            format_exploration({"sources": 0, "tests": 4, "total": 4}),
            "SOURCES=0 TESTS=4 TOTAL=4",
        )

    def test_valid_mixed_two_sources_one_test(self) -> None:
        payload = {"sources": 2, "tests": 1, "total": 3}
        result = format_exploration(payload)
        self.assertEqual(result, "SOURCES=2 TESTS=1 TOTAL=3")
        self.assertEqual(payload, {"sources": 2, "tests": 1, "total": 3})

    def test_valid_mixed_varying_counts_and_key_order(self) -> None:
        cases = [
            (
                "reordered_keys",
                {"total": 3, "tests": 1, "sources": 2},
                "SOURCES=2 TESTS=1 TOTAL=3",
            ),
            (
                "mixed_counts",
                {"tests": 5, "total": 12, "sources": 7},
                "SOURCES=7 TESTS=5 TOTAL=12",
            ),
            (
                "large_counts",
                {"sources": 100000, "tests": 250000, "total": 350000},
                "SOURCES=100000 TESTS=250000 TOTAL=350000",
            ),
        ]
        for label, payload, expected in cases:
            with self.subTest(case=label):
                self.assertEqual(format_exploration(payload), expected)

    def test_invalid_non_dict_inputs(self) -> None:
        self._assert_invalid_cases(
            [
                ("none", None),
                ("list_of_counts", [2, 1, 3]),
                ("tuple_of_counts", (2, 1, 3)),
                ("set_of_keys", {"sources", "tests", "total"}),
                ("string", "SOURCES=2 TESTS=1 TOTAL=3"),
                ("integer", 3),
                ("boolean", True),
                (
                    "mapping_proxy",
                    types.MappingProxyType({"sources": 2, "tests": 1, "total": 3}),
                ),
                (
                    "simple_namespace",
                    types.SimpleNamespace(sources=2, tests=1, total=3),
                ),
            ]
        )

    def test_invalid_missing_keys(self) -> None:
        self._assert_invalid_cases(
            [
                ("empty_dict", {}),
                ("missing_total", {"sources": 2, "tests": 1}),
                ("missing_tests", {"sources": 2, "total": 2}),
                ("missing_sources", {"tests": 1, "total": 1}),
                ("only_sources", {"sources": 0}),
            ]
        )

    def test_invalid_extra_keys(self) -> None:
        self._assert_invalid_cases(
            [
                ("extra_zero_field", {"sources": 2, "tests": 1, "total": 3, "extra": 0}),
                ("extra_empty_counts", {"sources": 0, "tests": 0, "total": 0, "other": 0}),
                ("extra_none_field", {"sources": 1, "tests": 1, "total": 2, "meta": None}),
            ]
        )

    def test_invalid_wrong_key_names(self) -> None:
        self._assert_invalid_cases(
            [
                ("capitalized_sources", {"Sources": 2, "tests": 1, "total": 3}),
                ("capitalized_tests", {"sources": 2, "Tests": 1, "total": 3}),
                ("capitalized_total", {"sources": 2, "tests": 1, "Total": 3}),
                ("singular_keys", {"source": 2, "test": 1, "total": 3}),
                ("trailing_space_key", {"sources ": 2, "tests": 1, "total": 3}),
                ("non_string_keys", {1: 2, 2: 1, 3: 3}),
            ]
        )

    def test_invalid_boolean_values(self) -> None:
        self._assert_invalid_cases(
            [
                ("sources_true", {"sources": True, "tests": 0, "total": 1}),
                ("sources_false", {"sources": False, "tests": 0, "total": 0}),
                ("tests_true", {"sources": 0, "tests": True, "total": 1}),
                ("tests_false", {"sources": 0, "tests": False, "total": 0}),
                ("total_true", {"sources": 1, "tests": 0, "total": True}),
                ("total_false", {"sources": 0, "tests": 0, "total": False}),
                ("all_booleans", {"sources": True, "tests": False, "total": True}),
            ]
        )

    def test_invalid_negative_values(self) -> None:
        self._assert_invalid_cases(
            [
                ("negative_sources_sum_matches", {"sources": -1, "tests": 2, "total": 1}),
                ("negative_tests_sum_matches", {"sources": 2, "tests": -1, "total": 1}),
                ("negative_sources_and_total", {"sources": -1, "tests": 0, "total": -1}),
                ("negative_tests_and_total", {"sources": 0, "tests": -1, "total": -1}),
                ("negative_total_only", {"sources": 0, "tests": 0, "total": -1}),
                ("all_negative", {"sources": -2, "tests": -1, "total": -3}),
            ]
        )

    def test_invalid_non_integer_values(self) -> None:
        self._assert_invalid_cases(
            [
                ("float_sources_whole", {"sources": 2.0, "tests": 1, "total": 3}),
                ("float_tests_whole", {"sources": 2, "tests": 1.0, "total": 3}),
                ("float_total_whole", {"sources": 2, "tests": 1, "total": 3.0}),
                ("float_fractional", {"sources": 1.5, "tests": 0.5, "total": 2}),
                ("float_nan", {"sources": float("nan"), "tests": 0, "total": 0}),
                ("float_inf", {"sources": float("inf"), "tests": 0, "total": 0}),
                ("string_sources", {"sources": "2", "tests": 1, "total": 3}),
                ("string_tests", {"sources": 2, "tests": "1", "total": 3}),
                ("string_total", {"sources": 2, "tests": 1, "total": "3"}),
                ("none_sources", {"sources": None, "tests": 1, "total": 1}),
                ("none_tests", {"sources": 2, "tests": None, "total": 2}),
                ("none_total", {"sources": 2, "tests": 1, "total": None}),
                ("decimal_value", {"sources": Decimal("2"), "tests": 1, "total": 3}),
                ("list_value", {"sources": [2], "tests": 1, "total": 3}),
                ("complex_value", {"sources": 2 + 0j, "tests": 1, "total": 3}),
            ]
        )

    def test_invalid_total_mismatch(self) -> None:
        self._assert_invalid_cases(
            [
                ("total_too_small", {"sources": 2, "tests": 1, "total": 2}),
                ("total_too_large", {"sources": 2, "tests": 1, "total": 4}),
                ("nonzero_total_for_empty", {"sources": 0, "tests": 0, "total": 1}),
                ("zero_total_for_sources", {"sources": 1, "tests": 0, "total": 0}),
                ("zero_total_for_tests", {"sources": 0, "tests": 1, "total": 0}),
                ("off_by_one", {"sources": 3, "tests": 4, "total": 8}),
            ]
        )


if __name__ == "__main__":
    unittest.main()
