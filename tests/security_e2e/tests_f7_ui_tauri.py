"""Feature Area F7 — Tauri WebView & Frontend UI Security Tests (T1-T4, U1-U6, 67/67/67 Parity)."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

from .framework import TestContext, register_test, require
from .parsers_util import (
    _extract_brace_block,
    _skip_balanced_parens,
    extract_rs_preview_routes,
    extract_rs_tauri_commands,
    extract_ts_function,
    extract_ui_api_commands,
    parse_csp,
    strip_c_style_comments,
)
from .preview_fixture import extract_preview_token_from_html


def _run_node_bridge_script(repo_root: Path, js_code: str) -> dict:
    node_bin = shutil.which("node")
    require(node_bin is not None, "node CLI not found in PATH for dynamic androidBridge.ts verification")
    assert node_bin is not None
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", js_code],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        timeout=15.0,
    )
    require(
        proc.returncode == 0,
        f"Node execution of ui/src/androidBridge.ts failed (rc={proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}",
    )
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    require(bool(lines), "Node androidBridge test produced no JSON output")
    return json.loads(lines[-1])


def _has_wifi_http_scheme_validator(wifi_src: str) -> bool:
    """Return True if WifiShareModal.tsx implements explicit http/https URL scheme validation."""
    return bool(
        re.search(r"\bnew\s+URL\s*\(", wifi_src)
        or re.search(r"/\^?https\?:\\?/\\?/", wifi_src)
        or re.search(r"""protocol\s*===?\s*["']https?:["']""", wifi_src)
        or (
            re.search(r"""\.startsWith\s*\(\s*["']http://["']\s*\)""", wifi_src)
            and re.search(r"""\.startsWith\s*\(\s*["']https://["']\s*\)""", wifi_src)
        )
    )


# ---------------------------------------------------------------------------
# Tier 1 — Core Tauri & Frontend Security Contracts (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F7-01",
    tier=1,
    feature="F7",
    findings=["T1"],
    description="crates/rs-tauri/tauri.conf.json configures strict non-null Content-Security-Policy",
    requires_preview=False,
)
def test_t1_f7_01_tauri_strict_csp(ctx: TestContext) -> None:
    conf_path = ctx.repo_root / "crates" / "rs-tauri" / "tauri.conf.json"
    conf = json.loads(conf_path.read_text(encoding="utf-8"))
    raw_csp = conf.get("app", {}).get("security", {}).get("csp")
    require(raw_csp is not None and bool(raw_csp), "tauri.conf.json app.security.csp is null or empty")

    csp = parse_csp(raw_csp)
    require("'self'" in csp.get("default-src", []), f"CSP default-src missing 'self': {csp}")
    script_src = csp.get("script-src", [])
    require("'self'" in script_src, f"CSP script-src missing 'self': {csp}")
    require("'unsafe-inline'" not in script_src, f"CSP script-src allows 'unsafe-inline': {csp}")
    for dname, tokens in csp.items():
        require("'unsafe-eval'" not in tokens, f"CSP directive {dname} allows 'unsafe-eval': {csp}")

    require(csp.get("object-src") == ["'none'"], f"CSP object-src != ['\\'none\\'']: {csp.get('object-src')}")
    require(csp.get("base-uri") == ["'none'"], f"CSP base-uri != ['\\'none\\'']: {csp.get('base-uri')}")
    require(csp.get("frame-src") == ["'none'"], f"CSP frame-src != ['\\'none\\'']: {csp.get('frame-src')}")
    require(csp.get("frame-ancestors") == ["'none'"], f"CSP frame-ancestors != ['\\'none\\'']: {csp.get('frame-ancestors')}")
    form_action = csp.get("form-action", [])
    require("'self'" in form_action and "*" not in form_action, f"CSP form-action invalid: {form_action}")

    if "style-src-elem" in csp:
        eff_style_elem = csp["style-src-elem"]
    elif "style-src" in csp:
        eff_style_elem = csp["style-src"]
    else:
        eff_style_elem = csp.get("default-src", [])
    require(
        "'self'" in eff_style_elem and "'unsafe-inline'" not in eff_style_elem,
        f"Effective style-src-elem must contain 'self' and forbid 'unsafe-inline': {eff_style_elem}",
    )

    connect_src = csp.get("connect-src", [])
    has_ipc = any(tok in connect_src for tok in ("ipc:", "http://ipc.localhost", "https://ipc.localhost"))
    require(
        "'self'" in connect_src and has_ipc and "*" not in connect_src,
        f"CSP connect-src must include 'self' + Tauri IPC without '*': {connect_src}",
    )


@register_test(
    test_id="T1-F7-02",
    tier=1,
    feature="F7",
    findings=["T2"],
    description="tauri.conf.json disables withGlobalTauri, enables freezePrototype, and keeps minimal capabilities",
    requires_preview=False,
)
def test_t1_f7_02_tauri_global_freeze_and_capabilities(ctx: TestContext) -> None:
    conf_path = ctx.repo_root / "crates" / "rs-tauri" / "tauri.conf.json"
    conf = json.loads(conf_path.read_text(encoding="utf-8"))
    app_cfg = conf.get("app", {})
    sec_cfg = app_cfg.get("security", {})

    require(
        bool(app_cfg.get("withGlobalTauri", False)) is False,
        f"tauri.conf.json app.withGlobalTauri must be false, got {app_cfg.get('withGlobalTauri')!r}",
    )
    require(
        sec_cfg.get("freezePrototype") is True,
        f"tauri.conf.json app.security.freezePrototype must be true, got {sec_cfg.get('freezePrototype')!r}",
    )

    cap_path = ctx.repo_root / "crates" / "rs-tauri" / "capabilities" / "default.json"
    cap = json.loads(cap_path.read_text(encoding="utf-8"))
    require(cap.get("windows") == ["main"], f"capabilities/default.json windows must be ['main'], got {cap.get('windows')}")
    perms = cap.get("permissions", [])
    require(perms == ["core:default"], f"capabilities/default.json permissions must stay minimal ['core:default'], got {perms}")


@register_test(
    test_id="T1-F7-03",
    tier=1,
    feature="F7",
    findings=["T3", "T4"],
    description="crates/rs-tauri/src/lib.rs enforces on_navigation allowlist, 0700 app_data_dir, set_app_data_dir, and zero set_var",
    requires_preview=False,
)
def test_t1_f7_03_tauri_lib_on_navigation_and_private_data_dir(ctx: TestContext) -> None:
    lib_path = ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs"
    clean = strip_c_style_comments(lib_path.read_text(encoding="utf-8"), rust_raw_strings=True)

    require(".on_navigation(" in clean, "crates/rs-tauri/src/lib.rs is missing .on_navigation(...) origin allowlist")
    require(
        "tauri.localhost" in clean and ("tauri" in clean),
        "on_navigation handler does not reference trusted tauri.localhost origin",
    )
    require(
        not re.search(r"\b(?:std::)?env::set_var\s*\(", clean),
        "crates/rs-tauri/src/lib.rs still calls unsafe std::env::set_var(...) in setup()",
    )
    require(
        "set_app_data_dir(" in clean,
        "crates/rs-tauri/src/lib.rs does not call rs_core::set_app_data_dir(...)",
    )
    require(
        ("ensure_private_dir(" in clean) or ("0o700" in clean),
        "crates/rs-tauri/src/lib.rs does not enforce 0o700 permissions on app_data_dir",
    )


@register_test(
    test_id="T1-F7-04",
    tier=1,
    feature="F7",
    findings=["U1"],
    description="eruda removed from production dependencies, ui/dist/assets/, and gated strictly behind import.meta.env.DEV",
    requires_preview=False,
)
def test_t1_f7_04_eruda_removed_from_production(ctx: TestContext) -> None:
    pkg = json.loads((ctx.repo_root / "ui" / "package.json").read_text(encoding="utf-8"))
    deps = pkg.get("dependencies", {})
    require("eruda" not in deps, "eruda is still listed in ui/package.json production dependencies")

    dist_dir = ctx.ui_dist
    require((dist_dir / "index.html").is_file(), f"ui/dist/index.html missing at {dist_dir}")
    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        eruda_files = [p.name for p in assets_dir.iterdir() if "eruda" in p.name.lower()]
        require(not eruda_files, f"Production ui/dist/assets/ still ships eruda bundle(s): {eruda_files}")

    dist_hits: list[str] = []
    for p in dist_dir.rglob("*"):
        if p.is_file() and p.suffix.lower() in (".js", ".mjs", ".html"):
            if "eruda" in p.read_text(encoding="utf-8", errors="replace").lower():
                dist_hits.append(str(p.relative_to(dist_dir)))
    require(not dist_hits, f"Production ui/dist/ contains 'eruda' references in: {dist_hits}")

    src_dir = ctx.repo_root / "ui" / "src"
    for p in sorted(src_dir.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in (".ts", ".tsx", ".js", ".jsx"):
            continue
        clean = strip_c_style_comments(p.read_text(encoding="utf-8", errors="replace"))
        require(
            not re.search(r"""import\s+[^;]*\bfrom\s+["']eruda["']""", clean),
            f"{p.relative_to(ctx.repo_root)} has static production import of eruda",
        )
        if re.search(r"""import\s*\(\s*["']eruda["']\s*\)""", clean):
            require(
                "import.meta.env.DEV" in clean,
                f"{p.relative_to(ctx.repo_root)} dynamically imports eruda without import.meta.env.DEV guard",
            )


@register_test(
    test_id="T1-F7-05",
    tier=1,
    feature="F7",
    findings=["U2"],
    description="Zero JSX <style> and zero createElement('style') in ui/src/**; static CSS bundled in ui/dist/assets/",
    requires_preview=False,
)
def test_t1_f7_05_zero_inline_style_injection_static_css_bundle(ctx: TestContext) -> None:
    src_dir = ctx.repo_root / "ui" / "src"
    jsx_style_hits: list[str] = []
    create_el_hits: list[str] = []
    css_src_files: list[Path] = []

    for p in sorted(src_dir.rglob("*")):
        if not p.is_file():
            continue
        if p.suffix.lower() == ".css":
            css_src_files.append(p)
            continue
        if p.suffix.lower() not in (".ts", ".tsx", ".js", ".jsx"):
            continue
        clean = strip_c_style_comments(p.read_text(encoding="utf-8", errors="replace"))
        rel = str(p.relative_to(ctx.repo_root))
        if re.search(r"<style\b", clean):
            jsx_style_hits.append(rel)
        if re.search(r"""createElement\s*\(\s*["']style["']\s*\)""", clean):
            create_el_hits.append(rel)

    require(not jsx_style_hits, f"Inline JSX <style> tags remain in {len(jsx_style_hits)} files: {jsx_style_hits}")
    require(
        not create_el_hits,
        f"document.createElement('style') injections remain in {len(create_el_hits)} files: {create_el_hits}",
    )
    require(bool(css_src_files), "No static .css source files found under ui/src/")

    assets_dir = ctx.ui_dist / "assets"
    css_bundles = [p for p in assets_dir.glob("*.css") if p.stat().st_size > 1024] if assets_dir.is_dir() else []
    require(bool(css_bundles), f"No non-empty bundled .css (>1 KiB) found under {assets_dir}")


@register_test(
    test_id="T1-F7-06",
    tier=1,
    feature="F7",
    findings=["T1", "P2"],
    description="Exact 4-way 67/67/67 snake_case command parity across rs-preview, rs-tauri fns, generate_handler!, and ui/src/api.ts",
    requires_preview=False,
)
def test_t1_f7_06_command_parity_67_67_67(ctx: TestContext) -> None:
    preview_rs = (ctx.repo_root / "crates" / "rs-preview" / "src" / "main.rs").read_text(encoding="utf-8")
    tauri_rs = (ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs").read_text(encoding="utf-8")
    api_ts = (ctx.repo_root / "ui" / "src" / "api.ts").read_text(encoding="utf-8")

    preview_routes = extract_rs_preview_routes(preview_rs)
    tauri_fn_cmds, tauri_handler_cmds = extract_rs_tauri_commands(tauri_rs)
    ui_api_cmds = extract_ui_api_commands(api_ts)

    for label, s in (
        ("rs-preview routes", preview_routes),
        ("rs-tauri #[tauri::command] fns", tauri_fn_cmds),
        ("rs-tauri generate_handler!", tauri_handler_cmds),
        ("ui/src/api.ts callCommand", ui_api_cmds),
    ):
        require(len(s) == 67, f"{label} expected 67 commands, got {len(s)}")
        bad_names = [n for n in s if not re.fullmatch(r"[a-z][a-z0-9_]*", n)]
        require(not bad_names, f"{label} has non-snake_case command names: {bad_names}")

    require(
        preview_routes == tauri_fn_cmds == tauri_handler_cmds == ui_api_cmds,
        "Command parity drift detected between rs-preview, rs-tauri, and ui/src/api.ts",
        details={
            "preview_only": sorted(preview_routes - ui_api_cmds),
            "tauri_fn_diff": sorted(tauri_fn_cmds ^ tauri_handler_cmds),
            "ui_only": sorted(ui_api_cmds - preview_routes),
        },
    )


@register_test(
    test_id="T1-F7-07",
    tier=1,
    feature="F7",
    findings=["U3", "U4"],
    description="WifiShareModal URL/rel/auth hardening, NetworkModal no /tmp default + has_password, ApkSignCloneTab key hygiene",
    requires_preview=False,
)
def test_t1_f7_07_modal_security_contracts(ctx: TestContext) -> None:
    wifi_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "WifiShareModal.tsx").read_text(encoding="utf-8")
    )
    require(
        _has_wifi_http_scheme_validator(wifi_src),
        "WifiShareModal.tsx lacks http/https URL scheme validation",
    )
    require(
        "noopener" in wifi_src and "noreferrer" in wifi_src,
        "WifiShareModal.tsx external links missing rel='noopener noreferrer'",
    )
    require("auth_token" in wifi_src, "WifiShareModal.tsx does not display/handle WifiShareStatus.auth_token")

    net_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "NetworkModal.tsx").read_text(encoding="utf-8")
    )
    require(
        not re.search(r"""useState\s*\(\s*["']/tmp["']\s*\)""", net_src),
        "NetworkModal.tsx still defaults download directory to world-readable '/tmp'",
    )
    require(
        'autoComplete="current-password"' not in net_src and "autoComplete='current-password'" not in net_src,
        "NetworkModal.tsx still uses autoComplete='current-password'",
    )
    require("has_password" in net_src, "NetworkModal.tsx does not implement has_password password-preserve UX")

    apk_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "apk" / "ApkSignCloneTab.tsx").read_text(encoding="utf-8")
    )
    require(
        "spellCheck={false}" in apk_src and ('autoComplete="off"' in apk_src or "autoComplete='off'" in apk_src),
        "ApkSignCloneTab.tsx missing spellCheck={false} and autoComplete='off' on private key textarea",
    )
    require(
        'setKeyPem("")' in apk_src or "setKeyPem('')" in apk_src,
        "ApkSignCloneTab.tsx never clears keyPem state after signing/close",
    )


@register_test(
    test_id="T1-F7-08",
    tier=1,
    feature="F7",
    findings=["U6"],
    description="Dynamic Node 22 happy-path and graceful-degradation behavioral test of ui/src/androidBridge.ts",
    requires_preview=False,
)
def test_t1_f7_08_android_bridge_happy_path_node(ctx: TestContext) -> None:
    js = r"""
const calls = [];
globalThis.window = {
  AndroidBridge: {
    installApk(path, useShizuku) {
      calls.push(["installApk", path, useShizuku]);
      return JSON.stringify({ ok: true, method: "intent" });
    },
    openWithSystem(path, mime) {
      calls.push(["openWithSystem", path, mime]);
      return JSON.stringify({ ok: true });
    },
    shareFiles(pathsJson) {
      calls.push(["shareFiles", pathsJson]);
      return JSON.stringify({ ok: true });
    },
    setSystemBarStyle(top, nav, light) {
      calls.push(["setSystemBarStyle", top, nav, light]);
    },
  },
};
const mod = await import("./ui/src/androidBridge.ts");
const rInstall = mod.installApkNative("/storage/emulated/0/app.apk", false);
const rOpen = mod.openWithSystem("/storage/emulated/0/doc.pdf", "application/pdf");
const rShare = mod.shareFilesNative(["/storage/emulated/0/a.txt"]);
mod.setSystemBarStyle("#1C2026", "#F0F4F9", true);

// Test graceful degradation when AndroidBridge is absent
globalThis.window = {};
const rNoBridgeInstall = mod.installApkNative("/storage/emulated/0/app.apk", false);
const rNoBridgeOpen = mod.openWithSystem("/storage/emulated/0/doc.pdf", "application/pdf");
const rNoBridgeShare = mod.shareFilesNative(["/storage/emulated/0/a.txt"]);
const rNoBridgeColors = mod.getSystemMaterialYouColors();
console.log(JSON.stringify({
  calls,
  rInstall,
  rOpen,
  rShare,
  rNoBridgeInstall,
  rNoBridgeOpen,
  rNoBridgeShare,
  rNoBridgeColors,
}));
"""
    out = _run_node_bridge_script(ctx.repo_root, js)
    require(out["rInstall"].get("ok") is True and out["rInstall"].get("method") == "intent", f"installApkNative happy path failed: {out['rInstall']}")
    require(out["rOpen"].get("ok") is True, f"openWithSystem happy path failed: {out['rOpen']}")
    require(out["rShare"].get("ok") is True, f"shareFilesNative happy path failed: {out['rShare']}")
    require(len(out["calls"]) == 4, f"Expected 4 native bridge calls, got {out['calls']}")
    require(out["rNoBridgeInstall"].get("ok") is False, "Missing bridge install should degrade to ok:false")
    require(out["rNoBridgeOpen"].get("ok") is False, "Missing bridge open should degrade to ok:false")
    require(out["rNoBridgeShare"].get("ok") is False, "Missing bridge share should degrade to ok:false")
    require(out["rNoBridgeColors"].get("available") is False, "Missing bridge colors should degrade to available:false")


# ---------------------------------------------------------------------------
# Tier 2 — Adversarial Frontend, CSP Runtime & Bridge Boundary Tests (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F7-01",
    tier=2,
    feature="F7",
    findings=["T1", "T2", "T3"],
    description="CSP forbids wildcards/unsafe schemes; rs-tauri on_navigation gates localhost to debug_assertions and fails closed",
    requires_preview=False,
)
def test_t2_f7_01_csp_wildcards_and_on_navigation_fail_closed(ctx: TestContext) -> None:
    conf = json.loads((ctx.repo_root / "crates" / "rs-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    raw_csp = conf.get("app", {}).get("security", {}).get("csp")
    require(bool(raw_csp), "tauri.conf.json app.security.csp is null/empty")
    csp = parse_csp(raw_csp)

    for directive in ("default-src", "script-src", "connect-src", "frame-src", "object-src"):
        tokens = csp.get(directive, [])
        require("*" not in tokens, f"CSP {directive} contains wildcard '*': {tokens}")
    script_src = csp.get("script-src", [])
    for bad_tok in ("data:", "blob:", "http:", "https:"):
        require(bad_tok not in script_src, f"CSP script-src permits unsafe scheme {bad_tok}: {script_src}")

    clean = strip_c_style_comments(
        (ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs").read_text(encoding="utf-8"),
        rust_raw_strings=True,
    )
    require(".on_navigation(" in clean, "rs-tauri/src/lib.rs missing .on_navigation(")
    if re.search(r'"localhost"|"127\.0\.0\.1"|http://localhost|http://127\.0\.0\.1', clean):
        require(
            "debug_assertions" in clean,
            "rs-tauri/src/lib.rs allows localhost/127.0.0.1 navigation without #[cfg(debug_assertions)] / cfg!(debug_assertions) guard",
        )
    require(
        not re.search(r"_\s*=>\s*true", clean),
        "rs-tauri/src/lib.rs contains wildcard fail-open `_ => true` match arm",
    )


@register_test(
    test_id="T2-F7-02",
    tier=2,
    feature="F7",
    findings=["U1"],
    description="Production ui/dist/** contains zero eruda, zero eval(, zero new Function(, and zero inline <script> body",
    requires_preview=False,
)
def test_t2_f7_02_dist_zero_eval_new_function_inline_script(ctx: TestContext) -> None:
    dist_dir = ctx.ui_dist
    index_html = dist_dir / "index.html"
    require(index_html.is_file(), f"Missing {index_html}")

    for p in sorted(dist_dir.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in (".js", ".mjs", ".html"):
            continue
        text = p.read_text(encoding="utf-8", errors="replace")
        rel = str(p.relative_to(dist_dir))
        require("eruda" not in text.lower(), f"ui/dist/{rel} contains 'eruda'")
        require(not re.search(r"\beval\s*\(", text), f"ui/dist/{rel} contains eval(")
        require(not re.search(r"\bnew\s+Function\s*\(", text), f"ui/dist/{rel} contains new Function(")

    html = index_html.read_text(encoding="utf-8", errors="replace")
    for m in re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.IGNORECASE | re.DOTALL):
        attrs, body = m.group(1), m.group(2).strip()
        require(
            body == "" and bool(re.search(r"\bsrc\s*=", attrs, re.IGNORECASE)),
            f"ui/dist/index.html contains inline <script> body: {body[:120]!r}",
        )


@register_test(
    test_id="T2-F7-03",
    tier=2,
    feature="F7",
    findings=["U2", "P3"],
    description="Live rs-preview + visual_audit.py --strict against ui/dist verifies strict CSP, zero console/page errors, zero inline styles/eruda",
    requires_preview=True,
)
def test_t2_f7_03_live_preview_visual_audit_strict_csp(ctx: TestContext) -> None:
    require((ctx.ui_dist / "index.html").is_file(), f"ui/dist/index.html missing at {ctx.ui_dist}")
    audit_out = ctx.case_dir / "visual_out"

    with ctx.spawn_custom_preview(ui_dist=ctx.ui_dist) as srv:
        r_root = srv.raw_get("/")
        require(r_root.status_code == 200, f"GET / returned {r_root.status_code}")
        csp_hdr = r_root.header("Content-Security-Policy")
        require(bool(csp_hdr), "Live rs-preview GET / missing Content-Security-Policy header")
        tok = extract_preview_token_from_html(r_root.text())
        require(tok is not None and len(tok) >= 64, "Live rs-preview GET / missing rs-preview-token meta tag")

        # Verify ui/src has zero inline <style> / createElement('style') and dist has zero eruda
        for p in sorted((ctx.repo_root / "ui" / "src").rglob("*")):
            if p.is_file() and p.suffix.lower() in (".ts", ".tsx"):
                clean = strip_c_style_comments(p.read_text(encoding="utf-8", errors="replace"))
                require(not re.search(r"<style\b", clean), f"Inline <style> remains in {p.name}")
                require(not re.search(r"""createElement\s*\(\s*["']style["']\s*\)""", clean), f"createElement('style') remains in {p.name}")

        for p in sorted(ctx.ui_dist.rglob("*.js")):
            require("eruda" not in p.read_text(encoding="utf-8", errors="replace").lower(), f"eruda found in {p.name}")

        # Run scripts/visual_audit.py --strict via stdlib subprocess (ZERO playwright import here!)
        proc = subprocess.run(
            [
                "python3",
                str(ctx.repo_root / "scripts" / "visual_audit.py"),
                "--url",
                f"http://127.0.0.1:{srv.port}",
                "--out-dir",
                str(audit_out),
                "--strict",
            ],
            cwd=str(ctx.repo_root),
            capture_output=True,
            text=True,
            timeout=90.0,
        )
        require(
            proc.returncode == 0,
            f"scripts/visual_audit.py --strict failed (rc={proc.returncode}): {proc.stderr[:400] or proc.stdout[:400]}",
        )
        report = json.loads(proc.stdout)
        require(report.get("overall_pass") is True, f"visual_audit overall_pass is False: {report.get('assertions')}")
        require(
            report.get("assertions", {}).get("console_errors", {}).get("count", 1) == 0,
            f"Browser console/CSP errors observed: {report.get('assertions', {}).get('console_errors')}",
        )
        require(
            report.get("assertions", {}).get("page_errors", {}).get("count", 1) == 0,
            f"Browser page errors observed: {report.get('assertions', {}).get('page_errors')}",
        )


@register_test(
    test_id="T2-F7-04",
    tier=2,
    feature="F7",
    findings=["U3"],
    description="WifiShareModal rejects raw href={url} without http/https filter; MediaViewerModal enforces safe MIME allowlist and atob byte cap",
    requires_preview=False,
)
def test_t2_f7_04_wifi_href_and_media_mime_atob_guards(ctx: TestContext) -> None:
    wifi_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "WifiShareModal.tsx").read_text(encoding="utf-8")
    )
    require(
        _has_wifi_http_scheme_validator(wifi_src),
        "WifiShareModal.tsx missing explicit http:/https: scheme allowlist",
    )
    if re.search(r"href\s*=\s*\{\s*url\s*\}", wifi_src):
        # Allow `<a href={url}>` ONLY when URLs are pre-filtered (e.g. safeUrls.map / urls.filter)
        # or explicitly validated inside the `.map((url) => ...)` callback before rendering `href={url}`.
        m_raw_map = re.search(
            r"\bstatus(?:\?)?\.urls\.map\s*\(\s*\(?\s*url\b[\s\S]{0,600}?href\s*=\s*\{\s*url\s*\}",
            wifi_src,
        )
        if m_raw_map:
            has_inline_guard = bool(
                re.search(
                    r"\b(?:isSafe|safeUrl|validateUrl|sanitizeUrl|isValid|isHttp)\w*\s*\("
                    r"|\bnew\s+URL\s*\("
                    r"|\.test\s*\(\s*url\b"
                    r"""|\.startsWith\s*\(\s*["']https?://""",
                    m_raw_map.group(0),
                )
            )
            require(
                has_inline_guard,
                "WifiShareModal.tsx maps raw status.urls directly into <a href={url}> without per-URL scheme validation",
            )
        else:
            has_prefilter = bool(
                re.search(r"\.filter\s*\(|(?:safe|valid|filtered|allowed)Urls\b", wifi_src)
            )
            require(
                has_prefilter,
                "WifiShareModal.tsx renders <a href={url}> without pre-filtering or validating URLs",
            )

    media_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "MediaViewerModal.tsx").read_text(encoding="utf-8")
    )
    resolve_fn = extract_ts_function(media_src, "resolveMimeType") or ""
    m_data_uri = re.search(r"\bconst\s+dataUri\s*=\s*useMemo\s*\(", media_src)
    data_uri_block = media_src[m_data_uri.start() : m_data_uri.start() + 600] if m_data_uri else ""
    mime_flow = resolve_fn + "\n" + data_uri_block
    require(bool(mime_flow.strip()), "MediaViewerModal.tsx missing resolveMimeType/dataUri flow")

    # Scope MIME guard strictly to resolveMimeType/dataUri flow (NO baseline image/png|audio/mpeg|image/svg+xml tautologies)
    has_mime_guard = bool(
        re.search(
            r"\b(?:SAFE_[A-Z0-9_]*MIME[A-Z0-9_]*|ALLOWED_[A-Z0-9_]*MIME[A-Z0-9_]*|MIME_ALLOWLIST"
            r"|BLOCKED_[A-Z0-9_]*MIME[A-Z0-9_]*|FORBIDDEN_[A-Z0-9_]*MIME[A-Z0-9_]*"
            r"|sanitize[A-Za-z0-9_]*Mime[A-Za-z0-9_]*|validate[A-Za-z0-9_]*Mime[A-Za-z0-9_]*"
            r"|isSafe[A-Za-z0-9_]*Mime[A-Za-z0-9_]*|safe[A-Za-z0-9_]*Mime[A-Za-z0-9_]*"
            r"|isAllowed[A-Za-z0-9_]*Mime[A-Za-z0-9_]*)\b",
            mime_flow,
        )
        or re.search(r"text/html|application/javascript|text/javascript", mime_flow, re.IGNORECASE)
        or re.search(r"""!==?\s*["']image/svg\+xml["']""", mime_flow, re.IGNORECASE)
        or re.search(r"/\^(?:\(\?:)?(?:image|audio|video|font)\b[^/\n]*(?:audio|video|font)[^/\n]*/", mime_flow)
    )
    require(
        has_mime_guard,
        "MediaViewerModal.tsx lacks explicit safe MIME allowlist/sanitizer applied before data: URI construction",
    )

    # Check font base64/decoded size cap inside base64ToArrayBuffer or its font-loader caller
    b64_fn = extract_ts_function(media_src, "base64ToArrayBuffer") or ""
    m_font_eff = re.search(r"""mediaKind\s*!==\s*["']font["'][\s\S]{0,1600}""", media_src)
    font_scope = b64_fn + "\n" + (m_font_eff.group(0) if m_font_eff else "")
    has_atob_cap = bool(
        re.search(
            r"\b(?:MAX_FONT[A-Z0-9_]*|maxFont[A-Za-z0-9_]*|MAX_BASE64[A-Z0-9_]*|maxBase64[A-Za-z0-9_]*)\b"
            r"|(?:base64|data_base64|decoded|binary)\.length\s*(?:>|>=)",
            font_scope,
        )
    )
    require(has_atob_cap, "MediaViewerModal.tsx lacks base64/decoded size cap before window.atob(...)")


@register_test(
    test_id="T2-F7-05",
    tier=2,
    feature="F7",
    findings=["U4"],
    description="ui/src/types.ts exposes has_password; NetworkModal preserves password; ApkSignCloneTab never persists keyPem and clears on unmount",
    requires_preview=False,
)
def test_t2_f7_05_types_network_modal_and_apk_key_hygiene(ctx: TestContext) -> None:
    types_src = strip_c_style_comments((ctx.repo_root / "ui" / "src" / "types.ts").read_text(encoding="utf-8"))
    require(
        bool(re.search(r"has_password\??\s*:\s*boolean", types_src)),
        "ui/src/types.ts NetConnectionConfig is missing has_password?: boolean",
    )

    net_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "NetworkModal.tsx").read_text(encoding="utf-8")
    )
    require(
        bool(re.search(r"""autoComplete\s*=\s*["'](?:new-password|off)["']""", net_src)),
        "NetworkModal.tsx password input must set autoComplete='new-password' or 'off'",
    )
    require("has_password" in net_src, "NetworkModal.tsx missing has_password password-preserve logic")

    apk_src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "apk" / "ApkSignCloneTab.tsx").read_text(encoding="utf-8")
    )
    require(
        "localStorage" not in apk_src and "sessionStorage" not in apk_src,
        "ApkSignCloneTab.tsx must never store private key PEM in localStorage/sessionStorage",
    )
    require(
        "useEffect" in apk_src and ('setKeyPem("")' in apk_src or "setKeyPem('')" in apk_src),
        "ApkSignCloneTab.tsx missing unmount/cleanup clearing of keyPem state",
    )


@register_test(
    test_id="T2-F7-06",
    tier=2,
    feature="F7",
    findings=["U5"],
    description="CodeEditorModal regex search enforces pattern length cap, debounce, and match/time budget against ReDoS",
    requires_preview=False,
)
def test_t2_f7_06_code_editor_redos_protections(ctx: TestContext) -> None:
    src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "CodeEditorModal.tsx").read_text(encoding="utf-8")
    )
    build_fn = extract_ts_function(src, "buildSearchRegex") or ""
    require(bool(build_fn), "CodeEditorModal.tsx missing buildSearchRegex function")
    find_fn = extract_ts_function(src, "findAllMatches") or ""
    require(bool(find_fn), "CodeEditorModal.tsx missing findAllMatches function")

    # Pattern length cap scoped to buildSearchRegex or explicit search query/pattern variables
    # (never matches unrelated baseline `head.length > 1` or `matches.length > 0`)
    has_len_cap = bool(
        re.search(
            r"\bMAX_[A-Z0-9_]*(?:REGEX|PATTERN|QUERY)\b"
            r"|(?:query|pattern|source|findQuery|debouncedQuery|searchQuery)\.length\s*(?:>|>=)\s*(?:\d+|[A-Z_][A-Z0-9_]*)",
            build_fn,
        )
        or re.search(
            r"\bMAX_[A-Z0-9_]*(?:REGEX|PATTERN|QUERY)\b"
            r"|(?:findQuery|debouncedQuery|searchQuery|regexPattern|searchPattern)\.length\s*(?:>|>=)\s*(?:\d+|[A-Z_][A-Z0-9_]*)",
            src,
        )
    )
    has_debounce = bool(re.search(r"setTimeout\s*\(|useDeferredValue\s*\(", src))
    # Match/iteration/time budget scoped strictly inside findAllMatches
    # (never matches baseline `Date.now()` in pushHistoryValue undo history at L773)
    has_budget = bool(
        re.search(
            r"\b(?:MAX_MATCH[A-Z0-9_]*|MAX_ITER[A-Z0-9_]*|MAX_STEPS[A-Z0-9_]*|MAX_SEARCH_[A-Z0-9_]*|MAX_REGEX_[A-Z0-9_]*"
            r"|maxIterations|maxSteps|timeBudget|deadline)\b"
            r"|performance\.now\s*\(|Date\.now\s*\(",
            find_fn,
        )
    )

    require(has_len_cap, "CodeEditorModal.tsx lacks regex pattern length cap in buildSearchRegex / query handling")
    require(has_debounce, "CodeEditorModal.tsx lacks debouncing/useDeferredValue for regex search")
    require(has_budget, "CodeEditorModal.tsx lacks bounded match/iteration/time budget inside findAllMatches")


@register_test(
    test_id="T2-F7-07",
    tier=2,
    feature="F7",
    findings=["U6"],
    description="Dynamic Node 22 adversarial test: androidBridge.ts blocks NUL, !/, net://, empty paths, and invalid hex with 0 native calls",
    requires_preview=False,
)
def test_t2_f7_07_android_bridge_adversarial_inputs_blocked_node(ctx: TestContext) -> None:
    js = r"""
const calls = [];
globalThis.window = {
  AndroidBridge: {
    installApk(path, useShizuku) { calls.push(["installApk", path, useShizuku]); return JSON.stringify({ ok: true }); },
    openWithSystem(path, mime) { calls.push(["openWithSystem", path, mime]); return JSON.stringify({ ok: true }); },
    shareFiles(pathsJson) { calls.push(["shareFiles", pathsJson]); return JSON.stringify({ ok: true }); },
    setSystemBarStyle(top, nav, light) { calls.push(["setSystemBarStyle", top, nav, light]); },
  },
};
const mod = await import("./ui/src/androidBridge.ts");
const pathResults = [
  ["install_nul", mod.installApkNative("/sdcard/a\x00.apk", false)],
  ["open_nul", mod.openWithSystem("/sdcard/a\x00.txt", "text/plain")],
  ["share_nul", mod.shareFilesNative(["/sdcard/a\x00.txt"])],
  ["install_vfs", mod.installApkNative("/sdcard/pkg.zip!/evil.apk", true)],
  ["open_vfs", mod.openWithSystem("/sdcard/a.apk!/AndroidManifest.xml", "text/xml")],
  ["share_vfs", mod.shareFilesNative(["/sdcard/a.zip!/x"])],
  ["install_net", mod.installApkNative("net://conn1/evil.apk", false)],
  ["open_net", mod.openWithSystem("net://conn1/f.txt", "text/plain")],
  ["share_net", mod.shareFilesNative(["net://conn1/f.txt"])],
  ["install_empty", mod.installApkNative("   ", false)],
  ["open_empty", mod.openWithSystem("", "text/plain")],
  ["share_empty", mod.shareFilesNative([])],
  ["share_blank_item", mod.shareFilesNative(["   "])],
];
mod.setSystemBarStyle("javascript:alert(1)", "#112233", true);
mod.setSystemBarStyle("#12345", "#112233", false);
mod.setSystemBarStyle("#GGGGGG", "#112233", true);
mod.setSystemBarStyle("#112233", "red;background:url(x)", false);
console.log(JSON.stringify({ calls, pathResults }));
"""
    out = _run_node_bridge_script(ctx.repo_root, js)
    require(
        len(out["calls"]) == 0,
        f"Adversarial inputs bypassed ui/src/androidBridge.ts and invoked native bridge {len(out['calls'])} time(s): {out['calls'][:6]}",
        details={"native_calls": out["calls"]},
    )
    for label, res in out["pathResults"]:
        require(
            isinstance(res, dict) and res.get("ok") is False and bool(res.get("error")),
            f"{label}: expected {{ok: false, error: '...'}}, got {res!r}",
        )


@register_test(
    test_id="T2-F7-08",
    tier=2,
    feature="F7",
    findings=["U6"],
    description="TerminalModal enforces NUL cwd guard and never silently falls back from Shizuku to unprivileged shell",
    requires_preview=False,
)
def test_t2_f7_08_terminal_modal_nul_and_shizuku_fallback(ctx: TestContext) -> None:
    src = strip_c_style_comments(
        (ctx.repo_root / "ui" / "src" / "tools" / "TerminalModal.tsx").read_text(encoding="utf-8")
    )
    has_nul_guard = bool(re.search(r"""\\0|\\u0000|\\x00""", src))
    require(has_nul_guard, "TerminalModal.tsx lacks NUL byte guard on cwd/command")

    # Extract strictly the control flow between execShizukuCommand(...) and run_shell_command(...)
    m_between = re.search(r"execShizukuCommand\s*\([\s\S]*?(?=run_shell_command\s*\()", src)
    require(
        m_between is not None,
        "TerminalModal.tsx missing execShizukuCommand(...) block preceding run_shell_command(...)",
    )
    assert m_between is not None
    between = m_between.group(0)

    prefix = src[max(0, m_between.start() - 80) : m_between.start()]
    m_var = re.search(r"(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*$", prefix)
    var_name = m_var.group(1) if m_var else "shzRes"
    handler_re = re.compile(r"\b(?:onNotify|return|throw|setEntries|setError|setWarning)\b")

    has_explicit_null_handling = False

    # Case 1: explicit null-first branch `if (shzRes === null)` / `if (!shzRes)`
    m_null_if = re.search(
        rf"\bif\s*\(\s*(?:!\s*{re.escape(var_name)}\b|{re.escape(var_name)}\s*===?\s*null\b|null\s*===?\s*{re.escape(var_name)}\b)",
        between,
    )
    if m_null_if:
        open_p = between.find("(", m_null_if.start())
        after_cond = _skip_balanced_parens(between, open_p)
        rest = between[after_cond:].lstrip()
        null_branch = _extract_brace_block(rest, 0) if rest.startswith("{") else rest.split("\n", 1)[0]
        if handler_re.search(null_branch):
            has_explicit_null_handling = True

    # Case 2: non-null-first branch `if (shzRes !== null) { ... }` — inspect ONLY the code AFTER the success block
    if not has_explicit_null_handling:
        m_ok_if = re.search(
            rf"\bif\s*\(\s*(?:{re.escape(var_name)}\s*!==?\s*null\b|null\s*!==?\s*{re.escape(var_name)}\b|{re.escape(var_name)}\s*\))",
            between,
        )
        if m_ok_if:
            open_p = between.find("(", m_ok_if.start())
            after_cond = _skip_balanced_parens(between, open_p)
            open_b = between.find("{", after_cond)
            if open_b != -1:
                ok_block = _extract_brace_block(between, open_b)
                after_success = between[open_b + len(ok_block) :]
                if handler_re.search(after_success):
                    has_explicit_null_handling = True

    require(
        has_explicit_null_handling,
        "TerminalModal.tsx silently falls through from null execShizukuCommand(...) to run_shell_command without warning/abort/return",
    )
