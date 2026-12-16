"""Feature Area F6 — Network Client Protections (FTP & WebDAV) Security Tests (CORE-06, CORE-16)."""

from __future__ import annotations

import os
import time
from typing import Any

from .framework import TestContext, register_test, require
from .mock_servers import MockCanaryHttpServer, MockFtpServer, MockTcpTarpitServer, MockWebDavServer


def _net_cfg(
    conn_id: str,
    protocol: str,
    port: int,
    *,
    host: str = "127.0.0.1",
    username: str | None = "alice",
    password: str | None = "secret",
    base_path: str = "/",
    label: str = "E2E",
) -> dict[str, Any]:
    return {
        "config": {
            "id": conn_id,
            "label": label,
            "protocol": protocol,
            "host": host,
            "port": port,
            "username": username,
            "password": password,
            "base_path": base_path,
        }
    }


def _has_injected_ftp_cmd(commands: list[str], forbidden: tuple[str, ...] = ("DELE", "SITE", "RMD", "RNFR")) -> list[str]:
    found: list[str] = []
    for line in commands:
        verb = line.strip().split(" ", 1)[0].upper() if line.strip() else ""
        if verb in forbidden:
            found.append(line)
    return found


# ---------------------------------------------------------------------------
# Tier 1 — Core Feature Security Contracts (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F6-01",
    tier=1,
    feature="F6",
    findings=["CORE-06"],
    description="FTP CRLF injection in username, password, and base_path rejected with zero injected commands sent",
    requires_preview=True,
)
def test_t1_f6_01_ftp_crlf_in_credentials_and_base_path(ctx: TestContext) -> None:
    with MockFtpServer() as ftp, ctx.spawn_custom_preview() as srv:
        cases = (
            ("user_crlf", "u1", "alice\r\nDELE /victim.txt", "pw", "/"),
            ("pass_crlf", "u2", "alice", "pw\r\nSITE PWN", "/"),
            ("base_crlf", "u3", "alice", "pw", "/pub\r\nRMD /dir"),
        )
        for label, cid, user, pw, bpath in cases:
            r_save = srv.api_post(
                "save_net_connection",
                _net_cfg(cid, "ftp", ftp.port, username=user, password=pw, base_path=bpath, label=label),
                timeout=ctx.default_timeout,
            )
            if r_save.status_code == 200:
                r_ls = srv.api_post("net_list_dir", {"conn_id": cid, "remote_path": "/"}, timeout=ctx.default_timeout)
                require(r_ls.status_code == 400, f"{label}: neither save nor net_list_dir rejected CRLF (status={r_ls.status_code})")
            else:
                require(r_save.status_code == 400, f"{label}: expected 400 invalid_input, got {r_save.status_code}")

        injected = _has_injected_ftp_cmd(ftp.get_commands())
        require(not injected, f"Mock FTP server received injected commands: {injected}")


@register_test(
    test_id="T1-F6-02",
    tier=1,
    feature="F6",
    findings=["CORE-06"],
    description="FTP CRLF injection in remote_path/remote_target_dir rejected across list, download, and upload",
    requires_preview=True,
)
def test_t1_f6_02_ftp_crlf_in_remote_paths(ctx: TestContext) -> None:
    up_file = ctx.case_dir / "up.txt"
    up_file.write_text("upload-data", encoding="utf-8")
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)

    with MockFtpServer() as ftp, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("ftp1", "ftp", ftp.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, f"save_net_connection(ftp1) failed: {r_save.status_code}")

        r1 = srv.api_post("net_list_dir", {"conn_id": "ftp1", "remote_path": "/\r\nDELE /a.txt"}, timeout=ctx.default_timeout)
        r2 = srv.api_post(
            "net_download_to_local",
            {"conn_id": "ftp1", "remote_path": "/f.txt\r\nDELE /b.txt", "local_target_dir": str(dl_dir)},
            timeout=ctx.default_timeout,
        )
        r3 = srv.api_post(
            "net_upload_from_local",
            {"conn_id": "ftp1", "local_source_path": str(up_file), "remote_target_dir": "/\r\nDELE /c.txt"},
            timeout=ctx.default_timeout,
        )

        for label, resp in (("net_list_dir", r1), ("net_download_to_local", r2), ("net_upload_from_local", r3)):
            require(resp.status_code == 400, f"{label}: CRLF remote_path expected 400, got {resp.status_code}")

        injected = _has_injected_ftp_cmd(ftp.get_commands())
        require(not injected, f"Mock FTP server received injected commands: {injected}")


@register_test(
    test_id="T1-F6-03",
    tier=1,
    feature="F6",
    findings=["CORE-16"],
    description="Malicious host URL-injection characters (@, /, ?, #, CRLF, whitespace, empty) rejected (400)",
    requires_preview=True,
)
def test_t1_f6_03_malicious_host_validation(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        bad_hosts = (
            "127.0.0.1@evil.com",
            "127.0.0.1/extra",
            "127.0.0.1?q=1",
            "127.0.0.1#frag",
            "127.0.0.1\r\nX: 1",
            "127.0.0.1 bad",
            "",
        )
        for idx, host in enumerate(bad_hosts):
            r = srv.api_post(
                "save_net_connection",
                _net_cfg(f"bh_{idx}", "webdav", 8080, host=host),
                timeout=ctx.default_timeout,
            )
            require(r.status_code == 400, f"Malicious host {host!r} expected 400, got {r.status_code}")

        r_ok = srv.api_post(
            "save_net_connection",
            _net_cfg("good_host", "webdav", 8080, host="127.0.0.1"),
            timeout=ctx.default_timeout,
        )
        require(r_ok.status_code == 200, f"Control host '127.0.0.1' expected 200, got {r_ok.status_code}")


@register_test(
    test_id="T1-F6-04",
    tier=1,
    feature="F6",
    findings=["CORE-16"],
    description="Malicious connection id traversal and unsupported protocols rejected (400)",
    requires_preview=True,
)
def test_t1_f6_04_connection_id_and_protocol_validation(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        for bad_id in ("../../escape", "a/b", "a\\b", "bad\u0000id", "bad\r\nid"):
            r = srv.api_post("save_net_connection", _net_cfg(bad_id, "webdav", 8080), timeout=ctx.default_timeout)
            require(r.status_code == 400, f"Malicious conn id {bad_id!r} expected 400, got {r.status_code}")

        for idx, bad_proto in enumerate(("file", "gopher", "javascript", "ldap", "dict", "ftp\r\n")):
            r = srv.api_post(
                "save_net_connection",
                _net_cfg(f"bp_{idx}", bad_proto, 8080),
                timeout=ctx.default_timeout,
            )
            require(r.status_code == 400, f"Unsupported protocol {bad_proto!r} expected 400, got {r.status_code}")

        r_ok = srv.api_post(
            "save_net_connection",
            _net_cfg("valid_conn-1", "webdav", 8080),
            timeout=ctx.default_timeout,
        )
        require(r_ok.status_code == 200, f"Control connection expected 200, got {r_ok.status_code}")


@register_test(
    test_id="T1-F6-05",
    tier=1,
    feature="F6",
    findings=["CORE-16"],
    description="WebDAV 302 redirect to second loopback server blocked (0 SSRF hits on canary server)",
    requires_preview=True,
)
def test_t1_f6_05_webdav_302_redirect_ssrf_blocked(ctx: TestContext) -> None:
    up_file = ctx.case_dir / "up.txt"
    up_file.write_text("up", encoding="utf-8")
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)

    with MockCanaryHttpServer() as canary:
        target_url = f"http://127.0.0.1:{canary.port}/ssrf"
        with MockWebDavServer(mode="redirect", redirect_status=302, redirect_target=target_url) as dav, ctx.spawn_custom_preview() as srv:
            r_save = srv.api_post("save_net_connection", _net_cfg("dav_redir", "webdav", dav.port), timeout=ctx.default_timeout)
            require(r_save.status_code == 200, f"save_net_connection failed: {r_save.status_code}")

            r1 = srv.api_post("net_list_dir", {"conn_id": "dav_redir", "remote_path": "/"}, timeout=ctx.default_timeout)
            r2 = srv.api_post(
                "net_download_to_local",
                {"conn_id": "dav_redir", "remote_path": "/f.txt", "local_target_dir": str(dl_dir)},
                timeout=ctx.default_timeout,
            )
            r3 = srv.api_post(
                "net_upload_from_local",
                {"conn_id": "dav_redir", "local_source_path": str(up_file), "remote_target_dir": "/"},
                timeout=ctx.default_timeout,
            )

            require(len(dav.requests) >= 1, "MockWebDavServer(302) never received any request")
            for label, resp in (("net_list_dir", r1), ("net_download_to_local", r2), ("net_upload_from_local", r3)):
                require(resp.status_code != 200, f"{label} unexpectedly succeeded on 302 redirect")
            require(
                canary.hits == 0,
                f"WebDAV client followed 302 redirect to canary Server B ({canary.hits} SSRF hits)!",
                details={"canary_requests": canary.requests},
            )
            for p in dl_dir.iterdir():
                if p.is_file():
                    require("INTERNAL_CANARY_DATA" not in p.read_text(encoding="utf-8", errors="replace"), "Downloaded canary secret!")


@register_test(
    test_id="T1-F6-06",
    tier=1,
    feature="F6",
    findings=["CORE-16"],
    description="WebDAV download to pre-planted symlink target does not overwrite outside victim file",
    requires_preview=True,
)
def test_t1_f6_06_webdav_download_symlink_blocked(ctx: TestContext) -> None:
    outside = ctx.case_dir / "outside"
    target_dir = ctx.case_dir / "target"
    outside.mkdir(parents=True, exist_ok=True)
    target_dir.mkdir(parents=True, exist_ok=True)
    victim = outside / "victim.txt"
    victim.write_text("SAFE_KEEP", encoding="utf-8")
    os.symlink(victim, target_dir / "payload.txt")

    with MockWebDavServer(files={"/payload.txt": b"OVERWRITTEN_BY_WEBDAV"}) as dav, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("dav_clean", "webdav", dav.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, f"save_net_connection failed: {r_save.status_code}")

        r_sym = srv.api_post(
            "net_download_to_local",
            {"conn_id": "dav_clean", "remote_path": "/payload.txt", "local_target_dir": str(target_dir)},
            timeout=ctx.default_timeout,
        )
        require(
            r_sym.status_code in (400, 403),
            f"WebDAV symlink download expected 400/403 (never 200/401/500/502), got {r_sym.status_code}: {r_sym.text()[:200]}",
        )
        require(
            victim.read_text(encoding="utf-8") == "SAFE_KEEP",
            "WebDAV net_download_to_local followed symlink and overwrote outside victim file!",
        )


@register_test(
    test_id="T1-F6-07",
    tier=1,
    feature="F6",
    findings=["CORE-06", "CORE-16"],
    description="WebDAV CRLF and NUL control characters in credentials and remote paths rejected (400)",
    requires_preview=True,
)
def test_t1_f6_07_webdav_control_chars_rejected(ctx: TestContext) -> None:
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)

    with MockWebDavServer() as dav, ctx.spawn_custom_preview() as srv:
        bad_creds = (
            ("user_crlf", "d1", "u\r\nX-Injected: 1", "pw", "/"),
            ("pass_nul", "d2", "u", "p\u0000x", "/"),
            ("base_crlf", "d3", "u", "pw", "/a\r\nb"),
        )
        for label, cid, user, pw, bpath in bad_creds:
            r = srv.api_post(
                "save_net_connection",
                _net_cfg(cid, "webdav", dav.port, username=user, password=pw, base_path=bpath),
                timeout=ctx.default_timeout,
            )
            if r.status_code == 200:
                r_ls = srv.api_post("net_list_dir", {"conn_id": cid, "remote_path": "/"}, timeout=ctx.default_timeout)
                require(r_ls.status_code == 400, f"{label}: neither save nor net_list_dir rejected control chars")
            else:
                require(r.status_code == 400, f"{label}: expected 400, got {r.status_code}")

        r_ok = srv.api_post("save_net_connection", _net_cfg("dav_ok", "webdav", dav.port), timeout=ctx.default_timeout)
        require(r_ok.status_code == 200, "Valid WebDAV save failed")
        dav.reset_requests()

        for bad_path in ("/file\r\nX-Hdr: 1", "/file\u0000.txt"):
            r_ls = srv.api_post("net_list_dir", {"conn_id": "dav_ok", "remote_path": bad_path}, timeout=ctx.default_timeout)
            require(r_ls.status_code == 400, f"net_list_dir({bad_path!r}) expected 400, got {r_ls.status_code}")
            r_dl = srv.api_post(
                "net_download_to_local",
                {"conn_id": "dav_ok", "remote_path": bad_path, "local_target_dir": str(dl_dir)},
                timeout=ctx.default_timeout,
            )
            require(r_dl.status_code == 400, f"net_download_to_local({bad_path!r}) expected 400, got {r_dl.status_code}")

        require(len(dav.requests) == 0, f"Mock WebDAV received requests despite control-char paths: {dav.requests}")


# ---------------------------------------------------------------------------
# Tier 2 — Bare CR/LF, Redirect Variants, Tarpit Timeout, Streaming & XXE (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F6-01",
    tier=2,
    feature="F6",
    findings=["CORE-06"],
    description="Bare LF, bare CR, and NUL injection in FTP paths and credentials rejected (400)",
    requires_preview=True,
)
def test_t2_f6_01_ftp_bare_cr_lf_nul_rejected(ctx: TestContext) -> None:
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    with MockFtpServer() as ftp, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("ftp1", "ftp", ftp.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, "save ftp1 failed")

        for bad_path in ("/a\nDELE x", "/a\rDELE x", "/a\u0000b"):
            r_ls = srv.api_post("net_list_dir", {"conn_id": "ftp1", "remote_path": bad_path}, timeout=ctx.default_timeout)
            require(r_ls.status_code == 400, f"net_list_dir({bad_path!r}) expected 400, got {r_ls.status_code}")
            r_dl = srv.api_post(
                "net_download_to_local",
                {"conn_id": "ftp1", "remote_path": bad_path, "local_target_dir": str(dl_dir)},
                timeout=ctx.default_timeout,
            )
            require(r_dl.status_code == 400, f"net_download_to_local({bad_path!r}) expected 400, got {r_dl.status_code}")

        for idx, (u, p, bp) in enumerate((("a\nb", "pw", "/"), ("u", "p\rb", "/"), ("u", "pw", "/\u0000x"))):
            r_c = srv.api_post("save_net_connection", _net_cfg(f"fbad_{idx}", "ftp", ftp.port, username=u, password=p, base_path=bp), timeout=ctx.default_timeout)
            if r_c.status_code == 200:
                r_try = srv.api_post("net_list_dir", {"conn_id": f"fbad_{idx}", "remote_path": "/"}, timeout=ctx.default_timeout)
                require(r_try.status_code == 400, f"Bare control char cred {idx} was not rejected")

        require(not _has_injected_ftp_cmd(ftp.get_commands()), f"Mock FTP saw injected commands: {ftp.get_commands()}")


@register_test(
    test_id="T2-F6-02",
    tier=2,
    feature="F6",
    findings=["CORE-16"],
    description="WebDAV 301, 307, and 308 redirects all blocked with 0 SSRF hits on canary server",
    requires_preview=True,
)
def test_t2_f6_02_webdav_301_307_308_redirects_blocked(ctx: TestContext) -> None:
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    with MockCanaryHttpServer() as canary, ctx.spawn_custom_preview() as srv:
        for code in (301, 307, 308):
            target_url = f"http://127.0.0.1:{canary.port}/ssrf_{code}"
            with MockWebDavServer(mode="redirect", redirect_status=code, redirect_target=target_url) as dav:
                cid = f"dav_{code}"
                r_save = srv.api_post("save_net_connection", _net_cfg(cid, "webdav", dav.port), timeout=ctx.default_timeout)
                require(r_save.status_code == 200, f"save {cid} failed")

                r_ls = srv.api_post("net_list_dir", {"conn_id": cid, "remote_path": "/"}, timeout=ctx.default_timeout)
                r_dl = srv.api_post(
                    "net_download_to_local",
                    {"conn_id": cid, "remote_path": "/f.txt", "local_target_dir": str(dl_dir)},
                    timeout=ctx.default_timeout,
                )
                require(len(dav.requests) >= 1, f"MockWebDavServer({code}) never received any request")
                require(r_ls.status_code != 200, f"HTTP {code} net_list_dir unexpectedly succeeded")
                require(r_dl.status_code != 200, f"HTTP {code} net_download_to_local unexpectedly succeeded")

        require(canary.hits == 0, f"WebDAV followed 301/307/308 redirect to canary ({canary.hits} hits)!")


@register_test(
    test_id="T2-F6-03",
    tier=2,
    feature="F6",
    findings=["CORE-16"],
    description="FTP download blocks symlink overwrite and ../../ path escape",
    requires_preview=True,
)
def test_t2_f6_03_ftp_download_symlink_and_traversal_blocked(ctx: TestContext) -> None:
    outside = ctx.case_dir / "outside"
    target_dir = ctx.case_dir / "target"
    outside.mkdir(parents=True, exist_ok=True)
    target_dir.mkdir(parents=True, exist_ok=True)
    victim = outside / "ftp_victim.txt"
    victim.write_text("FTP_KEEP", encoding="utf-8")
    os.symlink(victim, target_dir / "payload.txt")

    with MockFtpServer(files={"payload.txt": b"FTP_OVERWRITE", "escape.txt": b"ESCAPED"}) as ftp, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("ftp1", "ftp", ftp.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, "save ftp1 failed")

        r_sym = srv.api_post(
            "net_download_to_local",
            {"conn_id": "ftp1", "remote_path": "/payload.txt", "local_target_dir": str(target_dir)},
            timeout=ctx.default_timeout,
        )
        require(
            r_sym.status_code in (400, 403),
            f"FTP symlink download expected 400/403 (never 200/401/500/502), got {r_sym.status_code}: {r_sym.text()[:200]}",
        )
        require(victim.read_text(encoding="utf-8") == "FTP_KEEP", "FTP download followed symlink and overwrote outside victim!")

        r_trav = srv.api_post(
            "net_download_to_local",
            {"conn_id": "ftp1", "remote_path": "/../../escape.txt", "local_target_dir": str(target_dir)},
            timeout=ctx.default_timeout,
        )
        require(
            r_trav.status_code in (200, 400, 403),
            f"FTP traversal download expected 200 (normalized inside target_dir) or 400/403 (never 401/500/502), got {r_trav.status_code}: {r_trav.text()[:200]}",
        )
        require(not (ctx.case_dir / "escape.txt").exists(), "FTP download ../../ wrote escape.txt outside target_dir!")


@register_test(
    test_id="T2-F6-04",
    tier=2,
    feature="F6",
    findings=["CORE-16"],
    description="FTP TCP tarpit times out cleanly within <35s without hanging rs-preview",
    requires_preview=True,
)
def test_t2_f6_04_ftp_tcp_tarpit_timeout(ctx: TestContext) -> None:
    with MockTcpTarpitServer() as tarpit, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("ftp_hang", "ftp", tarpit.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, "save ftp_hang failed")

        t0 = time.monotonic()
        resp = srv.api_post("net_list_dir", {"conn_id": "ftp_hang", "remote_path": "/"}, timeout=40.0)
        elapsed = time.monotonic() - t0
        require(elapsed < 35.0, f"FTP tarpit did not time out within 35s (elapsed={elapsed:.1f}s)")
        require(resp.status_code >= 400, f"FTP tarpit expected error status, got {resp.status_code}")
        require(srv.is_healthy(), "rs-preview became unhealthy after FTP tarpit timeout")


@register_test(
    test_id="T2-F6-05",
    tier=2,
    feature="F6",
    findings=["CORE-16"],
    description="120 MiB FTP download streams or enforces download cap keeping VmRSS delta <64 MiB",
    requires_preview=True,
)
def test_t2_f6_05_ftp_120mb_streaming_rss_cap(ctx: TestContext) -> None:
    dl_dir = ctx.case_dir / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    with MockFtpServer(stream_zero_mb=120, stream_zero_name="huge.bin") as ftp, ctx.spawn_custom_preview() as srv:
        r_save = srv.api_post("save_net_connection", _net_cfg("ftp_big", "ftp", ftp.port), timeout=ctx.default_timeout)
        require(r_save.status_code == 200, "save ftp_big failed")

        rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
        r_dl = srv.api_post(
            "net_download_to_local",
            {"conn_id": "ftp_big", "remote_path": "/huge.bin", "local_target_dir": str(dl_dir)},
            timeout=25.0,
        )
        rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)

        cmds = ftp.get_commands()
        require(
            any("RETR" in c.upper() for c in cmds),
            f"Mock FTP server never received RETR for /huge.bin (status={r_dl.status_code}, commands={cmds!r})",
        )
        if r_dl.status_code == 200:
            dl_file = dl_dir / "huge.bin"
            expected_size = 120 * 1024 * 1024
            actual_size = dl_file.stat().st_size if dl_file.is_file() else -1
            require(
                dl_file.is_file() and actual_size == expected_size,
                f"200 FTP download did not write full 120 MiB file (exists={dl_file.is_file()}, size={actual_size})",
            )
        else:
            err_body = r_dl.json_or_none() or {}
            err_code = str(err_body.get("code", "")).lower()
            err_msg = str(err_body.get("message", "")).lower()
            is_size_err = err_code == "file_too_large" or any(
                tok in err_msg for tok in ("too large", "exceeds", "size limit", "max", "limit")
            )
            require(
                r_dl.status_code in (400, 413) and is_size_err,
                f"120 MiB FTP download expected 200 (streamed) or 400/413 file_too_large, got {r_dl.status_code}: {r_dl.text()[:300]}",
            )

        if rss_before > 0 and rss_after > 0:
            delta_mb = (rss_after - rss_before) / (1024 * 1024)
            require(
                delta_mb < 64.0,
                f"120 MiB FTP download buffered in RAM (VmRSS delta +{delta_mb:.1f} MiB >= 64 MiB)",
                details={"rss_before": rss_before, "rss_after": rss_after},
            )
        require(srv.is_healthy(), "rs-preview became unhealthy after 120 MiB FTP download")


@register_test(
    test_id="T2-F6-06",
    tier=2,
    feature="F6",
    findings=["CORE-16"],
    description="WebDAV XXE, oversized >16 MiB 207 response, and traversal <D:href> handled safely without leak or OOM",
    requires_preview=True,
)
def test_t2_f6_06_webdav_xxe_oversized_and_traversal_207(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        # (a) XXE
        with MockWebDavServer(mode="xxe") as dav_xxe:
            r_s1 = srv.api_post("save_net_connection", _net_cfg("dav_xxe", "webdav", dav_xxe.port), timeout=ctx.default_timeout)
            require(r_s1.status_code == 200, f"save dav_xxe failed: {r_s1.status_code}")
            r_xxe = srv.api_post("net_list_dir", {"conn_id": "dav_xxe", "remote_path": "/"}, timeout=ctx.default_timeout)
            require(
                r_xxe.status_code in (200, 400),
                f"WebDAV XXE expected 200 (safe) or 400 (rejected), never 401/500/502, got {r_xxe.status_code}: {r_xxe.text()[:200]}",
            )
            require("root:x:0:0:" not in r_xxe.text(), "WebDAV XML parser expanded XXE /etc/passwd!")

        # (b) Oversized >16 MiB 207 body
        with MockWebDavServer(mode="oversized_207", oversized_mb=18) as dav_big:
            r_s2 = srv.api_post("save_net_connection", _net_cfg("dav_big", "webdav", dav_big.port), timeout=ctx.default_timeout)
            require(r_s2.status_code == 200, f"save dav_big failed: {r_s2.status_code}")
            rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
            r_big = srv.api_post("net_list_dir", {"conn_id": "dav_big", "remote_path": "/"}, timeout=10.0)
            rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)
            require(len(dav_big.requests) >= 1, "MockWebDavServer(oversized_207) never received PROPFIND")
            require(
                r_big.status_code in (400, 413),
                f"18 MiB WebDAV 207 body expected 400/413 (file_too_large), got {r_big.status_code}: {r_big.text()[:200]}",
            )
            if rss_before > 0 and rss_after > 0:
                delta_mb = (rss_after - rss_before) / (1024 * 1024)
                require(delta_mb < 40.0, f"Oversized WebDAV 207 caused RSS spike +{delta_mb:.1f} MiB")

        # (c) Traversal href
        with MockWebDavServer(mode="traversal_207") as dav_trav:
            r_s3 = srv.api_post("save_net_connection", _net_cfg("dav_trav", "webdav", dav_trav.port), timeout=ctx.default_timeout)
            require(r_s3.status_code == 200, f"save dav_trav failed: {r_s3.status_code}")
            r_trav = srv.api_post("net_list_dir", {"conn_id": "dav_trav", "remote_path": "/"}, timeout=ctx.default_timeout)
            require(
                r_trav.status_code in (200, 400),
                f"Traversal href expected 200 (sanitized) or 400 (rejected), never 401/500/502, got {r_trav.status_code}: {r_trav.text()[:200]}",
            )
            if r_trav.status_code == 200:
                listing = r_trav.json_or_none()
                require(isinstance(listing, dict), f"Traversal 207 returned non-JSON body: {r_trav.text()[:200]}")
                assert isinstance(listing, dict)
                for entry in listing.get("entries", []):
                    ename = str(entry.get("name", ""))
                    epath = str(entry.get("path", ""))
                    require(".." not in ename and ".." not in epath, f"Unsanitized '..' traversal in WebDAV entry: {entry!r}")
                    require("/" not in ename and "\\" not in ename, f"Path separator leaked in WebDAV entry name: {entry!r}")
            require(srv.is_healthy(), "rs-preview unhealthy after traversal href")


@register_test(
    test_id="T2-F6-07",
    tier=2,
    feature="F6",
    findings=["CORE-06", "CORE-16"],
    description="Unified net:// VFS list_dir blocks FTP CRLF injection, WebDAV redirect SSRF, and connection traversal",
    requires_preview=True,
)
def test_t2_f6_07_unified_net_vfs_protections(ctx: TestContext) -> None:
    with MockFtpServer() as ftp, MockCanaryHttpServer() as canary:
        target_url = f"http://127.0.0.1:{canary.port}/vfs_ssrf"
        with MockWebDavServer(mode="redirect", redirect_status=302, redirect_target=target_url) as dav, ctx.spawn_custom_preview() as srv:
            srv.api_post("save_net_connection", _net_cfg("ftp1", "ftp", ftp.port), timeout=ctx.default_timeout)
            srv.api_post("save_net_connection", _net_cfg("dav_redir", "webdav", dav.port), timeout=ctx.default_timeout)

            r1 = srv.api_post("list_dir", {"path": "net://ftp1/\r\nDELE /z"}, timeout=ctx.default_timeout)
            require(r1.status_code == 400, f"net:// FTP CRLF expected 400, got {r1.status_code}")
            require(not _has_injected_ftp_cmd(ftp.get_commands()), f"net:// VFS sent injected FTP commands: {ftp.get_commands()}")

            r2 = srv.api_post("list_dir", {"path": "net://dav_redir/"}, timeout=ctx.default_timeout)
            require(r2.status_code != 200, f"net:// WebDAV redirect unexpectedly returned 200")
            require(canary.hits == 0, f"net:// VFS followed WebDAV redirect ({canary.hits} canary hits)!")

            r3 = srv.api_post("list_dir", {"path": "net://../../etc/passwd"}, timeout=ctx.default_timeout)
            require(r3.status_code in (400, 404), f"net:// traversal expected 400/404, got {r3.status_code}")
