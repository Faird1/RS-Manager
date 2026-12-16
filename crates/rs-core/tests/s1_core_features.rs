use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use rs_core::CoreError;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

static ENV_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static PRIV_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn env_lock() -> &'static Mutex<()> {
    ENV_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

fn priv_lock() -> &'static Mutex<()> {
    PRIV_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

struct ScopedDataDir {
    dir: TempDir,
    prev: Option<String>,
}

impl ScopedDataDir {
    fn new() -> Self {
        let dir = TempDir::new().expect("create temp data dir");
        let prev = std::env::var("RS_MANAGER_DATA_DIR").ok();
        std::env::set_var("RS_MANAGER_DATA_DIR", dir.path());
        Self { dir, prev }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }
}

impl Drop for ScopedDataDir {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var("RS_MANAGER_DATA_DIR", v),
            None => std::env::remove_var("RS_MANAGER_DATA_DIR"),
        }
    }
}

fn create_minimal_apk(path: &Path) {
    let file = fs::File::create(path).expect("create minimal apk");
    let mut writer = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    writer
        .start_file("AndroidManifest.xml", opts)
        .expect("start manifest");
    writer
        .write_all(b"<manifest package=\"com.example.test\"/>")
        .expect("write manifest");
    writer
        .start_file("classes.dex", opts)
        .expect("start dex");
    writer
        .write_all(b"dex\n035\0stub-dex-payload")
        .expect("write dex");
    writer.finish().expect("finish apk zip");
}

// ============================================================================
// 1. Storage Analyzer & Empty Folder Cleaner
// ============================================================================

#[test]
fn test_analyze_storage_sizes_percentages_largest_and_empty_dirs() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    // Direct files: big.bin (1000 bytes), small.txt (100 bytes)
    fs::write(root.join("big.bin"), vec![0xAA; 1000]).unwrap();
    fs::write(root.join("small.txt"), vec![b'a'; 100]).unwrap();

    // Directory with nested files: media (500 + 400 = 900 bytes)
    fs::create_dir_all(root.join("media/videos")).unwrap();
    fs::write(root.join("media/img.jpg"), vec![0xBB; 500]).unwrap();
    fs::write(root.join("media/videos/clip.mp4"), vec![0xCC; 400]).unwrap();

    // Nested empty dirs: empty_chain/inner_empty + standalone_empty
    fs::create_dir_all(root.join("empty_chain/inner_empty")).unwrap();
    fs::create_dir_all(root.join("standalone_empty")).unwrap();

    let analysis = rs_core::analyze_storage(&root.to_string_lossy(), Some(2)).expect("analyze");

    assert_eq!(analysis.total_size, 2000);
    assert_eq!(analysis.total_files, 4);
    // Dirs: media, media/videos, empty_chain, empty_chain/inner_empty, standalone_empty = 5
    assert_eq!(analysis.total_dirs, 5);

    // Immediate children sorted descending: big.bin (1000), media (900), small.txt (100), empty_chain (0), standalone_empty (0)
    assert_eq!(analysis.children.len(), 5);
    assert_eq!(analysis.children[0].name, "big.bin");
    assert_eq!(analysis.children[0].size, 1000);
    assert!(!analysis.children[0].is_dir);
    assert!((analysis.children[0].percent - 50.0).abs() < 0.01);

    assert_eq!(analysis.children[1].name, "media");
    assert_eq!(analysis.children[1].size, 900);
    assert!(analysis.children[1].is_dir);
    assert_eq!(analysis.children[1].file_count, 2);
    assert!((analysis.children[1].percent - 45.0).abs() < 0.01);

    assert_eq!(analysis.children[2].name, "small.txt");
    assert_eq!(analysis.children[2].size, 100);
    assert!((analysis.children[2].percent - 5.0).abs() < 0.01);

    // Top 2 largest files: big.bin (1000), img.jpg (500)
    assert_eq!(analysis.largest_files.len(), 2);
    assert_eq!(analysis.largest_files[0].name, "big.bin");
    assert_eq!(analysis.largest_files[0].size, 1000);
    assert_eq!(analysis.largest_files[1].name, "img.jpg");
    assert_eq!(analysis.largest_files[1].size, 500);

    // Empty dirs should include inner_empty, empty_chain, and standalone_empty (3 total)
    assert_eq!(analysis.empty_dirs.len(), 3);
    assert!(analysis
        .empty_dirs
        .contains(&root.join("empty_chain/inner_empty").to_string_lossy().into_owned()));
    assert!(analysis
        .empty_dirs
        .contains(&root.join("empty_chain").to_string_lossy().into_owned()));
    assert!(analysis
        .empty_dirs
        .contains(&root.join("standalone_empty").to_string_lossy().into_owned()));
}

#[test]
fn test_analyze_storage_errors_and_symlink_safety() {
    let tmp = TempDir::new().expect("tempdir");
    let file_path = tmp.path().join("plain.txt");
    fs::write(&file_path, b"hello").unwrap();

    assert!(matches!(
        rs_core::analyze_storage("", None),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        rs_core::analyze_storage(&tmp.path().join("nope").to_string_lossy(), None),
        Err(CoreError::NotFound(_))
    ));
    assert!(matches!(
        rs_core::analyze_storage(&file_path.to_string_lossy(), None),
        Err(CoreError::InvalidInput(_))
    ));

    // Symlink pointing back to parent directory must not loop infinitely
    #[cfg(unix)]
    {
        let sub = tmp.path().join("loop_dir");
        fs::create_dir(&sub).unwrap();
        std::os::unix::fs::symlink(tmp.path(), sub.join("back_to_root")).unwrap();
        let res = rs_core::analyze_storage(&tmp.path().to_string_lossy(), None)
            .expect("symlink loop safe");
        assert!(res.total_files >= 2);
    }
}

#[test]
fn test_clean_empty_dirs_dry_run_and_bottom_up_removal() {
    let tmp = TempDir::new().expect("tempdir");
    let root = tmp.path();

    fs::create_dir_all(root.join("a/b/c")).unwrap();
    fs::create_dir_all(root.join("keep/nested_empty")).unwrap();
    fs::write(root.join("keep/file.txt"), b"stay").unwrap();

    let root_str = root.to_string_lossy().to_string();

    // 1. Dry run reports bottom-up candidates without deleting
    let dry = rs_core::clean_empty_dirs(&root_str, true).expect("dry run");
    assert_eq!(dry.len(), 4);
    // Deepest child 'c' must come before 'b' which must come before 'a'
    let pos_c = dry
        .iter()
        .position(|p| p.ends_with("a/b/c"))
        .expect("a/b/c");
    let pos_b = dry.iter().position(|p| p.ends_with("a/b")).expect("a/b");
    let pos_a = dry.iter().position(|p| p.ends_with("/a")).expect("a");
    assert!(pos_c < pos_b && pos_b < pos_a);
    assert!(root.join("a/b/c").is_dir());
    assert!(root.join("keep/nested_empty").is_dir());

    // 2. Real run removes all empty dirs while preserving root and non-empty dir
    let removed = rs_core::clean_empty_dirs(&root_str, false).expect("real clean");
    assert_eq!(removed, dry);
    assert!(root.is_dir());
    assert!(!root.join("a").exists());
    assert!(!root.join("keep/nested_empty").exists());
    assert!(root.join("keep/file.txt").is_file());

    // 3. Subsequent run finds nothing
    let second = rs_core::clean_empty_dirs(&root_str, false).expect("second clean");
    assert!(second.is_empty());
}

// ============================================================================
// 2. Custom User Bookmarks
// ============================================================================

#[test]
fn test_custom_user_bookmarks_persistence_and_merge() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let data = ScopedDataDir::new();

    let initial = rs_core::list_user_bookmarks().expect("list initial");
    assert!(initial.is_empty());

    let custom_dir = data.path().join("my_projects");
    fs::create_dir_all(&custom_dir).unwrap();
    let custom_path = custom_dir.to_string_lossy().to_string();

    // Add bookmark (with trailing slash normalization)
    let after_add =
        rs_core::add_user_bookmark("Projects", &format!("{custom_path}/")).expect("add");
    assert_eq!(after_add.len(), 1);
    assert_eq!(after_add[0].label, "Projects");
    assert_eq!(after_add[0].path, custom_path);
    assert!(data.path().join("bookmarks.json").is_file());

    // Re-adding same path updates label instead of duplicating
    let after_update = rs_core::add_user_bookmark("Workspaces", &custom_path).expect("update");
    assert_eq!(after_update.len(), 1);
    assert_eq!(after_update[0].label, "Workspaces");

    // Empty label falls back to basename
    let extra_path = data.path().join("downloads").to_string_lossy().to_string();
    let after_fallback = rs_core::add_user_bookmark("   ", &extra_path).expect("fallback label");
    assert_eq!(after_fallback.len(), 2);
    assert_eq!(after_fallback[1].label, "downloads");

    // default_bookmarks() merges user bookmarks deduplicated by path
    let merged = rs_core::default_bookmarks();
    assert!(merged
        .iter()
        .any(|b| b.path == custom_path && b.label == "Workspaces"));
    assert!(merged.iter().any(|b| b.path == extra_path));
    // Verify no duplicate paths exist in default_bookmarks()
    let unique_count: std::collections::HashSet<&str> =
        merged.iter().map(|b| b.path.as_str()).collect();
    assert_eq!(unique_count.len(), merged.len());

    // Remove bookmark
    let after_remove = rs_core::remove_user_bookmark(&custom_path).expect("remove");
    assert_eq!(after_remove.len(), 1);
    assert_eq!(after_remove[0].path, extra_path);

    // Invalid empty path rejected
    assert!(matches!(
        rs_core::add_user_bookmark("Bad", "   "),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        rs_core::remove_user_bookmark(""),
        Err(CoreError::InvalidInput(_))
    ));
}

// ============================================================================
// 3. APK Multi-Keystore Manager
// ============================================================================

#[test]
fn test_multi_keystore_generate_import_sign_and_delete() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let data = ScopedDataDir::new();

    // 1. Built-in key is always listed
    let keys0 = rs_core::list_signing_keys().expect("list builtin");
    assert_eq!(keys0.len(), 1);
    assert_eq!(keys0[0].id, "builtin-rs-manager");
    assert!(keys0[0].is_builtin);
    assert_eq!(keys0[0].sha256_fingerprint.len(), 64);
    let builtin_fp = keys0[0].sha256_fingerprint.clone();

    // 2. Generate a new pure-Rust RSA-2048 signing key
    let gen = rs_core::generate_signing_key("Release Key", "MyApp Release", "Acme Studio")
        .expect("generate key");
    assert!(!gen.is_builtin);
    assert_eq!(gen.name, "Release Key");
    assert!(gen.subject.contains("MyApp Release"));
    assert!(gen.subject.contains("Acme Studio"));
    assert_eq!(gen.sha256_fingerprint.len(), 64);
    assert_ne!(gen.sha256_fingerprint, builtin_fp);

    let key_dir = data.path().join("keystores").join(&gen.id);
    let key_pem = fs::read_to_string(key_dir.join("key.pem")).expect("read key.pem");
    let cert_pem = fs::read_to_string(key_dir.join("cert.pem")).expect("read cert.pem");
    assert!(key_pem.contains("BEGIN PRIVATE KEY"));
    assert!(cert_pem.contains("BEGIN CERTIFICATE"));

    // 3. Import an existing PEM key+cert pair
    let imported =
        rs_core::import_signing_key("Imported Copy", &key_pem, &cert_pem).expect("import key");
    assert!(!imported.is_builtin);
    assert_ne!(imported.id, gen.id);
    assert_eq!(imported.sha256_fingerprint, gen.sha256_fingerprint);

    // Invalid PEM / mismatched keypair rejected
    assert!(matches!(
        rs_core::import_signing_key("Bad", "not-a-key", &cert_pem),
        Err(CoreError::InvalidInput(_))
    ));
    let other = rs_core::generate_signing_key("Other Key", "Other", "Org").expect("gen other");
    let other_key_pem =
        fs::read_to_string(data.path().join("keystores").join(&other.id).join("key.pem")).unwrap();
    assert!(matches!(
        rs_core::import_signing_key("Mismatch", &other_key_pem, &cert_pem),
        Err(CoreError::InvalidInput(_))
    ));

    // List now has builtin + 3 user keys
    let all_keys = rs_core::list_signing_keys().expect("list all");
    assert_eq!(all_keys.len(), 4);
    assert_eq!(all_keys[0].id, "builtin-rs-manager");

    // 4. Sign APK with built-in key and with generated key ID
    let apk_dir = TempDir::new().expect("apk dir");
    let input_apk = apk_dir.path().join("app.apk");
    create_minimal_apk(&input_apk);

    let out_builtin = apk_dir.path().join("app_builtin.apk");
    let res_builtin = rs_core::sign_apk_with_key_id(
        &input_apk.to_string_lossy(),
        Some(&out_builtin.to_string_lossy()),
        "builtin-rs-manager",
    )
    .expect("sign builtin");
    assert!(res_builtin.aligned);
    assert!(res_builtin.v1_signed);
    assert!(res_builtin.v2_signed);
    assert_eq!(res_builtin.cert_sha256, builtin_fp);

    let out_custom = apk_dir.path().join("app_custom.apk");
    let res_custom = rs_core::sign_apk_with_key_id(
        &input_apk.to_string_lossy(),
        Some(&out_custom.to_string_lossy()),
        &gen.id,
    )
    .expect("sign custom");
    assert!(res_custom.aligned);
    assert!(res_custom.v1_signed);
    assert!(res_custom.v2_signed);
    assert_eq!(res_custom.cert_sha256, gen.sha256_fingerprint);

    // Unknown key ID fails with NotFound
    assert!(matches!(
        rs_core::sign_apk_with_key_id(&input_apk.to_string_lossy(), None, "nonexistent-key-id"),
        Err(CoreError::NotFound(_))
    ));

    // 5. Delete signing keys (built-in and path traversal protected)
    assert!(matches!(
        rs_core::delete_signing_key("builtin-rs-manager"),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        rs_core::delete_signing_key("../escape"),
        Err(CoreError::InvalidInput(_))
    ));

    rs_core::delete_signing_key(&gen.id).expect("delete gen");
    assert!(matches!(
        rs_core::delete_signing_key(&gen.id),
        Err(CoreError::NotFound(_))
    ));

    let remaining = rs_core::list_signing_keys().expect("list remaining");
    assert_eq!(remaining.len(), 3);
    assert!(!remaining.iter().any(|k| k.id == gen.id));
}

// ============================================================================
// 4. Developer Encoding / Hash / Format Toolbox
// ============================================================================

#[test]
fn test_toolbox_all_operations_and_errors() {
    // Base64
    let b64_enc = rs_core::transform_text("Привет, MT!", "base64_encode").unwrap();
    assert_eq!(b64_enc.operation, "base64_encode");
    assert_eq!(b64_enc.byte_length, b64_enc.output.len());
    let b64_dec =
        rs_core::transform_text(&format!("  {}\n", b64_enc.output), "base64_decode").unwrap();
    assert_eq!(b64_dec.output, "Привет, MT!");
    assert!(matches!(
        rs_core::transform_text("!!!not-base64!!!", "base64_decode"),
        Err(CoreError::InvalidInput(_))
    ));

    // Hex
    let hex_enc = rs_core::transform_text("RS-Mgr", "hex_encode").unwrap();
    assert_eq!(hex_enc.output, "52532d4d6772");
    assert_eq!(hex_enc.byte_length, 12);
    let hex_dec = rs_core::transform_text("0x52 53 2d 4d 67 72", "hex_decode").unwrap();
    assert_eq!(hex_dec.output, "RS-Mgr");
    assert!(matches!(
        rs_core::transform_text("abc", "hex_decode"),
        Err(CoreError::InvalidInput(_))
    ));

    // URL
    let url_enc = rs_core::transform_text("a+b c/d?e=Привет~1._-", "url_encode").unwrap();
    assert_eq!(
        url_enc.output,
        "a%2Bb%20c%2Fd%3Fe%3D%D0%9F%D1%80%D0%B8%D0%B2%D0%B5%D1%82~1._-"
    );
    let url_dec = rs_core::transform_text(&url_enc.output, "url_decode").unwrap();
    assert_eq!(url_dec.output, "a+b c/d?e=Привет~1._-");
    assert!(matches!(
        rs_core::transform_text("bad%2", "url_decode"),
        Err(CoreError::InvalidInput(_))
    ));

    // Hashes & CRC32 (known vectors for "hello")
    assert_eq!(
        rs_core::transform_text("hello", "md5").unwrap().output,
        "5d41402abc4b2a76b9719d911017c592"
    );
    assert_eq!(
        rs_core::transform_text("hello", "sha1").unwrap().output,
        "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d"
    );
    assert_eq!(
        rs_core::transform_text("hello", "sha256").unwrap().output,
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
    assert_eq!(
        rs_core::transform_text("hello", "crc32").unwrap().output,
        "3610a686"
    );

    // JSON pretty & minify
    let pretty = rs_core::transform_text(r#"{"b":2,"a":[1,true]}"#, "json_pretty").unwrap();
    assert!(pretty.output.contains('\n'));
    let minified = rs_core::transform_text(&pretty.output, "json_minify").unwrap();
    assert_eq!(minified.output, r#"{"a":[1,true],"b":2}"#);
    assert!(matches!(
        rs_core::transform_text("{bad json", "json_pretty"),
        Err(CoreError::InvalidInput(_))
    ));

    // Unicode escape & unescape (BMP + supplementary plane surrogate pair)
    let uni_enc = rs_core::transform_text("Hi Привет 😀", "unicode_escape").unwrap();
    assert_eq!(
        uni_enc.output,
        r"Hi \u041f\u0440\u0438\u0432\u0435\u0442 \ud83d\ude00"
    );
    let uni_dec = rs_core::transform_text(&uni_enc.output, "unicode_unescape").unwrap();
    assert_eq!(uni_dec.output, "Hi Привет 😀");
    let uni_brace = rs_core::transform_text(r"\u{1F600}", "unicode_unescape").unwrap();
    assert_eq!(uni_brace.output, "😀");
    assert!(matches!(
        rs_core::transform_text(r"\ud83d", "unicode_unescape"),
        Err(CoreError::InvalidInput(_))
    ));

    // Unix timestamp decode (seconds, ms, leap day, pre-1970)
    assert_eq!(
        rs_core::transform_text("0", "unix_timestamp_decode")
            .unwrap()
            .output,
        "1970-01-01T00:00:00Z"
    );
    assert_eq!(
        rs_core::transform_text("1700000000", "unix_timestamp_decode")
            .unwrap()
            .output,
        "2023-11-14T22:13:20Z"
    );
    assert_eq!(
        rs_core::transform_text("1700000000123", "unix_timestamp_decode")
            .unwrap()
            .output,
        "2023-11-14T22:13:20.123Z"
    );
    assert_eq!(
        rs_core::transform_text("1582934400", "unix_timestamp_decode")
            .unwrap()
            .output,
        "2020-02-29T00:00:00Z"
    );
    assert_eq!(
        rs_core::transform_text("-86400", "unix_timestamp_decode")
            .unwrap()
            .output,
        "1969-12-31T00:00:00Z"
    );
    assert!(matches!(
        rs_core::transform_text("not-a-timestamp", "unix_timestamp_decode"),
        Err(CoreError::InvalidInput(_))
    ));

    // Unknown operation
    assert!(matches!(
        rs_core::transform_text("abc", "rot13"),
        Err(CoreError::InvalidInput(_))
    ));
}

// ============================================================================
// 5. Privilege Mode
// ============================================================================

#[test]
fn test_privilege_mode_synced_with_root_mode() {
    let _guard = priv_lock().lock().unwrap_or_else(|p| p.into_inner());

    // Reset to normal
    assert_eq!(rs_core::set_privilege_mode("normal").unwrap(), "normal");
    assert_eq!(rs_core::get_privilege_mode(), "normal");
    assert!(!rs_core::get_root_mode());

    // Switch to root -> get_root_mode() == true
    assert_eq!(rs_core::set_privilege_mode("ROOT").unwrap(), "root");
    assert_eq!(rs_core::get_privilege_mode(), "root");
    assert!(rs_core::get_root_mode());

    // Switch to shizuku -> get_root_mode() == false
    assert_eq!(rs_core::set_privilege_mode("shizuku").unwrap(), "shizuku");
    assert_eq!(rs_core::get_privilege_mode(), "shizuku");
    assert!(!rs_core::get_root_mode());

    // set_root_mode syncs back to privilege_mode
    rs_core::set_root_mode(true);
    assert_eq!(rs_core::get_privilege_mode(), "root");
    assert!(rs_core::get_root_mode());

    rs_core::set_root_mode(false);
    assert_eq!(rs_core::get_privilege_mode(), "normal");
    assert!(!rs_core::get_root_mode());

    // Invalid mode rejected
    assert!(matches!(
        rs_core::set_privilege_mode("sudo"),
        Err(CoreError::InvalidInput(_))
    ));
}
