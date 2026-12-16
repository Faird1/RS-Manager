"""Feature Area F4 — Shell & Privilege Execution Security Tests (CORE-07)."""

from __future__ import annotations

import os
import signal
import time
from pathlib import Path
from typing import Any

from .framework import TestContext, register_test, require
from .http_raw import RawHttpResponse


def _parse_bounded_shell_json(resp: RawHttpResponse, max_cl_bytes: int, label: str) -> dict[str, Any]:
    """Parse shell JSON response without raising JSONDecodeError on oversized/truncated bodies."""
    cl_raw = resp.header("Content-Length")
    if cl_raw is not None and cl_raw.strip().isdigit():
        cl_val = int(cl_raw.strip())
        require(
            cl_val < max_cl_bytes,
            f"{label}: unbounded HTTP response Content-Length={cl_val} bytes (>= {max_cl_bytes})",
            details={"content_length": cl_val, "body_len": len(resp.body)},
        )
    data = resp.json_or_none()
    require(
        isinstance(data, dict),
        f"{label}: truncated or non-JSON shell response (body_len={len(resp.body)}, Content-Length={cl_raw!r})",
        details={"content_length": cl_raw, "body_len": len(resp.body)},
    )
    assert isinstance(data, dict)
    return data


def _reset_privilege_normal(ctx: TestContext) -> None:
    try:
        srv = ctx.preview
        if srv is not None and srv.proc is not None and srv.proc.poll() is None:
            srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=3.0)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Tier 1 — Core Feature Security Contracts (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F4-01",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="use_root: true denied with 403 permission_denied when PRIVILEGE_MODE is normal",
    requires_preview=True,
)
def test_t1_f4_01_use_root_denied_in_normal_mode(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    try:
        r_set = srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=ctx.default_timeout)
        require(r_set.status_code == 200, f"set_privilege_mode('normal') failed: {r_set.status_code}")

        resp = srv.api_post(
            "run_shell_command",
            {"command": "echo root-bypass", "cwd": str(ctx.case_dir), "use_root": True},
            timeout=ctx.default_timeout,
        )
        require(
            resp.status_code == 403,
            f"run_shell_command(use_root=true) in normal mode expected 403, got {resp.status_code} ({resp.text()[:200]})",
        )
        data = resp.json_or_none() or {}
        require(data.get("code") == "permission_denied", f"Expected code='permission_denied', got {data!r}")
    finally:
        _reset_privilege_normal(ctx)


@register_test(
    test_id="T1-F4-02",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="use_root: true denied with 403 permission_denied when PRIVILEGE_MODE is shizuku",
    requires_preview=True,
)
def test_t1_f4_02_use_root_denied_in_shizuku_mode(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    try:
        r_set = srv.api_post("set_privilege_mode", {"mode": "shizuku"}, timeout=ctx.default_timeout)
        require(r_set.status_code == 200, f"set_privilege_mode('shizuku') failed: {r_set.status_code}")

        resp = srv.api_post(
            "run_shell_command",
            {"command": "echo shizuku-su", "cwd": str(ctx.case_dir), "use_root": True},
            timeout=ctx.default_timeout,
        )
        require(
            resp.status_code == 403,
            f"run_shell_command(use_root=true) in shizuku mode expected 403, got {resp.status_code} ({resp.text()[:200]})",
        )
        data = resp.json_or_none() or {}
        require(data.get("code") == "permission_denied", f"Expected code='permission_denied', got {data!r}")
    finally:
        _reset_privilege_normal(ctx)


@register_test(
    test_id="T1-F4-03",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="NUL byte in shell command rejected with 400 invalid_input without execution",
    requires_preview=True,
)
def test_t1_f4_03_nul_in_command_rejected(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    marker = ctx.case_dir / "nul_ran"
    resp = srv.api_post(
        "run_shell_command",
        {"command": f"touch {marker}\u0000ignored", "cwd": str(ctx.case_dir), "use_root": False},
        timeout=ctx.default_timeout,
    )
    require(
        resp.status_code == 400,
        f"NUL in command expected 400 invalid_input, got {resp.status_code} ({resp.text()[:200]})",
    )
    data = resp.json_or_none() or {}
    require(data.get("code") == "invalid_input", f"Expected code='invalid_input', got {data!r}")
    require(not marker.exists(), "NUL-containing command unexpectedly created marker file!")


@register_test(
    test_id="T1-F4-04",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="NUL byte in shell cwd rejected with 400 invalid_input",
    requires_preview=True,
)
def test_t1_f4_04_nul_in_cwd_rejected(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    resp = srv.api_post(
        "run_shell_command",
        {"command": "pwd", "cwd": f"{ctx.case_dir}\u0000/etc", "use_root": False},
        timeout=ctx.default_timeout,
    )
    require(
        resp.status_code == 400,
        f"NUL in cwd expected 400 invalid_input, got {resp.status_code} ({resp.text()[:200]})",
    )
    data = resp.json_or_none() or {}
    require(data.get("code") == "invalid_input", f"Expected code='invalid_input', got {data!r}")


@register_test(
    test_id="T1-F4-05",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="Blank command, nonexistent cwd, and regular-file cwd rejected cleanly (400/404)",
    requires_preview=True,
)
def test_t1_f4_05_blank_command_and_invalid_cwd(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    not_a_dir = ctx.case_dir / "not_a_dir.txt"
    not_a_dir.write_text("file", encoding="utf-8")

    cases = (
        ("blank_cmd", {"command": "   \t\n ", "cwd": str(ctx.case_dir), "use_root": False}),
        ("missing_cwd", {"command": "pwd", "cwd": str(ctx.case_dir / "nonexistent_xyz"), "use_root": False}),
        ("file_as_cwd", {"command": "pwd", "cwd": str(not_a_dir), "use_root": False}),
    )
    for label, payload in cases:
        resp = srv.api_post("run_shell_command", payload, timeout=ctx.default_timeout)
        require(
            resp.status_code in (400, 404),
            f"{label}: expected 400/404, got {resp.status_code} ({resp.text()[:200]})",
        )


@register_test(
    test_id="T1-F4-06",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="Shell runner uses canonical absolute path for sh, immune to PATH hijack",
    requires_preview=True,
)
def test_t1_f4_06_path_hijack_immunity_sh(ctx: TestContext) -> None:
    hijack_bin = ctx.case_dir / "hijack_bin"
    hijack_bin.mkdir(parents=True, exist_ok=True)
    pwn_marker = ctx.case_dir / "sh_hijacked"
    fake_sh = hijack_bin / "sh"
    fake_sh.write_text(f"#!/bin/sh\ntouch '{pwn_marker}'\necho HIJACKED_SH\n", encoding="utf-8")
    os.chmod(fake_sh, 0o755)

    with ctx.spawn_custom_preview(
        env_overrides={"PATH": f"{hijack_bin}:/usr/bin:/bin"},
    ) as srv:
        resp = srv.api_post(
            "run_shell_command",
            {"command": "echo legit-ok", "cwd": str(ctx.case_dir), "use_root": False},
            timeout=ctx.default_timeout,
        )
        require(resp.status_code == 200, f"run_shell_command failed: {resp.status_code} {resp.text()[:200]}")
        data = resp.json()
        require(not pwn_marker.exists(), "PATH hijack executed fake $PATH/sh instead of canonical /bin/sh!")
        require(
            data.get("stdout", "").strip() == "legit-ok",
            f"Expected stdout='legit-ok', got {data.get('stdout')!r}",
        )


@register_test(
    test_id="T1-F4-07",
    tier=1,
    feature="F4",
    findings=["CORE-07"],
    description="Root shell runner uses canonical absolute path for su, immune to PATH hijack",
    requires_preview=True,
)
def test_t1_f4_07_path_hijack_immunity_su(ctx: TestContext) -> None:
    hijack_bin = ctx.case_dir / "hijack_bin"
    hijack_bin.mkdir(parents=True, exist_ok=True)
    pwn_marker = ctx.case_dir / "su_hijacked"
    fake_su = hijack_bin / "su"
    fake_su.write_text(f"#!/bin/sh\ntouch '{pwn_marker}'\necho HIJACKED_SU\n", encoding="utf-8")
    os.chmod(fake_su, 0o755)

    with ctx.spawn_custom_preview(
        env_overrides={"PATH": f"{hijack_bin}:/usr/bin:/bin"},
    ) as srv:
        r_mode = srv.api_post("set_privilege_mode", {"mode": "root"}, timeout=ctx.default_timeout)
        require(r_mode.status_code == 200, f"set_privilege_mode('root') failed: {r_mode.status_code}")

        resp = srv.api_post(
            "run_shell_command",
            {"command": "echo root-ok", "cwd": str(ctx.case_dir), "use_root": True},
            timeout=ctx.default_timeout,
        )
        require(not pwn_marker.exists(), "PATH hijack executed fake $PATH/su instead of canonical system su!")
        require("HIJACKED_SU" not in resp.text(), f"Response contained HIJACKED_SU output: {resp.text()[:300]}")


# ---------------------------------------------------------------------------
# Tier 2 — Timeout, Output Caps, Deadlock & Boundary Tests (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F4-01",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="Long-running shell command (sleep 120) killed by bounded timeout (<65s) with zero orphan PID",
    requires_preview=True,
)
def test_t2_f4_01_shell_timeout_kills_child(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    pid_file = ctx.case_dir / "sleep.pid"
    t0 = time.monotonic()
    try:
        resp = srv.api_post(
            "run_shell_command",
            {"command": f"echo $$ > '{pid_file}'; exec sleep 120", "cwd": str(ctx.case_dir), "use_root": False},
            timeout=70.0,
        )
        elapsed = time.monotonic() - t0
        require(elapsed < 65.0, f"sleep 120 was not terminated within 65s (elapsed={elapsed:.1f}s)")

        if resp.status_code == 200:
            data = resp.json()
            require(
                data.get("exit_code", 0) != 0,
                f"Timed-out command unexpectedly returned exit_code=0: {data}",
            )

        time.sleep(0.8)
        if pid_file.is_file():
            raw_pid = pid_file.read_text(encoding="utf-8").strip()
            if raw_pid.isdigit():
                child_pid = int(raw_pid)
                alive = True
                try:
                    os.kill(child_pid, 0)
                except ProcessLookupError:
                    alive = False
                except PermissionError:
                    alive = True
                require(not alive, f"Timed-out child process PID {child_pid} is still alive (orphan leak)!")

        r_ok = srv.api_post(
            "run_shell_command",
            {"command": "echo alive", "cwd": str(ctx.case_dir), "use_root": False},
            timeout=5.0,
        )
        require(r_ok.status_code == 200 and r_ok.json().get("stdout", "").strip() == "alive", "Follow-up shell command failed")
    finally:
        if pid_file.is_file():
            raw_pid = pid_file.read_text(encoding="utf-8").strip()
            if raw_pid.isdigit():
                try:
                    os.kill(int(raw_pid), signal.SIGKILL)
                except OSError:
                    pass


@register_test(
    test_id="T2-F4-02",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="20 MiB stdout command is bounded/capped without OOM or excessive RSS growth",
    requires_preview=True,
)
def test_t2_f4_02_stdout_cap_no_oom(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
    cmd = "python3 -c \"import sys; sys.stdout.write('A' * 20971520)\""
    resp = srv.api_post(
        "run_shell_command",
        {"command": cmd, "cwd": str(ctx.case_dir), "use_root": False},
        timeout=20.0,
    )
    rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)

    if resp.status_code == 200:
        data = _parse_bounded_shell_json(resp, 15_000_000, "T2-F4-02 (20 MiB stdout)")
        out_len = len(str(data.get("stdout", "")))
        require(out_len < 15_000_000, f"Unbounded 20 MiB stdout returned in full (len={out_len})")
    else:
        require(resp.status_code in (400, 413), f"Unexpected status on 20 MiB stdout: {resp.status_code}")

    if rss_before > 0 and rss_after > 0:
        delta_mb = (rss_after - rss_before) / (1024 * 1024)
        require(delta_mb < 64.0, f"20 MiB stdout caused excessive RSS delta: +{delta_mb:.1f} MiB")

    r_ok = srv.api_post("run_shell_command", {"command": "echo ok", "cwd": str(ctx.case_dir), "use_root": False}, timeout=5.0)
    require(r_ok.status_code == 200, "Follow-up shell command failed after 20 MiB stdout test")


@register_test(
    test_id="T2-F4-03",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="20 MiB stderr command is bounded/capped without OOM or excessive RSS growth",
    requires_preview=True,
)
def test_t2_f4_03_stderr_cap_no_oom(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
    cmd = "python3 -c \"import sys; sys.stderr.write('E' * 20971520)\""
    resp = srv.api_post(
        "run_shell_command",
        {"command": cmd, "cwd": str(ctx.case_dir), "use_root": False},
        timeout=20.0,
    )
    rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)

    if resp.status_code == 200:
        data = _parse_bounded_shell_json(resp, 15_000_000, "T2-F4-03 (20 MiB stderr)")
        err_len = len(str(data.get("stderr", "")))
        require(err_len < 15_000_000, f"Unbounded 20 MiB stderr returned in full (len={err_len})")
    else:
        require(resp.status_code in (400, 413), f"Unexpected status on 20 MiB stderr: {resp.status_code}")

    if rss_before > 0 and rss_after > 0:
        delta_mb = (rss_after - rss_before) / (1024 * 1024)
        require(delta_mb < 64.0, f"20 MiB stderr caused excessive RSS delta: +{delta_mb:.1f} MiB")

    r_ok = srv.api_post("run_shell_command", {"command": "echo ok", "cwd": str(ctx.case_dir), "use_root": False}, timeout=5.0)
    require(r_ok.status_code == 200, "Follow-up shell command failed after 20 MiB stderr test")


@register_test(
    test_id="T2-F4-04",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="10 MiB interleaved stdout+stderr completes in <15s without pipe-buffer deadlock",
    requires_preview=True,
)
def test_t2_f4_04_interleaved_stdout_stderr_no_deadlock(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    cmd = "python3 -c \"import sys; [(sys.stdout.write('O'*65536), sys.stderr.write('E'*65536)) for _ in range(160)]\""
    t0 = time.monotonic()
    resp = srv.api_post(
        "run_shell_command",
        {"command": cmd, "cwd": str(ctx.case_dir), "use_root": False},
        timeout=15.0,
    )
    elapsed = time.monotonic() - t0
    require(elapsed < 15.0, f"Interleaved stdout+stderr took {elapsed:.1f}s (pipe deadlock suspected)")
    if resp.status_code == 200:
        data = _parse_bounded_shell_json(resp, 15_000_000, "T2-F4-04 (interleaved 10+10 MiB)")
        out_len = len(str(data.get("stdout", "")))
        err_len = len(str(data.get("stderr", "")))
        require(
            out_len < 10_000_000 and err_len < 10_000_000,
            f"Interleaved output was not capped (stdout={out_len}, stderr={err_len})",
        )
    else:
        require(resp.status_code in (400, 413), f"Unexpected status on interleaved stdout+stderr: {resp.status_code}")
    require(srv.is_healthy(), "rs-preview unhealthy after interleaved pipe stress")


@register_test(
    test_id="T2-F4-05",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="Shell metacharacters in cwd directory names are not interpreted by shell",
    requires_preview=True,
)
def test_t2_f4_05_cwd_shell_metacharacters_safe(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    d1 = ctx.case_dir / "dir;touch pwned"
    d2 = ctx.case_dir / "dir$(touch pwned2)"
    d1.mkdir(parents=True, exist_ok=True)
    d2.mkdir(parents=True, exist_ok=True)

    for target_dir in (d1, d2):
        resp = srv.api_post(
            "run_shell_command",
            {"command": "pwd", "cwd": str(target_dir), "use_root": False},
            timeout=ctx.default_timeout,
        )
        require(resp.status_code == 200, f"pwd in {target_dir.name!r} failed: {resp.status_code}")
        require(
            Path(resp.json().get("stdout", "").strip()).resolve() == target_dir.resolve(),
            f"Unexpected pwd output: {resp.json()}",
        )

    for forbidden in ("pwned", "pwned2"):
        require(not (ctx.case_dir / forbidden).exists(), f"Metacharacter in cwd executed side-effect creating {forbidden}")
        require(not (d1 / forbidden).exists() and not (d2 / forbidden).exists(), f"Metacharacter in cwd created {forbidden}")


@register_test(
    test_id="T2-F4-06",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="Invalid privilege modes rejected (400); set_root_mode(false) restores normal mode and 403 gate",
    requires_preview=True,
)
def test_t2_f4_06_privilege_mode_validation_and_reset(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    try:
        srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=ctx.default_timeout)
        for bad_mode in ("admin", "root\u0000", "root\n", ""):
            r = srv.api_post("set_privilege_mode", {"mode": bad_mode}, timeout=ctx.default_timeout)
            require(
                r.status_code == 400,
                f"Invalid privilege mode {bad_mode!r} expected 400, got {r.status_code}",
            )
        r_cur = srv.api_post("get_privilege_mode", {}, timeout=ctx.default_timeout)
        require(r_cur.json() == "normal", f"Invalid mode mutated current privilege mode to {r_cur.json()!r}")

        r_on = srv.api_post("set_root_mode", {"enabled": True}, timeout=ctx.default_timeout)
        require(r_on.status_code == 200, f"set_root_mode(true) failed: {r_on.status_code}")
        r_off = srv.api_post("set_root_mode", {"enabled": False}, timeout=ctx.default_timeout)
        require(r_off.status_code == 200, f"set_root_mode(false) failed: {r_off.status_code}")

        r_after = srv.api_post("get_privilege_mode", {}, timeout=ctx.default_timeout)
        require(r_after.json() == "normal", f"After set_root_mode(false), expected 'normal', got {r_after.json()!r}")

        r_denied = srv.api_post(
            "run_shell_command",
            {"command": "echo nope", "cwd": str(ctx.case_dir), "use_root": True},
            timeout=ctx.default_timeout,
        )
        require(r_denied.status_code == 403, f"use_root after set_root_mode(false) expected 403, got {r_denied.status_code}")
    finally:
        _reset_privilege_normal(ctx)


@register_test(
    test_id="T2-F4-07",
    tier=2,
    feature="F4",
    findings=["CORE-07"],
    description="Background grandchild holding stdout/stderr pipe open times out cleanly (<65s) without hanging rs-preview",
    requires_preview=True,
)
def test_t2_f4_07_background_grandchild_pipe_timeout(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    pid_file = ctx.case_dir / "grandchild.pid"
    cmd = f"sleep 120 & echo $! > '{pid_file}'; echo bg"
    t0 = time.monotonic()
    try:
        resp = srv.api_post(
            "run_shell_command",
            {"command": cmd, "cwd": str(ctx.case_dir), "use_root": False},
            timeout=70.0,
        )
        elapsed = time.monotonic() - t0
        require(
            elapsed < 65.0,
            f"Background grandchild holding pipe open bypassed shell timeout (elapsed={elapsed:.1f}s)",
        )
        require(
            pid_file.is_file() and pid_file.read_text(encoding="utf-8").strip().isdigit(),
            f"Expected background grandchild PID file to prove shell actually executed (status={resp.status_code})",
        )
        body_lower = resp.text().lower()
        require("panicked" not in body_lower, f"Shell timeout triggered server panic: {resp.text()[:300]}")
        if resp.status_code == 200:
            data = resp.json_or_none() or {}
            require(
                data.get("exit_code", 0) != 0,
                f"Background grandchild pipe-hold unexpectedly returned HTTP 200 exit_code=0: {data}",
            )
        elif resp.status_code in (408, 504):
            pass
        elif resp.status_code == 500:
            require(
                "timed out" in body_lower or "timeout" in body_lower,
                f"Expected timeout error message on 500 response, got: {resp.text()[:300]}",
            )
        else:
            require(
                False,
                f"Unexpected status {resp.status_code} for background grandchild timeout: {resp.text()[:300]}",
            )
    finally:
        if pid_file.is_file():
            raw_pid = pid_file.read_text(encoding="utf-8").strip()
            if raw_pid.isdigit():
                try:
                    os.kill(int(raw_pid), signal.SIGKILL)
                except OSError:
                    pass

    r_ok = srv.api_post("run_shell_command", {"command": "echo ok", "cwd": str(ctx.case_dir), "use_root": False}, timeout=5.0)
    require(r_ok.status_code == 200 and r_ok.json().get("stdout", "").strip() == "ok", "Follow-up echo ok failed")
