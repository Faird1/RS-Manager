#!/usr/bin/env python3
"""CLI entrypoint for RS Manager's Opaque-Box 4-Tier E2E Security Verification Suite.

Works identically via:
    python3 tests/security_e2e/run_e2e.py [OPTIONS]
    python3 -m tests.security_e2e.run_e2e [OPTIONS]
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

# Normalize package import path so direct script execution and `-m` share one module registry.
_THIS_FILE = Path(__file__).resolve()
_REPO_ROOT = _THIS_FILE.parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from tests.security_e2e.framework import (  # noqa: E402
    VALID_FEATURES,
    VALID_TIERS,
    filter_tests,
    format_list_table,
    get_registered_tests,
    run_suite,
    write_json_report_atomic,
)


def _load_all_test_modules() -> None:
    """Import all 11 test modules explicitly in deterministic order."""
    import tests.security_e2e.tests_f1_preview  # noqa: F401
    import tests.security_e2e.tests_f2_wifi_share  # noqa: F401
    import tests.security_e2e.tests_f3_secrets_keys  # noqa: F401
    import tests.security_e2e.tests_f4_shell_priv  # noqa: F401
    import tests.security_e2e.tests_f5_parsers_vfs  # noqa: F401
    import tests.security_e2e.tests_f6_network  # noqa: F401
    import tests.security_e2e.tests_f7_ui_tauri  # noqa: F401
    import tests.security_e2e.tests_f8_android  # noqa: F401
    import tests.security_e2e.tests_f9_cicd_hygiene  # noqa: F401
    import tests.security_e2e.tests_tier3_pairwise  # noqa: F401
    import tests.security_e2e.tests_tier4_scenarios  # noqa: F401


def _resolve_preview_bin(explicit: str | None, repo_root: Path) -> Path | None:
    if explicit:
        return Path(explicit).resolve()
    env_bin = os.environ.get("RS_PREVIEW_BIN")
    if env_bin:
        return Path(env_bin).resolve()
    for candidate in (
        repo_root / "target" / "debug" / "rs-preview",
        repo_root / "target" / "release" / "rs-preview",
    ):
        if candidate.is_file():
            return candidate
    return repo_root / "target" / "debug" / "rs-preview"


def _parse_tiers(raw_list: list[str] | None) -> set[int] | None:
    if not raw_list:
        return None
    out: set[int] = set()
    for item in raw_list:
        for part in item.split(","):
            part = part.strip()
            if not part:
                continue
            if not part.isdigit() or int(part) not in VALID_TIERS:
                raise ValueError(f"Invalid --tier value {part!r}; expected 1, 2, 3, or 4")
            out.add(int(part))
    return out or None


def _parse_features(raw_list: list[str] | None) -> set[str] | None:
    if not raw_list:
        return None
    out: set[str] = set()
    for item in raw_list:
        for part in item.split(","):
            tok = part.strip().upper()
            if not tok:
                continue
            if tok not in VALID_FEATURES:
                raise ValueError(f"Invalid --feature value {part!r}; expected one of {sorted(VALID_FEATURES)}")
            out.add(tok)
    return out or None


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="run_e2e.py",
        description="RS Manager Opaque-Box 4-Tier E2E Security Verification Suite (Pure Python 3 Stdlib)",
    )
    parser.add_argument(
        "--tier",
        action="append",
        help="Filter by tier: 1|2|3|4 (repeatable or comma-separated)",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Run all Tiers 1-4 across all features F1-F9 (default when no filter given)",
    )
    parser.add_argument(
        "--feature",
        action="append",
        help="Filter by feature area: F1..F9, T3, T4 (repeatable or comma-separated, case-insensitive)",
    )
    parser.add_argument(
        "--test",
        action="append",
        help="Filter by test ID substring/prefix (repeatable)",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="Deterministically list matching tests with counts by tier and feature area, then exit 0",
    )
    parser.add_argument(
        "--json-out",
        help="Atomically write structured JSON report (schema_version 1.0) to this path",
    )
    parser.add_argument(
        "--preview-bin",
        help="Path to rs-preview executable (default: $RS_PREVIEW_BIN -> target/debug/rs-preview -> target/release/rs-preview)",
    )
    parser.add_argument(
        "--build",
        action="store_true",
        help="Opt-in ONLY: run `cargo build -p rs-preview` before executing live tests",
    )
    parser.add_argument(
        "--ui-dist",
        help="Path to ui/dist directory (default: <repo>/ui/dist)",
    )
    parser.add_argument(
        "--static-only",
        action="store_true",
        help="Execute only requires_preview=False tests (static, Node bridge, and Android dry-run checks)",
    )
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="Stop immediately on first FAIL or ERROR",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=5.0,
        help="Base HTTP/socket timeout in seconds (default: 5.0)",
    )
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Print detailed failure diagnostics and stderr excerpts",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    try:
        tiers = _parse_tiers(args.tier)
        features = _parse_features(args.feature)
    except ValueError as exc:
        print(f"Argument error: {exc}", file=sys.stderr)
        return 2

    if args.all:
        tiers = None
        features = None

    _load_all_test_modules()
    all_tests = get_registered_tests()
    selected = filter_tests(
        all_tests,
        tiers=tiers,
        features=features,
        test_substrings=args.test,
        static_only=args.static_only,
    )

    if args.list:
        print(format_list_table(selected))
        return 0

    if not selected:
        print("No tests matched the provided filters.", file=sys.stderr)
        return 2

    needs_preview = any(tc.requires_preview for tc in selected)
    if args.build and needs_preview:
        print("==> Opt-in --build requested: running `cargo build -p rs-preview`...")
        proc = subprocess.run(
            ["cargo", "build", "-p", "rs-preview"],
            cwd=str(_REPO_ROOT),
        )
        if proc.returncode != 0:
            print(f"cargo build -p rs-preview failed with exit code {proc.returncode}", file=sys.stderr)
            return 2

    preview_bin = _resolve_preview_bin(args.preview_bin, _REPO_ROOT) if needs_preview else None
    ui_dist = Path(args.ui_dist).resolve() if args.ui_dist else (_REPO_ROOT / "ui" / "dist")

    filters_meta = {
        "tiers": sorted(tiers) if tiers else [1, 2, 3, 4],
        "features": sorted(features) if features else [],
        "tests": list(args.test or []),
        "static_only": bool(args.static_only),
    }

    report, exit_code = run_suite(
        selected,
        repo_root=_REPO_ROOT,
        preview_bin=preview_bin,
        ui_dist=ui_dist,
        default_timeout=args.timeout,
        fail_fast=args.fail_fast,
        verbose=args.verbose,
        filters_meta=filters_meta,
    )

    summary = report["summary"]
    print(
        f"\nSummary: total={summary['total']} passed={summary['passed']} "
        f"failed={summary['failed']} errors={summary['errors']} "
        f"duration={summary['duration_ms']:.1f}ms (exit={exit_code})"
    )

    if args.json_out:
        out_path = Path(args.json_out).resolve()
        write_json_report_atomic(out_path, report)
        print(f"JSON report written atomically to: {out_path}")

    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
