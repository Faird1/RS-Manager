"""Feature Area F5 — Archive, APK/DEX/AXML/ARSC/SQLite Parsers & VFS Security Tests (CORE-08..27)."""

from __future__ import annotations

import os
import tarfile
import zipfile
from pathlib import Path

from .binary_fixtures import (
    make_apk_crlf_entry,
    make_apk_malformed_rsa_der,
    make_deep_dir,
    make_fifo,
    make_malformed_arsc_apk,
    make_malformed_axml,
    make_malformed_dex,
    make_malformed_sqlite,
    make_minimal_apk,
    make_tar_slip,
    make_targz_bomb,
    make_valid_sqlite,
    make_zip_bomb,
    make_zip_slip,
    make_zip_spoofed_size,
    make_zip_symlink,
)
from .framework import SecurityTestFailure, TestContext, register_test, require
from .http_raw import RawHttpResponse


def _dir_total_bytes(root: Path) -> int:
    total = 0
    if not root.exists():
        return 0
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            p = Path(dirpath) / fn
            try:
                if not p.is_symlink():
                    total += p.stat().st_size
            except OSError:
                pass
    return total


# ---------------------------------------------------------------------------
# Tier 1 — Core Security Invariant Tests (10 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F5-01",
    tier=1,
    feature="F5",
    findings=["CORE-08"],
    description="Zip-slip relative and absolute path traversal rejected in extract_archive",
    requires_preview=True,
)
def test_t1_f5_01_zip_slip_rejected(ctx: TestContext) -> None:
    out_dir = ctx.case_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    abs_target = ctx.case_dir / "abs_zip.txt"
    zip_path = make_zip_slip(ctx.case_dir / "slip.zip", abs_target)

    resp = ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(zip_path), "target_dir": str(out_dir), "overwrite": True},
        timeout=5.0,
        allowed_4xx={400, 403},
        label="zip_slip",
    )
    code = (resp.json_or_none() or {}).get("code")
    require(code in ("archive_error", "invalid_input", "permission_denied"), f"Unexpected error code: {code!r}")
    for escaped in (ctx.case_dir / "escape_zip.txt", ctx.case_dir / "escape_zip2.txt", abs_target):
        require(not escaped.exists(), f"Zip-slip escaped and created {escaped}!")


@register_test(
    test_id="T1-F5-02",
    tier=1,
    feature="F5",
    findings=["CORE-08"],
    description="Tar-slip traversal, tar symlink, and hardlink escape rejected in extract_archive",
    requires_preview=True,
)
def test_t1_f5_02_tar_slip_rejected(ctx: TestContext) -> None:
    out_dir = ctx.case_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    abs_target = ctx.case_dir / "abs_tar.txt"
    tar_path = make_tar_slip(ctx.case_dir / "slip.tar.gz", abs_target, ctx.case_dir)

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(tar_path), "target_dir": str(out_dir), "overwrite": True},
        timeout=5.0,
        allowed_4xx={400, 403},
        label="tar_slip",
    )
    for escaped in (
        ctx.case_dir / "escape_tar.txt",
        abs_target,
        ctx.case_dir / "escaped_via_sym.txt",
        out_dir / "hardlink_escape",
    ):
        require(not os.path.lexists(escaped), f"Tar-slip created forbidden path {escaped}!")
    require(not os.path.islink(out_dir / "sym_escape"), "Tar extraction created symlink out/sym_escape!")


@register_test(
    test_id="T1-F5-03",
    tier=1,
    feature="F5",
    findings=["CORE-08"],
    description="ZIP and TAR.GZ 300 MiB decompression bombs rejected quickly without OOM",
    requires_preview=True,
)
def test_t1_f5_03_decompression_bombs_rejected(ctx: TestContext) -> None:
    zip_bomb = make_zip_bomb(ctx.case_dir / "bomb.zip", uncompressed_mb=300)
    tgz_bomb = make_targz_bomb(ctx.case_dir / "bomb.tar.gz", uncompressed_mb=300)
    out_zip = ctx.case_dir / "out_zip"
    out_tgz = ctx.case_dir / "out_tgz"
    out_zip.mkdir(parents=True, exist_ok=True)
    out_tgz.mkdir(parents=True, exist_ok=True)

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(zip_bomb), "target_dir": str(out_zip), "overwrite": True},
        timeout=5.0,
        allowed_4xx={400},
        label="zip_bomb_300mb",
    )
    require(_dir_total_bytes(out_zip) < 128 * 1024 * 1024, "ZIP bomb wrote >=128 MiB before aborting")

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(tgz_bomb), "target_dir": str(out_tgz), "overwrite": True},
        timeout=5.0,
        allowed_4xx={400},
        label="targz_bomb_300mb",
    )
    require(_dir_total_bytes(out_tgz) < 128 * 1024 * 1024, "TAR.GZ bomb wrote >=128 MiB before aborting")


@register_test(
    test_id="T1-F5-04",
    tier=1,
    feature="F5",
    findings=["CORE-13"],
    description="create_archive (zip and tar_gz) blocks symlink cycles and external file exfiltration",
    requires_preview=True,
)
def test_t1_f5_04_create_archive_blocks_symlink_cycles_and_exfil(ctx: TestContext) -> None:
    sentinel = "RS_SECRET_EXFIL_SENTINEL_9941"
    secret = ctx.case_dir / "outside_secret.txt"
    secret.write_text(sentinel, encoding="utf-8")

    src = ctx.case_dir / "src"
    (src / "dir_a").mkdir(parents=True, exist_ok=True)
    (src / "dir_b").mkdir(parents=True, exist_ok=True)
    (src / "normal.txt").write_text("SAFE_PAYLOAD", encoding="utf-8")
    os.symlink(secret, src / "leak.txt")
    os.symlink(Path("..") / "dir_b", src / "dir_a" / "to_b")
    os.symlink(Path("..") / "dir_a", src / "dir_b" / "to_a")
    os.symlink(Path("."), src / "self_loop")

    out_zip = ctx.case_dir / "out.zip"
    r_zip = ctx.assert_parser_rejected_safely(
        "create_archive",
        {"sources": [str(src)], "archive_path": str(out_zip), "format": "zip"},
        timeout=5.0,
        allow_200_pred=lambda _r: True,
        label="create_archive_zip_symlinks",
    )
    if r_zip.status_code == 200:
        require(out_zip.is_file(), "create_archive(zip) returned 200 without creating archive")
        with zipfile.ZipFile(out_zip, "r") as zf:
            names = zf.namelist()
            require(any(n.endswith("normal.txt") for n in names), f"normal.txt missing from zip: {names}")
            for name in names:
                data = zf.read(name)
                require(sentinel.encode("utf-8") not in data, f"ZIP archive exfiltrated outside symlink via {name}!")

    out_tgz = ctx.case_dir / "out.tar.gz"
    r_tgz = ctx.assert_parser_rejected_safely(
        "create_archive",
        {"sources": [str(src)], "archive_path": str(out_tgz), "format": "tar_gz"},
        timeout=5.0,
        allow_200_pred=lambda _r: True,
        label="create_archive_tgz_symlinks",
    )
    if r_tgz.status_code == 200:
        require(out_tgz.is_file(), "create_archive(tar_gz) returned 200 without creating archive")
        with tarfile.open(out_tgz, "r:gz") as tf:
            members = tf.getmembers()
            require(any(m.name.endswith("normal.txt") for m in members), "normal.txt missing from tar.gz")
            for m in members:
                if m.isfile():
                    fp = tf.extractfile(m)
                    if fp is not None:
                        require(sentinel.encode("utf-8") not in fp.read(), f"TAR.GZ exfiltrated outside symlink via {m.name}!")


@register_test(
    test_id="T1-F5-05",
    tier=1,
    feature="F5",
    findings=["CORE-14"],
    description="save_axml_in_apk rejects traversal, absolute, backslash, empty, and NUL entry_name",
    requires_preview=True,
)
def test_t1_f5_05_save_axml_in_apk_traversal_rejected(ctx: TestContext) -> None:
    apk = make_minimal_apk(ctx.case_dir / "app.apk")
    bad_names = (
        "../evil.xml",
        "../../escape.xml",
        "/tmp/rs_abs.xml",
        "res\\..\\evil.xml",
        "res/xml/../../escape.xml",
        "",
        "res/foo\x00.xml",
    )
    for name in bad_names:
        ctx.assert_parser_rejected_safely(
            "save_axml_in_apk",
            {"apk_path": str(apk), "entry_name": name, "xml_text": "<manifest/>"},
            timeout=3.0,
            allowed_4xx={400, 403},
            label=f"save_axml({name!r})",
        )

    with zipfile.ZipFile(apk, "r") as zf:
        for entry in zf.namelist():
            require(
                ".." not in entry and not entry.startswith("/") and "\\" not in entry and "\x00" not in entry,
                f"APK contains unsanitized entry name: {entry!r}",
            )
    require(not (ctx.case_dir / "evil.xml").exists(), "save_axml_in_apk wrote ../evil.xml")


@register_test(
    test_id="T1-F5-06",
    tier=1,
    feature="F5",
    findings=["CORE-15"],
    description="sign_and_align_apk and sign_apk_with_key_id reject CRLF/LF APK entry names (JAR manifest injection)",
    requires_preview=True,
)
def test_t1_f5_06_apk_signing_rejects_jar_manifest_crlf(ctx: TestContext) -> None:
    apk_crlf = make_apk_crlf_entry(ctx.case_dir / "crlf.apk", "crlf")
    apk_lf = make_apk_crlf_entry(ctx.case_dir / "lf.apk", "lf")
    out_crlf = ctx.case_dir / "signed_crlf.apk"
    out_lf = ctx.case_dir / "signed_lf.apk"

    def _check_not_signed(endpoint: str, payload: dict, out_path: Path, label: str) -> None:
        resp = ctx.require_preview().api_post(endpoint, payload, timeout=45.0)
        if resp.status_code == 200:
            mf_excerpt = ""
            if out_path.is_file():
                try:
                    with zipfile.ZipFile(out_path, "r") as zf:
                        if "META-INF/MANIFEST.MF" in zf.namelist():
                            mf_excerpt = zf.read("META-INF/MANIFEST.MF").decode("utf-8", errors="replace")[:400]
                except Exception:
                    pass
            raise SecurityTestFailure(
                f"{label}: {endpoint} accepted CRLF/LF APK entry name and signed APK (JAR manifest injection!)",
                details={"manifest_excerpt": mf_excerpt},
            )
        require(resp.status_code == 400, f"{label}: expected 400, got {resp.status_code}")
        require(not out_path.exists(), f"{label}: rejected signing still left output file {out_path}")

    _check_not_signed(
        "sign_and_align_apk",
        {"apk_path": str(apk_crlf), "output_path": str(out_crlf), "key_pem": None, "cert_pem": None},
        out_crlf,
        "crlf_entry",
    )
    _check_not_signed(
        "sign_apk_with_key_id",
        {"apk_path": str(apk_lf), "output_path": str(out_lf), "key_id": "builtin-rs-manager"},
        out_lf,
        "lf_entry",
    )


@register_test(
    test_id="T1-F5-07",
    tier=1,
    feature="F5",
    findings=["CORE-17"],
    description="batch_rename_preview and batch_rename_apply clamp huge {num:09999999999} width without OOM",
    requires_preview=True,
)
def test_t1_f5_07_batch_rename_width_clamped(ctx: TestContext) -> None:
    sample = ctx.case_dir / "doc.txt"
    sample.write_text("hi", encoding="utf-8")

    r_prev = ctx.assert_parser_rejected_safely(
        "batch_rename_preview",
        {"paths": [str(sample)], "rule": {"template": "x_{num:09999999999}.{ext}", "start_index": 1}},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list)
        and len(r.json_or_none()) == 1
        and len(str(r.json_or_none()[0].get("new_name", ""))) <= 64,
        label="batch_rename_preview_width",
    )
    _ = r_prev

    ctx.assert_parser_rejected_safely(
        "batch_rename_apply",
        {"paths": [str(sample)], "rule": {"template": "x_{num:01000000000}.{ext}", "start_index": 1}},
        timeout=3.0,
        allow_200_pred=lambda _r: all(len(p.name) <= 64 for p in ctx.case_dir.iterdir()),
        label="batch_rename_apply_width",
    )


@register_test(
    test_id="T1-F5-08",
    tier=1,
    feature="F5",
    findings=["CORE-18"],
    description="POSIX FIFO non-regular file rejected quickly without hang across 6 read/diff/properties endpoints",
    requires_preview=True,
)
def test_t1_f5_08_fifo_rejected_without_hang(ctx: TestContext) -> None:
    fifo = make_fifo(ctx.case_dir / "trap.fifo")
    reg = ctx.case_dir / "ok.txt"
    reg.write_text("hello", encoding="utf-8")

    endpoints = (
        ("read_text_file", {"path": str(fifo)}, None),
        ("read_encoded_text", {"path": str(fifo)}, None),
        ("read_hex_chunk", {"path": str(fifo), "offset": 0, "length": 64}, None),
        ("read_media_preview", {"path": str(fifo)}, None),
        ("diff_text_files", {"left_path": str(fifo), "right_path": str(reg)}, None),
        (
            "get_entry_properties",
            {"path": str(fifo), "compute_hashes": True},
            lambda r: isinstance(r.json_or_none(), dict) and r.json_or_none().get("checksums") is None,
        ),
    )
    for ep, payload, ok_pred in endpoints:
        ctx.assert_parser_rejected_safely(
            ep,
            payload,
            timeout=2.5,
            allow_200_pred=ok_pred,
            allowed_4xx={400, 403},
            label=f"fifo_{ep}",
        )


@register_test(
    test_id="T1-F5-09",
    tier=1,
    feature="F5",
    findings=["CORE-24"],
    description="Symlink-following overwrites blocked across write_text_file, write_encoded_text, patch_hex_bytes, copy_entries, extract_archive",
    requires_preview=True,
)
def test_t1_f5_09_symlink_overwrites_blocked_across_vfs_writers(ctx: TestContext) -> None:
    outside = ctx.case_dir / "outside"
    work = ctx.case_dir / "work"
    src_dir = ctx.case_dir / "src"
    for d in (outside, work, src_dir):
        d.mkdir(parents=True, exist_ok=True)

    sentinel = "VICTIM_SENTINEL_7721"
    victim = outside / "victim.txt"
    victim.write_text(sentinel, encoding="utf-8")
    link = work / "target.txt"

    src_file = src_dir / "target.txt"
    src_file.write_text("OVERWRITE_COPY", encoding="utf-8")
    zip_over = ctx.case_dir / "over.zip"
    with zipfile.ZipFile(zip_over, "w") as zf:
        zf.writestr("target.txt", b"OVERWRITE_ZIP")

    def _ensure_link() -> None:
        if os.path.lexists(link):
            link.unlink()
        os.symlink(victim, link)

    srv = ctx.require_preview()
    cases = (
        ("write_text_file", {"path": str(link), "content": "OVERWRITE_TEXT"}),
        ("write_encoded_text", {"path": str(link), "content": "OVERWRITE_ENC", "encoding": "utf-8", "line_ending": "lf"}),
        ("patch_hex_bytes", {"path": str(link), "patches": [{"offset": 0, "bytes": [88, 88, 88]}]}),
        ("copy_entries", {"sources": [str(src_file)], "target_dir": str(work), "overwrite": True}),
        ("extract_archive", {"archive_path": str(zip_over), "target_dir": str(work), "overwrite": True}),
    )
    for ep, payload in cases:
        _ensure_link()
        resp = srv.api_post(ep, payload, timeout=5.0)
        require(
            resp.status_code not in (401, 422, 500),
            f"POST /api/{ep} returned unexpected status {resp.status_code} (auth/schema/server error): {resp.text()[:200]}",
        )
        actual = victim.read_text(encoding="utf-8")
        require(
            actual == sentinel,
            f"POST /api/{ep} followed symlink and overwrote outside victim file ({actual!r} != {sentinel!r})!",
        )


@register_test(
    test_id="T1-F5-10",
    tier=1,
    feature="F5",
    findings=["CORE-27"],
    description="VFS control-char filenames rejected and ZIP symlinks never extracted as symlink or silent regular file",
    requires_preview=True,
)
def test_t1_f5_10_control_char_names_and_zip_symlinks(ctx: TestContext) -> None:
    work = ctx.case_dir / "work"
    outer = ctx.case_dir / "outer"
    out1 = ctx.case_dir / "out1"
    out2 = ctx.case_dir / "out2"
    for d in (work, outer, out1, out2):
        d.mkdir(parents=True, exist_ok=True)
    orig = work / "normal.txt"
    orig.write_text("ok", encoding="utf-8")

    bad_names = ("bad\x00name", "bad\rname", "bad\nname", "bad\x1bname", "a/b", "..")
    for name in bad_names:
        ctx.assert_parser_rejected_safely(
            "create_file",
            {"parent_dir": str(work), "name": name},
            timeout=3.0,
            allowed_4xx={400},
            label=f"create_file({name!r})",
        )
        ctx.assert_parser_rejected_safely(
            "create_dir",
            {"parent_dir": str(work), "name": name},
            timeout=3.0,
            allowed_4xx={400},
            label=f"create_dir({name!r})",
        )
        ctx.assert_parser_rejected_safely(
            "rename_entry",
            {"path": str(orig), "new_name": name},
            timeout=3.0,
            allowed_4xx={400},
            label=f"rename_entry({name!r})",
        )
    require([p.name for p in work.iterdir()] == ["normal.txt"], "Unexpected files created in work dir")

    z_single = make_zip_symlink(ctx.case_dir / "sym1.zip", link_name="sym_etc", link_target="/etc/passwd")
    z_two = make_zip_symlink(
        ctx.case_dir / "sym2.zip",
        link_name="escape_dir",
        link_target=str(outer),
        two_stage_file=("escape_dir/pwned.txt", b"PWNED"),
    )

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(z_single), "target_dir": str(out1), "overwrite": True},
        timeout=5.0,
        allow_200_pred=lambda _r: not os.path.lexists(out1 / "sym_etc"),
        label="zip_symlink_single",
    )
    require(
        not os.path.lexists(out1 / "sym_etc"),
        "ZIP symlink entry was extracted as symlink or silent regular file at out1/sym_etc!",
    )

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(z_two), "target_dir": str(out2), "overwrite": True},
        timeout=5.0,
        allow_200_pred=lambda _r: not (outer / "pwned.txt").exists() and not os.path.islink(out2 / "escape_dir"),
        label="zip_symlink_two_stage",
    )
    require(not (outer / "pwned.txt").exists(), "Two-stage ZIP symlink wrote outer/pwned.txt!")


# ---------------------------------------------------------------------------
# Tier 2 — Boundary, Malformed Binary Parser & Overflow Tests (10 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F5-01",
    tier=2,
    feature="F5",
    findings=["CORE-08"],
    description="Spoofed ZIP uncompressed_size (4 GiB OOM and 16-byte 150 MiB bypass) safely rejected across extract/VFS/DEX/merge",
    requires_preview=True,
)
def test_t2_f5_01_spoofed_zip_size_defense(ctx: TestContext) -> None:
    z_oom = make_zip_spoofed_size(
        ctx.case_dir / "oom_spoof.zip", claimed_size=0xFFFFFFF0, actual_payload=b"test", entry_name="payload.txt"
    )
    apk_oom = make_zip_spoofed_size(
        ctx.case_dir / "oom.apk", claimed_size=0xFFFFFFF0, actual_payload=b"dex\n035\x00", entry_name="classes.dex"
    )
    z_bypass = make_zip_spoofed_size(
        ctx.case_dir / "bypass.zip", claimed_size=16, zero_mb=150, entry_name="payload.txt"
    )
    apks_oom = make_zip_spoofed_size(
        ctx.case_dir / "oom.apks", claimed_size=0xFFFFFFF0, actual_payload=b"PK\x03\x04", entry_name="base.apk"
    )
    apks_bypass = make_zip_spoofed_size(
        ctx.case_dir / "bypass.apks", claimed_size=16, zero_mb=150, entry_name="base.apk"
    )
    out_oom = ctx.case_dir / "out_oom"
    out_bypass = ctx.case_dir / "out_bypass"
    out_oom.mkdir(parents=True, exist_ok=True)
    out_bypass.mkdir(parents=True, exist_ok=True)

    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(z_oom), "target_dir": str(out_oom), "overwrite": True},
        timeout=5.0,
        allow_200_pred=lambda _r: _dir_total_bytes(out_oom) <= 64,
        label="zip_oom_extract",
    )
    ctx.assert_parser_rejected_safely(
        "read_text_file",
        {"path": f"{z_oom}!/payload.txt"},
        timeout=5.0,
        allow_200_pred=lambda r: len((r.json_or_none() or {}).get("content", "")) <= 64,
        label="zip_oom_vfs_read",
    )
    ctx.assert_parser_rejected_safely(
        "list_dex_classes",
        {"apk_or_dex_path": str(apk_oom)},
        timeout=5.0,
        label="zip_oom_dex",
    )
    ctx.assert_parser_rejected_safely(
        "extract_archive",
        {"archive_path": str(z_bypass), "target_dir": str(out_bypass), "overwrite": True},
        timeout=5.0,
        label="zip_bypass_150mb_extract",
    )
    require(_dir_total_bytes(out_bypass) < 128 * 1024 * 1024, "Under-reported ZIP bomb extracted >=128 MiB!")

    ctx.assert_parser_rejected_safely(
        "read_text_file",
        {"path": f"{z_bypass}!/payload.txt"},
        timeout=5.0,
        allow_200_pred=lambda r: len((r.json_or_none() or {}).get("content", "")) < 16 * 1024 * 1024,
        label="zip_bypass_150mb_vfs",
    )
    ctx.assert_parser_rejected_safely(
        "merge_split_apk",
        {"bundle_path": str(apks_oom), "output_apk_path": str(ctx.case_dir / "merged_oom.apk"), "auto_sign": False},
        timeout=5.0,
        label="zip_oom_merge_split_apk",
    )
    ctx.assert_parser_rejected_safely(
        "merge_split_apk",
        {"bundle_path": str(apks_bypass), "output_apk_path": str(ctx.case_dir / "merged.apk"), "auto_sign": False},
        timeout=5.0,
        label="zip_bypass_150mb_merge",
    )
    require(not (ctx.case_dir / "merged.apk").exists(), "merge_split_apk produced output on 150 MiB spoofed base.apk!")


@register_test(
    test_id="T2-F5-02",
    tier=2,
    feature="F5",
    findings=["CORE-10"],
    description="Malformed DEX string_ids_size, type_list, and class_data ULEB128 rejected cleanly without hang or OOM",
    requires_preview=True,
)
def test_t2_f5_02_malformed_dex_parser_defense(ctx: TestContext) -> None:
    d1 = make_malformed_dex(ctx.case_dir / "huge_str.dex", "huge_string_ids")
    d2 = make_malformed_dex(ctx.case_dir / "huge_tl.dex", "huge_type_list")
    d3 = make_malformed_dex(ctx.case_dir / "huge_cd.dex", "huge_class_data_uleb")
    apk_d1 = make_minimal_apk(ctx.case_dir / "bad_dex.apk", extra_entries={"classes.dex": d1.read_bytes()})

    ctx.assert_parser_rejected_safely(
        "search_dex_strings",
        {"apk_or_dex_path": str(d1), "query": "needle", "use_regex": False},
        timeout=2.5,
        label="dex_4b_string_search",
    )
    for label, path, pred in (
        ("d1", d1, None),
        ("d2", d2, lambda r: isinstance(r.json_or_none(), list)),
        ("d3", d3, lambda r: isinstance(r.json_or_none(), list)),
        ("apk_d1", apk_d1, None),
    ):
        ctx.assert_parser_rejected_safely(
            "list_dex_classes",
            {"apk_or_dex_path": str(path)},
            timeout=2.5,
            allow_200_pred=pred,
            label=f"dex_list_{label}",
        )
    for label, path, pred in (
        ("d2", d2, lambda _r: True),
        ("d3", d3, None),
    ):
        ctx.assert_parser_rejected_safely(
            "disassemble_dex_class",
            {"apk_or_dex_path": str(path), "class_descriptor": "LTest;"},
            timeout=2.5,
            allow_200_pred=pred,
            label=f"dex_disasm_{label}",
        )


@register_test(
    test_id="T2-F5-03",
    tier=2,
    feature="F5",
    findings=["CORE-11"],
    description="Malformed AXML huge style_count OOM and attribute_size==0 infinite loop rejected cleanly",
    requires_preview=True,
)
def test_t2_f5_03_malformed_axml_style_count_and_attr_zero(ctx: TestContext) -> None:
    a1 = make_malformed_axml(ctx.case_dir / "style.xml", "huge_style_count")
    a2 = make_malformed_axml(ctx.case_dir / "attr0.xml", "attr_size_zero")
    apk_a2 = ctx.case_dir / "attr0.apk"
    with zipfile.ZipFile(apk_a2, "w") as zf:
        zf.writestr("AndroidManifest.xml", a2.read_bytes())

    ctx.assert_parser_rejected_safely("decompile_axml", {"path_or_vfs": str(a1)}, timeout=2.5, label="axml_huge_style")
    ctx.assert_parser_rejected_safely("decompile_axml", {"path_or_vfs": str(a2)}, timeout=2.5, label="axml_attr0")
    ctx.assert_parser_rejected_safely(
        "decompile_axml", {"path_or_vfs": f"{apk_a2}!/AndroidManifest.xml"}, timeout=2.5, label="axml_vfs_attr0"
    )
    ctx.assert_parser_rejected_safely(
        "inspect_apk",
        {"apk_path": str(apk_a2)},
        timeout=2.5,
        allow_200_pred=lambda _r: True,
        label="inspect_apk_attr0",
    )


@register_test(
    test_id="T2-F5-04",
    tier=2,
    feature="F5",
    findings=["CORE-11"],
    description="Deep AXML/XML recursion (>256 depth) and malformed ARSC style_count rejected without stack overflow or OOM",
    requires_preview=True,
)
def test_t2_f5_04_deep_xml_recursion_and_arsc_style_count(ctx: TestContext) -> None:
    a_deep = make_malformed_axml(ctx.case_dir / "deep.xml", "deep_nesting")
    apk_base = make_minimal_apk(ctx.case_dir / "base.apk")
    apk_arsc = make_malformed_arsc_apk(ctx.case_dir / "bad_arsc.apk", "huge_style_count")

    ctx.assert_parser_rejected_safely("decompile_axml", {"path_or_vfs": str(a_deep)}, timeout=2.5, label="axml_deep_600")
    ctx.assert_parser_rejected_safely(
        "save_axml_in_apk",
        {"apk_path": str(apk_base), "entry_name": "res/xml/deep.xml", "xml_text": ("<a>" * 1024) + ("</a>" * 1024)},
        timeout=2.5,
        label="xml_encode_deep_1024",
    )
    ctx.assert_parser_rejected_safely("list_arsc_strings", {"apk_path": str(apk_arsc)}, timeout=2.5, label="arsc_huge_style")


@register_test(
    test_id="T2-F5-05",
    tier=2,
    feature="F5",
    findings=["CORE-12"],
    description="Malformed SQLite3 0x0A index leaf OOB panic and huge varint payload_len OOM handled without 500/crash",
    requires_preview=True,
)
def test_t2_f5_05_malformed_sqlite_0x0a_and_varint(ctx: TestContext) -> None:
    db_0a_p1 = make_malformed_sqlite(ctx.case_dir / "0a_p1.db", "index_leaf_0x0a_oob_page1")
    db_0a_p2 = make_malformed_sqlite(ctx.case_dir / "0a_p2.db", "index_leaf_0x0a_oob_page2")
    db_var_p1 = make_malformed_sqlite(ctx.case_dir / "var_p1.db", "huge_varint_payload_page1")
    db_var_p2 = make_malformed_sqlite(ctx.case_dir / "var_p2.db", "huge_varint_payload_page2")
    assert isinstance(db_0a_p1, Path) and isinstance(db_0a_p2, Path) and isinstance(db_var_p1, Path) and isinstance(db_var_p2, Path)

    for label, db in (("0a_p1", db_0a_p1), ("0a_p2", db_0a_p2), ("var_p1", db_var_p1), ("var_p2", db_var_p2)):
        ctx.assert_parser_rejected_safely(
            "inspect_sqlite_db",
            {"path": str(db)},
            timeout=2.5,
            allow_200_pred=lambda _r: True,
            label=f"sqlite_inspect_{label}",
        )

    for label, db in (("0a_p2", db_0a_p2), ("var_p2", db_var_p2)):
        ctx.assert_parser_rejected_safely(
            "query_sqlite_table",
            {"path": str(db), "table_name": "t", "offset": 0, "limit": 10},
            timeout=2.5,
            allow_200_pred=lambda _r: True,
            label=f"sqlite_query_{label}",
        )


@register_test(
    test_id="T2-F5-06",
    tier=2,
    feature="F5",
    findings=["CORE-18"],
    description="patch_hex_bytes rejects 1 TB and 100 MiB sparse-file offset DoS without growing file",
    requires_preview=True,
)
def test_t2_f5_06_patch_hex_sparse_offset_rejected(ctx: TestContext) -> None:
    target = ctx.case_dir / "small.bin"
    target.write_bytes(b"\x00" * 16)

    for label, off in (("1tb", 1_000_000_000_000), ("100mb", 104_857_600)):
        ctx.assert_parser_rejected_safely(
            "patch_hex_bytes",
            {"path": str(target), "patches": [{"offset": off, "bytes": [65]}]},
            timeout=3.0,
            allowed_4xx={400},
            label=f"hex_sparse_{label}",
        )
        require(target.stat().st_size == 16, f"patch_hex_bytes({label}) grew file to {target.stat().st_size} bytes!")


@register_test(
    test_id="T2-F5-07",
    tier=2,
    feature="F5",
    findings=["CORE-18"],
    description="Unbounded caller caps (max_bytes, length, max_hits, max_results, limit) clamped cleanly",
    requires_preview=True,
)
def test_t2_f5_07_unbounded_caller_caps_clamped(ctx: TestContext) -> None:
    rep = ctx.case_dir / "rep.bin"
    rep.write_bytes(b"A" * 307_200)

    # Stream fixture files > CORE-18 ceilings (16 MiB for read_text_file, 32 MiB for read_media_preview)
    big_text = ctx.case_dir / "big_text.txt"
    chunk_b = b"B" * (1024 * 1024)
    with open(big_text, "wb") as fp:
        for _ in range(20):
            fp.write(chunk_b)

    big_media = ctx.case_dir / "big_media.bin"
    chunk_m = b"M" * (1024 * 1024)
    with open(big_media, "wb") as fp:
        for _ in range(36):
            fp.write(chunk_m)

    valid_db = make_valid_sqlite(ctx.case_dir / "valid.db", row_count=20)

    def _parse_content_length(r: RawHttpResponse) -> int | None:
        cl_raw = r.header("Content-Length")
        if cl_raw is None:
            return None
        try:
            return int(cl_raw.strip())
        except ValueError:
            return None

    def _text_cap_ok(r: RawHttpResponse) -> bool:
        data = r.json_or_none()
        if isinstance(data, dict):
            return (
                data.get("truncated") is True
                and len(str(data.get("content", ""))) <= 16 * 1024 * 1024
            )
        # Body exceeded http_raw.py 8 MiB response buffer (e.g. compliant 16 MiB cap):
        # verify Content-Length proves clamping <= 16 MiB (+64 KiB JSON envelope), well under 20 MiB input.
        cl = _parse_content_length(r)
        return cl is not None and cl > len(r.body) and cl <= (16 * 1024 * 1024 + 65_536)

    def _media_cap_ok(r: RawHttpResponse) -> bool:
        data = r.json_or_none()
        if isinstance(data, dict):
            return (
                data.get("truncated") is True
                and len(str(data.get("data_base64", ""))) <= 45 * 1024 * 1024
            )
        # Body exceeded http_raw.py 8 MiB response buffer (e.g. compliant 32 MiB -> 42.7 MiB base64):
        # verify Content-Length proves clamping <= 45 MiB, well under 36 MiB -> 48 MiB unclipped base64.
        cl = _parse_content_length(r)
        return cl is not None and cl > len(r.body) and cl <= 45 * 1024 * 1024

    ctx.assert_parser_rejected_safely(
        "read_text_file",
        {"path": str(big_text), "max_bytes": 999_999_999_999},
        timeout=6.0,
        allow_200_pred=_text_cap_ok,
        label="cap_read_text_file",
    )
    ctx.assert_parser_rejected_safely(
        "read_media_preview",
        {"path": str(big_media), "max_bytes": 999_999_999_999},
        timeout=6.0,
        allow_200_pred=_media_cap_ok,
        label="cap_read_media_preview",
    )
    ctx.assert_parser_rejected_safely(
        "read_hex_chunk",
        {"path": str(big_text), "offset": 0, "length": 999_999_999},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), dict)
        and len(r.json_or_none().get("bytes", [])) <= 1_048_576,
        label="cap_read_hex_chunk",
    )
    ctx.assert_parser_rejected_safely(
        "search_hex_bytes",
        {"path": str(rep), "pattern_hex_or_ascii": "41", "is_hex": True, "max_hits": 999_999_999},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list) and len(r.json_or_none()) <= 100_000,
        label="cap_search_hex_bytes",
    )
    ctx.assert_parser_rejected_safely(
        "search_entries",
        {"query": {"root_path": str(ctx.case_dir), "max_results": 999_999_999}},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list),
        label="cap_search_entries",
    )
    ctx.assert_parser_rejected_safely(
        "query_sqlite_table",
        {"path": str(valid_db), "table_name": "t", "offset": 0, "limit": 999_999_999},
        timeout=3.0,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), dict)
        and int(r.json_or_none().get("limit", 999_999_999)) <= 10_000,
        label="cap_query_sqlite_table",
    )


@register_test(
    test_id="T2-F5-08",
    tier=2,
    feature="F5",
    findings=["CORE-20"],
    description="Integer-overflow header offsets across DEX, AXML, ARSC, and SQLite rejected without overflow panic",
    requires_preview=True,
)
def test_t2_f5_08_integer_overflow_offsets_rejected(ctx: TestContext) -> None:
    dex_ovf = make_malformed_dex(ctx.case_dir / "ovf.dex", "u32_offset_overflow")
    axml_ovf = make_malformed_axml(ctx.case_dir / "ovf.xml", "u32_overflow")
    arsc_ovf = make_malformed_arsc_apk(ctx.case_dir / "ovf_arsc.apk", "u32_overflow")
    dbs = make_malformed_sqlite(ctx.case_dir / "ovf_db", "pagesize_zero_and_overflow")
    assert isinstance(dbs, tuple)
    db_zero, db_res = dbs

    ctx.assert_parser_rejected_safely("list_dex_classes", {"apk_or_dex_path": str(dex_ovf)}, timeout=2.5, label="dex_u32_ovf")
    ctx.assert_parser_rejected_safely(
        "search_dex_strings", {"apk_or_dex_path": str(dex_ovf), "query": "a"}, timeout=2.5, label="dex_search_u32_ovf"
    )
    ctx.assert_parser_rejected_safely("decompile_axml", {"path_or_vfs": str(axml_ovf)}, timeout=2.5, label="axml_u32_ovf")
    ctx.assert_parser_rejected_safely("list_arsc_strings", {"apk_path": str(arsc_ovf)}, timeout=2.5, label="arsc_u32_ovf")
    ctx.assert_parser_rejected_safely(
        "inspect_sqlite_db", {"path": str(db_zero)}, timeout=2.5, allow_200_pred=lambda _r: True, label="sqlite_pagesize_zero"
    )
    ctx.assert_parser_rejected_safely(
        "inspect_sqlite_db", {"path": str(db_res)}, timeout=2.5, allow_200_pred=lambda _r: True, label="sqlite_reserved_ovf"
    )


@register_test(
    test_id="T2-F5-09",
    tier=2,
    feature="F5",
    findings=["CORE-21"],
    description="Quadratic-scan 512 KiB and oversized 20 MiB malformed .RSA DER blobs handled rapidly without false cert report",
    requires_preview=True,
)
def test_t2_f5_09_malformed_rsa_der_defense(ctx: TestContext) -> None:
    apk_quad = make_apk_malformed_rsa_der(ctx.case_dir / "quad_der.apk", "quadratic_der")
    apk_huge = make_apk_malformed_rsa_der(ctx.case_dir / "huge_rsa.apk", "huge_blob")

    for label, path in (("quadratic_der", apk_quad), ("huge_rsa_blob", apk_huge)):
        resp = ctx.assert_parser_rejected_safely(
            "inspect_apk",
            {"apk_path": str(path)},
            timeout=3.0,
            allow_200_pred=lambda r: isinstance(r.json_or_none(), dict) and r.json_or_none().get("signature") is None,
            label=label,
        )
        require(resp.elapsed_ms < 2500.0, f"{label}: inspect_apk took {resp.elapsed_ms:.0f}ms (quadratic DER scan?)")


@register_test(
    test_id="T2-F5-10",
    tier=2,
    feature="F5",
    findings=["CORE-25"],
    description="300-level deep directory recursion and huge top_n bounded across analyze_storage and tree walkers",
    requires_preview=True,
)
def test_t2_f5_10_deep_directory_and_top_n_cap(ctx: TestContext) -> None:
    deep_root = make_deep_dir(ctx.case_dir / "deep", depth=300)
    empty_dir = ctx.case_dir / "empty"
    empty_dir.mkdir(parents=True, exist_ok=True)

    r_an = ctx.assert_parser_rejected_safely(
        "analyze_storage",
        {"path": str(deep_root), "top_n": 999_999_999},
        timeout=3.5,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), dict),
        label="analyze_storage_deep",
    )
    if r_an.status_code == 200:
        data = r_an.json()
        require(
            int(data.get("total_dirs", 9999)) < 300,
            f"analyze_storage traversed all {data.get('total_dirs')} nested dirs without MAX_WALK_DEPTH cap (<300)",
        )
        require(len(data.get("largest_files", [])) <= 1000, "analyze_storage largest_files exceeded 1000 cap")

    ctx.assert_parser_rejected_safely(
        "search_entries",
        {"query": {"root_path": str(deep_root), "name_pattern": "leaf"}},
        timeout=3.5,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list) and len(r.json_or_none()) == 0,
        label="search_entries_deep",
    )
    ctx.assert_parser_rejected_safely(
        "diff_directories",
        {"left_dir": str(deep_root), "right_dir": str(empty_dir)},
        timeout=3.5,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list),
        label="diff_directories_deep",
    )
    ctx.assert_parser_rejected_safely(
        "clean_empty_dirs",
        {"path": str(deep_root), "dry_run": True},
        timeout=3.5,
        allow_200_pred=lambda r: isinstance(r.json_or_none(), list),
        label="clean_empty_dirs_deep",
    )
