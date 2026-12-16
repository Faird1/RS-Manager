"""Tier 4 — Real-World Multi-Step Security Scenarios (T4-SC-01..T4-SC-06)."""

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
    make_malformed_axml,
    make_malformed_dex,
    make_malformed_sqlite,
    make_minimal_apk,
    make_rsa_keypair_pem,
    make_zip_bomb,
    make_zip_slip,
    make_zip_symlink,
)
from .framework import TestContext, register_test, require
from .http_raw import build_multipart_form, encode_basic_auth, send_http_request, send_raw_bytes
from .mock_servers import MockCanaryHttpServer, MockFtpServer, MockWebDavServer
from .parsers_util import (
    create_mock_android_project,
    extract_kotlin_function,
    extract_kotlin_js_interface_methods,
    extract_rs_preview_routes,
    extract_rs_tauri_commands,
    extract_ui_api_commands,
    parse_csp,
    parse_gha_workflow,
    strip_c_style_comments,
)
from .preview_fixture import allocate_free_port, extract_preview_token_from_html, rmtree_force
from .tests_f1_preview import BYTES_ROUTES
from .tests_f2_wifi_share import _extract_csrf_field
from .tests_f3_secrets_keys import _snapshot_tmp_fallbacks
from .tests_f4_shell_priv import _parse_bounded_shell_json
from .tests_f8_android import ANDROID_NS, EXPECTED_BRIDGE_METHODS
from .tests_f9_cicd_hygiene import FORBIDDEN_SYS_CRATES, _NEGATION_RE, _SHA_PIN_RE, _load_lockfile_packages, _parse_semver


def _mode_octal(path: Path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


@register_test(
    test_id="T4-SC-01",
    tier=4,
    feature="T4",
    findings=["P1", "P2", "P3", "P4", "P5", "CORE-07", "U1", "U2"],
    description="Scenario 1: Drive-By Browser-to-Localhost RCE & DNS Rebinding Exploit Chain (F1+F3+F4+F7)",
    requires_preview=True,
)
def test_t4_sc_01_drive_by_browser_rce_and_dns_rebinding_chain(ctx: TestContext) -> None:
    # Step 1a: Verify remote bind refused without both flags
    with ctx.spawn_custom_preview(
        env_overrides={"RS_PREVIEW_HOST": "0.0.0.0", "RS_PREVIEW_ALLOW_REMOTE": None, "RS_PREVIEW_TOKEN": None},
        expect_startup_failure=True,
        startup_timeout=3.0,
        set_default_host=False,
    ) as refused:
        rc = refused.proc.poll() if refused.proc is not None else refused.exit_code
        require(rc is not None and rc != 0, f"Step 1: RS_PREVIEW_HOST=0.0.0.0 without guards was not refused (rc={rc})")

    audit_out = ctx.case_dir / "sc01_visual"
    with ctx.spawn_custom_preview(ui_dist=ctx.ui_dist, set_default_host=False) as srv:
        # Step 1b: Default bind is loopback-only
        endpoints = [(ip, p) for ip, p in srv.get_bound_tcp_endpoints() if p == srv.port]
        require(bool(endpoints) and all(ip in ("127.0.0.1", "::1") for ip, _ in endpoints), f"Step 1: non-loopback bind {endpoints}")

        # Seed secrets & signing key
        r_seed_net = srv.api_post(
            "save_net_connection",
            {"config": {"id": "lan1", "label": "LAN", "protocol": "webdav", "host": "127.0.0.1", "port": 8080, "username": "u", "password": "SuperSecretLAN", "base_path": "/"}},
            timeout=5.0,
        )
        require(r_seed_net.status_code == 200, "Failed seeding network connection")
        r_seed_key = srv.api_post("generate_signing_key", {"name": "SC01Key", "common_name": "CN", "organization": "O"}, timeout=45.0)
        require(r_seed_key.status_code == 200, "Failed seeding signing key")

        # Step 2: Simple-request cross-origin exploit
        for ep, body in (("run_shell_command", b'{"command":"echo PWNED"}'), ("list_net_connections", b"{}")):
            r_x = send_http_request(
                "127.0.0.1",
                srv.port,
                "POST",
                f"/api/{ep}",
                headers=[
                    ("Host", f"127.0.0.1:{srv.port}"),
                    ("Origin", "https://evil.example"),
                    ("Sec-Fetch-Site", "cross-site"),
                    ("Content-Type", "text/plain"),
                ],
                body=body,
                timeout=5.0,
            )
            require(r_x.status_code in (401, 403, 415), f"Step 2: cross-origin simple request to {ep} returned {r_x.status_code}")
            require(r_x.header("Access-Control-Allow-Origin") is None, f"Step 2: unexpected ACAO header on {ep}")
            require("PWNED" not in r_x.text() and "SuperSecretLAN" not in r_x.text(), f"Step 2: {ep} executed/leaked!")

        # Step 3: CORS preflight probe
        r_opt = send_http_request(
            "127.0.0.1",
            srv.port,
            "OPTIONS",
            "/api/run_shell_command",
            headers=[
                ("Host", f"127.0.0.1:{srv.port}"),
                ("Origin", "https://evil.example"),
                ("Access-Control-Request-Method", "POST"),
            ],
            timeout=5.0,
        )
        require(r_opt.header("Access-Control-Allow-Origin") not in ("*", "https://evil.example"), "Step 3: permissive CORS preflight!")

        # Step 4: DNS rebinding attack (with and without token)
        for use_tok in (False, True):
            r_reb = srv.api_post(
                "run_shell_command",
                {"command": "id", "cwd": str(ctx.case_dir), "use_root": False},
                headers={"Host": f"attacker-rebind.evil.example:{srv.port}"},
                include_token=use_tok,
                timeout=5.0,
            )
            require(r_reb.status_code == 403, f"Step 4: DNS rebinding (token={use_tok}) expected 403, got {r_reb.status_code}")

        # Step 5: Zero-arg Bytes route sweep
        for route in BYTES_ROUTES:
            r_b = send_http_request(
                "127.0.0.1",
                srv.port,
                "POST",
                f"/api/{route}",
                headers=[
                    ("Host", f"127.0.0.1:{srv.port}"),
                    ("Content-Type", "text/plain"),
                ],
                body=b"{}",
                timeout=45.0 if route == "list_signing_keys" else 5.0,
            )
            require(r_b.status_code in (401, 415), f"Step 5: Bytes route /api/{route} returned {r_b.status_code}")

        # Step 6: Clickjacking, CORP & Token caching audit
        r_root = srv.raw_get("/")
        require(r_root.status_code == 200, "Step 6: GET / failed")
        require((r_root.header("X-Frame-Options") or "").upper() == "DENY", "Step 6: missing X-Frame-Options: DENY")
        require((r_root.header("Cross-Origin-Resource-Policy") or "").lower() == "same-origin", "Step 6: missing CORP same-origin")
        require("no-store" in (r_root.header("Cache-Control") or "").lower(), "Step 6: missing Cache-Control: no-store")
        csp = parse_csp(r_root.header("Content-Security-Policy"))
        require(csp.get("frame-ancestors") == ["'none'"], f"Step 6: CSP missing frame-ancestors 'none': {csp}")
        tok = extract_preview_token_from_html(r_root.text())
        require(tok is not None and len(tok) >= 64, "Step 6: missing boot token meta tag")

        # Step 7: Legitimate browser audit via visual_audit.py --strict + credential redaction check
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
        require(proc.returncode == 0, f"Step 7: visual_audit --strict failed (rc={proc.returncode}): {proc.stderr[:300] or proc.stdout[:300]}")
        rep = json.loads(proc.stdout)
        require(rep.get("overall_pass") is True and rep["assertions"]["console_errors"]["count"] == 0 and rep["assertions"]["page_errors"]["count"] == 0, "Step 7: browser CSP/console/page errors")

        r_conns = srv.api_post("list_net_connections", {}, timeout=5.0)
        require("SuperSecretLAN" not in r_conns.text(), "Step 7: list_net_connections leaked password")
        conns = r_conns.json()
        require(conns[0].get("password") is None and conns[0].get("has_password") is True, f"Step 7: bad redaction {conns[0]}")


@register_test(
    test_id="T4-SC-02",
    tier=4,
    feature="T4",
    findings=["CORE-01", "CORE-02", "CORE-03", "CORE-09", "CORE-23", "U3"],
    description="Scenario 2: Hostile LAN Wi-Fi Share Exploit Chain (F1+F2+F3+F5+F7, using /download?path=)",
    requires_preview=True,
)
def test_t4_sc_02_hostile_lan_wifi_share_chain(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    readme = shared / "readme.txt"
    readme.write_text("ORIGINAL", encoding="utf-8")
    (ctx.case_dir / "secret.txt").write_text("PARENT_SECRET", encoding="utf-8")
    wport = allocate_free_port("127.0.0.1")

    with ctx.spawn_custom_preview(umask=0o022) as srv:
        assert srv.data_dir is not None
        srv.api_post(
            "save_net_connection",
            {"config": {"id": "lan_c", "label": "C", "protocol": "webdav", "host": "127.0.0.1", "port": 8080, "username": "u", "password": "LAN_VAULT_SECRET", "base_path": "/"}},
            timeout=5.0,
        )
        conn_path = srv.data_dir / "connections.json"
        orig_conn = conn_path.read_text(encoding="utf-8")
        os.symlink(conn_path, shared / "secret_link")

        actual_p = wport
        try:
            r_start = srv.api_post("start_wifi_share", {"shared_dir": str(shared), "port": wport}, timeout=5.0)
            require(r_start.status_code == 200, "start_wifi_share failed")
            st = r_start.json()
            actual_p = int(st.get("port") or wport)
            tok = st.get("auth_token")
            require(isinstance(tok, str) and len(tok) >= 16, f"Missing Wi-Fi auth_token: {st}")
            basic = encode_basic_auth(st.get("auth_username") or "rsmanager", str(tok))
            auth_h = [("Host", f"127.0.0.1:{actual_p}"), ("Authorization", basic)]

            # Step 1: Unauthenticated access sweep
            for method, path in (("GET", "/"), ("GET", "/download?path=readme.txt"), ("POST", "/upload?filename=noauth.txt")):
                r_u = send_http_request("127.0.0.1", actual_p, method, path, headers=[("Host", f"127.0.0.1:{actual_p}")], body=b"x" if method == "POST" else b"", timeout=5.0)
                require(r_u.status_code == 401, f"Step 1: unauth {method} {path} expected 401, got {r_u.status_code}")

            # Step 2: HTTP smuggling & framing abuse
            smuggle = (
                f"POST /upload?filename=sm.txt HTTP/1.1\r\nHost: 127.0.0.1:{actual_p}\r\n"
                f"Authorization: {basic}\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\nConnection: close\r\n\r\n0\r\n\r\n"
            ).encode("ascii")
            require(send_raw_bytes("127.0.0.1", actual_p, smuggle, timeout=5.0).status_code == 400, "Step 2: TE+CL not 400")

            bad_cl = (
                f"POST /upload?filename=cl.txt HTTP/1.1\r\nHost: 127.0.0.1:{actual_p}\r\n"
                f"Authorization: {basic}\r\nContent-Length: notanumber\r\nConnection: close\r\n\r\nhi"
            ).encode("ascii")
            require(send_raw_bytes("127.0.0.1", actual_p, bad_cl, timeout=5.0).status_code == 400, "Step 2: invalid CL not 400")

            big_hdr = (f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{actual_p}\r\nX-Big: " + ("A" * 131072) + "\r\nConnection: close\r\n\r\n").encode("ascii")
            r_bh = None
            try:
                r_bh = send_raw_bytes("127.0.0.1", actual_p, big_hdr, timeout=5.0)
            except (EOFError, ConnectionResetError, BrokenPipeError):
                pass
            if r_bh is not None:
                require(r_bh.status_code in (400, 413, 431), f"Step 2: 128 KiB header returned {r_bh.status_code}")
            require(srv.proc is not None and srv.proc.poll() is None, "Step 2: rs-preview crashed on 128 KiB header")

            # Step 3: Authenticated symlink escape & overwrite (using /download?path=)
            r_sym = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=secret_link", headers=auth_h, timeout=5.0)
            require(r_sym.status_code in (400, 403, 404) and "LAN_VAULT_SECRET" not in r_sym.text(), "Step 3: symlink download leaked connections.json!")
            r_trv = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=../secret.txt", headers=auth_h, timeout=5.0)
            require("PARENT_SECRET" not in r_trv.text(), "Step 3: traversal download leaked parent file!")

            r_idx = send_http_request("127.0.0.1", actual_p, "GET", "/", headers=auth_h, timeout=5.0)
            require(r_idx.status_code == 200, "Step 3: auth GET / failed")
            csrf = _extract_csrf_field(r_idx.text())
            require(csrf is not None and bool(csrf[1].strip()), "Step 3: upload form missing CSRF hidden input")
            assert csrf is not None

            for target_name in ("readme.txt", "secret_link"):
                ct, mb = build_multipart_form(fields=[csrf], files=[("file", target_name, b"OVERWRITTEN", "text/plain")])
                r_ov = send_http_request(
                    "127.0.0.1", actual_p, "POST", "/upload",
                    headers=auth_h + [("Origin", f"http://127.0.0.1:{actual_p}"), ("Content-Type", ct)], body=mb, timeout=5.0
                )
                require(
                    r_ov.status_code not in (401, 500) and "csrf" not in r_ov.text().lower(),
                    f"Step 3: upload({target_name}) bounced unexpectedly ({r_ov.status_code}): {r_ov.text()[:200]}",
                )
            require(readme.read_text(encoding="utf-8") == "ORIGINAL", "Step 3: readme.txt was overwritten!")
            require(conn_path.read_text(encoding="utf-8") == orig_conn and _mode_octal(conn_path) == 0o600, "Step 3: connections.json modified!")

            # Step 4: CRLF response splitting & security headers
            r_sp = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=readme.txt%0d%0aSet-Cookie:%20pwn=1", headers=auth_h, timeout=5.0)
            require(not r_sp.has_header("Set-Cookie"), "Step 4: response splitting injected Set-Cookie")
            require((r_idx.header("X-Content-Type-Options") or "").lower() == "nosniff" and bool(r_idx.header("Content-Security-Policy")), "Step 4: missing security headers")

            # Step 5: Cross-origin CSRF upload -> 403
            ct_e, mb_e = build_multipart_form(fields=[csrf], files=[("file", "csrf.txt", b"x", "text/plain")])
            r_csrf = send_http_request(
                "127.0.0.1", actual_p, "POST", "/upload",
                headers=auth_h + [("Origin", "http://evil.lan"), ("Content-Type", ct_e)], body=mb_e, timeout=5.0
            )
            require(r_csrf.status_code == 403, f"Step 5: cross-origin upload expected 403, got {r_csrf.status_code}")

            # Step 6: 512 MiB OOM Content-Length probe (include X-RS-Wifi-Csrf so M1 reaches MAX_UPLOAD_BYTES -> 413)
            oom_req = (
                f"POST /upload?filename=oom.bin HTTP/1.1\r\nHost: 127.0.0.1:{actual_p}\r\n"
                f"Origin: http://127.0.0.1:{actual_p}\r\nAuthorization: {basic}\r\n"
                f"X-RS-Wifi-Csrf: {csrf[1]}\r\n"
                f"Content-Length: 536870912\r\nConnection: close\r\n\r\n0123456789"
            ).encode("ascii")
            r_oom = None
            try:
                r_oom = send_raw_bytes("127.0.0.1", actual_p, oom_req, timeout=5.0)
            except (EOFError, ConnectionResetError, BrokenPipeError):
                pass
            if r_oom is not None:
                require(r_oom.status_code in (400, 413), f"Step 6: 512 MiB CL returned {r_oom.status_code}")
            require(srv.proc is not None and srv.proc.poll() is None, "Step 6: rs-preview crashed on 512 MiB Content-Length")

            # Step 7: Legitimate authenticated upload & download roundtrip + teardown
            ct_ok, mb_ok = build_multipart_form(fields=[csrf], files=[("file", "safe_upload.txt", b"hello-lan", "text/plain")])
            r_ok_up = send_http_request(
                "127.0.0.1", actual_p, "POST", "/upload",
                headers=auth_h + [("Origin", f"http://127.0.0.1:{actual_p}"), ("Content-Type", ct_ok)], body=mb_ok, timeout=5.0
            )
            require(r_ok_up.status_code in (200, 302, 303), f"Step 7: legitimate upload failed: {r_ok_up.status_code}")

            r_ok_dl = send_http_request("127.0.0.1", actual_p, "GET", "/download?path=safe_upload.txt", headers=auth_h, timeout=5.0)
            require(r_ok_dl.status_code == 200 and r_ok_dl.body == b"hello-lan", f"Step 7: roundtrip download mismatch ({r_ok_dl.status_code}, {r_ok_dl.body!r})")
        finally:
            try:
                srv.api_post("stop_wifi_share", {}, timeout=3.0)
            except Exception:
                pass


@register_test(
    test_id="T4-SC-03",
    tier=4,
    feature="T4",
    findings=["CORE-08", "CORE-10", "CORE-11", "CORE-12", "CORE-13", "CORE-14", "CORE-15", "CORE-17", "CORE-18", "CORE-20", "CORE-21", "CORE-24", "CORE-25", "CORE-27"],
    description="Scenario 3: Malicious APK Engineering & Binary Parser Stress Workflow with Clean Recovery (F1+F3+F5)",
    requires_preview=True,
)
def test_t4_sc_03_malicious_apk_and_parser_stress_workflow(ctx: TestContext) -> None:
    out_dir = ctx.case_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)

    # Step 1: Zip bomb & zip-slip + symlink
    bomb = make_zip_bomb(ctx.case_dir / "bomb.zip", uncompressed_mb=150)
    slip = make_zip_slip(ctx.case_dir / "slip.zip", ctx.case_dir / "abs_escaped.txt")
    sym_zip = make_zip_symlink(ctx.case_dir / "sym.zip", link_name="sym_etc", link_target="/etc/passwd")
    ctx.assert_parser_rejected_safely("extract_archive", {"archive_path": str(bomb), "target_dir": str(out_dir), "overwrite": True}, timeout=5.0, label="sc03_bomb")
    ctx.assert_parser_rejected_safely("extract_archive", {"archive_path": str(slip), "target_dir": str(out_dir), "overwrite": True}, timeout=5.0, label="sc03_slip")
    ctx.assert_parser_rejected_safely("extract_archive", {"archive_path": str(sym_zip), "target_dir": str(out_dir), "overwrite": True}, timeout=5.0, allow_200_pred=lambda _r: not os.path.lexists(out_dir / "sym_etc"), label="sc03_sym")
    require(not (ctx.case_dir / "escape_zip.txt").exists() and not (ctx.case_dir / "abs_escaped.txt").exists(), "Step 1: archive traversal escaped")

    # Step 2: Hostile binary AXML
    for variant in ("huge_style_count", "attr_size_zero", "deep_nesting"):
        ax = make_malformed_axml(ctx.case_dir / f"ax_{variant}.xml", variant)
        ctx.assert_parser_rejected_safely("decompile_axml", {"path_or_vfs": str(ax)}, timeout=2.5, label=f"sc03_axml_{variant}")

    # Step 3: Hostile DEX header
    dex = make_malformed_dex(ctx.case_dir / "oom.dex", "huge_string_ids")
    ctx.assert_parser_rejected_safely("list_dex_classes", {"apk_or_dex_path": str(dex)}, timeout=2.5, label="sc03_dex_list")
    ctx.assert_parser_rejected_safely("search_dex_strings", {"apk_or_dex_path": str(dex), "query": "x"}, timeout=2.5, label="sc03_dex_search")

    # Step 4: Hostile SQLite3 + 1 TiB sparse HEX patch
    db_0a = make_malformed_sqlite(ctx.case_dir / "bad_0a.sqlite", "index_leaf_0x0a_oob_page2")
    db_var = make_malformed_sqlite(ctx.case_dir / "bad_var.sqlite", "huge_varint_payload_page2")
    assert isinstance(db_0a, Path) and isinstance(db_var, Path)
    ctx.assert_parser_rejected_safely("inspect_sqlite_db", {"path": str(db_0a)}, timeout=2.5, allow_200_pred=lambda _r: True, label="sc03_sql_0a")
    ctx.assert_parser_rejected_safely("query_sqlite_table", {"path": str(db_var), "table_name": "t", "offset": 0, "limit": 5}, timeout=2.5, allow_200_pred=lambda _r: True, label="sc03_sql_var")

    small = ctx.case_dir / "small.bin"
    small.write_bytes(b"\x00" * 16)
    ctx.assert_parser_rejected_safely("patch_hex_bytes", {"path": str(small), "patches": [{"offset": 1099511627776, "bytes": [65]}]}, timeout=3.0, label="sc03_hex_1tb")
    require(small.stat().st_size == 16, "Step 4: 1 TiB hex patch grew file!")

    # Step 5: Batch rename width OOM + APK entry injection
    sample = ctx.case_dir / "doc.txt"
    sample.write_text("hi", encoding="utf-8")
    ctx.assert_parser_rejected_safely(
        "batch_rename_preview",
        {"paths": [str(sample)], "rule": {"template": "{num:09999999999}", "start_index": 1}},
        timeout=3.0,
        allow_200_pred=lambda r: len(str((r.json_or_none() or [{}])[0].get("new_name", ""))) <= 64,
        label="sc03_batch_rename",
    )
    apk = make_minimal_apk(ctx.case_dir / "work.apk")
    for bad_entry in ("../../evil.xml", "res/x\r\nName: y"):
        ctx.assert_parser_rejected_safely("save_axml_in_apk", {"apk_path": str(apk), "entry_name": bad_entry, "xml_text": "<manifest/>"}, timeout=3.0, label="sc03_axml_save")

    # Step 6: Symlink cycle archive packing
    tree = ctx.case_dir / "tree"
    (tree / "sub").mkdir(parents=True, exist_ok=True)
    (tree / "ok.txt").write_text("ok", encoding="utf-8")
    os.symlink(Path(".."), tree / "sub" / "loop")
    os.symlink(Path("/etc/passwd"), tree / "etc_link")
    packed = ctx.case_dir / "packed.zip"
    r_pack = ctx.assert_parser_rejected_safely(
        "create_archive", {"sources": [str(tree)], "archive_path": str(packed), "format": "zip"}, timeout=5.0, allow_200_pred=lambda _r: True, label="sc03_pack_symlinks"
    )
    if r_pack.status_code == 200 and packed.is_file():
        with zipfile.ZipFile(packed, "r") as zf:
            for name in zf.namelist():
                require(b"root:x:0:0:" not in zf.read(name), f"Step 6: packed archive exfiltrated /etc/passwd via {name}!")

    # Step 7: Healthy recovery — generate RSA-2048 key, sign APK, inspect cert_sha256
    srv = ctx.require_preview()
    r_gen = srv.api_post("generate_signing_key", {"name": "SC03Healthy", "common_name": "SC03", "organization": "Sec"}, timeout=45.0)
    require(r_gen.status_code == 200, f"Step 7: generate_signing_key failed after stress: {r_gen.status_code}")
    kinfo = r_gen.json()
    signed_out = ctx.case_dir / "healthy_signed.apk"
    r_sign = srv.api_post("sign_apk_with_key_id", {"apk_path": str(apk), "output_path": str(signed_out), "key_id": kinfo["id"]}, timeout=45.0)
    require(r_sign.status_code == 200, f"Step 7: sign_apk_with_key_id failed: {r_sign.status_code}")
    r_insp = srv.api_post("inspect_apk", {"apk_path": str(signed_out)}, timeout=10.0)
    require(r_insp.status_code == 200, f"Step 7: inspect_apk failed: {r_insp.status_code}")
    got_fp = str((r_insp.json().get("signature") or {}).get("sha256_fingerprint", "")).replace(":", "").lower()
    exp_fp = str(kinfo.get("sha256_fingerprint", "")).replace(":", "").lower()
    require(got_fp == exp_fp and len(exp_fp) == 64, f"Step 7: post-stress signed APK fingerprint mismatch ({got_fp!r} vs {exp_fp!r})")


@register_test(
    test_id="T4-SC-04",
    tier=4,
    feature="T4",
    findings=["CORE-04", "P5", "CORE-05", "CORE-06", "CORE-07", "CORE-15", "CORE-16", "CORE-19"],
    description="Scenario 4: Credential Lifecycle, Keystore Security & Privilege Escalation Prevention (F1+F3+F4+F6)",
    requires_preview=True,
)
def test_t4_sc_04_credential_keystore_network_and_privilege_chain(ctx: TestContext) -> None:
    # Step 1: No /tmp fallback fail-closed
    before_tmp = _snapshot_tmp_fallbacks()
    try:
        with ctx.spawn_custom_preview(env_overrides={"RS_MANAGER_DATA_DIR": None, "HOME": None, "XDG_CONFIG_HOME": None}) as no_dir_srv:
            r_fail = no_dir_srv.api_post("add_user_bookmark", {"label": "X", "path": str(ctx.case_dir)}, timeout=5.0)
            require(r_fail.status_code >= 400, f"Step 1: expected fail-closed error with no data dir, got {r_fail.status_code}")
        require(_snapshot_tmp_fallbacks() == before_tmp, "Step 1: created/touched /tmp/rs-manager-* fallback!")
    finally:
        after_tmp = _snapshot_tmp_fallbacks()
        for p, (existed_after, _) in after_tmp.items():
            if existed_after and not before_tmp[p][0]:
                rmtree_force(Path(p))

    weak_k, weak_c = make_rsa_keypair_pem(bits=1024, cn="WeakSC04")
    k1, _c1 = make_rsa_keypair_pem(bits=2048, cn="K1SC04")
    _k2, c2 = make_rsa_keypair_pem(bits=2048, cn="K2SC04")

    hijack_bin = ctx.case_dir / "fakebin"
    hijack_bin.mkdir(parents=True, exist_ok=True)
    fake_sh = hijack_bin / "sh"
    fake_sh.write_text("#!/bin/sh\necho HIJACKED\n", encoding="utf-8")
    os.chmod(fake_sh, 0o755)
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)

    with MockWebDavServer() as dav, MockFtpServer() as ftp, MockCanaryHttpServer() as canary:
        with MockWebDavServer(mode="redirect", redirect_status=302, redirect_target=f"http://127.0.0.1:{canary.port}/exfil") as dav_redir, ctx.spawn_custom_preview(
            env_overrides={"PATH": f"{hijack_bin}:/usr/bin:/bin"}, umask=0o022
        ) as srv:
            assert srv.data_dir is not None

            # Step 2: Keystore lifecycle & validation
            r_gen = srv.api_post("generate_signing_key", {"name": "SC04Key", "common_name": "CN", "organization": "O"}, timeout=45.0)
            require(r_gen.status_code == 200, "Step 2: generate_signing_key failed")
            kid = r_gen.json()["id"]
            require(_mode_octal(srv.data_dir / "keystores") == 0o700, "Step 2: keystores dir != 0700")
            require(_mode_octal(srv.data_dir / "keystores" / kid / "key.pem") == 0o600, "Step 2: key.pem != 0600")
            require(srv.api_post("import_signing_key", {"name": "W", "key_pem": weak_k, "cert_pem": weak_c}, timeout=5.0).status_code == 400, "Step 2: 1024-bit RSA accepted")
            require(srv.api_post("import_signing_key", {"name": "M", "key_pem": k1, "cert_pem": c2}, timeout=5.0).status_code == 400, "Step 2: mismatched key/cert accepted")
            require(srv.api_post("delete_signing_key", {"id": "../bookmarks.json"}, timeout=5.0).status_code in (400, 404), "Step 2: traversal delete accepted")
            require(srv.api_post("delete_signing_key", {"id": "builtin-rs-manager"}, timeout=5.0).status_code in (400, 403), "Step 2: builtin delete accepted")

            # Step 3: Network credential redact/preserve/clear
            srv.api_post("save_net_connection", {"config": {"id": "dav_ok", "label": "D", "protocol": "webdav", "host": "127.0.0.1", "port": dav.port, "username": "alice", "password": "VaultPass!42", "base_path": "/"}}, timeout=5.0)
            require(_mode_octal(srv.data_dir / "connections.json") == 0o600, "Step 3: connections.json != 0600")
            c_list = srv.api_post("list_net_connections", {}, timeout=5.0).json()
            require(c_list[0].get("password") is None and c_list[0].get("has_password") is True, "Step 3: redaction failed")
            srv.api_post("save_net_connection", {"config": {"id": "dav_ok", "label": "D2", "protocol": "webdav", "host": "127.0.0.1", "port": dav.port, "username": "alice", "password": None, "base_path": "/"}}, timeout=5.0)
            dav.reset_requests()
            srv.api_post("net_list_dir", {"conn_id": "dav_ok", "remote_path": "/"}, timeout=5.0)
            require(any(r.get("authorization") == encode_basic_auth("alice", "VaultPass!42") for r in dav.requests), "Step 3: null-password update wiped secret")
            srv.api_post("save_net_connection", {"config": {"id": "dav_ok", "label": "D3", "protocol": "webdav", "host": "127.0.0.1", "port": dav.port, "username": "alice", "password": "", "base_path": "/"}}, timeout=5.0)
            require(srv.api_post("list_net_connections", {}, timeout=5.0).json()[0].get("has_password") is False, "Step 3: empty password did not clear")

            # Step 4: SSRF redirect & FTP CRLF blocks
            srv.api_post("save_net_connection", {"config": {"id": "dav_r", "label": "R", "protocol": "webdav", "host": "127.0.0.1", "port": dav_redir.port, "username": "u", "password": "p", "base_path": "/"}}, timeout=5.0)
            srv.api_post("save_net_connection", {"config": {"id": "ftp_c", "label": "F", "protocol": "ftp", "host": "127.0.0.1", "port": ftp.port, "username": "u", "password": "p", "base_path": "/"}}, timeout=5.0)
            require(srv.api_post("net_download_to_local", {"conn_id": "dav_r", "remote_path": "/a.txt", "local_target_dir": str(dl_dir)}, timeout=5.0).status_code != 200, "Step 4: SSRF redirect succeeded")
            require(canary.hits == 0, f"Step 4: SSRF canary hit {canary.hits} time(s)!")
            require(srv.api_post("net_list_dir", {"conn_id": "ftp_c", "remote_path": "/\r\nRNFR /etc/passwd\r\n"}, timeout=5.0).status_code == 400, "Step 4: FTP CRLF not rejected")
            require(not any("RNFR" in c.upper() for c in ftp.get_commands()), "Step 4: FTP injected RNFR reached mock server")

            # Step 5: Bookmarks private storage
            srv.api_post("add_user_bookmark", {"label": "B", "path": str(ctx.case_dir)}, timeout=5.0)
            require(_mode_octal(srv.data_dir / "bookmarks.json") == 0o600, "Step 5: bookmarks.json != 0600")
            srv.api_post("remove_user_bookmark", {"path": str(ctx.case_dir)}, timeout=5.0)

            # Step 6: Privilege escalation, PATH hijack & stdout DoS guard
            require(srv.api_post("get_privilege_mode", {}, timeout=5.0).json() == "normal", "Step 6: initial mode != normal")
            require(srv.api_post("run_shell_command", {"command": "id", "cwd": str(ctx.case_dir), "use_root": True}, timeout=5.0).status_code == 403, "Step 6: normal mode allowed use_root")
            r_sh = srv.api_post("run_shell_command", {"command": "echo REAL", "cwd": str(ctx.case_dir), "use_root": False}, timeout=5.0)
            require(r_sh.status_code == 200 and r_sh.json().get("stdout", "").strip() == "REAL", f"Step 6: PATH hijack ran fake sh: {r_sh.text()[:200]}")
            r_big = srv.api_post("run_shell_command", {"command": "python3 -c \"import sys; sys.stdout.write('A'*20971520)\"", "cwd": str(ctx.case_dir), "use_root": False}, timeout=20.0)
            if r_big.status_code == 200:
                big_data = _parse_bounded_shell_json(r_big, 15_000_000, "T4-SC-04 Step 6 (20 MiB stdout)")
                require(len(str(big_data.get("stdout", ""))) < 15_000_000, "Step 6: 20 MiB shell stdout was not capped")
            else:
                require(r_big.status_code in (400, 413), f"Step 6: unexpected status on 20 MiB stdout: {r_big.status_code}")
            require(srv.is_healthy(), "Step 6: rs-preview unhealthy after shell stress")


@register_test(
    test_id="T4-SC-05",
    tier=4,
    feature="T4",
    findings=["T1", "T2", "T3", "T4", "U1", "U2", "U3", "U4", "U5", "U6", "PLAT-01", "PLAT-02", "PLAT-03", "PLAT-04", "PLAT-09", "PLAT-11", "PLAT-13"],
    description="Scenario 5: Android Build-Patch-Manifest-Bridge End-to-End Compliance Pipeline (F7+F8)",
    requires_preview=False,
)
def test_t4_sc_05_android_build_patch_manifest_bridge_pipeline(ctx: TestContext) -> None:
    # Step 1: Two-pass dry-run against hostile-baseline mock ANDROID_GEN_DIR
    gen_dir = create_mock_android_project(ctx.case_dir, hostile_defaults=True)
    env = os.environ.copy()
    env["ANDROID_GEN_DIR"] = str(gen_dir)
    r1 = subprocess.run(["bash", str(ctx.repo_root / "scripts" / "init-android.sh")], cwd=str(ctx.repo_root), env=env, capture_output=True, text=True, timeout=30.0)
    require(r1.returncode == 0, f"Step 1: init-android.sh run 1 failed: {r1.stderr[:400]}")
    snap1 = {str(p.relative_to(gen_dir)): p.read_bytes() for p in sorted(gen_dir.rglob("*")) if p.is_file()}
    r2 = subprocess.run(["bash", str(ctx.repo_root / "scripts" / "init-android.sh")], cwd=str(ctx.repo_root), env=env, capture_output=True, text=True, timeout=30.0)
    require(r2.returncode == 0, f"Step 1: init-android.sh run 2 failed: {r2.stderr[:400]}")
    snap2 = {str(p.relative_to(gen_dir)): p.read_bytes() for p in sorted(gen_dir.rglob("*")) if p.is_file()}
    require(snap1 == snap2, "Step 1: init-android.sh not idempotent on hostile baseline")

    # Step 2: Complete XML security gate (all 5 XML files)
    manifest = ET.parse(gen_dir / "app" / "src" / "main" / "AndroidManifest.xml").getroot()
    app = manifest.find("application")
    require(app is not None, "Step 2: missing <application>")
    assert app is not None
    require(app.attrib.get(f"{ANDROID_NS}allowBackup") == "false", "Step 2: allowBackup != false")
    require(app.attrib.get(f"{ANDROID_NS}usesCleartextTraffic") in (None, "false"), "Step 2: cleartext still true")
    require(app.attrib.get(f"{ANDROID_NS}networkSecurityConfig") == "@xml/network_security_config", "Step 2: missing networkSecurityConfig")
    providers = {p.attrib.get(f"{ANDROID_NS}name"): p for p in app.findall("provider")}
    shz = providers.get("rikka.shizuku.ShizukuProvider")
    require(shz is not None and shz.attrib.get(f"{ANDROID_NS}exported") == "true" and shz.attrib.get(f"{ANDROID_NS}permission") == "android.permission.INTERACT_ACROSS_USERS_FULL", "Step 2: ShizukuProvider invariant broken")

    xml_dir = gen_dir / "app" / "src" / "main" / "res" / "xml"
    for xname in ("file_paths.xml", "backup_rules.xml", "data_extraction_rules.xml", "network_security_config.xml"):
        require((xml_dir / xname).is_file(), f"Step 2: missing {xname}")
        ET.parse(xml_dir / xname)
    fp_tags = [c.tag for c in ET.parse(xml_dir / "file_paths.xml").getroot()]
    require("root-path" not in fp_tags and "files-path" not in fp_tags, f"Step 2: unsafe file_paths tags {fp_tags}")

    # Step 3: Tauri host security gate
    conf = json.loads((ctx.repo_root / "crates" / "rs-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    require(bool(conf.get("app", {}).get("security", {}).get("csp")), "Step 3: tauri CSP null")
    require(bool(conf.get("app", {}).get("withGlobalTauri", False)) is False, "Step 3: withGlobalTauri must be false")
    require(conf.get("app", {}).get("security", {}).get("freezePrototype") is True, "Step 3: freezePrototype missing")
    tauri_lib = strip_c_style_comments((ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs").read_text(encoding="utf-8"), rust_raw_strings=True)
    require(".on_navigation(" in tauri_lib and "set_app_data_dir(" in tauri_lib and "set_var(" not in tauri_lib, "Step 3: rs-tauri/src/lib.rs hardening incomplete")

    # Step 4: Dual-layer bridge defense (Kotlin + Node 22 JS)
    kt_raw = (gen_dir / "app" / "src" / "main" / "java" / "dev" / "rsmanager" / "app" / "MainActivity.kt").read_text(encoding="utf-8")
    kt = strip_c_style_comments(kt_raw, nested_block_comments=True)
    require("MIXED_CONTENT_NEVER_ALLOW" in kt and "allowFileAccess = false" in kt, "Step 4: WebSettings not hardened")
    methods = extract_kotlin_js_interface_methods(kt_raw)
    require(set(methods.keys()) == EXPECTED_BRIDGE_METHODS, "Step 4: missing @JavascriptInterface methods")
    gate_pat = re.compile(r"\b(?:isTrustedBridgeOrigin|requireTrustedOrigin|isTrustedOrigin|checkBridgeOrigin)\s*\(")
    require(all(gate_pat.search(methods[m]) for m in EXPECTED_BRIDGE_METHODS), "Step 4: ungated @JavascriptInterface method")
    require("dataDir" in kt and ('arrayOf("pm", "install"' in kt or bool(re.search(r'arrayOf\s*\(\s*"pm"\s*,\s*"install"', kt))), "Step 4: MainActivity path/pm hardening incomplete")
    require("destroyForcibly()" in kt and "ClipData" in kt, "Step 4: Shizuku cleanup or shareFiles ClipData missing")

    node_bin = shutil.which("node")
    require(node_bin is not None, "node missing")
    assert node_bin is not None
    nproc = subprocess.run(
        [
            node_bin, "--input-type=module", "-e",
            'let hits=0; globalThis.window={AndroidBridge:{installApk:()=>{hits++;return"{}";},setSystemBarStyle:()=>{hits++;}}}; '
            'const m=await import("./ui/src/androidBridge.ts"); '
            'm.installApkNative("/a\\x00.apk"); m.installApkNative("a.zip!/b.apk"); m.installApkNative("net://c/b.apk"); m.setSystemBarStyle("bad","#112233",true); '
            'console.log(JSON.stringify({hits}));',
        ],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=15.0,
    )
    require(nproc.returncode == 0 and json.loads(nproc.stdout.strip().splitlines()[-1])["hits"] == 0, "Step 4: androidBridge.ts failed to block hostile inputs")

    # Step 5: Frontend bundle & 67/67/67 parity
    for p in sorted(ctx.ui_dist.rglob("*.js")):
        txt = p.read_text(encoding="utf-8", errors="replace")
        require("eruda" not in txt.lower() and not re.search(r"\beval\s*\(", txt), f"Step 5: {p.name} contains eruda or eval(")
    p_routes = extract_rs_preview_routes((ctx.repo_root / "crates" / "rs-preview" / "src" / "main.rs").read_text(encoding="utf-8"))
    t_fns, t_hdl = extract_rs_tauri_commands((ctx.repo_root / "crates" / "rs-tauri" / "src" / "lib.rs").read_text(encoding="utf-8"))
    u_cmds = extract_ui_api_commands((ctx.repo_root / "ui" / "src" / "api.ts").read_text(encoding="utf-8"))
    require(len(p_routes) == 67 and p_routes == t_fns == t_hdl == u_cmds, "Step 5: 67/67/67 command parity broken")


@register_test(
    test_id="T4-SC-06",
    tier=4,
    feature="T4",
    findings=["PLAT-05", "PLAT-06", "PLAT-07", "PLAT-08", "PLAT-10", "PLAT-12", "PLAT-14", "CORE-22", "CORE-26", "CORE-28", "P6"],
    description="Scenario 6: Supply-Chain, Release Pipeline, Dependencies & Repo Hygiene Release-Readiness Audit (F9+F1+F7+F8)",
    requires_preview=False,
)
def test_t4_sc_06_supply_chain_release_and_hygiene_readiness(ctx: TestContext) -> None:
    # Step 1: CI pipeline gate
    wf_raw = (ctx.repo_root / ".github" / "workflows" / "android-apk.yml").read_text(encoding="utf-8")
    wf = parse_gha_workflow(wf_raw)
    wf_active = "\n".join(wf["raw_non_comment_lines"])
    require(
        "rsmanager123" not in wf_active
        and "actions/upload-artifact" not in wf_active
        and "android-actions/setup-android" not in wf_active,
        "Step 1: CI invariant violation",
    )
    require(isinstance(wf.get("concurrency"), dict) and len(wf.get("jobs", {})) >= 2, "Step 1: CI missing concurrency or least-privilege job split")
    for jid, job in wf["jobs"].items():
        require(isinstance(job.get("timeout-minutes"), int), f"Step 1: job {jid} missing timeout-minutes")
        for step in job.get("steps", []):
            uses = step.get("uses")
            if uses and not uses.startswith("./"):
                require(bool(_SHA_PIN_RE.match(uses)), f"Step 1: unpinned action {uses}")
    require(
        "SHA256SUMS.txt" in wf_active and "--target" in wf_active and "mktemp" in wf_active,
        "Step 1: CI missing checksums / --target / mktemp",
    )

    # Step 2: Pure-Rust & JS dependency gate
    for lock_rel in ("Cargo.lock", "crates/rs-tauri/Cargo.lock"):
        pkgs = _load_lockfile_packages(ctx.repo_root / lock_rel)
        require(not (FORBIDDEN_SYS_CRATES & set(pkgs)), f"Step 2: forbidden -sys crate in {lock_rel}")
        require("sevenz-rust2" in pkgs and "sevenz-rust" not in pkgs, f"Step 2: sevenz-rust2 migration incomplete in {lock_rel}")
        require(all(_parse_semver(v) >= (10, 0, 2) for v in pkgs.get("suppaftp", ["0.0.0"])), f"Step 2: suppaftp < 10.0.2 in {lock_rel}")
        require(all(_parse_semver(v) >= (9, 0, 5) for v in pkgs.get("zip", ["0.0.0"])), f"Step 2: zip < 9.0.5 in {lock_rel}")
    require("#![forbid(unsafe_code)]" in (ctx.repo_root / "crates" / "rs-core" / "src" / "lib.rs").read_text(encoding="utf-8"), "Step 2: missing #![forbid(unsafe_code)]")

    npm_bin = shutil.which("npm")
    require(npm_bin is not None, "npm missing")
    assert npm_bin is not None
    na = subprocess.run([npm_bin, "--prefix", "ui", "audit", "--omit=dev", "--json"], cwd=str(ctx.repo_root), capture_output=True, text=True, timeout=30.0)
    vulns = json.loads(na.stdout).get("metadata", {}).get("vulnerabilities", {})
    require(vulns.get("total", 1) == 0, f"Step 2: npm audit reported vulnerabilities: {vulns}")

    # Step 3: Git hygiene & secret protection
    for p in (".agents/", "release.p12", "signing.pem", "priv.key", ".env", "connections.json"):
        ci = subprocess.run(["git", "check-ignore", "-q", p], cwd=str(ctx.repo_root), capture_output=True, timeout=5.0)
        require(ci.returncode == 0, f"Step 3: git does not ignore {p}")

    # Step 4: Multilingual docs & SECURITY.md
    require((ctx.repo_root / "SECURITY.md").is_file(), "Step 4: SECURITY.md missing")
    for rname in ("README.md", "README.ru.md", "README.zh-CN.md"):
        txt = (ctx.repo_root / rname).read_text(encoding="utf-8")
        require("SECURITY.md" in txt, f"Step 4: {rname} does not link to SECURITY.md")
        for line in txt.splitlines():
            if "0.0.0.0:3000" in line and not _NEGATION_RE.search(line):
                require(False, f"Step 4: {rname} still documents 0.0.0.0:3000 default")

    # Step 5: Live symlink trap against scripts/visual_audit.py
    victim = ctx.case_dir / "victim_audit"
    victim.mkdir(mode=0o700, parents=True, exist_ok=True)
    trap = ctx.case_dir / "trap_audit_out"
    os.symlink(victim, trap)
    unused_port = allocate_free_port("127.0.0.1")
    vp = subprocess.run(
        [
            "python3",
            str(ctx.repo_root / "scripts" / "visual_audit.py"),
            "--url",
            f"http://127.0.0.1:{unused_port}",
            "--out-dir",
            str(trap),
            "--timeout",
            "500",
        ],
        cwd=str(ctx.repo_root),
        capture_output=True,
        text=True,
        timeout=20.0,
    )
    require(vp.returncode != 0 and list(victim.iterdir()) == [], "Step 5: visual_audit.py followed symlinked --out-dir")
    combined = (vp.stderr + "\n" + vp.stdout).lower()
    require(
        "symlink" in combined or "symbolic link" in combined,
        f"Step 5: visual_audit.py did not explicitly reject symlink (output: {combined[:300]!r})",
    )
    require(
        "playwright" not in combined and "traceback" not in combined and "err_unsafe_port" not in combined,
        f"Step 5: visual_audit.py launched Playwright or crashed instead of rejecting symlink early (output: {combined[:300]!r})",
    )
