"""Feature Area F9 — CI/CD Supply Chain, Dependencies & Repo Hygiene Tests (CORE-22, 26, 28, P6, PLAT-05..08, 10, 12, 14)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from typing import Any

from .framework import TestContext, register_test, require
from .parsers_util import parse_gha_workflow, strip_c_style_comments
from .preview_fixture import allocate_free_port

FORBIDDEN_SYS_CRATES = {
    "openssl-sys",
    "aws-lc-sys",
    "bzip2-sys",
    "zstd-sys",
    "lzma-sys",
    "libssh2-sys",
    "libsqlite3-sys",
}

_SHA_PIN_RE = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
_NEGATION_RE = re.compile(
    r"\b(?:no|not|never|disabled?|removed?|without|forbid(?:den)?|prohibit(?:ed)?|avoid|instead\s+of|no\s+longer|eliminat|block(?:ed|s)?|false)\b"
    r"|отключ|запрещ|удален|убран|без\b|не\s+использу|не\s+привязыва|禁用|移除|不再|禁止|不含",
    re.IGNORECASE,
)


def _parse_semver(ver: str) -> tuple[int, int, int]:
    core = ver.split("-", 1)[0].split("+", 1)[0]
    parts = [int(p) if p.isdigit() else 0 for p in core.split(".")]
    while len(parts) < 3:
        parts.append(0)
    return parts[0], parts[1], parts[2]


def _load_lockfile_packages(lock_path: Path) -> dict[str, list[str]]:
    require(lock_path.is_file(), f"Lockfile missing: {lock_path}")
    data = tomllib.loads(lock_path.read_text(encoding="utf-8"))
    pkgs: dict[str, list[str]] = {}
    for entry in data.get("package", []):
        name = str(entry.get("name", ""))
        ver = str(entry.get("version", ""))
        if name:
            pkgs.setdefault(name, []).append(ver)
    return pkgs


def _load_android_workflow(ctx: TestContext) -> tuple[str, dict[str, Any]]:
    wf_path = ctx.repo_root / ".github" / "workflows" / "android-apk.yml"
    require(wf_path.is_file(), f"Missing CI workflow: {wf_path}")
    text = wf_path.read_text(encoding="utf-8")
    return text, parse_gha_workflow(text)


_TAURI_CLI_AT_RE = re.compile(
    r"""@tauri-apps/cli@(\$\{\{\s*env\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|[^\s"'`;|&]+)"""
)
_BARE_TAURI_CLI_RE = re.compile(r"@tauri-apps/cli(?![@\w/-])")


def _is_pr_excluded_if(cond: str) -> bool:
    """Return True iff a GitHub Actions job `if:` condition explicitly excludes pull_request events."""
    if not cond:
        return False
    if re.search(r"""github\.event_name\s*==\s*['"]pull_request(?:_target)?['"]""", cond):
        return False
    return bool(
        re.search(r"""github\.event_name\s*!=\s*['"]pull_request['"]""", cond)
        or re.search(r"""github\.event_name\s*==\s*['"](?:push|workflow_dispatch|release|schedule)['"]""", cond)
    )


def _strip_shell_comment_lines(run_src: str) -> str:
    return "\n".join(ln for ln in run_src.splitlines() if not ln.lstrip().startswith("#"))


def _resolve_tauri_cli_version(raw_ver: str, merged_env: dict[str, str], run_src: str) -> str:
    m_gha = re.fullmatch(r"\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}", raw_ver)
    if m_gha:
        return str(merged_env.get(m_gha.group(1), "")).strip()
    m_sh = re.fullmatch(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", raw_ver)
    if m_sh:
        vname = m_sh.group(1)
        if vname in merged_env and str(merged_env[vname]).strip():
            return str(merged_env[vname]).strip()
        m_inline = re.search(
            rf"""^\s*(?:export\s+)?{re.escape(vname)}=["']?([^"'\s#;]+)["']?""",
            run_src,
            re.MULTILINE,
        )
        if m_inline:
            return m_inline.group(1).strip()
        return ""
    return raw_ver.strip()


# ---------------------------------------------------------------------------
# Tier 1 — Supply Chain, Lockfiles, Hygiene & Docs Contracts (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F9-01",
    tier=1,
    feature="F9",
    findings=["PLAT-06", "PLAT-07", "PLAT-08"],
    description="CI workflow SHA-pins all actions, sets persist-credentials: false, concurrency, timeout-minutes, exact @tauri-apps/cli, strict npm ci, and bans upload-artifact/setup-android",
    requires_preview=False,
)
def test_t1_f9_01_ci_pinning_concurrency_timeouts_and_invariants(ctx: TestContext) -> None:
    _raw, wf = _load_android_workflow(ctx)
    non_comment = "\n".join(wf["raw_non_comment_lines"])
    require("actions/upload-artifact" not in non_comment, "CI workflow must NOT use actions/upload-artifact")
    require("android-actions/setup-android" not in non_comment, "CI workflow must NOT use android-actions/setup-android")

    conc = wf.get("concurrency")
    require(isinstance(conc, dict) and bool(conc), "CI workflow missing top-level concurrency: block")
    assert isinstance(conc, dict)
    require("cancel-in-progress" in conc, f"CI concurrency block missing cancel-in-progress: {conc}")

    jobs = wf.get("jobs", {})
    require(bool(jobs), "CI workflow parsed 0 jobs")

    unpinned: list[str] = []
    missing_persist_false: list[str] = []
    all_active_runs: list[str] = []
    cli_refs: list[tuple[str, str]] = []  # (raw_ver, resolved_ver)
    wf_env = wf.get("env") if isinstance(wf.get("env"), dict) else {}

    for jid, job in jobs.items():
        tm = job.get("timeout-minutes")
        require(
            isinstance(tm, int) and 1 <= tm <= 120,
            f"CI job {jid!r} missing valid timeout-minutes (1..120), got {tm!r}",
        )
        job_env = job.get("env") if isinstance(job.get("env"), dict) else {}
        for step in job.get("steps", []):
            uses = step.get("uses")
            if uses and not uses.startswith("./"):
                if not _SHA_PIN_RE.match(uses):
                    unpinned.append(f"{jid}:{uses}")
                if uses.startswith("actions/checkout@"):
                    persist = str(step.get("with", {}).get("persist-credentials", "")).lower()
                    if persist != "false":
                        missing_persist_false.append(f"{jid}:{step.get('name') or uses}")
            if step.get("run"):
                active_run = _strip_shell_comment_lines(step["run"])
                all_active_runs.append(active_run)
                step_env = step.get("env") if isinstance(step.get("env"), dict) else {}
                merged_env = {**wf_env, **job_env, **step_env}
                for raw_ver in _TAURI_CLI_AT_RE.findall(active_run):
                    resolved_ver = _resolve_tauri_cli_version(raw_ver, merged_env, active_run)
                    cli_refs.append((raw_ver, resolved_ver))

    require(not unpinned, f"Unpinned mutable GitHub Actions found: {unpinned}")
    require(
        not missing_persist_false,
        f"actions/checkout steps missing with.persist-credentials: false: {missing_persist_false}",
    )

    combined_runs = "\n".join(all_active_runs)
    require(
        not re.search(r"\bnpm\b[^;\n|&]*\bci\b[^\n]*\|\|\s*npm\b[^;\n|&]*\binstall\b", combined_runs),
        "CI workflow uses insecure `npm ci || npm install` lockfile bypass",
    )
    require(
        bool(re.search(r"\bnpm\b[^;\n|&]*\bci\b", combined_runs)),
        "CI workflow does not run strict `npm ci` (or `npm --prefix ui ci`)",
    )
    require(
        not _BARE_TAURI_CLI_RE.search(combined_runs),
        "CI workflow installs unversioned `@tauri-apps/cli` without exact pinned version",
    )

    if cli_refs:
        for raw_ver, resolved_ver in cli_refs:
            require(
                bool(re.fullmatch(r"2\.\d+\.\d+", resolved_ver)),
                f"@tauri-apps/cli is not pinned to an exact 2.x.y semver (got @tauri-apps/cli@{raw_ver} -> {resolved_ver!r})",
            )
    else:
        # Alternative compliant pattern (PLAT-07): locked in ui/package.json devDependencies + ui/package-lock.json
        ui_pkg = json.loads((ctx.repo_root / "ui" / "package.json").read_text(encoding="utf-8"))
        cli_spec = (
            ui_pkg.get("devDependencies", {}).get("@tauri-apps/cli")
            or ui_pkg.get("dependencies", {}).get("@tauri-apps/cli")
            or ""
        )
        require(
            bool(cli_spec) and cli_spec.strip() not in ("*", "latest"),
            "CI workflow has no pinned @tauri-apps/cli@2.x.y AND ui/package.json does not declare @tauri-apps/cli",
        )
        ui_lock = json.loads((ctx.repo_root / "ui" / "package-lock.json").read_text(encoding="utf-8"))
        locked_entry = ui_lock.get("packages", {}).get("node_modules/@tauri-apps/cli", {})
        locked_ver = str(locked_entry.get("version", ""))
        require(
            bool(re.fullmatch(r"2\.\d+\.\d+", locked_ver)) and bool(locked_entry.get("integrity")),
            f"@tauri-apps/cli in ui/package-lock.json must lock exact 2.x.y + integrity hash (got {locked_entry!r})",
        )


@register_test(
    test_id="T1-F9-02",
    tier=1,
    feature="F9",
    findings=["PLAT-05", "PLAT-06", "PLAT-08"],
    description="CI enforces least-privilege PR vs release jobs, zero rsmanager123, env-passed signing pass, 0600 mktemp + trap, and SHA256SUMS.txt",
    requires_preview=False,
)
def test_t1_f9_02_ci_least_privilege_signing_and_checksums(ctx: TestContext) -> None:
    _raw, wf = _load_android_workflow(ctx)
    non_comment = "\n".join(wf["raw_non_comment_lines"])

    top_perms = wf.get("permissions")
    if isinstance(top_perms, dict):
        write_scopes = {k: v for k, v in top_perms.items() if str(v).lower() == "write"}
        require(
            not write_scopes,
            f"Top-level workflow permissions must not grant write access ({write_scopes})",
        )
    else:
        require(top_perms in ("read-all", None), f"Unsafe top-level permissions: {top_perms!r}")

    jobs = wf.get("jobs", {})
    require(len(jobs) >= 2, f"CI workflow must split PR verification and release publishing into >=2 jobs (found {list(jobs)})")

    release_jobs = []
    pr_jobs = []
    for jid, job in jobs.items():
        jperms = job.get("permissions")
        is_write_job = (
            (isinstance(jperms, dict) and jperms.get("contents") == "write")
            or (isinstance(jperms, str) and jperms.lower() == "write-all")
        )
        if is_write_job:
            release_jobs.append((jid, job))
        else:
            pr_jobs.append((jid, job))

    require(bool(pr_jobs), "CI workflow missing read-only PR verification job")
    require(bool(release_jobs), "CI workflow missing gated release publishing job")
    for jid, job in release_jobs:
        cond = job.get("if") or ""
        require(
            _is_pr_excluded_if(cond),
            f"Write-privileged job {jid!r} lacks non-PR `if:` gate (got {cond!r})",
        )

    require("rsmanager123" not in non_comment, "CI workflow still contains hardcoded fallback password 'rsmanager123'")

    all_runs = "\n".join(
        step["run"] for job in jobs.values() for step in job.get("steps", []) if step.get("run")
    )
    has_env_pass = bool(
        re.search(r"--ks-pass\s+[\"']?env:|-storepass:env\b|--ks-pass\s+[\"']?file:|--ks-pass\s+[\"']?fd:", all_runs)
    )
    require(has_env_pass, "CI signing step must pass keystore passwords via env:/file:/fd: (not argv pass:...)")
    require("mktemp" in all_runs, "CI signing step must use mktemp instead of predictable /tmp path")
    require("chmod 600" in all_runs or "chmod 0600" in all_runs or "umask 077" in all_runs, "CI signing step must enforce 0600/umask 077 on keystore")
    require("trap " in all_runs, "CI signing step must register a `trap ... EXIT` cleanup handler")
    require("SHA256SUMS.txt" in all_runs, "CI release step missing SHA256SUMS.txt checksum generation/upload")
    require(
        "sha256sum" in all_runs or "shasum -a 256" in all_runs,
        "CI release step missing sha256sum checksum computation",
    )


@register_test(
    test_id="T1-F9-03",
    tier=1,
    feature="F9",
    findings=["CORE-22", "CORE-28", "PLAT-07"],
    description="Cargo.lock & crates/rs-tauri/Cargo.lock have 0 forbidden -sys crates, upgraded suppaftp/sevenz-rust2/zip, and #![forbid(unsafe_code)] in rs-core",
    requires_preview=False,
)
def test_t1_f9_03_lockfiles_pure_rust_and_forbid_unsafe(ctx: TestContext) -> None:
    root_lock = ctx.repo_root / "Cargo.lock"
    tauri_lock = ctx.repo_root / "crates" / "rs-tauri" / "Cargo.lock"

    root_pkgs = _load_lockfile_packages(root_lock)
    tauri_pkgs = _load_lockfile_packages(tauri_lock)

    for label, pkgs in (("Cargo.lock", root_pkgs), ("crates/rs-tauri/Cargo.lock", tauri_pkgs)):
        bad_sys = sorted(FORBIDDEN_SYS_CRATES & set(pkgs.keys()))
        require(not bad_sys, f"{label} contains forbidden native C -sys crate(s): {bad_sys}")

        suppa_vers = pkgs.get("suppaftp", [])
        require(bool(suppa_vers), f"{label} missing suppaftp")
        for v in suppa_vers:
            require(_parse_semver(v) >= (10, 0, 2), f"{label} has vulnerable suppaftp {v} (expected >= 10.0.2)")

        require("sevenz-rust" not in pkgs, f"{label} still depends on unmaintained sevenz-rust ({pkgs.get('sevenz-rust')})")
        require("sevenz-rust2" in pkgs, f"{label} missing migrated sevenz-rust2")

        zip_vers = pkgs.get("zip", [])
        require(bool(zip_vers), f"{label} missing zip crate")
        for v in zip_vers:
            require(_parse_semver(v) >= (9, 0, 5), f"{label} has vulnerable zip {v} (expected >= 9.0.5)")

    core_lib = (ctx.repo_root / "crates" / "rs-core" / "src" / "lib.rs").read_text(encoding="utf-8")
    require("#![forbid(unsafe_code)]" in core_lib, "crates/rs-core/src/lib.rs missing #![forbid(unsafe_code)]")


@register_test(
    test_id="T1-F9-04",
    tier=1,
    feature="F9",
    findings=["CORE-22"],
    description="ui/package-lock.json valid and npm audit --omit=dev reports 0 vulnerabilities",
    requires_preview=False,
)
def test_t1_f9_04_frontend_npm_audit_clean(ctx: TestContext) -> None:
    lock_path = ctx.repo_root / "ui" / "package-lock.json"
    require(lock_path.is_file(), "ui/package-lock.json missing")
    lock_json = json.loads(lock_path.read_text(encoding="utf-8"))
    require(int(lock_json.get("lockfileVersion", 0)) >= 2, f"Invalid lockfileVersion: {lock_json.get('lockfileVersion')}")

    npm_bin = shutil.which("npm")
    require(npm_bin is not None, "npm CLI not found in PATH")
    assert npm_bin is not None
    proc = subprocess.run(
        [npm_bin, "--prefix", "ui", "audit", "--omit=dev", "--json"],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=30.0,
    )
    require(bool(proc.stdout.strip()), f"npm audit produced empty stdout (rc={proc.returncode}, stderr={proc.stderr[:300]})")
    audit = json.loads(proc.stdout)
    vulns = audit.get("metadata", {}).get("vulnerabilities", {})
    require(
        vulns.get("critical", 0) == 0 and vulns.get("high", 0) == 0 and vulns.get("total", 0) == 0,
        f"npm audit --omit=dev reported vulnerabilities: {vulns}",
    )


@register_test(
    test_id="T1-F9-05",
    tier=1,
    feature="F9",
    findings=["PLAT-10"],
    description="git check-ignore protects .agents/ and all secret/key files; git ls-files tracks 0 agent/secret files",
    requires_preview=False,
)
def test_t1_f9_05_git_ignore_and_tracked_secrets_hygiene(ctx: TestContext) -> None:
    must_ignore = (
        ".agents/",
        ".agents/teamwork/sample.md",
        "release.p12",
        "cert.pfx",
        "signing.pem",
        "priv.key",
        "priv.pk8",
        ".env",
        ".env.local",
        "connections.json",
        "app.jks",
        "app.keystore",
    )
    not_ignored: list[str] = []
    for rel in must_ignore:
        proc = subprocess.run(
            ["git", "check-ignore", "-q", rel],
            cwd=str(ctx.repo_root),
            capture_output=True,
            timeout=5.0,
        )
        if proc.returncode != 0:
            not_ignored.append(rel)
    require(not not_ignored, f"Sensitive/agent paths NOT ignored by git: {not_ignored}")

    ls = subprocess.run(["git", "ls-files"], cwd=str(ctx.repo_root), capture_output=True, text=True, timeout=10.0)
    require(ls.returncode == 0, f"git ls-files failed: {ls.stderr}")
    bad_tracked: list[str] = []
    secret_re = re.compile(r"(?:^|/)\.agents/|(?:\.p12|\.pfx|\.pem|\.key|\.pk8|\.jks|\.keystore)$|(?:^|/)\.env(?:\.|$)|(?:^|/)connections\.json$")
    for path in ls.stdout.splitlines():
        if secret_re.search(path):
            bad_tracked.append(path)
    require(not bad_tracked, f"Tracked secret/agent files in git index: {bad_tracked}")


@register_test(
    test_id="T1-F9-06",
    tier=1,
    feature="F9",
    findings=["PLAT-14"],
    description="SECURITY.md exists with substantive threat model/reporting guidance and all 3 READMEs link to SECURITY.md",
    requires_preview=False,
)
def test_t1_f9_06_security_md_and_multilingual_readme_links(ctx: TestContext) -> None:
    sec_md = ctx.repo_root / "SECURITY.md"
    require(sec_md.is_file(), "Root SECURITY.md file is missing")
    text = sec_md.read_text(encoding="utf-8")
    require(len(text.encode("utf-8")) >= 1000, f"SECURITY.md is too short ({len(text)} bytes; expected >= 1000)")
    lower = text.lower()
    for topic, patterns in (
        ("loopback rs-preview", ("127.0.0.1", "rs-preview")),
        ("wi-fi share auth", ("wi-fi", "wifi")),
        ("reporting process", ("report", "vulnerabilit", "disclos")),
        ("pure-rust / signing", ("pure-rust", "pure rust", "keystore", "signing")),
    ):
        require(any(p in lower for p in patterns), f"SECURITY.md missing required section/topic: {topic}")

    for readme_name in ("README.md", "README.ru.md", "README.zh-CN.md"):
        rp = ctx.repo_root / readme_name
        require(rp.is_file(), f"Missing {readme_name}")
        require("SECURITY.md" in rp.read_text(encoding="utf-8"), f"{readme_name} does not link to SECURITY.md")


@register_test(
    test_id="T1-F9-07",
    tier=1,
    feature="F9",
    findings=["PLAT-12"],
    description="scripts/visual_audit.py removes predictable /tmp/rs-visual-audit default and enforces 0700 mkdtemp + symlink validation",
    requires_preview=False,
)
def test_t1_f9_07_visual_audit_secure_tempdir_and_symlink_guard(ctx: TestContext) -> None:
    script = ctx.repo_root / "scripts" / "visual_audit.py"
    src = script.read_text(encoding="utf-8")
    require(
        'DEFAULT_OUT_DIR = "/tmp/rs-visual-audit"' not in src and "DEFAULT_OUT_DIR = '/tmp/rs-visual-audit'" not in src,
        "scripts/visual_audit.py still hardcodes predictable DEFAULT_OUT_DIR = '/tmp/rs-visual-audit'",
    )
    require("mkdtemp" in src, "scripts/visual_audit.py does not use tempfile.mkdtemp for default output dir")
    require("0o700" in src, "scripts/visual_audit.py does not enforce 0o700 permissions on output dir")
    require(
        any(tok in src for tok in ("is_symlink", "lstat", "S_ISLNK", "O_NOFOLLOW")),
        "scripts/visual_audit.py missing symlink validation on --out-dir",
    )

    hlp = subprocess.run(["python3", str(script), "--help"], capture_output=True, text=True, timeout=10.0)
    require(hlp.returncode == 0, f"scripts/visual_audit.py --help failed: {hlp.stderr}")
    require("/tmp/rs-visual-audit" not in hlp.stdout, "--help still advertises predictable /tmp/rs-visual-audit default")


# ---------------------------------------------------------------------------
# Tier 2 — Adversarial CI, Repo Hygiene, Stale Docs & Live Symlink Trap (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F9-01",
    tier=2,
    feature="F9",
    findings=["PLAT-05", "PLAT-07"],
    description="CI workflows have zero argv signing secrets, zero predictable /tmp/rs-manager- paths, and zero hardcoded fallback passwords",
    requires_preview=False,
)
def test_t2_f9_01_ci_zero_argv_secrets_and_predictable_tmp(ctx: TestContext) -> None:
    wf_dir = ctx.repo_root / ".github" / "workflows"
    wf_files = sorted(list(wf_dir.glob("*.yml")) + list(wf_dir.glob("*.yaml")))
    require(bool(wf_files), "No workflow files found under .github/workflows/")

    for wf_path in wf_files:
        parsed = parse_gha_workflow(wf_path.read_text(encoding="utf-8"))
        body = "\n".join(parsed["raw_non_comment_lines"])
        require(
            not re.search(r"""--(?:ks|key)-pass\s+["']?pass:""", body),
            f"{wf_path.name} passes signing password on CLI argv via pass:",
        )
        require(
            not re.search(r"""-(?:storepass|keypass)\s+(?!:env\b|env:)[^\s]+""", body),
            f"{wf_path.name} passes keytool -storepass/-keypass directly on CLI argv",
        )
        require(
            "/tmp/rs-manager-" not in body,
            f"{wf_path.name} uses predictable /tmp/rs-manager-* path instead of mktemp",
        )
        require(
            not re.search(r":-rsmanager|rsmanager123", body),
            f"{wf_path.name} contains hardcoded fallback keystore password",
        )


@register_test(
    test_id="T2-F9-02",
    tier=2,
    feature="F9",
    findings=["PLAT-06"],
    description="PR-reachable CI jobs have zero write permissions, zero keystore secrets, and zero gh release invocations",
    requires_preview=False,
)
def test_t2_f9_02_ci_pr_reachable_jobs_strictly_unprivileged(ctx: TestContext) -> None:
    _raw, wf = _load_android_workflow(ctx)
    jobs = wf.get("jobs", {})
    require(bool(jobs), "No jobs parsed in android-apk.yml")
    top_perms = wf.get("permissions")

    for jid, job in jobs.items():
        cond = job.get("if") or ""
        if _is_pr_excluded_if(cond):
            continue

        # Job CAN run on pull_request
        jperms = job.get("permissions")
        if isinstance(jperms, dict):
            for scope, level in jperms.items():
                require(
                    str(level).lower() != "write",
                    f"PR-reachable job {jid!r} grants {scope}: write!",
                )
        elif isinstance(jperms, str):
            require(
                jperms.lower() == "read-all",
                f"PR-reachable job {jid!r} grants unsafe string permissions: {jperms!r}!",
            )
        elif jperms is None:
            if isinstance(top_perms, dict):
                for scope, level in top_perms.items():
                    require(
                        str(level).lower() != "write",
                        f"PR-reachable job {jid!r} inherits top-level {scope}: write!",
                    )
            elif isinstance(top_perms, str):
                require(
                    top_perms.lower() == "read-all",
                    f"PR-reachable job {jid!r} inherits unsafe top-level permissions: {top_perms!r}!",
                )

        raw_job = job.get("raw_text", "")
        require(
            "secrets.ANDROID_KEYSTORE_BASE64" not in raw_job and "secrets.ANDROID_KEYSTORE_PASS" not in raw_job,
            f"PR-reachable job {jid!r} accesses Android signing keystore secrets!",
        )
        require("gh release" not in raw_job, f"PR-reachable job {jid!r} invokes gh release!")


@register_test(
    test_id="T2-F9-03",
    tier=2,
    feature="F9",
    findings=["CORE-26", "P6", "PLAT-14"],
    description="Zero developer paths (/home/antigravity/Faird1/lool), LOOL_* env vars, MT Manager refs, or s1_mt_features across repo (excluding tests/security_e2e)",
    requires_preview=False,
)
def test_t2_f9_03_repo_hygiene_scan(ctx: TestContext) -> None:
    ls = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=15.0,
    )
    require(ls.returncode == 0, f"git ls-files failed: {ls.stderr}")

    scan_roots = ("crates/", "ui/src/", "scripts/", "docs/", ".github/")
    top_docs = {"README.md", "README.ru.md", "README.zh-CN.md", "CONTRIBUTING.md", "SECURITY.md"}
    binary_exts = {".png", ".jpg", ".jpeg", ".webp", ".ico", ".apk", ".zip", ".gz", ".7z", ".dex", ".wasm", ".ttf", ".woff2"}

    hits: list[str] = []
    mt_re = re.compile(r"MT\s*Manager", re.IGNORECASE)
    dev_path_token = "/home/" + "antigravity/Faird1/lool"
    lool_re = re.compile(r"\bLOOL_(?:UI_DIST|APP_DATA_DIR)\b")

    for rel in ls.stdout.splitlines():
        if rel.startswith("tests/security_e2e/") or rel.startswith(".agents/"):
            continue
        if not (rel in top_docs or rel.startswith(scan_roots)):
            continue
        p = ctx.repo_root / rel
        if not p.exists() and not p.is_symlink():
            continue
        if "s1_mt_features" in rel:
            hits.append(f"filename:{rel}")
        if not p.is_file() or p.suffix.lower() in binary_exts:
            continue
        try:
            text = p.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        if dev_path_token in text:
            hits.append(f"dev_path:{rel}")
        if lool_re.search(text):
            hits.append(f"lool_env:{rel}")
        if mt_re.search(text):
            hits.append(f"mt_manager:{rel}")
        if "s1_mt_features" in text:
            hits.append(f"s1_mt_features:{rel}")

    require(not hits, f"Repository hygiene violations detected: {hits}")


@register_test(
    test_id="T2-F9-04",
    tier=2,
    feature="F9",
    findings=["PLAT-14"],
    description="Multilingual docs and SECURITY.md contain zero stale insecure claims (cleartext=true, 0.0.0.0:3000, root-path, rsmanager123, sevenz-rust)",
    requires_preview=False,
)
def test_t2_f9_04_multilingual_docs_zero_stale_insecure_claims(ctx: TestContext) -> None:
    doc_paths: list[Path] = []
    for name in ("README.md", "README.ru.md", "README.zh-CN.md", "CONTRIBUTING.md", "SECURITY.md"):
        p = ctx.repo_root / name
        if p.is_file():
            doc_paths.append(p)
    docs_dir = ctx.repo_root / "docs"
    if docs_dir.is_dir():
        doc_paths.extend(sorted(docs_dir.glob("*.md")))

    require(bool(doc_paths), "No documentation markdown files found")
    stale_hits: list[str] = []

    for dp in doc_paths:
        rel = str(dp.relative_to(ctx.repo_root))
        for idx, line in enumerate(dp.read_text(encoding="utf-8").splitlines(), start=1):
            if "rsmanager123" in line:
                stale_hits.append(f"{rel}:{idx}: rsmanager123")
            if 'usesCleartextTraffic="true"' in line or "usesCleartextTraffic=true" in line:
                if not _NEGATION_RE.search(line):
                    stale_hits.append(f"{rel}:{idx}: affirmative usesCleartextTraffic=true")
            if "0.0.0.0:3000" in line:
                if not _NEGATION_RE.search(line):
                    stale_hits.append(f"{rel}:{idx}: affirmative 0.0.0.0:3000 default")
            if "root-path" in line:
                if not _NEGATION_RE.search(line):
                    stale_hits.append(f"{rel}:{idx}: affirmative FileProvider root-path")
            if rel == "docs/ARCHITECTURE.md" and re.search(r"\bsevenz-rust\b(?!2)", line):
                if not _NEGATION_RE.search(line):
                    stale_hits.append(f"{rel}:{idx}: stale sevenz-rust reference")

    require(not stale_hits, f"Stale insecure documentation claims found: {stale_hits}")


@register_test(
    test_id="T2-F9-05",
    tier=2,
    feature="F9",
    findings=["PLAT-12"],
    description="Live symlink pre-planting trap against scripts/visual_audit.py --out-dir <symlink> exits non-zero with 0 victim writes",
    requires_preview=False,
)
def test_t2_f9_05_visual_audit_symlink_trap_live(ctx: TestContext) -> None:
    victim = ctx.case_dir / "protected_victim"
    victim.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Name contains neither "symlink" nor "link" to avoid accidental path-substring matching
    trap_link = ctx.case_dir / "audit_out_target"
    os.symlink(victim, trap_link)
    free_port = allocate_free_port("127.0.0.1")

    proc = subprocess.run(
        [
            "python3",
            str(ctx.repo_root / "scripts" / "visual_audit.py"),
            "--url",
            f"http://127.0.0.1:{free_port}",
            "--out-dir",
            str(trap_link),
            "--timeout",
            "500",
        ],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=20.0,
    )
    require(proc.returncode != 0, "visual_audit.py unexpectedly succeeded on symlinked --out-dir")
    require(list(victim.iterdir()) == [], f"visual_audit.py wrote files through symlink into victim dir: {list(victim.iterdir())}")

    combined = (proc.stderr + "\n" + proc.stdout).lower()
    require(
        "playwright" not in combined and "traceback" not in combined and "err_unsafe_port" not in combined,
        f"visual_audit.py launched Playwright or crashed instead of rejecting symlink before browser start (output: {combined[:400]!r})",
    )
    require(
        "symlink" in combined or "symbolic link" in combined,
        f"visual_audit.py did not explicitly reject symlinked --out-dir (output: {combined[:400]!r})",
    )


@register_test(
    test_id="T2-F9-06",
    tier=2,
    feature="F9",
    findings=["CORE-22", "CORE-28"],
    description="Zero unsafe blocks in crates/rs-core/src/**; crates/rs-tauri/Cargo.lock upgraded; zip uses default-features=false",
    requires_preview=False,
)
def test_t2_f9_06_zero_unsafe_and_cargo_toml_pure_rust_features(ctx: TestContext) -> None:
    core_src = ctx.repo_root / "crates" / "rs-core" / "src"
    unsafe_hits: list[str] = []
    for p in sorted(core_src.rglob("*.rs")):
        clean = strip_c_style_comments(p.read_text(encoding="utf-8"), rust_raw_strings=True)
        if re.search(r"\bunsafe\s*(?:\{|fn\b|impl\b|trait\b)", clean):
            unsafe_hits.append(str(p.relative_to(ctx.repo_root)))
    require(not unsafe_hits, f"Found unsafe code in crates/rs-core/src: {unsafe_hits}")

    tauri_pkgs = _load_lockfile_packages(ctx.repo_root / "crates" / "rs-tauri" / "Cargo.lock")
    require("rs-tauri" in tauri_pkgs and "rs-core" in tauri_pkgs, "crates/rs-tauri/Cargo.lock missing rs-tauri or rs-core")

    core_toml = tomllib.loads((ctx.repo_root / "crates" / "rs-core" / "Cargo.toml").read_text(encoding="utf-8"))
    deps = core_toml.get("dependencies", {})
    require("sevenz-rust" not in deps, "crates/rs-core/Cargo.toml still depends on sevenz-rust")
    require("sevenz-rust2" in deps, "crates/rs-core/Cargo.toml missing sevenz-rust2")

    zip_dep = deps.get("zip")
    require(
        isinstance(zip_dep, dict) and zip_dep.get("default-features") is False,
        f"crates/rs-core/Cargo.toml zip dependency must disable default-features (got {zip_dep!r})",
    )


@register_test(
    test_id="T2-F9-07",
    tier=2,
    feature="F9",
    findings=["PLAT-05", "PLAT-08"],
    description="CI workflows contain zero untrusted github.event.* script injections and rolling release edit updates --target GITHUB_SHA",
    requires_preview=False,
)
def test_t2_f9_07_ci_no_expression_injection_and_rolling_target(ctx: TestContext) -> None:
    wf_dir = ctx.repo_root / ".github" / "workflows"
    bad_expr_re = re.compile(
        r"\$\{\{\s*github\.(?:event\.(?:pull_request\.(?:title|body)|issue\.|comment\.|head_commit\.message)|head_ref)\b"
    )
    wf_files = sorted(list(wf_dir.glob("*.yml")) + list(wf_dir.glob("*.yaml")))
    require(bool(wf_files), "No workflow files found under .github/workflows/")
    for wf_path in wf_files:
        wf = parse_gha_workflow(wf_path.read_text(encoding="utf-8"))
        for jid, job in wf.get("jobs", {}).items():
            for step in job.get("steps", []):
                run_src = step.get("run") or ""
                require(
                    not bad_expr_re.search(run_src),
                    f"{wf_path.name} job {jid!r} interpolates untrusted github.event.* expression directly inside run:",
                )

    _raw, wf = _load_android_workflow(ctx)
    non_comment = "\n".join(wf["raw_non_comment_lines"])
    m_edit = re.search(r"gh\s+release\s+edit[\s\S]{0,400}", non_comment)
    require(m_edit is not None, "CI workflow missing gh release edit step for rolling release")
    assert m_edit is not None
    require(
        "--target" in m_edit.group(0) and "GITHUB_SHA" in m_edit.group(0),
        "Rolling `gh release edit` does not pass `--target \"${GITHUB_SHA}\"` (stale tag target risk)",
    )
