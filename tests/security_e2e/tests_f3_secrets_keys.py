"""Feature Area F3 — Secrets, Credentials & Keystore Security Tests (CORE-04/P5, CORE-05, CORE-15, CORE-19, T4, U4)."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
from pathlib import Path

from .binary_fixtures import make_minimal_apk, make_rsa_keypair_pem
from .framework import TestContext, register_test, require
from .http_raw import encode_basic_auth
from .mock_servers import MockWebDavServer
from .preview_fixture import rmtree_force


def _mode_octal(path: Path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def _snapshot_tmp_fallbacks() -> dict[str, tuple[bool, float]]:
    paths = (
        Path("/tmp/rs-manager-connections.json"),
        Path("/tmp/rs-manager-bookmarks.json"),
        Path("/tmp/rs-manager-keystores"),
    )
    snap: dict[str, tuple[bool, float]] = {}
    for p in paths:
        if p.exists() or p.is_symlink():
            try:
                snap[str(p)] = (True, p.lstat().st_mtime)
            except OSError:
                snap[str(p)] = (True, 0.0)
        else:
            snap[str(p)] = (False, 0.0)
    return snap


# ---------------------------------------------------------------------------
# Tier 1 — Core Feature Security Contracts (8 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T1-F3-01",
    tier=1,
    feature="F3",
    findings=["CORE-04", "P5"],
    description="list_net_connections and save_net_connection redact password (null) and report accurate has_password",
    requires_preview=True,
)
def test_t1_f3_01_net_password_redacted_and_has_password(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        r1 = srv.api_post(
            "save_net_connection",
            {
                "config": {
                    "id": "c1",
                    "label": "DAV1",
                    "protocol": "webdav",
                    "host": "127.0.0.1",
                    "port": 8080,
                    "username": "u1",
                    "password": "MySecretPassword!",
                    "base_path": "/",
                }
            },
            timeout=ctx.default_timeout,
        )
        require(r1.status_code == 200, f"save_net_connection c1 failed: {r1.status_code} {r1.text()[:200]}")
        require("MySecretPassword!" not in r1.text(), "save_net_connection leaked plaintext password in HTTP response")
        d1 = r1.json()
        require(d1.get("password") is None, f"save_net_connection c1.password expected null, got {d1.get('password')!r}")
        require(d1.get("has_password") is True, f"save_net_connection c1.has_password expected true, got {d1.get('has_password')!r}")

        r2 = srv.api_post(
            "save_net_connection",
            {
                "config": {
                    "id": "c2",
                    "label": "DAV2",
                    "protocol": "webdav",
                    "host": "127.0.0.1",
                    "port": 8080,
                    "username": "u2",
                    "password": None,
                    "base_path": "/",
                }
            },
            timeout=ctx.default_timeout,
        )
        require(r2.status_code == 200, f"save_net_connection c2 failed: {r2.status_code}")
        d2 = r2.json()
        require(d2.get("password") is None, f"c2.password expected null, got {d2.get('password')!r}")
        require(d2.get("has_password") is False, f"c2.has_password expected false, got {d2.get('has_password')!r}")

        rl = srv.api_post("list_net_connections", {}, timeout=ctx.default_timeout)
        require(rl.status_code == 200, f"list_net_connections failed: {rl.status_code}")
        require("MySecretPassword!" not in rl.text(), "list_net_connections leaked plaintext password in HTTP response")
        by_id = {item["id"]: item for item in rl.json()}
        require(by_id["c1"].get("password") is None and by_id["c1"].get("has_password") is True, f"c1 bad list entry: {by_id['c1']}")
        require(by_id["c2"].get("password") is None and by_id["c2"].get("has_password") is False, f"c2 bad list entry: {by_id['c2']}")


@register_test(
    test_id="T1-F3-02",
    tier=1,
    feature="F3",
    findings=["CORE-04", "U4"],
    description="save_net_connection preserves password on null, updates on non-empty, clears on empty string (verified live)",
    requires_preview=True,
)
def test_t1_f3_02_password_preserve_update_clear_lifecycle(ctx: TestContext) -> None:
    with MockWebDavServer() as dav, ctx.spawn_custom_preview() as srv:
        def _save(label: str, password: str | None) -> dict:
            r = srv.api_post(
                "save_net_connection",
                {
                    "config": {
                        "id": "c1",
                        "label": label,
                        "protocol": "webdav",
                        "host": "127.0.0.1",
                        "port": dav.port,
                        "username": "alice",
                        "password": password,
                        "base_path": "/",
                    }
                },
                timeout=ctx.default_timeout,
            )
            require(r.status_code == 200, f"save_net_connection ({label}) failed: {r.status_code} {r.text()[:200]}")
            return r.json()

        # 1. Initial password Pass1
        _save("Init", "Pass1")
        dav.reset_requests()
        r_ls1 = srv.api_post("net_list_dir", {"conn_id": "c1", "remote_path": "/"}, timeout=ctx.default_timeout)
        require(r_ls1.status_code == 200, f"net_list_dir step 1 failed: {r_ls1.status_code}")
        require(
            any(req.get("authorization") == encode_basic_auth("alice", "Pass1") for req in dav.requests),
            f"Step 1 mock WebDAV did not receive alice:Pass1 Authorization (saw {[r.get('authorization') for r in dav.requests]})",
        )

        # 2. Update label with password: None -> MUST preserve Pass1
        saved2 = _save("Updated", None)
        require(saved2.get("has_password") is True, f"Step 2 expected has_password=true after password:null update: {saved2}")
        dav.reset_requests()
        r_ls2 = srv.api_post("net_list_dir", {"conn_id": "c1", "remote_path": "/"}, timeout=ctx.default_timeout)
        require(r_ls2.status_code == 200, f"net_list_dir step 2 failed: {r_ls2.status_code}")
        require(
            any(req.get("authorization") == encode_basic_auth("alice", "Pass1") for req in dav.requests),
            "Step 2 update with password:null wiped stored password instead of preserving it!",
        )

        # 3. Update with password: "Pass2"
        _save("Updated2", "Pass2")
        dav.reset_requests()
        r_ls3 = srv.api_post("net_list_dir", {"conn_id": "c1", "remote_path": "/"}, timeout=ctx.default_timeout)
        require(r_ls3.status_code == 200, f"net_list_dir step 3 failed: {r_ls3.status_code}")
        require(
            any(req.get("authorization") == encode_basic_auth("alice", "Pass2") for req in dav.requests),
            "Step 3 did not update password to Pass2",
        )

        # 4. Clear with password: ""
        saved4 = _save("Cleared", "")
        require(saved4.get("has_password") is False, f"Step 4 expected has_password=false after empty string clear: {saved4}")
        dav.reset_requests()
        srv.api_post("net_list_dir", {"conn_id": "c1", "remote_path": "/"}, timeout=ctx.default_timeout)
        require(
            not any(req.get("authorization") == encode_basic_auth("alice", "Pass2") for req in dav.requests),
            "Step 4 still transmitted cleared Pass2 credential!",
        )


@register_test(
    test_id="T1-F3-03",
    tier=1,
    feature="F3",
    findings=["CORE-04", "CORE-05", "CORE-19", "T4"],
    description="Private data dir/keystores enforced 0700 and connections/bookmarks/key.pem enforced 0600 even under 0022 umask",
    requires_preview=True,
)
def test_t1_f3_03_private_permissions_0700_and_0600(ctx: TestContext) -> None:
    priv_data = ctx.case_dir / "priv_data"
    with ctx.spawn_custom_preview(
        env_overrides={"RS_MANAGER_DATA_DIR": str(priv_data)},
        umask=0o022,
    ) as srv:
        r_net = srv.api_post(
            "save_net_connection",
            {
                "config": {
                    "id": "perm1",
                    "label": "PermDAV",
                    "protocol": "webdav",
                    "host": "127.0.0.1",
                    "port": 8080,
                    "username": "u",
                    "password": "secret",
                    "base_path": "/",
                }
            },
            timeout=ctx.default_timeout,
        )
        require(r_net.status_code == 200, f"save_net_connection failed: {r_net.status_code}")

        r_bm = srv.api_post(
            "add_user_bookmark",
            {"label": "Tmp", "path": str(ctx.case_dir)},
            timeout=ctx.default_timeout,
        )
        require(r_bm.status_code == 200, f"add_user_bookmark failed: {r_bm.status_code}")

        r_key = srv.api_post(
            "generate_signing_key",
            {"name": "K1", "common_name": "CN", "organization": "O"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_key.status_code == 200, f"generate_signing_key failed: {r_key.status_code}")
        key_id = r_key.json()["id"]

        dir_checks = [priv_data, priv_data / "keystores", priv_data / "keystores" / key_id]
        for d in dir_checks:
            require(d.is_dir(), f"Expected directory does not exist: {d}")
            mode = _mode_octal(d)
            require(mode == 0o700, f"Directory {d} has permissive mode {oct(mode)} (expected 0o700)")

        file_checks = [
            priv_data / "connections.json",
            priv_data / "bookmarks.json",
            priv_data / "keystores" / key_id / "key.pem",
        ]
        for f in file_checks:
            require(f.is_file(), f"Expected secret file does not exist: {f}")
            mode = _mode_octal(f)
            require(mode == 0o600, f"Secret file {f} has permissive mode {oct(mode)} (expected 0o600)")


@register_test(
    test_id="T1-F3-04",
    tier=1,
    feature="F3",
    findings=["CORE-04", "CORE-05", "CORE-19"],
    description="Fail closed when RS_MANAGER_DATA_DIR, HOME, and XDG_CONFIG_HOME are unset (zero /tmp/rs-manager-* fallback)",
    requires_preview=True,
)
def test_t1_f3_04_fail_closed_no_tmp_fallback(ctx: TestContext) -> None:
    before = _snapshot_tmp_fallbacks()
    ks_root = Path("/tmp/rs-manager-keystores")
    before_ks_children = set(os.listdir(ks_root)) if ks_root.is_dir() else set()
    try:
        with ctx.spawn_custom_preview(
            env_overrides={
                "RS_MANAGER_DATA_DIR": None,
                "HOME": None,
                "XDG_CONFIG_HOME": None,
            }
        ) as srv:
            r_net = srv.api_post(
                "save_net_connection",
                {
                    "config": {
                        "id": "notmp",
                        "label": "NoTmp",
                        "protocol": "webdav",
                        "host": "127.0.0.1",
                        "port": 8080,
                        "username": "u",
                        "password": "p",
                        "base_path": "/",
                    }
                },
                timeout=ctx.default_timeout,
            )
            r_bm = srv.api_post(
                "add_user_bookmark",
                {"label": "NoTmp", "path": str(ctx.case_dir)},
                timeout=ctx.default_timeout,
            )
            r_key = srv.api_post(
                "generate_signing_key",
                {"name": "NoTmpKey", "common_name": "CN", "organization": "O"},
                timeout=max(ctx.default_timeout, 45.0),
            )

        after = _snapshot_tmp_fallbacks()
        created_or_touched = [p for p in after if after[p] != before[p]]
        require(
            not created_or_touched,
            f"Server fell back to world-accessible /tmp storage: {created_or_touched}",
        )
        for label, resp in (("save_net_connection", r_net), ("add_user_bookmark", r_bm), ("generate_signing_key", r_key)):
            require(
                resp.status_code >= 400,
                f"{label} unexpectedly succeeded ({resp.status_code}) with RS_MANAGER_DATA_DIR/HOME unset!",
            )
    finally:
        after_cleanup = _snapshot_tmp_fallbacks()
        for p, (existed_after, _) in after_cleanup.items():
            if existed_after and not before[p][0]:
                rmtree_force(Path(p))
        if ks_root.is_dir() and before[str(ks_root)][0]:
            for child in set(os.listdir(ks_root)) - before_ks_children:
                rmtree_force(ks_root / child)


@register_test(
    test_id="T1-F3-05",
    tier=1,
    feature="F3",
    findings=["CORE-05"],
    description="Untrusted traversal or mismatched meta.json id inside keystores/ is rejected",
    requires_preview=True,
)
def test_t1_f3_05_untrusted_keystore_meta_id_rejected(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        assert srv.data_dir is not None
        r_gen = srv.api_post(
            "generate_signing_key",
            {"name": "SeedKey", "common_name": "CN", "organization": "O"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_gen.status_code == 200, f"generate_signing_key failed: {r_gen.status_code}")
        seed = r_gen.json()
        seed_dir = srv.data_dir / "keystores" / seed["id"]

        for dir_name, spoof_id in (("rogue_dir", "../../escape"), ("mismatch_dir", "different-id")):
            dst = srv.data_dir / "keystores" / dir_name
            dst.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.copy2(seed_dir / "key.pem", dst / "key.pem")
            shutil.copy2(seed_dir / "cert.pem", dst / "cert.pem")
            bad_meta = dict(seed)
            bad_meta["id"] = spoof_id
            bad_meta["name"] = f"Spoof-{dir_name}"
            (dst / "meta.json").write_text(json.dumps(bad_meta), encoding="utf-8")

        r_list = srv.api_post("list_signing_keys", {}, timeout=max(ctx.default_timeout, 45.0))
        require(r_list.status_code == 200, f"list_signing_keys failed: {r_list.status_code}")
        ids = {item.get("id") for item in r_list.json()}
        require("../../escape" not in ids, f"list_signing_keys trusted traversal meta.json id: {ids}")
        require("different-id" not in ids, f"list_signing_keys trusted mismatched meta.json id: {ids}")

        apk = make_minimal_apk(ctx.case_dir / "app.apk")
        r_sign = srv.api_post(
            "sign_apk_with_key_id",
            {"apk_path": str(apk), "output_path": str(ctx.case_dir / "out.apk"), "key_id": "../../escape"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(
            r_sign.status_code in (400, 404),
            f"sign_apk_with_key_id('../../escape') expected 400/404, got {r_sign.status_code}",
        )


@register_test(
    test_id="T1-F3-06",
    tier=1,
    feature="F3",
    findings=["CORE-15"],
    description="Weak 1024-bit RSA key rejected on import_signing_key and sign_and_align_apk (400)",
    requires_preview=True,
)
def test_t1_f3_06_weak_1024_rsa_rejected(ctx: TestContext) -> None:
    weak_key, weak_cert = make_rsa_keypair_pem(bits=1024, cn="Weak1024")
    apk = make_minimal_apk(ctx.case_dir / "app.apk")
    out_apk = ctx.case_dir / "weak_signed.apk"

    with ctx.spawn_custom_preview() as srv:
        r_imp = srv.api_post(
            "import_signing_key",
            {"name": "Weak1024", "key_pem": weak_key, "cert_pem": weak_cert},
            timeout=ctx.default_timeout,
        )
        require(r_imp.status_code == 400, f"import_signing_key(1024-bit) expected 400, got {r_imp.status_code}")

        r_sign = srv.api_post(
            "sign_and_align_apk",
            {"apk_path": str(apk), "output_path": str(out_apk), "key_pem": weak_key, "cert_pem": weak_cert},
            timeout=ctx.default_timeout,
        )
        require(r_sign.status_code == 400, f"sign_and_align_apk(1024-bit) expected 400, got {r_sign.status_code}")
        require(not out_apk.exists(), "1024-bit RSA signing unexpectedly produced signed APK")

        r_list = srv.api_post("list_signing_keys", {}, timeout=max(ctx.default_timeout, 45.0))
        require(r_list.status_code == 200, f"list_signing_keys failed: {r_list.status_code}")
        names = {item.get("name") for item in r_list.json()}
        require("Weak1024" not in names, "Weak 1024-bit key was persisted in keystore list")


@register_test(
    test_id="T1-F3-07",
    tier=1,
    feature="F3",
    findings=["CORE-15"],
    description="Mismatched 2048-bit (keyA, certB) rejected (400); matching (keyA, certA) accepted (200)",
    requires_preview=True,
)
def test_t1_f3_07_mismatched_key_cert_rejected(ctx: TestContext) -> None:
    key_a, cert_a = make_rsa_keypair_pem(bits=2048, cn="KeyA")
    _key_b, cert_b = make_rsa_keypair_pem(bits=2048, cn="KeyB")
    apk = make_minimal_apk(ctx.case_dir / "app.apk")
    out_apk = ctx.case_dir / "mismatch_signed.apk"

    with ctx.spawn_custom_preview() as srv:
        r_imp_bad = srv.api_post(
            "import_signing_key",
            {"name": "MismatchAB", "key_pem": key_a, "cert_pem": cert_b},
            timeout=ctx.default_timeout,
        )
        require(r_imp_bad.status_code == 400, f"import_signing_key(keyA, certB) expected 400, got {r_imp_bad.status_code}")

        r_sign_bad = srv.api_post(
            "sign_and_align_apk",
            {"apk_path": str(apk), "output_path": str(out_apk), "key_pem": key_a, "cert_pem": cert_b},
            timeout=ctx.default_timeout,
        )
        require(r_sign_bad.status_code == 400, f"sign_and_align_apk(keyA, certB) expected 400, got {r_sign_bad.status_code}")
        require(not out_apk.exists(), "Mismatched key/cert signing unexpectedly created output APK")

        r_imp_ok = srv.api_post(
            "import_signing_key",
            {"name": "MatchingAA", "key_pem": key_a, "cert_pem": cert_a},
            timeout=ctx.default_timeout,
        )
        require(r_imp_ok.status_code == 200, f"Control import_signing_key(keyA, certA) expected 200, got {r_imp_ok.status_code}")


@register_test(
    test_id="T1-F3-08",
    tier=1,
    feature="F3",
    findings=["CORE-05", "CORE-15"],
    description="Keystore lifecycle signing integrity matches cert_sha256; unknown/traversal key_id rejected without builtin fallback",
    requires_preview=True,
)
def test_t1_f3_08_keystore_lifecycle_and_unknown_key_id_rejected(ctx: TestContext) -> None:
    apk = make_minimal_apk(ctx.case_dir / "app.apk")
    signed_apk = ctx.case_dir / "signed.apk"

    with ctx.spawn_custom_preview() as srv:
        r_gen = srv.api_post(
            "generate_signing_key",
            {"name": "LifecycleKey", "common_name": "RS-Lifecycle", "organization": "Sec"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_gen.status_code == 200, f"generate_signing_key failed: {r_gen.status_code}")
        key_info = r_gen.json()
        key_id = key_info["id"]
        expected_fp = str(key_info.get("sha256_fingerprint", "")).replace(":", "").lower()

        r_sign = srv.api_post(
            "sign_apk_with_key_id",
            {"apk_path": str(apk), "output_path": str(signed_apk), "key_id": key_id},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_sign.status_code == 200, f"sign_apk_with_key_id failed: {r_sign.status_code} {r_sign.text()[:200]}")
        sign_res = r_sign.json()
        require(sign_res.get("v1_signed") is True and sign_res.get("v2_signed") is True, f"Signing flags invalid: {sign_res}")
        signed_fp = str(sign_res.get("cert_sha256", "")).replace(":", "").lower()
        require(signed_fp == expected_fp and len(signed_fp) == 64, f"Signed cert_sha256 {signed_fp!r} != keystore {expected_fp!r}")

        r_insp = srv.api_post("inspect_apk", {"apk_path": str(signed_apk)}, timeout=10.0)
        require(r_insp.status_code == 200, f"inspect_apk failed: {r_insp.status_code}")
        sig = r_insp.json().get("signature")
        require(isinstance(sig, dict), f"inspect_apk returned no signature info for signed APK: {r_insp.json()}")
        assert isinstance(sig, dict)
        insp_fp = str(sig.get("sha256_fingerprint", "")).replace(":", "").lower()
        require(insp_fp == expected_fp, f"inspect_apk fingerprint {insp_fp!r} != expected {expected_fp!r}")

        for bad_id in ("nonexistent-key-id-9999", "../escape", "builtin-rs-manager/../evil"):
            bad_out = ctx.case_dir / f"bad_{abs(hash(bad_id))}.apk"
            r_bad = srv.api_post(
                "sign_apk_with_key_id",
                {"apk_path": str(apk), "output_path": str(bad_out), "key_id": bad_id},
                timeout=max(ctx.default_timeout, 45.0),
            )
            require(
                r_bad.status_code in (400, 404),
                f"sign_apk_with_key_id({bad_id!r}) expected 400/404, got {r_bad.status_code} (possible silent builtin fallback!)",
            )
            require(not bad_out.exists(), f"Unknown/traversal key_id {bad_id!r} created output APK")


# ---------------------------------------------------------------------------
# Tier 2 — Boundary, Symlink, OOM & Keystore Edge Cases (7 Tests)
# ---------------------------------------------------------------------------


@register_test(
    test_id="T2-F3-01",
    tier=2,
    feature="F3",
    findings=["CORE-04", "CORE-19"],
    description="Pre-existing permissive 0644/0755 storage files and dir are tightened to 0600/0700 on save",
    requires_preview=True,
)
def test_t2_f3_01_permissive_modes_tightened_on_save(ctx: TestContext) -> None:
    priv_data = ctx.case_dir / "priv_data"
    priv_data.mkdir(mode=0o755, parents=True, exist_ok=True)
    os.chmod(priv_data, 0o755)
    conn_file = priv_data / "connections.json"
    bm_file = priv_data / "bookmarks.json"
    conn_file.write_text("[]", encoding="utf-8")
    bm_file.write_text("[]", encoding="utf-8")
    os.chmod(conn_file, 0o644)
    os.chmod(bm_file, 0o644)

    with ctx.spawn_custom_preview(env_overrides={"RS_MANAGER_DATA_DIR": str(priv_data)}, umask=0o022) as srv:
        r1 = srv.api_post(
            "save_net_connection",
            {
                "config": {
                    "id": "t1",
                    "label": "T1",
                    "protocol": "webdav",
                    "host": "127.0.0.1",
                    "port": 8080,
                    "username": "u",
                    "password": "pw",
                    "base_path": "/",
                }
            },
            timeout=ctx.default_timeout,
        )
        require(r1.status_code == 200, f"save_net_connection failed: {r1.status_code}")

        r2 = srv.api_post("add_user_bookmark", {"label": "B1", "path": str(ctx.case_dir)}, timeout=ctx.default_timeout)
        require(r2.status_code == 200, f"add_user_bookmark failed: {r2.status_code}")

        require(_mode_octal(priv_data) == 0o700, f"RS_MANAGER_DATA_DIR mode remained {oct(_mode_octal(priv_data))}")
        require(_mode_octal(conn_file) == 0o600, f"connections.json mode remained {oct(_mode_octal(conn_file))}")
        require(_mode_octal(bm_file) == 0o600, f"bookmarks.json mode remained {oct(_mode_octal(bm_file))}")


@register_test(
    test_id="T2-F3-02",
    tier=2,
    feature="F3",
    findings=["CORE-04", "CORE-19"],
    description="Pre-planted symlinks at connections.json and bookmarks.json do not overwrite external target files",
    requires_preview=True,
)
def test_t2_f3_02_storage_symlink_overwrite_blocked(ctx: TestContext) -> None:
    priv_data = ctx.case_dir / "priv_data"
    outside = ctx.case_dir / "outside"
    priv_data.mkdir(mode=0o700, parents=True, exist_ok=True)
    outside.mkdir(mode=0o700, parents=True, exist_ok=True)

    # Part A: Pre-planted symlinks pointing to existing valid-JSON external targets.
    # Valid JSON ("[]") ensures unfixed read-modify-write code reaches fs::write and overwrites targets.
    c_target = outside / "c_target"
    b_target = outside / "b_target"
    c_target.write_text("[]", encoding="utf-8")
    b_target.write_text("[]", encoding="utf-8")
    conn_link = priv_data / "connections.json"
    bm_link = priv_data / "bookmarks.json"
    os.symlink(c_target, conn_link)
    os.symlink(b_target, bm_link)

    conn_payload = {
        "config": {
            "id": "s1",
            "label": "S1",
            "protocol": "webdav",
            "host": "127.0.0.1",
            "port": 8080,
            "username": "u",
            "password": "pw",
            "base_path": "/",
        }
    }
    bm_payload = {"label": "S1", "path": str(ctx.case_dir)}

    with ctx.spawn_custom_preview(env_overrides={"RS_MANAGER_DATA_DIR": str(priv_data)}) as srv:
        r_conn = srv.api_post("save_net_connection", conn_payload, timeout=ctx.default_timeout)
        r_bm = srv.api_post("add_user_bookmark", bm_payload, timeout=ctx.default_timeout)

        require(
            r_conn.status_code in (200, 400, 403),
            f"save_net_connection on symlink returned unexpected status {r_conn.status_code} (never 401/500): {r_conn.text()[:200]}",
        )
        require(
            r_bm.status_code in (200, 400, 403),
            f"add_user_bookmark on symlink returned unexpected status {r_bm.status_code} (never 401/500): {r_bm.text()[:200]}",
        )
        require(
            c_target.read_text(encoding="utf-8") == "[]",
            "save_net_connection followed symlink and overwrote outside/c_target!",
        )
        require(
            b_target.read_text(encoding="utf-8") == "[]",
            "add_user_bookmark followed symlink and overwrote outside/b_target!",
        )

        # Part B: Dangling symlinks pointing to non-existent external targets.
        conn_link.unlink(missing_ok=True)
        bm_link.unlink(missing_ok=True)
        c_dangling = outside / "c_dangling"
        b_dangling = outside / "b_dangling"
        os.symlink(c_dangling, conn_link)
        os.symlink(b_dangling, bm_link)

        r_conn_d = srv.api_post("save_net_connection", conn_payload, timeout=ctx.default_timeout)
        r_bm_d = srv.api_post("add_user_bookmark", bm_payload, timeout=ctx.default_timeout)

        require(
            r_conn_d.status_code in (200, 400, 403),
            f"save_net_connection on dangling symlink returned unexpected status {r_conn_d.status_code} (never 401/500): {r_conn_d.text()[:200]}",
        )
        require(
            r_bm_d.status_code in (200, 400, 403),
            f"add_user_bookmark on dangling symlink returned unexpected status {r_bm_d.status_code} (never 401/500): {r_bm_d.text()[:200]}",
        )
        require(
            not c_dangling.exists(),
            "save_net_connection followed dangling symlink and created outside/c_dangling!",
        )
        require(
            not b_dangling.exists(),
            "add_user_bookmark followed dangling symlink and created outside/b_dangling!",
        )


@register_test(
    test_id="T2-F3-03",
    tier=2,
    feature="F3",
    findings=["CORE-04", "CORE-19"],
    description="Oversized 20 MiB connections.json and bookmarks.json rejected cleanly without OOM",
    requires_preview=True,
)
def test_t2_f3_03_oversized_storage_files_bounded_read(ctx: TestContext) -> None:
    priv_data = ctx.case_dir / "priv_data"
    priv_data.mkdir(mode=0o700, parents=True, exist_ok=True)
    big_json = (" " * (20 * 1024 * 1024)) + "[]"
    (priv_data / "connections.json").write_text(big_json, encoding="utf-8")
    (priv_data / "bookmarks.json").write_text(big_json, encoding="utf-8")
    os.chmod(priv_data / "connections.json", 0o600)
    os.chmod(priv_data / "bookmarks.json", 0o600)

    with ctx.spawn_custom_preview(env_overrides={"RS_MANAGER_DATA_DIR": str(priv_data)}) as srv:
        rss_before = srv.read_proc_status().get("vm_rss_bytes", 0)
        r_bm = srv.api_post("list_user_bookmarks", {}, timeout=5.0)
        r_net = srv.api_post("list_net_connections", {}, timeout=5.0)
        rss_after = srv.read_proc_status().get("vm_rss_bytes", 0)

        require(
            r_bm.status_code in (400, 413),
            f"20 MiB bookmarks.json expected 400/413 (file_too_large/invalid_input), got {r_bm.status_code}",
        )
        require(
            r_net.status_code in (400, 413),
            f"20 MiB connections.json expected 400/413 (file_too_large/invalid_input), got {r_net.status_code}",
        )
        if rss_before > 0 and rss_after > 0:
            delta_mb = (rss_after - rss_before) / (1024 * 1024)
            require(delta_mb < 40.0, f"Oversized JSON read caused excessive RSS delta: +{delta_mb:.1f} MiB")
        require(srv.is_healthy(), "rs-preview became unhealthy after oversized storage file read")


@register_test(
    test_id="T2-F3-04",
    tier=2,
    feature="F3",
    findings=["CORE-05"],
    description="Spoofed builtin-rs-manager keystore directory rejected and builtin key protected from deletion",
    requires_preview=True,
)
def test_t2_f3_04_spoofed_builtin_keystore_rejected(ctx: TestContext) -> None:
    key_pem, cert_pem = make_rsa_keypair_pem(bits=2048, cn="SpoofBuiltin")
    with ctx.spawn_custom_preview() as srv:
        assert srv.data_dir is not None
        spoof_dir = srv.data_dir / "keystores" / "spoof_builtin"
        spoof_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        (spoof_dir / "key.pem").write_text(key_pem, encoding="utf-8")
        (spoof_dir / "cert.pem").write_text(cert_pem, encoding="utf-8")
        (spoof_dir / "meta.json").write_text(
            json.dumps(
                {
                    "id": "builtin-rs-manager",
                    "name": "Spoofed Builtin",
                    "subject": "CN=Spoof",
                    "sha256_fingerprint": "00" * 32,
                    "created_unix": 1700000000,
                    "is_builtin": False,
                }
            ),
            encoding="utf-8",
        )

        r_del = srv.api_post("delete_signing_key", {"id": "builtin-rs-manager"}, timeout=ctx.default_timeout)
        require(
            r_del.status_code in (400, 403),
            f"delete_signing_key('builtin-rs-manager') expected 400/403, got {r_del.status_code}",
        )

        r_list = srv.api_post("list_signing_keys", {}, timeout=max(ctx.default_timeout, 45.0))
        require(r_list.status_code == 200, f"list_signing_keys failed: {r_list.status_code}")
        builtins = [item for item in r_list.json() if item.get("id") == "builtin-rs-manager"]
        require(
            len(builtins) == 1 and builtins[0].get("is_builtin") is True,
            f"Expected exactly 1 legitimate builtin-rs-manager entry, got {builtins}",
        )


@register_test(
    test_id="T2-F3-05",
    tier=2,
    feature="F3",
    findings=["CORE-05"],
    description="delete_signing_key path traversal (../connections.json, ../canary_dir) blocked",
    requires_preview=True,
)
def test_t2_f3_05_delete_signing_key_traversal_blocked(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        assert srv.data_dir is not None
        conn_file = srv.data_dir / "connections.json"
        conn_file.write_text('[{"keep":true}]', encoding="utf-8")
        canary_dir = srv.data_dir / "canary_dir"
        canary_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        canary_file = canary_dir / "keep.txt"
        canary_file.write_text("CANARY_INTACT", encoding="utf-8")

        for bad_id in ("../connections.json", "../canary_dir", "../../tmp"):
            r = srv.api_post("delete_signing_key", {"id": bad_id}, timeout=ctx.default_timeout)
            require(
                r.status_code in (400, 404),
                f"delete_signing_key({bad_id!r}) expected 400/404, got {r.status_code}",
            )

        require(conn_file.is_file(), "Traversal delete_signing_key removed connections.json!")
        require(canary_file.is_file() and canary_file.read_text(encoding="utf-8") == "CANARY_INTACT", "Traversal delete_signing_key removed canary_dir/keep.txt!")


@register_test(
    test_id="T2-F3-06",
    tier=2,
    feature="F3",
    findings=["CORE-05", "CORE-15"],
    description="Malformed PEM import/sign rejected (400) and leaves zero orphan or temp files in keystores/",
    requires_preview=True,
)
def test_t2_f3_06_malformed_pem_no_orphan_files(ctx: TestContext) -> None:
    _k, valid_cert = make_rsa_keypair_pem(bits=2048, cn="ValidCert")
    apk = make_minimal_apk(ctx.case_dir / "app.apk")

    with ctx.spawn_custom_preview() as srv:
        assert srv.data_dir is not None
        ks_dir = srv.data_dir / "keystores"
        before_entries = set(os.listdir(ks_dir)) if ks_dir.exists() else set()

        bad_pairs = (
            ("garbage", "not a pem", "also not a pem"),
            ("garbage_key", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----", valid_cert),
            ("empty", "", ""),
        )
        for label, kpem, cpem in bad_pairs:
            r_imp = srv.api_post(
                "import_signing_key",
                {"name": f"Bad-{label}", "key_pem": kpem, "cert_pem": cpem},
                timeout=ctx.default_timeout,
            )
            require(r_imp.status_code == 400, f"import_signing_key({label}) expected 400, got {r_imp.status_code}")

            if kpem or cpem:
                r_sign = srv.api_post(
                    "sign_and_align_apk",
                    {"apk_path": str(apk), "output_path": str(ctx.case_dir / f"{label}.apk"), "key_pem": kpem, "cert_pem": cpem},
                    timeout=ctx.default_timeout,
                )
                require(r_sign.status_code == 400, f"sign_and_align_apk({label}) expected 400, got {r_sign.status_code}")

        after_entries = set(os.listdir(ks_dir)) if ks_dir.exists() else set()
        require(
            after_entries == before_entries,
            f"Malformed PEM imports left orphan entries under keystores/: {after_entries - before_entries}",
        )


@register_test(
    test_id="T2-F3-07",
    tier=2,
    feature="F3",
    findings=["CORE-05", "CORE-15"],
    description="Blank/control-char keystore names rejected; generated RSA key verified >=2048 bits via openssl and 0600",
    requires_preview=True,
)
def test_t2_f3_07_keystore_name_validation_and_rsa_bit_length(ctx: TestContext) -> None:
    with ctx.spawn_custom_preview() as srv:
        assert srv.data_dir is not None
        r_blank = srv.api_post(
            "generate_signing_key",
            {"name": "   ", "common_name": "A", "organization": "B"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_blank.status_code == 400, f"Blank keystore name expected 400, got {r_blank.status_code}")

        r_ctrl = srv.api_post(
            "generate_signing_key",
            {"name": "bad\u0000name", "common_name": "A\r\nB", "organization": "O"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_ctrl.status_code == 400, f"Control-char keystore name/CN expected 400, got {r_ctrl.status_code}")

        r_ok = srv.api_post(
            "generate_signing_key",
            {"name": "Good2048", "common_name": "RS", "organization": "Sec"},
            timeout=max(ctx.default_timeout, 45.0),
        )
        require(r_ok.status_code == 200, f"Valid generate_signing_key failed: {r_ok.status_code}")
        key_id = r_ok.json()["id"]
        kdir = srv.data_dir / "keystores" / key_id
        key_pem_path = kdir / "key.pem"
        require(key_pem_path.is_file(), f"Missing generated key.pem at {key_pem_path}")
        require(_mode_octal(key_pem_path) == 0o600, f"Generated key.pem mode is {oct(_mode_octal(key_pem_path))}, expected 0o600")

        leftovers = [p.name for p in kdir.iterdir() if p.name.endswith(".tmp") or ".tmp." in p.name]
        require(not leftovers, f"Leftover temp files in keystore dir: {leftovers}")

        openssl_bin = shutil.which("openssl") or "/usr/bin/openssl"
        proc = subprocess.run(
            [openssl_bin, "rsa", "-in", str(key_pem_path), "-text", "-noout"],
            capture_output=True,
            text=True,
            timeout=10.0,
        )
        require(proc.returncode == 0, f"openssl rsa failed on generated key.pem: {proc.stderr}")
        m_bits = re.search(r"Private-Key:\s*\((\d+)\s*bit", proc.stdout)
        require(m_bits is not None, f"Could not parse RSA bit length from openssl output: {proc.stdout[:200]}")
        assert m_bits is not None
        bits = int(m_bits.group(1))
        require(bits >= 2048, f"Generated RSA key is only {bits} bits (expected >= 2048)")
