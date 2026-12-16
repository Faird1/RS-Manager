//! Milestone M2 Security Regression Test Suite
//!
//! Verifies all security hardening fixes implemented in Milestone M2:
//! - CORE-07: `run_root_helper` privilege gate & NUL rejection; `list_installed_apks` desktop resilience
//! - CORE-08: ZIP / TAR.GZ / 7Z decompression bomb rejection & streaming `read_archive_text`
//! - CORE-10: Malicious DEX header/table/class_data rejection without OOM or billion-iteration stalls
//! - CORE-11: Malicious ARSC/AXML `style_count` OOM rejection & XML / binary AXML recursion depth caps
//! - CORE-12: Malicious SQLite3 `0x0A` out-of-bounds cell offset (no panic) & huge `payload_len` OOM rejection
//! - CORE-13: Symlink-safe & cycle-safe archive creation (`create_archive` / `add_local_entries_to_archive`)
//! - CORE-14: `save_axml_in_apk` entry path traversal & control-char rejection
//! - CORE-15: APK signer JAR manifest injection rejection, duplicate entry rejection, >=2048-bit RSA & cert SPKI match
//! - CORE-17: Batch rename padding width clamping (`{num:999999999}`)
//! - CORE-18: Special-file FIFO rejection without blocking, sparse `patch_hex_bytes` bomb rejection, `max_bytes` clamping
//! - CORE-21: Bounded `.RSA` signature reads & capped fallback DER scan (no quadratic stall)
//! - CORE-24: Atomic symlink-refusing writes (`write_text_file`, `write_encoded_text`, `patch_hex_bytes`, `sign_and_align_apk`, `replace_dex_strings`)
//! - CORE-25: Bounded recursive directory walks (`MAX_WALK_DEPTH`)
//! - CORE-26: No hardcoded developer repo paths in `default_bookmarks()`
//! - CORE-27: ZIP symlink extraction rejection & control-character rejection in entry names

use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::Path;
use std::str::FromStr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use der::EncodePem;
use flate2::write::GzEncoder;
use flate2::Compression;
use pkcs8::EncodePrivateKey;
use rsa::pkcs1v15::SigningKey;
use rsa::RsaPrivateKey;
use sevenz_rust2::{ArchiveEntry as SevenZArchiveEntry, ArchiveWriter as SevenZWriter};
use sha2::Sha256;
use tar::{Builder as TarBuilder, Header as TarHeader};
use tempfile::TempDir;
use x509_cert::builder::{Builder as _, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use rs_core::apk::{axml_arsc, dex, sign};
use rs_core::editors::media_hex_db;
use rs_core::error::CoreError;
use rs_core::models::{ArchiveFormat, BatchRenameRule, HexBytePatch, SearchQuery};
use rs_core::vfs::{self, archive, tools};

static PRIV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn priv_lock() -> &'static Mutex<()> {
    PRIV_LOCK.get_or_init(|| Mutex::new(()))
}

fn generate_rsa_pem_pair(bits: usize, cn: &str) -> (String, String) {
    let mut rng = rand::rngs::OsRng;
    let key = RsaPrivateKey::new(&mut rng, bits).expect("generate RSA key");
    let key_pem = key
        .to_pkcs8_pem(pkcs8::LineEnding::LF)
        .expect("encode pkcs8 pem")
        .to_string();

    let serial = SerialNumber::new(&[0x01, 0x23, 0x45, 0x67]).expect("serial");
    let validity = Validity::from_now(Duration::from_secs(60 * 60 * 24 * 365)).expect("validity");
    let subject = Name::from_str(&format!("CN={cn},O=RS Test,C=US")).expect("name");
    let profile = Profile::Leaf {
        issuer: subject.clone(),
        enable_key_agreement: false,
        enable_key_encipherment: false,
    };
    let spki = SubjectPublicKeyInfoOwned::from_key(key.to_public_key()).expect("spki");
    let signer = SigningKey::<Sha256>::new(key);
    let cert = CertificateBuilder::new(profile, serial, validity, subject, spki, &signer)
        .expect("builder")
        .build::<rsa::pkcs1v15::Signature>()
        .expect("build cert");
    let cert_pem = cert
        .to_pem(der::pem::LineEnding::LF)
        .expect("encode cert pem");
    (key_pem, cert_pem)
}

fn make_minimal_apk(path: &Path) {
    let file = File::create(path).expect("create apk");
    let mut writer = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let manifest_axml = axml_arsc::encode_axml_bytes(
        r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.sec"><application android:label="SecApp"/></manifest>"#,
    )
    .expect("encode axml");
    writer.start_file("AndroidManifest.xml", opts).unwrap();
    writer.write_all(&manifest_axml).unwrap();
    writer.start_file("assets/hello.txt", opts).unwrap();
    writer.write_all(b"hello").unwrap();
    writer.finish().unwrap();
}

// ============================================================================
// CORE-07: Root helper privilege gate & pm execution resilience
// ============================================================================

#[test]
fn core07_run_root_helper_enforces_privilege_mode_and_rejects_nul() {
    let _guard = priv_lock().lock().unwrap_or_else(|e| e.into_inner());
    let prev = vfs::get_privilege_mode();

    vfs::set_privilege_mode("normal").unwrap();
    let res = tools::run_root_helper("id");
    assert!(
        matches!(res, Err(CoreError::PermissionDenied(_))),
        "normal mode must reject run_root_helper, got: {res:?}"
    );

    vfs::set_privilege_mode("shizuku").unwrap();
    let res_shizuku = tools::run_root_helper("id");
    assert!(
        matches!(res_shizuku, Err(CoreError::PermissionDenied(_))),
        "shizuku mode must reject run_root_helper, got: {res_shizuku:?}"
    );

    vfs::set_privilege_mode("root").unwrap();
    let res_nul = tools::run_root_helper("echo hi\0evil");
    assert!(
        matches!(res_nul, Err(CoreError::InvalidInput(_))),
        "NUL byte in root command must be rejected, got: {res_nul:?}"
    );

    let _ = vfs::set_privilege_mode(&prev);
}

#[test]
fn core07_list_installed_apks_returns_promptly() {
    let start = Instant::now();
    let res = sign::list_installed_apks();
    assert!(res.is_ok(), "list_installed_apks should not fail: {res:?}");
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "list_installed_apks took unexpectedly long"
    );
}

// ============================================================================
// CORE-08: Archive Decompression Bombs & Streaming Archive Text Read
// ============================================================================

#[test]
fn core08_zip_decompression_bomb_rejected_and_cleaned_up() {
    let tmp = TempDir::new().unwrap();
    let bomb_zip = tmp.path().join("bomb.zip");
    let extract_dir = tmp.path().join("out");

    // 12 MiB of zeros compresses to ~12 KiB (>1000x ratio, exceeds >10 MiB & >100x bomb threshold).
    let payload = vec![0u8; 12 * 1024 * 1024];
    {
        let f = File::create(&bomb_zip).unwrap();
        let mut writer = ZipWriter::new(f);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("zero_bomb.bin", opts).unwrap();
        writer.write_all(&payload).unwrap();
        writer.finish().unwrap();
    }

    let err = archive::extract_archive(
        bomb_zip.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        true,
    )
    .expect_err("ZIP decompression bomb must be rejected");
    assert!(
        matches!(err, CoreError::Archive(_)),
        "expected Archive error, got: {err:?}"
    );
    assert!(
        !extract_dir.join("zero_bomb.bin").exists(),
        "partial bomb file must be cleaned up on rejection"
    );
}

#[test]
fn core08_targz_decompression_bomb_rejected_and_cleaned_up() {
    let tmp = TempDir::new().unwrap();
    let bomb_tgz = tmp.path().join("bomb.tar.gz");
    let extract_dir = tmp.path().join("out");

    let payload = vec![0u8; 12 * 1024 * 1024];
    {
        let f = File::create(&bomb_tgz).unwrap();
        let enc = GzEncoder::new(f, Compression::fast());
        let mut builder = TarBuilder::new(enc);
        let mut header = TarHeader::new_gnu();
        header.set_size(payload.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, "zero_bomb.bin", Cursor::new(&payload))
            .unwrap();
        let enc = builder.into_inner().unwrap();
        enc.finish().unwrap();
    }

    let err = archive::extract_archive(
        bomb_tgz.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        true,
    )
    .expect_err("TAR.GZ decompression bomb must be rejected");
    assert!(
        matches!(err, CoreError::Archive(_)),
        "expected Archive error, got: {err:?}"
    );
    assert!(
        !extract_dir.join("zero_bomb.bin").exists(),
        "partial TAR.GZ bomb file must be cleaned up on rejection"
    );
}

#[test]
fn core08_sevenz_decompression_bomb_rejected_and_cleaned_up() {
    let tmp = TempDir::new().unwrap();
    let bomb_7z = tmp.path().join("bomb.7z");
    let extract_dir = tmp.path().join("out");

    let payload = vec![0u8; 12 * 1024 * 1024];
    {
        let mut sz = SevenZWriter::create(&bomb_7z).unwrap();
        let entry = SevenZArchiveEntry::new_file("zero_bomb.bin");
        sz.push_archive_entry(entry, Some(Cursor::new(payload)))
            .unwrap();
        sz.finish().unwrap();
    }

    let err = archive::extract_archive(
        bomb_7z.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        true,
    )
    .expect_err("7Z decompression bomb must be rejected");
    assert!(
        matches!(err, CoreError::Archive(_)),
        "expected Archive error, got: {err:?}"
    );
    assert!(
        !extract_dir.join("zero_bomb.bin").exists(),
        "partial 7Z bomb file must be cleaned up on rejection"
    );
}

#[test]
fn core08_read_archive_text_streams_prefix_without_full_decompression() {
    let tmp = TempDir::new().unwrap();
    let big_zip = tmp.path().join("big_text.zip");

    let payload = vec![b'A'; 12 * 1024 * 1024];
    {
        let f = File::create(&big_zip).unwrap();
        let mut writer = ZipWriter::new(f);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("huge.txt", opts).unwrap();
        writer.write_all(&payload).unwrap();
        writer.finish().unwrap();
    }

    let doc = archive::read_archive_text(big_zip.to_str().unwrap(), "huge.txt", Some(128))
        .expect("streaming prefix read should succeed");
    assert!(!doc.is_binary);
    assert!(doc.truncated);
    assert_eq!(doc.content.len(), 128);
    assert!(doc.content.bytes().all(|b| b == b'A'));
    assert_eq!(doc.size, (12 * 1024 * 1024) as u64);
}

// ============================================================================
// CORE-10: Malicious DEX Headers & Tables
// ============================================================================

#[test]
fn core10_dex_malicious_string_ids_size_rejected_immediately() {
    let tmp = TempDir::new().unwrap();
    let evil_dex = tmp.path().join("evil_strings.dex");

    let mut header = vec![0u8; 112];
    header[0..8].copy_from_slice(b"dex\n035\0");
    header[32..36].copy_from_slice(&112u32.to_le_bytes()); // file_size
    header[36..40].copy_from_slice(&112u32.to_le_bytes()); // header_size
    header[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes()); // endian_tag
    header[56..60].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // string_ids_size
    header[60..64].copy_from_slice(&112u32.to_le_bytes()); // string_ids_off
    fs::write(&evil_dex, &header).unwrap();

    let start = Instant::now();
    let res_search = dex::search_dex_strings(evil_dex.to_str().unwrap(), "needle", false);
    let res_list = dex::list_dex_classes(evil_dex.to_str().unwrap(), None);
    assert!(
        matches!(res_search, Err(CoreError::InvalidInput(_))),
        "malicious string_ids_size must be rejected: {res_search:?}"
    );
    assert!(
        matches!(res_list, Err(CoreError::InvalidInput(_))),
        "malicious DEX header must be rejected: {res_list:?}"
    );
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "malicious DEX header took too long ({:?})",
        start.elapsed()
    );
}

#[test]
fn core10_dex_malicious_class_data_and_type_list_no_oom() {
    let tmp = TempDir::new().unwrap();
    let evil_dex = tmp.path().join("evil_class.dex");

    // Build a valid-table DEX with 1 string ("LFoo;"), 1 type, 1 class_def pointing to
    // malicious interfaces_off (type_list count = 0x7FFF_FFFF) and class_data_off (static_fields = 0x7FFF_FFFF).
    let mut buf = vec![0u8; 256];
    let buf_len = buf.len() as u32;
    buf[0..8].copy_from_slice(b"dex\n035\0");
    buf[32..36].copy_from_slice(&buf_len.to_le_bytes());
    buf[36..40].copy_from_slice(&112u32.to_le_bytes());
    buf[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());

    // string_ids: 1 entry at 112 -> string data at 180
    buf[56..60].copy_from_slice(&1u32.to_le_bytes());
    buf[60..64].copy_from_slice(&112u32.to_le_bytes());
    buf[112..116].copy_from_slice(&180u32.to_le_bytes());

    // type_ids: 1 entry at 116 -> string_idx 0
    buf[64..68].copy_from_slice(&1u32.to_le_bytes());
    buf[68..72].copy_from_slice(&116u32.to_le_bytes());
    buf[116..120].copy_from_slice(&0u32.to_le_bytes());

    // class_defs: 1 entry (32 bytes) at 120
    buf[96..100].copy_from_slice(&1u32.to_le_bytes());
    buf[100..104].copy_from_slice(&120u32.to_le_bytes());
    buf[120..124].copy_from_slice(&0u32.to_le_bytes()); // class_idx = 0
    buf[128..132].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // superclass_idx = NO_INDEX
    buf[132..136].copy_from_slice(&200u32.to_le_bytes()); // interfaces_off = 200
    buf[136..140].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // source_file_idx = NO_INDEX
    buf[144..148].copy_from_slice(&212u32.to_le_bytes()); // class_data_off = 212

    // String data at 180: utf16_len=5, "LFoo;\0"
    buf[180] = 5;
    buf[181..187].copy_from_slice(b"LFoo;\0");

    // Malicious type_list at 200: count = 0x7FFF_FFFF
    buf[200..204].copy_from_slice(&0x7FFF_FFFFu32.to_le_bytes());

    // Malicious class_data at 212: ULEB128 static_fields_size = 0x0FFF_FFFF (0xFF, 0xFF, 0xFF, 0x7F)
    buf[212..219].copy_from_slice(&[0xFF, 0xFF, 0xFF, 0x7F, 0x00, 0x00, 0x00]);

    fs::write(&evil_dex, &buf).unwrap();

    // Disassemble should fail cleanly on malicious type_list / class_data without OOM.
    let res = dex::disassemble_dex_class(evil_dex.to_str().unwrap(), None, "LFoo;");
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "malicious DEX type_list/class_data must fail cleanly, got: {res:?}"
    );
}

// ============================================================================
// CORE-11: Malicious AXML/ARSC String Pool & XML Deep Nesting
// ============================================================================

#[test]
fn core11_axml_malicious_style_count_rejected_no_oom() {
    // RES_XML_TYPE (8 bytes) + RES_STRING_POOL_TYPE (28 bytes) with style_count = 0xFFFF_FFFF.
    let mut axml = Vec::new();
    axml.extend_from_slice(&0x0003u16.to_le_bytes()); // RES_XML_TYPE
    axml.extend_from_slice(&8u16.to_le_bytes()); // header_size
    axml.extend_from_slice(&36u32.to_le_bytes()); // chunk_size

    axml.extend_from_slice(&0x0001u16.to_le_bytes()); // RES_STRING_POOL_TYPE
    axml.extend_from_slice(&28u16.to_le_bytes()); // header_size
    axml.extend_from_slice(&28u32.to_le_bytes()); // chunk_size
    axml.extend_from_slice(&0u32.to_le_bytes()); // string_count = 0
    axml.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // style_count = u32::MAX
    axml.extend_from_slice(&0u32.to_le_bytes()); // flags
    axml.extend_from_slice(&28u32.to_le_bytes()); // strings_start
    axml.extend_from_slice(&28u32.to_le_bytes()); // styles_start

    let res = axml_arsc::decode_axml_bytes(&axml);
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "malicious style_count must be rejected before allocation: {res:?}"
    );
}

#[test]
fn core11_xml_deep_nesting_rejected_without_stack_overflow() {
    let deep_xml = format!("{}{}", "<a>".repeat(1_000), "</a>".repeat(1_000));
    let res = axml_arsc::encode_axml_bytes(&deep_xml);
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "1000-level XML nesting must be rejected cleanly: {res:?}"
    );
}

#[test]
fn core11_binary_axml_deep_nesting_rejected() {
    // Build minimal string pool containing "a", then 300 nested RES_XML_START_ELEMENT_TYPE chunks.
    let mut pool = Vec::new();
    let pool_size: u32 = 28 + 4 + 4; // header + 1 offset + "a" utf8 (1,1,'a',0)
    pool.extend_from_slice(&0x0001u16.to_le_bytes());
    pool.extend_from_slice(&28u16.to_le_bytes());
    pool.extend_from_slice(&pool_size.to_le_bytes());
    pool.extend_from_slice(&1u32.to_le_bytes()); // string_count
    pool.extend_from_slice(&0u32.to_le_bytes()); // style_count
    pool.extend_from_slice(&(1u32 << 8).to_le_bytes()); // UTF8_FLAG
    pool.extend_from_slice(&32u32.to_le_bytes()); // strings_start
    pool.extend_from_slice(&0u32.to_le_bytes()); // styles_start
    pool.extend_from_slice(&0u32.to_le_bytes()); // offset[0] = 0
    pool.extend_from_slice(&[1, 1, b'a', 0]);

    let mut body = Vec::new();
    for _ in 0..300 {
        body.extend_from_slice(&0x0102u16.to_le_bytes()); // RES_XML_START_ELEMENT_TYPE
        body.extend_from_slice(&16u16.to_le_bytes()); // header_size
        body.extend_from_slice(&36u32.to_le_bytes()); // chunk_size (16 + 20)
        body.extend_from_slice(&1u32.to_le_bytes()); // line
        body.extend_from_slice(&(-1i32).to_le_bytes()); // comment
        body.extend_from_slice(&(-1i32).to_le_bytes()); // ns
        body.extend_from_slice(&0i32.to_le_bytes()); // name = "a"
        body.extend_from_slice(&20u16.to_le_bytes()); // attr_start
        body.extend_from_slice(&20u16.to_le_bytes()); // attr_size
        body.extend_from_slice(&0u16.to_le_bytes()); // attr_count
        body.extend_from_slice(&0u16.to_le_bytes()); // id_idx
        body.extend_from_slice(&0u16.to_le_bytes()); // class_idx
        body.extend_from_slice(&0u16.to_le_bytes()); // style_idx
    }

    let total_size = (8 + pool.len() + body.len()) as u32;
    let mut axml = Vec::with_capacity(total_size as usize);
    axml.extend_from_slice(&0x0003u16.to_le_bytes());
    axml.extend_from_slice(&8u16.to_le_bytes());
    axml.extend_from_slice(&total_size.to_le_bytes());
    axml.extend_from_slice(&pool);
    axml.extend_from_slice(&body);

    let res = axml_arsc::decode_axml_bytes(&axml);
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "deep binary AXML nesting must be rejected: {res:?}"
    );
}

// ============================================================================
// CORE-12: Malicious SQLite3 `0x0A` Cell Offset & Huge `payload_len`
// ============================================================================

fn build_sqlite_header_page(table_root_page: u32) -> [u8; 4096] {
    let mut page = [0u8; 4096];
    page[0..16].copy_from_slice(b"SQLite format 3\0");
    page[16..18].copy_from_slice(&4096u16.to_be_bytes()); // page size
    page[18] = 1;
    page[19] = 1;
    page[20] = 0; // reserved space
    page[21] = 64;
    page[22] = 32;
    page[23] = 32;
    page[56..60].copy_from_slice(&1u32.to_be_bytes()); // UTF-8

    // Page 1 B-tree leaf table header at offset 100
    page[100] = 0x0D; // leaf table B-tree
    page[103..105].copy_from_slice(&1u16.to_be_bytes()); // 1 cell

    // Record for sqlite_master: ('table', 'evil', 'evil', table_root_page, 'CREATE TABLE evil(a TEXT)')
    let col0 = b"table";
    let col1 = b"evil";
    let col2 = b"evil";
    let col4 = b"CREATE TABLE evil(a TEXT)";
    let mut rec_hdr = Vec::new();
    let st0 = (col0.len() * 2 + 13) as u8;
    let st1 = (col1.len() * 2 + 13) as u8;
    let st2 = (col2.len() * 2 + 13) as u8;
    let st3 = 1u8; // 1-byte signed int for rootpage
    let st4 = (col4.len() * 2 + 13) as u8;
    rec_hdr.push(6); // header size = 1 + 5
    rec_hdr.extend_from_slice(&[st0, st1, st2, st3, st4]);

    let mut payload = Vec::new();
    payload.extend_from_slice(&rec_hdr);
    payload.extend_from_slice(col0);
    payload.extend_from_slice(col1);
    payload.extend_from_slice(col2);
    payload.push(table_root_page as u8);
    payload.extend_from_slice(col4);

    let cell_off: usize = 3500;
    page[108..110].copy_from_slice(&(cell_off as u16).to_be_bytes());
    let mut p = cell_off;
    page[p] = payload.len() as u8; // payload_len varint (< 128)
    p += 1;
    page[p] = 1; // rowid = 1
    p += 1;
    page[p..p + payload.len()].copy_from_slice(&payload);
    page
}

#[test]
fn core12_sqlite_index_leaf_oob_cell_offset_no_panic() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("evil_0a.db");

    let page1 = build_sqlite_header_page(2);
    let mut page2 = [0u8; 4096];
    page2[0] = 0x0A; // index leaf page
    page2[3..5].copy_from_slice(&1u16.to_be_bytes()); // cell_count = 1
    page2[8..10].copy_from_slice(&0xFFFFu16.to_be_bytes()); // OOB cell_off >= usable_size!

    let mut db = Vec::with_capacity(8192);
    db.extend_from_slice(&page1);
    db.extend_from_slice(&page2);
    fs::write(&db_path, &db).unwrap();

    let res = media_hex_db::query_sqlite_table(db_path.to_str().unwrap(), "evil", 0, 10);
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "OOB 0x0A cell offset must return InvalidInput instead of panicking: {res:?}"
    );
}

#[test]
fn core12_sqlite_huge_payload_len_rejected_no_oom() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("evil_payload.db");

    let page1 = build_sqlite_header_page(2);
    let mut page2 = [0u8; 4096];
    page2[0] = 0x0D; // table leaf page
    page2[3..5].copy_from_slice(&1u16.to_be_bytes()); // cell_count = 1
    let cell_off: usize = 100;
    page2[8..10].copy_from_slice(&(cell_off as u16).to_be_bytes());
    // Encode varint payload_len = 0x4000_0000 (~1 GiB): 0x84, 0x80, 0x80, 0x80, 0x00
    page2[cell_off..cell_off + 6].copy_from_slice(&[0x84, 0x80, 0x80, 0x80, 0x00, 0x01]);

    let mut db = Vec::with_capacity(8192);
    db.extend_from_slice(&page1);
    db.extend_from_slice(&page2);
    fs::write(&db_path, &db).unwrap();

    let res = media_hex_db::query_sqlite_table(db_path.to_str().unwrap(), "evil", 0, 10);
    assert!(
        matches!(res, Err(CoreError::InvalidInput(_))),
        "malicious 1 GiB SQLite payload_len must fail cleanly without OOM: {res:?}"
    );
}

// ============================================================================
// CORE-13: Symlink-Safe & Cycle-Safe Archive Creation
// ============================================================================

#[cfg(unix)]
#[test]
fn core13_create_archive_skips_external_symlinks_and_cycles() {
    let tmp = TempDir::new().unwrap();
    let external = TempDir::new().unwrap();
    let secret = external.path().join("secret.txt");
    fs::write(&secret, b"TOP_SECRET_DATA").unwrap();

    let src_dir = tmp.path().join("pack_me");
    fs::create_dir(&src_dir).unwrap();
    fs::write(src_dir.join("safe.txt"), b"safe content").unwrap();
    std::os::unix::fs::symlink(&secret, src_dir.join("leak_link.txt")).unwrap();
    std::os::unix::fs::symlink(&src_dir, src_dir.join("cycle_dir")).unwrap();

    for (fname, fmt) in [
        ("out.zip", ArchiveFormat::Zip),
        ("out.tar", ArchiveFormat::Tar),
        ("out.7z", ArchiveFormat::SevenZ),
    ] {
        let out_arch = tmp.path().join(fname);
        archive::create_archive(
            &[src_dir.to_string_lossy().into_owned()],
            out_arch.to_str().unwrap(),
            fmt,
        )
        .expect("create_archive should skip symlinks and cycles cleanly");

        let listing = archive::list_archive_dir(
            out_arch.to_str().unwrap(),
            "pack_me",
            true,
            rs_core::SortBy::Name,
        )
        .expect("list created archive");
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(
            names.contains(&"safe.txt"),
            "{fname} should contain safe.txt: {names:?}"
        );
        assert!(
            !names.contains(&"leak_link.txt"),
            "{fname} must NOT follow/pack external symlink: {names:?}"
        );
        assert!(
            !names.contains(&"cycle_dir"),
            "{fname} must NOT follow directory cycle symlink: {names:?}"
        );
    }
}

// ============================================================================
// CORE-14: `save_axml_in_apk` Path Traversal & Control-Char Rejection
// ============================================================================

#[test]
fn core14_save_axml_in_apk_rejects_traversal_and_control_chars() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("sample.apk");
    make_minimal_apk(&apk_path);

    let xml = r#"<manifest package="com.example.ok"/>"#;
    for bad_name in [
        "../escape.xml",
        "res/../../escape.xml",
        "/AndroidManifest.xml",
        "res\\layout.xml",
        "C:manifest.xml",
        "bad\nname.xml",
        "bad\0name.xml",
        "./AndroidManifest.xml",
    ] {
        let res = axml_arsc::save_axml_in_apk(apk_path.to_str().unwrap(), bad_name, xml);
        assert!(
            matches!(res, Err(CoreError::InvalidInput(_))),
            "bad entry_name '{bad_name:?}' must be rejected, got: {res:?}"
        );
    }
}

// ============================================================================
// CORE-15: APK Signer Manifest Injection, Duplicate Entries, RSA Strength & Match
// ============================================================================

#[test]
fn core15_sign_apk_rejects_manifest_injection_and_duplicate_entries() {
    let tmp = TempDir::new().unwrap();

    // 1. Manifest CRLF injection via ZIP entry name
    let crlf_apk = tmp.path().join("crlf.apk");
    {
        let f = File::create(&crlf_apk).unwrap();
        let mut w = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        w.start_file("assets/a.txt\r\nName: evil\r\nSHA-256-Digest: AAAA", opts)
            .unwrap();
        w.write_all(b"hi").unwrap();
        w.finish().unwrap();
    }
    let res_crlf = sign::sign_and_align_apk(crlf_apk.to_str().unwrap(), None, None, None);
    assert!(
        matches!(res_crlf, Err(CoreError::InvalidInput(_))),
        "CRLF entry name must be rejected by APK signer: {res_crlf:?}"
    );

    // 2. Duplicate normalized entry names (`./classes.dex` and `classes.dex`)
    let dup_apk = tmp.path().join("dup.apk");
    {
        let f = File::create(&dup_apk).unwrap();
        let mut w = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        w.start_file("classes.dex", opts).unwrap();
        w.write_all(b"one").unwrap();
        w.start_file("./classes.dex", opts).unwrap();
        w.write_all(b"two").unwrap();
        w.finish().unwrap();
    }
    let res_dup = sign::sign_and_align_apk(dup_apk.to_str().unwrap(), None, None, None);
    assert!(
        matches!(res_dup, Err(CoreError::InvalidInput(_))),
        "duplicate normalized entry names must be rejected: {res_dup:?}"
    );
}

#[test]
fn core15_sign_apk_rejects_weak_rsa_1024_and_mismatched_cert() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("app.apk");
    make_minimal_apk(&apk_path);

    // Weak 1024-bit RSA key must be rejected (>= 2048 bits enforced).
    let (weak_key_pem, weak_cert_pem) = generate_rsa_pem_pair(1024, "WeakKey");
    let res_weak = sign::sign_and_align_apk(
        apk_path.to_str().unwrap(),
        None,
        Some(&weak_key_pem),
        Some(&weak_cert_pem),
    );
    assert!(
        matches!(res_weak, Err(CoreError::InvalidInput(_))),
        "1024-bit RSA key must be rejected: {res_weak:?}"
    );

    // Mismatched 2048-bit key A + cert B must be rejected.
    let (key_a, _cert_a) = generate_rsa_pem_pair(2048, "KeyA");
    let (_key_b, cert_b) = generate_rsa_pem_pair(2048, "KeyB");
    let res_mismatch = sign::sign_and_align_apk(
        apk_path.to_str().unwrap(),
        None,
        Some(&key_a),
        Some(&cert_b),
    );
    assert!(
        matches!(res_mismatch, Err(CoreError::InvalidInput(_))),
        "mismatched key/cert pair must be rejected: {res_mismatch:?}"
    );
}

// ============================================================================
// CORE-17: Batch Rename Width Clamp
// ============================================================================

#[test]
fn core17_batch_rename_clamps_padding_width() {
    let tmp = TempDir::new().unwrap();
    let file = tmp.path().join("photo.jpg");
    fs::write(&file, b"img").unwrap();

    // Zero-padded width DoS
    let zero_rule = BatchRenameRule {
        template: Some("file_{num:0999999999}.{ext}".to_string()),
        start_index: 1,
        ..Default::default()
    };
    let preview = tools::batch_rename_preview(&[file.to_string_lossy().into_owned()], &zero_rule)
        .expect("clamped zero-padded width should succeed immediately");
    assert_eq!(preview.len(), 1);
    assert!(preview[0].new_name.len() <= 64);
    assert_eq!(preview[0].new_name, format!("file_{:032}.jpg", 1));

    // Space-padded width DoS
    let space_rule = BatchRenameRule {
        template: Some("file_{num:999999999}.{ext}".to_string()),
        start_index: 1,
        ..Default::default()
    };
    let preview2 =
        tools::batch_rename_preview(&[file.to_string_lossy().into_owned()], &space_rule)
            .expect("clamped space-padded width should succeed immediately");
    assert_eq!(preview2[0].new_name, format!("file_{:32}.jpg", 1));
}

// ============================================================================
// CORE-18: FIFO Rejection, Sparse Patch Bomb, and `max_bytes` Clamping
// ============================================================================

#[cfg(unix)]
#[test]
fn core18_special_file_fifo_rejected_without_blocking() {
    let tmp = TempDir::new().unwrap();
    let fifo_path = tmp.path().join("trap.fifo");

    let status = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status();
    let Ok(st) = status else {
        return; // mkfifo unavailable on this host
    };
    if !st.success() {
        return;
    }

    let fifo_str = fifo_path.to_str().unwrap();
    let regular = tmp.path().join("reg.txt");
    fs::write(&regular, b"regular").unwrap();

    assert!(matches!(
        rs_core::read_text_file(fifo_str, None),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        tools::diff_text_files(fifo_str, regular.to_str().unwrap()),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        media_hex_db::read_hex_chunk(fifo_str, 0, 16),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        media_hex_db::read_media_preview(fifo_str, None),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        media_hex_db::inspect_sqlite_db(fifo_str),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        axml_arsc::inspect_apk(fifo_str),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        axml_arsc::decompile_axml(fifo_str),
        Err(CoreError::InvalidInput(_))
    ));
}

#[test]
fn core18_patch_hex_bytes_rejects_sparse_offset_bomb_and_max_bytes_clamps() {
    let tmp = TempDir::new().unwrap();
    let file = tmp.path().join("tiny.bin");
    fs::write(&file, b"0123456789").unwrap();

    let err = media_hex_db::patch_hex_bytes(
        file.to_str().unwrap(),
        &[HexBytePatch {
            offset: 100 * 1024 * 1024 * 1024, // 100 GiB
            bytes: vec![0x41],
        }],
    )
    .expect_err("100 GiB sparse hex patch offset must be rejected");
    assert!(matches!(err, CoreError::InvalidInput(_)));
    assert_eq!(fs::metadata(&file).unwrap().len(), 10);

    // Clamping `usize::MAX` in read_text_file, read_media_preview, search_entries
    let doc = rs_core::read_text_file(file.to_str().unwrap(), Some(usize::MAX))
        .expect("clamped read_text_file must succeed");
    assert_eq!(doc.content, "0123456789");

    let media = media_hex_db::read_media_preview(file.to_str().unwrap(), Some(usize::MAX))
        .expect("clamped read_media_preview must succeed");
    assert!(!media.truncated);

    let hits = tools::search_entries(&SearchQuery {
        root_path: tmp.path().to_string_lossy().into_owned(),
        max_results: Some(usize::MAX),
        ..Default::default()
    })
    .expect("clamped search_entries must succeed");
    assert_eq!(hits.len(), 1);
}

// ============================================================================
// CORE-21: Bounded `.RSA` Signature Reads & Capped DER Fallback Scan
// ============================================================================

#[test]
fn core21_inspect_apk_handles_oversized_malformed_rsa_fast() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("bad_rsa.apk");

    let manifest_axml = axml_arsc::encode_axml_bytes(
        r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.rsa"><application android:label="RsaTest"/></manifest>"#,
    )
    .unwrap();

    // Build 512 KiB of fake DER SEQUENCE headers (0x30 0x81 0x50 ...) to test bounded reads & scan cap.
    let mut fake_rsa = Vec::with_capacity(512 * 1024);
    while fake_rsa.len() < 512 * 1024 {
        fake_rsa.extend_from_slice(&[0x30, 0x81, 0x50]);
        fake_rsa.extend_from_slice(&[0xAA; 0x50]);
    }

    {
        let f = File::create(&apk_path).unwrap();
        let mut w = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        w.start_file("AndroidManifest.xml", opts).unwrap();
        w.write_all(&manifest_axml).unwrap();
        w.start_file("META-INF/CERT.RSA", opts).unwrap();
        w.write_all(&fake_rsa).unwrap();
        w.finish().unwrap();
    }

    let start = Instant::now();
    let info = axml_arsc::inspect_apk(apk_path.to_str().unwrap()).expect("inspect_apk succeeds");
    assert_eq!(info.package_name, "com.example.rsa");
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "inspect_apk took too long on malformed RSA ({:?})",
        start.elapsed()
    );
}

// ============================================================================
// CORE-24: Atomic Symlink-Refusing Writes
// ============================================================================

#[cfg(unix)]
#[test]
fn core24_writes_refuse_to_follow_or_overwrite_symlinks() {
    let tmp = TempDir::new().unwrap();
    let victim = tmp.path().join("victim.txt");
    fs::write(&victim, b"SENTINEL").unwrap();

    let link = tmp.path().join("link.txt");
    std::os::unix::fs::symlink(&victim, &link).unwrap();
    let link_str = link.to_str().unwrap();

    assert!(matches!(
        rs_core::write_text_file(link_str, "OVERWRITTEN"),
        Err(CoreError::PermissionDenied(_))
    ));
    assert!(matches!(
        media_hex_db::write_encoded_text(link_str, "OVERWRITTEN", "utf-8", "lf"),
        Err(CoreError::PermissionDenied(_))
    ));
    assert!(matches!(
        media_hex_db::patch_hex_bytes(
            link_str,
            &[HexBytePatch {
                offset: 0,
                bytes: b"HACK".to_vec(),
            }]
        ),
        Err(CoreError::PermissionDenied(_))
    ));

    let apk_path = tmp.path().join("src.apk");
    make_minimal_apk(&apk_path);
    assert!(matches!(
        sign::sign_and_align_apk(apk_path.to_str().unwrap(), Some(link_str), None, None),
        Err(CoreError::PermissionDenied(_))
    ));

    // Also verify replace_dex_strings refuses to overwrite through a symlink.
    let mut mini_dex = vec![0u8; 160];
    let mini_len = mini_dex.len() as u32;
    mini_dex[0..8].copy_from_slice(b"dex\n035\0");
    mini_dex[32..36].copy_from_slice(&mini_len.to_le_bytes());
    mini_dex[36..40].copy_from_slice(&112u32.to_le_bytes());
    mini_dex[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    mini_dex[56..60].copy_from_slice(&1u32.to_le_bytes()); // string_ids_size = 1
    mini_dex[60..64].copy_from_slice(&112u32.to_le_bytes()); // string_ids_off = 112
    mini_dex[112..116].copy_from_slice(&120u32.to_le_bytes()); // string_data_off = 120
    mini_dex[120] = 5;
    mini_dex[121..127].copy_from_slice(b"HELLO\0");
    let dex_target = tmp.path().join("real.dex");
    fs::write(&dex_target, &mini_dex).unwrap();
    let dex_link = tmp.path().join("link.dex");
    std::os::unix::fs::symlink(&dex_target, &dex_link).unwrap();
    assert!(matches!(
        dex::replace_dex_strings(dex_link.to_str().unwrap(), None, "HELLO", "WORLD", false),
        Err(CoreError::PermissionDenied(_))
    ));
    assert_eq!(fs::read(&dex_target).unwrap(), mini_dex);

    assert_eq!(
        fs::read(&victim).unwrap(),
        b"SENTINEL",
        "symlink target must remain completely untouched"
    );
}

// ============================================================================
// CORE-25: Bounded Recursive Directory Walk
// ============================================================================

#[test]
fn core25_deep_directory_tree_does_not_overflow_stack() {
    let tmp = TempDir::new().unwrap();
    let mut cur = tmp.path().to_path_buf();
    for i in 0..150 {
        cur = cur.join(format!("d{i}"));
        fs::create_dir(&cur).unwrap();
    }
    fs::write(cur.join("deep.txt"), b"deep").unwrap();

    let hits = tools::search_entries(&SearchQuery {
        root_path: tmp.path().to_string_lossy().into_owned(),
        name_pattern: Some("deep.txt".to_string()),
        ..Default::default()
    })
    .expect("deep search should terminate safely without stack overflow");
    assert!(
        hits.is_empty(),
        "files beyond MAX_WALK_DEPTH (128) should be skipped safely"
    );

    let props = tools::get_entry_properties(tmp.path().to_str().unwrap(), false)
        .expect("get_entry_properties should terminate safely");
    assert!(props.total_dirs <= 128);
}

// ============================================================================
// CORE-26: No Hardcoded Developer Paths in `default_bookmarks`
// ============================================================================

#[test]
fn core26_default_bookmarks_contains_no_developer_paths() {
    let dev_repo_path = ["/home", "antigravity", "Faird1", "lool"].join("/");
    let bookmarks = rs_core::default_bookmarks();
    for bm in &bookmarks {
        assert!(
            !bm.path.contains("Faird1") && !bm.path.contains(&dev_repo_path),
            "default_bookmarks leaked developer repo path: {bm:?}"
        );
    }
}

// ============================================================================
// CORE-27: ZIP Symlink Extraction Rejection & Control-Char Entry Name Rejection
// ============================================================================

#[test]
fn core27_extract_zip_rejects_symlink_entries() {
    let tmp = TempDir::new().unwrap();
    let sym_zip = tmp.path().join("sym.zip");
    let extract_dir = tmp.path().join("out");

    {
        let f = File::create(&sym_zip).unwrap();
        let mut w = ZipWriter::new(f);
        w.add_symlink("evil_link", "/etc/passwd", SimpleFileOptions::default())
            .unwrap();
        w.finish().unwrap();
    }

    let err_all = archive::extract_archive(
        sym_zip.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        true,
    )
    .expect_err("extract_archive must reject ZIP symlink entries");
    assert!(matches!(err_all, CoreError::Archive(_)));

    let err_sel = archive::extract_archive_entries(
        sym_zip.to_str().unwrap(),
        &["evil_link".to_string()],
        extract_dir.to_str().unwrap(),
        true,
    )
    .expect_err("extract_archive_entries must reject ZIP symlink entries");
    assert!(matches!(err_sel, CoreError::Archive(_)));
}

#[test]
fn core27_control_chars_rejected_in_entry_names() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_str().unwrap();
    let ok_file = tmp.path().join("ok.txt");
    fs::write(&ok_file, b"ok").unwrap();

    let zip_path = tmp.path().join("test.zip");
    {
        let f = File::create(&zip_path).unwrap();
        let mut w = ZipWriter::new(f);
        w.start_file("item.txt", SimpleFileOptions::default())
            .unwrap();
        w.write_all(b"hi").unwrap();
        w.finish().unwrap();
    }

    for bad in ["bad\nname", "bad\rname", "bad\tname", "bad\x1bname", "bad\x7fname"] {
        assert!(matches!(
            rs_core::create_file(root, bad),
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            rs_core::create_dir(root, bad),
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            rs_core::rename_entry(ok_file.to_str().unwrap(), bad),
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            archive::create_archive_dir(zip_path.to_str().unwrap(), "", bad),
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            archive::rename_archive_entry(zip_path.to_str().unwrap(), "item.txt", bad),
            Err(CoreError::InvalidInput(_))
        ));
        let rule = BatchRenameRule {
            template: Some(bad.to_string()),
            ..Default::default()
        };
        assert!(matches!(
            tools::batch_rename_apply(&[ok_file.to_string_lossy().into_owned()], &rule),
            Err(CoreError::InvalidInput(_))
        ));
    }
}

#[test]
fn core11_axml_attr_size_zero_is_rejected() {
    // Valid minimal UTF-8 string pool containing ["manifest"]
    let mut sp = Vec::new();
    let s = b"manifest";
    let mut blob = vec![s.len() as u8, s.len() as u8];
    blob.extend_from_slice(s);
    blob.push(0);
    while blob.len() % 4 != 0 {
        blob.push(0);
    }
    let strings_start = 28 + 4;
    let sp_size = strings_start + blob.len();
    sp.extend_from_slice(&0x0001u16.to_le_bytes()); // RES_STRING_POOL_TYPE
    sp.extend_from_slice(&28u16.to_le_bytes());
    sp.extend_from_slice(&(sp_size as u32).to_le_bytes());
    sp.extend_from_slice(&1u32.to_le_bytes()); // stringCount
    sp.extend_from_slice(&0u32.to_le_bytes()); // styleCount
    sp.extend_from_slice(&0x0000_0100u32.to_le_bytes()); // UTF8_FLAG
    sp.extend_from_slice(&(strings_start as u32).to_le_bytes());
    sp.extend_from_slice(&0u32.to_le_bytes()); // stylesStart
    sp.extend_from_slice(&0u32.to_le_bytes()); // offset[0]
    sp.extend_from_slice(&blob);

    // START_ELEMENT with attr_size=0 and attr_count=3
    let mut elem = Vec::new();
    elem.extend_from_slice(&0x0102u16.to_le_bytes());
    elem.extend_from_slice(&16u16.to_le_bytes());
    elem.extend_from_slice(&56u32.to_le_bytes());
    elem.extend_from_slice(&1u32.to_le_bytes());
    elem.extend_from_slice(&(-1i32).to_le_bytes());
    elem.extend_from_slice(&(-1i32).to_le_bytes()); // ns
    elem.extend_from_slice(&0i32.to_le_bytes()); // name = "manifest"
    elem.extend_from_slice(&20u16.to_le_bytes()); // attr_start
    elem.extend_from_slice(&0u16.to_le_bytes()); // attr_size = 0 (invalid)
    elem.extend_from_slice(&3u16.to_le_bytes()); // attr_count = 3
    elem.extend_from_slice(&0u16.to_le_bytes());
    elem.extend_from_slice(&0u16.to_le_bytes());
    elem.extend_from_slice(&0u16.to_le_bytes());
    elem.extend_from_slice(&[0u8; 20]);

    let total_size = (8 + sp.len() + elem.len()) as u32;
    let mut axml = Vec::with_capacity(total_size as usize);
    axml.extend_from_slice(&0x0003u16.to_le_bytes());
    axml.extend_from_slice(&8u16.to_le_bytes());
    axml.extend_from_slice(&total_size.to_le_bytes());
    axml.extend_from_slice(&sp);
    axml.extend_from_slice(&elem);

    let err = axml_arsc::decode_axml_bytes(&axml)
        .expect_err("AXML START_ELEMENT with attr_size=0 and attr_count>0 must fail");
    assert!(
        matches!(err, CoreError::InvalidInput(_)),
        "expected CoreError::InvalidInput, got {err:?}"
    );
}

#[test]
fn core08_spoofed_zip_underreported_size_returns_archive_error() {
    let tmp = TempDir::new().unwrap();
    let zip_path = tmp.path().join("spoof_under.zip");
    let out_dir = tmp.path().join("out");
    fs::create_dir_all(&out_dir).unwrap();

    // Build a valid deflated ZIP whose LFH & CDH uncompressed_size is patched down to 4 bytes
    // while the actual deflated stream expands to 64 KiB of zeros.
    {
        let f = File::create(&zip_path).unwrap();
        let mut w = ZipWriter::new(f);
        w.start_file(
            "payload.txt",
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        w.write_all(&vec![b'A'; 64 * 1024]).unwrap();
        w.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    // Patch LFH uncompressed_size at offset 22..26
    raw[22..26].copy_from_slice(&4u32.to_le_bytes());
    // Patch CDH uncompressed_size (24 bytes after PK\x01\x02)
    let cd_pos = raw
        .windows(4)
        .position(|w| w == b"PK\x01\x02")
        .expect("central directory header present");
    raw[cd_pos + 24..cd_pos + 28].copy_from_slice(&4u32.to_le_bytes());
    fs::write(&zip_path, &raw).unwrap();

    let err_extract = archive::extract_archive(
        zip_path.to_str().unwrap(),
        out_dir.to_str().unwrap(),
        true,
    )
    .expect_err("spoofed under-reported ZIP must be rejected");
    assert!(
        matches!(err_extract, CoreError::Archive(_)),
        "expected CoreError::Archive (400), got {err_extract:?}"
    );

    let vfs_path = format!("{}!/payload.txt", zip_path.display());
    let err_vfs = rs_core::read_text_file(&vfs_path, None)
        .expect_err("VFS read of spoofed under-reported ZIP must be rejected");
    assert!(
        matches!(err_vfs, CoreError::Archive(_)),
        "expected CoreError::Archive (400), got {err_vfs:?}"
    );
}

