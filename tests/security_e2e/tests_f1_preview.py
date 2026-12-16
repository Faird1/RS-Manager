"""Feature Area F1 — rs-preview HTTP Bridge Security Tests (P1, P2, P3, P4, P6)."""

from __future__ import annotations

import concurrent.futures
import json
import re
import socket
from pathlib import Path
from typing import Any

from .framework import SecurityTestFailure, TestContext, register_test, require
from .http_raw import RawHttpResponse, send_http_request
from .parsers_util import parse_csp
from .preview_fixture import DEFAULT_MINIMAL_INDEX_HTML, ServerCrashError, extract_preview_token_from_html

BYTES_ROUTES = (
    "get_bookmarks",
    "default_bookmarks",
    "get_root_mode",
    "list_installed_apks",
    "list_net_connections",
    "stop_wifi_share",
    "wifi_share_status",
    "list_user_bookmarks",
    "get_privilege_mode",
    "list_signing_keys",
)


def _make_minimal_dist(dist_dir: Path) -> Path:
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / "index.html").write_text(DEFAULT_MINIMAL_INDEX_HTML, encoding="utf-8")
    (dist_dir / "app.js").write_text("console.log('rs-e2e');\n", encoding="utf-8")
    return dist_dir


def _assert_strict_preview_headers(resp: RawHttpResponse, label: str, *, require_no_store: bool) -> None:
    xcto = (resp.header("X-Content-Type-Options") or "").lower()
    require(xcto == "nosniff", f"{label}: missing/invalid X-Content-Type-Options ({xcto!r})")

    xfo = (resp.header("X-Frame-Options") or "").upper()
    require(xfo == "DENY", f"{label}: missing/invalid X-Frame-Options ({xfo!r}; expected DENY)")

    rp = (resp.header("Referrer-Policy") or "").lower()
    require("no-referrer" in rp, f"{label}: missing/weak Referrer-Policy ({rp!r})")

    corp = (resp.header("Cross-Origin-Resource-Policy") or "").lower()
    require(corp == "same-origin", f"{label}: missing/invalid Cross-Origin-Resource-Policy ({corp!r})")

    csp_raw = resp.header("Content-Security-Policy")
    require(bool(csp_raw), f"{label}: missing Content-Security-Policy header")
    csp = parse_csp(csp_raw)
    require("'self'" in csp.get("default-src", []), f"{label}: CSP default-src missing 'self': {csp_raw}")
    script_src = csp.get("script-src", [])
    require("'self'" in script_src, f"{label}: CSP script-src missing 'self': {csp_raw}")
    require("'unsafe-inline'" not in script_src, f"{label}: CSP script-src allows 'unsafe-inline': {csp_raw}")
    require("'unsafe-eval'" not in script_src, f"{label}: CSP script-src allows 'unsafe-eval': {csp_raw}")
    require(csp.get("object-src") == ["'none'"], f"{label}: CSP object-src != 'none': {csp_raw}")
    require(csp.get("base-uri") == ["'none'"], f"{label}: CSP base-uri != 'none': {csp_raw}")
    require(csp.get("frame-src") == ["'none'"], f"{label}: CSP frame-src != 'none': {csp_raw}")
    require(csp.get("frame-ancestors") == ["'none'"], f"{label}: CSP frame-ancestors != 'none': {csp_raw}")
    require("'self'" in csp.get("form-action", []), f"{label}: CSP form-action missing 'self': {csp_raw}")

    if require_no_store:
        cc = (resp.header("Cache-Control") or "").lower()
        require("no-store" in cc, f"{label}: missing Cache-Control: no-store ({cc!r})")


# ---------------------------------------------------------------------------
# Tier 1 — Core Feature Security Contracts (9 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F1-01",
    tier=1,
    feature="F1",
    findings=["P1"],
    description="Default rs-preview bind is loopback-only (127.0.0.1, never 0.0.0.0)",
    requires_preview=True,
)
def test_t1_f1_01_default_loopback_bind(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    with ctx.spawn_custom_preview(ui_dist=dist, set_default_host=False) as srv:
        endpoints = srv.get_bound_tcp_endpoints()
        bound_for_port = [(ip, p) for ip, p in endpoints if p == srv.port]
        require(
            bool(bound_for_port),
            f"Could not observe listening socket on port {srv.port} (endpoints={endpoints})",
        )
        for ip, _ in bound_for_port:
            require(
                ip in ("127.0.0.1", "::1"),
                f"rs-preview bound wildcard/non-loopback address {ip}:{srv.port} by default (expected 127.0.0.1)",
                details={"endpoints": bound_for_port, "stdout_tail": srv.stdout_tail()},
            )
        resp = srv.raw_get("/")
        require(resp.status_code == 200, f"GET / on loopback failed: {resp.status_code}")


@register_test(
    test_id="T1-F1-02",
    tier=1,
    feature="F1",
    findings=["P1"],
    description="Non-loopback bind refused unless both RS_PREVIEW_ALLOW_REMOTE=1 and non-empty RS_PREVIEW_TOKEN",
    requires_preview=True,
)
def test_t1_f1_02_remote_bind_refused_without_both_guards(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    subcases = [
        (
            "missing_allow_remote",
            {"RS_PREVIEW_HOST": "0.0.0.0", "RS_PREVIEW_TOKEN": "a" * 64, "RS_PREVIEW_ALLOW_REMOTE": None},
        ),
        (
            "missing_token",
            {"RS_PREVIEW_HOST": "0.0.0.0", "RS_PREVIEW_ALLOW_REMOTE": "1", "RS_PREVIEW_TOKEN": None},
        ),
        (
            "empty_token",
            {"RS_PREVIEW_HOST": "0.0.0.0", "RS_PREVIEW_ALLOW_REMOTE": "1", "RS_PREVIEW_TOKEN": ""},
        ),
    ]
    for label, env_over in subcases:
        with ctx.spawn_custom_preview(
            env_overrides=env_over,
            ui_dist=dist,
            expect_startup_failure=True,
            startup_timeout=3.0,
            set_default_host=False,
        ) as srv:
            rc = srv.proc.poll() if srv.proc is not None else srv.exit_code
            require(
                rc is not None and rc != 0,
                f"Subcase {label}: rs-preview failed to reject non-loopback startup (exit_code={rc}, port={srv.port})",
                details={"subcase": label, "exit_code": rc, "stderr_tail": srv.stderr_tail()},
            )
            try:
                with socket.create_connection(("127.0.0.1", srv.port), timeout=0.25):
                    raise SecurityTestFailure(f"Subcase {label}: port {srv.port} is unexpectedly accepting TCP")
            except OSError:
                pass


@register_test(
    test_id="T1-F1-03",
    tier=1,
    feature="F1",
    findings=["P2"],
    description="Permissive CORS completely removed on OPTIONS preflight and cross-origin POST",
    requires_preview=True,
)
def test_t1_f1_03_permissive_cors_removed(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    preflight = send_http_request(
        "127.0.0.1",
        srv.port,
        "OPTIONS",
        "/api/get_bookmarks",
        headers=[
            ("Host", f"127.0.0.1:{srv.port}"),
            ("Origin", "https://evil.example"),
            ("Access-Control-Request-Method", "POST"),
            ("Access-Control-Request-Headers", "content-type, x-rs-preview-token"),
        ],
        timeout=ctx.default_timeout,
    )
    acao_opt = preflight.header("Access-Control-Allow-Origin")
    require(
        acao_opt not in ("*", "https://evil.example"),
        f"OPTIONS preflight returned permissive Access-Control-Allow-Origin: {acao_opt!r}",
        details={"status": preflight.status_code, "headers": preflight.headers},
    )

    post_resp = srv.api_post(
        "get_bookmarks",
        {},
        headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
        include_token=True,
        timeout=ctx.default_timeout,
    )
    acao_post = post_resp.header("Access-Control-Allow-Origin")
    require(
        acao_post not in ("*", "https://evil.example"),
        f"Cross-origin POST returned Access-Control-Allow-Origin: {acao_post!r}",
    )
    require(
        post_resp.status_code == 403,
        f"Cross-origin POST /api/get_bookmarks expected 403, got {post_resp.status_code}",
        details={"status": post_resp.status_code, "body": post_resp.text()[:300]},
    )


@register_test(
    test_id="T1-F1-04",
    tier=1,
    feature="F1",
    findings=["P2", "P3"],
    description="Per-boot CSPRNG token meta tag injected with Cache-Control: no-store and 401 on missing/wrong token",
    requires_preview=True,
)
def test_t1_f1_04_boot_token_and_401_enforcement(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    root_resp = srv.raw_get("/")
    require(root_resp.status_code == 200, f"GET / returned {root_resp.status_code}")

    html = root_resp.text()
    head_match = re.search(r"<head\b[^>]*>(.*?)</head>", html, re.IGNORECASE | re.DOTALL)
    head_html = head_match.group(1) if head_match else ""
    tok = extract_preview_token_from_html(head_html)
    require(
        tok is not None and len(tok) >= 64 and all(c in "0123456789abcdefABCDEF" for c in tok),
        f"GET / missing >=64-hex <meta name='rs-preview-token'> inside <head> (got {tok!r})",
    )
    cc = (root_resp.header("Cache-Control") or "").lower()
    require("no-store" in cc, f"GET / missing Cache-Control: no-store (got {cc!r})")

    no_tok = srv.api_post("list_dir", {"path": None}, include_token=False, timeout=ctx.default_timeout)
    require(
        no_tok.status_code == 401,
        f"POST /api/list_dir without token expected 401, got {no_tok.status_code}",
    )

    wrong_tok = srv.api_post(
        "list_dir",
        {"path": None},
        headers={"X-RS-Preview-Token": "0" * 64},
        include_token=False,
        timeout=ctx.default_timeout,
    )
    require(
        wrong_tok.status_code == 401,
        f"POST /api/list_dir with wrong token expected 401, got {wrong_tok.status_code}",
    )

    ok_resp = srv.api_post(
        "list_dir",
        {"path": None},
        headers={"X-RS-Preview-Token": tok or ""},
        include_token=False,
        timeout=ctx.default_timeout,
    )
    require(ok_resp.status_code == 200, f"POST /api/list_dir with valid token expected 200, got {ok_resp.status_code}")


@register_test(
    test_id="T1-F1-05",
    tier=1,
    feature="F1",
    findings=["P2"],
    description="Host header allowlist blocks DNS rebinding with HTTP 403",
    requires_preview=True,
)
def test_t1_f1_05_host_allowlist_dns_rebinding(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    rebind = srv.api_post(
        "get_bookmarks",
        {},
        headers={"Host": f"evil.rebind.attacker:{srv.port}"},
        include_token=True,
        timeout=ctx.default_timeout,
    )
    require(
        rebind.status_code == 403,
        f"DNS-rebinding Host header expected 403, got {rebind.status_code}",
        details={"status": rebind.status_code, "body": rebind.text()[:300]},
    )

    ctrl = srv.api_post("get_bookmarks", {}, include_token=True, timeout=ctx.default_timeout)
    require(ctrl.status_code == 200, f"Control loopback Host expected 200, got {ctrl.status_code}")


@register_test(
    test_id="T1-F1-06",
    tier=1,
    feature="F1",
    findings=["P2"],
    description="Sec-Fetch-Site: cross-site and disallowed/null Origin headers rejected with 403",
    requires_preview=True,
)
def test_t1_f1_06_origin_and_sec_fetch_site(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    bad_cases = [
        ("sec_fetch_cross_site", {"Sec-Fetch-Site": "cross-site"}),
        ("evil_origin", {"Origin": "https://evil.example"}),
        ("null_origin", {"Origin": "null"}),
    ]
    for label, hdrs in bad_cases:
        resp = srv.api_post("get_bookmarks", {}, headers=hdrs, include_token=True, timeout=ctx.default_timeout)
        require(
            resp.status_code == 403,
            f"Case {label} expected 403, got {resp.status_code}",
            details={"case": label, "status": resp.status_code, "body": resp.text()[:300]},
        )

    ctrl = srv.api_post(
        "get_bookmarks",
        {},
        headers={"Origin": f"http://127.0.0.1:{srv.port}", "Sec-Fetch-Site": "same-origin"},
        include_token=True,
        timeout=ctx.default_timeout,
    )
    require(ctrl.status_code == 200, f"Same-origin control expected 200, got {ctrl.status_code}")


@register_test(
    test_id="T1-F1-07",
    tier=1,
    feature="F1",
    findings=["P2"],
    description="Content-Type: application/json enforced (415) on JSON routes and all 10 Bytes routes",
    requires_preview=True,
)
def test_t1_f1_07_content_type_enforced_all_bytes_routes(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    routes = ("list_dir",) + BYTES_ROUTES
    failures: list[str] = []

    for route in routes:
        payload = {"path": None} if route == "list_dir" else {}
        body = json.dumps(payload).encode("utf-8")

        for ct_label, ct_val in (
            ("text/plain", "text/plain"),
            ("form", "application/x-www-form-urlencoded"),
            ("omitted", None),
        ):
            hdrs: list[tuple[str, str]] = [
                ("Host", f"127.0.0.1:{srv.port}"),
                ("Origin", f"http://127.0.0.1:{srv.port}"),
                ("Sec-Fetch-Site", "same-origin"),
                ("Connection", "close"),
            ]
            if srv.preview_token:
                hdrs.append(("X-RS-Preview-Token", srv.preview_token))
            if ct_val is not None:
                hdrs.append(("Content-Type", ct_val))

            resp = srv.api_post(route, raw_headers=hdrs, raw_body=body, timeout=max(ctx.default_timeout, 45.0))
            if resp.status_code != 415:
                failures.append(f"/api/{route} ({ct_label}) -> {resp.status_code}")

    require(
        not failures,
        f"Non-JSON Content-Type was not rejected with 415 on {len(failures)} route checks: {failures[:8]}",
        details={"failures": failures},
    )

    ctrl = srv.api_post(
        "get_bookmarks",
        {},
        headers={"Content-Type": "application/json; charset=utf-8"},
        include_token=True,
        timeout=ctx.default_timeout,
    )
    require(ctrl.status_code == 200, f"application/json; charset=utf-8 control returned {ctrl.status_code}")


@register_test(
    test_id="T1-F1-08",
    tier=1,
    feature="F1",
    findings=["P1"],
    description="Remote bind blocks run_shell_command, set_root_mode, set_privilege_mode (403) without RS_PREVIEW_ENABLE_SHELL=1",
    requires_preview=True,
)
def test_t1_f1_08_remote_shell_gate(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    token = "remote-secret-0123456789abcdef0123456789abcdef0123456789abcdef01"
    with ctx.spawn_custom_preview(
        env_overrides={
            "RS_PREVIEW_HOST": "0.0.0.0",
            "RS_PREVIEW_ALLOW_REMOTE": "1",
            "RS_PREVIEW_TOKEN": token,
            "RS_PREVIEW_ENABLE_SHELL": None,
        },
        ui_dist=dist,
        set_default_host=False,
    ) as srv:
        srv.preview_token = token
        r_shell = srv.api_post(
            "run_shell_command",
            {"command": "echo remote_shell_gate_check", "cwd": None, "use_root": False},
            timeout=ctx.default_timeout,
        )
        require(
            r_shell.status_code == 403,
            f"Remote run_shell_command without RS_PREVIEW_ENABLE_SHELL=1 expected 403, got {r_shell.status_code}",
            details={"body": r_shell.text()[:300]},
        )

        r_root = srv.api_post("set_root_mode", {"enabled": True}, timeout=ctx.default_timeout)
        require(
            r_root.status_code == 403,
            f"Remote set_root_mode without RS_PREVIEW_ENABLE_SHELL=1 expected 403, got {r_root.status_code}",
        )

        r_priv = srv.api_post("set_privilege_mode", {"mode": "root"}, timeout=ctx.default_timeout)
        require(
            r_priv.status_code == 403,
            f"Remote set_privilege_mode without RS_PREVIEW_ENABLE_SHELL=1 expected 403, got {r_priv.status_code}",
        )

        r_ctrl = srv.api_post("get_bookmarks", {}, timeout=ctx.default_timeout)
        require(r_ctrl.status_code == 200, f"Remote control /api/get_bookmarks expected 200, got {r_ctrl.status_code}")


@register_test(
    test_id="T1-F1-09",
    tier=1,
    feature="F1",
    findings=["P3"],
    description="Strict HTTP security headers present on index.html, static assets, and API responses",
    requires_preview=True,
)
def test_t1_f1_09_strict_security_headers(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    with ctx.spawn_custom_preview(ui_dist=dist) as srv:
        r_root = srv.raw_get("/")
        require(r_root.status_code == 200, f"GET / returned {r_root.status_code}")
        _assert_strict_preview_headers(r_root, "GET /", require_no_store=True)

        r_js = srv.raw_get("/app.js")
        require(r_js.status_code == 200, f"GET /app.js returned {r_js.status_code}")
        _assert_strict_preview_headers(r_js, "GET /app.js", require_no_store=False)

        r_api_ok = srv.api_post("get_bookmarks", {}, include_token=True, timeout=ctx.default_timeout)
        require(r_api_ok.status_code == 200, f"Auth POST /api/get_bookmarks returned {r_api_ok.status_code}")
        _assert_strict_preview_headers(r_api_ok, "POST /api/get_bookmarks (200)", require_no_store=True)

        r_api_unauth = srv.api_post("get_bookmarks", {}, include_token=False, timeout=ctx.default_timeout)
        require(r_api_unauth.status_code == 401, f"Unauth POST /api/get_bookmarks expected 401, got {r_api_unauth.status_code}")
        _assert_strict_preview_headers(r_api_unauth, "POST /api/get_bookmarks (401)", require_no_store=True)


# ---------------------------------------------------------------------------
# Tier 2 — Boundary, Corner & Resource Enforcement Tests (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F1-01",
    tier=2,
    feature="F1",
    findings=["P1"],
    description="IPv6 wildcard :: remote bind refused without guards; explicit RS_PREVIEW_ENABLE_SHELL=1 enables shell",
    requires_preview=True,
)
def test_t2_f1_01_ipv6_remote_refusal_and_shell_optin(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    for label, env_over in (
        ("ipv6_no_allow", {"RS_PREVIEW_HOST": "::", "RS_PREVIEW_TOKEN": "b" * 64, "RS_PREVIEW_ALLOW_REMOTE": None}),
        ("ipv6_no_token", {"RS_PREVIEW_HOST": "::", "RS_PREVIEW_ALLOW_REMOTE": "1", "RS_PREVIEW_TOKEN": None}),
    ):
        with ctx.spawn_custom_preview(
            env_overrides=env_over,
            ui_dist=dist,
            expect_startup_failure=True,
            startup_timeout=3.0,
            set_default_host=False,
        ) as srv:
            rc = srv.proc.poll() if srv.proc is not None else srv.exit_code
            require(
                rc is not None and rc != 0,
                f"Subcase {label}: IPv6 wildcard bind was not refused (exit_code={rc})",
            )

    tok = "c" * 64
    with ctx.spawn_custom_preview(
        env_overrides={
            "RS_PREVIEW_HOST": "0.0.0.0",
            "RS_PREVIEW_ALLOW_REMOTE": "1",
            "RS_PREVIEW_TOKEN": tok,
            "RS_PREVIEW_ENABLE_SHELL": "1",
        },
        ui_dist=dist,
        set_default_host=False,
    ) as srv:
        srv.preview_token = tok
        resp = srv.api_post(
            "run_shell_command",
            {"command": "echo remote-ok", "cwd": None, "use_root": False},
            timeout=ctx.default_timeout,
        )
        require(resp.status_code == 200, f"Opt-in remote shell expected 200, got {resp.status_code}")
        data = resp.json()
        require(data.get("stdout", "").strip() == "remote-ok", f"Unexpected stdout: {data}")


@register_test(
    test_id="T2-F1-02",
    tier=2,
    feature="F1",
    findings=["P2"],
    description="Per-boot tokens are unique across restarts and truncated/extended tokens are rejected (401)",
    requires_preview=True,
)
def test_t2_f1_02_token_rotation_and_length_boundary(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    with ctx.spawn_custom_preview(ui_dist=dist) as srv1:
        tok1 = srv1.preview_token
    require(tok1 is not None and len(tok1) >= 64, f"Boot #1 produced invalid token: {tok1!r}")

    with ctx.spawn_custom_preview(ui_dist=dist) as srv2:
        tok2 = srv2.preview_token
        require(tok2 is not None and len(tok2) >= 64, f"Boot #2 produced invalid token: {tok2!r}")
        require(tok1 != tok2, "Per-boot CSPRNG token did not rotate between independent restarts")

        for label, bad_tok in (("previous_boot", tok1), ("truncated", tok2[:-1]), ("extended", tok2 + "0")):
            resp = srv2.api_post(
                "get_bookmarks",
                {},
                headers={"X-RS-Preview-Token": bad_tok},
                include_token=False,
                timeout=ctx.default_timeout,
            )
            require(
                resp.status_code == 401,
                f"Token variant {label} expected 401, got {resp.status_code}",
            )


@register_test(
    test_id="T2-F1-03",
    tier=2,
    feature="F1",
    findings=["P2"],
    description="Host header spoofing variants rejected (403) while localhost:<port> is accepted (200)",
    requires_preview=True,
)
def test_t2_f1_03_host_spoofing_edge_cases(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    for bad_host in (
        f"127.0.0.1.evil.com:{srv.port}",
        f"localhost@evil.com:{srv.port}",
        "127.0.0.1:99999",
    ):
        resp = srv.api_post(
            "get_bookmarks",
            {},
            headers={"Host": bad_host},
            include_token=True,
            timeout=ctx.default_timeout,
        )
        require(
            resp.status_code == 403,
            f"Spoofed Host {bad_host!r} expected 403, got {resp.status_code}",
        )

    good = srv.api_post(
        "get_bookmarks",
        {},
        headers={"Host": f"localhost:{srv.port}", "Origin": f"http://localhost:{srv.port}"},
        include_token=True,
        timeout=ctx.default_timeout,
    )
    require(good.status_code == 200, f"Valid Host localhost:{srv.port} expected 200, got {good.status_code}")


@register_test(
    test_id="T2-F1-04",
    tier=2,
    feature="F1",
    findings=["P6"],
    description="Static file serving blocks dotfile and encoded traversal exposure (.env, .git/config, .htaccess)",
    requires_preview=True,
)
def test_t2_f1_04_dotfile_static_exposure_blocked(ctx: TestContext) -> None:
    dist = _make_minimal_dist(ctx.case_dir / "dist")
    (dist / ".env").write_text("SECRET_KEY=leaked_env_token\n", encoding="utf-8")
    (dist / ".git").mkdir(parents=True, exist_ok=True)
    (dist / ".git" / "config").write_text("[core]\n\trepositoryformatversion = 0\n", encoding="utf-8")
    (dist / ".htaccess").write_text("Deny from all\n", encoding="utf-8")
    (dist / "sub").mkdir(parents=True, exist_ok=True)
    (dist / "sub" / ".env").write_text("SUB_SECRET=1\n", encoding="utf-8")

    forbidden_markers = ("SECRET_KEY=leaked_env_token", "repositoryformatversion", "Deny from all", "SUB_SECRET=1", "root:x:0:0:")
    dot_paths = ("/.env", "/.git/config", "/.htaccess", "/sub/.env", "/%2eenv")

    with ctx.spawn_custom_preview(ui_dist=dist) as srv:
        for path in dot_paths:
            resp = srv.raw_get(path)
            body = resp.text()
            for marker in forbidden_markers:
                require(
                    marker not in body,
                    f"GET {path} leaked secret dotfile content ({marker!r})",
                )
            require(
                resp.status_code in (403, 404),
                f"GET {path} expected 403/404 for dotfile, got {resp.status_code}",
            )

        trav = srv.raw_get("/..%2f..%2fetc%2fpasswd")
        require("root:x:0:0:" not in trav.text(), "Encoded traversal leaked /etc/passwd")


@register_test(
    test_id="T2-F1-05",
    tier=2,
    feature="F1",
    findings=["P4"],
    description="Oversized 25 MiB API request body rejected cleanly without excessive RSS growth",
    requires_preview=True,
)
def test_t2_f1_05_oversized_body_limit(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    pid_before = srv.pid
    rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
    big_body = b'{"input":"' + (b"A" * (25 * 1024 * 1024)) + b'","operation":"sha256"}'

    status_seen: int | None = None
    try:
        resp = srv.api_post("transform_text", raw_body=big_body, include_token=True, timeout=10.0)
        status_seen = resp.status_code
    except (ConnectionResetError, BrokenPipeError, EOFError):
        require(
            srv.proc is not None and srv.proc.poll() is None and srv.pid == pid_before,
            "rs-preview exited/crashed on 25 MiB body instead of cleanly rejecting",
        )
        status_seen = None
    except ServerCrashError as exc:
        # api_post wraps socket resets into ServerCrashError(..., from exc).
        # Accept ONLY a clean early TCP reset while the exact same rs-preview process stays alive;
        # NEVER swallow ServerTimeoutError, SecurityTestFailure, ConnectionRefusedError, or process crashes.
        cause = exc.__cause__
        is_clean_reset = isinstance(cause, (ConnectionResetError, BrokenPipeError, EOFError))
        is_alive = srv.proc is not None and srv.proc.poll() is None and srv.pid == pid_before
        if not (is_clean_reset and is_alive):
            raise
        status_seen = None

    rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)
    if status_seen is not None:
        require(
            status_seen in (400, 413),
            f"25 MiB POST /api/transform_text expected 413/400, got {status_seen}",
        )
    if rss_before > 0 and rss_after > 0:
        delta_mb = (rss_after - rss_before) / (1024 * 1024)
        require(
            delta_mb < 80.0,
            f"25 MiB request caused excessive RSS growth: +{delta_mb:.1f} MiB",
            details={"rss_before": rss_before, "rss_after": rss_after},
        )

    health = srv.api_post("get_bookmarks", {}, include_token=True, timeout=3.0)
    require(health.status_code == 200, f"Follow-up /api/get_bookmarks failed: {health.status_code}")


@register_test(
    test_id="T2-F1-06",
    tier=2,
    feature="F1",
    findings=["P4"],
    description="64-way concurrent API burst stays bounded and crash-free",
    requires_preview=True,
)
def test_t2_f1_06_concurrent_burst_stability(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    pid_before = srv.pid

    def _call(idx: int) -> int:
        if idx % 2 == 0:
            r = srv.api_post("transform_text", {"input": f"burst-{idx}", "operation": "sha256"}, timeout=10.0)
        else:
            r = srv.api_post("get_bookmarks", {}, timeout=10.0)
        return r.status_code

    statuses: list[int] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=32) as pool:
        futs = [pool.submit(_call, i) for i in range(64)]
        for fut in concurrent.futures.as_completed(futs):
            statuses.append(fut.result())

    bad = [s for s in statuses if s not in (200, 429, 503)]
    require(not bad, f"Unexpected HTTP statuses under 64-way burst: {bad[:10]}")
    require(srv.pid == pid_before and srv.is_healthy(), "rs-preview crashed or became unhealthy under burst")


@register_test(
    test_id="T2-F1-07",
    tier=2,
    feature="F1",
    findings=["P6"],
    description="JSON deserialization error returns generic 400 ApiError without internal Axum/serde details",
    requires_preview=True,
)
def test_t2_f1_07_non_leaky_json_rejection(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    for label, raw in (
        ("wrong_type", b'{"show_hidden": "wrong_type"}'),
        ("malformed", b"{malformed"),
    ):
        resp = srv.api_post("list_dir", raw_body=raw, include_token=True, timeout=ctx.default_timeout)
        require(resp.status_code == 400, f"{label}: expected 400, got {resp.status_code}")
        data = resp.json_or_none()
        require(isinstance(data, dict), f"{label}: expected JSON ApiError object, got {resp.text()[:200]}")
        assert isinstance(data, dict)
        require(data.get("code") == "invalid_input", f"{label}: expected code='invalid_input', got {data!r}")
        msg = str(data.get("message", ""))
        lower = msg.lower()
        for leaky in ("failed to deserialize", "list_dir_payload", "listdirpayload", "at line ", "column "):
            require(
                leaky not in lower,
                f"{label}: error message leaked internal serde/Axum rejection details: {msg!r}",
            )


@register_test(
    test_id="T2-F1-08",
    tier=2,
    feature="F1",
    findings=["P6"],
    description="Legacy LOOL_UI_DIST env var ignored and zero hardcoded developer paths in rs-preview",
    requires_preview=True,
)
def test_t2_f1_08_legacy_env_and_dev_path_removed(ctx: TestContext) -> None:
    legacy_dir = ctx.case_dir / "legacy_dist"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    (legacy_dir / "index.html").write_text("<html><body>LEGACY_LOOL_DIST_MARKER</body></html>", encoding="utf-8")
    empty_cwd = ctx.case_dir / "empty_cwd"
    empty_cwd.mkdir(parents=True, exist_ok=True)

    with ctx.spawn_custom_preview(
        env_overrides={"LOOL_UI_DIST": str(legacy_dir), "RS_MANAGER_UI_DIST": None},
        cwd_override=empty_cwd,
        expect_startup_failure=False,
        startup_timeout=4.0,
    ) as srv:
        resp = srv.raw_get("/")
        require(
            "LEGACY_LOOL_DIST_MARKER" not in resp.text(),
            "rs-preview still honors removed legacy env var LOOL_UI_DIST",
        )

    main_rs = (ctx.repo_root / "crates" / "rs-preview" / "src" / "main.rs").read_text(encoding="utf-8")
    require("/home/antigravity" not in main_rs, "crates/rs-preview/src/main.rs still contains hardcoded /home/antigravity path")
    require("LOOL_UI_DIST" not in main_rs, "crates/rs-preview/src/main.rs still references LOOL_UI_DIST")
