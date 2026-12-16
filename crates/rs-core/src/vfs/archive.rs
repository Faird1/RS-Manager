use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, BufReader, Cursor, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use sevenz_rust2::{
    ArchiveEntry as SevenZArchiveEntry, ArchiveReader as SevenZReader,
    ArchiveWriter as SevenZWriter, NtTime as SevenZNtTime, Password,
};
use tar::{Archive as TarArchive, Builder as TarBuilder, EntryType};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime as ZipDateTime, ZipArchive, ZipWriter};

use crate::error::CoreError;
use crate::models::{ArchiveFormat, DirListing, FileEntry, OpStats, SortBy, TextDocument};
use crate::security;

const DEFAULT_MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_READ_BYTES: usize = 16 * 1024 * 1024;
const MAX_ARCHIVE_READ_BYTES: usize = 256 * 1024 * 1024;
const MAX_ARCHIVE_LIST_ENTRIES: usize = 100_000;
const MAX_EXTRACT_ENTRIES: usize = 100_000;
const MAX_EXTRACT_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_EXTRACT_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTRACT_RATIO_TRIGGER_BYTES: u64 = 10 * 1024 * 1024;
const MAX_EXTRACT_COMPRESSION_RATIO: u64 = 100;
const MAX_XZ_DECOMPRESS_BYTES: usize = 128 * 1024 * 1024;
const MAX_7Z_MEM_LIMIT_KB: usize = 128 * 1024;
const MAX_7Z_SKIP_BYTES: u64 = 512 * 1024 * 1024;
const MAX_WALK_DEPTH: usize = 128;
const MAX_PREALLOC_ENTRIES: usize = 4096;
const EXTRACT_COPY_CHUNK_BYTES: usize = 64 * 1024;
const BINARY_INSPECT_BYTES: usize = 8 * 1024;
const HEX_PREVIEW_BYTES: usize = 256;
const NT_EPOCH_OFFSET_100NS: u64 = 134_774 * 86_400 * 10_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveKind {
    Zip,
    Tar,
    TarGz,
    TarXz,
    SevenZ,
}

#[derive(Debug, Clone)]
struct RawEntryMeta {
    norm_path: String,
    is_dir: bool,
    is_symlink: bool,
    size: u64,
    modified_unix: i64,
    permissions: String,
}

struct TempFileGuard {
    path: PathBuf,
    disarmed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            disarmed: false,
        }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Parses a virtual archive path such as `"/path/to/app.apk!"` or
/// `"/path/to/app.apk!/res/layout"` into `Some((archive_path, inner_path))`.
pub fn split_archive_path(path: &str) -> Option<(String, String)> {
    if path.is_empty() {
        return None;
    }

    for (idx, _) in path.match_indices('!') {
        let candidate = &path[..idx];
        if candidate.is_empty() {
            continue;
        }
        if is_archive_file(Path::new(candidate)) {
            let raw_inner = &path[idx + 1..];
            let inner = clean_split_inner(raw_inner);
            return Some((candidate.to_string(), inner));
        }
    }

    None
}

/// Returns `true` if `path` has a supported archive file extension.
pub fn is_archive_file(path: &Path) -> bool {
    detect_archive_kind(path).is_some()
}

/// Lists entries inside an archive directory, synthesizing implicit intermediate
/// directories and sorting directories before files according to `sort_by`.
pub fn list_archive_dir(
    archive_path: &str,
    inner_dir: &str,
    show_hidden: bool,
    sort_by: SortBy,
) -> Result<DirListing, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    let norm_dir = normalize_inner_dir(inner_dir)?;

    let raw_entries = collect_archive_entries(&arch_path, kind)?;
    let readonly = !matches!(kind, ArchiveKind::Zip);

    let mut dir_exists = norm_dir.is_empty();
    let mut target_is_file = false;
    let mut children: BTreeMap<String, (FileEntry, bool)> = BTreeMap::new();
    let dir_prefix = if norm_dir.is_empty() {
        String::new()
    } else {
        format!("{norm_dir}/")
    };

    for raw in &raw_entries {
        if raw.norm_path.is_empty() {
            continue;
        }

        if !norm_dir.is_empty() && raw.norm_path == norm_dir {
            if raw.is_dir {
                dir_exists = true;
            } else {
                target_is_file = true;
            }
            continue;
        }

        let rest = if norm_dir.is_empty() {
            raw.norm_path.as_str()
        } else if let Some(stripped) = raw.norm_path.strip_prefix(&dir_prefix) {
            dir_exists = true;
            stripped
        } else {
            continue;
        };

        if rest.is_empty() {
            continue;
        }

        if let Some((child_dir_name, _)) = rest.split_once('/') {
            if child_dir_name.is_empty() || (!show_hidden && child_dir_name.starts_with('.')) {
                continue;
            }
            let child_inner = join_inner(&norm_dir, child_dir_name);
            let child_key = child_dir_name.to_string();
            children
                .entry(child_key)
                .and_modify(|(existing, is_explicit)| {
                    if !*is_explicit && raw.modified_unix > existing.modified_unix {
                        existing.modified_unix = raw.modified_unix;
                    }
                })
                .or_insert_with(|| {
                    (
                        FileEntry {
                            name: child_dir_name.to_string(),
                            path: format_virtual_path(archive_path, &child_inner),
                            is_dir: true,
                            is_symlink: false,
                            size: 0,
                            modified_unix: raw.modified_unix,
                            permissions: "drwxr-xr-x".to_string(),
                            readonly,
                            extension: None,
                        },
                        false,
                    )
                });
        } else {
            let child_name = rest;
            if !show_hidden && child_name.starts_with('.') {
                continue;
            }
            let child_inner = join_inner(&norm_dir, child_name);
            let extension = if raw.is_dir {
                None
            } else {
                Path::new(child_name)
                    .extension()
                    .map(|e| e.to_string_lossy().into_owned())
            };
            let entry = FileEntry {
                name: child_name.to_string(),
                path: format_virtual_path(archive_path, &child_inner),
                is_dir: raw.is_dir,
                is_symlink: raw.is_symlink,
                size: if raw.is_dir { 0 } else { raw.size },
                modified_unix: raw.modified_unix,
                permissions: raw.permissions.clone(),
                readonly,
                extension,
            };
            children.insert(child_name.to_string(), (entry, true));
        }
    }

    if !dir_exists {
        if target_is_file {
            return Err(CoreError::InvalidInput(format!(
                "Not a directory inside archive: {}",
                format_virtual_path(archive_path, &norm_dir)
            )));
        }
        return Err(CoreError::NotFound(format!(
            "Directory not found inside archive: {}",
            format_virtual_path(archive_path, &norm_dir)
        )));
    }

    let mut entries: Vec<FileEntry> = children.into_values().map(|(e, _)| e).collect();
    sort_entries(&mut entries, sort_by);

    let current_path = format_virtual_path(archive_path, &norm_dir);
    let parent_path = if norm_dir.is_empty() {
        Path::new(archive_path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.to_string_lossy().into_owned())
    } else if let Some((parent_inner, _)) = norm_dir.rsplit_once('/') {
        Some(format_virtual_path(archive_path, parent_inner))
    } else {
        Some(format_virtual_path(archive_path, ""))
    };

    Ok(DirListing {
        current_path,
        parent_path,
        entries,
    })
}

/// Reads the raw bytes of a file entry inside an archive.
pub fn read_archive_bytes(archive_path: &str, inner_path: &str) -> Result<Vec<u8>, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    let norm_inner = normalize_inner_file(inner_path)?;

    match kind {
        ArchiveKind::Zip => read_zip_bytes(&arch_path, &norm_inner),
        ArchiveKind::Tar => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            read_tar_bytes(BufReader::new(file), &norm_inner)
        }
        ArchiveKind::TarGz => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            read_tar_bytes(decoder, &norm_inner)
        }
        ArchiveKind::TarXz => {
            let decompressed = decompress_xz_file(&arch_path)?;
            read_tar_bytes(Cursor::new(decompressed), &norm_inner)
        }
        ArchiveKind::SevenZ => read_7z_bytes(&arch_path, &norm_inner),
    }
}

/// Reads a file entry inside an archive as text, performing binary detection
/// (NUL byte & UTF-8 checks) and generating a 256-byte hex preview when binary.
pub fn read_archive_text(
    archive_path: &str,
    inner_path: &str,
    max_bytes: Option<usize>,
) -> Result<TextDocument, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    let norm_inner = normalize_inner_file(inner_path)?;

    let limit = max_bytes
        .unwrap_or(DEFAULT_MAX_TEXT_BYTES)
        .min(MAX_TEXT_READ_BYTES);
    let inspect_cap = limit.max(BINARY_INSPECT_BYTES).saturating_add(4);
    let (bytes, size, eof_reached) =
        read_archive_prefix(&arch_path, kind, &norm_inner, inspect_cap)?;
    let buf = &bytes[..bytes.len().min(inspect_cap)];

    let path_str = format_virtual_path(archive_path, &norm_inner);
    let name = norm_inner
        .rsplit('/')
        .next()
        .unwrap_or(&norm_inner)
        .to_string();

    let nul_inspect_len = buf.len().min(BINARY_INSPECT_BYTES);
    let has_nul = buf[..nul_inspect_len].contains(&0);

    let valid_utf8_len = match std::str::from_utf8(buf) {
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
    let text_slice = std::str::from_utf8(&buf[..valid_len])
        .map_err(|_| CoreError::BinaryFile(format!("Invalid UTF-8 content in {path_str}")))?;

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

/// Writes or replaces a file inside a ZIP/APK archive in-place via streaming
/// rebuild to a sibling temp file followed by atomic rename.
pub fn write_archive_bytes(
    archive_path: &str,
    inner_path: &str,
    data: &[u8],
) -> Result<FileEntry, CoreError> {
    let arch_path = validate_writable_zip(archive_path)?;
    let norm_inner = normalize_inner_file(inner_path)?;
    let now_unix = current_unix_timestamp();
    let now_zip = unix_to_zip_datetime(now_unix);

    let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    let mut existing_compression: Option<CompressionMethod> = None;
    let mut existing_mode: Option<u32> = None;
    let target_prefix = format!("{norm_inner}/");

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);
        if entry_norm == norm_inner {
            if entry.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Target path is a directory inside archive: {}",
                    format_virtual_path(archive_path, &norm_inner)
                )));
            }
            existing_compression = Some(entry.compression());
            existing_mode = entry.unix_mode();
        } else if entry_norm.starts_with(&target_prefix) {
            return Err(CoreError::InvalidInput(format!(
                "Target path is a directory inside archive: {}",
                format_virtual_path(archive_path, &norm_inner)
            )));
        } else if !entry.is_dir() && is_ancestor_of(&entry_norm, &norm_inner) {
            return Err(CoreError::InvalidInput(format!(
                "Parent path '{}' is a file inside archive",
                entry_norm
            )));
        }
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&arch_path)?;
    {
        let mut writer = ZipWriter::new(tmp_file);
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
            let entry_norm = {
                let entry_name = entry.name().map_err(map_zip_err)?;
                normalize_zip_entry_name(&entry_name)
            };
            if entry_norm == norm_inner {
                continue;
            }
            writer.raw_copy_file(entry).map_err(map_zip_err)?;
        }

        let compression = if should_store_uncompressed(&norm_inner)
            || existing_compression == Some(CompressionMethod::Stored)
        {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        let unix_mode = existing_mode.map(|m| m & 0o777).unwrap_or(0o644);
        let options = SimpleFileOptions::default()
            .compression_method(compression)
            .unix_permissions(unix_mode)
            .last_modified_time(now_zip);

        writer.start_file(&norm_inner, options).map_err(map_zip_err)?;
        writer.write_all(data).map_err(CoreError::Io)?;
        let mut out_file = writer.finish().map_err(map_zip_err)?;
        out_file.flush().map_err(CoreError::Io)?;
    }

    drop(archive);
    replace_file_atomically(guard.path(), &arch_path)?;
    guard.disarm();

    let name = norm_inner
        .rsplit('/')
        .next()
        .unwrap_or(&norm_inner)
        .to_string();
    let extension = Path::new(&name)
        .extension()
        .map(|e| e.to_string_lossy().into_owned());
    let mode_bits = existing_mode.map(|m| m & 0o777).unwrap_or(0o644);

    Ok(FileEntry {
        name,
        path: format_virtual_path(archive_path, &norm_inner),
        is_dir: false,
        is_symlink: false,
        size: data.len() as u64,
        modified_unix: now_unix,
        permissions: format_mode_string(mode_bits, false, false),
        readonly: false,
        extension,
    })
}

/// Writes or replaces a UTF-8 text file inside a ZIP/APK archive in-place.
pub fn write_archive_text(
    archive_path: &str,
    inner_path: &str,
    content: &str,
) -> Result<FileEntry, CoreError> {
    write_archive_bytes(archive_path, inner_path, content.as_bytes())
}

/// Adds local files and directories into a ZIP/APK archive in-place.
pub fn add_local_entries_to_archive(
    sources: &[String],
    archive_path: &str,
    inner_target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    let arch_path = validate_writable_zip(archive_path)?;
    let canon_arch = fs::canonicalize(&arch_path).ok();
    let norm_target_dir = normalize_inner_dir(inner_target_dir)?;

    if sources.is_empty() {
        return Ok(OpStats::default());
    }

    let mut planned: Vec<(PathBuf, String, bool)> = Vec::new();
    let mut planned_set: HashSet<String> = HashSet::new();
    let mut planned_files: HashSet<String> = HashSet::new();
    let mut planned_dirs: HashSet<String> = HashSet::new();

    for raw_src in sources {
        if raw_src.is_empty() {
            return Err(CoreError::InvalidInput(
                "Source path cannot be empty".to_string(),
            ));
        }
        let src_path = PathBuf::from(raw_src);
        let lmeta = fs::symlink_metadata(&src_path).map_err(|e| map_io_err(e, &src_path))?;
        if lmeta.file_type().is_symlink() {
            continue;
        }
        if let (Some(ca), Ok(cs)) = (&canon_arch, fs::canonicalize(&src_path)) {
            if *ca == cs || (lmeta.is_dir() && ca.starts_with(&cs)) {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot add archive '{}' into itself",
                    arch_path.display()
                )));
            }
        }
        let base_name = src_path
            .file_name()
            .ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "Source path has no file name: {}",
                    src_path.display()
                ))
            })?
            .to_string_lossy()
            .into_owned();
        let dest_inner = join_inner(&norm_target_dir, &base_name);

        collect_local_entries_for_archive(&src_path, &dest_inner, 0, &mut planned)?;
    }

    for (_, inner, is_dir) in &planned {
        if !overwrite && !planned_set.insert(inner.clone()) {
            return Err(CoreError::AlreadyExists(format_virtual_path(
                archive_path,
                inner,
            )));
        }
        if *is_dir {
            planned_dirs.insert(inner.clone());
        } else {
            planned_files.insert(inner.clone());
        }
    }

    let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    let mut existing_paths: HashSet<String> = HashSet::new();
    let mut existing_dirs: HashSet<String> = HashSet::new();

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);
        if entry_norm.is_empty() {
            continue;
        }
        if !norm_target_dir.is_empty()
            && !entry.is_dir()
            && (entry_norm == norm_target_dir || is_ancestor_of(&entry_norm, &norm_target_dir))
        {
            return Err(CoreError::InvalidInput(format!(
                "Target directory '{}' collides with existing file in archive",
                norm_target_dir
            )));
        }
        existing_paths.insert(entry_norm.clone());
        if entry.is_dir() {
            existing_dirs.insert(entry_norm.clone());
        }
        let mut cursor = entry_norm.as_str();
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            existing_dirs.insert(parent.to_string());
            existing_paths.insert(parent.to_string());
            cursor = parent;
        }
    }

    if !overwrite {
        for (_, inner, is_dir) in &planned {
            if *is_dir {
                // Collides if already exists as file or dir
                if existing_paths.contains(inner) {
                    return Err(CoreError::AlreadyExists(format_virtual_path(
                        archive_path,
                        inner,
                    )));
                }
            } else if existing_paths.contains(inner) || existing_dirs.contains(inner) {
                return Err(CoreError::AlreadyExists(format_virtual_path(
                    archive_path,
                    inner,
                )));
            }
        }
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&arch_path)?;
    let mut stats = OpStats::default();
    {
        let mut writer = ZipWriter::new(tmp_file);
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
            let entry_norm = {
                let entry_name = entry.name().map_err(map_zip_err)?;
                normalize_zip_entry_name(&entry_name)
            };
            let should_drop = planned_files.contains(&entry_norm)
                || planned_dirs.contains(&entry_norm)
                || planned_files
                    .iter()
                    .any(|pf| is_ancestor_of(pf, &entry_norm));
            if should_drop {
                continue;
            }
            writer.raw_copy_file(entry).map_err(map_zip_err)?;
        }

        // Deduplicate planned entries keeping the last one when overwrite == true.
        let mut seen_out = HashSet::new();
        let mut unique_planned = Vec::with_capacity(planned.len());
        for item in planned.into_iter().rev() {
            if seen_out.insert(item.1.clone()) {
                unique_planned.push(item);
            }
        }
        unique_planned.reverse();

        for (src_path, inner, is_dir) in unique_planned {
            let meta = fs::symlink_metadata(&src_path).map_err(|e| map_io_err(e, &src_path))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let mtime = unix_to_zip_datetime(extract_modified_unix(&meta));
            if is_dir {
                let mode = extract_unix_mode(&meta, true);
                let options = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Stored)
                    .unix_permissions(mode)
                    .last_modified_time(mtime);
                writer
                    .add_directory(format!("{inner}/"), options)
                    .map_err(map_zip_err)?;
                stats.processed_dirs += 1;
            } else {
                if !meta.is_file() {
                    continue;
                }
                let mode = extract_unix_mode(&meta, false);
                let compression = if should_store_uncompressed(&inner) {
                    CompressionMethod::Stored
                } else {
                    CompressionMethod::Deflated
                };
                let options = SimpleFileOptions::default()
                    .compression_method(compression)
                    .unix_permissions(mode)
                    .last_modified_time(mtime);
                writer.start_file(&inner, options).map_err(map_zip_err)?;
                let mut src_file = File::open(&src_path).map_err(|e| map_io_err(e, &src_path))?;
                let copied = io::copy(&mut src_file, &mut writer).map_err(CoreError::Io)?;
                stats.processed_files += 1;
                stats.total_bytes += copied;
            }
        }

        let mut out_file = writer.finish().map_err(map_zip_err)?;
        out_file.flush().map_err(CoreError::Io)?;
    }

    drop(archive);
    replace_file_atomically(guard.path(), &arch_path)?;
    guard.disarm();

    Ok(stats)
}

/// Deletes files or directories (including implicit directories and all
/// descendants) from a ZIP/APK archive in-place.
pub fn delete_archive_entries(
    archive_path: &str,
    inner_paths: &[String],
) -> Result<OpStats, CoreError> {
    let arch_path = validate_writable_zip(archive_path)?;
    if inner_paths.is_empty() {
        return Ok(OpStats::default());
    }

    let mut targets = Vec::with_capacity(inner_paths.len());
    let mut seen = HashSet::new();
    for raw in inner_paths {
        let norm = normalize_inner_file(raw)?;
        if seen.insert(norm.clone()) {
            targets.push(norm);
        }
    }

    let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    let mut matched_exact = vec![false; targets.len()];
    let mut matched_descendant = vec![false; targets.len()];

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);
        for (idx, target) in targets.iter().enumerate() {
            if entry_norm == *target {
                matched_exact[idx] = true;
            } else if is_ancestor_of(target, &entry_norm) {
                matched_descendant[idx] = true;
            }
        }
    }

    for (idx, target) in targets.iter().enumerate() {
        if !matched_exact[idx] && !matched_descendant[idx] {
            return Err(CoreError::NotFound(format!(
                "Archive entry not found: {}",
                format_virtual_path(archive_path, target)
            )));
        }
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&arch_path)?;
    let mut stats = OpStats::default();
    {
        let mut writer = ZipWriter::new(tmp_file);
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
            let entry_norm = {
                let entry_name = entry.name().map_err(map_zip_err)?;
                normalize_zip_entry_name(&entry_name)
            };
            let should_delete = targets
                .iter()
                .any(|t| entry_norm == *t || is_ancestor_of(t, &entry_norm));
            if should_delete {
                if entry.is_dir() {
                    stats.processed_dirs += 1;
                } else {
                    stats.processed_files += 1;
                    stats.total_bytes += entry.size();
                }
                continue;
            }
            writer.raw_copy_file(entry).map_err(map_zip_err)?;
        }

        let mut out_file = writer.finish().map_err(map_zip_err)?;
        out_file.flush().map_err(CoreError::Io)?;
    }

    // Account for implicit directories that had no explicit trailing-slash entry.
    for idx in 0..targets.len() {
        if !matched_exact[idx] && matched_descendant[idx] {
            stats.processed_dirs += 1;
        }
    }

    drop(archive);
    replace_file_atomically(guard.path(), &arch_path)?;
    guard.disarm();

    Ok(stats)
}

/// Creates a new directory entry inside a ZIP/APK archive in-place.
pub fn create_archive_dir(
    archive_path: &str,
    parent_inner: &str,
    name: &str,
) -> Result<FileEntry, CoreError> {
    let arch_path = validate_writable_zip(archive_path)?;
    validate_entry_name(name)?;
    let norm_parent = normalize_inner_dir(parent_inner)?;
    let new_dir_norm = join_inner(&norm_parent, name);
    let now_unix = current_unix_timestamp();
    let now_zip = unix_to_zip_datetime(now_unix);

    let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);
        if entry_norm == new_dir_norm || is_ancestor_of(&new_dir_norm, &entry_norm) {
            return Err(CoreError::AlreadyExists(format_virtual_path(
                archive_path,
                &new_dir_norm,
            )));
        }
        if !entry.is_dir() && is_ancestor_of(&entry_norm, &new_dir_norm) {
            return Err(CoreError::InvalidInput(format!(
                "Parent path '{}' is a file inside archive",
                entry_norm
            )));
        }
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&arch_path)?;
    {
        let mut writer = ZipWriter::new(tmp_file);
        for i in 0..archive.len() {
            let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
            writer.raw_copy_file(entry).map_err(map_zip_err)?;
        }

        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o755)
            .last_modified_time(now_zip);
        writer
            .add_directory(format!("{new_dir_norm}/"), options)
            .map_err(map_zip_err)?;
        let mut out_file = writer.finish().map_err(map_zip_err)?;
        out_file.flush().map_err(CoreError::Io)?;
    }

    drop(archive);
    replace_file_atomically(guard.path(), &arch_path)?;
    guard.disarm();

    Ok(FileEntry {
        name: name.to_string(),
        path: format_virtual_path(archive_path, &new_dir_norm),
        is_dir: true,
        is_symlink: false,
        size: 0,
        modified_unix: now_unix,
        permissions: "drwxr-xr-x".to_string(),
        readonly: false,
        extension: None,
    })
}

/// Renames a file or directory (including implicit directories and descendants)
/// inside a ZIP/APK archive in-place.
pub fn rename_archive_entry(
    archive_path: &str,
    inner_path: &str,
    new_name: &str,
) -> Result<FileEntry, CoreError> {
    let arch_path = validate_writable_zip(archive_path)?;
    validate_entry_name(new_name)?;
    let norm_inner = normalize_inner_file(inner_path)?;

    let dest_norm = match norm_inner.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/{new_name}"),
        None => new_name.to_string(),
    };
    if dest_norm == norm_inner {
        return Err(CoreError::AlreadyExists(format_virtual_path(
            archive_path,
            &dest_norm,
        )));
    }

    let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    let mut found_exact_file = false;
    let mut found_dir = false;
    let mut result_size = 0u64;
    let mut result_mtime = 0i64;
    let mut result_perms = String::new();

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);

        if entry_norm == dest_norm || is_ancestor_of(&dest_norm, &entry_norm) {
            return Err(CoreError::AlreadyExists(format_virtual_path(
                archive_path,
                &dest_norm,
            )));
        }

        if entry_norm == norm_inner {
            if entry.is_dir() {
                found_dir = true;
                result_mtime = entry
                    .last_modified()
                    .map(zip_datetime_to_unix)
                    .unwrap_or(0);
                result_perms = format_zip_permissions(entry.unix_mode(), true);
            } else {
                found_exact_file = true;
                result_size = entry.size();
                result_mtime = entry
                    .last_modified()
                    .map(zip_datetime_to_unix)
                    .unwrap_or(0);
                result_perms = format_zip_permissions(entry.unix_mode(), false);
            }
        } else if is_ancestor_of(&norm_inner, &entry_norm) {
            found_dir = true;
            let child_mtime = entry
                .last_modified()
                .map(zip_datetime_to_unix)
                .unwrap_or(0);
            if child_mtime > result_mtime {
                result_mtime = child_mtime;
            }
        }
    }

    if !found_exact_file && !found_dir {
        return Err(CoreError::NotFound(format!(
            "Archive entry not found: {}",
            format_virtual_path(archive_path, &norm_inner)
        )));
    }

    let source_is_dir = found_dir && !found_exact_file;
    if source_is_dir && result_perms.is_empty() {
        result_perms = "drwxr-xr-x".to_string();
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&arch_path)?;
    {
        let mut writer = ZipWriter::new(tmp_file);
        for i in 0..archive.len() {
            let (entry_norm, is_dir, compression, unix_mode, last_mod) = {
                let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
                let entry_name = entry.name().map_err(map_zip_err)?;
                (
                    normalize_zip_entry_name(&entry_name),
                    entry.is_dir(),
                    entry.compression(),
                    entry.unix_mode(),
                    entry.last_modified(),
                )
            };

            if !source_is_dir && entry_norm == norm_inner {
                if should_store_uncompressed(&dest_norm)
                    && compression != CompressionMethod::Stored
                {
                    let mut src_entry = archive.by_index(i).map_err(map_zip_err)?;
                    let buf = security::read_limited(&mut src_entry, MAX_ARCHIVE_READ_BYTES)
                        .map_err(map_archive_read_err)?;
                    let mut opts = SimpleFileOptions::default()
                        .compression_method(CompressionMethod::Stored)
                        .unix_permissions(unix_mode.map(|m| m & 0o777).unwrap_or(0o644));
                    if let Some(dt) = last_mod {
                        opts = opts.last_modified_time(dt);
                    }
                    writer.start_file(&dest_norm, opts).map_err(map_zip_err)?;
                    writer.write_all(&buf).map_err(CoreError::Io)?;
                } else {
                    let raw_entry = archive.by_index_raw(i).map_err(map_zip_err)?;
                    writer
                        .raw_copy_file_rename(raw_entry, &dest_norm)
                        .map_err(map_zip_err)?;
                }
            } else if source_is_dir && entry_norm == norm_inner {
                let raw_entry = archive.by_index_raw(i).map_err(map_zip_err)?;
                writer
                    .raw_copy_file_rename(raw_entry, format!("{dest_norm}/"))
                    .map_err(map_zip_err)?;
            } else if source_is_dir && is_ancestor_of(&norm_inner, &entry_norm) {
                let suffix = &entry_norm[norm_inner.len() + 1..];
                let renamed_norm = format!("{dest_norm}/{suffix}");
                let renamed_zip = if is_dir {
                    format!("{renamed_norm}/")
                } else {
                    renamed_norm
                };
                let raw_entry = archive.by_index_raw(i).map_err(map_zip_err)?;
                writer
                    .raw_copy_file_rename(raw_entry, renamed_zip)
                    .map_err(map_zip_err)?;
            } else {
                let raw_entry = archive.by_index_raw(i).map_err(map_zip_err)?;
                writer.raw_copy_file(raw_entry).map_err(map_zip_err)?;
            }
        }

        let mut out_file = writer.finish().map_err(map_zip_err)?;
        out_file.flush().map_err(CoreError::Io)?;
    }

    drop(archive);
    replace_file_atomically(guard.path(), &arch_path)?;
    guard.disarm();

    let extension = if source_is_dir {
        None
    } else {
        Path::new(new_name)
            .extension()
            .map(|e| e.to_string_lossy().into_owned())
    };

    Ok(FileEntry {
        name: new_name.to_string(),
        path: format_virtual_path(archive_path, &dest_norm),
        is_dir: source_is_dir,
        is_symlink: false,
        size: if source_is_dir { 0 } else { result_size },
        modified_unix: result_mtime,
        permissions: result_perms,
        readonly: false,
        extension,
    })
}

/// Extracts specific inner files or directories from an archive into `target_dir`.
/// Each selected entry is placed under `target_dir` by its basename (preserving
/// relative subtree structure for directories), mirroring `LocalFs::copy_entries`.
pub fn extract_archive_entries(
    archive_path: &str,
    inner_paths: &[String],
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    let canon_target = prepare_extract_target_dir(target_dir)?;

    if inner_paths.is_empty() {
        return Ok(OpStats::default());
    }

    let mut targets = Vec::with_capacity(inner_paths.len());
    let mut seen = HashSet::new();
    for raw in inner_paths {
        let norm = normalize_inner_file(raw)?;
        if seen.insert(norm.clone()) {
            targets.push(norm);
        }
    }

    let arch_size = fs::metadata(&arch_path).map(|m| m.len()).unwrap_or(0);
    match kind {
        ArchiveKind::Zip => {
            extract_zip_selected(&arch_path, &targets, &canon_target, overwrite, archive_path)
        }
        ArchiveKind::Tar => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            extract_tar_selected(
                BufReader::new(file),
                &targets,
                &canon_target,
                overwrite,
                archive_path,
                None,
            )
        }
        ArchiveKind::TarGz => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            extract_tar_selected(
                decoder,
                &targets,
                &canon_target,
                overwrite,
                archive_path,
                Some(arch_size),
            )
        }
        ArchiveKind::TarXz => {
            let decompressed = decompress_xz_file(&arch_path)?;
            extract_tar_selected(
                Cursor::new(decompressed),
                &targets,
                &canon_target,
                overwrite,
                archive_path,
                Some(arch_size),
            )
        }
        ArchiveKind::SevenZ => {
            extract_7z_selected(&arch_path, &targets, &canon_target, overwrite, archive_path)
        }
    }
}

/// Creates a new archive of `format` from local `sources` at `archive_path`.
pub fn create_archive(
    sources: &[String],
    archive_path: &str,
    format: ArchiveFormat,
) -> Result<FileEntry, CoreError> {
    if archive_path.is_empty() {
        return Err(CoreError::InvalidInput(
            "Archive path cannot be empty".to_string(),
        ));
    }
    if sources.is_empty() {
        return Err(CoreError::InvalidInput(
            "At least one source path is required".to_string(),
        ));
    }

    let out_path = PathBuf::from(archive_path);
    if let Ok(meta) = fs::metadata(&out_path) {
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "Archive path is a directory: {}",
                out_path.display()
            )));
        }
    }
    let parent = out_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent_meta = fs::metadata(parent).map_err(|e| map_io_err(e, parent))?;
    if !parent_meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Archive parent is not a directory: {}",
            parent.display()
        )));
    }

    let canon_out = fs::canonicalize(&out_path).ok();
    let mut planned: Vec<(PathBuf, String, bool)> = Vec::new();

    for raw_src in sources {
        if raw_src.is_empty() {
            return Err(CoreError::InvalidInput(
                "Source path cannot be empty".to_string(),
            ));
        }
        let src_path = PathBuf::from(raw_src);
        let lmeta = fs::symlink_metadata(&src_path).map_err(|e| map_io_err(e, &src_path))?;
        if lmeta.file_type().is_symlink() {
            continue;
        }
        if let (Some(co), Ok(cs)) = (&canon_out, fs::canonicalize(&src_path)) {
            if *co == cs || (lmeta.is_dir() && co.starts_with(&cs)) {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot archive output file '{}' into itself",
                    out_path.display()
                )));
            }
        }
        let base_name = src_path
            .file_name()
            .ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "Source path has no file name: {}",
                    src_path.display()
                ))
            })?
            .to_string_lossy()
            .into_owned();
        collect_local_entries_for_archive(&src_path, &base_name, 0, &mut planned)?;
    }

    let (tmp_file, mut guard) = create_sibling_temp_file(&out_path)?;

    match format {
        ArchiveFormat::Zip | ArchiveFormat::Apk => {
            let mut writer = ZipWriter::new(tmp_file);
            for (src_path, inner, is_dir) in &planned {
                let meta = fs::symlink_metadata(src_path).map_err(|e| map_io_err(e, src_path))?;
                if meta.file_type().is_symlink() {
                    continue;
                }
                let mtime = unix_to_zip_datetime(extract_modified_unix(&meta));
                if *is_dir {
                    let options = SimpleFileOptions::default()
                        .compression_method(CompressionMethod::Stored)
                        .unix_permissions(extract_unix_mode(&meta, true))
                        .last_modified_time(mtime);
                    writer
                        .add_directory(format!("{inner}/"), options)
                        .map_err(map_zip_err)?;
                } else {
                    if !meta.is_file() {
                        continue;
                    }
                    let compression = if should_store_uncompressed(inner) {
                        CompressionMethod::Stored
                    } else {
                        CompressionMethod::Deflated
                    };
                    let options = SimpleFileOptions::default()
                        .compression_method(compression)
                        .unix_permissions(extract_unix_mode(&meta, false))
                        .last_modified_time(mtime);
                    writer.start_file(inner, options).map_err(map_zip_err)?;
                    let mut src_file = File::open(src_path).map_err(|e| map_io_err(e, src_path))?;
                    io::copy(&mut src_file, &mut writer).map_err(CoreError::Io)?;
                }
            }
            let mut f = writer.finish().map_err(map_zip_err)?;
            f.flush().map_err(CoreError::Io)?;
        }
        ArchiveFormat::Tar => {
            let mut builder = TarBuilder::new(tmp_file);
            write_tar_entries(&mut builder, &planned)?;
            let mut f = builder.into_inner().map_err(CoreError::Io)?;
            f.flush().map_err(CoreError::Io)?;
        }
        ArchiveFormat::TarGz => {
            let encoder = GzEncoder::new(tmp_file, Compression::default());
            let mut builder = TarBuilder::new(encoder);
            write_tar_entries(&mut builder, &planned)?;
            let encoder = builder.into_inner().map_err(CoreError::Io)?;
            let mut f = encoder.finish().map_err(CoreError::Io)?;
            f.flush().map_err(CoreError::Io)?;
        }
        ArchiveFormat::SevenZ => {
            let mut sz = SevenZWriter::new(tmp_file).map_err(map_7z_err)?;
            for (src_path, inner, is_dir) in &planned {
                let meta = fs::symlink_metadata(src_path).map_err(|e| map_io_err(e, src_path))?;
                if meta.file_type().is_symlink() {
                    continue;
                }
                let mut entry = SevenZArchiveEntry::from_path(src_path, inner.clone());
                if *is_dir {
                    entry.is_directory = true;
                    sz.push_archive_entry(entry, None::<File>)
                        .map_err(map_7z_err)?;
                } else {
                    if !meta.is_file() {
                        continue;
                    }
                    if meta.len() == 0 {
                        sz.push_archive_entry(entry, None::<File>)
                            .map_err(map_7z_err)?;
                    } else {
                        let f = File::open(src_path).map_err(|e| map_io_err(e, src_path))?;
                        sz.push_archive_entry(entry, Some(f)).map_err(map_7z_err)?;
                    }
                }
            }
            let mut f = sz.finish().map_err(CoreError::Io)?;
            f.flush().map_err(CoreError::Io)?;
        }
    }

    replace_file_atomically(guard.path(), &out_path)?;
    guard.disarm();

    local_entry_from_path(&out_path)
}

/// Extracts all entries from an archive into `target_dir`, protecting against
/// zip-slip (`..`, absolute paths, Windows drive prefixes, symlink escapes).
pub fn extract_archive(
    archive_path: &str,
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    let canon_target = prepare_extract_target_dir(target_dir)?;
    let arch_size = fs::metadata(&arch_path).map(|m| m.len()).unwrap_or(0);

    match kind {
        ArchiveKind::Zip => extract_zip_all(&arch_path, &canon_target, overwrite),
        ArchiveKind::Tar => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            extract_tar_all(BufReader::new(file), &canon_target, overwrite, None)
        }
        ArchiveKind::TarGz => {
            let file = File::open(&arch_path).map_err(|e| map_io_err(e, &arch_path))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            extract_tar_all(decoder, &canon_target, overwrite, Some(arch_size))
        }
        ArchiveKind::TarXz => {
            let decompressed = decompress_xz_file(&arch_path)?;
            extract_tar_all(
                Cursor::new(decompressed),
                &canon_target,
                overwrite,
                Some(arch_size),
            )
        }
        ArchiveKind::SevenZ => extract_7z_all(&arch_path, &canon_target, overwrite),
    }
}

// ============================================================================
// Internal Archive Readers & Extractors
// ============================================================================

fn collect_archive_entries(
    arch_path: &Path,
    kind: ArchiveKind,
) -> Result<Vec<RawEntryMeta>, CoreError> {
    match kind {
        ArchiveKind::Zip => collect_zip_entries(arch_path),
        ArchiveKind::Tar => {
            let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
            collect_tar_entries(BufReader::new(file))
        }
        ArchiveKind::TarGz => {
            let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            collect_tar_entries(decoder)
        }
        ArchiveKind::TarXz => {
            let decompressed = decompress_xz_file(arch_path)?;
            collect_tar_entries(Cursor::new(decompressed))
        }
        ArchiveKind::SevenZ => collect_7z_entries(arch_path),
    }
}

struct ExtractBudget {
    entries: usize,
    total_bytes: u64,
    archive_compressed_bytes: Option<u64>,
}

impl ExtractBudget {
    fn new(archive_compressed_bytes: Option<u64>) -> Self {
        Self {
            entries: 0,
            total_bytes: 0,
            archive_compressed_bytes,
        }
    }

    fn count_entry(&mut self) -> Result<(), CoreError> {
        self.entries = self.entries.saturating_add(1);
        if self.entries > MAX_EXTRACT_ENTRIES {
            return Err(CoreError::Archive(format!(
                "Archive exceeds maximum extraction entry limit ({MAX_EXTRACT_ENTRIES})"
            )));
        }
        Ok(())
    }

    fn check_output_bytes(
        &self,
        entry_written: u64,
        entry_compressed_size: Option<u64>,
    ) -> Result<(), CoreError> {
        if entry_written > MAX_EXTRACT_ENTRY_BYTES {
            return Err(CoreError::Archive(format!(
                "Archive entry exceeds maximum uncompressed size limit ({MAX_EXTRACT_ENTRY_BYTES} bytes)"
            )));
        }
        let projected_total = self.total_bytes.saturating_add(entry_written);
        if projected_total > MAX_EXTRACT_TOTAL_BYTES {
            return Err(CoreError::Archive(format!(
                "Archive extraction exceeds total uncompressed size limit ({MAX_EXTRACT_TOTAL_BYTES} bytes)"
            )));
        }
        if let Some(comp) = entry_compressed_size {
            if entry_written > MAX_EXTRACT_RATIO_TRIGGER_BYTES
                && comp > 0
                && entry_written / comp > MAX_EXTRACT_COMPRESSION_RATIO
            {
                return Err(CoreError::Archive(format!(
                    "Archive entry rejected as suspected decompression bomb (ratio > {MAX_EXTRACT_COMPRESSION_RATIO}x)"
                )));
            }
        }
        if let Some(arch_comp) = self.archive_compressed_bytes {
            if projected_total > MAX_EXTRACT_RATIO_TRIGGER_BYTES
                && arch_comp > 0
                && projected_total / arch_comp > MAX_EXTRACT_COMPRESSION_RATIO
            {
                return Err(CoreError::Archive(format!(
                    "Archive rejected as suspected decompression bomb (ratio > {MAX_EXTRACT_COMPRESSION_RATIO}x)"
                )));
            }
        }
        Ok(())
    }

    fn record_bytes(&mut self, entry_written: u64) {
        self.total_bytes = self.total_bytes.saturating_add(entry_written);
    }
}

struct LimitedWriter {
    inner: Vec<u8>,
    max_bytes: usize,
}

impl LimitedWriter {
    fn new(max_bytes: usize) -> Self {
        Self {
            inner: Vec::with_capacity(max_bytes.min(64 * 1024)),
            max_bytes,
        }
    }

    fn into_inner(self) -> Vec<u8> {
        self.inner
    }
}

impl Write for LimitedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let projected = self
            .inner
            .len()
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "Decompressed size overflow"))?;
        if projected > self.max_bytes {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                format!(
                    "Decompressed XZ stream exceeds safety limit of {} bytes",
                    self.max_bytes
                ),
            ));
        }
        self.inner.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn nt_time_to_unix(nt_time: SevenZNtTime) -> i64 {
    let raw: u64 = nt_time.into();
    if raw == 0 {
        return 0;
    }
    if raw >= NT_EPOCH_OFFSET_100NS {
        ((raw - NT_EPOCH_OFFSET_100NS) / 10_000_000) as i64
    } else {
        -(((NT_EPOCH_OFFSET_100NS - raw) / 10_000_000) as i64)
    }
}

fn open_7z_reader(arch_path: &Path) -> Result<SevenZReader<File>, CoreError> {
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    SevenZReader::new_with_memory_limit(file, Password::empty(), MAX_7Z_MEM_LIMIT_KB)
        .map_err(map_7z_err)
}

fn copy_to_sink_limited<R: Read + ?Sized>(
    reader: &mut R,
    max_bytes: u64,
) -> Result<u64, io::Error> {
    let mut buf = [0u8; 32 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                format!("7z solid-block skip exceeded safety limit of {max_bytes} bytes"),
            ));
        }
    }
    Ok(total)
}

fn is_zip_unix_symlink(unix_mode: Option<u32>) -> bool {
    unix_mode.is_some_and(|m| (m & 0o170000) == 0o120000)
}

fn collect_zip_entries(arch_path: &Path) -> Result<Vec<RawEntryMeta>, CoreError> {
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;
    if archive.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "ZIP archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }
    let mut out = Vec::with_capacity(archive.len().min(MAX_PREALLOC_ENTRIES));

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let norm = normalize_zip_entry_name(&entry_name);
        if norm.is_empty() {
            continue;
        }
        let unix_mode = entry.unix_mode();
        let is_symlink = is_zip_unix_symlink(unix_mode);
        let is_dir = entry.is_dir();
        let modified_unix = entry
            .last_modified()
            .map(zip_datetime_to_unix)
            .unwrap_or(0);
        let permissions = format_zip_permissions(unix_mode, is_dir);
        out.push(RawEntryMeta {
            norm_path: norm,
            is_dir,
            is_symlink,
            size: entry.size(),
            modified_unix,
            permissions,
        });
    }

    Ok(out)
}

fn collect_tar_entries<R: Read>(reader: R) -> Result<Vec<RawEntryMeta>, CoreError> {
    let mut archive = TarArchive::new(reader);
    let mut out = Vec::new();
    let entries = archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("Failed to read TAR entries: {e}")))?;

    for item in entries {
        if out.len() >= MAX_ARCHIVE_LIST_ENTRIES {
            return Err(CoreError::Archive(format!(
                "TAR archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
            )));
        }
        let entry = item
            .map_err(|e| CoreError::Archive(format!("Failed to read TAR entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| CoreError::Archive(format!("Invalid TAR entry path: {e}")))?;
        let norm = normalize_tar_entry_name(&raw_path.to_string_lossy());
        if norm.is_empty() {
            continue;
        }
        let header = entry.header();
        let entry_type = header.entry_type();
        let is_dir = entry_type.is_dir();
        let is_symlink = entry_type.is_symlink();
        let size = header.size().unwrap_or(0);
        let modified_unix = header.mtime().unwrap_or(0) as i64;
        let mode = header.mode().ok();
        let permissions = match mode {
            Some(m) => format_mode_string(m, is_dir, is_symlink),
            None => default_perm_string(is_dir, is_symlink),
        };
        out.push(RawEntryMeta {
            norm_path: norm,
            is_dir,
            is_symlink,
            size,
            modified_unix,
            permissions,
        });
    }

    Ok(out)
}

fn collect_7z_entries(arch_path: &Path) -> Result<Vec<RawEntryMeta>, CoreError> {
    let reader = open_7z_reader(arch_path)?;
    let files = &reader.archive().files;
    if files.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "7Z archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }
    let mut out = Vec::with_capacity(files.len().min(MAX_PREALLOC_ENTRIES));

    for entry in files {
        let norm = normalize_zip_entry_name(entry.name());
        if norm.is_empty() {
            continue;
        }
        let is_dir = entry.is_directory();
        let modified_unix = if entry.has_last_modified_date {
            nt_time_to_unix(entry.last_modified_date())
        } else {
            0
        };
        out.push(RawEntryMeta {
            norm_path: norm,
            is_dir,
            is_symlink: false,
            size: entry.size(),
            modified_unix,
            permissions: default_perm_string(is_dir, false),
        });
    }

    Ok(out)
}

fn read_archive_prefix(
    arch_path: &Path,
    kind: ArchiveKind,
    norm_inner: &str,
    inspect_cap: usize,
) -> Result<(Vec<u8>, u64, bool), CoreError> {
    match kind {
        ArchiveKind::Zip => read_zip_prefix(arch_path, norm_inner, inspect_cap),
        ArchiveKind::Tar => {
            let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
            read_tar_prefix(BufReader::new(file), norm_inner, inspect_cap)
        }
        ArchiveKind::TarGz => {
            let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            read_tar_prefix(decoder, norm_inner, inspect_cap)
        }
        ArchiveKind::TarXz => {
            let decompressed = decompress_xz_file(arch_path)?;
            read_tar_prefix(Cursor::new(decompressed), norm_inner, inspect_cap)
        }
        ArchiveKind::SevenZ => read_7z_prefix(arch_path, norm_inner, inspect_cap),
    }
}

fn read_prefix_from_reader<R: Read + ?Sized>(
    reader: &mut R,
    inspect_cap: usize,
) -> Result<(Vec<u8>, bool), CoreError> {
    let take_cap = (inspect_cap as u64).saturating_add(1);
    let mut limited = reader.take(take_cap);
    let mut buf = Vec::with_capacity(inspect_cap.min(64 * 1024));
    limited.read_to_end(&mut buf).map_err(map_archive_stream_io)?;
    let eof_reached = buf.len() <= inspect_cap;
    if buf.len() > inspect_cap {
        buf.truncate(inspect_cap);
    }
    Ok((buf, eof_reached))
}

fn read_zip_prefix(
    arch_path: &Path,
    norm_inner: &str,
    inspect_cap: usize,
) -> Result<(Vec<u8>, u64, bool), CoreError> {
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;
    if archive.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "ZIP archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(map_zip_err)?;
        let entry_norm = {
            let entry_name = entry.name().map_err(map_zip_err)?;
            normalize_zip_entry_name(&entry_name)
        };
        if entry_norm == norm_inner {
            if entry.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot read directory inside archive: {norm_inner}"
                )));
            }
            let reported = entry.size();
            let (buf, eof_reached) = read_prefix_from_reader(&mut entry, inspect_cap)?;
            let size = reported.max(buf.len() as u64);
            return Ok((buf, size, eof_reached));
        }
    }

    Err(CoreError::NotFound(format!(
        "Entry not found in archive: {norm_inner}"
    )))
}

fn read_tar_prefix<R: Read>(
    reader: R,
    norm_inner: &str,
    inspect_cap: usize,
) -> Result<(Vec<u8>, u64, bool), CoreError> {
    let mut archive = TarArchive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("Failed to read TAR entries: {e}")))?;

    for (count, item) in entries.enumerate() {
        if count >= MAX_ARCHIVE_LIST_ENTRIES {
            return Err(CoreError::Archive(format!(
                "TAR archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
            )));
        }
        let mut entry = item
            .map_err(|e| CoreError::Archive(format!("Failed to read TAR entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| CoreError::Archive(format!("Invalid TAR entry path: {e}")))?;
        let entry_norm = normalize_tar_entry_name(&raw_path.to_string_lossy());
        if entry_norm == norm_inner {
            if entry.header().entry_type().is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot read directory inside archive: {norm_inner}"
                )));
            }
            let reported = entry.header().size().unwrap_or(0);
            let (buf, eof_reached) = read_prefix_from_reader(&mut entry, inspect_cap)?;
            let size = reported.max(buf.len() as u64);
            return Ok((buf, size, eof_reached));
        }
    }

    Err(CoreError::NotFound(format!(
        "Entry not found in archive: {norm_inner}"
    )))
}

type ArchivePrefixData = (Vec<u8>, u64, bool);

fn read_7z_prefix(
    arch_path: &Path,
    norm_inner: &str,
    inspect_cap: usize,
) -> Result<ArchivePrefixData, CoreError> {
    let mut reader = open_7z_reader(arch_path)?;
    if reader.archive().files.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "7Z archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }
    let mut found: Option<Result<ArchivePrefixData, CoreError>> = None;
    let mut skipped_total = 0u64;

    reader
        .for_each_entries(|entry, data_reader| {
            if found.is_some() {
                return Ok(false);
            }
            let entry_norm = normalize_zip_entry_name(entry.name());
            if entry_norm == norm_inner {
                if entry.is_directory() {
                    found = Some(Err(CoreError::InvalidInput(format!(
                        "Cannot read directory inside archive: {norm_inner}"
                    ))));
                    return Ok(false);
                }
                let reported = entry.size();
                match read_prefix_from_reader(data_reader, inspect_cap) {
                    Ok((buf, eof_reached)) => {
                        let size = reported.max(buf.len() as u64);
                        found = Some(Ok((buf, size, eof_reached)));
                    }
                    Err(err) => {
                        found = Some(Err(err));
                    }
                }
                return Ok(false);
            }
            let remaining_skip = MAX_7Z_SKIP_BYTES.saturating_sub(skipped_total);
            let skipped = copy_to_sink_limited(data_reader, remaining_skip)
                .map_err(|e| sevenz_rust2::Error::Io(e, Cow::Borrowed("skip 7z entry")))?;
            skipped_total = skipped_total.saturating_add(skipped);
            Ok(true)
        })
        .map_err(map_7z_err)?;

    match found {
        Some(res) => res,
        None => Err(CoreError::NotFound(format!(
            "Entry not found in archive: {norm_inner}"
        ))),
    }
}

fn read_zip_bytes(arch_path: &Path, norm_inner: &str) -> Result<Vec<u8>, CoreError> {
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;
    if archive.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "ZIP archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(map_zip_err)?;
        let entry_norm = {
            let entry_name = entry.name().map_err(map_zip_err)?;
            normalize_zip_entry_name(&entry_name)
        };
        if entry_norm == norm_inner {
            if entry.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot read directory inside archive: {norm_inner}"
                )));
            }
            return security::read_limited(&mut entry, MAX_ARCHIVE_READ_BYTES)
                .map_err(map_archive_read_err);
        }
    }

    Err(CoreError::NotFound(format!(
        "Entry not found in archive: {norm_inner}"
    )))
}

fn read_tar_bytes<R: Read>(reader: R, norm_inner: &str) -> Result<Vec<u8>, CoreError> {
    let mut archive = TarArchive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("Failed to read TAR entries: {e}")))?;

    for (count, item) in entries.enumerate() {
        if count >= MAX_ARCHIVE_LIST_ENTRIES {
            return Err(CoreError::Archive(format!(
                "TAR archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
            )));
        }
        let mut entry = item
            .map_err(|e| CoreError::Archive(format!("Failed to read TAR entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| CoreError::Archive(format!("Invalid TAR entry path: {e}")))?;
        let entry_norm = normalize_tar_entry_name(&raw_path.to_string_lossy());
        if entry_norm == norm_inner {
            if entry.header().entry_type().is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot read directory inside archive: {norm_inner}"
                )));
            }
            return security::read_limited(&mut entry, MAX_ARCHIVE_READ_BYTES)
                .map_err(map_archive_read_err);
        }
    }

    Err(CoreError::NotFound(format!(
        "Entry not found in archive: {norm_inner}"
    )))
}

fn read_7z_bytes(arch_path: &Path, norm_inner: &str) -> Result<Vec<u8>, CoreError> {
    let mut reader = open_7z_reader(arch_path)?;
    if reader.archive().files.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "7Z archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }
    let mut found: Option<Result<Vec<u8>, CoreError>> = None;
    let mut skipped_total = 0u64;

    reader
        .for_each_entries(|entry, data_reader| {
            if found.is_some() {
                return Ok(false);
            }
            let entry_norm = normalize_zip_entry_name(entry.name());
            if entry_norm == norm_inner {
                if entry.is_directory() {
                    found = Some(Err(CoreError::InvalidInput(format!(
                        "Cannot read directory inside archive: {norm_inner}"
                    ))));
                    return Ok(false);
                }
                found = Some(
                    security::read_limited(data_reader, MAX_ARCHIVE_READ_BYTES)
                        .map_err(map_archive_read_err),
                );
                return Ok(false);
            }
            // Drain unread bytes so subsequent entries in solid blocks stay aligned.
            let remaining_skip = MAX_7Z_SKIP_BYTES.saturating_sub(skipped_total);
            let skipped = copy_to_sink_limited(data_reader, remaining_skip)
                .map_err(|e| sevenz_rust2::Error::Io(e, Cow::Borrowed("skip 7z entry")))?;
            skipped_total = skipped_total.saturating_add(skipped);
            Ok(true)
        })
        .map_err(map_7z_err)?;

    match found {
        Some(res) => res,
        None => Err(CoreError::NotFound(format!(
            "Entry not found in archive: {norm_inner}"
        ))),
    }
}

fn decompress_xz_file(arch_path: &Path) -> Result<Vec<u8>, CoreError> {
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut reader = BufReader::new(file);
    let mut out = LimitedWriter::new(MAX_XZ_DECOMPRESS_BYTES);
    lzma_rs::xz_decompress(&mut reader, &mut out)
        .map_err(|e| CoreError::Archive(format!("Failed to decompress XZ archive: {e}")))?;
    Ok(out.into_inner())
}

fn extract_zip_all(
    arch_path: &Path,
    canon_target: &Path,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    let arch_size = fs::metadata(arch_path).map(|m| m.len()).unwrap_or(0);
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;

    if archive.len() > MAX_EXTRACT_ENTRIES {
        return Err(CoreError::Archive(format!(
            "ZIP archive exceeds maximum extraction entry limit ({MAX_EXTRACT_ENTRIES})"
        )));
    }

    // Upfront zip-slip and symlink validation across all entries before touching disk.
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let _ = sanitize_archive_rel_path(&entry_name)?;
        if is_zip_unix_symlink(entry.unix_mode()) {
            return Err(CoreError::Archive(format!(
                "Refusing to extract unsafe symlink entry from archive: {entry_name}"
            )));
        }
    }

    let mut budget = ExtractBudget::new(Some(arch_size));
    let mut stats = OpStats::default();
    for i in 0..archive.len() {
        budget.count_entry()?;
        let mut entry = archive.by_index(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?.into_owned();
        if is_zip_unix_symlink(entry.unix_mode()) || entry.is_symlink() {
            return Err(CoreError::Archive(format!(
                "Refusing to extract unsafe symlink entry from archive: {entry_name}"
            )));
        }
        let rel = sanitize_archive_rel_path(&entry_name)?;
        if rel.as_os_str().is_empty() {
            continue;
        }
        let dest = resolve_safe_extract_path(canon_target, &rel)?;
        let is_dir = entry.is_dir();
        let unix_mode = entry.unix_mode();
        let comp_size = entry.compressed_size();

        if is_dir {
            ensure_extract_dir(&dest, overwrite)?;
            apply_unix_mode(&dest, unix_mode, true);
            stats.processed_dirs += 1;
        } else {
            let written = write_extracted_file(
                &dest,
                &mut entry,
                overwrite,
                canon_target,
                &mut budget,
                Some(comp_size),
            )?;
            apply_unix_mode(&dest, unix_mode, false);
            stats.processed_files += 1;
            stats.total_bytes += written;
        }
    }

    Ok(stats)
}

fn extract_tar_all<R: Read>(
    reader: R,
    canon_target: &Path,
    overwrite: bool,
    compressed_source_size: Option<u64>,
) -> Result<OpStats, CoreError> {
    let mut archive = TarArchive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("Failed to read TAR entries: {e}")))?;
    let mut budget = ExtractBudget::new(compressed_source_size);
    let mut stats = OpStats::default();

    for item in entries {
        budget.count_entry()?;
        let mut entry = item
            .map_err(|e| CoreError::Archive(format!("Failed to read TAR entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| CoreError::Archive(format!("Invalid TAR entry path: {e}")))?
            .to_string_lossy()
            .into_owned();
        let rel = sanitize_archive_rel_path(&raw_path)?;
        if rel.as_os_str().is_empty() {
            continue;
        }

        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            return Err(CoreError::Archive(format!(
                "Refusing to extract unsafe link entry from archive: {raw_path}"
            )));
        }

        let dest = resolve_safe_extract_path(canon_target, &rel)?;
        let mode = entry.header().mode().ok();

        if entry_type.is_dir() {
            ensure_extract_dir(&dest, overwrite)?;
            apply_unix_mode(&dest, mode, true);
            stats.processed_dirs += 1;
        } else if entry_type.is_file() || entry_type == EntryType::Regular {
            let written =
                write_extracted_file(&dest, &mut entry, overwrite, canon_target, &mut budget, None)?;
            apply_unix_mode(&dest, mode, false);
            stats.processed_files += 1;
            stats.total_bytes += written;
        }
    }

    Ok(stats)
}

fn extract_7z_all(
    arch_path: &Path,
    canon_target: &Path,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    let arch_size = fs::metadata(arch_path).map(|m| m.len()).unwrap_or(0);
    let mut reader = open_7z_reader(arch_path)?;
    if reader.archive().files.len() > MAX_EXTRACT_ENTRIES {
        return Err(CoreError::Archive(format!(
            "7Z archive exceeds maximum extraction entry limit ({MAX_EXTRACT_ENTRIES})"
        )));
    }
    // Upfront zip-slip validation on header metadata before decompressing.
    for entry in &reader.archive().files {
        let _ = sanitize_archive_rel_path(entry.name())?;
    }

    let mut budget = ExtractBudget::new(Some(arch_size));
    let mut stats = OpStats::default();
    let mut extract_err: Option<CoreError> = None;

    reader
        .for_each_entries(|entry, data_reader| {
            if extract_err.is_some() {
                return Ok(false);
            }
            if let Err(e) = budget.count_entry() {
                extract_err = Some(e);
                return Ok(false);
            }
            let rel = match sanitize_archive_rel_path(entry.name()) {
                Ok(r) => r,
                Err(e) => {
                    extract_err = Some(e);
                    return Ok(false);
                }
            };
            if rel.as_os_str().is_empty() {
                let _ = copy_to_sink_limited(data_reader, MAX_7Z_SKIP_BYTES);
                return Ok(true);
            }
            let dest = match resolve_safe_extract_path(canon_target, &rel) {
                Ok(d) => d,
                Err(e) => {
                    extract_err = Some(e);
                    return Ok(false);
                }
            };
            if entry.is_directory() {
                if let Err(e) = ensure_extract_dir(&dest, overwrite) {
                    extract_err = Some(e);
                    return Ok(false);
                }
                stats.processed_dirs += 1;
                let _ = copy_to_sink_limited(data_reader, MAX_7Z_SKIP_BYTES);
            } else {
                match write_extracted_file(
                    &dest,
                    data_reader,
                    overwrite,
                    canon_target,
                    &mut budget,
                    None,
                ) {
                    Ok(written) => {
                        stats.processed_files += 1;
                        stats.total_bytes += written;
                    }
                    Err(e) => {
                        extract_err = Some(e);
                        return Ok(false);
                    }
                }
            }
            Ok(true)
        })
        .map_err(map_7z_err)?;

    if let Some(err) = extract_err {
        return Err(err);
    }

    Ok(stats)
}

fn extract_zip_selected(
    arch_path: &Path,
    targets: &[String],
    canon_target: &Path,
    overwrite: bool,
    archive_path_str: &str,
) -> Result<OpStats, CoreError> {
    let arch_size = fs::metadata(arch_path).map(|m| m.len()).unwrap_or(0);
    let file = File::open(arch_path).map_err(|e| map_io_err(e, arch_path))?;
    let mut archive = ZipArchive::new(file).map_err(map_zip_err)?;
    if archive.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "ZIP archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }

    let mut matched = vec![false; targets.len()];
    let mut selected_indices: Vec<(usize, PathBuf)> = Vec::new();

    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?;
        let entry_norm = normalize_zip_entry_name(&entry_name);
        if let Some((idx, rel)) = match_selected_target(&entry_norm, targets)? {
            if is_zip_unix_symlink(entry.unix_mode()) {
                return Err(CoreError::Archive(format!(
                    "Refusing to extract unsafe symlink entry from archive: {entry_name}"
                )));
            }
            matched[idx] = true;
            selected_indices.push((i, rel));
        }
    }

    ensure_all_targets_matched(targets, &matched, archive_path_str)?;

    let mut budget = ExtractBudget::new(Some(arch_size));
    let mut stats = OpStats::default();
    for (i, rel) in selected_indices {
        budget.count_entry()?;
        let mut entry = archive.by_index(i).map_err(map_zip_err)?;
        let entry_name = entry.name().map_err(map_zip_err)?.into_owned();
        if is_zip_unix_symlink(entry.unix_mode()) || entry.is_symlink() {
            return Err(CoreError::Archive(format!(
                "Refusing to extract unsafe symlink entry from archive: {entry_name}"
            )));
        }
        let dest = resolve_safe_extract_path(canon_target, &rel)?;
        let unix_mode = entry.unix_mode();
        let comp_size = entry.compressed_size();
        if entry.is_dir() {
            ensure_extract_dir(&dest, overwrite)?;
            apply_unix_mode(&dest, unix_mode, true);
            stats.processed_dirs += 1;
        } else {
            let written = write_extracted_file(
                &dest,
                &mut entry,
                overwrite,
                canon_target,
                &mut budget,
                Some(comp_size),
            )?;
            apply_unix_mode(&dest, unix_mode, false);
            stats.processed_files += 1;
            stats.total_bytes += written;
        }
    }

    Ok(stats)
}

fn extract_tar_selected<R: Read>(
    reader: R,
    targets: &[String],
    canon_target: &Path,
    overwrite: bool,
    archive_path_str: &str,
    compressed_source_size: Option<u64>,
) -> Result<OpStats, CoreError> {
    let mut archive = TarArchive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("Failed to read TAR entries: {e}")))?;

    let mut matched = vec![false; targets.len()];
    let mut budget = ExtractBudget::new(compressed_source_size);
    let mut stats = OpStats::default();

    for (count, item) in entries.enumerate() {
        if count >= MAX_ARCHIVE_LIST_ENTRIES {
            return Err(CoreError::Archive(format!(
                "TAR archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
            )));
        }
        let mut entry = item
            .map_err(|e| CoreError::Archive(format!("Failed to read TAR entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| CoreError::Archive(format!("Invalid TAR entry path: {e}")))?
            .to_string_lossy()
            .into_owned();
        let entry_norm = normalize_tar_entry_name(&raw_path);
        let Some((idx, rel)) = match_selected_target(&entry_norm, targets)? else {
            continue;
        };
        matched[idx] = true;
        budget.count_entry()?;

        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            return Err(CoreError::Archive(format!(
                "Refusing to extract unsafe link entry from archive: {raw_path}"
            )));
        }

        let dest = resolve_safe_extract_path(canon_target, &rel)?;
        let mode = entry.header().mode().ok();
        if entry_type.is_dir() {
            ensure_extract_dir(&dest, overwrite)?;
            apply_unix_mode(&dest, mode, true);
            stats.processed_dirs += 1;
        } else if entry_type.is_file() || entry_type == EntryType::Regular {
            let written =
                write_extracted_file(&dest, &mut entry, overwrite, canon_target, &mut budget, None)?;
            apply_unix_mode(&dest, mode, false);
            stats.processed_files += 1;
            stats.total_bytes += written;
        }
    }

    ensure_all_targets_matched(targets, &matched, archive_path_str)?;
    Ok(stats)
}

fn extract_7z_selected(
    arch_path: &Path,
    targets: &[String],
    canon_target: &Path,
    overwrite: bool,
    archive_path_str: &str,
) -> Result<OpStats, CoreError> {
    let arch_size = fs::metadata(arch_path).map(|m| m.len()).unwrap_or(0);
    let mut reader = open_7z_reader(arch_path)?;
    if reader.archive().files.len() > MAX_ARCHIVE_LIST_ENTRIES {
        return Err(CoreError::Archive(format!(
            "7Z archive exceeds maximum entry count ({MAX_ARCHIVE_LIST_ENTRIES})"
        )));
    }
    // Validate upfront that all targets exist in header metadata.
    let mut matched = vec![false; targets.len()];
    for entry in &reader.archive().files {
        let entry_norm = normalize_zip_entry_name(entry.name());
        if let Some((idx, _)) = match_selected_target(&entry_norm, targets)? {
            matched[idx] = true;
        }
    }
    ensure_all_targets_matched(targets, &matched, archive_path_str)?;

    let mut budget = ExtractBudget::new(Some(arch_size));
    let mut stats = OpStats::default();
    let mut extract_err: Option<CoreError> = None;
    let mut skipped_total = 0u64;

    reader
        .for_each_entries(|entry, data_reader| {
            if extract_err.is_some() {
                return Ok(false);
            }
            let entry_norm = normalize_zip_entry_name(entry.name());
            let rel = match match_selected_target(&entry_norm, targets) {
                Ok(Some((_, r))) => r,
                Ok(None) => {
                    let remaining_skip = MAX_7Z_SKIP_BYTES.saturating_sub(skipped_total);
                    let skipped = copy_to_sink_limited(data_reader, remaining_skip).map_err(
                        |e| sevenz_rust2::Error::Io(e, Cow::Borrowed("skip 7z entry")),
                    )?;
                    skipped_total = skipped_total.saturating_add(skipped);
                    return Ok(true);
                }
                Err(e) => {
                    extract_err = Some(e);
                    return Ok(false);
                }
            };
            if let Err(e) = budget.count_entry() {
                extract_err = Some(e);
                return Ok(false);
            }
            let dest = match resolve_safe_extract_path(canon_target, &rel) {
                Ok(d) => d,
                Err(e) => {
                    extract_err = Some(e);
                    return Ok(false);
                }
            };
            if entry.is_directory() {
                if let Err(e) = ensure_extract_dir(&dest, overwrite) {
                    extract_err = Some(e);
                    return Ok(false);
                }
                stats.processed_dirs += 1;
                let _ = copy_to_sink_limited(data_reader, MAX_7Z_SKIP_BYTES);
            } else {
                match write_extracted_file(
                    &dest,
                    data_reader,
                    overwrite,
                    canon_target,
                    &mut budget,
                    None,
                ) {
                    Ok(written) => {
                        stats.processed_files += 1;
                        stats.total_bytes += written;
                    }
                    Err(e) => {
                        extract_err = Some(e);
                        return Ok(false);
                    }
                }
            }
            Ok(true)
        })
        .map_err(map_7z_err)?;

    if let Some(err) = extract_err {
        return Err(err);
    }

    Ok(stats)
}

fn match_selected_target(
    entry_norm: &str,
    targets: &[String],
) -> Result<Option<(usize, PathBuf)>, CoreError> {
    for (idx, target) in targets.iter().enumerate() {
        let base = target.rsplit('/').next().unwrap_or(target);
        if entry_norm == target {
            let rel = sanitize_archive_rel_path(base)?;
            return Ok(Some((idx, rel)));
        }
        if is_ancestor_of(target, entry_norm) {
            let suffix = &entry_norm[target.len() + 1..];
            let rel_str = format!("{base}/{suffix}");
            let rel = sanitize_archive_rel_path(&rel_str)?;
            return Ok(Some((idx, rel)));
        }
    }
    Ok(None)
}

fn ensure_all_targets_matched(
    targets: &[String],
    matched: &[bool],
    archive_path_str: &str,
) -> Result<(), CoreError> {
    for (idx, was_matched) in matched.iter().enumerate() {
        if !was_matched {
            return Err(CoreError::NotFound(format!(
                "Archive entry not found: {}",
                format_virtual_path(archive_path_str, &targets[idx])
            )));
        }
    }
    Ok(())
}

// ============================================================================
// Tar / Local Collection / Zip-Slip / Path & Metadata Helpers
// ============================================================================

fn write_tar_entries<W: Write>(
    builder: &mut TarBuilder<W>,
    planned: &[(PathBuf, String, bool)],
) -> Result<(), CoreError> {
    builder.follow_symlinks(false);
    for (src_path, inner, is_dir) in planned {
        let lmeta = fs::symlink_metadata(src_path).map_err(|e| map_io_err(e, src_path))?;
        if lmeta.file_type().is_symlink() {
            continue;
        }
        if *is_dir {
            if !lmeta.is_dir() {
                continue;
            }
            builder
                .append_dir(inner, src_path)
                .map_err(|e| CoreError::Archive(format!("Failed to add TAR dir '{inner}': {e}")))?;
        } else {
            if !lmeta.is_file() {
                continue;
            }
            builder
                .append_path_with_name(src_path, inner)
                .map_err(|e| CoreError::Archive(format!("Failed to add TAR file '{inner}': {e}")))?;
        }
    }
    builder
        .finish()
        .map_err(|e| CoreError::Archive(format!("Failed to finalize TAR archive: {e}")))?;
    Ok(())
}

fn collect_local_entries_for_archive(
    src_path: &Path,
    dest_inner: &str,
    depth: usize,
    out: &mut Vec<(PathBuf, String, bool)>,
) -> Result<(), CoreError> {
    if depth > MAX_WALK_DEPTH {
        return Err(CoreError::InvalidInput(format!(
            "Directory nesting exceeds maximum depth ({MAX_WALK_DEPTH}): {}",
            src_path.display()
        )));
    }
    let meta = fs::symlink_metadata(src_path).map_err(|e| map_io_err(e, src_path))?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_dir() {
        out.push((src_path.to_path_buf(), dest_inner.to_string(), true));
        let mut children: Vec<PathBuf> = Vec::new();
        for item in fs::read_dir(src_path).map_err(|e| map_io_err(e, src_path))? {
            let entry = item.map_err(|e| map_io_err(e, src_path))?;
            children.push(entry.path());
        }
        children.sort();
        for child in children {
            let child_name = child
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if child_name.is_empty() {
                continue;
            }
            let child_inner = format!("{dest_inner}/{child_name}");
            collect_local_entries_for_archive(&child, &child_inner, depth + 1, out)?;
        }
    } else if meta.is_file() {
        out.push((src_path.to_path_buf(), dest_inner.to_string(), false));
    }
    Ok(())
}

fn prepare_extract_target_dir(target_dir: &str) -> Result<PathBuf, CoreError> {
    if target_dir.is_empty() {
        return Err(CoreError::InvalidInput(
            "Target directory cannot be empty".to_string(),
        ));
    }
    let path = Path::new(target_dir);
    if let Ok(meta) = fs::metadata(path) {
        if !meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "Target is not a directory: {}",
                path.display()
            )));
        }
    } else {
        fs::create_dir_all(path).map_err(|e| map_io_err(e, path))?;
    }
    fs::canonicalize(path).map_err(|e| map_io_err(e, path))
}

/// Validates and converts an archive entry name into a strictly relative
/// `PathBuf`, rejecting any zip-slip traversal (`..`, absolute paths, drive
/// letters, NUL bytes, or control characters).
fn sanitize_archive_rel_path(raw_name: &str) -> Result<PathBuf, CoreError> {
    if security::contains_control_chars(raw_name) {
        return Err(CoreError::Archive(format!(
            "Unsafe archive entry path (contains control characters): {raw_name}"
        )));
    }

    let unified = raw_name.replace('\\', "/");

    if unified.starts_with('/') {
        return Err(CoreError::Archive(format!(
            "Unsafe archive entry path (absolute path): {raw_name}"
        )));
    }

    // Reject Windows drive-letter prefixes such as `C:` or `D:/foo`.
    let bytes = unified.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(CoreError::Archive(format!(
            "Unsafe archive entry path (drive prefix): {raw_name}"
        )));
    }

    let mut rel = PathBuf::new();
    for segment in unified.split('/') {
        match segment {
            "" | "." => continue,
            ".." => {
                return Err(CoreError::Archive(format!(
                    "Unsafe archive entry path (path traversal): {raw_name}"
                )));
            }
            normal => rel.push(normal),
        }
    }

    // Double-check via std::path::Path components.
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(CoreError::Archive(format!(
                    "Unsafe archive entry path: {raw_name}"
                )));
            }
        }
    }

    Ok(rel)
}

fn resolve_safe_extract_path(canon_target: &Path, rel: &Path) -> Result<PathBuf, CoreError> {
    let mut cur = canon_target.to_path_buf();
    for comp in rel.components() {
        let Component::Normal(seg) = comp else {
            return Err(CoreError::Archive(format!(
                "Unsafe relative extraction path: {}",
                rel.display()
            )));
        };
        cur.push(seg);
        // Ensure no already-existing ancestor is a symlink escaping target_dir.
        if let Ok(lmeta) = fs::symlink_metadata(&cur) {
            if lmeta.file_type().is_symlink() {
                return Err(CoreError::Archive(format!(
                    "Refusing to traverse or overwrite symlink during extraction: {}",
                    cur.display()
                )));
            }
        }
    }

    if !cur.starts_with(canon_target) {
        return Err(CoreError::Archive(format!(
            "Extraction path escapes target directory: {}",
            cur.display()
        )));
    }

    Ok(cur)
}

fn ensure_extract_dir(dest: &Path, overwrite: bool) -> Result<(), CoreError> {
    if let Ok(lmeta) = fs::symlink_metadata(dest) {
        if lmeta.file_type().is_symlink() {
            return Err(CoreError::Archive(format!(
                "Refusing to overwrite symlink with directory: {}",
                dest.display()
            )));
        }
        if lmeta.is_dir() {
            return Ok(());
        }
        if !overwrite {
            return Err(CoreError::AlreadyExists(
                dest.to_string_lossy().into_owned(),
            ));
        }
        fs::remove_file(dest).map_err(|e| map_io_err(e, dest))?;
    }
    fs::create_dir_all(dest).map_err(|e| map_io_err(e, dest))
}

fn write_extracted_file<R: Read + ?Sized>(
    dest: &Path,
    reader: &mut R,
    overwrite: bool,
    canon_target: &Path,
    budget: &mut ExtractBudget,
    entry_compressed_size: Option<u64>,
) -> Result<u64, CoreError> {
    if let Some(parent) = dest.parent() {
        ensure_parent_chain_safe(parent, canon_target)?;
    }

    if overwrite {
        match fs::symlink_metadata(dest) {
            Ok(lmeta) => {
                if lmeta.file_type().is_symlink() {
                    return Err(CoreError::Archive(format!(
                        "Refusing to overwrite symlink during extraction: {}",
                        dest.display()
                    )));
                }
                if lmeta.is_dir() {
                    return Err(CoreError::Archive(format!(
                        "Refusing to overwrite directory with file during extraction: {}",
                        dest.display()
                    )));
                }
                if !lmeta.is_file() {
                    return Err(CoreError::Archive(format!(
                        "Refusing to overwrite non-regular file during extraction: {}",
                        dest.display()
                    )));
                }
                fs::remove_file(dest).map_err(|e| map_io_err(e, dest))?;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(map_io_err(e, dest)),
        }
    }

    // `create_new(true)` (`O_CREAT | O_EXCL`) atomically refuses symlinks and concurrent squats.
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(|e| map_io_err(e, dest))?;
    let mut partial_guard = TempFileGuard::new(dest.to_path_buf());

    let mut chunk = vec![0u8; EXTRACT_COPY_CHUNK_BYTES];
    let mut written = 0u64;
    loop {
        let n = reader.read(&mut chunk).map_err(map_archive_stream_io)?;
        if n == 0 {
            break;
        }
        written = written.saturating_add(n as u64);
        budget.check_output_bytes(written, entry_compressed_size)?;
        out.write_all(&chunk[..n]).map_err(CoreError::Io)?;
    }
    out.flush().map_err(CoreError::Io)?;
    drop(out);

    budget.record_bytes(written);
    partial_guard.disarm();
    Ok(written)
}

fn ensure_parent_chain_safe(parent: &Path, canon_target: &Path) -> Result<(), CoreError> {
    if !parent.starts_with(canon_target) {
        return Err(CoreError::Archive(format!(
            "Parent directory escapes extraction root: {}",
            parent.display()
        )));
    }
    if parent == canon_target {
        return Ok(());
    }
    if let Some(gp) = parent.parent() {
        ensure_parent_chain_safe(gp, canon_target)?;
    }
    if let Ok(lmeta) = fs::symlink_metadata(parent) {
        if lmeta.file_type().is_symlink() || !lmeta.is_dir() {
            return Err(CoreError::Archive(format!(
                "Cannot create parent directory through non-directory or symlink: {}",
                parent.display()
            )));
        }
    } else {
        fs::create_dir(parent).map_err(|e| map_io_err(e, parent))?;
    }
    Ok(())
}

fn detect_archive_kind(path: &Path) -> Option<ArchiveKind> {
    let file_name = path.file_name()?.to_str()?;
    let lower = file_name.to_ascii_lowercase();

    let suffix_matches = |ext: &str| -> bool {
        lower.len() > ext.len() && lower.ends_with(ext)
    };

    if suffix_matches(".tar.gz") || suffix_matches(".tgz") || suffix_matches(".gz") {
        Some(ArchiveKind::TarGz)
    } else if suffix_matches(".tar.xz") || suffix_matches(".txz") || suffix_matches(".xz") {
        Some(ArchiveKind::TarXz)
    } else if suffix_matches(".tar") {
        Some(ArchiveKind::Tar)
    } else if suffix_matches(".zip")
        || suffix_matches(".apk")
        || suffix_matches(".apks")
        || suffix_matches(".xapk")
        || suffix_matches(".jar")
    {
        Some(ArchiveKind::Zip)
    } else if suffix_matches(".7z") {
        Some(ArchiveKind::SevenZ)
    } else {
        None
    }
}

fn require_archive_kind(path: &Path) -> Result<ArchiveKind, CoreError> {
    detect_archive_kind(path).ok_or_else(|| {
        CoreError::Unsupported(format!("Unsupported archive format: {}", path.display()))
    })
}

fn validate_existing_archive_file(archive_path: &str) -> Result<PathBuf, CoreError> {
    if archive_path.is_empty() {
        return Err(CoreError::InvalidInput(
            "Archive path cannot be empty".to_string(),
        ));
    }
    if archive_path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Archive path cannot contain null bytes".to_string(),
        ));
    }
    let path = PathBuf::from(archive_path);
    let meta = fs::metadata(&path).map_err(|e| map_io_err(e, &path))?;
    if meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Archive path is a directory: {}",
            path.display()
        )));
    }
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Archive path is not a regular file: {}",
            path.display()
        )));
    }
    Ok(path)
}

fn validate_writable_zip(archive_path: &str) -> Result<PathBuf, CoreError> {
    let arch_path = validate_existing_archive_file(archive_path)?;
    let kind = require_archive_kind(&arch_path)?;
    if kind != ArchiveKind::Zip {
        return Err(CoreError::Unsupported(format!(
            "In-place archive modification is only supported for ZIP/APK archives: {archive_path}"
        )));
    }
    Ok(arch_path)
}

fn should_store_uncompressed(inner_path: &str) -> bool {
    let lower = inner_path.to_ascii_lowercase();
    lower == "resources.arsc" || lower.ends_with("/resources.arsc") || lower.ends_with(".so")
}

fn clean_split_inner(raw: &str) -> String {
    let unified = raw.replace('\\', "/");
    let trimmed = unified.trim_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

fn normalize_inner_dir(raw: &str) -> Result<String, CoreError> {
    if security::contains_control_chars(raw) {
        return Err(CoreError::InvalidInput(
            "Inner path cannot contain control characters".to_string(),
        ));
    }
    let unified = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => continue,
            ".." => {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid parent traversal in inner archive path: {raw}"
                )));
            }
            s => parts.push(s),
        }
    }
    Ok(parts.join("/"))
}

fn normalize_inner_file(raw: &str) -> Result<String, CoreError> {
    let norm = normalize_inner_dir(raw)?;
    if norm.is_empty() {
        return Err(CoreError::InvalidInput(
            "Inner archive path cannot be empty".to_string(),
        ));
    }
    Ok(norm)
}

fn normalize_zip_entry_name(raw: &str) -> String {
    let unified = raw.replace('\\', "/");
    unified
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

fn normalize_tar_entry_name(raw: &str) -> String {
    normalize_zip_entry_name(raw)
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

fn format_virtual_path(archive_path: &str, norm_inner: &str) -> String {
    if norm_inner.is_empty() {
        format!("{archive_path}!/")
    } else {
        format!("{archive_path}!/{norm_inner}")
    }
}

fn join_inner(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn is_ancestor_of(ancestor: &str, descendant: &str) -> bool {
    descendant.len() > ancestor.len()
        && descendant.starts_with(ancestor)
        && descendant.as_bytes()[ancestor.len()] == b'/'
}

fn create_sibling_temp_file(target: &Path) -> Result<(File, TempFileGuard), CoreError> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let pid = std::process::id();

    for _ in 0..64 {
        let token = security::generate_random_token_hex(12);
        let tmp_name = format!(".rs_archive_tmp_{pid}_{token}.tmp");
        let tmp_path = parent.join(tmp_name);
        match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(file) => return Ok((file, TempFileGuard::new(tmp_path))),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(map_io_err(e, &tmp_path)),
        }
    }

    Err(CoreError::Io(io::Error::new(
        ErrorKind::AlreadyExists,
        "Failed to allocate unique temporary archive file",
    )))
}

fn replace_file_atomically(tmp_path: &Path, dest_path: &Path) -> Result<(), CoreError> {
    #[cfg(windows)]
    {
        if dest_path.exists() {
            fs::remove_file(dest_path).map_err(|e| map_io_err(e, dest_path))?;
        }
    }
    fs::rename(tmp_path, dest_path).map_err(|e| map_io_err(e, dest_path))
}

fn local_entry_from_path(path: &Path) -> Result<FileEntry, CoreError> {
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
    let permissions = format_local_permissions(&lmeta);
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

fn extract_unix_mode(meta: &Metadata, is_dir: bool) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = is_dir;
        meta.permissions().mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        if is_dir {
            0o755
        } else if meta.permissions().readonly() {
            0o444
        } else {
            0o644
        }
    }
}

fn apply_unix_mode(path: &Path, mode: Option<u32>, is_dir: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(m) = mode {
            let safe_bits = m & 0o777;
            if safe_bits != 0 {
                let effective = if is_dir { safe_bits | 0o700 } else { safe_bits };
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(effective));
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode, is_dir);
    }
}

fn format_local_permissions(meta: &Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        let ft = meta.file_type();
        format_mode_string(mode, ft.is_dir(), ft.is_symlink())
    }
    #[cfg(not(unix))]
    {
        let ft = meta.file_type();
        default_perm_string(ft.is_dir(), ft.is_symlink())
    }
}

fn format_zip_permissions(unix_mode: Option<u32>, is_dir: bool) -> String {
    match unix_mode {
        Some(m) if (m & 0o777) != 0 => {
            let is_symlink = (m & 0o170000) == 0o120000;
            format_mode_string(m, is_dir, is_symlink)
        }
        _ => default_perm_string(is_dir, false),
    }
}

fn default_perm_string(is_dir: bool, is_symlink: bool) -> String {
    if is_symlink {
        "lrwxrwxrwx".to_string()
    } else if is_dir {
        "drwxr-xr-x".to_string()
    } else {
        "-rw-r--r--".to_string()
    }
}

fn format_mode_string(mode: u32, is_dir: bool, is_symlink: bool) -> String {
    let type_char = if is_symlink || (mode & 0o170000) == 0o120000 {
        'l'
    } else if is_dir || (mode & 0o170000) == 0o040000 {
        'd'
    } else {
        '-'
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

fn current_unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Converts a UTC civil date/time (from ZIP DOS header) into Unix seconds.
fn zip_datetime_to_unix(dt: ZipDateTime) -> i64 {
    let year = i64::from(dt.year());
    let month = i64::from(dt.month());
    let day = i64::from(dt.day());
    let days = days_from_civil(year, month, day);
    days * 86_400
        + i64::from(dt.hour()) * 3_600
        + i64::from(dt.minute()) * 60
        + i64::from(dt.second())
}

/// Converts Unix seconds into a ZIP `DateTime` clamped to the DOS representable range.
fn unix_to_zip_datetime(unix_secs: i64) -> ZipDateTime {
    let clamped = unix_secs.max(315_532_800); // 1980-01-01T00:00:00Z
    let days = clamped.div_euclid(86_400);
    let secs_of_day = clamped.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = (secs_of_day / 3_600) as u8;
    let minute = ((secs_of_day % 3_600) / 60) as u8;
    let second = (secs_of_day % 60) as u8;
    let y = year.clamp(1980, 2107) as u16;
    ZipDateTime::from_date_and_time(y, month as u8, day as u8, hour, minute, second)
        .unwrap_or_else(|_| ZipDateTime::default_for_write())
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Howard Hinnant's days-to-civil algorithm (days since 1970-01-01 -> (Y, M, D)).
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let y = y + i64::from(m <= 2);
    (y, m, d)
}

fn map_io_err(err: io::Error, path: &Path) -> CoreError {
    match err.kind() {
        ErrorKind::NotFound => CoreError::NotFound(format!("{}: {err}", path.display())),
        ErrorKind::PermissionDenied => {
            CoreError::PermissionDenied(format!("{}: {err}", path.display()))
        }
        ErrorKind::AlreadyExists => CoreError::AlreadyExists(format!("{}: {err}", path.display())),
        _ => CoreError::Io(err),
    }
}

fn map_archive_stream_io(err: io::Error) -> CoreError {
    CoreError::Archive(format!("Corrupted or invalid archive stream: {err}"))
}

fn map_archive_read_err(err: CoreError) -> CoreError {
    match err {
        CoreError::Io(io_err) => map_archive_stream_io(io_err),
        other => other,
    }
}

fn map_zip_err(err: zip::result::ZipError) -> CoreError {
    match err {
        zip::result::ZipError::Io(io_err) => match io_err.kind() {
            ErrorKind::InvalidData | ErrorKind::UnexpectedEof | ErrorKind::InvalidInput => {
                map_archive_stream_io(io_err)
            }
            _ => CoreError::Io(io_err),
        },
        zip::result::ZipError::FileNotFound => CoreError::NotFound("ZIP entry not found".to_string()),
        other => CoreError::Archive(other.to_string()),
    }
}

fn map_7z_err(err: sevenz_rust2::Error) -> CoreError {
    CoreError::Archive(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limited_writer_aborts_xz_decompression_beyond_cap() {
        let payload = vec![0x42u8; 64 * 1024];
        let mut compressed = Vec::new();
        lzma_rs::xz_compress(&mut Cursor::new(&payload), &mut compressed).unwrap();

        let mut capped = LimitedWriter::new(1024);
        let err = lzma_rs::xz_decompress(&mut Cursor::new(&compressed), &mut capped)
            .expect_err("LimitedWriter must reject XZ output exceeding cap");
        assert!(err.to_string().contains("safety limit") || capped.inner.len() <= 1024);
    }

    #[test]
    fn extract_budget_enforces_entry_size_total_and_ratio_ceilings() {
        let mut budget = ExtractBudget::new(Some(1024));
        assert!(budget.check_output_bytes(MAX_EXTRACT_ENTRY_BYTES + 1, None).is_err());
        assert!(budget
            .check_output_bytes(MAX_EXTRACT_RATIO_TRIGGER_BYTES + 1, Some(1024))
            .is_err());
        budget.record_bytes(MAX_EXTRACT_TOTAL_BYTES);
        assert!(budget.check_output_bytes(1, None).is_err());

        let mut entry_budget = ExtractBudget::new(None);
        entry_budget.entries = MAX_EXTRACT_ENTRIES;
        assert!(entry_budget.count_entry().is_err());
    }
}

