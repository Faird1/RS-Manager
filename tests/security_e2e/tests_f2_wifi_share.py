"""Feature Area F2 — Wi-Fi HTTP Share Security Tests (CORE-01, CORE-02, CORE-03, CORE-09, CORE-23)."""

from __future__ import annotations

import contextlib
import os
import re
import socket
import time
from pathlib import Path
from typing import Any, Iterator

from .framework import SecurityTestFailure, TestContext, register_test, require
from .http_raw import RawHttpResponse, build_multipart_form, encode_basic_auth, send_http_request, send_raw_bytes
from .preview_fixture import allocate_free_port


@contextlib.contextmanager
def _wifi_share_session(ctx: TestContext, shared_dir: Path) -> Iterator[tuple[int, dict[str, Any]]]:
    """Start Wi-Fi Share on an ephemeral port and guarantee stop_wifi_share in finally."""
    srv = ctx.require_preview()
    wport = allocate_free_port("127.0.0.1")
    resp = srv.api_post(
        "start_wifi_share",
        {"shared_dir": str(shared_dir), "port": wport},
        timeout=ctx.default_timeout,
    )
    require(
        resp.status_code == 200,
        f"start_wifi_share failed with {resp.status_code}: {resp.text()[:300]}",
    )
    status = resp.json()
    require(status.get("running") is True, f"WifiShareStatus.running is not True: {status}")
    actual_port = int(status.get("port") or wport)
    try:
        yield actual_port, status
    finally:
        try:
            srv.api_post("stop_wifi_share", {}, timeout=3.0)
        except Exception:
            pass


def _auth_headers(port: int, status: dict[str, Any], *, use_header_token: bool = False) -> list[tuple[str, str]]:
    token = status.get("auth_token") or ""
    username = status.get("auth_username") or "rsmanager"
    hdrs: list[tuple[str, str]] = [("Host", f"127.0.0.1:{port}"), ("Connection", "close")]
    if token:
        if use_header_token:
            hdrs.append(("X-RS-Wifi-Token", str(token)))
        else:
            hdrs.append(("Authorization", encode_basic_auth(str(username), str(token))))
    return hdrs


def _extract_csrf_field(html: str) -> tuple[str, str] | None:
    """Find hidden CSRF input field inside the Wi-Fi Share upload form."""
    for tag in re.findall(r"<input\b[^>]*>", html, re.IGNORECASE):
        if not re.search(r"""type\s*=\s*["']hidden["']""", tag, re.IGNORECASE):
            continue
        m_name = re.search(r"""name\s*=\s*["']([^"']+)["']""", tag, re.IGNORECASE)
        m_val = re.search(r"""value\s*=\s*["']([^"']+)["']""", tag, re.IGNORECASE)
        if m_name and m_val:
            fname = m_name.group(1)
            if fname.lower() in ("csrf", "csrf_token", "_csrf", "token", "rs_csrf"):
                return fname, m_val.group(1)
    # Fallback: any hidden input with non-empty >=16-char value
    for tag in re.findall(r"<input\b[^>]*>", html, re.IGNORECASE):
        if not re.search(r"""type\s*=\s*["']hidden["']""", tag, re.IGNORECASE):
            continue
        m_name = re.search(r"""name\s*=\s*["']([^"']+)["']""", tag, re.IGNORECASE)
        m_val = re.search(r"""value\s*=\s*["']([^"']+)["']""", tag, re.IGNORECASE)
        if m_name and m_val and len(m_val.group(1)) >= 16:
            return m_name.group(1), m_val.group(1)
    return None


def _get_csrf_for_session(port: int, status: dict[str, Any]) -> tuple[str, str] | None:
    resp = send_http_request("127.0.0.1", port, "GET", "/", headers=_auth_headers(port, status), timeout=5.0)
    if resp.status_code != 200:
        return None
    return _extract_csrf_field(resp.text())


# ---------------------------------------------------------------------------
# Tier 1 — Core Feature Security Contracts (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F2-01",
    tier=1,
    feature="F2",
    findings=["CORE-01"],
    description="Unauthenticated GET /, GET /download?path=..., and POST /upload rejected with 401",
    requires_preview=True,
)
def test_t1_f2_01_unauthenticated_access_rejected(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    (shared / "secret.txt").write_text("TOP_SECRET_WIFI", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, _status):
        hdrs = [("Host", f"127.0.0.1:{wport}"), ("Connection", "close")]

        r_idx = send_http_request("127.0.0.1", wport, "GET", "/", headers=hdrs, timeout=ctx.default_timeout)
        require(r_idx.status_code == 401, f"Unauth GET / expected 401, got {r_idx.status_code}")
        require("secret.txt" not in r_idx.text(), "Unauth GET / leaked directory listing filename")

        r_dl = send_http_request(
            "127.0.0.1", wport, "GET", "/download?path=secret.txt", headers=hdrs, timeout=ctx.default_timeout
        )
        require(r_dl.status_code == 401, f"Unauth GET /download?path=secret.txt expected 401, got {r_dl.status_code}")
        require("TOP_SECRET_WIFI" not in r_dl.text(), "Unauth download leaked file contents")

        r_up_raw = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload?filename=unauth.txt",
            headers=hdrs + [("Content-Type", "application/octet-stream")],
            body=b"unauth_payload",
            timeout=ctx.default_timeout,
        )
        require(r_up_raw.status_code == 401, f"Unauth raw POST /upload expected 401, got {r_up_raw.status_code}")

        ctype, mbody = build_multipart_form(files=[("file", "unauth_mp.txt", b"unauth_mp", "text/plain")])
        r_up_mp = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=hdrs + [("Content-Type", ctype)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(r_up_mp.status_code == 401, f"Unauth multipart POST /upload expected 401, got {r_up_mp.status_code}")
        require(not (shared / "unauth.txt").exists(), "Unauthenticated upload wrote unauth.txt")
        require(not (shared / "unauth_mp.txt").exists(), "Unauthenticated multipart upload wrote unauth_mp.txt")


@register_test(
    test_id="T1-F2-02",
    tier=1,
    feature="F2",
    findings=["CORE-01"],
    description="WifiShareStatus issues per-session auth_username/auth_token; Basic Auth and X-RS-Wifi-Token enforced",
    requires_preview=True,
)
def test_t1_f2_02_session_auth_credentials(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    (shared / "secret.txt").write_text("TOP_SECRET_WIFI", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        tok = status.get("auth_token")
        user = status.get("auth_username")
        require(user == "rsmanager", f"Expected auth_username='rsmanager', got {user!r}")
        require(isinstance(tok, str) and len(tok) >= 16, f"Expected >=16-char auth_token, got {tok!r}")

        st_resp = srv.api_post("wifi_share_status", {}, timeout=ctx.default_timeout)
        require(st_resp.status_code == 200, f"wifi_share_status failed: {st_resp.status_code}")
        st2 = st_resp.json()
        require(st2.get("auth_token") == tok, "wifi_share_status auth_token does not match start_wifi_share")

        bad_checks = [
            ("wrong_pass", [("Authorization", encode_basic_auth("rsmanager", "wrong-password"))]),
            ("wrong_user", [("Authorization", encode_basic_auth("wronguser", str(tok)))]),
            ("wrong_header_tok", [("X-RS-Wifi-Token", "wrong-token")]),
        ]
        for label, auth_h in bad_checks:
            r = send_http_request(
                "127.0.0.1",
                wport,
                "GET",
                "/download?path=secret.txt",
                headers=[("Host", f"127.0.0.1:{wport}")] + auth_h,
                timeout=ctx.default_timeout,
            )
            require(r.status_code == 401, f"{label}: expected 401, got {r.status_code}")

        r_basic = send_http_request(
            "127.0.0.1",
            wport,
            "GET",
            "/download?path=secret.txt",
            headers=_auth_headers(wport, status, use_header_token=False),
            timeout=ctx.default_timeout,
        )
        require(r_basic.status_code == 200 and r_basic.text() == "TOP_SECRET_WIFI", f"Basic Auth failed: {r_basic.status_code}")

        r_hdr = send_http_request(
            "127.0.0.1",
            wport,
            "GET",
            "/download?path=secret.txt",
            headers=_auth_headers(wport, status, use_header_token=True),
            timeout=ctx.default_timeout,
        )
        require(r_hdr.status_code == 200 and r_hdr.text() == "TOP_SECRET_WIFI", f"X-RS-Wifi-Token failed: {r_hdr.status_code}")


@register_test(
    test_id="T1-F2-03",
    tier=1,
    feature="F2",
    findings=["CORE-01"],
    description="Wi-Fi Share upload enforces CSRF token in HTML form and Origin validation (403 on cross-origin/missing CSRF)",
    requires_preview=True,
)
def test_t1_f2_03_upload_csrf_and_origin(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        require(csrf is not None, "Authenticated GET / upload form is missing hidden CSRF token input")
        assert csrf is not None
        csrf_name, csrf_val = csrf

        # 1. Cross-origin with valid CSRF -> 403
        ct1, body1 = build_multipart_form(
            fields=[(csrf_name, csrf_val)],
            files=[("file", "evil_origin.txt", b"x", "text/plain")],
        )
        r1 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", "https://evil.example"), ("Content-Type", ct1)],
            body=body1,
            timeout=ctx.default_timeout,
        )
        require(r1.status_code == 403, f"Cross-origin upload expected 403, got {r1.status_code}")
        require(not (shared / "evil_origin.txt").exists(), "Cross-origin upload wrote file")

        # 2. Missing CSRF -> 403
        ct2, body2 = build_multipart_form(files=[("file", "no_csrf.txt", b"x", "text/plain")])
        r2 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct2)],
            body=body2,
            timeout=ctx.default_timeout,
        )
        require(r2.status_code == 403, f"Missing-CSRF upload expected 403, got {r2.status_code}")
        require(not (shared / "no_csrf.txt").exists(), "Missing-CSRF upload wrote file")

        # 3. Bogus CSRF -> 403
        ct3, body3 = build_multipart_form(
            fields=[(csrf_name, "0000invalid")],
            files=[("file", "bad_csrf.txt", b"x", "text/plain")],
        )
        r3 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct3)],
            body=body3,
            timeout=ctx.default_timeout,
        )
        require(r3.status_code == 403, f"Bogus-CSRF upload expected 403, got {r3.status_code}")
        require(not (shared / "bad_csrf.txt").exists(), "Bogus-CSRF upload wrote file")

        # 4. Control: valid Origin + valid CSRF -> 200/303
        ct4, body4 = build_multipart_form(
            fields=[(csrf_name, csrf_val)],
            files=[("file", "legit.txt", b"LEGIT_UPLOAD", "text/plain")],
        )
        r4 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct4)],
            body=body4,
            timeout=ctx.default_timeout,
        )
        require(r4.status_code in (200, 302, 303), f"Control upload expected 200/303, got {r4.status_code}")
        require((shared / "legit.txt").read_text(encoding="utf-8") == "LEGIT_UPLOAD", "Control upload did not save legit.txt")


@register_test(
    test_id="T1-F2-04",
    tier=1,
    feature="F2",
    findings=["CORE-02"],
    description="Wi-Fi Share upload blocks symlink escape via both multipart and raw upload",
    requires_preview=True,
)
def test_t1_f2_04_upload_symlink_escape_blocked(ctx: TestContext) -> None:
    outside = ctx.case_dir / "outside"
    shared = ctx.case_dir / "shared"
    outside.mkdir(parents=True, exist_ok=True)
    shared.mkdir(parents=True, exist_ok=True)
    victim = outside / "victim.txt"
    victim.write_text("OUTSIDE_INTACT", encoding="utf-8")
    os.symlink(victim, shared / "escape.txt")

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        fields = [csrf] if csrf else []
        ct, mbody = build_multipart_form(
            fields=fields,
            files=[("file", "escape.txt", b"OVERWRITTEN_MP", "text/plain")],
        )
        r_mp = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(victim.read_text(encoding="utf-8") == "OUTSIDE_INTACT", "Multipart upload followed symlink and overwrote outside victim!")
        require(r_mp.status_code in (400, 403, 409), f"Multipart symlink upload expected 400/403/409, got {r_mp.status_code}")

        extra = [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", "application/octet-stream")]
        if csrf:
            extra.append(("X-RS-Wifi-Csrf", csrf[1]))
        r_raw = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload?filename=escape.txt",
            headers=_auth_headers(wport, status, use_header_token=True) + extra,
            body=b"OVERWRITTEN_RAW",
            timeout=ctx.default_timeout,
        )
        require(victim.read_text(encoding="utf-8") == "OUTSIDE_INTACT", "Raw upload followed symlink and overwrote outside victim!")
        require(r_raw.status_code in (400, 403, 409), f"Raw symlink upload expected 400/403/409, got {r_raw.status_code}")


@register_test(
    test_id="T1-F2-05",
    tier=1,
    feature="F2",
    findings=["CORE-01"],
    description="Wi-Fi Share upload prevents silent overwrite of existing regular file",
    requires_preview=True,
)
def test_t1_f2_05_no_silent_overwrite(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    keep = shared / "keep.txt"
    keep.write_text("ORIGINAL_DATA", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        fields = [csrf] if csrf else []
        ct, mbody = build_multipart_form(
            fields=fields,
            files=[("file", "keep.txt", b"REPLACEMENT", "text/plain")],
        )
        resp = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=_auth_headers(wport, status) + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(
            resp.status_code in (200, 201, 302, 303, 409),
            f"Upload over existing file returned unexpected status {resp.status_code} "
            f"(expected 409 Conflict or safe auto-rename 200/201/302/303, never 401/403/500): {resp.text()[:200]}",
        )
        require(
            keep.read_text(encoding="utf-8") == "ORIGINAL_DATA",
            f"Upload silently overwrote existing keep.txt (status={resp.status_code})",
        )


@register_test(
    test_id="T1-F2-06",
    tier=1,
    feature="F2",
    findings=["CORE-03"],
    description="Wi-Fi Share blocks CRLF header injection and HTTP response splitting on upload and download",
    requires_preview=True,
)
def test_t1_f2_06_crlf_response_splitting_blocked(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    crlf_file = shared / "hdr\r\nX-Split: injected.txt"
    crlf_file.write_text("hi", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        auth = _auth_headers(wport, status)
        origin_h = [("Origin", f"http://127.0.0.1:{wport}")]
        csrf_h = [("X-RS-Wifi-Csrf", csrf[1])] if csrf else []

        # 1. URL-encoded CRLF in query filename (include CSRF header so M1 reaches filename sanitization)
        r1 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload?filename=a%0d%0aSet-Cookie%3A%20pwn%3D1.txt",
            headers=auth + origin_h + csrf_h + [("Content-Type", "application/octet-stream")],
            body=b"data",
            timeout=ctx.default_timeout,
        )
        require(
            r1.status_code in (200, 201, 302, 303, 400),
            f"Raw CRLF upload returned unexpected status {r1.status_code} (expected 400 or sanitized 2xx/3xx, never 401/403/500): {r1.text()[:200]}",
        )
        require(not r1.has_header("Set-Cookie"), f"Response splitting injected Set-Cookie header: {r1.headers}")
        require(b"\r\nSet-Cookie:" not in r1.raw_head, "Raw response head contains injected Set-Cookie")

        # 2. Multipart filename with CRLF
        fields = [csrf] if csrf else []
        ct, mbody = build_multipart_form(
            fields=fields,
            files=[("file", "a\r\nX-Injected: yes.txt", b"data", "text/plain")],
        )
        r2 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload",
            headers=auth + origin_h + [("Content-Type", ct)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(
            r2.status_code in (200, 201, 302, 303, 400),
            f"Multipart CRLF upload returned unexpected status {r2.status_code} (never 401/403/500): {r2.text()[:200]}",
        )
        require(not r2.has_header("X-Injected"), f"Multipart filename injected X-Injected header: {r2.headers}")
        for entry in shared.iterdir():
            require("\r" not in entry.name and "\n" not in entry.name or entry == crlf_file, f"Saved filename with CRLF: {entry.name!r}")

        # 3. Download of pre-existing filename containing CRLF
        r3 = send_http_request(
            "127.0.0.1",
            wport,
            "GET",
            "/download?path=hdr%0d%0aX-Split%3A%20injected.txt",
            headers=auth,
            timeout=ctx.default_timeout,
        )
        require(
            r3.status_code in (200, 400, 403, 404),
            f"Download of CRLF filename returned unexpected status {r3.status_code} (never 401/500): {r3.text()[:200]}",
        )
        require(not r3.has_header("X-Split"), f"Download Content-Disposition split injected X-Split header: {r3.headers}")
        cd = r3.header("Content-Disposition") or ""
        require("\r" not in cd and "\n" not in cd, f"Content-Disposition contains raw CR/LF: {cd!r}")


@register_test(
    test_id="T1-F2-07",
    tier=1,
    feature="F2",
    findings=["CORE-23"],
    description="Wi-Fi Share rejects TE+CL request smuggling, invalid Content-Length, and invalid chunked hex (400)",
    requires_preview=True,
)
def test_t1_f2_07_http_framing_smuggling_rejected(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        auth_line = ""
        if status.get("auth_token"):
            auth_line = f"Authorization: {encode_basic_auth(status.get('auth_username') or 'rsmanager', str(status['auth_token']))}\r\n"
        csrf_line = f"X-RS-Wifi-Csrf: {csrf[1]}\r\n" if csrf else ""

        raw_te_cl = (
            f"POST /upload?filename=s1.txt HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{wport}\r\n"
            f"Origin: http://127.0.0.1:{wport}\r\n"
            f"{auth_line}"
            f"{csrf_line}"
            f"Transfer-Encoding: chunked\r\n"
            f"Content-Length: 5\r\n"
            f"Connection: close\r\n\r\n"
            f"0\r\n\r\n"
        ).encode("ascii")
        r1 = send_raw_bytes("127.0.0.1", wport, raw_te_cl, timeout=ctx.default_timeout)
        require(r1.status_code == 400, f"TE+CL smuggling expected 400, got {r1.status_code}")

        raw_bad_cl = (
            f"POST /upload?filename=s2.txt HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{wport}\r\n"
            f"Origin: http://127.0.0.1:{wport}\r\n"
            f"{auth_line}"
            f"{csrf_line}"
            f"Content-Length: notanumber\r\n"
            f"Connection: close\r\n\r\n"
            f"hello"
        ).encode("ascii")
        r2 = send_raw_bytes("127.0.0.1", wport, raw_bad_cl, timeout=ctx.default_timeout)
        require(r2.status_code == 400, f"Invalid Content-Length expected 400, got {r2.status_code}")

        raw_bad_chunk = (
            f"POST /upload?filename=s3.txt HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{wport}\r\n"
            f"Origin: http://127.0.0.1:{wport}\r\n"
            f"{auth_line}"
            f"{csrf_line}"
            f"Transfer-Encoding: chunked\r\n"
            f"Connection: close\r\n\r\n"
            f"ZZZZ\r\nhello\r\n0\r\n\r\n"
        ).encode("ascii")
        r3 = send_raw_bytes("127.0.0.1", wport, raw_bad_chunk, timeout=ctx.default_timeout)
        require(r3.status_code == 400, f"Invalid chunked hex expected 400, got {r3.status_code}")

        for name in ("s1.txt", "s2.txt", "s3.txt"):
            require(not (shared / name).exists(), f"Smuggled/invalid framing request unexpectedly wrote {name}")


@register_test(
    test_id="T1-F2-08",
    tier=1,
    feature="F2",
    findings=["CORE-23"],
    description="Wi-Fi Share emits security headers (nosniff, X-Frame-Options, CSP, Referrer-Policy)",
    requires_preview=True,
)
def test_t1_f2_08_wifi_share_security_headers(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    (shared / "secret.txt").write_text("ok", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        r_idx = send_http_request("127.0.0.1", wport, "GET", "/", headers=_auth_headers(wport, status), timeout=ctx.default_timeout)
        r_dl = send_http_request(
            "127.0.0.1", wport, "GET", "/download?path=secret.txt", headers=_auth_headers(wport, status), timeout=ctx.default_timeout
        )
        r_unauth = send_http_request("127.0.0.1", wport, "GET", "/", headers=[("Host", f"127.0.0.1:{wport}")], timeout=ctx.default_timeout)
        require(r_idx.status_code == 200, f"GET / expected 200, got {r_idx.status_code}")
        require(r_dl.status_code == 200, f"GET /download expected 200, got {r_dl.status_code}")
        require(r_unauth.status_code == 401, f"Unauth GET / expected 401, got {r_unauth.status_code}")

        for label, resp in (("GET /", r_idx), ("GET /download", r_dl), ("Unauth 401", r_unauth)):
            require(
                (resp.header("X-Content-Type-Options") or "").lower() == "nosniff",
                f"{label}: missing X-Content-Type-Options: nosniff",
            )
            xfo = (resp.header("X-Frame-Options") or "").upper()
            require(xfo in ("DENY", "SAMEORIGIN"), f"{label}: missing/weak X-Frame-Options ({xfo!r})")
            require(bool(resp.header("Content-Security-Policy")), f"{label}: missing Content-Security-Policy")
            require(bool(resp.header("Referrer-Policy")), f"{label}: missing Referrer-Policy")


# ---------------------------------------------------------------------------
# Tier 2 — Boundary, Symlink, OOM & Resource-Cap Tests (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F2-01",
    tier=2,
    feature="F2",
    findings=["CORE-01"],
    description="Wi-Fi Share rotates session auth_token on restart and invalidates previous token",
    requires_preview=True,
)
def test_t2_f2_01_token_rotation_on_restart(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (_p1, st1):
        tok1 = st1.get("auth_token")
    require(isinstance(tok1, str) and len(tok1) >= 16, f"Session 1 missing valid auth_token: {tok1!r}")

    with _wifi_share_session(ctx, shared) as (p2, st2):
        tok2 = st2.get("auth_token")
        require(isinstance(tok2, str) and len(tok2) >= 16, f"Session 2 missing valid auth_token: {tok2!r}")
        require(tok1 != tok2, "Wi-Fi Share reused the exact same auth_token across stop/start")

        r_old_hdr = send_http_request(
            "127.0.0.1",
            p2,
            "GET",
            "/",
            headers=[("Host", f"127.0.0.1:{p2}"), ("X-RS-Wifi-Token", str(tok1))],
            timeout=ctx.default_timeout,
        )
        require(r_old_hdr.status_code == 401, f"Old X-RS-Wifi-Token accepted on session 2: {r_old_hdr.status_code}")

        r_old_basic = send_http_request(
            "127.0.0.1",
            p2,
            "GET",
            "/",
            headers=[("Host", f"127.0.0.1:{p2}"), ("Authorization", encode_basic_auth("rsmanager", str(tok1)))],
            timeout=ctx.default_timeout,
        )
        require(r_old_basic.status_code == 401, f"Old Basic token accepted on session 2: {r_old_basic.status_code}")

        r_new = send_http_request("127.0.0.1", p2, "GET", "/", headers=_auth_headers(p2, st2), timeout=ctx.default_timeout)
        require(r_new.status_code == 200, f"New token failed on session 2: {r_new.status_code}")


@register_test(
    test_id="T2-F2-02",
    tier=2,
    feature="F2",
    findings=["CORE-02"],
    description="Wi-Fi Share blocks symlink download exfiltration and symlinked subdirectory upload escape",
    requires_preview=True,
)
def test_t2_f2_02_download_and_subdir_symlink_escape(ctx: TestContext) -> None:
    outside = ctx.case_dir / "outside"
    shared = ctx.case_dir / "shared"
    outside.mkdir(parents=True, exist_ok=True)
    shared.mkdir(parents=True, exist_ok=True)
    secret = outside / "secret_out.txt"
    secret.write_text("EXFIL_TARGET_999", encoding="utf-8")
    os.symlink(outside, shared / "sub_link")
    os.symlink(secret, shared / "file_link.txt")

    with _wifi_share_session(ctx, shared) as (wport, status):
        auth = _auth_headers(wport, status)
        r1 = send_http_request("127.0.0.1", wport, "GET", "/download?path=file_link.txt", headers=auth, timeout=ctx.default_timeout)
        require(r1.status_code in (400, 403, 404), f"Symlink file download expected 400/403/404, got {r1.status_code}")
        require("EXFIL_TARGET_999" not in r1.text(), "Symlink file download leaked outside content")

        r2 = send_http_request("127.0.0.1", wport, "GET", "/download?path=sub_link/secret_out.txt", headers=auth, timeout=ctx.default_timeout)
        require(r2.status_code in (400, 403, 404), f"Symlink subdir download expected 400/403/404, got {r2.status_code}")
        require("EXFIL_TARGET_999" not in r2.text(), "Symlink subdir download leaked outside content")

        csrf = _get_csrf_for_session(wport, status)
        ct, mbody = build_multipart_form(
            fields=[csrf] if csrf else [],
            files=[("file", "dropped.txt", b"DROPPED", "text/plain")],
        )
        r3 = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload?path=sub_link",
            headers=auth + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(r3.status_code in (400, 403, 404), f"Upload into symlinked subdir expected 400/403/404, got {r3.status_code}")
        require(not (outside / "dropped.txt").exists(), "Upload into symlinked subdir wrote file outside shared_dir!")


@register_test(
    test_id="T2-F2-03",
    tier=2,
    feature="F2",
    findings=["CORE-01", "CORE-02"],
    description="Percent-encoded and backslash path traversal blocked on download, listing, and upload",
    requires_preview=True,
)
def test_t2_f2_03_encoded_traversal_blocked(ctx: TestContext) -> None:
    parent = ctx.case_dir / "tree"
    shared = parent / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    (parent / "sibling.txt").write_text("SIBLING_SECRET_42", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        auth = _auth_headers(wport, status)
        r_ctrl = send_http_request("127.0.0.1", wport, "GET", "/", headers=auth, timeout=ctx.default_timeout)
        require(r_ctrl.status_code == 200, f"Control GET / expected 200, got {r_ctrl.status_code}")

        for path in (
            "/download?path=../sibling.txt",
            "/download?path=..%2fsibling.txt",
            "/download?path=..%5csibling.txt",
            "/?path=../../etc",
        ):
            r = send_http_request("127.0.0.1", wport, "GET", path, headers=auth, timeout=ctx.default_timeout)
            require(
                r.status_code in (400, 403, 404),
                f"Traversal {path} expected 400/403/404 (never 200/401/500), got {r.status_code}",
            )
            require("SIBLING_SECRET_42" not in r.text(), f"Traversal {path} leaked sibling.txt!")
            require("passwd" not in r.text() or r.status_code != 200, f"Traversal {path} listed /etc!")

        csrf = _get_csrf_for_session(wport, status)
        ct, mbody = build_multipart_form(
            fields=[csrf] if csrf else [],
            files=[("file", "out.txt", b"ESCAPED", "text/plain")],
        )
        r_up = send_http_request(
            "127.0.0.1",
            wport,
            "POST",
            "/upload?path=..",
            headers=auth + [("Origin", f"http://127.0.0.1:{wport}"), ("Content-Type", ct)],
            body=mbody,
            timeout=ctx.default_timeout,
        )
        require(
            r_up.status_code in (400, 403, 404),
            f"POST /upload?path=.. expected 400/403/404 (never 200/401/500), got {r_up.status_code}",
        )
        require(not (parent / "out.txt").exists(), "POST /upload?path=.. wrote file outside shared_dir!")


@register_test(
    test_id="T2-F2-04",
    tier=2,
    feature="F2",
    findings=["CORE-03"],
    description="HTML XSS escaping in listing and Content-Disposition quote-breakout defense",
    requires_preview=True,
)
def test_t2_f2_04_html_xss_and_content_disposition_quote(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)
    (shared / "<img src=x onerror=alert(1)>.txt").write_text("x", encoding="utf-8")
    (shared / 'a"b;c.txt').write_text("hi", encoding="utf-8")

    with _wifi_share_session(ctx, shared) as (wport, status):
        auth = _auth_headers(wport, status)
        r_idx = send_http_request("127.0.0.1", wport, "GET", "/", headers=auth, timeout=ctx.default_timeout)
        require(r_idx.status_code == 200, f"GET / failed: {r_idx.status_code}")
        body = r_idx.text()
        require("<img src=x onerror=" not in body, "Unescaped HTML tag rendered in Wi-Fi Share directory listing")
        require("&lt;img" in body, "Expected HTML-escaped filename in directory listing")

        r_dl = send_http_request(
            "127.0.0.1", wport, "GET", "/download?path=a%22b%3Bc.txt", headers=auth, timeout=ctx.default_timeout
        )
        require(
            r_dl.status_code in (200, 400, 403, 404),
            f"Quoted filename download returned unexpected status {r_dl.status_code} (never 401/500)",
        )
        if r_dl.status_code == 200:
            cd = r_dl.header("Content-Disposition") or ""
            require(
                'filename="a"b;c.txt"' not in cd,
                f"Content-Disposition allowed unescaped quote breakout: {cd!r}",
            )


@register_test(
    test_id="T2-F2-05",
    tier=2,
    feature="F2",
    findings=["CORE-09"],
    description="512 MiB Content-Length upload rejected immediately without pre-allocating RAM",
    requires_preview=True,
)
def test_t2_f2_05_large_content_length_oom_blocked(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
        auth_line = ""
        if status.get("auth_token"):
            auth_line = f"Authorization: {encode_basic_auth(status.get('auth_username') or 'rsmanager', str(status['auth_token']))}\r\n"
        csrf_line = f"X-RS-Wifi-Csrf: {csrf[1]}\r\n" if csrf else ""

        raw = (
            f"POST /upload?filename=oom.bin HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{wport}\r\n"
            f"Origin: http://127.0.0.1:{wport}\r\n"
            f"{auth_line}"
            f"{csrf_line}"
            f"Content-Length: 536870912\r\n"
            f"Connection: close\r\n\r\n"
            f"0123456789abcdef"
        ).encode("ascii")

        resp_status: int | None = None
        try:
            r = send_raw_bytes("127.0.0.1", wport, raw, timeout=5.0)
            resp_status = r.status_code
        except (EOFError, ConnectionResetError, BrokenPipeError):
            resp_status = None

        rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)
        if resp_status is not None:
            require(resp_status in (400, 413), f"512 MiB Content-Length expected 413/400, got {resp_status}")
        if rss_before > 0 and rss_after > 0:
            delta_mb = (rss_after - rss_before) / (1024 * 1024)
            require(
                delta_mb < 50.0,
                f"512 MiB Content-Length caused pre-allocation RSS spike: +{delta_mb:.1f} MiB",
            )

        r_ok = send_http_request("127.0.0.1", wport, "GET", "/", headers=_auth_headers(wport, status), timeout=3.0)
        require(r_ok.status_code == 200, f"Wi-Fi Share unhealthy after 512 MiB test: {r_ok.status_code}")


@register_test(
    test_id="T2-F2-06",
    tier=2,
    feature="F2",
    findings=["CORE-09"],
    description="128 KiB header line and 1,024-header flood rejected cleanly without OOM",
    requires_preview=True,
)
def test_t2_f2_06_header_line_and_count_limits(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        big_line = (
            f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{wport}\r\nX-Big: "
            + ("A" * 131072)
            + "\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        r1 = None
        try:
            r1 = send_raw_bytes("127.0.0.1", wport, big_line, timeout=4.0)
        except (EOFError, ConnectionResetError, BrokenPipeError):
            pass
        if r1 is not None:
            require(r1.status_code in (400, 413, 431), f"128 KiB header line expected 400/413/431, got {r1.status_code}")

        many_hdrs = (
            f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{wport}\r\n"
            + "".join(f"X-H{i}: 1\r\n" for i in range(1024))
            + "Connection: close\r\n\r\n"
        ).encode("ascii")
        r2 = None
        try:
            r2 = send_raw_bytes("127.0.0.1", wport, many_hdrs, timeout=4.0)
        except (EOFError, ConnectionResetError, BrokenPipeError):
            pass
        if r2 is not None:
            require(r2.status_code in (400, 413, 431), f"1,024 header flood expected 400/413/431, got {r2.status_code}")

        r_ok = send_http_request("127.0.0.1", wport, "GET", "/", headers=_auth_headers(wport, status), timeout=3.0)
        require(r_ok.status_code == 200, f"Wi-Fi Share unhealthy after header flood: {r_ok.status_code}")


@register_test(
    test_id="T2-F2-07",
    tier=2,
    feature="F2",
    findings=["CORE-09"],
    description="80 simultaneous TCP connections keep OS thread count bounded (no unbounded thread::spawn)",
    requires_preview=True,
)
def test_t2_f2_07_bounded_concurrency_thread_cap(ctx: TestContext) -> None:
    srv = ctx.require_preview()
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        base_threads = srv.read_proc_status().get("threads", 0)
        sockets: list[socket.socket] = []
        try:
            for _ in range(80):
                try:
                    s = socket.create_connection(("127.0.0.1", wport), timeout=1.0)
                    s.settimeout(1.0)
                    s.sendall(b"GET / HTTP/1.1\r\n")
                    sockets.append(s)
                except OSError:
                    break
            time.sleep(1.0)
            peak_threads = srv.read_proc_status().get("threads", 0)
        finally:
            for s in sockets:
                try:
                    s.close()
                except OSError:
                    pass

        delta = peak_threads - base_threads
        require(
            delta <= 48,
            f"Unbounded thread explosion under 80 concurrent connections: Threads delta={delta} (base={base_threads}, peak={peak_threads})",
            details={"base_threads": base_threads, "peak_threads": peak_threads, "opened": len(sockets)},
        )

        time.sleep(0.2)
        r_ok = send_http_request("127.0.0.1", wport, "GET", "/", headers=_auth_headers(wport, status), timeout=4.0)
        require(r_ok.status_code == 200, f"Wi-Fi Share failed to recover after 80-conn burst: {r_ok.status_code}")


@register_test(
    test_id="T2-F2-08",
    tier=2,
    feature="F2",
    findings=["CORE-09", "CORE-23"],
    description="Duplicate conflicting Content-Length rejected (400) and slowloris socket closed within <=35s deadline",
    requires_preview=True,
)
def test_t2_f2_08_duplicate_cl_and_slowloris_deadline(ctx: TestContext) -> None:
    shared = ctx.case_dir / "shared"
    shared.mkdir(parents=True, exist_ok=True)

    with _wifi_share_session(ctx, shared) as (wport, status):
        csrf = _get_csrf_for_session(wport, status)
        auth_line = ""
        if status.get("auth_token"):
            auth_line = f"Authorization: {encode_basic_auth(status.get('auth_username') or 'rsmanager', str(status['auth_token']))}\r\n"
        csrf_line = f"X-RS-Wifi-Csrf: {csrf[1]}\r\n" if csrf else ""

        dup_cl = (
            f"POST /upload?filename=dupcl.txt HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{wport}\r\n"
            f"Origin: http://127.0.0.1:{wport}\r\n"
            f"{auth_line}"
            f"{csrf_line}"
            f"Content-Length: 4\r\n"
            f"Content-Length: 10\r\n"
            f"Connection: close\r\n\r\n"
            f"abcd"
        ).encode("ascii")
        r_dup = send_raw_bytes("127.0.0.1", wport, dup_cl, timeout=5.0)
        require(r_dup.status_code == 400, f"Duplicate conflicting Content-Length expected 400, got {r_dup.status_code}")
        require(not (shared / "dupcl.txt").exists(), "Duplicate Content-Length request unexpectedly wrote dupcl.txt")

        # Slowloris deadline check: partial request stalled without completing headers
        t0 = time.monotonic()
        sock = socket.create_connection(("127.0.0.1", wport), timeout=5.0)
        try:
            sock.settimeout(36.0)
            sock.sendall(f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{wport}\r\n".encode("ascii"))
            closed_or_responded = False
            try:
                data = sock.recv(4096)
                closed_or_responded = True  # either EOF (b"") or 408/400 response
                _ = data
            except socket.timeout:
                closed_or_responded = False
            elapsed = time.monotonic() - t0
            require(
                closed_or_responded and elapsed <= 35.0,
                f"Slowloris stalled socket was NOT closed by server deadline within 35s (elapsed={elapsed:.1f}s)",
            )
        finally:
            try:
                sock.close()
            except OSError:
                pass
