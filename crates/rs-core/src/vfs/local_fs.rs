use std::cmp::Ordering;
use std::collections::HashSet;
use std::ffi::OsString;
use std::fmt::Write as _;
use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::error::{map_io_err, CoreError};
use crate::models::{BookmarkPath, DirListing, FileEntry, OpStats, SortBy, TextDocument};
use crate::security;
use crate::vfs::backend::FsBackend;

pub const DEFAULT_MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_READ_BYTES: usize = 16 * 1024 * 1024;
const BINARY_INSPECT_BYTES: usize = 8 * 1024;
const HEX_PREVIEW_BYTES: usize = 256;
const ANDROID_STORAGE_PATH: &str = "/storage/emulated/0";
const TEMP_WRITE_ATTEMPTS: usize = 16;
const MAX_WALK_DEPTH: usize = 128;

#[derive(Debug, Clone, Copy, Default)]
pub struct LocalFs;

impl LocalFs {
    pub fn new() -> Self {
        Self
    }
}

pub fn default_bookmarks() -> Vec<BookmarkPath> {
    let mut bookmarks = Vec::new();
    let mut seen = HashSet::new();

    let mut push_if_new = |label: &str, path: PathBuf| {
        let s = path.to_string_lossy().into_owned();
        if seen.insert(s.clone()) {
            bookmarks.push(BookmarkPath {
                label: label.to_string(),
                path: s,
            });
        }
    };

    if let Some(home) = env_home_dir() {
        if home.is_dir() {
            push_if_new("Home", home);
        }
    }

    if let Some(app_dir) = env_app_data_dir() {
        if app_dir.is_dir() {
            push_if_new("Песочница", app_dir);
        }
    }

    let android_storage = Path::new(ANDROID_STORAGE_PATH);
    if android_storage.exists() || cfg!(target_os = "android") {
        push_if_new("Память телефона", android_storage.to_path_buf());
        push_if_new("Загрузки", android_storage.join("Download"));
    }

    let tmp_path = Path::new("/tmp");
    if tmp_path.is_dir() {
        push_if_new("/tmp", tmp_path.to_path_buf());
    }

    push_if_new("/", PathBuf::from("/"));

    if let Ok(user_bookmarks) = crate::vfs::storage::list_user_bookmarks() {
        for bm in user_bookmarks {
            if seen.insert(bm.path.clone()) {
                bookmarks.push(bm);
            }
        }
    }

    bookmarks
}

impl FsBackend for LocalFs {
    fn list_dir(
        &self,
        path: Option<&str>,
        show_hidden: bool,
        sort_by: SortBy,
    ) -> Result<DirListing, CoreError> {
        let dir_path = resolve_dir_path(path)?;
        let read_dir = fs::read_dir(&dir_path).map_err(|e| map_io_err(e, &dir_path))?;

        let mut entries = Vec::new();
        for item in read_dir {
            let entry = item.map_err(|e| map_io_err(e, &dir_path))?;
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy().into_owned();
            if !show_hidden && name.starts_with('.') {
                continue;
            }
            let child_path = dir_path.join(&file_name);
            match entry_from_path(&child_path) {
                Ok(fe) => entries.push(fe),
                Err(CoreError::NotFound(_)) => continue,
                Err(e) => return Err(e),
            }
        }

        sort_entries(&mut entries, sort_by);

        let parent_path = dir_path.parent().map(|p| p.to_string_lossy().into_owned());

        Ok(DirListing {
            current_path: dir_path.to_string_lossy().into_owned(),
            parent_path,
            entries,
        })
    }

    fn copy_entries(
        &self,
        sources: &[String],
        target_dir: &str,
        overwrite: bool,
    ) -> Result<OpStats, CoreError> {
        let target_path = validate_target_dir(target_dir)?;
        let canon_target =
            fs::canonicalize(&target_path).map_err(|e| map_io_err(e, &target_path))?;

        let planned = plan_transfer(sources, &target_path, &canon_target, overwrite, "copy")?;

        let mut stats = OpStats::default();
        for (src_path, dest_path) in planned {
            copy_single_entry(&src_path, &dest_path, overwrite, 0, &mut stats)?;
        }

        Ok(stats)
    }

    fn move_entries(
        &self,
        sources: &[String],
        target_dir: &str,
        overwrite: bool,
    ) -> Result<OpStats, CoreError> {
        let target_path = validate_target_dir(target_dir)?;
        let canon_target =
            fs::canonicalize(&target_path).map_err(|e| map_io_err(e, &target_path))?;

        let planned = plan_transfer(sources, &target_path, &canon_target, overwrite, "move")?;

        let mut stats = OpStats::default();
        for (src_path, dest_path) in planned {
            let mut item_stats = OpStats::default();
            collect_stats_recursive(&src_path, 0, &mut item_stats)?;
            move_single_entry(&src_path, &dest_path, overwrite, 0)?;
            stats.processed_files += item_stats.processed_files;
            stats.processed_dirs += item_stats.processed_dirs;
            stats.total_bytes += item_stats.total_bytes;
        }

        Ok(stats)
    }

    fn delete_entries(&self, paths: &[String]) -> Result<OpStats, CoreError> {
        let mut normalized = Vec::with_capacity(paths.len());
        let mut seen = HashSet::new();

        for raw in paths {
            if raw.is_empty() {
                return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
            }
            let p = normalize_existing_entry_path(Path::new(raw))?;
            if p == Path::new("/") {
                return Err(CoreError::InvalidInput(
                    "Cannot delete root directory".to_string(),
                ));
            }
            fs::symlink_metadata(&p).map_err(|e| map_io_err(e, &p))?;
            if seen.insert(p.clone()) {
                normalized.push(p);
            }
        }

        let mut stats = OpStats::default();
        for p in normalized {
            match fs::symlink_metadata(&p) {
                Ok(_) => delete_single_entry(&p, 0, &mut stats)?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(map_io_err(e, &p)),
            }
        }

        Ok(stats)
    }

    fn create_dir(&self, parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
        validate_entry_name(name)?;
        let parent_path = validate_target_dir(parent_dir)?;
        let dest = parent_path.join(name);

        if fs::symlink_metadata(&dest).is_ok() {
            return Err(CoreError::AlreadyExists(
                dest.to_string_lossy().into_owned(),
            ));
        }

        fs::create_dir(&dest).map_err(|e| map_io_err(e, &dest))?;
        entry_from_path(&dest)
    }

    fn create_file(&self, parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
        validate_entry_name(name)?;
        let parent_path = validate_target_dir(parent_dir)?;
        let dest = parent_path.join(name);

        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dest)
            .map_err(|e| map_io_err(e, &dest))?;

        entry_from_path(&dest)
    }

    fn rename_entry(&self, path: &str, new_name: &str) -> Result<FileEntry, CoreError> {
        validate_entry_name(new_name)?;
        if path.is_empty() {
            return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
        }

        let src_path = normalize_existing_entry_path(Path::new(path))?;
        if src_path == Path::new("/") {
            return Err(CoreError::InvalidInput(
                "Cannot rename root directory".to_string(),
            ));
        }

        fs::symlink_metadata(&src_path).map_err(|e| map_io_err(e, &src_path))?;

        let parent = src_path.parent().ok_or_else(|| {
            CoreError::InvalidInput(format!("Cannot determine parent of {}", src_path.display()))
        })?;
        let dest_path = parent.join(new_name);

        if fs::symlink_metadata(&dest_path).is_ok() {
            return Err(CoreError::AlreadyExists(
                dest_path.to_string_lossy().into_owned(),
            ));
        }

        fs::rename(&src_path, &dest_path).map_err(|e| map_io_err(e, &dest_path))?;
        entry_from_path(&dest_path)
    }

    fn read_text_file(
        &self,
        path: &str,
        max_bytes: Option<usize>,
    ) -> Result<TextDocument, CoreError> {
        if path.is_empty() {
            return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
        }
        if path.contains('\0') {
            return Err(CoreError::InvalidInput(
                "Path cannot contain null bytes".to_string(),
            ));
        }

        let file_path = normalize_existing_entry_path(Path::new(path))?;
        let meta = fs::metadata(&file_path).map_err(|e| map_io_err(e, &file_path))?;
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "Cannot read directory as text file: {}",
                file_path.display()
            )));
        }
        if !meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "Cannot read non-regular file as text file: {}",
                file_path.display()
            )));
        }

        let limit = max_bytes
            .unwrap_or(DEFAULT_MAX_TEXT_BYTES)
            .min(MAX_TEXT_READ_BYTES);
        let inspect_cap = limit.max(BINARY_INSPECT_BYTES).saturating_add(4);

        let mut file = fs::File::open(&file_path).map_err(|e| map_io_err(e, &file_path))?;
        let open_meta = file.metadata().map_err(|e| map_io_err(e, &file_path))?;
        if !open_meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "Cannot read non-regular file as text file: {}",
                file_path.display()
            )));
        }
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        let mut eof_reached = false;

        while buf.len() < inspect_cap {
            let remaining = inspect_cap - buf.len();
            let to_read = remaining.min(chunk.len());
            let n = file
                .read(&mut chunk[..to_read])
                .map_err(|e| map_io_err(e, &file_path))?;
            if n == 0 {
                eof_reached = true;
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }

        let size = meta.len();
        let name = file_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_path.to_string_lossy().into_owned());
        let path_str = file_path.to_string_lossy().into_owned();

        let nul_inspect_len = buf.len().min(BINARY_INSPECT_BYTES);
        let has_nul = buf[..nul_inspect_len].contains(&0);

        let valid_utf8_len = match std::str::from_utf8(&buf) {
            Ok(s) => Some(s.len()),
            Err(err) => {
                if err.error_len().is_some() || eof_reached {
                    None
                } else {
                    Some(err.valid_up_to())
                }
            }
        };

        if has_nul || valid_utf8_len.is_none() {
            let preview_len = buf.len().min(HEX_PREVIEW_BYTES);
            let hex_preview = format_hex_ascii_dump(&buf[..preview_len]);
            return Ok(TextDocument {
                path: path_str,
                name,
                content: String::new(),
                is_binary: true,
                truncated: size > HEX_PREVIEW_BYTES as u64,
                size,
                hex_preview: Some(hex_preview),
            });
        }

        let valid_len = valid_utf8_len.unwrap_or(0);
        let text_slice = std::str::from_utf8(&buf[..valid_len]).map_err(|_| {
            CoreError::BinaryFile(format!("Invalid UTF-8 content in {}", file_path.display()))
        })?;

        let truncated = !eof_reached || buf.len() > limit;
        let content = if truncated {
            let mut end = limit.min(text_slice.len());
            while end > 0 && !text_slice.is_char_boundary(end) {
                end -= 1;
            }
            text_slice[..end].to_string()
        } else {
            text_slice.to_string()
        };

        Ok(TextDocument {
            path: path_str,
            name,
            content,
            is_binary: false,
            truncated,
            size,
            hex_preview: None,
        })
    }

    fn write_text_file(&self, path: &str, content: &str) -> Result<FileEntry, CoreError> {
        if path.is_empty() {
            return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
        }
        if path.contains('\0') {
            return Err(CoreError::InvalidInput(
                "Path cannot contain null bytes".to_string(),
            ));
        }

        let file_path = normalize_existing_entry_path(Path::new(path))?;
        write_file_atomic_no_symlink(&file_path, content.as_bytes())?;
        entry_from_path(&file_path)
    }
}

struct AtomicTempGuard {
    path: Option<PathBuf>,
}

impl AtomicTempGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for AtomicTempGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

fn check_regular_write_target(path: &Path) -> Result<Option<fs::Permissions>, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(lmeta) => {
            if lmeta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to write through symbolic link: {}",
                    path.display()
                )));
            }
            if lmeta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Target path is a directory: {}",
                    path.display()
                )));
            }
            if !lmeta.is_file() {
                return Err(CoreError::InvalidInput(format!(
                    "Target path is not a regular file: {}",
                    path.display()
                )));
            }
            Ok(Some(lmeta.permissions()))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(map_io_err(e, path)),
    }
}

fn write_file_atomic_no_symlink(file_path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let existing_perms = check_regular_write_target(file_path)?;
    let parent = file_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput(format!(
                "Target path has invalid file name: {}",
                file_path.display()
            ))
        })?;

    let mut created: Option<(fs::File, PathBuf)> = None;
    for _ in 0..TEMP_WRITE_ATTEMPTS {
        let token = security::generate_random_token_hex(12);
        let candidate = parent.join(format!(".{file_name}.rs_tmp_{token}"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                created = Some((file, candidate));
                break;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(map_io_err(e, &candidate)),
        }
    }

    let (mut tmp_file, tmp_path) = created.ok_or_else(|| {
        CoreError::Io(std::io::Error::new(
            ErrorKind::AlreadyExists,
            "Failed to allocate unique temporary file",
        ))
    })?;
    let mut guard = AtomicTempGuard::new(tmp_path.clone());

    tmp_file
        .write_all(bytes)
        .map_err(|e| map_io_err(e, &tmp_path))?;
    tmp_file.flush().map_err(|e| map_io_err(e, &tmp_path))?;
    if let Some(perms) = existing_perms {
        let _ = tmp_file.set_permissions(perms);
    }
    drop(tmp_file);

    check_regular_write_target(file_path)?;
    #[cfg(windows)]
    {
        if fs::symlink_metadata(file_path).is_ok() {
            fs::remove_file(file_path).map_err(|e| map_io_err(e, file_path))?;
        }
    }
    fs::rename(&tmp_path, file_path).map_err(|e| map_io_err(e, file_path))?;
    guard.disarm();
    Ok(())
}

fn env_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
}

fn env_app_data_dir() -> Option<PathBuf> {
    std::env::var_os("RS_MANAGER_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(security::get_app_data_dir)
}

fn resolve_default_dir() -> Result<PathBuf, CoreError> {
    let android_storage = Path::new(ANDROID_STORAGE_PATH);
    if android_storage.is_dir() && fs::read_dir(android_storage).is_ok() {
        return Ok(android_storage.to_path_buf());
    }

    if let Some(home) = env_home_dir() {
        if home.is_dir() && fs::read_dir(&home).is_ok() {
            return normalize_lexical(&home);
        }
    }

    if let Some(app_dir) = env_app_data_dir() {
        if app_dir.is_dir() && fs::read_dir(&app_dir).is_ok() {
            return normalize_lexical(&app_dir);
        }
    }

    let android_app_files = Path::new("/data/user/0/dev.rsmanager.app/files");
    if android_app_files.is_dir() && fs::read_dir(android_app_files).is_ok() {
        return Ok(android_app_files.to_path_buf());
    }

    std::env::current_dir().map_err(CoreError::Io)
}

fn resolve_dir_path(path: Option<&str>) -> Result<PathBuf, CoreError> {
    let raw = match path {
        None | Some("") => return resolve_default_dir(),
        Some(p) => PathBuf::from(p),
    };

    let meta = fs::metadata(&raw).map_err(|e| map_io_err(e, &raw))?;
    if !meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Not a directory: {}",
            raw.display()
        )));
    }

    if raw.components().any(|c| matches!(c, Component::ParentDir)) {
        fs::canonicalize(&raw).map_err(|e| map_io_err(e, &raw))
    } else {
        normalize_lexical(&raw)
    }
}

fn normalize_existing_entry_path(path: &Path) -> Result<PathBuf, CoreError> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        // Resolve `..` against the real filesystem without dereferencing a trailing symlink.
        if let Some(name) = path.file_name() {
            let parent = match path.parent() {
                Some(p) if !p.as_os_str().is_empty() => p,
                _ => Path::new("."),
            };
            let canon_parent = fs::canonicalize(parent).map_err(|e| map_io_err(e, parent))?;
            return Ok(canon_parent.join(name));
        }
        return fs::canonicalize(path).map_err(|e| map_io_err(e, path));
    }
    normalize_lexical(path)
}

fn normalize_lexical(path: &Path) -> Result<PathBuf, CoreError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };

    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Normal(c) => out.push(c),
        }
    }

    if out.as_os_str().is_empty() {
        out.push("/");
    }
    Ok(out)
}

fn validate_target_dir(target_dir: &str) -> Result<PathBuf, CoreError> {
    if target_dir.is_empty() {
        return Err(CoreError::InvalidInput(
            "Target directory cannot be empty".to_string(),
        ));
    }
    let target = normalize_existing_entry_path(Path::new(target_dir))?;
    let meta = fs::metadata(&target).map_err(|e| map_io_err(e, &target))?;
    if !meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Target is not a directory: {}",
            target.display()
        )));
    }
    Ok(target)
}

fn validate_entry_name(name: &str) -> Result<(), CoreError> {
    if name.is_empty() || name.trim().is_empty() {
        return Err(CoreError::InvalidInput("Name cannot be empty".to_string()));
    }
    if name == "." || name == ".." {
        return Err(CoreError::InvalidInput(format!(
            "Invalid entry name: {name}"
        )));
    }
    if name.contains('/') || name.contains('\\') || security::contains_control_chars(name) {
        return Err(CoreError::InvalidInput(format!(
            "Entry name cannot contain path separators or control characters: {name}"
        )));
    }
    Ok(())
}

fn plan_transfer(
    sources: &[String],
    target_path: &Path,
    canon_target: &Path,
    overwrite: bool,
    op_name: &str,
) -> Result<Vec<(PathBuf, PathBuf)>, CoreError> {
    let mut planned = Vec::with_capacity(sources.len());
    let mut seen_names: HashSet<OsString> = HashSet::new();

    for raw_src in sources {
        if raw_src.is_empty() {
            return Err(CoreError::InvalidInput(
                "Source path cannot be empty".to_string(),
            ));
        }

        let src_path = normalize_existing_entry_path(Path::new(raw_src))?;
        let lmeta = fs::symlink_metadata(&src_path).map_err(|e| map_io_err(e, &src_path))?;

        let src_name = src_path
            .file_name()
            .ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "Cannot {op_name} path without a file name: {}",
                    src_path.display()
                ))
            })?
            .to_os_string();

        if lmeta.is_dir() {
            let canon_src = fs::canonicalize(&src_path).map_err(|e| map_io_err(e, &src_path))?;
            if canon_target.starts_with(&canon_src) {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot {op_name} directory '{}' into itself or a descendant '{}'",
                    src_path.display(),
                    target_path.display()
                )));
            }
        }

        if let Some(src_parent) = src_path.parent() {
            if let Ok(canon_src_parent) = fs::canonicalize(src_parent) {
                if canon_src_parent == *canon_target {
                    return Err(CoreError::InvalidInput(format!(
                        "Source and destination are the same for '{}'",
                        src_path.display()
                    )));
                }
            }
        }

        let dest_path = target_path.join(&src_name);

        if !overwrite && (fs::symlink_metadata(&dest_path).is_ok() || !seen_names.insert(src_name))
        {
            return Err(CoreError::AlreadyExists(
                dest_path.to_string_lossy().into_owned(),
            ));
        }

        planned.push((src_path, dest_path));
    }

    Ok(planned)
}

fn copy_single_entry(
    src: &Path,
    dest: &Path,
    overwrite: bool,
    depth: usize,
    stats: &mut OpStats,
) -> Result<(), CoreError> {
    if depth > MAX_WALK_DEPTH {
        return Err(CoreError::InvalidInput(format!(
            "Directory recursion exceeds maximum depth ({MAX_WALK_DEPTH}): {}",
            src.display()
        )));
    }
    let src_lmeta = fs::symlink_metadata(src).map_err(|e| map_io_err(e, src))?;

    if src_lmeta.file_type().is_symlink() {
        if let Ok(_dest_lmeta) = fs::symlink_metadata(dest) {
            if !overwrite {
                return Err(CoreError::AlreadyExists(
                    dest.to_string_lossy().into_owned(),
                ));
            }
            remove_existing_target(dest)?;
        }
        recreate_symlink(src, dest)?;
        stats.processed_files += 1;
        return Ok(());
    }

    if src_lmeta.is_dir() {
        if let Ok(dest_lmeta) = fs::symlink_metadata(dest) {
            if !overwrite {
                return Err(CoreError::AlreadyExists(
                    dest.to_string_lossy().into_owned(),
                ));
            }
            if !dest_lmeta.is_dir() || dest_lmeta.file_type().is_symlink() {
                fs::remove_file(dest).map_err(|e| map_io_err(e, dest))?;
                fs::create_dir(dest).map_err(|e| map_io_err(e, dest))?;
            }
        } else {
            fs::create_dir(dest).map_err(|e| map_io_err(e, dest))?;
        }
        stats.processed_dirs += 1;

        let read_dir = fs::read_dir(src).map_err(|e| map_io_err(e, src))?;
        for item in read_dir {
            let entry = item.map_err(|e| map_io_err(e, src))?;
            let child_src = src.join(entry.file_name());
            let child_dest = dest.join(entry.file_name());
            copy_single_entry(&child_src, &child_dest, overwrite, depth + 1, stats)?;
        }

        // Apply directory permissions after copying children so read-only source dirs can be populated.
        let _ = fs::set_permissions(dest, src_lmeta.permissions());
        return Ok(());
    }

    if !src_lmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot copy non-regular special file: {}",
            src.display()
        )));
    }

    if let Ok(dest_lmeta) = fs::symlink_metadata(dest) {
        if !overwrite {
            return Err(CoreError::AlreadyExists(
                dest.to_string_lossy().into_owned(),
            ));
        }
        if dest_lmeta.is_dir() && !dest_lmeta.file_type().is_symlink() {
            delete_dir_recursive_raw(dest)?;
        } else if dest_lmeta.file_type().is_symlink() {
            fs::remove_file(dest).map_err(|e| map_io_err(e, dest))?;
        }
    }

    let copied = fs::copy(src, dest).map_err(|e| map_io_err(e, dest))?;
    stats.processed_files += 1;
    stats.total_bytes += copied;
    Ok(())
}

fn move_single_entry(
    src: &Path,
    dest: &Path,
    overwrite: bool,
    depth: usize,
) -> Result<(), CoreError> {
    if depth > MAX_WALK_DEPTH {
        return Err(CoreError::InvalidInput(format!(
            "Directory recursion exceeds maximum depth ({MAX_WALK_DEPTH}): {}",
            src.display()
        )));
    }
    let src_lmeta = fs::symlink_metadata(src).map_err(|e| map_io_err(e, src))?;

    if let Ok(dest_lmeta) = fs::symlink_metadata(dest) {
        if !overwrite {
            return Err(CoreError::AlreadyExists(
                dest.to_string_lossy().into_owned(),
            ));
        }
        if src_lmeta.is_dir() && dest_lmeta.is_dir() && !dest_lmeta.file_type().is_symlink() {
            let read_dir = fs::read_dir(src).map_err(|e| map_io_err(e, src))?;
            for item in read_dir {
                let entry = item.map_err(|e| map_io_err(e, src))?;
                let child_src = src.join(entry.file_name());
                let child_dest = dest.join(entry.file_name());
                move_single_entry(&child_src, &child_dest, overwrite, depth + 1)?;
            }
            fs::remove_dir(src).map_err(|e| map_io_err(e, src))?;
            return Ok(());
        }
        remove_existing_target(dest)?;
    }

    match fs::rename(src, dest) {
        Ok(()) => Ok(()),
        Err(err) if is_cross_device_error(&err) => move_via_copy_and_delete(src, dest, overwrite),
        Err(err) => Err(map_io_err(err, dest)),
    }
}

fn move_via_copy_and_delete(src: &Path, dest: &Path, overwrite: bool) -> Result<(), CoreError> {
    let mut copy_stats = OpStats::default();
    copy_single_entry(src, dest, overwrite, 0, &mut copy_stats)?;
    let mut del_stats = OpStats::default();
    delete_single_entry(src, 0, &mut del_stats)?;
    Ok(())
}

fn is_cross_device_error(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(18)
    }
    #[cfg(windows)]
    {
        err.raw_os_error() == Some(17)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = err;
        false
    }
}

fn remove_existing_target(dest: &Path) -> Result<(), CoreError> {
    let lmeta = fs::symlink_metadata(dest).map_err(|e| map_io_err(e, dest))?;
    if lmeta.file_type().is_symlink() {
        remove_symlink(dest)
    } else if lmeta.is_dir() {
        delete_dir_recursive_raw(dest)
    } else {
        fs::remove_file(dest).map_err(|e| map_io_err(e, dest))
    }
}

fn delete_single_entry(path: &Path, depth: usize, stats: &mut OpStats) -> Result<(), CoreError> {
    if depth > MAX_WALK_DEPTH {
        return Err(CoreError::InvalidInput(format!(
            "Directory recursion exceeds maximum depth ({MAX_WALK_DEPTH}): {}",
            path.display()
        )));
    }
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;

    if lmeta.file_type().is_symlink() {
        remove_symlink(path)?;
        stats.processed_files += 1;
        return Ok(());
    }

    if lmeta.is_dir() {
        let read_dir = fs::read_dir(path).map_err(|e| map_io_err(e, path))?;
        for item in read_dir {
            let entry = item.map_err(|e| map_io_err(e, path))?;
            let child = path.join(entry.file_name());
            delete_single_entry(&child, depth + 1, stats)?;
        }
        fs::remove_dir(path).map_err(|e| map_io_err(e, path))?;
        stats.processed_dirs += 1;
        return Ok(());
    }

    fs::remove_file(path).map_err(|e| map_io_err(e, path))?;
    stats.processed_files += 1;
    stats.total_bytes += lmeta.len();
    Ok(())
}

fn delete_dir_recursive_raw(path: &Path) -> Result<(), CoreError> {
    let mut ignored = OpStats::default();
    delete_single_entry(path, 0, &mut ignored)
}

fn collect_stats_recursive(path: &Path, depth: usize, stats: &mut OpStats) -> Result<(), CoreError> {
    if depth > MAX_WALK_DEPTH {
        return Ok(());
    }
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;
    if lmeta.file_type().is_symlink() {
        stats.processed_files += 1;
        return Ok(());
    }
    if lmeta.is_dir() {
        stats.processed_dirs += 1;
        let read_dir = fs::read_dir(path).map_err(|e| map_io_err(e, path))?;
        for item in read_dir {
            let entry = item.map_err(|e| map_io_err(e, path))?;
            collect_stats_recursive(&path.join(entry.file_name()), depth + 1, stats)?;
        }
        return Ok(());
    }
    stats.processed_files += 1;
    stats.total_bytes += lmeta.len();
    Ok(())
}

fn remove_symlink(path: &Path) -> Result<(), CoreError> {
    #[cfg(windows)]
    {
        if fs::remove_file(path).is_ok() {
            return Ok(());
        }
        fs::remove_dir(path).map_err(|e| map_io_err(e, path))
    }
    #[cfg(not(windows))]
    {
        fs::remove_file(path).map_err(|e| map_io_err(e, path))
    }
}

fn recreate_symlink(src: &Path, dest: &Path) -> Result<(), CoreError> {
    let target = fs::read_link(src).map_err(|e| map_io_err(e, src))?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&target, dest).map_err(|e| map_io_err(e, dest))
    }
    #[cfg(not(unix))]
    {
        let _ = target;
        fs::copy(src, dest)
            .map(|_| ())
            .map_err(|e| map_io_err(e, dest))
    }
}

fn entry_from_path(path: &Path) -> Result<FileEntry, CoreError> {
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;
    let is_symlink = lmeta.file_type().is_symlink();
    let target_meta = if is_symlink {
        fs::metadata(path).ok()
    } else {
        None
    };
    let effective_meta = target_meta.as_ref().unwrap_or(&lmeta);

    let is_dir = if is_symlink {
        target_meta.as_ref().is_some_and(|m| m.is_dir())
    } else {
        lmeta.is_dir()
    };

    let size = if is_dir { 0 } else { effective_meta.len() };
    let modified_unix = extract_modified_unix(effective_meta);
    let permissions = format_permissions(&lmeta);
    let readonly = effective_meta.permissions().readonly();
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let extension = if is_dir {
        None
    } else {
        path.extension().map(|e| e.to_string_lossy().into_owned())
    };

    Ok(FileEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        is_dir,
        is_symlink,
        size,
        modified_unix,
        permissions,
        readonly,
        extension,
    })
}

fn extract_modified_unix(meta: &Metadata) -> i64 {
    match meta.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_secs() as i64,
            Err(e) => -(e.duration().as_secs() as i64),
        },
        Err(_) => 0,
    }
}

fn format_permissions(meta: &Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        let ft = meta.file_type();

        let type_char = if ft.is_symlink() || (mode & 0o170000) == 0o120000 {
            'l'
        } else if ft.is_dir() || (mode & 0o170000) == 0o040000 {
            'd'
        } else {
            match mode & 0o170000 {
                0o010000 => 'p',
                0o020000 => 'c',
                0o060000 => 'b',
                0o140000 => 's',
                _ => '-',
            }
        };

        let mut out = String::with_capacity(10);
        out.push(type_char);
        out.push(if mode & 0o400 != 0 { 'r' } else { '-' });
        out.push(if mode & 0o200 != 0 { 'w' } else { '-' });
        out.push(match (mode & 0o4000 != 0, mode & 0o100 != 0) {
            (true, true) => 's',
            (true, false) => 'S',
            (false, true) => 'x',
            (false, false) => '-',
        });
        out.push(if mode & 0o040 != 0 { 'r' } else { '-' });
        out.push(if mode & 0o020 != 0 { 'w' } else { '-' });
        out.push(match (mode & 0o2000 != 0, mode & 0o010 != 0) {
            (true, true) => 's',
            (true, false) => 'S',
            (false, true) => 'x',
            (false, false) => '-',
        });
        out.push(if mode & 0o004 != 0 { 'r' } else { '-' });
        out.push(if mode & 0o002 != 0 { 'w' } else { '-' });
        out.push(match (mode & 0o1000 != 0, mode & 0o001 != 0) {
            (true, true) => 't',
            (true, false) => 'T',
            (false, true) => 'x',
            (false, false) => '-',
        });
        out
    }

    #[cfg(not(unix))]
    {
        let ft = meta.file_type();
        let type_char = if ft.is_symlink() {
            'l'
        } else if ft.is_dir() {
            'd'
        } else {
            '-'
        };
        let triad = if meta.permissions().readonly() {
            if ft.is_dir() {
                "r-x"
            } else {
                "r--"
            }
        } else if ft.is_dir() {
            "rwx"
        } else {
            "rw-"
        };
        format!("{type_char}{triad}{triad}{triad}")
    }
}

fn sort_entries(entries: &mut [FileEntry], sort_by: SortBy) {
    entries.sort_by(|a, b| {
        let dir_ord = (!a.is_dir).cmp(&(!b.is_dir));
        if dir_ord != Ordering::Equal {
            return dir_ord;
        }

        let primary = match sort_by {
            SortBy::Name => Ordering::Equal,
            SortBy::Size => b.size.cmp(&a.size),
            SortBy::Modified => b.modified_unix.cmp(&a.modified_unix),
            SortBy::Kind => {
                let a_ext = a.extension.as_deref().unwrap_or("").to_lowercase();
                let b_ext = b.extension.as_deref().unwrap_or("").to_lowercase();
                a_ext.cmp(&b_ext)
            }
        };

        if primary != Ordering::Equal {
            return primary;
        }

        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn format_hex_ascii_dump(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    let mut out = String::new();
    for (line_idx, chunk) in bytes.chunks(16).enumerate() {
        if line_idx > 0 {
            out.push('\n');
        }
        let offset = line_idx * 16;
        let _ = write!(out, "{offset:08x}  ");

        for i in 0..16 {
            if i == 8 {
                out.push(' ');
            }
            if let Some(&b) = chunk.get(i) {
                let _ = write!(out, "{b:02x} ");
            } else {
                out.push_str("   ");
            }
        }

        out.push_str(" |");
        for &b in chunk {
            if (0x20..=0x7e).contains(&b) {
                out.push(b as char);
            } else {
                out.push('.');
            }
        }
        out.push('|');
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn move_via_copy_and_delete_preserves_contents_and_removes_source() {
        let tmp = TempDir::new().unwrap();
        let src_dir = tmp.path().join("src_folder");
        fs::create_dir_all(src_dir.join("nested")).unwrap();
        fs::write(src_dir.join("nested/hello.txt"), "Привет мир").unwrap();

        let dest_dir = tmp.path().join("dest_folder");
        move_via_copy_and_delete(&src_dir, &dest_dir, false).unwrap();

        assert!(!src_dir.exists());
        assert_eq!(
            fs::read_to_string(dest_dir.join("nested/hello.txt")).unwrap(),
            "Привет мир"
        );
    }

    #[test]
    fn hex_dump_formats_offset_bytes_and_ascii() {
        let data = b"\x7fELF\x00\x01\x02\x03Hello!";
        let dump = format_hex_ascii_dump(data);
        assert!(dump.starts_with("00000000  7f 45 4c 46 00 01 02 03  48 65 6c 6c 6f 21"));
        assert!(dump.ends_with("|.ELF....Hello!|"));
    }
}
