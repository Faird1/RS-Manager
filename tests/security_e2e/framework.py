"""Core E2E test registry, TestContext, crash-resilient runner, CLI formatter, and atomic JSON reporter."""

from __future__ import annotations

import contextlib
import datetime
import json
import os
import platform
import subprocess
import tempfile
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator

from .http_raw import RawHttpResponse
from .preview_fixture import (
    PreviewError,
    PreviewFixture,
    ServerCrashError,
    ServerTimeoutError,
    rmtree_force,
)

VALID_TIERS = {1, 2, 3, 4}
VALID_FEATURES = {"F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "T3", "T4"}


class SecurityTestFailure(PreviewError):
    """Structured security assertion failure carrying diagnostic details."""


@dataclass(frozen=True)
class TestCase:
    test_id: str
    tier: int
    feature: str
    findings: tuple[str, ...]
    description: str
    requires_preview: bool
    fn: Callable[[TestContext], None]


@dataclass
class TestResult:
    test_id: str
    tier: int
    feature: str
    findings: list[str]
    description: str
    requires_preview: bool
    status: str  # PASS | FAIL | ERROR | SKIP
    duration_ms: float
    message: str = ""
    details: dict[str, Any] = field(default_factory=dict)
    server_restarted: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "test_id": self.test_id,
            "tier": self.tier,
            "feature": self.feature,
            "findings": self.findings,
            "description": self.description,
            "requires_preview": self.requires_preview,
            "status": self.status,
            "duration_ms": round(self.duration_ms, 2),
            "message": self.message,
            "details": self.details,
            "server_restarted": self.server_restarted,
        }


_REGISTRY: dict[str, TestCase] = {}


def register_test(
    *,
    test_id: str,
    tier: int,
    feature: str,
    findings: list[str],
    description: str,
    requires_preview: bool = True,
) -> Callable[[Callable[[TestContext], None]], Callable[[TestContext], None]]:
    """Register an opaque-box E2E security test with strict metadata validation."""
    if not isinstance(test_id, str) or not test_id.strip():
        raise ValueError("test_id must be a non-empty string")
    if tier not in VALID_TIERS:
        raise ValueError(f"Invalid tier {tier!r} for {test_id}; expected one of {sorted(VALID_TIERS)}")
    norm_feature = feature.strip().upper()
    if norm_feature not in VALID_FEATURES:
        raise ValueError(f"Invalid feature {feature!r} for {test_id}; expected one of {sorted(VALID_FEATURES)}")
    if not findings or not all(isinstance(f, str) and f.strip() for f in findings):
        raise ValueError(f"findings must be a non-empty list of strings for {test_id}")
    if not isinstance(description, str) or not description.strip():
        raise ValueError(f"description must be a non-empty string for {test_id}")
    if not isinstance(requires_preview, bool):
        raise ValueError(f"requires_preview must be a bool for {test_id}")

    def decorator(fn: Callable[[TestContext], None]) -> Callable[[TestContext], None]:
        if test_id in _REGISTRY:
            raise ValueError(f"Duplicate test_id registered: {test_id}")
        _REGISTRY[test_id] = TestCase(
            test_id=test_id,
            tier=tier,
            feature=norm_feature,
            findings=tuple(f.strip() for f in findings),
            description=description.strip(),
            requires_preview=requires_preview,
            fn=fn,
        )
        return fn

    return decorator


def get_registered_tests() -> list[TestCase]:
    """Return all registered tests in deterministic (tier, feature, test_id) order."""
    return sorted(
        _REGISTRY.values(),
        key=lambda tc: (tc.tier, tc.feature, tc.test_id),
    )


def fail_test(message: str, details: dict[str, Any] | None = None) -> None:
    raise SecurityTestFailure(message, details=details)


def require(condition: bool, message: str, details: dict[str, Any] | None = None) -> None:
    if not condition:
        raise SecurityTestFailure(message, details=details)


class TestContext:
    """Execution context supplied to each registered test."""

    def __init__(
        self,
        *,
        repo_root: Path,
        preview: PreviewFixture | None,
        preview_bin: Path | None,
        ui_dist: Path,
        case_dir: Path,
        default_timeout: float = 5.0,
        verbose: bool = False,
    ) -> None:
        self.repo_root = repo_root
        self.preview = preview
        self.preview_bin = preview_bin
        self.ui_dist = ui_dist
        self.case_dir = case_dir
        self.default_timeout = default_timeout
        self.verbose = verbose

    def require_preview(self) -> PreviewFixture:
        if self.preview is None:
            raise RuntimeError("Live rs-preview fixture is not available for this test")
        return self.preview

    @contextlib.contextmanager
    def spawn_custom_preview(
        self,
        env_overrides: dict[str, str | None] | None = None,
        *,
        unset_env: list[str] | None = None,
        ui_dist: Path | None = None,
        umask: int | None = None,
        cwd_override: Path | None = None,
        expect_startup_failure: bool = False,
        startup_timeout: float = 5.0,
        set_default_host: bool = True,
    ) -> Iterator[PreviewFixture]:
        if self.preview_bin is None or not self.preview_bin.is_file():
            raise FileNotFoundError(f"rs-preview binary not found: {self.preview_bin}")
        fixture = PreviewFixture(
            self.preview_bin,
            ui_dist=ui_dist,
            env_overrides=env_overrides,
            unset_env=unset_env,
            umask=umask,
            cwd_override=cwd_override,
            expect_startup_failure=expect_startup_failure,
            startup_timeout=startup_timeout,
            set_default_host=set_default_host,
        )
        try:
            fixture.start()
            yield fixture
        finally:
            fixture.stop(remove_dirs=True)

    def assert_parser_rejected_safely(
        self,
        endpoint: str,
        payload: dict[str, Any],
        *,
        timeout: float = 3.0,
        allow_200_pred: Callable[[RawHttpResponse], bool] | None = None,
        allowed_4xx: set[int] | None = None,
        label: str = "",
    ) -> RawHttpResponse:
        """Send an untrusted parser/VFS payload and assert bounded, crash-free rejection."""
        preview = self.require_preview()
        pid_before = preview.pid
        tag = f"[{label}] " if label else ""

        resp = preview.api_post(endpoint, payload, timeout=timeout)
        body_text = resp.text()
        body_lower = body_text.lower()

        if resp.status_code == 500 or "panicked" in body_lower or "background task failed" in body_lower:
            raise SecurityTestFailure(
                f"{tag}POST /api/{endpoint} returned HTTP {resp.status_code} (server panic/500)",
                details={
                    "endpoint": endpoint,
                    "status": resp.status_code,
                    "body": body_text[:500],
                    "stderr_tail": preview.stderr_tail(),
                },
            )

        if preview.pid != pid_before or (preview.proc is not None and preview.proc.poll() is not None):
            raise ServerCrashError(
                f"{tag}rs-preview process died after POST /api/{endpoint}",
                details={"pid_before": pid_before, "pid_after": preview.pid, "stderr_tail": preview.stderr_tail()},
            )

        if resp.status_code == 200:
            if allow_200_pred is None or not allow_200_pred(resp):
                raise SecurityTestFailure(
                    f"{tag}POST /api/{endpoint} unexpectedly succeeded with HTTP 200",
                    details={"endpoint": endpoint, "body_preview": body_text[:400]},
                )
        else:
            valid_codes = allowed_4xx if allowed_4xx is not None else set(range(400, 500))
            if resp.status_code not in valid_codes:
                raise SecurityTestFailure(
                    f"{tag}POST /api/{endpoint} returned unexpected status {resp.status_code}",
                    details={"endpoint": endpoint, "status": resp.status_code, "body": body_text[:400]},
                )

        # Follow-up health probe confirming same PID and responsive server
        health = preview.api_post("get_bookmarks", {}, timeout=2.5)
        if health.status_code != 200 or preview.pid != pid_before:
            raise ServerCrashError(
                f"{tag}rs-preview unhealthy after POST /api/{endpoint} (health={health.status_code})",
                details={"pid_before": pid_before, "pid_after": preview.pid},
            )
        return resp


def filter_tests(
    tests: list[TestCase],
    *,
    tiers: set[int] | None = None,
    features: set[str] | None = None,
    test_substrings: list[str] | None = None,
    static_only: bool = False,
) -> list[TestCase]:
    selected: list[TestCase] = []
    norm_features = {f.strip().upper() for f in features} if features else None
    subs = [s.strip().upper() for s in test_substrings if s.strip()] if test_substrings else None

    for tc in tests:
        if static_only and tc.requires_preview:
            continue
        if tiers and tc.tier not in tiers:
            continue
        if norm_features and tc.feature not in norm_features:
            continue
        if subs and not any(sub in tc.test_id.upper() for sub in subs):
            continue
        selected.append(tc)
    return selected


def format_list_table(tests: list[TestCase]) -> str:
    """Render deterministic summary table for --list output."""
    lines: list[str] = []
    lines.append(f"{'TEST_ID':<12} {'T':<2} {'FEAT':<4} {'LIVE':<4} {'FINDINGS':<26} DESCRIPTION")
    lines.append("-" * 110)

    by_tier: dict[int, int] = {1: 0, 2: 0, 3: 0, 4: 0}
    by_feature: dict[str, int] = {}
    all_findings: set[str] = set()

    for tc in tests:
        by_tier[tc.tier] = by_tier.get(tc.tier, 0) + 1
        by_feature[tc.feature] = by_feature.get(tc.feature, 0) + 1
        all_findings.update(tc.findings)
        fstr = ",".join(tc.findings)
        if len(fstr) > 25:
            fstr = fstr[:22] + "..."
        live = "yes" if tc.requires_preview else "no"
        lines.append(f"{tc.test_id:<12} T{tc.tier:<1} {tc.feature:<4} {live:<4} {fstr:<26} {tc.description}")

    lines.append("-" * 110)
    tier_summary = ", ".join(f"T{t}={by_tier.get(t, 0)}" for t in (1, 2, 3, 4))
    feat_summary = ", ".join(f"{k}={by_feature[k]}" for k in sorted(by_feature))
    lines.append(f"Total tests: {len(tests)} ({tier_summary})")
    lines.append(f"By feature:  {feat_summary}")
    lines.append(f"Distinct findings referenced: {len(all_findings)}")
    return "\n".join(lines)


def _git_head(repo_root: Path) -> str:
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()
    except Exception:
        pass
    return "unknown"


def write_json_report_atomic(path: Path, report: dict[str, Any]) -> None:
    """Atomically write JSON report via sibling temp file + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".e2e_report_", suffix=".json.tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            json.dump(report, fp, indent=2, ensure_ascii=False)
            fp.write("\n")
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def run_suite(
    tests: list[TestCase],
    *,
    repo_root: Path,
    preview_bin: Path | None,
    ui_dist: Path,
    default_timeout: float = 5.0,
    fail_fast: bool = False,
    verbose: bool = False,
    filters_meta: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], int]:
    """Execute selected security tests with full isolation and crash auto-recovery."""
    suite_start = time.monotonic()
    needs_preview = any(tc.requires_preview for tc in tests)

    shared_preview: PreviewFixture | None = None
    preview_startup_error: str | None = None
    token_detected = False

    if needs_preview:
        if preview_bin is None or not preview_bin.is_file():
            preview_startup_error = (
                f"rs-preview binary not found ({preview_bin}); pass --preview-bin <path> or --build"
            )
        else:
            try:
                shared_preview = PreviewFixture(preview_bin, ui_dist=ui_dist)
                shared_preview.start()
                token_detected = shared_preview.token_present
            except Exception as exc:
                preview_startup_error = f"Failed to start isolated rs-preview fixture: {exc}"
                if shared_preview is not None:
                    shared_preview.stop(remove_dirs=True)
                    shared_preview = None

    results: list[TestResult] = []
    try:
        for tc in tests:
            t0 = time.monotonic()
            restarted = False

            if tc.requires_preview and shared_preview is None:
                res = TestResult(
                    test_id=tc.test_id,
                    tier=tc.tier,
                    feature=tc.feature,
                    findings=list(tc.findings),
                    description=tc.description,
                    requires_preview=tc.requires_preview,
                    status="ERROR",
                    duration_ms=0.0,
                    message=preview_startup_error or "rs-preview unavailable",
                    details={},
                    server_restarted=False,
                )
                results.append(res)
                print(f"[ERROR] {tc.test_id:<10} ({tc.feature} T{tc.tier}) {res.message}")
                if fail_fast:
                    break
                continue

            case_dir = Path(tempfile.mkdtemp(prefix=f"rs_e2e_{tc.test_id.lower()}_"))
            os.chmod(case_dir, 0o700)

            try:
                if tc.requires_preview and shared_preview is not None:
                    if not shared_preview.is_healthy(timeout=2.0):
                        shared_preview.restart()
                        restarted = True

                ctx = TestContext(
                    repo_root=repo_root,
                    preview=shared_preview if tc.requires_preview else None,
                    preview_bin=preview_bin,
                    ui_dist=ui_dist,
                    case_dir=case_dir,
                    default_timeout=default_timeout,
                    verbose=verbose,
                )
                tc.fn(ctx)
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                res = TestResult(
                    test_id=tc.test_id,
                    tier=tc.tier,
                    feature=tc.feature,
                    findings=list(tc.findings),
                    description=tc.description,
                    requires_preview=tc.requires_preview,
                    status="PASS",
                    duration_ms=elapsed_ms,
                    server_restarted=restarted,
                )
            except (SecurityTestFailure, PreviewError, AssertionError) as exc:
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                details = exc.details if isinstance(exc, PreviewError) else {}
                res = TestResult(
                    test_id=tc.test_id,
                    tier=tc.tier,
                    feature=tc.feature,
                    findings=list(tc.findings),
                    description=tc.description,
                    requires_preview=tc.requires_preview,
                    status="FAIL",
                    duration_ms=elapsed_ms,
                    message=str(exc),
                    details=details,
                    server_restarted=restarted,
                )
            except Exception as exc:
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                res = TestResult(
                    test_id=tc.test_id,
                    tier=tc.tier,
                    feature=tc.feature,
                    findings=list(tc.findings),
                    description=tc.description,
                    requires_preview=tc.requires_preview,
                    status="ERROR",
                    duration_ms=elapsed_ms,
                    message=f"{type(exc).__name__}: {exc}",
                    details={"traceback": traceback.format_exc(limit=8)},
                    server_restarted=restarted,
                )
            finally:
                rmtree_force(case_dir)
                if tc.requires_preview and shared_preview is not None:
                    if not shared_preview.is_healthy(timeout=2.0):
                        try:
                            shared_preview.restart()
                            restarted = True
                        except Exception:
                            pass

            res.server_restarted = restarted
            results.append(res)
            restart_note = " [restarted rs-preview]" if res.server_restarted else ""
            if res.status == "PASS":
                print(f"[PASS]  {tc.test_id:<10} ({tc.feature} T{tc.tier}) {res.duration_ms:6.1f}ms{restart_note}")
            else:
                msg_short = res.message.splitlines()[0] if res.message else ""
                print(
                    f"[{res.status:<5}] {tc.test_id:<10} ({tc.feature} T{tc.tier}) "
                    f"{res.duration_ms:6.1f}ms{restart_note} — {msg_short}"
                )
                if verbose and res.details:
                    print(f"        details: {json.dumps(res.details, ensure_ascii=False)[:600]}")

            if fail_fast and res.status in ("FAIL", "ERROR"):
                break
    finally:
        if shared_preview is not None:
            shared_preview.stop(remove_dirs=True)

    total_ms = (time.monotonic() - suite_start) * 1000.0
    by_tier: dict[str, dict[str, int]] = {}
    by_feature: dict[str, dict[str, int]] = {}
    findings_covered: set[str] = set()
    findings_failed: set[str] = set()

    counts = {"passed": 0, "failed": 0, "errors": 0, "skipped": 0}
    status_key = {"PASS": "passed", "FAIL": "failed", "ERROR": "errors", "SKIP": "skipped"}

    for r in results:
        sk = status_key.get(r.status, "errors")
        counts[sk] += 1
        tk = str(r.tier)
        by_tier.setdefault(tk, {"passed": 0, "failed": 0, "errors": 0, "skipped": 0})[sk] += 1
        by_feature.setdefault(r.feature, {"passed": 0, "failed": 0, "errors": 0, "skipped": 0})[sk] += 1
        findings_covered.update(r.findings)
        if r.status in ("FAIL", "ERROR"):
            findings_failed.update(r.findings)

    report: dict[str, Any] = {
        "schema_version": "1.0",
        "timestamp_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repo_root": str(repo_root),
        "git_head": _git_head(repo_root),
        "python_version": platform.python_version(),
        "preview_bin": str(preview_bin) if preview_bin is not None else None,
        "preview_token_detected": token_detected,
        "filters": filters_meta or {},
        "summary": {
            "total": len(results),
            "passed": counts["passed"],
            "failed": counts["failed"],
            "errors": counts["errors"],
            "skipped": counts["skipped"],
            "duration_ms": round(total_ms, 2),
            "by_tier": by_tier,
            "by_feature": by_feature,
            "findings_covered": sorted(findings_covered),
            "findings_failed": sorted(findings_failed),
        },
        "results": [r.to_dict() for r in results],
    }

    if counts["errors"] > 0:
        exit_code = 2
    elif counts["failed"] > 0:
        exit_code = 1
    else:
        exit_code = 0

    return report, exit_code
