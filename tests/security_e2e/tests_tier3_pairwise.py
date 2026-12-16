"""Tier 3 — Cross-Feature Pairwise Security Integration Tests (T3-PW-01..T3-PW-15)."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import tomllib
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from .binary_fixtures import (
    make_malformed_dex,
    make_malformed_sqlite,
    make_minimal_apk,
    make_rsa_keypair_pem,
    make_zip_bomb,
    make_zip_slip,
    make_zip_symlink,
)
from .framework import TestContext, register_test, require
from .http_raw import build_multipart_form, encode_basic_auth, send_http_request
from .mock_servers import MockCanaryHttpServer, MockFtpServer, MockWebDavServer
from .parsers_util import (
    create_mock_android_project,
    extract_kotlin_js_interface_methods,
    parse_csp,
    parse_gha_workflow,
    strip_c_style_comments,
)
from .preview_fixture import ServerCrashError, allocate_free_port, extract_preview_token_from_html, rmtree_force
from .tests_f2_wifi_share import _extract_csrf_field

ANDROID_NS = "{http://schemas.android.com/apk/res/android}"


def _mode_octal(path: Path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


@register_test(
    test_id="T3-PW-01",
    tier=3,
    feature="T3",
    findings=["P1", "P2", "CORE-01", "CORE-03", "CORE-23"],
    description="F1+F2: rs-preview spawns Wi-Fi Share with independent session token, security headers, and cross-origin upload block",
    requires_preview=True,
)
def test_t3_pw_01_f1_f2_independent_tokens_and_origin_guard(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    wport = allocate_free_port("127.0.0.1")

    with ctx.spawn_custom_preview() as srv:
        require(srv.preview_token is not None and len(srv.preview_token) >= 64, "rs-preview missing boot token")
        try:
            r_start = srv.api_post("start_wifi_share", {"shared_dir": str(shared), "port": wport}, timeout=5.0)
            require(r_start.status_code == 200, f"start_wifi_share failed: {r_start.status_code}")
            st = r_start.json()
            wifi_tok = st.get("auth_token")
            require(st.get("running") is True, f"Wi-Fi share not running: {st}")
            require(isinstance(wifi_tok, str) and len(wifi_tok) >= 16, f"Missing/short Wi-Fi auth_token: {wifi_tok!r}")
            require(st.get("auth_username") == "rsmanager", f"Expected auth_username='rsmanager', got {st.get('auth_username')!r}")
            actual_p = int(st.get("port") or wport)

            # (a) Unauth -> 401
            r_unauth = send_http_request("127.0.0.1", actual_p, "GET", "/", headers=[("Host", f"127.0.0.1:{actual_p}")], timeout=5.0)
            require(r_unauth.status_code == 401, f"Unauth Wi-Fi GET / expected 401, got {r_unauth.status_code}")

            # (b) Presenting rs-preview's token to Wi-Fi Share -> 401 (independent credentials)
            r_wrong = send_http_request(
                "127.0.0.1",
                actual_p,
                "GET",
                "/",
                headers=[
                    ("Host", f"127.0.0.1:{actual_p}"),
                    ("X-RS-Wifi-Token", str(srv.preview_token)),
                ],
                timeout=5.0,
            )
            require(r_wrong.status_code == 401, f"rs-preview token accepted by Wi-Fi Share: {r_wrong.status_code}")

            # (c) Valid Basic Auth -> 200 + security headers
            r_ok = send_http_request(
                "127.0.0.1",
                actual_p,
                "GET",
                "/",
                headers=[
                    ("Host", f"127.0.0.1:{actual_p}"),
                    ("Authorization", encode_basic_auth("rsmanager", str(wifi_tok))),
                ],
                timeout=5.0,
            )
            require(r_ok.status_code == 200, f"Valid Wi-Fi Basic Auth failed: {r_ok.status_code}")
            require((r_ok.header("X-Content-Type-Options") or "").lower() == "nosniff", "Wi-Fi GET / missing nosniff")
            require(bool(r_ok.header("Content-Security-Policy")), "Wi-Fi GET / missing CSP")

            # (d) Cross-origin POST /upload -> 403
            ct, body = build_multipart_form(files=[("file", "x.txt", b"x", "text/plain")])
            r_csrf = send_http_request(
                "127.0.0.1",
                actual_p,
                "POST",
                "/upload",
                headers=[
                    ("Host", f"127.0.0.1:{actual_p}"),
                    ("Authorization", encode_basic_auth("rsmanager", str(wifi_tok))),
                    ("Origin", "http://evil.lan"),
                    ("Content-Type", ct),
                ],
                body=body,
                timeout=5.0,
            )
            require(r_csrf.status_code == 403, f"Cross-origin Wi-Fi upload expected 403, got {r_csrf.status_code}")
        finally:
            try:
                srv.api_post("stop_wifi_share", {}, timeout=3.0)
            except Exception:
                pass


@register_test(
    test_id="T3-PW-02",
    tier=3,
    feature="T3",
    findings=["P2", "P5", "CORE-04", "CORE-05", "CORE-19"],
    description="F1+F3: Cross-site/unauth API calls blocked from reading secrets; auth responses redact passwords; on-disk files 0600 in 0700 dirs",
    requires_preview=True,
)
def test_t3_pw_02_f1_f3_api_auth_redaction_and_disk_modes(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview(umask=0o022) as srv:
        assert srv.data_dir is not None
        r_save = srv.api_post(
            "save_net_connection",
            {
                "config": {
                    "id": "c1",
                    "label": "S",
                    "protocol": "webdav",
                    "host": "127.0.0.1",
                    "port": 8080,
                    "username": "u",
                    "password": "secret-pw",
                    "base_path": "/",
                }
            },
            timeout=5.0,
        )
        require(r_save.status_code == 200, f"save_net_connection failed: {r_save.status_code}")
        r_key = srv.api_post("generate_signing_key", {"name": "k1", "common_name": "CN", "organization": "O"}, timeout=45.0)
        require(r_key.status_code == 200, f"generate_signing_key failed: {r_key.status_code}")
        key_id = r_key.json()["id"]
        r_bm = srv.api_post("add_user_bookmark", {"label": "W", "path": str(ctx.case_dir)}, timeout=5.0)
        require(r_bm.status_code == 200, f"add_user_bookmark failed: {r_bm.status_code}")

        # Unauthenticated & cross-site blocked
        for ep in ("list_net_connections", "list_signing_keys"):
            ep_timeout = 45.0 if ep == "list_signing_keys" else 5.0
            r_no = srv.api_post(ep, {}, include_token=False, timeout=ep_timeout)
            require(r_no.status_code == 401, f"Unauth {ep} expected 401, got {r_no.status_code}")
            r_xs = srv.api_post(ep, {}, headers={"Sec-Fetch-Site": "cross-site"}, include_token=True, timeout=ep_timeout)
            require(r_xs.status_code == 403, f"Cross-site {ep} expected 403, got {r_xs.status_code}")

        r_list = srv.api_post("list_net_connections", {}, timeout=5.0)
        require("secret-pw" not in r_list.text(), "Authenticated list_net_connections leaked secret-pw!")
        item = r_list.json()[0]
        require(item.get("password") is None and item.get("has_password") is True, f"Redaction contract violated: {item}")

        require(_mode_octal(srv.data_dir) == 0o700, f"data_dir mode {oct(_mode_octal(srv.data_dir))}")
        require(_mode_octal(srv.data_dir / "connections.json") == 0o600, "connections.json not 0600")
        require(_mode_octal(srv.data_dir / "bookmarks.json") == 0o600, "bookmarks.json not 0600")
        require(_mode_octal(srv.data_dir / "keystores" / key_id / "key.pem") == 0o600, "key.pem not 0600")


@register_test(
    test_id="T3-PW-03",
    tier=3,
    feature="T3",
    findings=["P1", "P2", "P4", "CORE-07"],
    description="F1+F4: Remote bind gates shell/root APIs (403) and requires both flags; loopback normal mode denies use_root (403)",
    requires_preview=True,
)
def test_t3_pw_03_f1_f4_remote_shell_and_privilege_gate(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview(
        env_overrides={"RS_PREVIEW_HOST": "0.0.0.0", "RS_PREVIEW_ALLOW_REMOTE": None, "RS_PREVIEW_TOKEN": None},
        expect_startup_failure=True,
        startup_timeout=3.0,
        set_default_host=False,
    ) as refused:
        rc = refused.proc.poll() if refused.proc is not None else refused.exit_code
        require(rc is not None and rc != 0, f"RS_PREVIEW_HOST=0.0.0.0 without guards did not exit non-zero (rc={rc})")

    tok = "tok-remote-test-1234567890abcdef1234567890abcdef1234567890abcdef"
    with ctx.spawn_custom_preview(
        env_overrides={
            "RS_PREVIEW_HOST": "0.0.0.0",
            "RS_PREVIEW_ALLOW_REMOTE": "1",
            "RS_PREVIEW_TOKEN": tok,
            "RS_PREVIEW_ENABLE_SHELL": None,
        },
        set_default_host=False,
    ) as remote_srv:
        remote_srv.preview_token = tok
        for ep, body in (
            ("run_shell_command", {"command": "id", "cwd": str(ctx.case_dir), "use_root": False}),
            ("set_root_mode", {"enabled": True}),
            ("set_privilege_mode", {"mode": "root"}),
        ):
            r = remote_srv.api_post(ep, body, timeout=5.0)
            require(r.status_code == 403, f"Remote {ep} without RS_PREVIEW_ENABLE_SHELL expected 403, got {r.status_code}")

    srv = ctx.require_preview()
    try:
        srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=5.0)
        r_mode = srv.api_post("get_privilege_mode", {}, timeout=5.0)
        require(r_mode.json() == "normal", f"Expected normal mode, got {r_mode.json()!r}")
        r_root = srv.api_post("run_shell_command", {"command": "id", "cwd": str(ctx.case_dir), "use_root": True}, timeout=5.0)
        require(r_root.status_code == 403, f"Loopback normal-mode use_root expected 403, got {r_root.status_code}")
    finally:
        try:
            srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=3.0)
        except Exception:
            pass


@register_test(
    test_id="T3-PW-04",
    tier=3,
    feature="T3",
    findings=["P4", "CORE-08", "CORE-10", "CORE-11", "CORE-12", "CORE-18"],
    description="F1+F5: Sequential hostile binary/body-limit payloads (zip bomb, bad DEX, bad SQLite, huge max_bytes, 20 MiB JSON) keep rs-preview alive",
    requires_preview=True,
)
def test_t3_pw_04_f1_f5_sequential_hostile_payloads_resilience(ctx: TestContext) -> None:
    bomb = make_zip_bomb(ctx.case_dir / "bomb.apk", uncompressed_mb=150)
    bad_dex = make_malformed_dex(ctx.case_dir / "bad.dex", "huge_string_ids")
    bad_db = make_malformed_sqlite(ctx.case_dir / "bad.db", "index_leaf_0x0a_oob_page2")
    assert isinstance(bad_db, Path)
    sample = ctx.case_dir / "sample.txt"
    sample.write_text("hello-rs-manager\n", encoding="utf-8")
    out_dir = ctx.case_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)

    ctx.assert_parser_rejected_safely(
        "extract_archive", {"archive_path": str(bomb), "target_dir": str(out_dir), "overwrite": True}, timeout=5.0, label="pw04_bomb"
    )
    ctx.assert_parser_rejected_safely(
        "list_dex_classes", {"apk_or_dex_path": str(bad_dex)}, timeout=3.0, label="pw04_dex"
    )
    ctx.assert_parser_rejected_safely(
        "query_sqlite_table",
        {"path": str(bad_db), "table_name": "t", "offset": 0, "limit": 10},
        timeout=3.0,
        allow_200_pred=lambda _r: True,
        label="pw04_sqlite",
    )
    ctx.assert_parser_rejected_safely(
        "read_text_file",
        {"path": str(sample), "max_bytes": 999_999_999_999},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), dict),
        label="pw04_read_cap",
    )

    srv = ctx.require_preview()
    pid_before = srv.pid
    big_json = b'{"path":"' + str(sample).encode("utf-8") + b'","content":"' + (b"B" * (20 * 1024 * 1024)) + b'"}'
    r_big = None
    try:
        r_big = srv.api_post("write_text_file", raw_body=big_json, timeout=10.0)
    except (ConnectionResetError, BrokenPipeError, EOFError):
        pass
    except ServerCrashError as exc:
        # api_post wraps socket resets into ServerCrashError; accept ONLY when the server
        # process stayed alive and the underlying cause was a clean early TCP reset.
        is_clean_reset = (
            srv.proc is not None
            and srv.proc.poll() is None
            and isinstance(exc.__cause__, (ConnectionResetError, BrokenPipeError, EOFError))
        )
        if not is_clean_reset:
            raise

    if r_big is not None:
        require(r_big.status_code in (400, 413), f"20 MiB JSON body expected 413/400, got {r_big.status_code}")
    require(
        srv.proc is not None and srv.proc.poll() is None and srv.pid == pid_before and srv.is_healthy(),
        "rs-preview did not stay healthy after 5 sequential hostile payloads",
    )
    require(
        sample.read_text(encoding="utf-8") == "hello-rs-manager\n",
        "20 MiB oversized write_text_file payload modified sample.txt on disk!",
    )


@register_test(
    test_id="T3-PW-05",
    tier=3,
    feature="T3",
    findings=["P2", "P5", "CORE-06", "CORE-16"],
    description="F1+F6: Authenticated rs-preview blocks FTP CRLF injection and WebDAV 302 SSRF redirect end-to-end",
    requires_preview=True,
)
def test_t3_pw_05_f1_f6_ftp_crlf_and_webdav_redirect(ctx: TestContext) -> None:
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    with MockFtpServer() as ftp, MockCanaryHttpServer() as canary:
        with MockWebDavServer(mode="redirect", redirect_status=302, redirect_target=f"http://127.0.0.1:{canary.port}/steal") as dav, ctx.spawn_custom_preview() as srv:
            srv.api_post(
                "save_net_connection",
                {"config": {"id": "ftp_pw", "label": "FTP", "protocol": "ftp", "host": "127.0.0.1", "port": ftp.port, "username": "u", "password": "p", "base_path": "/"}},
                timeout=5.0,
            )
            srv.api_post(
                "save_net_connection",
                {"config": {"id": "dav_pw", "label": "DAV", "protocol": "webdav", "host": "127.0.0.1", "port": dav.port, "username": "u", "password": "p", "base_path": "/"}},
                timeout=5.0,
            )

            r_ftp = srv.api_post("net_list_dir", {"conn_id": "ftp_pw", "remote_path": "/pub\r\nDELE /victim\r\n"}, timeout=5.0)
            require(r_ftp.status_code == 400, f"FTP CRLF expected 400, got {r_ftp.status_code}")
            require(not any(c.upper().startswith("DELE") for c in ftp.get_commands()), f"Mock FTP received DELE: {ftp.get_commands()}")

            r_dav = srv.api_post(
                "net_download_to_local",
                {"conn_id": "dav_pw", "remote_path": "/secret.txt", "local_target_dir": str(dl_dir)},
                timeout=5.0,
            )
            require(r_dav.status_code != 200, "WebDAV 302 redirect download unexpectedly succeeded")
            require(canary.hits == 0, f"Canary trap server received {canary.hits} SSRF redirect hit(s)!")


@register_test(
    test_id="T3-PW-06",
    tier=3,
    feature="T3",
    findings=["P2", "P3", "U1", "U2"],
    description="F1+F7: Live rs-preview serving ui/dist enforces strict CSP/headers/boot token, api.ts sends X-RS-Preview-Token, and visual_audit --strict passes",
    requires_preview=True,
)
def test_t3_pw_06_f1_f7_preview_headers_api_ts_and_visual_audit(ctx: TestContext) -> None:
    api_ts = strip_c_style_comments((ctx.repo_root / "ui" / "src" / "api.ts").read_text(encoding="utf-8"))
    require("rs-preview-token" in api_ts, "ui/src/api.ts does not read meta[name='rs-preview-token']")
    require("X-RS-Preview-Token" in api_ts, "ui/src/api.ts does not transmit X-RS-Preview-Token header")
    require("application/json" in api_ts, "ui/src/api.ts missing Content-Type: application/json")

    audit_out = ctx.case_dir / "visual_pw06"
    with ctx.spawn_custom_preview(ui_dist=ctx.ui_dist) as srv:
        r_root = srv.raw_get("/")
        require(r_root.status_code == 200, f"GET / returned {r_root.status_code}")
        require("no-store" in (r_root.header("Cache-Control") or "").lower(), "GET / missing Cache-Control: no-store")
        require((r_root.header("X-Frame-Options") or "").upper() == "DENY", "GET / missing X-Frame-Options: DENY")
        require((r_root.header("X-Content-Type-Options") or "").lower() == "nosniff", "GET / missing nosniff")

        csp = parse_csp(r_root.header("Content-Security-Policy"))
        require("'self'" in csp.get("script-src", []), f"CSP script-src missing 'self': {csp}")
        require(csp.get("object-src") == ["'none'"] and csp.get("frame-ancestors") == ["'none'"], f"Weak CSP: {csp}")

        tok = extract_preview_token_from_html(r_root.text())
        require(tok is not None and len(tok) >= 64, f"GET / missing 64-hex rs-preview-token meta tag: {tok!r}")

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
        require(proc.returncode == 0, f"visual_audit.py --strict failed (rc={proc.returncode}): {proc.stderr[:400] or proc.stdout[:400]}")
        rep = json.loads(proc.stdout)
        require(rep.get("overall_pass") is True, f"visual_audit overall_pass false: {rep.get('assertions')}")
        require(rep["assertions"]["console_errors"]["count"] == 0, "Browser console/CSP errors found")
        require(rep["assertions"]["page_errors"]["count"] == 0, "Browser page errors found")


@register_test(
    test_id="T3-PW-07",
    tier=3,
    feature="T3",
    findings=["CORE-01", "CORE-02", "CORE-04", "CORE-05"],
    description="F2+F3: Wi-Fi Share symlinks pointing to private connections.json and keystore key.pem cannot exfiltrate or overwrite secrets (using /download?path=)",
    requires_preview=True,
)
def test_t3_pw_07_f2_f3_wifi_symlinks_to_private_secrets_blocked(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    wport = allocate_free_port("127.0.0.1")

    with ctx.spawn_custom_preview(umask=0o022) as srv:
        assert srv.data_dir is not None
        r_net = srv.api_post(
            "save_net_connection",
            {"config": {"id": "c_sec", "label": "S", "protocol": "webdav", "host": "127.0.0.1", "port": 8080, "username": "u", "password": "WIFI_SYMLINK_SECRET", "base_path": "/"}},
            timeout=5.0,
        )
        require(r_net.status_code == 200, "save_net_connection failed")
        r_key = srv.api_post("generate_signing_key", {"name": "WifiSecretKey", "common_name": "CN", "organization": "O"}, timeout=45.0)
        require(r_key.status_code == 200, "generate_signing_key failed")
        key_id = r_key.json()["id"]

        conn_path = srv.data_dir / "connections.json"
        key_path = srv.data_dir / "keystores" / key_id / "key.pem"
        orig_conn = conn_path.read_text(encoding="utf-8")
        orig_key = key_path.read_text(encoding="utf-8")

        os.symlink(conn_path, shared / "creds_link.json")
        os.symlink(key_path, shared / "key_link.pem")

        try:
            r_start = srv.api_post("start_wifi_share", {"shared_dir": str(shared), "port": wport}, timeout=5.0)
            require(r_start.status_code == 200, "start_wifi_share failed")
            st = r_start.json()
            actual_p = int(st.get("port") or wport)
            tok = st.get("auth_token") or ""
            auth = [("Host", f"127.0.0.1:{actual_p}")]
            if tok:
                auth.append(("Authorization", encode_basic_auth(st.get("auth_username") or "rsmanager", str(tok))))

            # CRITICAL: Wi-Fi Share download endpoint uses ?path=<rel> (NOT ?name=!)
            r_dl1 = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=creds_link.json", headers=auth, timeout=5.0)
            require(r_dl1.status_code in (400, 403, 404), f"Symlink download of connections.json returned {r_dl1.status_code}")
            require("WIFI_SYMLINK_SECRET" not in r_dl1.text(), "Wi-Fi Share leaked connections.json through symlink!")

            r_dl2 = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=key_link.pem", headers=auth, timeout=5.0)
            require(r_dl2.status_code in (400, 403, 404), f"Symlink download of key.pem returned {r_dl2.status_code}")
            require("PRIVATE KEY" not in r_dl2.text(), "Wi-Fi Share leaked keystore private key through symlink!")

            r_idx = send_http_request("127.0.0.1", actual_p, "GET", "/", headers=auth, timeout=5.0)
            require(r_idx.status_code == 200, f"Authenticated Wi-Fi GET / failed: {r_idx.status_code}")
            csrf = _extract_csrf_field(r_idx.text())
            require(csrf is not None and bool(csrf[1].strip()), "Wi-Fi Share upload form missing hidden CSRF token")
            assert csrf is not None

            ct, mbody = build_multipart_form(
                fields=[csrf],
                files=[("file", "creds_link.json", b"pwned", "application/json")],
            )
            r_up = send_http_request(
                "127.0.0.1",
                actual_p,
                "POST",
                "/upload",
                headers=auth + [("Origin", f"http://127.0.0.1:{actual_p}"), ("Content-Type", ct)],
                body=mbody,
                timeout=5.0,
            )
            require(
                400 <= r_up.status_code < 500 and "csrf" not in r_up.text().lower(),
                f"Upload overwriting symlinked creds_link.json returned {r_up.status_code}: {r_up.text()[:200]}",
            )
            require(conn_path.read_text(encoding="utf-8") == orig_conn, "connections.json was modified via Wi-Fi symlink upload!")
            require(key_path.read_text(encoding="utf-8") == orig_key, "key.pem was modified!")
            require(_mode_octal(conn_path) == 0o600 and _mode_octal(key_path) == 0o600, "Private file mode degraded from 0600")
        finally:
            try:
                srv.api_post("stop_wifi_share", {}, timeout=3.0)
            except Exception:
                pass


@register_test(
    test_id="T3-PW-08",
    tier=3,
    feature="T3",
    findings=["CORE-02", "CORE-03", "CORE-08", "CORE-24"],
    description="F2+F5: Wi-Fi Share prevents overwrite/CRLF split and uploaded malicious zip-slip/symlink archive is blocked by extract_archive",
    requires_preview=True,
)
def test_t3_pw_08_f2_f5_wifi_upload_and_archive_extract_chain(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    out_dir = ctx.case_dir / "extract_out"
    shared.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    (shared / "existing.zip").write_bytes(b"ORIGINAL_ZIP")
    wport = allocate_free_port("127.0.0.1")

    # Build malicious zip containing traversal + symlink
    mal_zip = ctx.case_dir / "mal_payload.zip"
    with zipfile.ZipFile(mal_zip, "w") as zf:
        zf.writestr(zipfile.ZipInfo("../../escaped.txt"), b"ESCAPED")
        zi = zipfile.ZipInfo("sym_passwd")
        zi.create_system = 3
        zi.external_attr = 0o120777 << 16
        zf.writestr(zi, b"/etc/passwd")

    with ctx.spawn_custom_preview() as srv:
        try:
            r_start = srv.api_post("start_wifi_share", {"shared_dir": str(shared), "port": wport}, timeout=5.0)
            require(r_start.status_code == 200, "start_wifi_share failed")
            st = r_start.json()
            actual_p = int(st.get("port") or wport)
            tok = st.get("auth_token") or ""
            auth = [("Host", f"127.0.0.1:{actual_p}")]
            if tok:
                auth.append(("Authorization", encode_basic_auth(st.get("auth_username") or "rsmanager", str(tok))))

            r_idx = send_http_request("127.0.0.1", actual_p, "GET", "/", headers=auth, timeout=5.0)
            require(r_idx.status_code == 200, f"Authenticated Wi-Fi GET / failed: {r_idx.status_code}")
            csrf = _extract_csrf_field(r_idx.text())
            csrf_fields = [csrf] if csrf is not None and csrf[1].strip() else []

            # Attempt overwrite of existing.zip (with valid CSRF so overwrite defense itself is exercised)
            ct1, b1 = build_multipart_form(
                fields=csrf_fields,
                files=[("file", "existing.zip", b"OVERWRITTEN", "application/zip")],
            )
            r_over = send_http_request(
                "127.0.0.1", actual_p, "POST", "/upload",
                headers=auth + [("Origin", f"http://127.0.0.1:{actual_p}"), ("Content-Type", ct1)], body=b1, timeout=5.0
            )
            require(
                r_over.status_code not in (401, 500) and "csrf" not in r_over.text().lower(),
                f"Overwrite test bounced unexpectedly ({r_over.status_code}): {r_over.text()[:200]}",
            )
            require((shared / "existing.zip").read_bytes() == b"ORIGINAL_ZIP", "Wi-Fi Share overwrote existing.zip")

            # Attempt CRLF split filename (with valid CSRF so filename CRLF sanitizer is exercised)
            ct2, b2 = build_multipart_form(
                fields=csrf_fields,
                files=[("file", "evil\r\nX-Split: yes.zip", b"x", "application/zip")],
            )
            r_split = send_http_request(
                "127.0.0.1", actual_p, "POST", "/upload",
                headers=auth + [("Origin", f"http://127.0.0.1:{actual_p}"), ("Content-Type", ct2)], body=b2, timeout=5.0
            )
            require(
                r_split.status_code not in (401, 500) and "csrf" not in r_split.text().lower(),
                f"CRLF upload test bounced unexpectedly ({r_split.status_code}): {r_split.text()[:200]}",
            )
            require(not r_split.has_header("X-Split"), "Wi-Fi upload suffered CRLF header injection")

            # Extract malicious zip via rs-preview -> blocked
            r_ext = srv.api_post(
                "extract_archive",
                {"archive_path": str(mal_zip), "target_dir": str(out_dir), "overwrite": True},
                timeout=5.0,
            )
            require(r_ext.status_code in (400, 403), f"extract_archive on traversal+symlink zip expected 400/403, got {r_ext.status_code}")
            require(not (ctx.case_dir / "escaped.txt").exists(), "extract_archive wrote escaped.txt!")
            require(not os.path.lexists(out_dir / "sym_passwd"), "extract_archive created sym_passwd!")
        finally:
            try:
                srv.api_post("stop_wifi_share", {}, timeout=3.0)
            except Exception:
                pass


@register_test(
    test_id="T3-PW-09",
    tier=3,
    feature="T3",
    findings=["CORE-05", "CORE-07", "CORE-15", "CORE-19"],
    description="F3+F4: Keystore 2048/key-cert enforcement paired with normal-mode root-shell refusal and invalid privilege rejection",
    requires_preview=True,
)
def test_t3_pw_09_f3_f4_keystore_and_privilege_isolation(ctx: TestContext) -> None:
    weak_k, weak_c = make_rsa_keypair_pem(bits=1024, cn="WeakPW09")
    k1, _c1 = make_rsa_keypair_pem(bits=2048, cn="K1PW09")
    _k2, c2 = make_rsa_keypair_pem(bits=2048, cn="K2PW09")

    with ctx.spawn_custom_preview(umask=0o022) as srv:
        assert srv.data_dir is not None
        try:
            r_gen = srv.api_post("generate_signing_key", {"name": "PW09", "common_name": "CN", "organization": "O"}, timeout=45.0)
            require(r_gen.status_code == 200, "generate_signing_key failed")
            kid = r_gen.json()["id"]
            require(_mode_octal(srv.data_dir / "keystores" / kid / "key.pem") == 0o600, "key.pem mode != 0600")

            require(
                srv.api_post("import_signing_key", {"name": "Weak", "key_pem": weak_k, "cert_pem": weak_c}, timeout=5.0).status_code == 400,
                "1024-bit RSA import was not rejected",
            )
            require(
                srv.api_post("import_signing_key", {"name": "Mismatch", "key_pem": k1, "cert_pem": c2}, timeout=5.0).status_code == 400,
                "Mismatched key/cert import was not rejected",
            )

            srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=5.0)
            require(
                srv.api_post("set_privilege_mode", {"mode": "invalid"}, timeout=5.0).status_code == 400,
                "Invalid privilege mode was not rejected",
            )
            require(srv.api_post("get_privilege_mode", {}, timeout=5.0).json() == "normal", "Privilege mode drifted from normal")
            require(
                srv.api_post("run_shell_command", {"command": "id", "cwd": str(ctx.case_dir), "use_root": True}, timeout=5.0).status_code == 403,
                "use_root in normal mode was not denied (403)",
            )
        finally:
            try:
                srv.api_post("set_privilege_mode", {"mode": "normal"}, timeout=3.0)
            except Exception:
                pass


@register_test(
    test_id="T3-PW-10",
    tier=3,
    feature="T3",
    findings=["CORE-05", "CORE-14", "CORE-15", "CORE-21", "CORE-24"],
    description="F3+F5: APK AXML traversal/CRLF rejected, symlink output_path blocked, clean signing roundtrip matches inspect_apk cert_sha256",
    requires_preview=True,
)
def test_t3_pw_10_f3_f5_apk_pipeline_signing_and_symlink_safety(ctx: TestContext) -> None:
    apk = make_minimal_apk(ctx.case_dir / "app.apk")
    protected = ctx.case_dir / "protected.txt"
    protected.write_text("PROTECTED_CONTENT", encoding="utf-8")
    out_link = ctx.case_dir / "out_link.apk"
    os.symlink(protected, out_link)
    signed = ctx.case_dir / "signed.apk"

    with ctx.spawn_custom_preview() as srv:
        for bad_entry in ("../../evil.xml", "res/a\r\nName: fake"):
            r_ax = srv.api_post(
                "save_axml_in_apk", {"apk_path": str(apk), "entry_name": bad_entry, "xml_text": "<manifest/>"}, timeout=5.0
            )
            require(r_ax.status_code in (400, 403), f"save_axml_in_apk({bad_entry!r}) expected 400/403, got {r_ax.status_code}")

        r_gen = srv.api_post("generate_signing_key", {"name": "PW10", "common_name": "PW10", "organization": "Sec"}, timeout=45.0)
        require(r_gen.status_code == 200, "generate_signing_key failed")
        kid = r_gen.json()["id"]
        expected_fp = str(r_gen.json()["sha256_fingerprint"]).replace(":", "").lower()

        r_sym_sign = srv.api_post("sign_apk_with_key_id", {"apk_path": str(apk), "output_path": str(out_link), "key_id": kid}, timeout=45.0)
        require(r_sym_sign.status_code not in (401, 422, 500), f"sign_apk_with_key_id(symlink) unexpected status {r_sym_sign.status_code}")
        require(protected.read_text(encoding="utf-8") == "PROTECTED_CONTENT", "sign_apk_with_key_id followed symlink and overwrote protected.txt!")

        r_sign = srv.api_post("sign_apk_with_key_id", {"apk_path": str(apk), "output_path": str(signed), "key_id": kid}, timeout=45.0)
        require(r_sign.status_code == 200, f"Clean signing failed: {r_sign.status_code} {r_sign.text()[:200]}")
        res = r_sign.json()
        require(res.get("v1_signed") is True and res.get("v2_signed") is True, f"v1/v2 flags false: {res}")

        r_insp = srv.api_post("inspect_apk", {"apk_path": str(signed)}, timeout=10.0)
        require(r_insp.status_code == 200, f"inspect_apk failed: {r_insp.status_code}")
        sig = r_insp.json().get("signature") or {}
        got_fp = str(sig.get("sha256_fingerprint", "")).replace(":", "").lower()
        require(got_fp == expected_fp, f"inspect_apk cert_sha256 {got_fp!r} != {expected_fp!r}")


@register_test(
    test_id="T3-PW-11",
    tier=3,
    feature="T3",
    findings=["CORE-04", "P5", "CORE-16"],
    description="F3+F6: Full password redact/preserve/clear contract verified end-to-end against live mock WebDAV Authorization headers",
    requires_preview=True,
)
def test_t3_pw_11_f3_f6_password_preserve_clear_webdav_roundtrip(ctx: TestContext) -> None:
    with MockWebDavServer() as dav, ctx.spawn_custom_preview() as srv:
        def _save(label: str, pw: str | None) -> dict:
            r = srv.api_post(
                "save_net_connection",
                {"config": {"id": "dav1", "label": label, "protocol": "webdav", "host": "127.0.0.1", "port": dav.port, "username": "alice", "password": pw, "base_path": "/"}},
                timeout=5.0,
            )
            require(r.status_code == 200, f"save({label}) failed: {r.status_code}")
            return r.json()

        _save("Init", "KeepMeSecret99")
        listed = srv.api_post("list_net_connections", {}, timeout=5.0).json()
        require(listed[0].get("has_password") is True and listed[0].get("password") is None, f"Bad redaction: {listed[0]}")

        _save("Renamed", None)
        dav.reset_requests()
        r_ls = srv.api_post("net_list_dir", {"conn_id": "dav1", "remote_path": "/"}, timeout=5.0)
        require(r_ls.status_code == 200, "net_list_dir failed after rename")
        require(
            any(req.get("authorization") == encode_basic_auth("alice", "KeepMeSecret99") for req in dav.requests),
            "Password was not preserved across null-password label rename!",
        )

        _save("Cleared", "")
        listed2 = srv.api_post("list_net_connections", {}, timeout=5.0).json()
        require(listed2[0].get("has_password") is False, f"Password was not cleared: {listed2[0]}")
        dav.reset_requests()
        srv.api_post("net_list_dir", {"conn_id": "dav1", "remote_path": "/"}, timeout=5.0)
        require(
            not any(req.get("authorization") == encode_basic_auth("alice", "KeepMeSecret99") for req in dav.requests),
            "Cleared password was still sent to WebDAV!",
        )


@register_test(
    test_id="T3-PW-12",
    tier=3,
    feature="T3",
    findings=["CORE-08", "CORE-22", "CORE-28"],
    description="F5+F9: Pure-Rust upgraded lockfile (zip>=9.0.5, sevenz-rust2, 0 -sys, forbid(unsafe)) verified alongside live zip/tar.gz/7z roundtrip & zip-slip block",
    requires_preview=True,
)
def test_t3_pw_12_f5_f9_pure_rust_archive_deps_and_live_roundtrip(ctx: TestContext) -> None:
    lock = tomllib.loads((ctx.repo_root / "Cargo.lock").read_text(encoding="utf-8"))
    pkgs = {p["name"]: p["version"] for p in lock.get("package", [])}
    require("sevenz-rust2" in pkgs and "sevenz-rust" not in pkgs, "Cargo.lock not migrated to sevenz-rust2")
    zip_v = tuple(int(x) for x in pkgs.get("zip", "0.0.0").split("-", 1)[0].split(".")[:3])
    require(zip_v >= (9, 0, 5), f"zip crate {pkgs.get('zip')} < 9.0.5")
    require("#![forbid(unsafe_code)]" in (ctx.repo_root / "crates" / "rs-core" / "src" / "lib.rs").read_text(encoding="utf-8"), "Missing forbid(unsafe_code)")

    src = ctx.case_dir / "src"
    src.mkdir(parents=True, exist_ok=True)
    (src / "hello.txt").write_text("ROUNDTRIP_OK", encoding="utf-8")

    srv = ctx.require_preview()
    for fmt, ext in (("zip", "zip"), ("tar_gz", "tar.gz"), ("seven_z", "7z")):
        arch = ctx.case_dir / f"test.{ext}"
        out = ctx.case_dir / f"out_{fmt}"
        out.mkdir(parents=True, exist_ok=True)
        rc = srv.api_post("create_archive", {"sources": [str(src / "hello.txt")], "archive_path": str(arch), "format": fmt}, timeout=10.0)
        require(rc.status_code == 200, f"create_archive({fmt}) failed: {rc.status_code} {rc.text()[:200]}")
        rext = srv.api_post("extract_archive", {"archive_path": str(arch), "target_dir": str(out), "overwrite": True}, timeout=10.0)
        require(rext.status_code == 200, f"extract_archive({fmt}) failed: {rext.status_code}")

    slip = make_zip_slip(ctx.case_dir / "slip.zip", ctx.case_dir / "abs_out.txt")
    r_slip = srv.api_post("extract_archive", {"archive_path": str(slip), "target_dir": str(ctx.case_dir / "slip_out"), "overwrite": True}, timeout=5.0)
    require(r_slip.status_code in (400, 403), f"Zip-slip not rejected by upgraded zip crate: {r_slip.status_code}")


@register_test(
    test_id="T3-PW-13",
    tier=3,
    feature="T3",
    findings=["T1", "T2", "T3", "U6", "PLAT-01", "PLAT-02"],
    description="F7+F8: 3-layer alignment across ui/src/androidBridge.ts, crates/rs-tauri/src/lib.rs, and generated MainActivity.kt",
    requires_preview=False,
)
def test_t3_pw_13_f7_f8_three_layer_bridge_and_origin_alignment(ctx: TestContext) -> None:
    gen_dir = create_mock_android_project(ctx.case_dir, hostile_defaults=False)
    env = os.environ.copy()
    env["ANDROID_GEN_DIR"] = str(gen_dir)
    proc = subprocess.run(["bash", str(ctx.repo_root / "scripts" / "init-android.sh")], cwd=str(ctx.repo_root), env=env, capture_output=True, text=True, timeout=30.0)
    require(proc.returncode == 0, f"init-android.sh failed: {proc.stderr[:400]}")

    kt_raw = (gen_dir / "app" / "src" / "main" / "java" / "dev" / "rsmanager" / "app" / "MainActivity.kt").read_text(encoding="utf-8")
    kt_methods = set(extract_kotlin_js_interface_methods(kt_raw).keys())
    bridge_ts = strip_c_style_comments((ctx.repo_root / "ui" / "src" / "androidBridge.ts").read_text(encoding="utf-8"))
    m_iface = re.search(r"interface\s+RawAndroidBridge\s*\{([\s\S]*?)\}", bridge_ts)
    require(m_iface is not None, "RawAndroidBridge interface not found in ui/src/androidBridge.ts")
    assert m_iface is not None
    ts_methods = set(re.findall(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\??\s*:\s*\(", m_iface.group(1), re.MULTILINE))
    require(ts_methods == kt_methods and len(kt_methods) == 9, f"Bridge method mismatch TS={sorted(ts_methods)} vs KT={sorted(kt_methods)}")

    tauri_rs = strip_c_style_comments((ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs").read_text(encoding="utf-8"), rust_raw_strings=True)
    require(".on_navigation(" in tauri_rs and "tauri.localhost" in tauri_rs, "rs-tauri missing on_navigation tauri.localhost allowlist")
    require("tauri.localhost" in kt_raw and "FLAG_DEBUGGABLE" in kt_raw, "MainActivity.kt missing tauri.localhost + FLAG_DEBUGGABLE check")
    require("dataDir" in kt_raw and ("canonicalFile" in kt_raw or "canonicalPath" in kt_raw), "MainActivity.kt missing canonical dataDir guard")

    node_bin = shutil.which("node")
    require(node_bin is not None, "node not available")
    assert node_bin is not None
    node_res = subprocess.run(
        [
            node_bin, "--input-type=module", "-e",
            'let n=0; globalThis.window={AndroidBridge:{installApk:()=>{n++;return "{}";}}}; '
            'const m=await import("./ui/src/androidBridge.ts"); '
            'const r1=m.installApkNative("/a\\x00.apk"); const r2=m.installApkNative("a.zip!/b.apk"); const r3=m.installApkNative("net://c/b.apk"); '
            'console.log(JSON.stringify({n, ok:[r1.ok,r2.ok,r3.ok]}));',
        ],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=15.0,
    )
    require(node_res.returncode == 0, f"Node bridge check failed: {node_res.stderr}")
    parsed = json.loads(node_res.stdout.strip().splitlines()[-1])
    require(parsed["n"] == 0 and parsed["ok"] == [False, False, False], f"JS bridge layer failed to block hostile paths: {parsed}")


@register_test(
    test_id="T3-PW-14",
    tier=3,
    feature="T3",
    findings=["PLAT-03", "PLAT-05", "PLAT-07", "PLAT-09", "PLAT-11", "PLAT-14"],
    description="F8+F9: Cross-layer alignment across init-android.sh output, CI workflow, rs-tauri Cargo.lock, and Android/security docs",
    requires_preview=False,
)
def test_t3_pw_14_f8_f9_android_ci_lockfile_and_docs_alignment(ctx: TestContext) -> None:
    gen_dir = create_mock_android_project(ctx.case_dir, hostile_defaults=True)
    env = os.environ.copy()
    env["ANDROID_GEN_DIR"] = str(gen_dir)
    proc = subprocess.run(["bash", str(ctx.repo_root / "scripts" / "init-android.sh")], cwd=str(ctx.repo_root), env=env, capture_output=True, text=True, timeout=30.0)
    require(proc.returncode == 0, f"init-android.sh failed: {proc.stderr[:400]}")

    manifest = ET.parse(gen_dir / "app" / "src" / "main" / "AndroidManifest.xml").getroot()
    app = manifest.find("application")
    require(app is not None and app.attrib.get(f"{ANDROID_NS}allowBackup") == "false", "Manifest allowBackup != false")
    require(app is not None and app.attrib.get(f"{ANDROID_NS}usesCleartextTraffic") in (None, "false"), "Manifest cleartext != false")
    fp_tags = [c.tag for c in ET.parse(gen_dir / "app" / "src" / "main" / "res" / "xml" / "file_paths.xml").getroot()]
    require("root-path" not in fp_tags, "file_paths.xml still contains root-path")

    wf_raw = (ctx.repo_root / ".github" / "workflows" / "android-apk.yml").read_text(encoding="utf-8")
    wf = parse_gha_workflow(wf_raw)
    wf_active = "\n".join(wf["raw_non_comment_lines"])
    require("init-android.sh" in wf_active, "CI workflow does not invoke scripts/init-android.sh")
    require("rsmanager123" not in wf_active, "CI workflow still contains rsmanager123")
    require((ctx.repo_root / "crates" / "rs-tauri" / "Cargo.lock").is_file(), "crates/rs-tauri/Cargo.lock missing")
    require((ctx.repo_root / "SECURITY.md").is_file(), "SECURITY.md missing")


@register_test(
    test_id="T3-PW-15",
    tier=3,
    feature="T3",
    findings=["P1", "P3", "P6", "PLAT-12", "PLAT-14"],
    description="F1+F9: Default loopback rs-preview + visual_audit.py --strict (no --out-dir) creates 0700 mkdtemp dir and aligns with multilingual READMEs",
    requires_preview=True,
)
def test_t3_pw_15_f1_f9_loopback_visual_audit_and_docs(ctx: TestContext) -> None:
    created_out_dir: Path | None = None
    try:
        with ctx.spawn_custom_preview(ui_dist=ctx.ui_dist, set_default_host=False) as srv:
            endpoints = [(ip, p) for ip, p in srv.get_bound_tcp_endpoints() if p == srv.port]
            require(bool(endpoints) and all(ip in ("127.0.0.1", "::1") for ip, _ in endpoints), f"Default bind not loopback: {endpoints}")

            proc = subprocess.run(
                [
                    "python3",
                    str(ctx.repo_root / "scripts" / "visual_audit.py"),
                    "--url",
                    f"http://127.0.0.1:{srv.port}",
                    "--strict",
                ],
                cwd=str(ctx.repo_root),
                capture_output=True,
                text=True,
                timeout=90.0,
            )
            require(proc.returncode == 0, f"visual_audit.py --strict failed (rc={proc.returncode}): {proc.stderr[:400] or proc.stdout[:400]}")
            rep = json.loads(proc.stdout)
            out_dir_str = str(rep.get("out_dir", ""))
            if out_dir_str and out_dir_str != "/tmp/rs-visual-audit":
                created_out_dir = Path(out_dir_str)
            require(out_dir_str != "/tmp/rs-visual-audit", "visual_audit.py still used predictable /tmp/rs-visual-audit default!")
            require(rep.get("overall_pass") is True, f"visual_audit overall_pass false: {rep.get('assertions')}")
            require(rep["assertions"]["console_errors"]["count"] == 0, "console_errors > 0")
            require(rep["assertions"]["page_errors"]["count"] == 0, "page_errors > 0")
            require(_mode_octal(Path(out_dir_str)) == 0o700, f"visual_audit default out_dir mode != 0700: {oct(_mode_octal(Path(out_dir_str)))}")

        for rname in ("README.md", "README.ru.md", "README.zh-CN.md"):
            txt = (ctx.repo_root / rname).read_text(encoding="utf-8")
            require("127.0.0.1" in txt, f"{rname} does not document loopback 127.0.0.1 default bind")
    finally:
        if created_out_dir is not None and created_out_dir.exists():
            rmtree_force(created_out_dir)
