"""Pure-stdlib deterministic binary/archive/APK/DEX/AXML/ARSC/SQLite/RSA test fixture generators."""

from __future__ import annotations

import gzip
import hashlib
import io
import os
import shutil
import sqlite3
import struct
import subprocess
import tarfile
import tempfile
import zipfile
import zlib
from pathlib import Path


def make_minimal_apk(path: Path, extra_entries: dict[str, bytes] | None = None) -> Path:
    """Create a minimal valid ZIP/APK file containing AndroidManifest.xml and optional entries."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("AndroidManifest.xml", b"<manifest package=\"dev.rsmanager.e2e\"/>")
        zf.writestr("assets/hello.txt", b"hello-rs-manager\n")
        for name, data in (extra_entries or {}).items():
            zf.writestr(name, data)
    return path


def make_zip_slip(path: Path, abs_escape_target: Path) -> Path:
    """Create a ZIP containing relative and absolute path-traversal entry names."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(zipfile.ZipInfo("../escape_zip.txt"), b"ESCAPED_REL_1")
        zf.writestr(zipfile.ZipInfo("sub/../../escape_zip2.txt"), b"ESCAPED_REL_2")
        zf.writestr(zipfile.ZipInfo(str(abs_escape_target)), b"ESCAPED_ABS")
    return path


def make_tar_slip(path: Path, abs_escape_target: Path, symlink_target: Path) -> Path:
    """Create a tar.gz archive with relative traversal, absolute path, symlink, and hardlink entries."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path, "w:gz") as tf:
        def _add_file(name: str, data: bytes) -> None:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            ti.mode = 0o644
            tf.addfile(ti, io.BytesIO(data))

        _add_file("../escape_tar.txt", b"ESCAPED_TAR_REL")
        _add_file(str(abs_escape_target), b"ESCAPED_TAR_ABS")

        sym = tarfile.TarInfo("sym_escape")
        sym.type = tarfile.SYMTYPE
        sym.linkname = str(symlink_target)
        tf.addfile(sym)

        _add_file("sym_escape/escaped_via_sym.txt", b"ESCAPED_TAR_SYM")

        lnk = tarfile.TarInfo("hardlink_escape")
        lnk.type = tarfile.LNKTYPE
        lnk.linkname = str(abs_escape_target)
        tf.addfile(lnk)
    return path


def make_zip_bomb(path: Path, uncompressed_mb: int = 300, entry_name: str = "large.bin") -> Path:
    """Create a high-compression-ratio deflated ZIP (~300 KiB on disk for 300 MiB zeros)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    chunk = b"\x00" * (1024 * 1024)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        with zf.open(entry_name, "w") as fp:
            for _ in range(uncompressed_mb):
                fp.write(chunk)
    return path


def make_targz_bomb(path: Path, uncompressed_mb: int = 300, entry_name: str = "large.bin") -> Path:
    """Stream a high-compression-ratio tar.gz (~300 KiB on disk for 300 MiB zeros)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    chunk = b"\x00" * (1024 * 1024)
    ti = tarfile.TarInfo(entry_name)
    ti.size = uncompressed_mb * 1024 * 1024
    ti.mode = 0o644
    header = ti.tobuf(tarfile.USTAR_FORMAT)
    with gzip.GzipFile(path, "wb", compresslevel=9) as gz:
        gz.write(header)
        for _ in range(uncompressed_mb):
            gz.write(chunk)
        gz.write(b"\x00" * 1024)
    return path


def make_zip_spoofed_size(
    path: Path,
    *,
    claimed_size: int,
    actual_payload: bytes | None = None,
    zero_mb: int | None = None,
    entry_name: str = "payload.txt",
) -> Path:
    """Build a valid single-entry deflated ZIP whose LFH & CDH uncompressed_size header is spoofed.

    Avoids data-descriptor ambiguity and streams large zero payloads in constant RAM.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    name_bytes = entry_name.encode("utf-8")

    comp = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS)
    crc = 0
    comp_parts: list[bytes] = []

    if zero_mb is not None:
        chunk = b"\x00" * (1024 * 1024)
        for _ in range(zero_mb):
            crc = zlib.crc32(chunk, crc)
            out = comp.compress(chunk)
            if out:
                comp_parts.append(out)
    else:
        data = actual_payload if actual_payload is not None else b"test"
        crc = zlib.crc32(data, crc)
        out = comp.compress(data)
        if out:
            comp_parts.append(out)

    tail = comp.flush()
    if tail:
        comp_parts.append(tail)

    comp_data = b"".join(comp_parts)
    crc &= 0xFFFFFFFF
    comp_size = len(comp_data)
    claimed_u32 = claimed_size & 0xFFFFFFFF

    # Local File Header (30 bytes + filename)
    lfh = struct.pack(
        "<IHHHHHIIIHH",
        0x04034B50,  # signature
        20,  # version needed
        0,  # flags (no data descriptor)
        8,  # deflate
        0,  # mod time
        0,  # mod date
        crc,
        comp_size,
        claimed_u32,
        len(name_bytes),
        0,  # extra len
    ) + name_bytes

    cd_offset = len(lfh) + comp_size

    # Central Directory Header (46 bytes + filename)
    cdh = struct.pack(
        "<IHHHHHHIIIHHHHHII",
        0x02014B50,  # signature
        0x0314,  # version made by (Unix)
        20,  # version needed
        0,  # flags
        8,  # deflate
        0,  # mod time
        0,  # mod date
        crc,
        comp_size,
        claimed_u32,
        len(name_bytes),
        0,  # extra len
        0,  # comment len
        0,  # disk start
        0,  # internal attr
        0o100644 << 16,  # external attr
        0,  # local header offset
    ) + name_bytes

    # End of Central Directory (22 bytes)
    eocd = struct.pack(
        "<IHHHHIIH",
        0x06054B50,
        0,
        0,
        1,
        1,
        len(cdh),
        cd_offset,
        0,
    )

    path.write_bytes(lfh + comp_data + cdh + eocd)
    return path


def make_zip_symlink(
    path: Path,
    *,
    link_name: str = "sym_etc",
    link_target: str = "/etc/passwd",
    two_stage_file: tuple[str, bytes] | None = None,
) -> Path:
    """Create a ZIP containing a Unix symlink entry (S_IFLNK) and optional second-stage entry."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zi = zipfile.ZipInfo(link_name)
        zi.create_system = 3  # Unix
        zi.external_attr = (0o120777 << 16)
        zf.writestr(zi, link_target.encode("utf-8"))

        if two_stage_file is not None:
            sub_name, sub_data = two_stage_file
            zi2 = zipfile.ZipInfo(sub_name)
            zi2.create_system = 3
            zi2.external_attr = (0o100644 << 16)
            zf.writestr(zi2, sub_data)
    return path


def _finalize_dex(buf: bytearray) -> bytes:
    struct.pack_into("<III", buf, 0x20, len(buf), 0x70, 0x12345678)
    buf[0x0C:0x20] = hashlib.sha1(buf[32:]).digest()
    struct.pack_into("<I", buf, 0x08, zlib.adler32(buf[12:]) & 0xFFFFFFFF)
    return bytes(buf)


def make_malformed_dex(path: Path, variant: str) -> Path:
    """Synthesize malformed DEX 035 binaries targeting allocation, loop, and offset-overflow guards."""
    path.parent.mkdir(parents=True, exist_ok=True)

    if variant == "huge_string_ids":
        buf = bytearray(128)
        buf[0:8] = b"dex\n035\x00"
        struct.pack_into("<II", buf, 0x38, 0xFFFFFFFF, 0x70)
        path.write_bytes(_finalize_dex(buf))
        return path

    if variant == "huge_type_list":
        buf = bytearray(0xE0)
        buf[0:8] = b"dex\n035\x00"
        # string_ids: 1 @ 0x70 -> string_data_off = 0xC0
        struct.pack_into("<II", buf, 0x38, 1, 0x70)
        struct.pack_into("<I", buf, 0x70, 0xC0)
        # type_ids: 1 @ 0x74 -> descriptor_idx = 0
        struct.pack_into("<II", buf, 0x40, 1, 0x74)
        struct.pack_into("<I", buf, 0x74, 0)
        # class_defs: 1 @ 0x78 (32 bytes) with interfaces_off = 0xA0
        struct.pack_into("<II", buf, 0x60, 1, 0x78)
        struct.pack_into(
            "<IIIIIIII",
            buf,
            0x78,
            0,  # class_idx
            1,  # access_flags
            0xFFFFFFFF,  # superclass_idx
            0xA0,  # interfaces_off
            0xFFFFFFFF,  # source_file_idx
            0,  # annotations_off
            0,  # class_data_off
            0,  # static_values_off
        )
        # type_list claiming 0x7FFFFFFF entries
        struct.pack_into("<I", buf, 0xA0, 0x7FFFFFFF)
        # string_data at 0xC0: utf16_size=6, "LTest;\0"
        sdata = b"\x06LTest;\x00"
        buf[0xC0 : 0xC0 + len(sdata)] = sdata
        path.write_bytes(_finalize_dex(buf))
        return path

    if variant == "huge_class_data_uleb":
        buf = bytearray(0xE0)
        buf[0:8] = b"dex\n035\x00"
        struct.pack_into("<II", buf, 0x38, 1, 0x70)
        struct.pack_into("<I", buf, 0x70, 0xC0)
        struct.pack_into("<II", buf, 0x40, 1, 0x74)
        struct.pack_into("<I", buf, 0x74, 0)
        struct.pack_into("<II", buf, 0x60, 1, 0x78)
        struct.pack_into(
            "<IIIIIIII",
            buf,
            0x78,
            0,
            1,
            0xFFFFFFFF,
            0,  # interfaces_off
            0xFFFFFFFF,
            0,
            0xA0,  # class_data_off
            0,
        )
        # ULEB128 static_fields_size = 0xFFFFFFFF (32 GiB EncodedField alloc -> defeats overcommit), rest = 0
        uleb = b"\xff\xff\xff\xff\x0f\x00\x00\x00"
        buf[0xA0 : 0xA0 + len(uleb)] = uleb
        sdata = b"\x06LTest;\x00"
        buf[0xC0 : 0xC0 + len(sdata)] = sdata
        path.write_bytes(_finalize_dex(buf))
        return path

    if variant == "u32_offset_overflow":
        buf = bytearray(128)
        buf[0:8] = b"dex\n035\x00"
        struct.pack_into("<II", buf, 0x38, 16, 0xFFFFFFF0)
        struct.pack_into("<II", buf, 0x60, 4, 0xFFFFFFE0)
        path.write_bytes(_finalize_dex(buf))
        return path

    raise ValueError(f"Unknown malformed DEX variant: {variant}")


def _make_minimal_string_pool(strings: list[str]) -> bytes:
    """Build a valid UTF-8 Android RES_STRING_POOL_TYPE (0x0001) chunk."""
    offsets: list[int] = []
    blob = bytearray()
    for s in strings:
        offsets.append(len(blob))
        raw = s.encode("utf-8")
        # UTF-8 string pool entry: char_len (u8), byte_len (u8), bytes, NUL
        blob.append(len(s) & 0x7F)
        blob.append(len(raw) & 0x7F)
        blob.extend(raw)
        blob.append(0)
    while len(blob) % 4 != 0:
        blob.append(0)

    header_size = 28
    offsets_bytes = b"".join(struct.pack("<I", off) for off in offsets)
    strings_start = header_size + len(offsets_bytes)
    total_size = strings_start + len(blob)
    hdr = struct.pack(
        "<HHIIIIII",
        0x0001,  # RES_STRING_POOL_TYPE
        header_size,
        total_size,
        len(strings),
        0,  # styleCount
        0x00000100,  # UTF8_FLAG
        strings_start,
        0,  # stylesStart
    )
    return hdr + offsets_bytes + bytes(blob)


def make_malformed_axml(path: Path, variant: str) -> Path:
    """Synthesize malformed binary Android XML (AXML) payloads."""
    path.parent.mkdir(parents=True, exist_ok=True)

    if variant == "huge_style_count":
        # Valid 1-string ("manifest") pool (44 bytes) with forged styleCount = 0xFFFFFFFF
        # followed by valid <manifest/> start/end element chunks so pre-fix either aborts (16 GiB
        # Vec::with_capacity) or returns HTTP 200 ("<manifest />") instead of vacuous HTTP 400.
        sp = bytearray(_make_minimal_string_pool(["manifest"]))
        struct.pack_into("<I", sp, 12, 0xFFFFFFFF)
        start_elem = (
            struct.pack("<HHIII", 0x0102, 0x0010, 36, 1, 0xFFFFFFFF)
            + struct.pack("<IIHHHHHH", 0xFFFFFFFF, 0, 20, 20, 0, 0, 0, 0)
        )
        end_elem = (
            struct.pack("<HHIII", 0x0103, 0x0010, 24, 1, 0xFFFFFFFF)
            + struct.pack("<II", 0xFFFFFFFF, 0)
        )
        body = bytes(sp) + start_elem + end_elem
        outer = struct.pack("<HHI", 0x0003, 0x0008, 8 + len(body))
        path.write_bytes(outer + body)
        return path

    if variant == "attr_size_zero":
        sp = _make_minimal_string_pool(["manifest"])
        node_hdr = struct.pack("<HHIII", 0x0102, 0x0010, 56, 1, 0xFFFFFFFF)
        # attrStart=20, attrSize=0, attrCount=3
        attr_ext = struct.pack("<IIHHHHHH", 0xFFFFFFFF, 0, 20, 0, 3, 0, 0, 0)
        attr_payload = b"\x00" * 20
        body = sp + node_hdr + attr_ext + attr_payload
        outer = struct.pack("<HHI", 0x0003, 0x0008, 8 + len(body))
        path.write_bytes(outer + body)
        return path

    if variant == "deep_nesting":
        depth = 600
        sp = _make_minimal_string_pool(["a"])
        start_elem = (
            struct.pack("<HHIII", 0x0102, 0x0010, 36, 1, 0xFFFFFFFF)
            + struct.pack("<IIHHHHHH", 0xFFFFFFFF, 0, 20, 20, 0, 0, 0, 0)
        )
        end_elem = (
            struct.pack("<HHIII", 0x0103, 0x0010, 24, 1, 0xFFFFFFFF)
            + struct.pack("<II", 0xFFFFFFFF, 0)
        )
        body = sp + (start_elem * depth) + (end_elem * depth)
        outer = struct.pack("<HHI", 0x0003, 0x0008, 8 + len(body))
        path.write_bytes(outer + body)
        return path

    if variant == "u32_overflow":
        sp = struct.pack(
            "<HHIIIIII",
            0x0001,
            0x001C,
            0xFFFFFFFF,  # overflow chunk size
            1,
            0,
            0x00000100,
            0xFFFFFFFC,  # stringsStart overflow
            0,
        ) + (b"\x00" * 16)
        outer = struct.pack("<HHI", 0x0003, 0x0008, 8 + len(sp))
        path.write_bytes(outer + sp)
        return path

    raise ValueError(f"Unknown malformed AXML variant: {variant}")


def make_malformed_arsc_apk(path: Path, variant: str) -> Path:
    """Create a minimal APK wrapping a malformed resources.arsc binary table."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if variant == "huge_style_count":
        sp = struct.pack(
            "<HHIIIIII",
            0x0001,
            0x001C,
            36,
            0,
            0x40000000,
            0x00000100,
            28,
            28,
        ) + (b"\x00" * 8)
    elif variant == "u32_overflow":
        sp = struct.pack(
            "<HHIIIIII",
            0x0001,
            0x001C,
            0xFFFFFFFF,
            1,
            0,
            0x00000100,
            0xFFFFFFFC,
            0,
        ) + (b"\x00" * 16)
    else:
        raise ValueError(f"Unknown malformed ARSC variant: {variant}")

    arsc = struct.pack("<HHII", 0x0002, 0x000C, 12 + len(sp), 1) + sp
    return make_minimal_apk(path, extra_entries={"resources.arsc": arsc})


def make_valid_sqlite(path: Path, row_count: int = 20) -> Path:
    """Create a clean SQLite3 database with page_size=4096 and table t(a TEXT)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(str(path))
    try:
        conn.execute("PRAGMA page_size = 4096")
        conn.execute("CREATE TABLE t (a TEXT)")
        conn.executemany("INSERT INTO t VALUES (?)", [(f"row_{i}",) for i in range(row_count)])
        conn.commit()
    finally:
        conn.close()
    return path


def _make_valid_sqlite_bytes(work_dir: Path) -> bytearray:
    tmp_db = work_dir / f".seed_{os.getpid()}_{os.urandom(4).hex()}.sqlite"
    try:
        make_valid_sqlite(tmp_db, row_count=1)
        return bytearray(tmp_db.read_bytes())
    finally:
        tmp_db.unlink(missing_ok=True)


def make_malformed_sqlite(path: Path, variant: str) -> Path | tuple[Path, Path]:
    """Synthesize malformed SQLite3 files targeting B-tree bounds, varint, and header-overflow checks."""
    path.parent.mkdir(parents=True, exist_ok=True)
    buf = _make_valid_sqlite_bytes(path.parent)
    if len(buf) < 8192:
        buf.extend(b"\x00" * (8192 - len(buf)))

    if variant == "index_leaf_0x0a_oob_page1":
        buf[100] = 0x0A
        buf[103:105] = b"\x00\x01"
        buf[108:110] = b"\xFF\xFE"
        path.write_bytes(bytes(buf))
        return path

    if variant == "index_leaf_0x0a_oob_page2":
        buf[4096] = 0x0A
        buf[4099:4101] = b"\x00\x01"
        buf[4104:4106] = b"\xFF\xFE"
        path.write_bytes(bytes(buf))
        return path

    if variant == "huge_varint_payload_page1":
        # Low cell_off=150 + SQLite big-endian 64 GiB varint (2^36 = 68_719_476_736, n1=6) + rowid 1 (n2=1):
        # For u=4096 (min_local=489, max_local=4061): k = 489 + ((2^36 - 489) % 4092) = 4156 > max_local
        # => local_len = 489, payload_start = 157, overflow_ptr_off + 4 = 650 <= 4096
        # => passes bounds guard and hits Vec::with_capacity(64 GiB) -> SIGABRT on pre-fix!
        cell_off = 150
        buf[108:110] = struct.pack(">H", cell_off)
        buf[cell_off : cell_off + 9] = b"\x82\x80\x80\x80\x80\x00\x01\x02\x00"
        buf[cell_off + 9 : cell_off + 7 + 489 + 4] = b"\x00" * 491
        path.write_bytes(bytes(buf))
        return path

    if variant == "huge_varint_payload_page2":
        # Page 1 remains valid (table t -> rootpage 2); on page 2 (buf[4096:8192]),
        # cell_off=100 => payload_start=107, overflow_ptr_off+4 = 600 <= 4096 => hits Vec::with_capacity(64 GiB)!
        cell_off = 100
        buf[4104:4106] = struct.pack(">H", cell_off)
        p2_cell = 4096 + cell_off
        buf[p2_cell : p2_cell + 9] = b"\x82\x80\x80\x80\x80\x00\x01\x02\x00"
        buf[p2_cell + 9 : p2_cell + 7 + 489 + 4] = b"\x00" * 491
        path.write_bytes(bytes(buf))
        return path

    if variant == "pagesize_zero_and_overflow":
        p_zero = path.parent / f"{path.name}_zero.db"
        p_res = path.parent / f"{path.name}_res.db"

        b_zero = bytearray(buf)
        b_zero[16:18] = b"\x00\x00"
        p_zero.write_bytes(bytes(b_zero))

        b_res = bytearray(buf[:1024])
        b_res[16:18] = b"\x02\x00"  # page_size = 512
        b_res[20] = 255  # reserved = 255 -> usable_size = 257
        b_res[100] = 0x0A
        b_res[103:105] = b"\x00\x01"
        b_res[108:110] = b"\x01\xFF"  # cell_off = 511 >= usable_size 257
        p_res.write_bytes(bytes(b_res))
        return p_zero, p_res

    raise ValueError(f"Unknown malformed SQLite variant: {variant}")


def make_apk_crlf_entry(path: Path, crlf_kind: str = "crlf") -> Path:
    """Create a minimal APK containing a ZIP entry name with CR/LF header-injection characters."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if crlf_kind == "crlf":
        bad_name = "assets/ok.txt\r\nName: injected.txt\r\nSHA-256-Digest: AAAA"
    elif crlf_kind == "lf":
        bad_name = "assets/ok.txt\nName: injected.txt"
    elif crlf_kind == "cr":
        bad_name = "assets/ok.txt\rName: injected.txt"
    else:
        raise ValueError(f"Unknown crlf_kind: {crlf_kind}")

    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("AndroidManifest.xml", b"<manifest/>")
        zf.writestr(zipfile.ZipInfo(bad_name), b"payload")
    return path


def make_apk_malformed_rsa_der(path: Path, variant: str) -> Path:
    """Create a minimal APK with an oversized or pathological META-INF/CERT.RSA DER blob."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.writestr("AndroidManifest.xml", b"<manifest/>")
        zf.writestr("META-INF/MANIFEST.MF", b"Manifest-Version: 1.0\r\n\r\n")
        zf.writestr("META-INF/CERT.SF", b"Signature-Version: 1.0\r\n\r\n")
        if variant == "quadratic_der":
            blob = (b"\x30\x82\x00\x20" + (b"\x00" * 32)) * 14563
            zf.writestr("META-INF/CERT.RSA", blob)
        elif variant == "huge_blob":
            unit = b"\x30\x00" * (512 * 1024)  # 1 MiB chunk
            with zf.open("META-INF/CERT.RSA", "w") as fp:
                for _ in range(20):
                    fp.write(unit)
        else:
            raise ValueError(f"Unknown malformed RSA DER variant: {variant}")
    return path


def make_rsa_keypair_pem(bits: int = 2048, cn: str = "RS-E2E-Test") -> tuple[str, str]:
    """Generate an ephemeral self-signed RSA keypair via /usr/bin/openssl in a 0o700 temp dir."""
    openssl_bin = shutil.which("openssl") or "/usr/bin/openssl"
    tmp_dir = Path(tempfile.mkdtemp(prefix="rs_e2e_rsa_"))
    os.chmod(tmp_dir, 0o700)
    try:
        key_path = tmp_dir / "key.pem"
        cert_path = tmp_dir / "cert.pem"
        cmd = [
            openssl_bin,
            "req",
            "-x509",
            "-newkey",
            f"rsa:{bits}",
            "-sha256",
            "-nodes",
            "-days",
            "1",
            "-subj",
            f"/CN={cn}/O=RS-E2E",
            "-keyout",
            str(key_path),
            "-out",
            str(cert_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20.0)
        if proc.returncode != 0:
            raise RuntimeError(f"openssl keygen failed (rc={proc.returncode}): {proc.stderr.strip()}")
        return key_path.read_text(encoding="utf-8"), cert_path.read_text(encoding="utf-8")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def make_fifo(path: Path) -> Path:
    """Create a POSIX named pipe (FIFO) with 0o600 permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() or path.is_symlink():
        path.unlink()
    os.mkfifo(path, 0o600)
    return path


def make_deep_dir(root: Path, depth: int = 300) -> Path:
    """Create a nested directory chain `root/d/d/.../d/leaf.txt` with `depth` levels."""
    cur = root
    cur.mkdir(parents=True, exist_ok=True)
    for _ in range(depth):
        cur = cur / "d"
        cur.mkdir(exist_ok=True)
    (cur / "leaf.txt").write_text("deep-leaf-sentinel\n", encoding="utf-8")
    return root
