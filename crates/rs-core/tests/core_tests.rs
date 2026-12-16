use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use rs_core::{
    copy_entries, create_dir, create_file, default_bookmarks, delete_entries, list_dir,
    move_entries, read_text_file, rename_entry, write_text_file, ApiError, CoreError, DirListing,
    FileEntry, FsBackend, LocalFs, OpStats, SortBy, TextDocument,
};
use tempfile::TempDir;

#[test]
fn bookmarks_include_tmp_and_root_without_duplicates() {
    let bookmarks = default_bookmarks();
    assert!(bookmarks.iter().any(|b| b.path == "/"));
    assert!(bookmarks.iter().any(|b| b.path == "/tmp"));

    let unique: std::collections::HashSet<&str> =
        bookmarks.iter().map(|b| b.path.as_str()).collect();
    assert_eq!(unique.len(), bookmarks.len());
}

#[test]
fn list_dir_resolves_default_and_handles_hidden_and_sorting() {
    let default_listing = list_dir(None, false, SortBy::Name).unwrap();
    assert!(!default_listing.current_path.is_empty());

    let empty_listing = list_dir(Some(""), false, SortBy::Name).unwrap();
    assert_eq!(empty_listing.current_path, default_listing.current_path);

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    fs::create_dir(root.join("zeta_dir")).unwrap();
    fs::create_dir(root.join("Alpha_dir")).unwrap();
    fs::create_dir(root.join(".hidden_dir")).unwrap();

    fs::write(root.join(".hidden_file"), "secret").unwrap();
    fs::write(root.join("b.txt"), "12").unwrap();
    fs::write(root.join("a.rs"), "12345").unwrap();
    fs::write(root.join("C.MD"), "1").unwrap();

    // Without hidden
    let listing = list_dir(Some(root.to_str().unwrap()), false, SortBy::Name).unwrap();
    assert_eq!(listing.current_path, root.to_string_lossy());
    assert!(listing.parent_path.is_some());

    let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["Alpha_dir", "zeta_dir", "a.rs", "b.txt", "C.MD"]
    );
    assert!(listing.entries[0].is_dir);
    assert!(listing.entries[1].is_dir);
    assert!(!listing.entries[2].is_dir);
    assert_eq!(listing.entries[2].extension.as_deref(), Some("rs"));
    assert_eq!(listing.entries[4].extension.as_deref(), Some("MD"));

    #[cfg(unix)]
    {
        assert!(listing.entries[0].permissions.starts_with('d'));
        assert_eq!(listing.entries[0].permissions.len(), 10);
        assert!(listing.entries[2].permissions.starts_with('-'));
        assert_eq!(listing.entries[2].permissions.len(), 10);
    }

    // With hidden
    let with_hidden = list_dir(Some(root.to_str().unwrap()), true, SortBy::Name).unwrap();
    let hidden_names: Vec<&str> = with_hidden
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert!(hidden_names.contains(&".hidden_dir"));
    assert!(hidden_names.contains(&".hidden_file"));

    // SortBy::Size (dirs first, then files descending by size)
    let by_size = list_dir(Some(root.to_str().unwrap()), false, SortBy::Size).unwrap();
    let size_names: Vec<&str> = by_size.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        size_names,
        vec!["Alpha_dir", "zeta_dir", "a.rs", "b.txt", "C.MD"]
    );

    // SortBy::Kind (dirs first, then extension case-insensitive: md < rs < txt)
    let by_kind = list_dir(Some(root.to_str().unwrap()), false, SortBy::Kind).unwrap();
    let kind_names: Vec<&str> = by_kind.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        kind_names,
        vec!["Alpha_dir", "zeta_dir", "C.MD", "a.rs", "b.txt"]
    );
}

#[test]
fn list_dir_sorts_by_modified_descending() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let old_file = root.join("old.txt");
    let new_file = root.join("new.txt");
    fs::write(&old_file, "old").unwrap();
    fs::write(&new_file, "new").unwrap();

    let now = SystemTime::now();
    let old_time = now - Duration::from_secs(3600);
    fs::File::options()
        .write(true)
        .open(&old_file)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    fs::File::options()
        .write(true)
        .open(&new_file)
        .unwrap()
        .set_modified(now)
        .unwrap();

    let listing = list_dir(Some(root.to_str().unwrap()), false, SortBy::Modified).unwrap();
    let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["new.txt", "old.txt"]);
}

#[test]
fn list_dir_root_has_no_parent_and_errors_on_missing_or_file() {
    let root_listing = list_dir(Some("/"), false, SortBy::Name).unwrap();
    assert_eq!(root_listing.current_path, "/");
    assert_eq!(root_listing.parent_path, None);

    let tmp = TempDir::new().unwrap();
    let missing = tmp.path().join("does_not_exist");
    assert!(matches!(
        list_dir(Some(missing.to_str().unwrap()), false, SortBy::Name),
        Err(CoreError::NotFound(_))
    ));

    let file = tmp.path().join("file.txt");
    fs::write(&file, "x").unwrap();
    assert!(matches!(
        list_dir(Some(file.to_str().unwrap()), false, SortBy::Name),
        Err(CoreError::InvalidInput(_))
    ));
}

#[test]
fn cyrillic_utf8_filenames_and_contents_roundtrip() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_str().unwrap();

    let dir_entry = create_dir(root, "Документы").unwrap();
    assert!(dir_entry.is_dir);
    assert_eq!(dir_entry.name, "Документы");

    let file_entry = create_file(&dir_entry.path, "Заметка_тест.txt").unwrap();
    assert_eq!(file_entry.name, "Заметка_тест.txt");
    assert_eq!(file_entry.extension.as_deref(), Some("txt"));

    let text = "Привет, мир!\nСтрока с кириллицей и эмодзи 🚀.";
    let written = write_text_file(&file_entry.path, text).unwrap();
    assert_eq!(written.size, text.len() as u64);

    let doc = read_text_file(&file_entry.path, None).unwrap();
    assert!(!doc.is_binary);
    assert!(!doc.truncated);
    assert_eq!(doc.name, "Заметка_тест.txt");
    assert_eq!(doc.content, text);

    let renamed = rename_entry(&file_entry.path, "Финал_отчёт.md").unwrap();
    assert_eq!(renamed.name, "Финал_отчёт.md");
    assert_eq!(renamed.extension.as_deref(), Some("md"));

    let listing = list_dir(Some(&dir_entry.path), false, SortBy::Name).unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "Финал_отчёт.md");
}

#[test]
fn copy_entries_recursive_overwrite_and_self_descendant_checks() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let src = root.join("src");
    let sub = src.join("sub");
    let deep = sub.join("deep");
    fs::create_dir_all(&deep).unwrap();
    fs::write(src.join("a.txt"), "hello").unwrap();
    fs::write(deep.join("b.txt"), "world!!").unwrap();

    // Sibling whose name shares prefix with `src` must be allowed
    let src_backup = root.join("src_backup");
    fs::create_dir(&src_backup).unwrap();

    let stats = copy_entries(
        &[src.to_string_lossy().into_owned()],
        src_backup.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(stats.processed_dirs, 3);
    assert_eq!(stats.processed_files, 2);
    assert_eq!(stats.total_bytes, 12);
    assert_eq!(
        fs::read_to_string(src_backup.join("src/sub/deep/b.txt")).unwrap(),
        "world!!"
    );

    // Self-copy rejection
    assert!(matches!(
        copy_entries(
            &[src.to_string_lossy().into_owned()],
            src.to_str().unwrap(),
            false
        ),
        Err(CoreError::InvalidInput(_))
    ));

    // Descendant copy rejection
    assert!(matches!(
        copy_entries(
            &[src.to_string_lossy().into_owned()],
            deep.to_str().unwrap(),
            true
        ),
        Err(CoreError::InvalidInput(_))
    ));

    // Overwrite = false -> AlreadyExists
    assert!(matches!(
        copy_entries(
            &[src.to_string_lossy().into_owned()],
            src_backup.to_str().unwrap(),
            false
        ),
        Err(CoreError::AlreadyExists(_))
    ));

    // Overwrite = true -> succeeds and updates changed file
    fs::write(src.join("a.txt"), "updated").unwrap();
    let overwrite_stats = copy_entries(
        &[src.to_string_lossy().into_owned()],
        src_backup.to_str().unwrap(),
        true,
    )
    .unwrap();
    assert_eq!(overwrite_stats.processed_files, 2);
    assert_eq!(
        fs::read_to_string(src_backup.join("src/a.txt")).unwrap(),
        "updated"
    );
}

#[test]
fn move_entries_file_dir_overwrite_and_error_cases() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let src_dir = root.join("move_src");
    let nested = src_dir.join("nested");
    let target = root.join("target");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(&target).unwrap();
    fs::write(src_dir.join("top.txt"), "abc").unwrap();
    fs::write(nested.join("inner.txt"), "defgh").unwrap();

    // Move dir into itself or descendant blocked
    assert!(matches!(
        move_entries(
            &[src_dir.to_string_lossy().into_owned()],
            src_dir.to_str().unwrap(),
            false
        ),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        move_entries(
            &[src_dir.to_string_lossy().into_owned()],
            nested.to_str().unwrap(),
            true
        ),
        Err(CoreError::InvalidInput(_))
    ));

    // Move missing source -> NotFound
    assert!(matches!(
        move_entries(
            &[root.join("missing").to_string_lossy().into_owned()],
            target.to_str().unwrap(),
            false
        ),
        Err(CoreError::NotFound(_))
    ));

    // Move directory cleanly
    let stats = move_entries(
        &[src_dir.to_string_lossy().into_owned()],
        target.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(stats.processed_dirs, 2);
    assert_eq!(stats.processed_files, 2);
    assert_eq!(stats.total_bytes, 8);
    assert!(!src_dir.exists());
    assert_eq!(
        fs::read_to_string(target.join("move_src/nested/inner.txt")).unwrap(),
        "defgh"
    );

    // Conflict handling with overwrite=false and overwrite=true
    let f1 = root.join("item.txt");
    let f2 = target.join("item.txt");
    fs::write(&f1, "new_version").unwrap();
    fs::write(&f2, "old_version").unwrap();

    assert!(matches!(
        move_entries(
            &[f1.to_string_lossy().into_owned()],
            target.to_str().unwrap(),
            false
        ),
        Err(CoreError::AlreadyExists(_))
    ));
    assert!(f1.exists());
    assert_eq!(fs::read_to_string(&f2).unwrap(), "old_version");

    let file_stats = move_entries(
        &[f1.to_string_lossy().into_owned()],
        target.to_str().unwrap(),
        true,
    )
    .unwrap();
    assert_eq!(file_stats.processed_files, 1);
    assert_eq!(file_stats.total_bytes, 11);
    assert!(!f1.exists());
    assert_eq!(fs::read_to_string(&f2).unwrap(), "new_version");
}

#[cfg(unix)]
#[test]
fn delete_entries_preserves_symlink_target_directory_contents() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let real_target = root.join("real_target");
    fs::create_dir(&real_target).unwrap();
    let precious = real_target.join("precious.txt");
    fs::write(&precious, "do not delete").unwrap();

    let link_path = root.join("link_to_dir");
    symlink(&real_target, &link_path).unwrap();

    // Verify list_dir formats symlink permissions as l...
    let listing = list_dir(Some(root.to_str().unwrap()), false, SortBy::Name).unwrap();
    let link_entry = listing
        .entries
        .iter()
        .find(|e| e.name == "link_to_dir")
        .unwrap();
    assert!(link_entry.is_symlink);
    assert!(link_entry.is_dir);
    assert!(link_entry.permissions.starts_with('l'));

    // Delete ONLY the symlink directly
    let stats = delete_entries(&[link_path.to_string_lossy().into_owned()]).unwrap();
    assert_eq!(stats.processed_files, 1);
    assert_eq!(stats.processed_dirs, 0);
    assert!(!link_path.exists());
    assert!(real_target.exists());
    assert_eq!(fs::read_to_string(&precious).unwrap(), "do not delete");

    // Also verify deleting a directory containing a symlink does NOT follow the symlink
    let container = root.join("container");
    fs::create_dir(&container).unwrap();
    let nested_link = container.join("nested_link");
    symlink(&real_target, &nested_link).unwrap();

    let container_stats = delete_entries(&[container.to_string_lossy().into_owned()]).unwrap();
    assert_eq!(container_stats.processed_dirs, 1);
    assert_eq!(container_stats.processed_files, 1);
    assert!(!container.exists());
    assert!(real_target.exists());
    assert_eq!(fs::read_to_string(&precious).unwrap(), "do not delete");
}

#[test]
fn create_and_rename_validate_names_and_conflicts() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_str().unwrap();

    for bad in ["", "   ", ".", "..", "a/b", "a\\b", "bad\0name"] {
        assert!(
            matches!(create_dir(root, bad), Err(CoreError::InvalidInput(_))),
            "expected InvalidInput for create_dir({bad:?})"
        );
        assert!(
            matches!(create_file(root, bad), Err(CoreError::InvalidInput(_))),
            "expected InvalidInput for create_file({bad:?})"
        );
    }

    let d = create_dir(root, "folder").unwrap();
    assert!(matches!(
        create_dir(root, "folder"),
        Err(CoreError::AlreadyExists(_))
    ));
    assert!(matches!(
        create_file(root, "folder"),
        Err(CoreError::AlreadyExists(_))
    ));

    let f = create_file(root, "notes.txt").unwrap();
    assert!(matches!(
        create_file(root, "notes.txt"),
        Err(CoreError::AlreadyExists(_))
    ));

    for bad in ["", ".", "..", "x/y", "x\\y"] {
        assert!(matches!(
            rename_entry(&f.path, bad),
            Err(CoreError::InvalidInput(_))
        ));
    }

    // Renaming onto an existing entry must fail with AlreadyExists
    assert!(matches!(
        rename_entry(&f.path, "folder"),
        Err(CoreError::AlreadyExists(_))
    ));
    assert!(Path::new(&f.path).exists());

    let renamed = rename_entry(&f.path, "renamed.txt").unwrap();
    assert_eq!(renamed.name, "renamed.txt");
    assert!(!Path::new(&f.path).exists());
    assert!(Path::new(&renamed.path).exists());

    let renamed_dir = rename_entry(&d.path, "folder2").unwrap();
    assert!(renamed_dir.is_dir);
    assert_eq!(renamed_dir.name, "folder2");
}

#[test]
fn read_text_file_detects_binary_and_formats_hex_preview() {
    let tmp = TempDir::new().unwrap();

    // Small binary with NUL byte
    let bin_small = tmp.path().join("small.bin");
    fs::write(&bin_small, b"\x7fELF\x00\x01\x02Hello").unwrap();
    let doc_small = read_text_file(bin_small.to_str().unwrap(), None).unwrap();
    assert!(doc_small.is_binary);
    assert!(!doc_small.truncated);
    assert_eq!(doc_small.size, 12);
    assert!(doc_small.content.is_empty());
    let hex_small = doc_small.hex_preview.unwrap();
    assert!(hex_small.contains("7f 45 4c 46 00 01 02"));
    assert!(hex_small.contains("|.ELF...Hello|"));

    // Large binary (> 256 bytes) with invalid UTF-8 and no NUL
    let bin_large = tmp.path().join("large.apk");
    let bytes: Vec<u8> = (0..512)
        .map(|i| if i == 10 { 0xff } else { b'A' })
        .collect();
    fs::write(&bin_large, &bytes).unwrap();
    let doc_large = read_text_file(bin_large.to_str().unwrap(), None).unwrap();
    assert!(doc_large.is_binary);
    assert!(doc_large.truncated);
    assert_eq!(doc_large.size, 512);
    let hex_large = doc_large.hex_preview.unwrap();
    assert_eq!(hex_large.lines().count(), 16);
    assert!(hex_large.contains("000000f0  "));

    // Reject directories
    assert!(matches!(
        read_text_file(tmp.path().to_str().unwrap(), None),
        Err(CoreError::InvalidInput(_))
    ));
}

#[test]
fn read_text_file_truncates_utf8_cleanly_on_multibyte_boundaries() {
    let tmp = TempDir::new().unwrap();

    // Case 1: Cyrillic (2 bytes per char) with max_bytes cutting mid-character
    let cyr_path = tmp.path().join("cyrillic.txt");
    let cyr = "Приветмир"; // 18 bytes, 9 chars * 2 bytes
    fs::write(&cyr_path, cyr).unwrap();

    // max_bytes = 5 lands inside 'и' (bytes 4..6)
    let doc = read_text_file(cyr_path.to_str().unwrap(), Some(5)).unwrap();
    assert!(!doc.is_binary);
    assert!(doc.truncated);
    assert_eq!(doc.size, 18);
    assert_eq!(doc.content, "Пр");
    assert!(doc.hex_preview.is_none());

    // Case 2: 4-byte emoji split across both max_bytes AND 8 KiB + 4 inspect boundary
    let emoji_path = tmp.path().join("emojis.txt");
    // 1 ASCII byte + 2500 * 4-byte emojis = 10,001 bytes
    // Inspect buffer reads 8192 + 4 = 8196 bytes, which splits emoji #2049 cleanly (1 + 2048*4 = 8193..8197)!
    let mut big_utf8 = String::from("a");
    for _ in 0..2500 {
        big_utf8.push('😀');
    }
    fs::write(&emoji_path, &big_utf8).unwrap();

    // Cut inside the first emoji (1 + 2 bytes = 3)
    let doc_small_cut = read_text_file(emoji_path.to_str().unwrap(), Some(3)).unwrap();
    assert!(!doc_small_cut.is_binary);
    assert!(doc_small_cut.truncated);
    assert_eq!(doc_small_cut.content, "a");

    // Cut near 8200 (also splits inside a 4-byte emoji at buffer boundary)
    let doc_big_cut = read_text_file(emoji_path.to_str().unwrap(), Some(8194)).unwrap();
    assert!(!doc_big_cut.is_binary);
    assert!(doc_big_cut.truncated);
    assert_eq!(doc_big_cut.content.len(), 8193);
    assert!(doc_big_cut.content.starts_with("a😀"));
}

#[test]
fn api_error_maps_all_variants_and_sort_by_serde() {
    let cases = vec![
        (CoreError::NotFound("x".into()), "not_found"),
        (CoreError::PermissionDenied("x".into()), "permission_denied"),
        (CoreError::AlreadyExists("x".into()), "already_exists"),
        (CoreError::InvalidInput("x".into()), "invalid_input"),
        (CoreError::BinaryFile("x".into()), "binary_file"),
        (
            CoreError::FileTooLarge {
                size: 100,
                limit: 50,
            },
            "file_too_large",
        ),
        (
            CoreError::Io(std::io::Error::other("disk error")),
            "io_error",
        ),
    ];

    for (err, expected_code) in cases {
        let api_err = ApiError::from(err);
        assert_eq!(api_err.code, expected_code);
        assert!(!api_err.message.is_empty());
    }

    assert_eq!(serde_json::to_string(&SortBy::Name).unwrap(), "\"name\"");
    assert_eq!(serde_json::to_string(&SortBy::Size).unwrap(), "\"size\"");
    assert_eq!(
        serde_json::to_string(&SortBy::Modified).unwrap(),
        "\"modified\""
    );
    assert_eq!(serde_json::to_string(&SortBy::Kind).unwrap(), "\"kind\"");
    assert_eq!(
        serde_json::from_str::<SortBy>("\"modified\"").unwrap(),
        SortBy::Modified
    );
}

#[test]
fn fs_backend_trait_object_works_with_local_fs() {
    let backend: &dyn FsBackend = &LocalFs::new();
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_str().unwrap();

    let created: FileEntry = backend.create_file(root, "trait.txt").unwrap();
    backend.write_text_file(&created.path, "trait ok").unwrap();
    let doc: TextDocument = backend.read_text_file(&created.path, None).unwrap();
    assert_eq!(doc.content, "trait ok");

    let listing: DirListing = backend.list_dir(Some(root), false, SortBy::Name).unwrap();
    assert_eq!(listing.entries.len(), 1);

    let stats: OpStats = backend.delete_entries(&[created.path]).unwrap();
    assert_eq!(stats.processed_files, 1);

    let json = ApiError::from(CoreError::NotFound("missing".into())).to_json();
    assert!(json.contains("\"code\":\"not_found\""));
}

#[test]
fn empty_file_and_write_on_dir_edge_cases() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let empty = root.join("empty.txt");
    fs::write(&empty, "").unwrap();
    let doc = read_text_file(empty.to_str().unwrap(), None).unwrap();
    assert!(!doc.is_binary);
    assert!(!doc.truncated);
    assert_eq!(doc.size, 0);
    assert_eq!(doc.content, "");
    assert!(doc.hex_preview.is_none());

    assert!(matches!(
        write_text_file(root.to_str().unwrap(), "nope"),
        Err(CoreError::InvalidInput(_))
    ));
}

#[cfg(unix)]
#[test]
fn copy_preserves_symlinks_and_move_merges_existing_dir_on_overwrite() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let real = root.join("real");
    fs::create_dir(&real).unwrap();
    fs::write(real.join("data.txt"), "keep").unwrap();

    let src = root.join("src");
    fs::create_dir(&src).unwrap();
    symlink(&real, src.join("link")).unwrap();

    let dest_parent = root.join("dest_parent");
    fs::create_dir(&dest_parent).unwrap();
    copy_entries(
        &[src.to_string_lossy().into_owned()],
        dest_parent.to_str().unwrap(),
        false,
    )
    .unwrap();

    let copied_link = dest_parent.join("src/link");
    assert!(fs::symlink_metadata(&copied_link)
        .unwrap()
        .file_type()
        .is_symlink());

    // Move directory onto existing directory with overwrite=true merges contents
    let merge_src = root.join("merge_box");
    fs::create_dir(&merge_src).unwrap();
    fs::write(merge_src.join("from_src.txt"), "new").unwrap();
    fs::write(merge_src.join("shared.txt"), "src_wins").unwrap();

    let merge_target_parent = root.join("merge_target");
    let existing_dest = merge_target_parent.join("merge_box");
    fs::create_dir_all(&existing_dest).unwrap();
    fs::write(existing_dest.join("stay.txt"), "kept").unwrap();
    fs::write(existing_dest.join("shared.txt"), "old").unwrap();

    move_entries(
        &[merge_src.to_string_lossy().into_owned()],
        merge_target_parent.to_str().unwrap(),
        true,
    )
    .unwrap();

    assert!(!merge_src.exists());
    assert_eq!(
        fs::read_to_string(existing_dest.join("stay.txt")).unwrap(),
        "kept"
    );
    assert_eq!(
        fs::read_to_string(existing_dest.join("from_src.txt")).unwrap(),
        "new"
    );
    assert_eq!(
        fs::read_to_string(existing_dest.join("shared.txt")).unwrap(),
        "src_wins"
    );
}

#[test]
fn unified_vfs_routes_archive_virtual_paths_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let src_dir = root.join("src");
    fs::create_dir(&src_dir).unwrap();
    let src_file = src_dir.join("hello.txt");
    fs::write(&src_file, "initial archive content").unwrap();

    let zip_path = root.join("bundle.zip");
    let zip_str = zip_path.to_str().unwrap();
    let created = rs_core::create_archive(
        &[src_file.to_string_lossy().into_owned()],
        zip_str,
        rs_core::ArchiveFormat::Zip,
    )
    .unwrap();
    assert_eq!(created.name, "bundle.zip");

    // 1. list_dir inside archive
    let vfs_root = format!("{zip_str}!/");
    let listing = list_dir(Some(&vfs_root), false, SortBy::Name).unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "hello.txt");

    // 2. read_text_file & write_text_file inside archive
    let vfs_hello = format!("{zip_str}!/hello.txt");
    let doc = read_text_file(&vfs_hello, None).unwrap();
    assert_eq!(doc.content, "initial archive content");

    write_text_file(&vfs_hello, "updated via unified VFS").unwrap();
    let doc2 = read_text_file(&vfs_hello, None).unwrap();
    assert_eq!(doc2.content, "updated via unified VFS");

    // 3. create_dir & create_file inside archive
    let dir_entry = create_dir(&vfs_root, "notes").unwrap();
    assert!(dir_entry.is_dir);
    let created_file = create_file(&dir_entry.path, "todo.txt").unwrap();
    assert_eq!(created_file.name, "todo.txt");
    assert!(matches!(
        create_file(&dir_entry.path, "todo.txt"),
        Err(CoreError::AlreadyExists(_))
    ));
    write_text_file(&created_file.path, "buy milk").unwrap();

    // 4. rename_entry inside archive
    let renamed = rename_entry(&created_file.path, "tasks.txt").unwrap();
    assert_eq!(renamed.name, "tasks.txt");
    assert_eq!(read_text_file(&renamed.path, None).unwrap().content, "buy milk");

    // 5. copy_entries: local -> archive and archive -> local
    let local_extra = root.join("extra.txt");
    fs::write(&local_extra, "from local").unwrap();
    let add_stats = copy_entries(
        &[local_extra.to_string_lossy().into_owned()],
        &dir_entry.path,
        false,
    )
    .unwrap();
    assert_eq!(add_stats.processed_files, 1);
    assert_eq!(
        read_text_file(&format!("{zip_str}!/notes/extra.txt"), None)
            .unwrap()
            .content,
        "from local"
    );

    let extract_dir = root.join("extracted");
    fs::create_dir(&extract_dir).unwrap();
    let ext_stats = copy_entries(
        std::slice::from_ref(&vfs_hello),
        extract_dir.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(ext_stats.processed_files, 1);
    assert_eq!(
        fs::read_to_string(extract_dir.join("hello.txt")).unwrap(),
        "updated via unified VFS"
    );

    // 6. move_entries: archive -> local (extract + delete from archive)
    let move_out = root.join("moved_out");
    fs::create_dir(&move_out).unwrap();
    let mv_stats = move_entries(
        std::slice::from_ref(&renamed.path),
        move_out.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(mv_stats.processed_files, 1);
    assert_eq!(
        fs::read_to_string(move_out.join("tasks.txt")).unwrap(),
        "buy milk"
    );
    assert!(matches!(
        read_text_file(&renamed.path, None),
        Err(CoreError::NotFound(_))
    ));

    // 7. delete_entries inside archive
    let del_stats = delete_entries(std::slice::from_ref(&vfs_hello)).unwrap();
    assert_eq!(del_stats.processed_files, 1);
    assert!(matches!(
        read_text_file(&vfs_hello, None),
        Err(CoreError::NotFound(_))
    ));

    // 8. net:// path validation through unified VFS
    assert!(matches!(
        list_dir(Some("net:///missing_id"), false, SortBy::Name),
        Err(CoreError::InvalidInput(_))
    ));
    assert!(matches!(
        list_dir(Some("net://nonexistent_conn/"), false, SortBy::Name),
        Err(CoreError::NotFound(_))
    ));
}

#[test]
fn apk_edit_metadata_auto_sign_produces_signed_aligned_apk() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("demo.apk");
    let out_path = tmp.path().join("demo_cloned.apk");

    let manifest_xml = r#"<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.orig" android:versionCode="1" android:versionName="1.0">
    <application android:label="OrigApp" />
</manifest>"#;
    let axml_bytes = rs_core::apk::axml_arsc::encode_axml_bytes(manifest_xml).unwrap();

    {
        let file = fs::File::create(&apk_path).unwrap();
        let mut writer = ZipWriter::new(file);
        writer
            .start_file(
                "AndroidManifest.xml",
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        writer.write_all(&axml_bytes).unwrap();
        writer.finish().unwrap();
    }

    let req = rs_core::ApkEditMetaRequest {
        apk_path: apk_path.to_string_lossy().into_owned(),
        output_path: Some(out_path.to_string_lossy().into_owned()),
        new_package_name: Some("com.example.cloned".to_string()),
        new_app_label: Some("ClonedApp".to_string()),
        new_version_name: Some("2.0".to_string()),
        new_version_code: Some(2),
        debuggable: Some(true),
        auto_sign: true,
    };

    let sign_res = rs_core::edit_apk_metadata(&req).unwrap();
    assert!(sign_res.aligned);
    assert!(sign_res.v1_signed);
    assert!(sign_res.v2_signed);
    assert!(!sign_res.cert_sha256.is_empty());

    let info = rs_core::inspect_apk(out_path.to_str().unwrap()).unwrap();
    assert_eq!(info.package_name, "com.example.cloned");
    assert_eq!(info.app_label.as_deref(), Some("ClonedApp"));
    assert_eq!(info.version_name.as_deref(), Some("2.0"));
    assert_eq!(info.version_code, Some(2));
    let sig = info.signature.expect("auto-signed APK must have signature");
    assert!(sig.signature_schemes.iter().any(|s| s.contains("v1")));
    assert!(sig.signature_schemes.iter().any(|s| s.contains("v2")));
}
