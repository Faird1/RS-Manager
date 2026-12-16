use rs_core::vfs::archive;
use rs_core::{error, models};

use std::fs::{self, File};
use std::io::{BufReader, Cursor, Write};
use std::path::Path;

use error::CoreError;
use models::{ArchiveFormat, SortBy};
use sevenz_rust2::{ArchiveEntry as SevenZArchiveEntry, ArchiveWriter as SevenZWriter};
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

fn make_sample_apk(path: &Path) {
    let file = File::create(path).unwrap();
    let mut writer = ZipWriter::new(file);

    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    // APK uncompressed entries
    writer.start_file("resources.arsc", stored).unwrap();
    writer.write_all(b"\x02\x00\x0c\x00ARSC_PAYLOAD_DATA").unwrap();

    writer
        .start_file("lib/arm64-v8a/libnative.so", stored)
        .unwrap();
    writer.write_all(b"\x7fELF\x02\x01\x01\x00NATIVE_SO").unwrap();

    // Compressed entries (implicit directories res/layout, assets)
    writer.start_file("classes.dex", deflated).unwrap();
    writer.write_all(b"dex\n035\x00DEX_BODY_BYTES").unwrap();

    writer.start_file("assets/readme.txt", deflated).unwrap();
    writer.write_all(b"Hello APK world!\nLine 2").unwrap();

    writer.start_file("assets/.hidden.txt", deflated).unwrap();
    writer.write_all(b"secret").unwrap();

    writer
        .start_file("res/layout/activity_main.xml", deflated)
        .unwrap();
    writer.write_all(b"<LinearLayout/>").unwrap();

    writer.finish().unwrap();
}

fn zip_entry_compression(archive_path: &Path, entry_name: &str) -> CompressionMethod {
    let file = File::open(archive_path).unwrap();
    let mut zip = ZipArchive::new(file).unwrap();
    let entry = zip.by_name(entry_name).unwrap();
    entry.compression()
}

#[test]
fn split_and_detect_archive_paths() {
    assert!(archive::is_archive_file(Path::new("/tmp/app.apk")));
    assert!(archive::is_archive_file(Path::new("/tmp/bundle.apks")));
    assert!(archive::is_archive_file(Path::new("/tmp/game.xapk")));
    assert!(archive::is_archive_file(Path::new("/tmp/lib.jar")));
    assert!(archive::is_archive_file(Path::new("/tmp/data.ZIP")));
    assert!(archive::is_archive_file(Path::new("/tmp/backup.tar")));
    assert!(archive::is_archive_file(Path::new("/tmp/backup.tar.gz")));
    assert!(archive::is_archive_file(Path::new("/tmp/backup.tgz")));
    assert!(archive::is_archive_file(Path::new("/tmp/single.gz")));
    assert!(archive::is_archive_file(Path::new("/tmp/backup.tar.xz")));
    assert!(archive::is_archive_file(Path::new("/tmp/backup.txz")));
    assert!(archive::is_archive_file(Path::new("/tmp/single.xz")));
    assert!(archive::is_archive_file(Path::new("/tmp/pack.7z")));

    assert!(!archive::is_archive_file(Path::new("/tmp/readme.txt")));
    assert!(!archive::is_archive_file(Path::new("/tmp/.zip")));
    assert!(!archive::is_archive_file(Path::new("/tmp/noext")));

    assert_eq!(
        archive::split_archive_path("/path/to/app.apk!"),
        Some(("/path/to/app.apk".to_string(), String::new()))
    );
    assert_eq!(
        archive::split_archive_path("/path/to/app.apk!/"),
        Some(("/path/to/app.apk".to_string(), String::new()))
    );
    assert_eq!(
        archive::split_archive_path("/path/to/app.apk!/res/layout"),
        Some(("/path/to/app.apk".to_string(), "res/layout".to_string()))
    );
    assert_eq!(
        archive::split_archive_path("/path/to/app.apk!res/layout/"),
        Some(("/path/to/app.apk".to_string(), "res/layout".to_string()))
    );
    assert_eq!(
        archive::split_archive_path("/dir/with!bang/backup.tar.gz!/etc/hosts"),
        Some((
            "/dir/with!bang/backup.tar.gz".to_string(),
            "etc/hosts".to_string()
        ))
    );
    assert_eq!(archive::split_archive_path("/path/to/app.apk"), None);
    assert_eq!(archive::split_archive_path("/path/to/plain.txt!/foo"), None);
}

#[test]
fn zip_apk_browse_implicit_dirs_sort_and_read_text_or_binary() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("sample.apk");
    make_sample_apk(&apk_path);
    let apk_str = apk_path.to_str().unwrap();

    // Root listing synthesizes implicit dirs: assets, lib, res before files classes.dex, resources.arsc
    let root = archive::list_archive_dir(apk_str, "", false, SortBy::Name).unwrap();
    assert_eq!(root.current_path, format!("{apk_str}!/"));
    assert_eq!(
        root.parent_path.as_deref(),
        Some(tmp.path().to_str().unwrap())
    );
    let names: Vec<&str> = root.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["assets", "lib", "res", "classes.dex", "resources.arsc"]
    );
    assert!(root.entries[0].is_dir);
    assert!(root.entries[1].is_dir);
    assert!(root.entries[2].is_dir);
    assert!(!root.entries[3].is_dir);
    assert!(!root.entries[4].is_dir);

    // Nested implicit directory: res/layout
    let layout = archive::list_archive_dir(apk_str, "res/layout", false, SortBy::Name).unwrap();
    assert_eq!(layout.current_path, format!("{apk_str}!/res/layout"));
    assert_eq!(layout.parent_path, Some(format!("{apk_str}!/res")));
    assert_eq!(layout.entries.len(), 1);
    assert_eq!(layout.entries[0].name, "activity_main.xml");
    assert_eq!(
        layout.entries[0].path,
        format!("{apk_str}!/res/layout/activity_main.xml")
    );

    // Level 1 directory parent points to archive root
    let assets_hidden_off =
        archive::list_archive_dir(apk_str, "assets", false, SortBy::Name).unwrap();
    assert_eq!(assets_hidden_off.parent_path, Some(format!("{apk_str}!/")));
    assert_eq!(assets_hidden_off.entries.len(), 1);
    assert_eq!(assets_hidden_off.entries[0].name, "readme.txt");

    let assets_hidden_on =
        archive::list_archive_dir(apk_str, "assets", true, SortBy::Name).unwrap();
    assert_eq!(assets_hidden_on.entries.len(), 2);

    // SortBy::Size puts larger file first
    let by_size = archive::list_archive_dir(apk_str, "", false, SortBy::Size).unwrap();
    let files_only: Vec<&str> = by_size
        .entries
        .iter()
        .filter(|e| !e.is_dir)
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(files_only, vec!["classes.dex", "resources.arsc"]);

    // Missing directory & file-as-directory error cases
    assert!(matches!(
        archive::list_archive_dir(apk_str, "does/not/exist", false, SortBy::Name),
        Err(CoreError::NotFound(_))
    ));
    assert!(matches!(
        archive::list_archive_dir(apk_str, "classes.dex", false, SortBy::Name),
        Err(CoreError::InvalidInput(_))
    ));

    // Text read + truncation
    let doc = archive::read_archive_text(apk_str, "assets/readme.txt", None).unwrap();
    assert!(!doc.is_binary);
    assert!(!doc.truncated);
    assert_eq!(doc.content, "Hello APK world!\nLine 2");
    assert_eq!(doc.name, "readme.txt");
    assert_eq!(doc.path, format!("{apk_str}!/assets/readme.txt"));
    assert!(doc.hex_preview.is_none());

    let trunc = archive::read_archive_text(apk_str, "assets/readme.txt", Some(5)).unwrap();
    assert!(trunc.truncated);
    assert_eq!(trunc.content, "Hello");

    // Binary read (NUL byte) -> hex preview
    let bin_doc = archive::read_archive_text(apk_str, "lib/arm64-v8a/libnative.so", None).unwrap();
    assert!(bin_doc.is_binary);
    assert!(bin_doc.content.is_empty());
    let hex = bin_doc.hex_preview.expect("expected hex preview");
    assert!(hex.starts_with("00000000  7f 45 4c 46"));
}

#[test]
fn apk_inplace_edit_add_mkdir_rename_delete_preserves_stored_compression() {
    let tmp = TempDir::new().unwrap();
    let apk_path = tmp.path().join("mod.apk");
    make_sample_apk(&apk_path);
    let apk_str = apk_path.to_str().unwrap();

    // 1. Edit existing text file and add a new text file
    let edited =
        archive::write_archive_text(apk_str, "assets/readme.txt", "Updated APK readme!").unwrap();
    assert_eq!(edited.size, "Updated APK readme!".len() as u64);
    assert_eq!(
        archive::read_archive_text(apk_str, "assets/readme.txt", None)
            .unwrap()
            .content,
        "Updated APK readme!"
    );

    // Verify untouched entries kept their original compression!
    assert_eq!(
        zip_entry_compression(&apk_path, "resources.arsc"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/arm64-v8a/libnative.so"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "classes.dex"),
        CompressionMethod::Deflated
    );

    // 2. Overwrite resources.arsc and libnative.so -> MUST remain Stored
    archive::write_archive_bytes(apk_str, "resources.arsc", b"NEW_ARSC_BYTES").unwrap();
    archive::write_archive_bytes(apk_str, "lib/arm64-v8a/libnative.so", b"\x7fELF_NEW").unwrap();
    assert_eq!(
        zip_entry_compression(&apk_path, "resources.arsc"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/arm64-v8a/libnative.so"),
        CompressionMethod::Stored
    );
    assert_eq!(
        archive::read_archive_bytes(apk_str, "resources.arsc").unwrap(),
        b"NEW_ARSC_BYTES"
    );

    // 3. Create directory inside archive
    let created_dir = archive::create_archive_dir(apk_str, "assets", "fonts").unwrap();
    assert!(created_dir.is_dir);
    assert_eq!(created_dir.path, format!("{apk_str}!/assets/fonts"));
    assert!(matches!(
        archive::create_archive_dir(apk_str, "assets", "fonts"),
        Err(CoreError::AlreadyExists(_))
    ));

    // 4. Add local files & directories (including a .so file)
    let local_stage = tmp.path().join("stage");
    fs::create_dir_all(local_stage.join("sub")).unwrap();
    let local_so = local_stage.join("libadded.so");
    fs::write(&local_so, b"\x7fELF_ADDED_SO").unwrap();
    let local_txt = local_stage.join("sub/note.txt");
    fs::write(&local_txt, "note inside sub").unwrap();

    let add_stats = archive::add_local_entries_to_archive(
        &[
            local_so.to_string_lossy().into_owned(),
            local_stage.join("sub").to_string_lossy().into_owned(),
        ],
        apk_str,
        "lib/armeabi-v7a",
        false,
    )
    .unwrap();
    assert_eq!(add_stats.processed_files, 2);
    assert_eq!(add_stats.processed_dirs, 1);
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/armeabi-v7a/libadded.so"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/armeabi-v7a/sub/note.txt"),
        CompressionMethod::Deflated
    );

    // Duplicate without overwrite must fail
    assert!(matches!(
        archive::add_local_entries_to_archive(
            &[local_so.to_string_lossy().into_owned()],
            apk_str,
            "lib/armeabi-v7a",
            false,
        ),
        Err(CoreError::AlreadyExists(_))
    ));

    // Overwrite replaces existing file cleanly
    fs::write(&local_so, b"\x7fELF_UPDATED_SO").unwrap();
    archive::add_local_entries_to_archive(
        &[local_so.to_string_lossy().into_owned()],
        apk_str,
        "lib/armeabi-v7a",
        true,
    )
    .unwrap();
    assert_eq!(
        archive::read_archive_bytes(apk_str, "lib/armeabi-v7a/libadded.so").unwrap(),
        b"\x7fELF_UPDATED_SO"
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/armeabi-v7a/libadded.so"),
        CompressionMethod::Stored
    );

    // 5. Rename file and implicit directory
    let renamed_file =
        archive::rename_archive_entry(apk_str, "assets/readme.txt", "README.md").unwrap();
    assert_eq!(renamed_file.name, "README.md");
    assert_eq!(renamed_file.path, format!("{apk_str}!/assets/README.md"));
    assert_eq!(
        archive::read_archive_text(apk_str, "assets/README.md", None)
            .unwrap()
            .content,
        "Updated APK readme!"
    );

    // Renaming a deflated file to *.so switches it to Stored
    archive::rename_archive_entry(apk_str, "lib/armeabi-v7a/sub/note.txt", "libconv.so").unwrap();
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/armeabi-v7a/sub/libconv.so"),
        CompressionMethod::Stored
    );

    // Rename implicit dir `res/layout` -> `res/layouts`
    let renamed_dir = archive::rename_archive_entry(apk_str, "res/layout", "layouts").unwrap();
    assert!(renamed_dir.is_dir);
    assert_eq!(renamed_dir.path, format!("{apk_str}!/res/layouts"));
    assert_eq!(
        archive::read_archive_text(apk_str, "res/layouts/activity_main.xml", None)
            .unwrap()
            .content,
        "<LinearLayout/>"
    );

    // 6. Selective extraction of file and directory
    let extract_sel_dir = tmp.path().join("sel_out");
    let sel_stats = archive::extract_archive_entries(
        apk_str,
        &[
            "assets/README.md".to_string(),
            "res/layouts".to_string(),
        ],
        extract_sel_dir.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(sel_stats.processed_files, 2);
    assert_eq!(
        fs::read_to_string(extract_sel_dir.join("README.md")).unwrap(),
        "Updated APK readme!"
    );
    assert_eq!(
        fs::read_to_string(extract_sel_dir.join("layouts/activity_main.xml")).unwrap(),
        "<LinearLayout/>"
    );

    // 7. Delete file and directory
    let del_stats = archive::delete_archive_entries(
        apk_str,
        &["assets/README.md".to_string(), "res/layouts".to_string()],
    )
    .unwrap();
    assert_eq!(del_stats.processed_files, 2);
    assert!(matches!(
        archive::read_archive_bytes(apk_str, "assets/README.md"),
        Err(CoreError::NotFound(_))
    ));
    assert!(matches!(
        archive::list_archive_dir(apk_str, "res/layouts", false, SortBy::Name),
        Err(CoreError::NotFound(_))
    ));
    // Core APK entries still intact and Stored
    assert_eq!(
        zip_entry_compression(&apk_path, "resources.arsc"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_path, "lib/arm64-v8a/libnative.so"),
        CompressionMethod::Stored
    );
}

#[test]
fn tar_tar_gz_and_tar_xz_create_browse_read_and_extract() {
    let tmp = TempDir::new().unwrap();
    let src_dir = tmp.path().join("project");
    fs::create_dir_all(src_dir.join("src")).unwrap();
    fs::write(src_dir.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
    fs::write(src_dir.join("src/main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();

    let sources = vec![src_dir.to_string_lossy().into_owned()];

    // --- TAR ---
    let tar_path = tmp.path().join("demo.tar");
    let tar_entry =
        archive::create_archive(&sources, tar_path.to_str().unwrap(), ArchiveFormat::Tar).unwrap();
    assert!(!tar_entry.is_dir);
    assert!(tar_entry.size > 0);

    let tar_list =
        archive::list_archive_dir(tar_path.to_str().unwrap(), "project", false, SortBy::Name)
            .unwrap();
    let tar_names: Vec<&str> = tar_list.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(tar_names, vec!["src", "Cargo.toml"]);
    assert_eq!(
        archive::read_archive_text(tar_path.to_str().unwrap(), "project/src/main.rs", None)
            .unwrap()
            .content,
        "fn main() { println!(\"hi\"); }\n"
    );

    // --- TAR.GZ ---
    let tgz_path = tmp.path().join("demo.tar.gz");
    archive::create_archive(&sources, tgz_path.to_str().unwrap(), ArchiveFormat::TarGz).unwrap();

    let tgz_list =
        archive::list_archive_dir(tgz_path.to_str().unwrap(), "project/src", false, SortBy::Name)
            .unwrap();
    assert_eq!(tgz_list.entries.len(), 1);
    assert_eq!(tgz_list.entries[0].name, "main.rs");

    let tgz_out = tmp.path().join("tgz_out");
    let tgz_stats =
        archive::extract_archive(tgz_path.to_str().unwrap(), tgz_out.to_str().unwrap(), false)
            .unwrap();
    assert_eq!(tgz_stats.processed_files, 2);
    assert_eq!(
        fs::read_to_string(tgz_out.join("project/Cargo.toml")).unwrap(),
        "[package]\nname = \"demo\"\n"
    );

    // In-place edit on tar.gz must be rejected as Unsupported
    assert!(matches!(
        archive::write_archive_text(tgz_path.to_str().unwrap(), "project/x.txt", "no"),
        Err(CoreError::Unsupported(_))
    ));

    // --- TAR.XZ ---
    let txz_path = tmp.path().join("demo.tar.xz");
    {
        let tar_bytes = fs::read(&tar_path).unwrap();
        let mut xz_file = File::create(&txz_path).unwrap();
        lzma_rs::xz_compress(&mut BufReader::new(Cursor::new(tar_bytes)), &mut xz_file).unwrap();
        xz_file.flush().unwrap();
    }

    let txz_list =
        archive::list_archive_dir(txz_path.to_str().unwrap(), "project", false, SortBy::Name)
            .unwrap();
    assert_eq!(txz_list.entries.len(), 2);
    assert_eq!(
        archive::read_archive_text(txz_path.to_str().unwrap(), "project/Cargo.toml", None)
            .unwrap()
            .content,
        "[package]\nname = \"demo\"\n"
    );

    let txz_out = tmp.path().join("txz_out");
    let txz_stats =
        archive::extract_archive(txz_path.to_str().unwrap(), txz_out.to_str().unwrap(), false)
            .unwrap();
    assert_eq!(txz_stats.processed_files, 2);
    assert_eq!(
        fs::read_to_string(txz_out.join("project/src/main.rs")).unwrap(),
        "fn main() { println!(\"hi\"); }\n"
    );
}

#[test]
fn sevenz_create_list_read_and_extract() {
    let tmp = TempDir::new().unwrap();
    let src_dir = tmp.path().join("bundle");
    fs::create_dir_all(src_dir.join("nested")).unwrap();
    fs::write(src_dir.join("hello.txt"), "Привет из 7z!").unwrap();
    fs::write(src_dir.join("nested/data.bin"), b"\x00\x01\x02\x03\xff").unwrap();
    fs::write(src_dir.join("nested/empty.txt"), b"").unwrap();

    let sz_path = tmp.path().join("pack.7z");
    let sz_str = sz_path.to_str().unwrap();

    let created = archive::create_archive(
        &[src_dir.to_string_lossy().into_owned()],
        sz_str,
        ArchiveFormat::SevenZ,
    )
    .unwrap();
    assert!(created.size > 0);
    assert_eq!(created.extension.as_deref(), Some("7z"));

    // List root and nested dir
    let root = archive::list_archive_dir(sz_str, "", false, SortBy::Name).unwrap();
    assert_eq!(root.entries.len(), 1);
    assert_eq!(root.entries[0].name, "bundle");
    assert!(root.entries[0].is_dir);

    let nested = archive::list_archive_dir(sz_str, "bundle/nested", false, SortBy::Name).unwrap();
    let nested_names: Vec<&str> = nested.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(nested_names, vec!["data.bin", "empty.txt"]);

    // Read text, binary, and empty file from 7z
    let txt = archive::read_archive_text(sz_str, "bundle/hello.txt", None).unwrap();
    assert!(!txt.is_binary);
    assert_eq!(txt.content, "Привет из 7z!");

    let bin = archive::read_archive_bytes(sz_str, "bundle/nested/data.bin").unwrap();
    assert_eq!(bin, b"\x00\x01\x02\x03\xff");

    let empty = archive::read_archive_bytes(sz_str, "bundle/nested/empty.txt").unwrap();
    assert!(empty.is_empty());

    // Selective extract from 7z
    let sel_out = tmp.path().join("sel7z");
    let sel_stats = archive::extract_archive_entries(
        sz_str,
        &["bundle/hello.txt".to_string()],
        sel_out.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(sel_stats.processed_files, 1);
    assert_eq!(
        fs::read_to_string(sel_out.join("hello.txt")).unwrap(),
        "Привет из 7z!"
    );

    // Full extract & overwrite check
    let full_out = tmp.path().join("full7z");
    let stats = archive::extract_archive(sz_str, full_out.to_str().unwrap(), false).unwrap();
    assert_eq!(stats.processed_files, 3);
    assert_eq!(
        fs::read_to_string(full_out.join("bundle/hello.txt")).unwrap(),
        "Привет из 7z!"
    );
    assert_eq!(
        fs::read(full_out.join("bundle/nested/data.bin")).unwrap(),
        b"\x00\x01\x02\x03\xff"
    );

    // Re-extracting without overwrite must fail with AlreadyExists
    assert!(matches!(
        archive::extract_archive(sz_str, full_out.to_str().unwrap(), false),
        Err(CoreError::AlreadyExists(_))
    ));
    // Re-extracting with overwrite succeeds
    archive::extract_archive(sz_str, full_out.to_str().unwrap(), true).unwrap();
}

#[test]
fn zip_slip_rejection_across_zip_tar_and_7z() {
    let tmp = TempDir::new().unwrap();
    let extract_root = tmp.path().join("safe_dest");
    fs::create_dir_all(&extract_root).unwrap();

    // 1. Malicious ZIP with parent traversal `../escaped.txt`
    let evil_zip = tmp.path().join("evil_traversal.zip");
    {
        let mut w = ZipWriter::new(File::create(&evil_zip).unwrap());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        w.start_file("../escaped.txt", opts).unwrap();
        w.write_all(b"pwned").unwrap();
        w.finish().unwrap();
    }
    let res = archive::extract_archive(
        evil_zip.to_str().unwrap(),
        extract_root.to_str().unwrap(),
        true,
    );
    assert!(matches!(res, Err(CoreError::Archive(_))));
    assert!(!tmp.path().join("escaped.txt").exists());

    // 2. Malicious ZIP with backslash traversal `..\\win_escape.txt`
    let evil_win_zip = tmp.path().join("evil_win.zip");
    {
        let mut w = ZipWriter::new(File::create(&evil_win_zip).unwrap());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        w.start_file("sub\\..\\..\\win_escape.txt", opts).unwrap();
        w.write_all(b"pwned").unwrap();
        w.finish().unwrap();
    }
    assert!(matches!(
        archive::extract_archive(
            evil_win_zip.to_str().unwrap(),
            extract_root.to_str().unwrap(),
            true
        ),
        Err(CoreError::Archive(_))
    ));
    assert!(!tmp.path().join("win_escape.txt").exists());

    // 3. Malicious ZIP with absolute path `/tmp/abs_escape.txt`
    let evil_abs_zip = tmp.path().join("evil_abs.zip");
    {
        let mut w = ZipWriter::new(File::create(&evil_abs_zip).unwrap());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        w.start_file("/tmp/abs_escape.txt", opts).unwrap();
        w.write_all(b"pwned").unwrap();
        w.finish().unwrap();
    }
    assert!(matches!(
        archive::extract_archive(
            evil_abs_zip.to_str().unwrap(),
            extract_root.to_str().unwrap(),
            true
        ),
        Err(CoreError::Archive(_))
    ));

    // 4. Malicious TAR with raw `../tar_escape.txt` header
    let evil_tar = tmp.path().join("evil.tar");
    {
        let mut header = tar::Header::new_gnu();
        let payload = b"tar_pwn";
        header.set_size(payload.len() as u64);
        header.set_mode(0o644);
        header.set_entry_type(tar::EntryType::Regular);
        // Write raw path bytes directly to bypass tar::Builder path checks
        let raw_name = b"../tar_escape.txt";
        let hdr_bytes = header.as_mut_bytes();
        hdr_bytes[..raw_name.len()].copy_from_slice(raw_name);
        header.set_cksum();

        let mut f = File::create(&evil_tar).unwrap();
        f.write_all(header.as_bytes()).unwrap();
        let mut padded = [0u8; 512];
        padded[..payload.len()].copy_from_slice(payload);
        f.write_all(&padded).unwrap();
        f.write_all(&[0u8; 1024]).unwrap();
    }
    assert!(matches!(
        archive::extract_archive(
            evil_tar.to_str().unwrap(),
            extract_root.to_str().unwrap(),
            true
        ),
        Err(CoreError::Archive(_))
    ));
    assert!(!tmp.path().join("tar_escape.txt").exists());

    // 5. Malicious 7Z with `../sz_escape.txt`
    let evil_7z = tmp.path().join("evil.7z");
    {
        let mut sz = SevenZWriter::create(&evil_7z).unwrap();
        let mut entry = SevenZArchiveEntry::new();
        entry.name = "../sz_escape.txt".to_string();
        entry.is_directory = false;
        sz.push_archive_entry(entry, Some(Cursor::new(b"7z_pwn".as_slice())))
            .unwrap();
        sz.finish().unwrap();
    }
    assert!(matches!(
        archive::extract_archive(
            evil_7z.to_str().unwrap(),
            extract_root.to_str().unwrap(),
            true
        ),
        Err(CoreError::Archive(_))
    ));
    assert!(!tmp.path().join("sz_escape.txt").exists());
}

#[test]
fn create_archive_zip_and_apk_preserves_stored_for_arsc_and_so_and_extracts() {
    let tmp = TempDir::new().unwrap();
    let stage = tmp.path().join("pkg");
    fs::create_dir_all(stage.join("lib/arm64-v8a")).unwrap();
    fs::write(stage.join("resources.arsc"), b"ARSC_DATA").unwrap();
    fs::write(stage.join("lib/arm64-v8a/libcore.so"), b"\x7fELF_SO").unwrap();
    fs::write(stage.join("AndroidManifest.xml"), b"<manifest/>").unwrap();

    let apk_out = tmp.path().join("built.apk");
    let created_apk = archive::create_archive(
        &[
            stage.join("resources.arsc").to_string_lossy().into_owned(),
            stage.join("lib").to_string_lossy().into_owned(),
            stage
                .join("AndroidManifest.xml")
                .to_string_lossy()
                .into_owned(),
        ],
        apk_out.to_str().unwrap(),
        ArchiveFormat::Apk,
    )
    .unwrap();
    assert!(created_apk.size > 0);
    assert_eq!(
        zip_entry_compression(&apk_out, "resources.arsc"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_out, "lib/arm64-v8a/libcore.so"),
        CompressionMethod::Stored
    );
    assert_eq!(
        zip_entry_compression(&apk_out, "AndroidManifest.xml"),
        CompressionMethod::Deflated
    );

    let zip_out = tmp.path().join("built.zip");
    archive::create_archive(
        &[stage.to_string_lossy().into_owned()],
        zip_out.to_str().unwrap(),
        ArchiveFormat::Zip,
    )
    .unwrap();
    let extract_dir = tmp.path().join("zip_extracted");
    let stats = archive::extract_archive(
        zip_out.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(stats.processed_files, 3);
    assert_eq!(
        fs::read(extract_dir.join("pkg/lib/arm64-v8a/libcore.so")).unwrap(),
        b"\x7fELF_SO"
    );
    assert!(matches!(
        archive::extract_archive(
            zip_out.to_str().unwrap(),
            extract_dir.to_str().unwrap(),
            false
        ),
        Err(CoreError::AlreadyExists(_))
    ));
    archive::extract_archive(
        zip_out.to_str().unwrap(),
        extract_dir.to_str().unwrap(),
        true,
    )
    .unwrap();
}

#[test]
fn read_archive_text_handles_multibyte_utf8_truncation_and_invalid_utf8() {
    let tmp = TempDir::new().unwrap();
    let zip_path = tmp.path().join("utf8.zip");
    {
        let mut w = ZipWriter::new(File::create(&zip_path).unwrap());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        w.start_file("cyrillic.txt", opts).unwrap();
        w.write_all("Привет мир!".as_bytes()).unwrap();
        w.start_file("bad_utf8.dat", opts).unwrap();
        w.write_all(&[0xff, 0xfe, 0xfa, 0x41, 0x42]).unwrap();
        w.finish().unwrap();
    }
    let zip_str = zip_path.to_str().unwrap();

    // Limit falls mid-character (each Cyrillic letter is 2 bytes) -> cleanly steps back to char boundary
    let trunc = archive::read_archive_text(zip_str, "cyrillic.txt", Some(5)).unwrap();
    assert!(!trunc.is_binary);
    assert!(trunc.truncated);
    assert_eq!(trunc.content, "Пр");

    // Invalid UTF-8 without NUL bytes -> treated as binary with hex preview
    let bad = archive::read_archive_text(zip_str, "bad_utf8.dat", None).unwrap();
    assert!(bad.is_binary);
    assert!(bad.content.is_empty());
    let hex = bad.hex_preview.expect("expected hex preview");
    assert!(hex.starts_with("00000000  ff fe fa 41 42"));
}
