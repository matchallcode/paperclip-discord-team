"""Unit tests for check_report.format_checks."""

import unittest
from types import MappingProxyType
from typing import Any, Sequence, Tuple

from check_report import format_checks


class TestFormatChecks(unittest.TestCase):
    def _assert_invalid_cases(
        self, cases: Sequence[Tuple[str, Any]]
    ) -> None:
        for label, payload in cases:
            with self.subTest(case=label):
                with self.assertRaises(ValueError):
                    format_checks(payload)

    def test_valid_two_passed_one_failed(self) -> None:
        summary = {"passed": 2, "failed": 1, "total": 3}
        self.assertEqual(format_checks(summary), "PASS=2 FAIL=1 TOTAL=3")

    def test_valid_empty_summary(self) -> None:
        summary = {"passed": 0, "failed": 0, "total": 0}
        self.assertEqual(format_checks(summary), "PASS=0 FAIL=0 TOTAL=0")

    def test_valid_all_passed(self) -> None:
        summary = {"passed": 2, "failed": 0, "total": 2}
        self.assertEqual(format_checks(summary), "PASS=2 FAIL=0 TOTAL=2")

    def test_valid_all_failed(self) -> None:
        summary = {"passed": 0, "failed": 2, "total": 2}
        self.assertEqual(format_checks(summary), "PASS=0 FAIL=2 TOTAL=2")

    def test_valid_varying_counts_and_key_order(self) -> None:
        summary = {"total": 15, "failed": 4, "passed": 11}
        self.assertEqual(format_checks(summary), "PASS=11 FAIL=4 TOTAL=15")

    def test_invalid_non_dict_raises_value_error(self) -> None:
        cases = (
            ("none", None),
            ("list", ["PASS", "FAIL"]),
            ("list_of_pairs", [("passed", 2), ("failed", 1), ("total", 3)]),
            ("tuple", (2, 1, 3)),
            ("string", "PASS=2 FAIL=1 TOTAL=3"),
            ("int", 3),
            ("bool", True),
            (
                "mapping_proxy",
                MappingProxyType({"passed": 2, "failed": 1, "total": 3}),
            ),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_missing_keys_raises_value_error(self) -> None:
        cases = (
            ("empty_dict", {}),
            ("missing_total", {"passed": 2, "failed": 1}),
            ("missing_failed", {"passed": 2, "total": 2}),
            ("missing_passed", {"failed": 1, "total": 1}),
            ("wrong_key_case", {"PASSED": 2, "FAILED": 1, "TOTAL": 3}),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_extra_keys_raises_value_error(self) -> None:
        cases = (
            (
                "extra_skipped_key",
                {"passed": 2, "failed": 1, "total": 3, "skipped": 0},
            ),
            (
                "extra_unknown_key",
                {"passed": 0, "failed": 0, "total": 0, "extra": 0},
            ),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_negative_ints_raises_value_error(self) -> None:
        cases = (
            ("negative_passed", {"passed": -1, "failed": 1, "total": 0}),
            ("negative_failed", {"passed": 1, "failed": -1, "total": 0}),
            ("negative_total", {"passed": 0, "failed": 0, "total": -1}),
            (
                "all_negative_consistent_sum",
                {"passed": -1, "failed": -1, "total": -2},
            ),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_floats_raises_value_error(self) -> None:
        cases = (
            ("float_passed", {"passed": 2.0, "failed": 1, "total": 3}),
            ("float_failed", {"passed": 2, "failed": 1.0, "total": 3}),
            ("float_total", {"passed": 2, "failed": 1, "total": 3.0}),
            (
                "fractional_values",
                {"passed": 1.5, "failed": 1.5, "total": 3.0},
            ),
            ("nan_value", {"passed": float("nan"), "failed": 0, "total": 0}),
            ("inf_value", {"passed": float("inf"), "failed": 0, "total": 0}),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_booleans_raises_value_error(self) -> None:
        cases = (
            ("bool_passed_true", {"passed": True, "failed": 0, "total": 1}),
            ("bool_failed_false", {"passed": 0, "failed": False, "total": 0}),
            ("bool_total_true", {"passed": 1, "failed": 0, "total": True}),
            (
                "all_booleans_false",
                {"passed": False, "failed": False, "total": False},
            ),
            (
                "bool_passed_and_failed_true",
                {"passed": True, "failed": True, "total": 2},
            ),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_strings_raises_value_error(self) -> None:
        cases = (
            ("string_passed", {"passed": "2", "failed": 1, "total": 3}),
            ("string_failed", {"passed": 2, "failed": "1", "total": 3}),
            ("string_total", {"passed": 2, "failed": 1, "total": "3"}),
            ("all_strings", {"passed": "0", "failed": "0", "total": "0"}),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_other_non_int_values_raises_value_error(self) -> None:
        cases = (
            ("none_passed", {"passed": None, "failed": 0, "total": 0}),
            ("none_failed", {"passed": 0, "failed": None, "total": 0}),
            ("none_total", {"passed": 0, "failed": 0, "total": None}),
            ("list_value", {"passed": [1], "failed": 0, "total": 1}),
        )
        self._assert_invalid_cases(cases)

    def test_invalid_sum_mismatch_raises_value_error(self) -> None:
        cases = (
            ("total_too_large", {"passed": 2, "failed": 1, "total": 4}),
            ("total_too_small", {"passed": 2, "failed": 1, "total": 2}),
            (
                "zero_parts_nonzero_total",
                {"passed": 0, "failed": 0, "total": 1},
            ),
            (
                "nonzero_parts_zero_total",
                {"passed": 1, "failed": 1, "total": 0},
            ),
        )
        self._assert_invalid_cases(cases)


if __name__ == "__main__":
    unittest.main()
