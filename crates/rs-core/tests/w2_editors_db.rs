use rs_core::editors::media_hex_db;
use rs_core::{error, models};

use std::fs::{self, File};
use std::io::Write;
use std::process::Command;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use crate::error::CoreError;
use crate::models::HexBytePatch;

#[test]
fn windows_1251_cyrillic_roundtrip_and_crlf_normalization() {
    let tmp = TempDir::new().unwrap();
    let file_path = tmp.path().join("notes.txt");
    let path_str = file_path.to_str().unwrap();

    let source = "Привет, мир!\nВторая строка\r\nТретья строка";
    let entry = media_hex_db::write_encoded_text(path_str, source, "windows-1251", "crlf").unwrap();
    assert_eq!(entry.name, "notes.txt");
    assert!(!entry.is_dir);
    assert!(entry.size > 0);

    // Raw bytes must be CP1251 (not UTF-8) and use CRLF endings.
    let raw = fs::read(&file_path).unwrap();
    assert!(std::str::from_utf8(&raw).is_err());
    assert!(raw.windows(2).any(|w| w == b"\r\n"));

    let doc = media_hex_db::read_encoded_text(path_str, Some("windows-1251")).unwrap();
    assert_eq!(doc.encoding, "windows-1251");
    assert_eq!(doc.line_ending, "crlf");
    assert!(!doc.is_binary);
    assert!(!doc.truncated);
    assert_eq!(doc.syntax, "text");
    assert_eq!(
        doc.content,
        "Привет, мир!\r\nВторая строка\r\nТретья строка"
    );
}

#[test]
fn utf16le_cyrillic_roundtrip_bom_autodetect_and_crlf() {
    let tmp = TempDir::new().unwrap();
    let file_path = tmp.path().join("manifest.xml");
    let path_str = file_path.to_str().unwrap();

    let source = "<app>\n  <label>Менеджер файлов</label>\n</app>";
    let entry = media_hex_db::write_encoded_text(path_str, source, "utf-16le", "crlf").unwrap();
    assert_eq!(entry.name, "manifest.xml");

    let raw = fs::read(&file_path).unwrap();
    assert!(raw.starts_with(&[0xFF, 0xFE]));

    // Auto-detect via BOM when encoding is None.
    let auto_doc = media_hex_db::read_encoded_text(path_str, None).unwrap();
    assert_eq!(auto_doc.encoding, "utf-16le");
    assert_eq!(auto_doc.line_ending, "crlf");
    assert!(!auto_doc.is_binary);
    assert_eq!(auto_doc.syntax, "xml");
    assert_eq!(
        auto_doc.content,
        "<app>\r\n  <label>Менеджер файлов</label>\r\n</app>"
    );

    // Explicit encoding also strips BOM and produces identical content.
    let explicit_doc = media_hex_db::read_encoded_text(path_str, Some("utf-16le")).unwrap();
    assert_eq!(explicit_doc.content, auto_doc.content);
    assert!(!explicit_doc.is_binary);
}

#[test]
fn multi_encoding_additional_charsets_and_lf_normalization() {
    let tmp = TempDir::new().unwrap();

    let gbk_path = tmp.path().join("chinese.rs");
    media_hex_db::write_encoded_text(gbk_path.to_str().unwrap(), "你好世界\r\n第二行", "gbk", "lf")
        .unwrap();
    let gbk_doc = media_hex_db::read_encoded_text(gbk_path.to_str().unwrap(), Some("gbk")).unwrap();
    assert_eq!(gbk_doc.encoding, "gbk");
    assert_eq!(gbk_doc.line_ending, "lf");
    assert_eq!(gbk_doc.syntax, "rust");
    assert_eq!(gbk_doc.content, "你好世界\n第二行");

    let sjis_path = tmp.path().join("japanese.kt");
    media_hex_db::write_encoded_text(
        sjis_path.to_str().unwrap(),
        "こんにちは\r\n世界",
        "shift_jis",
        "lf",
    )
    .unwrap();
    let sjis_doc =
        media_hex_db::read_encoded_text(sjis_path.to_str().unwrap(), Some("shift_jis")).unwrap();
    assert_eq!(sjis_doc.encoding, "shift_jis");
    assert_eq!(sjis_doc.syntax, "kotlin");
    assert_eq!(sjis_doc.content, "こんにちは\n世界");

    let latin_path = tmp.path().join("latin.json");
    media_hex_db::write_encoded_text(
        latin_path.to_str().unwrap(),
        "{\"city\":\"Zürich\"}",
        "iso-8859-1",
        "lf",
    )
    .unwrap();
    let latin_doc =
        media_hex_db::read_encoded_text(latin_path.to_str().unwrap(), Some("iso-8859-1")).unwrap();
    assert_eq!(latin_doc.encoding, "iso-8859-1");
    assert_eq!(latin_doc.syntax, "json");
    assert_eq!(latin_doc.content, "{\"city\":\"Zürich\"}");

    let utf16be_path = tmp.path().join("be.ts");
    media_hex_db::write_encoded_text(
        utf16be_path.to_str().unwrap(),
        "const title = \"Привет\";",
        "utf-16be",
        "lf",
    )
    .unwrap();
    let utf16be_doc = media_hex_db::read_encoded_text(utf16be_path.to_str().unwrap(), None).unwrap();
    assert_eq!(utf16be_doc.encoding, "utf-16be");
    assert_eq!(utf16be_doc.syntax, "typescript");
    assert!(!utf16be_doc.is_binary);
    assert_eq!(utf16be_doc.content, "const title = \"Привет\";");
}

#[test]
fn read_encoded_text_from_virtual_archive_path_and_truncation() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("sample.apk");

    {
        let file = File::create(&apk_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        zip.start_file("smali/com/example/Main.smali", opts).unwrap();
        zip.write_all(b".class public LMain;\n.super Ljava/lang/Object;\n")
            .unwrap();
        zip.finish().unwrap();
    }

    let vpath = format!("{}!/smali/com/example/Main.smali", apk_path.display());
    let doc = media_hex_db::read_encoded_text(&vpath, None).unwrap();
    assert_eq!(doc.name, "Main.smali");
    assert_eq!(doc.syntax, "smali");
    assert_eq!(doc.encoding, "utf-8");
    assert_eq!(doc.line_ending, "lf");
    assert!(!doc.is_binary);
    assert!(!doc.truncated);
    assert!(doc.content.contains(".class public LMain;"));

    // Verify 4 MiB truncation guard.
    let big_path = tmp.path().join("large.log");
    let big_data = vec![b'A'; 4 * 1024 * 1024 + 128];
    fs::write(&big_path, &big_data).unwrap();
    let big_doc = media_hex_db::read_encoded_text(big_path.to_str().unwrap(), None).unwrap();
    assert!(big_doc.truncated);
    assert_eq!(big_doc.size, big_data.len() as u64);
    assert_eq!(big_doc.content.len(), 4 * 1024 * 1024);
}

#[test]
fn hex_chunk_patch_and_streaming_search() {
    let tmp = TempDir::new().unwrap();
    let bin_path = tmp.path().join("payload.bin");
    let path_str = bin_path.to_str().unwrap();

    // Build a 140 KiB binary file with markers at start, straddling 64 KiB boundary, and near end.
    let mut data = vec![0x00u8; 140 * 1024];
    data[0..8].copy_from_slice(b"PK\x03\x04TEST");
    let boundary_off = 65_534usize; // Straddles 65536 (64 KiB) chunk boundary!
    data[boundary_off..boundary_off + 4].copy_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    let ascii_off = 65_533usize;
    data[ascii_off + 20..ascii_off + 29].copy_from_slice(b"RS_NEEDLE");
    let tail_off = 139_000usize;
    data[tail_off..tail_off + 4].copy_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    data[tail_off + 10..tail_off + 19].copy_from_slice(b"RS_NEEDLE");
    fs::write(&bin_path, &data).unwrap();

    // 1. Read HEX chunk at offset 0.
    let chunk = media_hex_db::read_hex_chunk(path_str, 0, 20).unwrap();
    assert_eq!(chunk.offset, 0);
    assert_eq!(chunk.length, 20);
    assert_eq!(chunk.total_size, data.len() as u64);
    assert_eq!(&chunk.bytes[0..8], b"PK\x03\x04TEST");
    assert!(chunk.ascii.starts_with("PK..TEST"));
    assert_eq!(chunk.formatted_lines.len(), 2);
    assert!(chunk.formatted_lines[0].starts_with("00000000: 50 4B 03 04 54 45 53 54 "));
    assert!(chunk.formatted_lines[0].ends_with("|PK..TEST........|"));
    assert!(chunk.formatted_lines[1].starts_with("00000010: 00 00 00 00 "));

    // 2. Streaming HEX search across 64 KiB boundary.
    let hex_hits = media_hex_db::search_hex_bytes(path_str, "50 4B 03 04", true, 10).unwrap();
    assert_eq!(hex_hits, vec![0, boundary_off as u64, tail_off as u64]);

    // Verify max_hits cap.
    let capped_hits = media_hex_db::search_hex_bytes(path_str, "0x50 0x4b 0x03 0x04", true, 2).unwrap();
    assert_eq!(capped_hits, vec![0, boundary_off as u64]);

    // 3. Streaming ASCII search.
    let ascii_hits = media_hex_db::search_hex_bytes(path_str, "RS_NEEDLE", false, 10).unwrap();
    assert_eq!(
        ascii_hits,
        vec![(ascii_off + 20) as u64, (tail_off + 10) as u64]
    );

    // 4. Patch bytes in-place and re-read chunk.
    let patched_entry = media_hex_db::patch_hex_bytes(
        path_str,
        &[
            HexBytePatch {
                offset: 4,
                bytes: b"DONE".to_vec(),
            },
            HexBytePatch {
                offset: 16,
                bytes: vec![0xDE, 0xAD, 0xBE, 0xEF],
            },
        ],
    )
    .unwrap();
    assert_eq!(patched_entry.size, data.len() as u64);

    let after = media_hex_db::read_hex_chunk(path_str, 0, 20).unwrap();
    assert_eq!(&after.bytes[0..8], b"PK\x03\x04DONE");
    assert_eq!(&after.bytes[16..20], &[0xDE, 0xAD, 0xBE, 0xEF]);
}

#[test]
fn media_preview_png_ttf_and_archive_entry() {
    let tmp = TempDir::new().unwrap();

    // Minimal PNG header + IHDR bytes.
    let png_bytes: Vec<u8> = vec![
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R',
    ];
    let png_path = tmp.path().join("icon.png");
    fs::write(&png_path, &png_bytes).unwrap();

    let png_preview = media_hex_db::read_media_preview(png_path.to_str().unwrap(), None).unwrap();
    assert_eq!(png_preview.name, "icon.png");
    assert_eq!(png_preview.mime_type, "image/png");
    assert_eq!(png_preview.size, png_bytes.len() as u64);
    assert!(!png_preview.truncated);
    assert_eq!(
        BASE64_STANDARD.decode(&png_preview.data_base64).unwrap(),
        png_bytes
    );

    // Minimal TrueType font signature (0x00010000).
    let ttf_bytes: Vec<u8> = vec![
        0x00, 0x01, 0x00, 0x00, 0x00, 0x0C, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40,
    ];
    let ttf_path = tmp.path().join("Roboto-Regular.ttf");
    fs::write(&ttf_path, &ttf_bytes).unwrap();

    let ttf_preview =
        media_hex_db::read_media_preview(ttf_path.to_str().unwrap(), Some(8)).unwrap();
    assert_eq!(ttf_preview.name, "Roboto-Regular.ttf");
    assert_eq!(ttf_preview.mime_type, "font/ttf");
    assert_eq!(ttf_preview.size, ttf_bytes.len() as u64);
    assert!(ttf_preview.truncated);
    assert_eq!(
        BASE64_STANDARD.decode(&ttf_preview.data_base64).unwrap(),
        &ttf_bytes[..8]
    );

    // Virtual archive path media preview.
    let zip_path = tmp.path().join("assets.apk");
    {
        let file = File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        zip.start_file("res/drawable/logo.png", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&png_bytes).unwrap();
        zip.finish().unwrap();
    }
    let vpath = format!("{}!/res/drawable/logo.png", zip_path.display());
    let zip_preview = media_hex_db::read_media_preview(&vpath, None).unwrap();
    assert_eq!(zip_preview.name, "logo.png");
    assert_eq!(zip_preview.mime_type, "image/png");
    assert_eq!(
        BASE64_STANDARD.decode(&zip_preview.data_base64).unwrap(),
        png_bytes
    );
}

#[test]
fn pure_rust_sqlite3_inspect_and_paginated_query_real_db() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("app_data.sqlite");

    let py_script = r#"
import sqlite3, sys

db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
cur = conn.cursor()

cur.execute("""
CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    "full name" TEXT NOT NULL,
    score REAL,
    flag INTEGER,
    big_num INTEGER,
    avatar BLOB,
    bio TEXT,
    CHECK (score IS NULL OR score >= -100.0)
)
""")

long_bio = "Привет-SQLite-" * 500  # Forces SQLite overflow pages!
cur.execute(
    "INSERT INTO users (id, \"full name\", score, flag, big_num, avatar, bio) VALUES (?, ?, ?, ?, ?, ?, ?)",
    (1, "Alice", 98.5, 0, -42, b"\x50\x4b\x03\x04", "Short bio"),
)
cur.execute(
    "INSERT INTO users (id, \"full name\", score, flag, big_num, avatar, bio) VALUES (?, ?, ?, ?, ?, ?, ?)",
    (2, "Борис", -0.25, 1, 900000000000, bytes(range(40)), long_bio),
)
cur.execute(
    "INSERT INTO users (id, \"full name\", score, flag, big_num, avatar, bio) VALUES (?, ?, ?, ?, ?, ?, ?)",
    (10, "Charlie", None, 25000, -1000000, None, None),
)

# Multi-page B-tree table (interior 0x05 + multiple leaf 0x0d pages).
cur.execute("""
CREATE TABLE items (
    item_id INTEGER PRIMARY KEY,
    code TEXT,
    payload TEXT
)
""")
for i in range(1, 181):
    cur.execute(
        "INSERT INTO items (item_id, code, payload) VALUES (?, ?, ?)",
        (i, f"ITEM-{i:04d}", ("x" * 120) + f"-{i}"),
    )

conn.commit()
conn.close()
"#;

    let status = Command::new("python3")
        .arg("-c")
        .arg(py_script)
        .arg(&db_path)
        .status()
        .expect("python3 must be available to generate real SQLite3 test fixture");
    assert!(status.success(), "python3 sqlite3 fixture generation failed");

    let db_str = db_path.to_str().unwrap();

    // 1. Inspect database overview.
    let overview = media_hex_db::inspect_sqlite_db(db_str).unwrap();
    assert_eq!(overview.page_size, 4096);
    assert_eq!(overview.tables.len(), 2);

    let users_summary = overview.tables.iter().find(|t| t.name == "users").unwrap();
    assert_eq!(
        users_summary.columns,
        vec!["id", "full name", "score", "flag", "big_num", "avatar", "bio"]
    );
    assert_eq!(users_summary.row_count, 3);
    assert!(users_summary.root_page >= 2);

    let items_summary = overview.tables.iter().find(|t| t.name == "items").unwrap();
    assert_eq!(items_summary.columns, vec!["item_id", "code", "payload"]);
    assert_eq!(items_summary.row_count, 180);

    // 2. Query `users` and verify all SQLite serial types + overflow page + rowid aliasing.
    let users_page = media_hex_db::query_sqlite_table(db_str, "users", 0, 10).unwrap();
    assert_eq!(users_page.table_name, "users");
    assert_eq!(users_page.total_rows, 3);
    assert_eq!(users_page.rows.len(), 3);

    // Row 0: Alice
    assert_eq!(users_page.rows[0][0].as_deref(), Some("1"));
    assert_eq!(users_page.rows[0][1].as_deref(), Some("Alice"));
    assert_eq!(users_page.rows[0][2].as_deref(), Some("98.5"));
    assert_eq!(users_page.rows[0][3].as_deref(), Some("0"));
    assert_eq!(users_page.rows[0][4].as_deref(), Some("-42"));
    assert_eq!(users_page.rows[0][5].as_deref(), Some("0x504B0304"));
    assert_eq!(users_page.rows[0][6].as_deref(), Some("Short bio"));

    // Row 1: Борис with overflow bio + 40-byte BLOB summary + 6-byte integer
    assert_eq!(users_page.rows[1][0].as_deref(), Some("2"));
    assert_eq!(users_page.rows[1][1].as_deref(), Some("Борис"));
    assert_eq!(users_page.rows[1][2].as_deref(), Some("-0.25"));
    assert_eq!(users_page.rows[1][3].as_deref(), Some("1"));
    assert_eq!(users_page.rows[1][4].as_deref(), Some("900000000000"));
    let blob_summary = users_page.rows[1][5].as_deref().unwrap();
    assert!(blob_summary.starts_with("0x00010203"));
    assert!(blob_summary.contains("(40 bytes)"));
    assert_eq!(
        users_page.rows[1][6].as_deref(),
        Some("Привет-SQLite-".repeat(500).as_str())
    );

    // Row 2: Charlie with NULLs and 2/3-byte signed ints
    assert_eq!(users_page.rows[2][0].as_deref(), Some("10"));
    assert_eq!(users_page.rows[2][1].as_deref(), Some("Charlie"));
    assert_eq!(users_page.rows[2][2], None);
    assert_eq!(users_page.rows[2][3].as_deref(), Some("25000"));
    assert_eq!(users_page.rows[2][4].as_deref(), Some("-1000000"));
    assert_eq!(users_page.rows[2][5], None);
    assert_eq!(users_page.rows[2][6], None);

    // 3. Paginate multi-page B-tree (`items` spans interior + multiple leaf pages).
    let page2 = media_hex_db::query_sqlite_table(db_str, "items", 100, 15).unwrap();
    assert_eq!(page2.total_rows, 180);
    assert_eq!(page2.offset, 100);
    assert_eq!(page2.limit, 15);
    assert_eq!(page2.rows.len(), 15);
    assert_eq!(page2.rows[0][0].as_deref(), Some("101"));
    assert_eq!(page2.rows[0][1].as_deref(), Some("ITEM-0101"));
    assert_eq!(page2.rows[14][0].as_deref(), Some("115"));
    assert_eq!(page2.rows[14][1].as_deref(), Some("ITEM-0115"));

    // 4. Missing table returns CoreError::NotFound.
    let err = media_hex_db::query_sqlite_table(db_str, "does_not_exist", 0, 10).unwrap_err();
    assert!(matches!(err, CoreError::NotFound(_)));
}

#[test]
fn sqlite3_65536_page_size_and_invalid_file_handling() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("big_page.db");

    let py_script = r#"
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("PRAGMA page_size = 65536")
conn.execute("CREATE TABLE kv (k TEXT, v INTEGER)")
conn.execute("INSERT INTO kv VALUES ('alpha', 7)")
conn.commit()
conn.close()
"#;
    let status = Command::new("python3")
        .arg("-c")
        .arg(py_script)
        .arg(&db_path)
        .status()
        .unwrap();
    assert!(status.success());

    let overview = media_hex_db::inspect_sqlite_db(db_path.to_str().unwrap()).unwrap();
    assert_eq!(overview.page_size, 65_536);
    assert_eq!(overview.tables.len(), 1);
    assert_eq!(overview.tables[0].name, "kv");
    assert_eq!(overview.tables[0].row_count, 1);

    let page = media_hex_db::query_sqlite_table(db_path.to_str().unwrap(), "kv", 0, 10).unwrap();
    assert_eq!(
        page.rows,
        vec![vec![Some("alpha".to_string()), Some("7".to_string())]]
    );

    // Non-SQLite file must fail cleanly with InvalidInput.
    let junk_path = tmp.path().join("not_a_db.bin");
    fs::write(&junk_path, vec![0x42u8; 512]).unwrap();
    let err = media_hex_db::inspect_sqlite_db(junk_path.to_str().unwrap()).unwrap_err();
    assert!(matches!(err, CoreError::InvalidInput(_)));
}
