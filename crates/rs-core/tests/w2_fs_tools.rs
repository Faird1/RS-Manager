use rs_core::vfs::tools;
use rs_core::{error, models};

use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;

use error::CoreError;
use models::{BatchRenameRule, SearchQuery};
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

#[test]
fn batch_rename_template_placeholders_and_case() {
    let dir = TempDir::new().unwrap();
    let f1 = dir.path().join("photo_one.jpg");
    let f2 = dir.path().join("readme");
    fs::write(&f1, b"img").unwrap();
    fs::write(&f2, b"txt").unwrap();

    let paths = vec![
        f1.to_string_lossy().into_owned(),
        f2.to_string_lossy().into_owned(),
    ];

    let rule = BatchRenameRule {
        template: Some("{name}_{num:03}_{date}.{ext}".to_string()),
        start_index: 7,
        case_transform: Some("upper".to_string()),
        ..Default::default()
    };

    let preview = tools::batch_rename_preview(&paths, &rule).unwrap();
    assert_eq!(preview.len(), 2);
    assert!(!preview[0].conflict);
    assert!(!preview[1].conflict);
    assert!(preview[0].new_name.starts_with("PHOTO_ONE_007_"));
    assert!(preview[0].new_name.ends_with(".JPG"));
    // File without extension should not get a dangling dot.
    assert!(preview[1].new_name.starts_with("README_008_"));
    assert!(!preview[1].new_name.ends_with('.'));

    // Test title case preserving extension.
    let title_rule = BatchRenameRule {
        case_transform: Some("title".to_string()),
        ..Default::default()
    };
    let title_preview = tools::batch_rename_preview(&paths, &title_rule).unwrap();
    assert_eq!(title_preview[0].new_name, "Photo_One.jpg");
    assert_eq!(title_preview[1].new_name, "Readme");
}

#[test]
fn batch_rename_regex_and_apply() {
    let dir = TempDir::new().unwrap();
    let f1 = dir.path().join("IMG_001.JPG");
    let f2 = dir.path().join("IMG_002.JPG");
    fs::write(&f1, b"aaa").unwrap();
    fs::write(&f2, b"bbbbb").unwrap();

    let paths = vec![
        f1.to_string_lossy().into_owned(),
        f2.to_string_lossy().into_owned(),
    ];

    let rule = BatchRenameRule {
        pattern: r"IMG_(\d+)\.JPG".to_string(),
        replacement: "vacation_$1.jpg".to_string(),
        use_regex: true,
        case_transform: Some("lower".to_string()),
        ..Default::default()
    };

    let stats = tools::batch_rename_apply(&paths, &rule).unwrap();
    assert_eq!(stats.processed_files, 2);
    assert_eq!(stats.processed_dirs, 0);
    assert_eq!(stats.total_bytes, 8);

    assert!(!f1.exists());
    assert!(!f2.exists());
    assert_eq!(
        fs::read(dir.path().join("vacation_001.jpg")).unwrap(),
        b"aaa"
    );
    assert_eq!(
        fs::read(dir.path().join("vacation_002.jpg")).unwrap(),
        b"bbbbb"
    );
}

#[test]
fn batch_rename_conflict_detection_and_rejection() {
    let dir = TempDir::new().unwrap();
    let a = dir.path().join("a.txt");
    let b = dir.path().join("b.txt");
    let existing = dir.path().join("taken.txt");
    fs::write(&a, b"A").unwrap();
    fs::write(&b, b"B").unwrap();
    fs::write(&existing, b"TAKEN").unwrap();

    // Duplicate target within batch.
    let dup_rule = BatchRenameRule {
        template: Some("same.txt".to_string()),
        ..Default::default()
    };
    let paths = vec![
        a.to_string_lossy().into_owned(),
        b.to_string_lossy().into_owned(),
    ];
    let preview = tools::batch_rename_preview(&paths, &dup_rule).unwrap();
    assert!(preview[0].conflict);
    assert!(preview[1].conflict);
    assert!(matches!(
        tools::batch_rename_apply(&paths, &dup_rule),
        Err(CoreError::AlreadyExists(_))
    ));

    // Collision with pre-existing file outside the batch.
    let ext_rule = BatchRenameRule {
        pattern: "a".to_string(),
        replacement: "taken".to_string(),
        ..Default::default()
    };
    let single = vec![a.to_string_lossy().into_owned()];
    let ext_preview = tools::batch_rename_preview(&single, &ext_rule).unwrap();
    assert!(ext_preview[0].conflict);
    assert!(matches!(
        tools::batch_rename_apply(&single, &ext_rule),
        Err(CoreError::AlreadyExists(_))
    ));
    assert_eq!(fs::read(&existing).unwrap(), b"TAKEN");
}

#[test]
fn batch_rename_cyclic_swap_uses_two_phase_temp_rename() {
    let dir = TempDir::new().unwrap();
    let f1 = dir.path().join("item_1.txt");
    let f2 = dir.path().join("item_2.txt");
    fs::write(&f1, b"FIRST_CONTENT").unwrap();
    fs::write(&f2, b"SECOND_CONTENT").unwrap();

    // Passing [item_2, item_1] with start_index = 1 swaps item_2 -> item_1 and item_1 -> item_2!
    let paths = vec![
        f2.to_string_lossy().into_owned(),
        f1.to_string_lossy().into_owned(),
    ];
    let rule = BatchRenameRule {
        template: Some("item_{num}.{ext}".to_string()),
        start_index: 1,
        ..Default::default()
    };

    let preview = tools::batch_rename_preview(&paths, &rule).unwrap();
    assert_eq!(preview[0].new_name, "item_1.txt");
    assert_eq!(preview[1].new_name, "item_2.txt");
    assert!(!preview[0].conflict, "cyclic swap must not flag conflict");
    assert!(!preview[1].conflict, "cyclic swap must not flag conflict");

    let stats = tools::batch_rename_apply(&paths, &rule).unwrap();
    assert_eq!(stats.processed_files, 2);
    assert_eq!(fs::read(&f1).unwrap(), b"SECOND_CONTENT");
    assert_eq!(fs::read(&f2).unwrap(), b"FIRST_CONTENT");
}

#[test]
fn entry_properties_hashes_directory_stats_and_symlink() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("hello.txt");
    fs::write(&file, b"hello world").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();

    let props = tools::get_entry_properties(file.to_str().unwrap(), true).unwrap();
    assert_eq!(props.entry.name, "hello.txt");
    assert_eq!(props.total_files, 1);
    assert_eq!(props.total_dirs, 0);
    assert_eq!(props.total_size, 11);
    assert_eq!(props.mode_octal, "0640");
    assert!(props.uid.is_some());
    assert!(props.gid.is_some());
    assert!(props.target_path.is_none());

    let sums = props.checksums.expect("checksums should be present");
    assert_eq!(sums.size, 11);
    assert_eq!(sums.crc32, "0d4a1185");
    assert_eq!(sums.md5, "5eb63bbbe01eeed093cb22bb8f5acdc3");
    assert_eq!(sums.sha1, "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed");
    assert_eq!(
        sums.sha256,
        "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
    );

    // Without hashes.
    let props_no_hash = tools::get_entry_properties(file.to_str().unwrap(), false).unwrap();
    assert!(props_no_hash.checksums.is_none());

    // Directory recursion.
    let sub = dir.path().join("sub");
    fs::create_dir(&sub).unwrap();
    fs::write(sub.join("nested.bin"), b"12345").unwrap();
    let dir_props = tools::get_entry_properties(dir.path().to_str().unwrap(), true).unwrap();
    assert_eq!(dir_props.total_files, 2);
    assert_eq!(dir_props.total_dirs, 1);
    assert_eq!(dir_props.total_size, 16);
    assert!(dir_props.checksums.is_none());

    // Symlink target resolution.
    let link = dir.path().join("hello_link");
    let link_entry = tools::create_symlink(file.to_str().unwrap(), link.to_str().unwrap()).unwrap();
    assert!(link_entry.is_symlink);
    let link_props = tools::get_entry_properties(link.to_str().unwrap(), true).unwrap();
    assert_eq!(
        link_props.target_path.as_deref(),
        Some(file.to_str().unwrap())
    );
    assert!(link_props.checksums.is_none());
}

#[test]
fn set_permissions_single_recursive_and_skips_symlinks() {
    let dir = TempDir::new().unwrap();
    let external = TempDir::new().unwrap();

    let outside_file = external.path().join("outside.txt");
    fs::write(&outside_file, b"untouched").unwrap();
    fs::set_permissions(&outside_file, fs::Permissions::from_mode(0o600)).unwrap();

    let tree = dir.path().join("tree");
    let sub = tree.join("nested");
    fs::create_dir_all(&sub).unwrap();
    let inner_file = sub.join("script.sh");
    fs::write(&inner_file, b"#!/bin/sh\n").unwrap();
    fs::set_permissions(&inner_file, fs::Permissions::from_mode(0o644)).unwrap();

    let sym = tree.join("ext_link");
    tools::create_symlink(outside_file.to_str().unwrap(), sym.to_str().unwrap()).unwrap();

    // Single-file chmod with 3-digit octal string.
    let updated = tools::set_permissions(inner_file.to_str().unwrap(), "755", false).unwrap();
    assert_eq!(updated.permissions, "-rwxr-xr-x");

    // Recursive chmod with 4-digit octal string.
    tools::set_permissions(tree.to_str().unwrap(), "0750", true).unwrap();
    assert_eq!(
        fs::metadata(&tree).unwrap().permissions().mode() & 0o7777,
        0o750
    );
    assert_eq!(
        fs::metadata(&sub).unwrap().permissions().mode() & 0o7777,
        0o750
    );
    assert_eq!(
        fs::metadata(&inner_file).unwrap().permissions().mode() & 0o7777,
        0o750
    );
    // External symlink target MUST keep its original 0600 permissions.
    assert_eq!(
        fs::metadata(&outside_file).unwrap().permissions().mode() & 0o7777,
        0o600
    );

    // Invalid octal rejected.
    assert!(matches!(
        tools::set_permissions(inner_file.to_str().unwrap(), "999", false),
        Err(CoreError::InvalidInput(_))
    ));
}

#[test]
fn create_symlink_error_cases() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("target.txt");
    fs::write(&target, b"ok").unwrap();
    let link = dir.path().join("my_link");

    let entry = tools::create_symlink(target.to_str().unwrap(), link.to_str().unwrap()).unwrap();
    assert!(entry.is_symlink);
    assert_eq!(entry.name, "my_link");

    // Duplicate link path returns AlreadyExists.
    assert!(matches!(
        tools::create_symlink(target.to_str().unwrap(), link.to_str().unwrap()),
        Err(CoreError::AlreadyExists(_))
    ));

    // Empty inputs return InvalidInput.
    assert!(matches!(
        tools::create_symlink("", link.to_str().unwrap()),
        Err(CoreError::InvalidInput(_))
    ));
}

#[test]
fn search_entries_name_content_hex_and_archive() {
    let dir = TempDir::new().unwrap();
    let sub = dir.path().join("src");
    fs::create_dir(&sub).unwrap();

    fs::write(dir.path().join(".hidden_note.txt"), b"secret needle here").unwrap();
    fs::write(
        sub.join("main.rs"),
        "fn main() {\n    println!(\"Hello RS Manager\");\n}\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("magic.bin"),
        [0x00, 0x11, 0x50, 0x4B, 0x03, 0x04, 0xAA, 0xBB],
    )
    .unwrap();

    // Create a real APK/ZIP archive to verify `include_archives`.
    let apk_path = dir.path().join("sample.apk");
    {
        let f = File::create(&apk_path).unwrap();
        let mut zip = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        zip.start_file("AndroidManifest.xml", opts).unwrap();
        zip.write_all(b"<manifest/>").unwrap();
        zip.start_file("res/layout/activity_main.xml", opts)
            .unwrap();
        zip.write_all(b"<LinearLayout/>").unwrap();
        zip.finish().unwrap();
    }

    // 1. Name glob search (hidden excluded by default).
    let glob_hits = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        name_pattern: Some("*.txt".to_string()),
        include_hidden: false,
        ..Default::default()
    })
    .unwrap();
    assert!(glob_hits.is_empty());

    let hidden_hits = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        name_pattern: Some("*.txt".to_string()),
        include_hidden: true,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(hidden_hits.len(), 1);
    assert_eq!(hidden_hits[0].entry.name, ".hidden_note.txt");

    // 2. Content search (case-insensitive) returning matched_line & snippet.
    let content_hits = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        content_query: Some("rs manager".to_string()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(content_hits.len(), 1);
    assert_eq!(content_hits[0].entry.name, "main.rs");
    assert_eq!(content_hits[0].matched_line, Some(2));
    assert!(content_hits[0]
        .snippet
        .as_deref()
        .unwrap()
        .contains("Hello RS Manager"));

    // 3. Hex search (spaced uppercase AND compact lowercase).
    let hex_hits = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        name_pattern: Some("*.bin".to_string()),
        hex_query: Some("50 4B 03 04".to_string()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(hex_hits.len(), 1);
    assert_eq!(hex_hits[0].entry.name, "magic.bin");
    assert!(hex_hits[0]
        .snippet
        .as_deref()
        .unwrap()
        .starts_with("0x00000002:"));

    let hex_compact = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        name_pattern: Some("*.bin".to_string()),
        hex_query: Some("504b0304".to_string()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(hex_compact.len(), 1);

    // 4. Archive entry name search (`include_archives = true`).
    let archive_hits = tools::search_entries(&SearchQuery {
        root_path: dir.path().to_string_lossy().into_owned(),
        name_pattern: Some("AndroidManifest".to_string()),
        include_archives: true,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(archive_hits.len(), 1);
    assert_eq!(archive_hits[0].entry.name, "AndroidManifest.xml");
    assert!(archive_hits[0]
        .entry
        .path
        .ends_with("sample.apk!/AndroidManifest.xml"));
}

#[test]
fn diff_text_files_identical_modified_and_binary() {
    let dir = TempDir::new().unwrap();
    let left = dir.path().join("left.txt");
    let right = dir.path().join("right.txt");
    let same = dir.path().join("same.txt");
    let bin = dir.path().join("bin.dat");

    fs::write(&left, "alpha\nbeta\ngamma\n").unwrap();
    fs::write(&same, "alpha\nbeta\ngamma\n").unwrap();
    fs::write(&right, "alpha\nBETA_CHANGED\ngamma\ndelta\n").unwrap();
    fs::write(&bin, [0x00, 0xFF, 0xFE, 0x01]).unwrap();

    let identical = tools::diff_text_files(left.to_str().unwrap(), same.to_str().unwrap()).unwrap();
    assert!(identical.is_identical);
    assert_eq!(identical.additions, 0);
    assert_eq!(identical.deletions, 0);
    assert_eq!(identical.lines.len(), 3);
    assert!(identical.lines.iter().all(|l| l.kind == "equal"));

    let changed = tools::diff_text_files(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();
    assert!(!changed.is_identical);
    assert_eq!(changed.additions, 2);
    assert_eq!(changed.deletions, 1);
    assert!(changed
        .lines
        .iter()
        .any(|l| l.kind == "delete" && l.content == "beta" && l.left_line == Some(2)));
    assert!(changed
        .lines
        .iter()
        .any(|l| l.kind == "add" && l.content == "BETA_CHANGED" && l.right_line == Some(2)));
    assert!(changed
        .lines
        .iter()
        .any(|l| l.kind == "add" && l.content == "delta" && l.right_line == Some(4)));

    assert!(matches!(
        tools::diff_text_files(left.to_str().unwrap(), bin.to_str().unwrap()),
        Err(CoreError::BinaryFile(_))
    ));
}

#[test]
fn diff_directories_reports_all_statuses_including_same_size_hash_diff() {
    let left = TempDir::new().unwrap();
    let right = TempDir::new().unwrap();

    fs::create_dir(left.path().join("sub")).unwrap();
    fs::create_dir(right.path().join("sub")).unwrap();

    // Identical file.
    fs::write(left.path().join("same.txt"), b"identical").unwrap();
    fs::write(right.path().join("same.txt"), b"identical").unwrap();

    // Modified file with DIFFERENT size.
    fs::write(left.path().join("size_diff.txt"), b"short").unwrap();
    fs::write(right.path().join("size_diff.txt"), b"much longer text").unwrap();

    // Modified file with IDENTICAL size (must detect via SHA-256).
    fs::write(left.path().join("sub/hash_diff.txt"), b"AAAA").unwrap();
    fs::write(right.path().join("sub/hash_diff.txt"), b"BBBB").unwrap();

    // Left-only & right-only.
    fs::write(left.path().join("only_left.txt"), b"L").unwrap();
    fs::write(right.path().join("only_right.txt"), b"R").unwrap();

    let items =
        tools::diff_directories(left.path().to_str().unwrap(), right.path().to_str().unwrap())
            .unwrap();

    let by_rel = |rel: &str| {
        items
            .iter()
            .find(|i| i.relative_path == rel)
            .unwrap_or_else(|| panic!("missing diff entry for {rel}"))
    };

    assert_eq!(by_rel("same.txt").status, "same");
    assert_eq!(by_rel("size_diff.txt").status, "modified");
    assert_eq!(by_rel("sub").status, "same");
    assert!(by_rel("sub").is_dir);
    assert_eq!(by_rel("sub/hash_diff.txt").status, "modified");
    assert_eq!(by_rel("sub/hash_diff.txt").left_size, Some(4));
    assert_eq!(by_rel("sub/hash_diff.txt").right_size, Some(4));
    assert_eq!(by_rel("only_left.txt").status, "left_only");
    assert_eq!(by_rel("only_left.txt").right_size, None);
    assert_eq!(by_rel("only_right.txt").status, "right_only");
    assert_eq!(by_rel("only_right.txt").left_size, None);
}

#[test]
fn run_root_helper_validates_empty_and_handles_non_root() {
    assert!(matches!(
        tools::run_root_helper("   "),
        Err(CoreError::InvalidInput(_))
    ));

    // In a non-root sandbox, invoking `su -c` either succeeds (if root) or fails cleanly with
    // PermissionDenied / Unsupported (never panics).
    match tools::run_root_helper("true") {
        Ok(_)
        | Err(CoreError::PermissionDenied(_))
        | Err(CoreError::Unsupported(_)) => {}
        Err(other) => panic!("unexpected error from run_root_helper: {other:?}"),
    }
}
