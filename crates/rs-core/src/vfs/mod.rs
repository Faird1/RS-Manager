pub mod archive;
pub mod backend;
pub mod local_fs;
pub mod storage;
pub mod tools;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};

pub use backend::FsBackend;
pub use local_fs::{default_bookmarks, LocalFs, DEFAULT_MAX_TEXT_BYTES};

use crate::editors::net_shell;
use crate::error::CoreError;
use crate::models::{
    ArchiveFormat, BatchRenamePreviewItem, BatchRenameRule, BookmarkPath, DirDiffItem, DirListing,
    EntryProperties, FileEntry, OpStats, SearchHit, SearchQuery, SortBy, StorageAnalysis,
    TextDiffResult, TextDocument,
};

const PRIV_NORMAL: u8 = 0;
const PRIV_ROOT: u8 = 1;
const PRIV_SHIZUKU: u8 = 2;

static PRIVILEGE_MODE: AtomicU8 = AtomicU8::new(PRIV_NORMAL);

pub fn set_root_mode(enabled: bool) {
    PRIVILEGE_MODE.store(
        if enabled { PRIV_ROOT } else { PRIV_NORMAL },
        Ordering::SeqCst,
    );
}

pub fn get_root_mode() -> bool {
    PRIVILEGE_MODE.load(Ordering::SeqCst) == PRIV_ROOT
}

pub fn set_privilege_mode(mode: &str) -> Result<String, CoreError> {
    if crate::security::contains_control_chars(mode) {
        return Err(CoreError::InvalidInput(
            "Invalid privilege mode: control characters are not allowed".to_string(),
        ));
    }
    let normalized = mode.trim().to_ascii_lowercase();
    let code = match normalized.as_str() {
        "normal" => PRIV_NORMAL,
        "root" => PRIV_ROOT,
        "shizuku" => PRIV_SHIZUKU,
        _ => {
            return Err(CoreError::InvalidInput(format!(
                "Invalid privilege mode '{mode}': expected 'normal', 'root', or 'shizuku'"
            )));
        }
    };
    PRIVILEGE_MODE.store(code, Ordering::SeqCst);
    Ok(normalized)
}

pub fn get_privilege_mode() -> String {
    match PRIVILEGE_MODE.load(Ordering::SeqCst) {
        PRIV_ROOT => "root".to_string(),
        PRIV_SHIZUKU => "shizuku".to_string(),
        _ => "normal".to_string(),
    }
}

/// Parses a virtual network path `"net://<conn_id><remote_path>"` into `(conn_id, remote_path)`.
fn parse_net_path(path: &str) -> Result<Option<(String, String)>, CoreError> {
    let Some(rest) = path.strip_prefix("net://") else {
        return Ok(None);
    };
    let (conn_id, remote_path) = match rest.split_once('/') {
        Some((id, tail)) => (id.trim(), format!("/{tail}")),
        None => (rest.trim(), "/".to_string()),
    };
    if conn_id.is_empty() {
        return Err(CoreError::InvalidInput(format!(
            "Invalid network path (missing connection id): {path}"
        )));
    }
    Ok(Some((conn_id.to_string(), remote_path)))
}

fn add_stats(acc: &mut OpStats, delta: OpStats) {
    acc.processed_files = acc.processed_files.saturating_add(delta.processed_files);
    acc.processed_dirs = acc.processed_dirs.saturating_add(delta.processed_dirs);
    acc.total_bytes = acc.total_bytes.saturating_add(delta.total_bytes);
}

fn validate_virtual_entry_name(name: &str) -> Result<(), CoreError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(CoreError::InvalidInput(format!(
            "Invalid entry name: {name}"
        )));
    }
    Ok(())
}

fn is_writable_zip_archive(archive_path: &str) -> bool {
    matches!(
        Path::new(archive_path)
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("zip" | "apk" | "apks" | "xapk" | "jar")
    )
}

/// Lists a directory path.
/// Virtual archive paths use `"!"` separator (e.g. `"/path/to/app.apk!/res/layout"`)
/// and network paths use `"net://<conn_id>/path"`.
pub fn list_dir(
    path: Option<&str>,
    show_hidden: bool,
    sort_by: SortBy,
) -> Result<DirListing, CoreError> {
    if let Some(p) = path {
        if let Some((conn_id, remote_path)) = parse_net_path(p)? {
            return net_shell::net_list_dir(&conn_id, &remote_path);
        }
        if let Some((arch, inner)) = archive::split_archive_path(p) {
            return archive::list_archive_dir(&arch, &inner, show_hidden, sort_by);
        }
    }
    LocalFs.list_dir(path, show_hidden, sort_by)
}

pub fn copy_entries(
    sources: &[String],
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    if sources.is_empty() {
        return Ok(OpStats::default());
    }

    // 1. Target is remote network path (local -> net://)
    if let Some((conn_id, remote_target_dir)) = parse_net_path(target_dir)? {
        let mut total = OpStats::default();
        for src in sources {
            if parse_net_path(src)?.is_some() || archive::split_archive_path(src).is_some() {
                return Err(CoreError::Unsupported(format!(
                    "Direct upload from virtual source '{src}' to net:// is not supported; extract locally first"
                )));
            }
            let delta = net_shell::net_upload_from_local(&conn_id, src, &remote_target_dir)?;
            add_stats(&mut total, delta);
        }
        return Ok(total);
    }

    // 2. Target is inside an archive (local -> archive)
    if let Some((target_arch, target_inner)) = archive::split_archive_path(target_dir) {
        for src in sources {
            if parse_net_path(src)?.is_some() || archive::split_archive_path(src).is_some() {
                return Err(CoreError::Unsupported(format!(
                    "Direct copy from virtual source '{src}' into archive is not supported; extract locally first"
                )));
            }
        }
        return archive::add_local_entries_to_archive(
            sources,
            &target_arch,
            &target_inner,
            overwrite,
        );
    }

    // 3. Target is a local directory (supports local, archive, and net:// sources)
    let mut local_sources: Vec<String> = Vec::new();
    let mut archive_groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut net_sources: Vec<(String, String)> = Vec::new();

    for src in sources {
        if let Some(net_pair) = parse_net_path(src)? {
            net_sources.push(net_pair);
        } else if let Some((arch, inner)) = archive::split_archive_path(src) {
            archive_groups.entry(arch).or_default().push(inner);
        } else {
            local_sources.push(src.clone());
        }
    }

    let mut total = OpStats::default();

    if !local_sources.is_empty() {
        let delta = LocalFs.copy_entries(&local_sources, target_dir, overwrite)?;
        add_stats(&mut total, delta);
    }

    for (arch, inners) in archive_groups {
        let delta = archive::extract_archive_entries(&arch, &inners, target_dir, overwrite)?;
        add_stats(&mut total, delta);
    }

    for (conn_id, remote_path) in net_sources {
        let delta = net_shell::net_download_to_local(&conn_id, &remote_path, target_dir)?;
        add_stats(&mut total, delta);
    }

    Ok(total)
}

pub fn move_entries(
    sources: &[String],
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    if sources.is_empty() {
        return Ok(OpStats::default());
    }

    // Target is remote network path
    if parse_net_path(target_dir)?.is_some() {
        let stats = copy_entries(sources, target_dir, overwrite)?;
        LocalFs.delete_entries(sources)?;
        return Ok(stats);
    }

    // Target is inside an archive (local -> archive move = add + delete local)
    if let Some((target_arch, target_inner)) = archive::split_archive_path(target_dir) {
        for src in sources {
            if parse_net_path(src)?.is_some() || archive::split_archive_path(src).is_some() {
                return Err(CoreError::Unsupported(format!(
                    "Moving virtual source '{src}' directly into an archive is not supported"
                )));
            }
        }
        let stats =
            archive::add_local_entries_to_archive(sources, &target_arch, &target_inner, overwrite)?;
        LocalFs.delete_entries(sources)?;
        return Ok(stats);
    }

    // Target is a local directory
    let mut local_sources: Vec<String> = Vec::new();
    let mut archive_groups: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for src in sources {
        if parse_net_path(src)?.is_some() {
            return Err(CoreError::Unsupported(
                "Moving entries from net:// is not supported; use copy instead".to_string(),
            ));
        } else if let Some((arch, inner)) = archive::split_archive_path(src) {
            if !is_writable_zip_archive(&arch) {
                return Err(CoreError::Unsupported(format!(
                    "Cannot move entries out of read-only archive '{arch}'; use copy/extract instead"
                )));
            }
            archive_groups.entry(arch).or_default().push(inner);
        } else {
            local_sources.push(src.clone());
        }
    }

    let mut total = OpStats::default();

    if !local_sources.is_empty() {
        let delta = LocalFs.move_entries(&local_sources, target_dir, overwrite)?;
        add_stats(&mut total, delta);
    }

    for (arch, inners) in archive_groups {
        let delta = archive::extract_archive_entries(&arch, &inners, target_dir, overwrite)?;
        archive::delete_archive_entries(&arch, &inners)?;
        add_stats(&mut total, delta);
    }

    Ok(total)
}

pub fn delete_entries(paths: &[String]) -> Result<OpStats, CoreError> {
    if paths.is_empty() {
        return Ok(OpStats::default());
    }

    let mut local_paths: Vec<String> = Vec::new();
    let mut archive_groups: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for path in paths {
        if parse_net_path(path)?.is_some() {
            return Err(CoreError::Unsupported(
                "Deleting remote net:// entries is not supported".to_string(),
            ));
        } else if let Some((arch, inner)) = archive::split_archive_path(path) {
            archive_groups.entry(arch).or_default().push(inner);
        } else {
            local_paths.push(path.clone());
        }
    }

    let mut total = OpStats::default();

    if !local_paths.is_empty() {
        let delta = LocalFs.delete_entries(&local_paths)?;
        add_stats(&mut total, delta);
    }

    for (arch, inners) in archive_groups {
        let delta = archive::delete_archive_entries(&arch, &inners)?;
        add_stats(&mut total, delta);
    }

    Ok(total)
}

pub fn create_dir(parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
    if parse_net_path(parent_dir)?.is_some() {
        return Err(CoreError::Unsupported(
            "Creating directories on remote net:// paths is not supported".to_string(),
        ));
    }
    if let Some((arch, inner)) = archive::split_archive_path(parent_dir) {
        return archive::create_archive_dir(&arch, &inner, name);
    }
    LocalFs.create_dir(parent_dir, name)
}

pub fn create_file(parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
    if parse_net_path(parent_dir)?.is_some() {
        return Err(CoreError::Unsupported(
            "Creating files on remote net:// paths is not supported".to_string(),
        ));
    }
    if let Some((arch, inner)) = archive::split_archive_path(parent_dir) {
        validate_virtual_entry_name(name)?;
        if let Ok(listing) = archive::list_archive_dir(&arch, &inner, true, SortBy::Name) {
            if listing.entries.iter().any(|entry| entry.name == name) {
                let child = if inner.is_empty() {
                    format!("{arch}!/{name}")
                } else {
                    format!("{arch}!/{inner}/{name}")
                };
                return Err(CoreError::AlreadyExists(child));
            }
        }
        let child_inner = if inner.is_empty() {
            name.to_string()
        } else {
            format!("{inner}/{name}")
        };
        return archive::write_archive_bytes(&arch, &child_inner, b"");
    }
    LocalFs.create_file(parent_dir, name)
}

pub fn rename_entry(path: &str, new_name: &str) -> Result<FileEntry, CoreError> {
    if parse_net_path(path)?.is_some() {
        return Err(CoreError::Unsupported(
            "Renaming remote net:// entries is not supported".to_string(),
        ));
    }
    if let Some((arch, inner)) = archive::split_archive_path(path) {
        return archive::rename_archive_entry(&arch, &inner, new_name);
    }
    LocalFs.rename_entry(path, new_name)
}

pub fn read_text_file(path: &str, max_bytes: Option<usize>) -> Result<TextDocument, CoreError> {
    if parse_net_path(path)?.is_some() {
        return Err(CoreError::Unsupported(
            "Reading remote net:// files directly is not supported; download locally first"
                .to_string(),
        ));
    }
    if let Some((arch, inner)) = archive::split_archive_path(path) {
        return archive::read_archive_text(&arch, &inner, max_bytes);
    }
    LocalFs.read_text_file(path, max_bytes)
}

pub fn write_text_file(path: &str, content: &str) -> Result<FileEntry, CoreError> {
    if parse_net_path(path)?.is_some() {
        return Err(CoreError::Unsupported(
            "Writing remote net:// files directly is not supported; upload locally instead"
                .to_string(),
        ));
    }
    if let Some((arch, inner)) = archive::split_archive_path(path) {
        return archive::write_archive_text(&arch, &inner, content);
    }
    LocalFs.write_text_file(path, content)
}

pub fn create_archive(
    sources: &[String],
    archive_path: &str,
    format: ArchiveFormat,
) -> Result<FileEntry, CoreError> {
    archive::create_archive(sources, archive_path, format)
}

pub fn extract_archive(
    archive_path: &str,
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    archive::extract_archive(archive_path, target_dir, overwrite)
}

pub fn batch_rename_preview(
    paths: &[String],
    rule: &BatchRenameRule,
) -> Result<Vec<BatchRenamePreviewItem>, CoreError> {
    tools::batch_rename_preview(paths, rule)
}

pub fn batch_rename_apply(
    paths: &[String],
    rule: &BatchRenameRule,
) -> Result<OpStats, CoreError> {
    tools::batch_rename_apply(paths, rule)
}

pub fn get_entry_properties(
    path: &str,
    compute_hashes: bool,
) -> Result<EntryProperties, CoreError> {
    tools::get_entry_properties(path, compute_hashes)
}

pub fn set_permissions(
    path: &str,
    mode_octal: &str,
    recursive: bool,
) -> Result<FileEntry, CoreError> {
    tools::set_permissions(path, mode_octal, recursive)
}

pub fn create_symlink(target_path: &str, link_path: &str) -> Result<FileEntry, CoreError> {
    tools::create_symlink(target_path, link_path)
}

pub fn search_entries(query: &SearchQuery) -> Result<Vec<SearchHit>, CoreError> {
    tools::search_entries(query)
}

pub fn diff_text_files(left_path: &str, right_path: &str) -> Result<TextDiffResult, CoreError> {
    tools::diff_text_files(left_path, right_path)
}

pub fn diff_directories(left_dir: &str, right_dir: &str) -> Result<Vec<DirDiffItem>, CoreError> {
    tools::diff_directories(left_dir, right_dir)
}

pub fn analyze_storage(path: &str, top_n: Option<usize>) -> Result<StorageAnalysis, CoreError> {
    storage::analyze_storage(path, top_n)
}

pub fn clean_empty_dirs(path: &str, dry_run: bool) -> Result<Vec<String>, CoreError> {
    storage::clean_empty_dirs(path, dry_run)
}

pub fn list_user_bookmarks() -> Result<Vec<BookmarkPath>, CoreError> {
    storage::list_user_bookmarks()
}

pub fn add_user_bookmark(label: &str, path: &str) -> Result<Vec<BookmarkPath>, CoreError> {
    storage::add_user_bookmark(label, path)
}

pub fn remove_user_bookmark(path: &str) -> Result<Vec<BookmarkPath>, CoreError> {
    storage::remove_user_bookmark(path)
}
