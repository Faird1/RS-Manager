use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use encoding_rs::Encoding;
use zip::result::ZipError;
use zip::ZipArchive;

use crate::error::CoreError;
use crate::models::{
    EncodedTextDocument, FileEntry, HexBytePatch, HexChunk, MediaPreview, SqliteDbOverview,
    SqliteTablePage, SqliteTableSummary,
};
use crate::security;

const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MEDIA_MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES: usize = 32 * 1024 * 1024;
const MAX_HEX_CHUNK_LEN: usize = 65_536;
const HEX_SEARCH_CHUNK_SIZE: usize = 64 * 1024;
const MAX_HEX_SEARCH_HITS: usize = 10_000;
const MAX_HEX_SEARCH_SCAN_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ARCHIVE_HEX_SKIP_BYTES: u64 = 128 * 1024 * 1024;
const MAX_HEX_PATCH_EXTEND_BYTES: u64 = 16 * 1024 * 1024;
const MAX_HEX_PATCH_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const BINARY_INSPECT_BYTES: usize = 8 * 1024;
const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const SQLITE_MAX_BTREE_DEPTH: usize = 64;
const MAX_SQLITE_QUERY_LIMIT: usize = 10_000;
const MAX_SQLITE_MASTER_ROWS: usize = 50_000;
const MAX_SQLITE_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
const MAX_SQLITE_PREALLOC_BYTES: usize = 64 * 1024;
const TEMP_WRITE_ATTEMPTS: usize = 16;

// ============================================================================
// 1. Multi-Encoding Text Engine
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextEncodingKind {
    Utf8,
    Utf16Le,
    Utf16Be,
    EncodingRs(&'static Encoding, &'static str),
}

impl TextEncodingKind {
    fn canonical_name(self) -> &'static str {
        match self {
            Self::Utf8 => "utf-8",
            Self::Utf16Le => "utf-16le",
            Self::Utf16Be => "utf-16be",
            Self::EncodingRs(_, name) => name,
        }
    }

    fn is_utf16(self) -> bool {
        matches!(self, Self::Utf16Le | Self::Utf16Be)
    }

    fn from_label(label: &str) -> Result<Self, CoreError> {
        let normalized = label.trim().to_ascii_lowercase();
        match normalized.as_str() {
            "utf-8" | "utf8" | "utf_8" | "utf-8-bom" => Ok(Self::Utf8),
            "utf-16le" | "utf16le" | "utf-16-le" | "utf16-le" | "utf_16le" | "utf_16_le" => {
                Ok(Self::Utf16Le)
            }
            "utf-16be" | "utf16be" | "utf-16-be" | "utf16-be" | "utf_16be" | "utf_16_be" => {
                Ok(Self::Utf16Be)
            }
            "windows-1251" | "windows1251" | "win1251" | "cp1251" => {
                Ok(Self::EncodingRs(encoding_rs::WINDOWS_1251, "windows-1251"))
            }
            "iso-8859-1" | "iso8859-1" | "iso_8859_1" | "latin1" | "latin-1" => {
                Ok(Self::EncodingRs(encoding_rs::WINDOWS_1252, "iso-8859-1"))
            }
            "windows-1252" | "windows1252" | "cp1252" => {
                Ok(Self::EncodingRs(encoding_rs::WINDOWS_1252, "windows-1252"))
            }
            "gbk" | "gb2312" | "cp936" => Ok(Self::EncodingRs(encoding_rs::GBK, "gbk")),
            "gb18030" => Ok(Self::EncodingRs(encoding_rs::GB18030, "gb18030")),
            "shift_jis" | "shift-jis" | "shiftjis" | "sjis" | "cp932" => {
                Ok(Self::EncodingRs(encoding_rs::SHIFT_JIS, "shift_jis"))
            }
            "koi8-r" | "koi8r" => Ok(Self::EncodingRs(encoding_rs::KOI8_R, "koi8-r")),
            "koi8-u" | "koi8u" => Ok(Self::EncodingRs(encoding_rs::KOI8_U, "koi8-u")),
            _ => {
                if let Some(enc) = Encoding::for_label(normalized.as_bytes()) {
                    if enc == encoding_rs::UTF_8 {
                        Ok(Self::Utf8)
                    } else if enc == encoding_rs::UTF_16LE {
                        Ok(Self::Utf16Le)
                    } else if enc == encoding_rs::UTF_16BE {
                        Ok(Self::Utf16Be)
                    } else {
                        Ok(Self::EncodingRs(enc, enc.name()))
                    }
                } else {
                    Err(CoreError::InvalidInput(format!(
                        "Unsupported text encoding: {label}"
                    )))
                }
            }
        }
    }

    fn decode(self, bytes: &[u8]) -> String {
        match self {
            Self::Utf8 => {
                let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
                let (cow, _) = encoding_rs::UTF_8.decode_without_bom_handling(slice);
                cow.into_owned()
            }
            Self::Utf16Le => {
                let slice = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
                let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(slice);
                cow.into_owned()
            }
            Self::Utf16Be => {
                let slice = bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes);
                let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(slice);
                cow.into_owned()
            }
            Self::EncodingRs(enc, _) => {
                let (cow, _) = enc.decode_without_bom_handling(bytes);
                cow.into_owned()
            }
        }
    }

    fn encode(self, text: &str) -> Vec<u8> {
        match self {
            Self::Utf8 => text.as_bytes().to_vec(),
            Self::Utf16Le => {
                // encoding_rs intentionally falls back to UTF-8 for UTF-16 encode per WHATWG,
                // so encode UTF-16LE directly with BOM so auto-detection roundtrips cleanly.
                let mut out = Vec::with_capacity(2 + text.len() * 2);
                out.extend_from_slice(&[0xFF, 0xFE]);
                for unit in text.encode_utf16() {
                    out.extend_from_slice(&unit.to_le_bytes());
                }
                out
            }
            Self::Utf16Be => {
                let mut out = Vec::with_capacity(2 + text.len() * 2);
                out.extend_from_slice(&[0xFE, 0xFF]);
                for unit in text.encode_utf16() {
                    out.extend_from_slice(&unit.to_be_bytes());
                }
                out
            }
            Self::EncodingRs(enc, _) => {
                let (cow, _, _) = enc.encode(text);
                cow.into_owned()
            }
        }
    }
}

pub fn read_encoded_text(
    path: &str,
    encoding: Option<&str>,
) -> Result<EncodedTextDocument, CoreError> {
    let read_res = read_bytes_limited(path, MAX_TEXT_BYTES)?;

    let enc_kind = match encoding {
        Some(label) if !label.trim().is_empty() => TextEncodingKind::from_label(label)?,
        _ => detect_encoding(&read_res.bytes),
    };

    let content = enc_kind.decode(&read_res.bytes);
    let is_binary = if enc_kind.is_utf16() {
        detect_binary_decoded(&content)
    } else {
        detect_binary_bytes(&read_res.bytes)
    };
    let line_ending = detect_line_ending(&content);
    let syntax = detect_syntax(&read_res.name, &content);

    Ok(EncodedTextDocument {
        path: path.to_string(),
        name: read_res.name,
        content,
        encoding: enc_kind.canonical_name().to_string(),
        line_ending: line_ending.to_string(),
        is_binary,
        truncated: read_res.truncated,
        size: read_res.total_size,
        syntax: syntax.to_string(),
    })
}

pub fn write_encoded_text(
    path: &str,
    content: &str,
    encoding: &str,
    line_ending: &str,
) -> Result<FileEntry, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
    }
    if path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }
    if split_archive_path(path).is_some() {
        return Err(CoreError::Unsupported(
            "Direct text writes inside archive virtual paths are not supported".to_string(),
        ));
    }

    let enc_kind = TextEncodingKind::from_label(encoding)?;
    let normalized = normalize_line_endings(content, line_ending)?;
    let encoded_bytes = enc_kind.encode(&normalized);

    let target = Path::new(path);
    write_file_atomic_no_symlink(target, &encoded_bytes)?;
    entry_from_path(target)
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

fn check_regular_write_dest(path: &Path) -> Result<Option<fs::Permissions>, CoreError> {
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

fn write_file_atomic_no_symlink(target: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let existing_perms = check_regular_write_dest(target)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput(format!(
                "Target path has invalid file name: {}",
                target.display()
            ))
        })?;

    let mut created: Option<(File, PathBuf)> = None;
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

    check_regular_write_dest(target)?;
    #[cfg(windows)]
    {
        if fs::symlink_metadata(target).is_ok() {
            fs::remove_file(target).map_err(|e| map_io_err(e, target))?;
        }
    }
    fs::rename(&tmp_path, target).map_err(|e| map_io_err(e, target))?;
    guard.disarm();
    Ok(())
}

fn detect_encoding(bytes: &[u8]) -> TextEncodingKind {
    if let Some((enc, _bom_len)) = Encoding::for_bom(bytes) {
        if enc == encoding_rs::UTF_16LE {
            return TextEncodingKind::Utf16Le;
        }
        if enc == encoding_rs::UTF_16BE {
            return TextEncodingKind::Utf16Be;
        }
        if enc == encoding_rs::UTF_8 {
            return TextEncodingKind::Utf8;
        }
    }
    TextEncodingKind::Utf8
}

fn detect_binary_bytes(bytes: &[u8]) -> bool {
    let sample_len = bytes.len().min(BINARY_INSPECT_BYTES);
    let sample = &bytes[..sample_len];
    if sample.is_empty() {
        return false;
    }
    if sample.contains(&0x00) {
        return true;
    }
    let suspicious = sample
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0C | 0x1B))
        .count();
    suspicious * 100 > sample.len() * 30
}

fn detect_binary_decoded(text: &str) -> bool {
    let mut total = 0usize;
    let mut suspicious = 0usize;
    for ch in text.chars().take(BINARY_INSPECT_BYTES) {
        if ch == '\0' {
            return true;
        }
        total += 1;
        let code = ch as u32;
        if code < 0x20 && !matches!(ch, '\t' | '\n' | '\r' | '\u{000C}' | '\u{001B}') {
            suspicious += 1;
        }
    }
    total > 0 && suspicious * 100 > total * 30
}

fn detect_line_ending(text: &str) -> &'static str {
    let bytes = text.as_bytes();
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut cr = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if bytes.get(i + 1) == Some(&b'\n') {
                    crlf += 1;
                    i += 2;
                } else {
                    cr += 1;
                    i += 1;
                }
            }
            b'\n' => {
                lf += 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if crlf > 0 && crlf >= lf && crlf >= cr {
        "crlf"
    } else if cr > 0 && lf == 0 && crlf == 0 {
        "cr"
    } else {
        "lf"
    }
}

fn normalize_line_endings(content: &str, line_ending: &str) -> Result<String, CoreError> {
    let unix = content.replace("\r\n", "\n").replace('\r', "\n");
    match line_ending.trim().to_ascii_lowercase().as_str() {
        "crlf" => Ok(unix.replace('\n', "\r\n")),
        "lf" | "" => Ok(unix),
        "cr" => Ok(unix.replace('\n', "\r")),
        other => Err(CoreError::InvalidInput(format!(
            "Unsupported line ending: {other}"
        ))),
    }
}

fn detect_syntax(name: &str, content: &str) -> &'static str {
    let lower_name = name.to_ascii_lowercase();
    if let Some(ext) = Path::new(&lower_name)
        .extension()
        .and_then(|e| e.to_str())
    {
        match ext {
            "xml" | "axml" | "svg" | "xhtml" | "xsl" | "xsd" | "plist" | "wsdl" => return "xml",
            "smali" => return "smali",
            "json" | "jsonc" | "json5" | "arb" | "geojson" => return "json",
            "rs" => return "rust",
            "kt" | "kts" => return "kotlin",
            "java" => return "java",
            "ts" | "tsx" | "mts" | "cts" => return "typescript",
            "js" | "jsx" | "mjs" | "cjs" => return "javascript",
            "css" | "scss" | "sass" | "less" => return "css",
            "html" | "htm" => return "html",
            "toml" => return "toml",
            "yaml" | "yml" => return "yaml",
            "sh" | "bash" | "zsh" | "fish" | "ksh" | "ash" => return "shell",
            "md" | "markdown" | "mdx" => return "markdown",
            _ => {}
        }
    }

    if matches!(
        lower_name.as_str(),
        ".bashrc" | ".zshrc" | ".profile" | ".bash_profile"
    ) {
        return "shell";
    }

    let trimmed = content.trim_start();
    if trimmed.starts_with("#!") {
        return "shell";
    }
    if trimmed.starts_with("<?xml") {
        return "xml";
    }
    if trimmed.starts_with("<!DOCTYPE html") || trimmed.starts_with("<!doctype html") {
        return "html";
    }

    "text"
}

// ============================================================================
// 2. Paginated HEX Editor
// ============================================================================

pub fn read_hex_chunk(path: &str, offset: u64, length: usize) -> Result<HexChunk, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
    }
    if path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }

    let capped_len = length.clamp(1, MAX_HEX_CHUNK_LEN);

    let (bytes, total_size) = if let Some((archive_path, entry_name)) = split_archive_path(path) {
        read_archive_hex_slice(archive_path, entry_name, offset, capped_len)?
    } else {
        let p = Path::new(path);
        let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "Cannot read hex chunk from directory: {path}"
            )));
        }
        if !meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "Cannot read hex chunk from non-regular file: {path}"
            )));
        }
        let total_size = meta.len();
        let mut buf = Vec::new();
        if offset < total_size {
            let mut file = File::open(p).map_err(|e| map_io_err(e, p))?;
            if !file.metadata().map_err(|e| map_io_err(e, p))?.is_file() {
                return Err(CoreError::InvalidInput(format!(
                    "Cannot read hex chunk from non-regular file: {path}"
                )));
            }
            file.seek(SeekFrom::Start(offset))
                .map_err(|e| map_io_err(e, p))?;
            let remaining = total_size - offset;
            let to_read = usize::try_from((capped_len as u64).min(remaining))
                .unwrap_or(MAX_HEX_CHUNK_LEN);
            buf.reserve(to_read);
            file.take(to_read as u64)
                .read_to_end(&mut buf)
                .map_err(|e| map_io_err(e, p))?;
        }
        (buf, total_size)
    };

    let ascii: String = bytes
        .iter()
        .map(|&b| if (0x20..=0x7E).contains(&b) { b as char } else { '.' })
        .collect();

    let formatted_lines = format_hex_lines(offset, &bytes);
    let actual_len = bytes.len();

    Ok(HexChunk {
        path: path.to_string(),
        offset,
        length: actual_len,
        total_size,
        bytes,
        ascii,
        formatted_lines,
    })
}

pub fn patch_hex_bytes(path: &str, patches: &[HexBytePatch]) -> Result<FileEntry, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
    }
    if path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }
    if split_archive_path(path).is_some() {
        return Err(CoreError::Unsupported(
            "Direct hex patching inside archive virtual paths is not supported".to_string(),
        ));
    }

    let p = Path::new(path);
    let lmeta = fs::symlink_metadata(p).map_err(|e| map_io_err(e, p))?;
    if lmeta.file_type().is_symlink() {
        return Err(CoreError::PermissionDenied(format!(
            "Refusing to patch symbolic link: {path}"
        )));
    }
    if lmeta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot patch hex bytes on directory: {path}"
        )));
    }
    if !lmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot patch hex bytes on non-regular file: {path}"
        )));
    }

    let max_allowed_offset = lmeta.len().saturating_add(MAX_HEX_PATCH_EXTEND_BYTES);
    let mut total_patch_bytes: usize = 0;
    for patch in patches {
        if patch.bytes.is_empty() {
            continue;
        }
        total_patch_bytes = total_patch_bytes
            .checked_add(patch.bytes.len())
            .ok_or_else(|| CoreError::InvalidInput("Total patch byte count overflow".to_string()))?;
        if total_patch_bytes > MAX_HEX_PATCH_TOTAL_BYTES {
            return Err(CoreError::InvalidInput(format!(
                "Total hex patch bytes exceed limit ({MAX_HEX_PATCH_TOTAL_BYTES} bytes)"
            )));
        }
        if patch.offset > max_allowed_offset {
            return Err(CoreError::InvalidInput(format!(
                "Hex patch offset {} exceeds maximum allowed offset {} (file size {} + {} bytes)",
                patch.offset,
                max_allowed_offset,
                lmeta.len(),
                MAX_HEX_PATCH_EXTEND_BYTES
            )));
        }
        let patch_end = patch
            .offset
            .checked_add(patch.bytes.len() as u64)
            .ok_or_else(|| CoreError::InvalidInput("Hex patch offset overflow".to_string()))?;
        if patch_end > max_allowed_offset {
            return Err(CoreError::InvalidInput(format!(
                "Hex patch end {patch_end} exceeds maximum allowed offset {max_allowed_offset}"
            )));
        }
    }

    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(p)
        .map_err(|e| map_io_err(e, p))?;
    if !file.metadata().map_err(|e| map_io_err(e, p))?.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot patch hex bytes on non-regular file: {path}"
        )));
    }

    for patch in patches {
        if patch.bytes.is_empty() {
            continue;
        }
        file.seek(SeekFrom::Start(patch.offset))
            .map_err(|e| map_io_err(e, p))?;
        file.write_all(&patch.bytes)
            .map_err(|e| map_io_err(e, p))?;
    }
    file.flush().map_err(|e| map_io_err(e, p))?;
    drop(file);

    entry_from_path(p)
}

pub fn search_hex_bytes(
    path: &str,
    pattern_hex_or_ascii: &str,
    is_hex: bool,
    max_hits: usize,
) -> Result<Vec<u64>, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
    }
    if path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }

    let needle = if is_hex {
        parse_hex_pattern(pattern_hex_or_ascii)?
    } else {
        if pattern_hex_or_ascii.is_empty() {
            return Err(CoreError::InvalidInput(
                "ASCII search pattern must not be empty".to_string(),
            ));
        }
        pattern_hex_or_ascii.as_bytes().to_vec()
    };

    let capped_hits = max_hits.min(MAX_HEX_SEARCH_HITS);
    if capped_hits == 0 {
        return Ok(Vec::new());
    }

    if let Some((archive_path, entry_name)) = split_archive_path(path) {
        let p = Path::new(archive_path);
        let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
        if !meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "Archive path is not a regular file: {archive_path}"
            )));
        }
        let file = File::open(p).map_err(|e| map_io_err(e, p))?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| CoreError::Archive(format!("{archive_path}: {e}")))?;
        let mut entry = open_zip_entry(&mut archive, archive_path, entry_name)?;
        return search_reader_streaming(&mut entry, &needle, capped_hits);
    }

    let p = Path::new(path);
    let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
    if meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot search hex bytes in directory: {path}"
        )));
    }
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot search hex bytes in non-regular file: {path}"
        )));
    }

    let mut file = File::open(p).map_err(|e| map_io_err(e, p))?;
    if !file.metadata().map_err(|e| map_io_err(e, p))?.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot search hex bytes in non-regular file: {path}"
        )));
    }
    search_reader_streaming(&mut file, &needle, capped_hits)
}

fn search_reader_streaming<R: Read>(
    reader: &mut R,
    needle: &[u8],
    max_hits: usize,
) -> Result<Vec<u64>, CoreError> {
    let needle_len = needle.len();
    let overlap = needle_len.saturating_sub(1);
    let read_block_size = HEX_SEARCH_CHUNK_SIZE.max(needle_len);

    let mut limited = reader.take(MAX_HEX_SEARCH_SCAN_BYTES);
    let mut hits = Vec::new();
    let mut buf = Vec::with_capacity(overlap.saturating_add(read_block_size));
    let mut read_chunk = vec![0u8; read_block_size];
    let mut buf_start_offset: u64 = 0;

    loop {
        let bytes_read = limited.read(&mut read_chunk)?;
        if bytes_read == 0 {
            break;
        }
        buf.extend_from_slice(&read_chunk[..bytes_read]);

        if buf.len() >= needle_len {
            let last_start = buf.len() - needle_len;
            let mut pos = 0usize;
            while pos <= last_start {
                if &buf[pos..pos + needle_len] == needle {
                    hits.push(buf_start_offset + pos as u64);
                    if hits.len() >= max_hits {
                        return Ok(hits);
                    }
                }
                pos += 1;
            }
        }

        if overlap == 0 {
            buf_start_offset = buf_start_offset.saturating_add(buf.len() as u64);
            buf.clear();
        } else if buf.len() > overlap {
            let drain_len = buf.len() - overlap;
            buf.drain(..drain_len);
            buf_start_offset = buf_start_offset.saturating_add(drain_len as u64);
        }
    }

    Ok(hits)
}

fn parse_hex_pattern(pattern: &str) -> Result<Vec<u8>, CoreError> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Hex search pattern must not be empty".to_string(),
        ));
    }

    let mut hex_digits = String::with_capacity(trimmed.len());
    for token in trimmed.split(|c: char| c.is_ascii_whitespace() || matches!(c, ':' | '-' | '_')) {
        if token.is_empty() {
            continue;
        }
        let cleaned = token
            .strip_prefix("0x")
            .or_else(|| token.strip_prefix("0X"))
            .unwrap_or(token);
        if !cleaned.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(CoreError::InvalidInput(format!(
                "Invalid hex token in pattern: {token}"
            )));
        }
        hex_digits.push_str(cleaned);
    }

    if hex_digits.is_empty() || !hex_digits.len().is_multiple_of(2) {
        return Err(CoreError::InvalidInput(format!(
            "Hex pattern must contain an even number of hex digits: {pattern}"
        )));
    }

    let mut out = Vec::with_capacity(hex_digits.len() / 2);
    for pair in hex_digits.as_bytes().as_chunks::<2>().0 {
        let s = std::str::from_utf8(pair).map_err(|_| {
            CoreError::InvalidInput(format!("Invalid UTF-8 in hex pattern: {pattern}"))
        })?;
        let byte = u8::from_str_radix(s, 16)
            .map_err(|_| CoreError::InvalidInput(format!("Invalid hex byte: {s}")))?;
        out.push(byte);
    }
    Ok(out)
}

fn format_hex_lines(base_offset: u64, bytes: &[u8]) -> Vec<String> {
    let mut lines = Vec::with_capacity(bytes.len().div_ceil(16));
    for (row_idx, row) in bytes.chunks(16).enumerate() {
        let row_offset = base_offset.saturating_add((row_idx as u64).saturating_mul(16));
        let mut line = String::with_capacity(78);
        let _ = write!(line, "{row_offset:08X}: ");
        for i in 0..16 {
            if let Some(&b) = row.get(i) {
                let _ = write!(line, "{b:02X} ");
            } else {
                line.push_str("   ");
            }
        }
        line.push('|');
        for &b in row {
            if (0x20..=0x7E).contains(&b) {
                line.push(b as char);
            } else {
                line.push('.');
            }
        }
        line.push('|');
        lines.push(line);
    }
    lines
}

fn read_archive_hex_slice(
    archive_path: &str,
    entry_name: &str,
    offset: u64,
    length: usize,
) -> Result<(Vec<u8>, u64), CoreError> {
    if offset > MAX_ARCHIVE_HEX_SKIP_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "Archive hex offset {offset} exceeds maximum skip limit ({MAX_ARCHIVE_HEX_SKIP_BYTES} bytes)"
        )));
    }
    let p = Path::new(archive_path);
    let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Archive path is not a regular file: {archive_path}"
        )));
    }
    let file = File::open(p).map_err(|e| map_io_err(e, p))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| CoreError::Archive(format!("{archive_path}: {e}")))?;
    let mut entry = open_zip_entry(&mut archive, archive_path, entry_name)?;
    let total_size = entry.size();
    if offset >= total_size {
        return Ok((Vec::new(), total_size));
    }

    // Stream past `offset` bytes inside the compressed entry.
    let mut skipped = 0u64;
    let mut discard = [0u8; 8192];
    while skipped < offset {
        let want = usize::try_from((offset - skipped).min(discard.len() as u64))
            .unwrap_or(discard.len());
        let n = entry.read(&mut discard[..want])?;
        if n == 0 {
            return Ok((Vec::new(), total_size));
        }
        skipped = skipped.saturating_add(n as u64);
    }

    let remaining = total_size.saturating_sub(offset);
    let cap = usize::try_from((length as u64).min(remaining)).unwrap_or(MAX_HEX_CHUNK_LEN);
    let mut buf = Vec::with_capacity(cap.min(MAX_HEX_CHUNK_LEN));
    entry.take(length as u64).read_to_end(&mut buf)?;
    Ok((buf, total_size))
}

// ============================================================================
// 3. Media / Font Preview
// ============================================================================

pub fn read_media_preview(
    path: &str,
    max_bytes: Option<usize>,
) -> Result<MediaPreview, CoreError> {
    let limit = max_bytes
        .unwrap_or(DEFAULT_MEDIA_MAX_BYTES)
        .min(MAX_MEDIA_PREVIEW_BYTES);
    let read_res = read_bytes_limited(path, limit)?;
    let mime_type = infer_mime_type(&read_res.name, &read_res.bytes);
    let data_base64 = BASE64_STANDARD.encode(&read_res.bytes);

    Ok(MediaPreview {
        path: path.to_string(),
        name: read_res.name,
        mime_type: mime_type.to_string(),
        size: read_res.total_size,
        data_base64,
        truncated: read_res.truncated,
    })
}

fn infer_mime_type(name: &str, bytes: &[u8]) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    let ext_str = ext.as_deref().unwrap_or("");

    // Magic-byte sniffing first for high accuracy.
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"AVI " {
        return "video/x-msvideo";
    }
    if bytes.starts_with(b"wOF2") {
        return "font/woff2";
    }
    if bytes.starts_with(b"wOFF") {
        return "font/woff";
    }
    if bytes.starts_with(b"OTTO") {
        return "font/otf";
    }
    if (bytes.starts_with(&[0x00, 0x01, 0x00, 0x00]) || bytes.starts_with(b"true"))
        && (ext_str.is_empty() || matches!(ext_str, "ttf" | "ttc" | "otf"))
    {
        return "font/ttf";
    }
    if bytes.starts_with(b"OggS") {
        return if ext_str == "ogv" {
            "video/ogg"
        } else {
            "audio/ogg"
        };
    }
    if bytes.starts_with(b"fLaC") {
        return "audio/flac";
    }
    if bytes.starts_with(b"ID3") {
        return "audio/mpeg";
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"M4A " || ext_str == "m4a" {
            return "audio/mp4";
        }
        if brand == b"avif" || brand == b"avis" {
            return "image/avif";
        }
        if brand == b"heic" || brand == b"heix" || brand == b"mif1" {
            return "image/heic";
        }
        if brand == b"qt  " {
            return "video/quicktime";
        }
        return "video/mp4";
    }
    if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return if ext_str == "mkv" {
            "video/x-matroska"
        } else {
            "video/webm"
        };
    }
    if bytes.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if bytes.starts_with(b"BM") && (ext_str == "bmp" || ext_str.is_empty()) {
        return "image/bmp";
    }
    if looks_like_svg(bytes) {
        return "image/svg+xml";
    }

    // Extension-based fallback.
    match ext_str {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" | "svgz" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "heic" | "heif" => "image/heic",
        "tif" | "tiff" => "image/tiff",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "m4a" => "audio/mp4",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "ttf" | "ttc" => "font/ttf",
        "otf" => "font/otf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let prefix_len = bytes.len().min(512);
    let Ok(s) = std::str::from_utf8(&bytes[..prefix_len]) else {
        return false;
    };
    let trimmed = s.trim_start_matches('\u{FEFF}').trim_start();
    trimmed.starts_with("<svg")
        || (trimmed.starts_with("<?xml") && trimmed.to_ascii_lowercase().contains("<svg"))
}

// ============================================================================
// 4. Pure-Rust SQLite3 Binary Reader (Zero-C)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqliteTextEncoding {
    Utf8,
    Utf16Le,
    Utf16Be,
}

type SqliteRow = Vec<Option<String>>;

struct SqliteReader {
    file: File,
    file_len: u64,
    page_size: u32,
    usable_size: usize,
    text_encoding: SqliteTextEncoding,
}

struct SqliteSchemaEntry {
    obj_type: String,
    name: String,
    root_page: u32,
    sql: Option<String>,
}

struct ParsedTableColumns {
    columns: Vec<String>,
    rowid_alias_col: Option<usize>,
}

pub fn inspect_sqlite_db(path: &str) -> Result<SqliteDbOverview, CoreError> {
    let mut reader = SqliteReader::open(path)?;
    let schema_entries = reader.read_sqlite_master()?;

    let mut tables = Vec::new();
    for entry in schema_entries {
        if !entry.obj_type.eq_ignore_ascii_case("table") || entry.root_page == 0 {
            continue;
        }
        let parsed = entry
            .sql
            .as_deref()
            .map(parse_create_table_columns)
            .unwrap_or_else(|| ParsedTableColumns {
                columns: Vec::new(),
                rowid_alias_col: None,
            });
        let row_count = reader.count_btree_rows(entry.root_page)?;
        tables.push(SqliteTableSummary {
            name: entry.name,
            sql: entry.sql,
            root_page: entry.root_page,
            row_count,
            columns: parsed.columns,
        });
    }

    Ok(SqliteDbOverview {
        path: path.to_string(),
        page_size: reader.page_size,
        tables,
    })
}

pub fn query_sqlite_table(
    path: &str,
    table_name: &str,
    offset: usize,
    limit: usize,
) -> Result<SqliteTablePage, CoreError> {
    if table_name.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "SQLite table name must not be empty".to_string(),
        ));
    }

    let mut reader = SqliteReader::open(path)?;

    let (matched_name, root_page, mut columns, rowid_alias_col) = if table_name
        .eq_ignore_ascii_case("sqlite_master")
        || table_name.eq_ignore_ascii_case("sqlite_schema")
    {
        (
            table_name.to_string(),
            1u32,
            vec![
                "type".to_string(),
                "name".to_string(),
                "tbl_name".to_string(),
                "rootpage".to_string(),
                "sql".to_string(),
            ],
            None,
        )
    } else {
        let schema_entries = reader.read_sqlite_master()?;
        let found = schema_entries
            .iter()
            .find(|e| e.obj_type.eq_ignore_ascii_case("table") && e.name == table_name)
            .or_else(|| {
                schema_entries.iter().find(|e| {
                    e.obj_type.eq_ignore_ascii_case("table")
                        && e.name.eq_ignore_ascii_case(table_name)
                })
            })
            .ok_or_else(|| {
                CoreError::NotFound(format!("SQLite table not found: {table_name}"))
            })?;

        let parsed = found
            .sql
            .as_deref()
            .map(parse_create_table_columns)
            .unwrap_or_else(|| ParsedTableColumns {
                columns: Vec::new(),
                rowid_alias_col: None,
            });
        (
            found.name.clone(),
            found.root_page,
            parsed.columns,
            parsed.rowid_alias_col,
        )
    };

    let capped_limit = limit.min(MAX_SQLITE_QUERY_LIMIT);

    if root_page == 0 {
        return Ok(SqliteTablePage {
            table_name: matched_name,
            columns,
            rows: Vec::new(),
            offset,
            limit: capped_limit,
            total_rows: 0,
        });
    }

    let (mut rows, total_rows) =
        reader.read_table_page_rows(root_page, offset, capped_limit, rowid_alias_col)?;

    let max_row_width = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns.is_empty() && max_row_width > 0 {
        columns = (0..max_row_width).map(|i| format!("col_{i}")).collect();
    } else if !columns.is_empty() {
        let col_count = columns.len();
        for row in &mut rows {
            if row.len() < col_count {
                row.resize(col_count, None);
            }
        }
    }

    Ok(SqliteTablePage {
        table_name: matched_name,
        columns,
        rows,
        offset,
        limit: capped_limit,
        total_rows,
    })
}

impl SqliteReader {
    fn open(path: &str) -> Result<Self, CoreError> {
        if path.trim().is_empty() {
            return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
        }
        if path.contains('\0') {
            return Err(CoreError::InvalidInput(
                "Path cannot contain null bytes".to_string(),
            ));
        }
        let p = Path::new(path);
        let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "SQLite path is a directory: {path}"
            )));
        }
        if !meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "SQLite path is not a regular file: {path}"
            )));
        }
        let file_len = meta.len();
        if file_len < 100 {
            return Err(CoreError::InvalidInput(format!(
                "File too small to be a SQLite3 database ({file_len} bytes): {path}"
            )));
        }

        let mut file = File::open(p).map_err(|e| map_io_err(e, p))?;
        if !file.metadata().map_err(|e| map_io_err(e, p))?.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "SQLite path is not a regular file: {path}"
            )));
        }
        let mut header = [0u8; 100];
        file.read_exact(&mut header).map_err(|e| map_io_err(e, p))?;

        if &header[0..16] != SQLITE_MAGIC {
            return Err(CoreError::InvalidInput(format!(
                "Invalid SQLite3 header magic: {path}"
            )));
        }

        let raw_page_size = u16::from_be_bytes([header[16], header[17]]);
        let page_size = if raw_page_size == 1 {
            65_536u32
        } else {
            raw_page_size as u32
        };

        if !(512..=65_536).contains(&page_size) || !page_size.is_power_of_two() {
            return Err(CoreError::InvalidInput(format!(
                "Invalid SQLite3 page size: {page_size}"
            )));
        }

        let reserved_space = header[20] as usize;
        let usable_size = (page_size as usize).saturating_sub(reserved_space);
        if usable_size < 480 {
            return Err(CoreError::InvalidInput(format!(
                "Invalid SQLite3 usable page size: {usable_size}"
            )));
        }

        let text_encoding = match u32::from_be_bytes([header[56], header[57], header[58], header[59]])
        {
            2 => SqliteTextEncoding::Utf16Le,
            3 => SqliteTextEncoding::Utf16Be,
            _ => SqliteTextEncoding::Utf8,
        };

        Ok(Self {
            file,
            file_len,
            page_size,
            usable_size,
            text_encoding,
        })
    }

    fn read_page(&mut self, page_num: u32) -> Result<Vec<u8>, CoreError> {
        if page_num == 0 {
            return Err(CoreError::InvalidInput(
                "SQLite page numbers are 1-based; got 0".to_string(),
            ));
        }
        let offset = (page_num as u64 - 1)
            .checked_mul(self.page_size as u64)
            .ok_or_else(|| CoreError::InvalidInput("SQLite page offset overflow".to_string()))?;
        if offset.saturating_add(self.page_size as u64) > self.file_len {
            return Err(CoreError::InvalidInput(format!(
                "SQLite page {page_num} exceeds database size ({} bytes)",
                self.file_len
            )));
        }

        let mut buf = vec![0u8; self.page_size as usize];
        self.file.seek(SeekFrom::Start(offset))?;
        self.file.read_exact(&mut buf)?;
        Ok(buf)
    }

    fn read_sqlite_master(&mut self) -> Result<Vec<SqliteSchemaEntry>, CoreError> {
        let (rows, _) = self.read_table_page_rows(1, 0, MAX_SQLITE_MASTER_ROWS, None)?;
        let mut entries = Vec::with_capacity(rows.len());
        for row in rows {
            let obj_type = row.first().and_then(|v| v.clone()).unwrap_or_default();
            let name = row.get(1).and_then(|v| v.clone()).unwrap_or_default();
            let root_page = row
                .get(3)
                .and_then(|v| v.as_deref())
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            let sql = row.get(4).and_then(|v| v.clone());
            entries.push(SqliteSchemaEntry {
                obj_type,
                name,
                root_page,
                sql,
            });
        }
        Ok(entries)
    }

    fn count_btree_rows(&mut self, root_page: u32) -> Result<usize, CoreError> {
        let mut visited = HashSet::new();
        self.count_btree_rows_recursive(root_page, 0, &mut visited)
    }

    fn count_btree_rows_recursive(
        &mut self,
        page_num: u32,
        depth: usize,
        visited: &mut HashSet<u32>,
    ) -> Result<usize, CoreError> {
        if depth > SQLITE_MAX_BTREE_DEPTH || !visited.insert(page_num) {
            return Err(CoreError::InvalidInput(format!(
                "SQLite B-tree cycle or excessive depth at page {page_num}"
            )));
        }

        let page = self.read_page(page_num)?;
        let hdr_off = if page_num == 1 { 100 } else { 0 };
        if hdr_off + 8 > self.usable_size {
            return Err(CoreError::InvalidInput(format!(
                "Truncated B-tree header on page {page_num}"
            )));
        }

        let page_type = page[hdr_off];
        let cell_count = u16::from_be_bytes([page[hdr_off + 3], page[hdr_off + 4]]) as usize;

        match page_type {
            0x0D | 0x0A => Ok(cell_count),
            0x05 => {
                if hdr_off + 12 > self.usable_size {
                    return Err(CoreError::InvalidInput(format!(
                        "Truncated interior B-tree header on page {page_num}"
                    )));
                }
                let right_child = u32::from_be_bytes([
                    page[hdr_off + 8],
                    page[hdr_off + 9],
                    page[hdr_off + 10],
                    page[hdr_off + 11],
                ]);
                let ptr_start = hdr_off + 12;
                let mut total = 0usize;
                for i in 0..cell_count {
                    let p_off = ptr_start + i * 2;
                    if p_off + 2 > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = u16::from_be_bytes([page[p_off], page[p_off + 1]]) as usize;
                    if cell_off + 4 > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Interior cell out of bounds on page {page_num}"
                        )));
                    }
                    let left_child = u32::from_be_bytes([
                        page[cell_off],
                        page[cell_off + 1],
                        page[cell_off + 2],
                        page[cell_off + 3],
                    ]);
                    total += self.count_btree_rows_recursive(left_child, depth + 1, visited)?;
                }
                total += self.count_btree_rows_recursive(right_child, depth + 1, visited)?;
                Ok(total)
            }
            0x02 => {
                // Index B-tree interior page (e.g. WITHOUT ROWID tables):
                // each interior cell itself holds a record in addition to child subtrees.
                if hdr_off + 12 > self.usable_size {
                    return Err(CoreError::InvalidInput(format!(
                        "Truncated index interior header on page {page_num}"
                    )));
                }
                let right_child = u32::from_be_bytes([
                    page[hdr_off + 8],
                    page[hdr_off + 9],
                    page[hdr_off + 10],
                    page[hdr_off + 11],
                ]);
                let ptr_start = hdr_off + 12;
                let mut total = cell_count;
                for i in 0..cell_count {
                    let p_off = ptr_start + i * 2;
                    if p_off + 2 > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = u16::from_be_bytes([page[p_off], page[p_off + 1]]) as usize;
                    if cell_off + 4 > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Index interior cell out of bounds on page {page_num}"
                        )));
                    }
                    let left_child = u32::from_be_bytes([
                        page[cell_off],
                        page[cell_off + 1],
                        page[cell_off + 2],
                        page[cell_off + 3],
                    ]);
                    total += self.count_btree_rows_recursive(left_child, depth + 1, visited)?;
                }
                total += self.count_btree_rows_recursive(right_child, depth + 1, visited)?;
                Ok(total)
            }
            other => Err(CoreError::InvalidInput(format!(
                "Unsupported SQLite B-tree page type 0x{other:02X} on page {page_num}"
            ))),
        }
    }

    fn read_table_page_rows(
        &mut self,
        root_page: u32,
        offset: usize,
        limit: usize,
        rowid_alias_col: Option<usize>,
    ) -> Result<(Vec<SqliteRow>, usize), CoreError> {
        let mut visited = HashSet::new();
        let mut rows = Vec::new();
        let mut seen_rows = 0usize;
        let end_index = offset.saturating_add(limit);

        self.collect_btree_rows_recursive(
            root_page,
            0,
            offset,
            end_index,
            rowid_alias_col,
            &mut visited,
            &mut seen_rows,
            &mut rows,
        )?;

        Ok((rows, seen_rows))
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_btree_rows_recursive(
        &mut self,
        page_num: u32,
        depth: usize,
        offset: usize,
        end_index: usize,
        rowid_alias_col: Option<usize>,
        visited: &mut HashSet<u32>,
        seen_rows: &mut usize,
        out_rows: &mut Vec<SqliteRow>,
    ) -> Result<(), CoreError> {
        if depth > SQLITE_MAX_BTREE_DEPTH || !visited.insert(page_num) {
            return Err(CoreError::InvalidInput(format!(
                "SQLite B-tree cycle or excessive depth at page {page_num}"
            )));
        }

        let page = self.read_page(page_num)?;
        let hdr_off = if page_num == 1 { 100 } else { 0 };
        if hdr_off + 8 > self.usable_size {
            return Err(CoreError::InvalidInput(format!(
                "Truncated B-tree header on page {page_num}"
            )));
        }

        let page_type = page[hdr_off];
        let cell_count = u16::from_be_bytes([page[hdr_off + 3], page[hdr_off + 4]]) as usize;

        match page_type {
            0x0D => {
                // Table B-tree leaf page.
                let ptr_start = hdr_off + 8;
                for i in 0..cell_count {
                    let row_idx = *seen_rows;
                    *seen_rows += 1;
                    if row_idx < offset || row_idx >= end_index {
                        continue;
                    }

                    let p_off = ptr_start.checked_add(i.saturating_mul(2)).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Leaf cell pointer overflow on page {page_num}"
                        ))
                    })?;
                    if p_off.checked_add(2).is_none_or(|end| end > self.usable_size) {
                        return Err(CoreError::InvalidInput(format!(
                            "Leaf cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = usize::from(u16::from_be_bytes([page[p_off], page[p_off + 1]]));
                    if cell_off >= self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Leaf cell offset out of bounds on page {page_num}"
                        )));
                    }

                    let (payload_len, n1) = read_varint_u64(&page[cell_off..self.usable_size])?;
                    let rowid_off = cell_off.checked_add(n1).ok_or_else(|| {
                        CoreError::InvalidInput(format!("Leaf cell offset overflow on page {page_num}"))
                    })?;
                    if rowid_off > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Leaf cell rowid out of bounds on page {page_num}"
                        )));
                    }
                    let (rowid, n2) = read_varint_i64(&page[rowid_off..self.usable_size])?;
                    let payload_start = rowid_off.checked_add(n2).ok_or_else(|| {
                        CoreError::InvalidInput(format!("Leaf cell payload overflow on page {page_num}"))
                    })?;
                    let payload = self.extract_payload(&page, payload_start, payload_len, true)?;
                    let mut values = decode_sqlite_record(&payload, self.text_encoding)?;
                    if let Some(alias_idx) = rowid_alias_col {
                        if values.len() <= alias_idx {
                            values.resize(alias_idx + 1, None);
                        }
                        if values[alias_idx].is_none() {
                            values[alias_idx] = Some(rowid.to_string());
                        }
                    }
                    out_rows.push(values);
                }
                Ok(())
            }
            0x05 => {
                // Table B-tree interior page.
                if hdr_off + 12 > self.usable_size {
                    return Err(CoreError::InvalidInput(format!(
                        "Truncated interior header on page {page_num}"
                    )));
                }
                let right_child = u32::from_be_bytes([
                    page[hdr_off + 8],
                    page[hdr_off + 9],
                    page[hdr_off + 10],
                    page[hdr_off + 11],
                ]);
                let ptr_start = hdr_off + 12;
                for i in 0..cell_count {
                    let p_off = ptr_start.checked_add(i.saturating_mul(2)).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Interior cell pointer overflow on page {page_num}"
                        ))
                    })?;
                    if p_off.checked_add(2).is_none_or(|end| end > self.usable_size) {
                        return Err(CoreError::InvalidInput(format!(
                            "Interior cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = usize::from(u16::from_be_bytes([page[p_off], page[p_off + 1]]));
                    if cell_off
                        .checked_add(4)
                        .is_none_or(|end| end > self.usable_size)
                    {
                        return Err(CoreError::InvalidInput(format!(
                            "Interior cell out of bounds on page {page_num}"
                        )));
                    }
                    let left_child = u32::from_be_bytes([
                        page[cell_off],
                        page[cell_off + 1],
                        page[cell_off + 2],
                        page[cell_off + 3],
                    ]);
                    self.collect_btree_rows_recursive(
                        left_child,
                        depth + 1,
                        offset,
                        end_index,
                        rowid_alias_col,
                        visited,
                        seen_rows,
                        out_rows,
                    )?;
                }
                self.collect_btree_rows_recursive(
                    right_child,
                    depth + 1,
                    offset,
                    end_index,
                    rowid_alias_col,
                    visited,
                    seen_rows,
                    out_rows,
                )
            }
            0x0A => {
                // Index B-tree leaf page (for WITHOUT ROWID tables).
                let ptr_start = hdr_off + 8;
                for i in 0..cell_count {
                    let row_idx = *seen_rows;
                    *seen_rows += 1;
                    if row_idx < offset || row_idx >= end_index {
                        continue;
                    }
                    let p_off = ptr_start.checked_add(i.saturating_mul(2)).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Index leaf cell pointer overflow on page {page_num}"
                        ))
                    })?;
                    if p_off.checked_add(2).is_none_or(|end| end > self.usable_size) {
                        return Err(CoreError::InvalidInput(format!(
                            "Index leaf cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = usize::from(u16::from_be_bytes([page[p_off], page[p_off + 1]]));
                    if cell_off >= self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Index leaf cell offset out of bounds on page {page_num}"
                        )));
                    }
                    let (payload_len, n1) = read_varint_u64(&page[cell_off..self.usable_size])?;
                    let payload_start = cell_off.checked_add(n1).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Index leaf cell offset overflow on page {page_num}"
                        ))
                    })?;
                    let payload = self.extract_payload(&page, payload_start, payload_len, false)?;
                    let values = decode_sqlite_record(&payload, self.text_encoding)?;
                    out_rows.push(values);
                }
                Ok(())
            }
            0x02 => {
                // Index B-tree interior page (for WITHOUT ROWID tables).
                if hdr_off + 12 > self.usable_size {
                    return Err(CoreError::InvalidInput(format!(
                        "Truncated index interior header on page {page_num}"
                    )));
                }
                let right_child = u32::from_be_bytes([
                    page[hdr_off + 8],
                    page[hdr_off + 9],
                    page[hdr_off + 10],
                    page[hdr_off + 11],
                ]);
                let ptr_start = hdr_off + 12;
                for i in 0..cell_count {
                    let p_off = ptr_start.checked_add(i.saturating_mul(2)).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Index interior cell pointer overflow on page {page_num}"
                        ))
                    })?;
                    if p_off.checked_add(2).is_none_or(|end| end > self.usable_size) {
                        return Err(CoreError::InvalidInput(format!(
                            "Index interior cell pointer out of bounds on page {page_num}"
                        )));
                    }
                    let cell_off = usize::from(u16::from_be_bytes([page[p_off], page[p_off + 1]]));
                    let payload_len_off = cell_off.checked_add(4).ok_or_else(|| {
                        CoreError::InvalidInput(format!(
                            "Index interior cell offset overflow on page {page_num}"
                        ))
                    })?;
                    if payload_len_off > self.usable_size {
                        return Err(CoreError::InvalidInput(format!(
                            "Index interior cell out of bounds on page {page_num}"
                        )));
                    }
                    let left_child = u32::from_be_bytes([
                        page[cell_off],
                        page[cell_off + 1],
                        page[cell_off + 2],
                        page[cell_off + 3],
                    ]);
                    self.collect_btree_rows_recursive(
                        left_child,
                        depth + 1,
                        offset,
                        end_index,
                        rowid_alias_col,
                        visited,
                        seen_rows,
                        out_rows,
                    )?;

                    let row_idx = *seen_rows;
                    *seen_rows += 1;
                    if row_idx >= offset && row_idx < end_index {
                        let (payload_len, n1) =
                            read_varint_u64(&page[payload_len_off..self.usable_size])?;
                        let payload_start = payload_len_off.checked_add(n1).ok_or_else(|| {
                            CoreError::InvalidInput(format!(
                                "Index interior payload offset overflow on page {page_num}"
                            ))
                        })?;
                        let payload =
                            self.extract_payload(&page, payload_start, payload_len, false)?;
                        let values = decode_sqlite_record(&payload, self.text_encoding)?;
                        out_rows.push(values);
                    }
                }
                self.collect_btree_rows_recursive(
                    right_child,
                    depth + 1,
                    offset,
                    end_index,
                    rowid_alias_col,
                    visited,
                    seen_rows,
                    out_rows,
                )
            }
            other => Err(CoreError::InvalidInput(format!(
                "Unsupported SQLite B-tree page type 0x{other:02X} on page {page_num}"
            ))),
        }
    }

    fn extract_payload(
        &mut self,
        page: &[u8],
        payload_start: usize,
        payload_len_u64: u64,
        is_table_leaf: bool,
    ) -> Result<Vec<u8>, CoreError> {
        if payload_len_u64 > self.file_len || payload_len_u64 > MAX_SQLITE_PAYLOAD_BYTES as u64 {
            return Err(CoreError::InvalidInput(format!(
                "SQLite record payload length {payload_len_u64} exceeds safety or database bounds (file_len {}, max {MAX_SQLITE_PAYLOAD_BYTES})",
                self.file_len
            )));
        }
        let payload_len = usize::try_from(payload_len_u64)
            .map_err(|_| CoreError::InvalidInput("SQLite payload length exceeds usize".to_string()))?;

        let u = self.usable_size;
        let max_local = if is_table_leaf {
            u - 35
        } else {
            ((u - 12) * 64 / 255) - 23
        };
        let min_local = ((u - 12) * 32 / 255) - 23;

        if payload_len <= max_local {
            let end = payload_start.checked_add(payload_len).ok_or_else(|| {
                CoreError::InvalidInput("SQLite payload length overflow".to_string())
            })?;
            if end > self.usable_size {
                return Err(CoreError::InvalidInput(
                    "SQLite inline payload exceeds page bounds".to_string(),
                ));
            }
            return Ok(page[payload_start..end].to_vec());
        }

        let k = min_local + ((payload_len - min_local) % (u - 4));
        let local_len = if k <= max_local { k } else { min_local };
        let overflow_ptr_off = payload_start.checked_add(local_len).ok_or_else(|| {
            CoreError::InvalidInput("SQLite overflow offset overflow".to_string())
        })?;
        if overflow_ptr_off
            .checked_add(4)
            .is_none_or(|end| end > self.usable_size)
        {
            return Err(CoreError::InvalidInput(
                "SQLite overflow pointer exceeds page bounds".to_string(),
            ));
        }

        let mut payload = Vec::with_capacity(payload_len.min(MAX_SQLITE_PREALLOC_BYTES));
        payload.extend_from_slice(&page[payload_start..overflow_ptr_off]);

        let mut next_page = u32::from_be_bytes([
            page[overflow_ptr_off],
            page[overflow_ptr_off + 1],
            page[overflow_ptr_off + 2],
            page[overflow_ptr_off + 3],
        ]);
        let mut visited_overflow = HashSet::new();

        while payload.len() < payload_len {
            if next_page == 0 {
                return Err(CoreError::InvalidInput(
                    "Truncated SQLite overflow page chain".to_string(),
                ));
            }
            if !visited_overflow.insert(next_page) {
                return Err(CoreError::InvalidInput(format!(
                    "Cycle detected in SQLite overflow chain at page {next_page}"
                )));
            }
            let ov_page = self.read_page(next_page)?;
            let next = u32::from_be_bytes([ov_page[0], ov_page[1], ov_page[2], ov_page[3]]);
            let remaining = payload_len - payload.len();
            let take = remaining.min(u - 4);
            payload.extend_from_slice(&ov_page[4..4 + take]);
            next_page = next;
        }

        Ok(payload)
    }
}

fn read_varint_u64(data: &[u8]) -> Result<(u64, usize), CoreError> {
    let mut val: u64 = 0;
    for i in 0..9 {
        let &b = data
            .get(i)
            .ok_or_else(|| CoreError::InvalidInput("Truncated SQLite varint".to_string()))?;
        if i == 8 {
            val = (val << 8) | (b as u64);
            return Ok((val, 9));
        }
        val = (val << 7) | ((b & 0x7F) as u64);
        if (b & 0x80) == 0 {
            return Ok((val, i + 1));
        }
    }
    unreachable!()
}

fn read_varint_i64(data: &[u8]) -> Result<(i64, usize), CoreError> {
    let (v, n) = read_varint_u64(data)?;
    Ok((v as i64, n))
}

fn decode_sqlite_record(
    payload: &[u8],
    text_encoding: SqliteTextEncoding,
) -> Result<Vec<Option<String>>, CoreError> {
    if payload.is_empty() {
        return Ok(Vec::new());
    }
    let (header_size_u64, mut hdr_pos) = read_varint_u64(payload)?;
    let header_size = usize::try_from(header_size_u64).map_err(|_| {
        CoreError::InvalidInput("SQLite record header size exceeds usize".to_string())
    })?;
    if header_size < hdr_pos || header_size > payload.len() {
        return Err(CoreError::InvalidInput(format!(
            "Invalid SQLite record header size {header_size} for payload of {} bytes",
            payload.len()
        )));
    }

    let mut serial_types = Vec::new();
    while hdr_pos < header_size {
        let (st, n) = read_varint_u64(&payload[hdr_pos..header_size])?;
        serial_types.push(st);
        hdr_pos = hdr_pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("SQLite record header overflow".to_string()))?;
    }

    let mut body_pos = header_size;
    let mut values = Vec::with_capacity(serial_types.len());

    for st in serial_types {
        match st {
            0 => values.push(None),
            1 => {
                let b = take_record_bytes(payload, &mut body_pos, 1)?;
                values.push(Some((b[0] as i8).to_string()));
            }
            2 => {
                let b = take_record_bytes(payload, &mut body_pos, 2)?;
                let v = i16::from_be_bytes([b[0], b[1]]);
                values.push(Some(v.to_string()));
            }
            3 => {
                let b = take_record_bytes(payload, &mut body_pos, 3)?;
                let sign = if (b[0] & 0x80) != 0 { 0xFF } else { 0x00 };
                let v = i32::from_be_bytes([sign, b[0], b[1], b[2]]);
                values.push(Some(v.to_string()));
            }
            4 => {
                let b = take_record_bytes(payload, &mut body_pos, 4)?;
                let v = i32::from_be_bytes([b[0], b[1], b[2], b[3]]);
                values.push(Some(v.to_string()));
            }
            5 => {
                let b = take_record_bytes(payload, &mut body_pos, 6)?;
                let sign = if (b[0] & 0x80) != 0 { 0xFF } else { 0x00 };
                let v = i64::from_be_bytes([sign, sign, b[0], b[1], b[2], b[3], b[4], b[5]]);
                values.push(Some(v.to_string()));
            }
            6 => {
                let b = take_record_bytes(payload, &mut body_pos, 8)?;
                let v = i64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                values.push(Some(v.to_string()));
            }
            7 => {
                let b = take_record_bytes(payload, &mut body_pos, 8)?;
                let v = f64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                values.push(Some(v.to_string()));
            }
            8 => values.push(Some("0".to_string())),
            9 => values.push(Some("1".to_string())),
            10 | 11 => values.push(None),
            n if n >= 12 && n % 2 == 0 => {
                let len = usize::try_from((n - 12) / 2).map_err(|_| {
                    CoreError::InvalidInput("SQLite blob field length exceeds usize".to_string())
                })?;
                let b = take_record_bytes(payload, &mut body_pos, len)?;
                values.push(Some(format_blob_hex_summary(b)));
            }
            n => {
                let len = usize::try_from((n - 13) / 2).map_err(|_| {
                    CoreError::InvalidInput("SQLite text field length exceeds usize".to_string())
                })?;
                let b = take_record_bytes(payload, &mut body_pos, len)?;
                let text = match text_encoding {
                    SqliteTextEncoding::Utf8 => String::from_utf8_lossy(b).into_owned(),
                    SqliteTextEncoding::Utf16Le => {
                        let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(b);
                        cow.into_owned()
                    }
                    SqliteTextEncoding::Utf16Be => {
                        let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(b);
                        cow.into_owned()
                    }
                };
                values.push(Some(text));
            }
        }
    }

    Ok(values)
}

fn take_record_bytes<'a>(
    payload: &'a [u8],
    pos: &mut usize,
    len: usize,
) -> Result<&'a [u8], CoreError> {
    let end = pos
        .checked_add(len)
        .ok_or_else(|| CoreError::InvalidInput("SQLite record slice overflow".to_string()))?;
    if end > payload.len() {
        return Err(CoreError::InvalidInput(format!(
            "SQLite record truncated: needed {len} bytes at offset {}, payload len {}",
            *pos,
            payload.len()
        )));
    }
    let slice = &payload[*pos..end];
    *pos = end;
    Ok(slice)
}

fn format_blob_hex_summary(bytes: &[u8]) -> String {
    const PREVIEW_BYTES: usize = 32;
    let shown = bytes.len().min(PREVIEW_BYTES);
    let mut hex = String::with_capacity(2 + shown * 2 + 24);
    hex.push_str("0x");
    for &b in &bytes[..shown] {
        let _ = write!(hex, "{b:02X}");
    }
    if bytes.len() > PREVIEW_BYTES {
        let _ = write!(hex, "... ({} bytes)", bytes.len());
    }
    hex
}

fn parse_create_table_columns(sql: &str) -> ParsedTableColumns {
    let cleaned = strip_sql_comments(sql);
    let without_rowid = cleaned
        .to_ascii_uppercase()
        .contains("WITHOUT ROWID");

    let Some(inner) = extract_first_paren_group(&cleaned) else {
        return ParsedTableColumns {
            columns: Vec::new(),
            rowid_alias_col: None,
        };
    };

    let items = split_top_level_commas(inner);
    let mut columns = Vec::new();
    let mut col_is_integer_type = Vec::new();
    let mut rowid_alias_col: Option<usize> = None;

    for raw_item in items {
        let item = raw_item.trim();
        if item.is_empty() {
            continue;
        }
        let Some((first_token, was_quoted, rest)) = extract_first_sql_token(item) else {
            continue;
        };

        let upper_first = first_token.to_ascii_uppercase();
        if !was_quoted
            && matches!(
                upper_first.as_str(),
                "CONSTRAINT" | "PRIMARY" | "UNIQUE" | "CHECK" | "FOREIGN"
            )
        {
            // Check for table-level `PRIMARY KEY (col)` aliasing an INTEGER column.
            if !without_rowid && upper_first == "PRIMARY" {
                if let Some(pk_inner) = extract_first_paren_group(rest) {
                    let pk_parts = split_top_level_commas(pk_inner);
                    if pk_parts.len() == 1 {
                        if let Some((pk_col, _, pk_rest)) =
                            extract_first_sql_token(pk_parts[0].trim())
                        {
                            let desc = pk_rest.to_ascii_uppercase().contains("DESC");
                            if !desc {
                                if let Some(idx) = columns
                                    .iter()
                                    .position(|c: &String| c.eq_ignore_ascii_case(&pk_col))
                                {
                                    if col_is_integer_type.get(idx).copied().unwrap_or(false) {
                                        rowid_alias_col = Some(idx);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }

        let col_idx = columns.len();
        columns.push(first_token);

        let rest_words: Vec<String> = tokenize_sql_words(rest);
        let is_exact_integer = rest_words
            .first()
            .is_some_and(|w| w.eq_ignore_ascii_case("INTEGER"));
        col_is_integer_type.push(is_exact_integer);

        if !without_rowid && is_exact_integer {
            for win in rest_words.windows(2) {
                if win[0].eq_ignore_ascii_case("PRIMARY") && win[1].eq_ignore_ascii_case("KEY") {
                    // Check that KEY is not immediately followed by DESC.
                    let key_pos = rest_words
                        .iter()
                        .position(|w| w.eq_ignore_ascii_case("KEY"))
                        .unwrap_or(0);
                    let is_desc = rest_words
                        .get(key_pos + 1)
                        .is_some_and(|w| w.eq_ignore_ascii_case("DESC"));
                    if !is_desc {
                        rowid_alias_col = Some(col_idx);
                    }
                    break;
                }
            }
        }
    }

    ParsedTableColumns {
        columns,
        rowid_alias_col,
    }
}

fn strip_sql_comments(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0usize;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            out.push(b as char);
            let close = if q == b'[' { b']' } else { q };
            if b == close {
                if q != b'[' && bytes.get(i + 1) == Some(&q) {
                    out.push(q as char);
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }

        if matches!(b, b'\'' | b'"' | b'`' | b'[') {
            quote = Some(b);
            out.push(b as char);
            i += 1;
            continue;
        }

        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }

        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
            continue;
        }

        // Copy UTF-8 character safely.
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn extract_first_paren_group(sql: &str) -> Option<&str> {
    let bytes = sql.as_bytes();
    let mut i = 0usize;
    let mut quote: Option<u8> = None;
    let mut start: Option<usize> = None;
    let mut depth = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            let close = if q == b'[' { b']' } else { q };
            if b == close {
                if q != b'[' && bytes.get(i + 1) == Some(&q) {
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }

        if matches!(b, b'\'' | b'"' | b'`' | b'[') {
            quote = Some(b);
            i += 1;
            continue;
        }

        if b == b'(' {
            if depth == 0 {
                start = Some(i + 1);
            }
            depth += 1;
        } else if b == b')' && depth > 0 {
            depth -= 1;
            if depth == 0 {
                return start.map(|s| &sql[s..i]);
            }
        }
        i += 1;
    }
    None
}

fn split_top_level_commas(s: &str) -> Vec<&str> {
    let bytes = s.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            let close = if q == b'[' { b']' } else { q };
            if b == close {
                if q != b'[' && bytes.get(i + 1) == Some(&q) {
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }

        if matches!(b, b'\'' | b'"' | b'`' | b'[') {
            quote = Some(b);
            i += 1;
            continue;
        }

        match b {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b',' if depth == 0 => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&s[start..]);
    parts
}

fn extract_first_sql_token(s: &str) -> Option<(String, bool, &str)> {
    let trimmed = s.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let first = bytes[0];

    if matches!(first, b'"' | b'`' | b'\'' | b'[') {
        let close = if first == b'[' { b']' } else { first };
        let mut token = String::new();
        let mut i = 1usize;
        while i < bytes.len() {
            if bytes[i] == close {
                if first != b'[' && bytes.get(i + 1) == Some(&first) {
                    token.push(first as char);
                    i += 2;
                    continue;
                }
                return Some((token, true, &trimmed[i + 1..]));
            }
            let ch = trimmed[i..].chars().next().unwrap();
            token.push(ch);
            i += ch.len_utf8();
        }
        return Some((token, true, ""));
    }

    let mut end = 0usize;
    for (idx, ch) in trimmed.char_indices() {
        if ch.is_whitespace() || matches!(ch, '(' | ')' | ',') {
            break;
        }
        end = idx + ch.len_utf8();
    }
    if end == 0 {
        None
    } else {
        Some((trimmed[..end].to_string(), false, &trimmed[end..]))
    }
}

fn tokenize_sql_words(s: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut depth = 0usize;
    for ch in s.chars() {
        match ch {
            '(' => {
                if !current.is_empty() {
                    words.push(std::mem::take(&mut current));
                }
                depth += 1;
            }
            ')' => {
                depth = depth.saturating_sub(1);
            }
            _ if depth > 0 => {}
            c if c.is_alphanumeric() || c == '_' => current.push(c),
            _ => {
                if !current.is_empty() {
                    words.push(std::mem::take(&mut current));
                }
            }
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

// ============================================================================
// Shared Virtual-Archive & Local File Helpers
// ============================================================================

struct ReadBytesResult {
    bytes: Vec<u8>,
    total_size: u64,
    truncated: bool,
    name: String,
}

fn split_archive_path(path: &str) -> Option<(&str, &str)> {
    let (archive, entry) = path.split_once("!/")?;
    if archive.is_empty() {
        return None;
    }
    Some((archive, entry.trim_start_matches('/')))
}

fn open_zip_entry<'a>(
    archive: &'a mut ZipArchive<File>,
    archive_path: &str,
    entry_name: &str,
) -> Result<zip::read::ZipFile<'a, File>, CoreError> {
    if entry_name.is_empty() {
        return Err(CoreError::InvalidInput(format!(
            "Archive entry path must not be empty: {archive_path}!/"
        )));
    }
    match archive.by_name(entry_name) {
        Ok(entry) => {
            if entry.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Archive entry is a directory: {archive_path}!/{entry_name}"
                )));
            }
            Ok(entry)
        }
        Err(ZipError::FileNotFound) => Err(CoreError::NotFound(format!(
            "{archive_path}!/{entry_name}"
        ))),
        Err(e) => Err(CoreError::Archive(format!(
            "{archive_path}!/{entry_name}: {e}"
        ))),
    }
}

fn read_bytes_limited(path: &str, max_bytes: usize) -> Result<ReadBytesResult, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path must not be empty".to_string()));
    }
    if path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }

    if let Some((archive_path, entry_name)) = split_archive_path(path) {
        let p = Path::new(archive_path);
        let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
        if !meta.is_file() {
            return Err(CoreError::InvalidInput(format!(
                "Archive path is not a regular file: {archive_path}"
            )));
        }
        let file = File::open(p).map_err(|e| map_io_err(e, p))?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| CoreError::Archive(format!("{archive_path}: {e}")))?;
        let entry = open_zip_entry(&mut archive, archive_path, entry_name)?;
        let total_size = entry.size();
        let name = entry_name
            .rsplit('/')
            .next()
            .unwrap_or(entry_name)
            .to_string();

        let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
        let read_cap = (max_bytes as u64).saturating_add(1);
        entry
            .take(read_cap)
            .read_to_end(&mut buf)
            .map_err(|e| CoreError::Archive(format!("{path}: {e}")))?;

        let truncated = buf.len() > max_bytes || total_size > max_bytes as u64;
        if buf.len() > max_bytes {
            buf.truncate(max_bytes);
        }

        return Ok(ReadBytesResult {
            bytes: buf,
            total_size,
            truncated,
            name,
        });
    }

    let p = Path::new(path);
    let meta = fs::metadata(p).map_err(|e| map_io_err(e, p))?;
    if meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Path is a directory: {path}"
        )));
    }
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Path is not a regular file: {path}"
        )));
    }
    let total_size = meta.len();
    let name = p
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string());

    let file = File::open(p).map_err(|e| map_io_err(e, p))?;
    if !file.metadata().map_err(|e| map_io_err(e, p))?.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Path is not a regular file: {path}"
        )));
    }
    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    let read_cap = (max_bytes as u64).saturating_add(1);
    file.take(read_cap)
        .read_to_end(&mut buf)
        .map_err(|e| map_io_err(e, p))?;

    let truncated = buf.len() > max_bytes || total_size > max_bytes as u64;
    if buf.len() > max_bytes {
        buf.truncate(max_bytes);
    }

    Ok(ReadBytesResult {
        bytes: buf,
        total_size,
        truncated,
        name,
    })
}

fn map_io_err(err: std::io::Error, path: &Path) -> CoreError {
    match err.kind() {
        ErrorKind::NotFound => CoreError::NotFound(format!("{}: {err}", path.display())),
        ErrorKind::PermissionDenied => {
            CoreError::PermissionDenied(format!("{}: {err}", path.display()))
        }
        ErrorKind::AlreadyExists => CoreError::AlreadyExists(format!("{}: {err}", path.display())),
        _ => CoreError::Io(err),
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
