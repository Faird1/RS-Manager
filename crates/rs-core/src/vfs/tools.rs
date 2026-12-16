use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use md5::Digest as _;
use regex::Regex;
use similar::{ChangeTag, TextDiff};
use zip::ZipArchive;

use crate::error::CoreError;
use crate::models::{
    BatchRenamePreviewItem, BatchRenameRule, DiffLine, DirDiffItem, EntryProperties, FileChecksums,
    FileEntry, OpStats, SearchHit, SearchQuery, TextDiffResult,
};
use crate::security;

const DEFAULT_MAX_SEARCH_RESULTS: usize = 500;
const MAX_SEARCH_RESULTS_CAP: usize = 10_000;
const HASH_BUFFER_SIZE: usize = 64 * 1024;
const MAX_CONTENT_SEARCH_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_HEX_SEARCH_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DIFF_TEXT_FILE_BYTES: usize = 8 * 1024 * 1024;
const MAX_WALK_DEPTH: usize = 128;
const MAX_BATCH_RENAME_WIDTH: usize = 32;
const MAX_ARCHIVE_SEARCH_ENTRIES: usize = 100_000;
const MAX_SEARCH_LINE_BYTES: usize = 256 * 1024;
const MAX_SNIPPET_CHARS: usize = 200;
const ROOT_HELPER_TIMEOUT: Duration = Duration::from_secs(30);
const ROOT_HELPER_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const TRUSTED_SU_PATHS: &[&str] = &[
    "/system/bin/su",
    "/system/xbin/su",
    "/sbin/su",
    "/usr/bin/su",
    "/bin/su",
];

/// Previews a batch rename operation over `paths` using `rule`.
///
/// Supports:
/// - Filename templates (`{name}`, `{ext}`, `{num}`, `{num:03}`, `{date}`)
/// - Plain-text or regex find/replace (`rule.pattern` -> `rule.replacement`)
/// - Case transforms (`"lower"`, `"upper"`, `"title"`, `"none"`)
/// - Accurate conflict detection for duplicate targets and pre-existing disk entries
///   outside the cyclic/chained rename set.
pub fn batch_rename_preview(
    paths: &[String],
    rule: &BatchRenameRule,
) -> Result<Vec<BatchRenamePreviewItem>, CoreError> {
    let compiled_regex = if !rule.pattern.is_empty() && rule.use_regex {
        Some(
            Regex::new(&rule.pattern)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid regex pattern: {e}")))?,
        )
    } else {
        None
    };

    let case_mode = parse_case_transform(rule.case_transform.as_deref())?;
    let date_str = current_utc_yyyymmdd();

    struct PlannedEntry {
        original_path: String,
        original_path_buf: PathBuf,
        original_name: String,
        new_name: String,
        target_path_buf: PathBuf,
        invalid_name: bool,
    }

    let mut planned = Vec::with_capacity(paths.len());
    let mut source_counts: HashMap<PathBuf, usize> = HashMap::new();
    let mut target_counts: HashMap<PathBuf, usize> = HashMap::new();

    for (idx, raw_path) in paths.iter().enumerate() {
        if raw_path.trim().is_empty() {
            return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
        }
        let orig_buf = normalize_path_strip_trailing(Path::new(raw_path));
        let original_name = orig_buf
            .file_name()
            .ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "Path has no file name: {}",
                    orig_buf.display()
                ))
            })?
            .to_string_lossy()
            .into_owned();
        let parent = orig_buf.parent().unwrap_or_else(|| Path::new(""));

        let counter = rule.start_index.saturating_add(idx);
        let new_name = compute_renamed_name(
            &original_name,
            rule,
            compiled_regex.as_ref(),
            case_mode,
            counter,
            &date_str,
        );

        let invalid_name = validate_entry_name(&new_name).is_err();
        let target_path_buf = parent.join(&new_name);

        *source_counts.entry(orig_buf.clone()).or_insert(0) += 1;
        if !invalid_name {
            *target_counts.entry(target_path_buf.clone()).or_insert(0) += 1;
        }

        planned.push(PlannedEntry {
            original_path: raw_path.clone(),
            original_path_buf: orig_buf,
            original_name,
            new_name,
            target_path_buf,
            invalid_name,
        });
    }

    let source_set: HashSet<&PathBuf> = source_counts.keys().collect();
    let mut items = Vec::with_capacity(planned.len());

    for item in &planned {
        let duplicate_source = source_counts
            .get(&item.original_path_buf)
            .copied()
            .unwrap_or(0)
            > 1;
        let duplicate_target = target_counts
            .get(&item.target_path_buf)
            .copied()
            .unwrap_or(0)
            > 1;
        let exists_outside_batch = !item.invalid_name
            && item.target_path_buf != item.original_path_buf
            && !source_set.contains(&item.target_path_buf)
            && fs::symlink_metadata(&item.target_path_buf).is_ok();

        let conflict =
            item.invalid_name || duplicate_source || duplicate_target || exists_outside_batch;

        items.push(BatchRenamePreviewItem {
            original_path: item.original_path.clone(),
            original_name: item.original_name.clone(),
            new_name: item.new_name.clone(),
            conflict,
        });
    }

    Ok(items)
}

/// Applies a batch rename operation over `paths` using `rule`.
///
/// Uses a two-phase temporary rename whenever needed so cyclic swaps (e.g. `a` <-> `b`)
/// and chained renames (`a` -> `b` -> `c`) complete safely without collisions.
pub fn batch_rename_apply(
    paths: &[String],
    rule: &BatchRenameRule,
) -> Result<OpStats, CoreError> {
    let preview = batch_rename_preview(paths, rule)?;

    let mut active_moves: Vec<(PathBuf, PathBuf, bool, u64)> = Vec::new();
    for item in &preview {
        let orig = normalize_path_strip_trailing(Path::new(&item.original_path));
        let meta = fs::symlink_metadata(&orig).map_err(|e| map_io_err(e, &orig))?;

        if item.conflict {
            if validate_entry_name(&item.new_name).is_err() {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid target name '{}' for '{}'",
                    item.new_name, item.original_path
                )));
            }
            return Err(CoreError::AlreadyExists(format!(
                "Rename conflict for '{}' -> '{}'",
                item.original_path, item.new_name
            )));
        }

        let parent = orig.parent().unwrap_or_else(|| Path::new(""));
        let dest = parent.join(&item.new_name);
        if dest == orig {
            continue;
        }

        let is_real_dir = meta.is_dir() && !meta.file_type().is_symlink();
        let size = if is_real_dir { 0 } else { meta.len() };
        active_moves.push((orig, dest, is_real_dir, size));
    }

    if active_moves.is_empty() {
        return Ok(OpStats::default());
    }

    let source_set: HashSet<&PathBuf> = active_moves.iter().map(|(s, _, _, _)| s).collect();
    let needs_two_phase = active_moves.iter().any(|(_, d, _, _)| source_set.contains(d));

    let mut stats = OpStats::default();

    if needs_two_phase {
        let pid = std::process::id();
        let mut staged: Vec<(PathBuf, PathBuf, PathBuf, bool, u64)> =
            Vec::with_capacity(active_moves.len());

        // Phase 1: move every source to a unique temporary sibling path.
        for (idx, (orig, dest, is_real_dir, size)) in active_moves.into_iter().enumerate() {
            let tmp = unique_temp_sibling(&orig, pid, idx, is_real_dir)?;
            if let Err(err) = fs::rename(&orig, &tmp) {
                if is_real_dir {
                    let _ = fs::remove_dir(&tmp);
                } else {
                    let _ = fs::remove_file(&tmp);
                }
                // Roll back any staged renames from Phase 1.
                for (prev_orig, prev_tmp, _, _, _) in staged.into_iter().rev() {
                    let _ = fs::rename(&prev_tmp, &prev_orig);
                }
                return Err(map_io_err(err, &orig));
            }
            staged.push((orig, tmp, dest, is_real_dir, size));
        }

        // Phase 2: move every temporary sibling to its final destination.
        for (idx, (_, tmp, dest, is_real_dir, size)) in staged.iter().enumerate() {
            if let Err(err) = fs::rename(tmp, dest) {
                // Best-effort rollback of remaining staged files and already moved destinations.
                for (prev_orig, _, prev_dest, _, _) in staged[..idx].iter().rev() {
                    let _ = fs::rename(prev_dest, prev_orig);
                }
                for (rem_orig, rem_tmp, _, _, _) in staged[idx..].iter().rev() {
                    let _ = fs::rename(rem_tmp, rem_orig);
                }
                return Err(map_io_err(err, dest));
            }
            if *is_real_dir {
                stats.processed_dirs += 1;
            } else {
                stats.processed_files += 1;
                stats.total_bytes += *size;
            }
        }
    } else {
        for (orig, dest, is_real_dir, size) in active_moves {
            fs::rename(&orig, &dest).map_err(|e| map_io_err(e, &dest))?;
            if is_real_dir {
                stats.processed_dirs += 1;
            } else {
                stats.processed_files += 1;
                stats.total_bytes += size;
            }
        }
    }

    Ok(stats)
}

/// Returns detailed properties for a file, directory, or symlink, optionally computing
/// streaming CRC32, MD5, SHA-1, and SHA-256 checksums for regular files.
pub fn get_entry_properties(
    path: &str,
    compute_hashes: bool,
) -> Result<EntryProperties, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    let p = Path::new(path);
    let lmeta = fs::symlink_metadata(p).map_err(|e| map_io_err(e, p))?;
    let entry = entry_from_path(p)?;

    let is_symlink = lmeta.file_type().is_symlink();
    let target_path = if is_symlink {
        fs::read_link(p)
            .ok()
            .map(|t| t.to_string_lossy().into_owned())
    } else {
        None
    };

    let (total_files, total_dirs, total_size) = if is_symlink {
        (1, 0, lmeta.len())
    } else if lmeta.is_dir() {
        let mut files = 0usize;
        let mut dirs = 0usize;
        let mut bytes = 0u64;
        accumulate_dir_stats(p, 0, &mut files, &mut dirs, &mut bytes);
        (files, dirs, bytes)
    } else {
        (1, 0, lmeta.len())
    };

    let (mode_octal, uid, gid) = extract_unix_ids_and_octal(&lmeta);

    let checksums = if compute_hashes && !is_symlink && lmeta.is_file() {
        Some(compute_file_checksums(p)?)
    } else {
        None
    };

    Ok(EntryProperties {
        entry,
        target_path,
        total_files,
        total_dirs,
        total_size,
        mode_octal,
        uid,
        gid,
        checksums,
    })
}

/// Applies Unix octal permissions (3- or 4-digit octal string such as `"755"`, `"0644"`, `"4755"`)
/// to `path`, optionally recursing into directories while skipping symlinks.
pub fn set_permissions(
    path: &str,
    mode_octal: &str,
    recursive: bool,
) -> Result<FileEntry, CoreError> {
    if path.trim().is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    let mode = parse_octal_mode(mode_octal)?;
    let p = Path::new(path);
    fs::symlink_metadata(p).map_err(|e| map_io_err(e, p))?;

    apply_permissions_recursive(p, mode, recursive, 0)?;
    entry_from_path(p)
}

/// Creates a Unix symbolic link at `link_path` pointing to `target_path` and returns
/// the symlink's `FileEntry`.
pub fn create_symlink(target_path: &str, link_path: &str) -> Result<FileEntry, CoreError> {
    if target_path.is_empty() {
        return Err(CoreError::InvalidInput(
            "Symlink target path cannot be empty".to_string(),
        ));
    }
    if link_path.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Symlink link path cannot be empty".to_string(),
        ));
    }

    let link = Path::new(link_path);
    if fs::symlink_metadata(link).is_ok() {
        return Err(CoreError::AlreadyExists(link_path.to_string()));
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target_path, link).map_err(|e| map_io_err(e, link))?;
        entry_from_path(link)
    }

    #[cfg(not(unix))]
    {
        let _ = target_path;
        Err(CoreError::Unsupported(
            "Symbolic links are only supported on Unix platforms".to_string(),
        ))
    }
}

/// Recursively searches `query.root_path` by filename (substring, glob, or regex),
/// UTF-8 file content, binary hex byte sequence, size bounds, and optionally inside
/// `.zip`/`.apk` archive entry names.
pub fn search_entries(query: &SearchQuery) -> Result<Vec<SearchHit>, CoreError> {
    if query.root_path.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Search root_path cannot be empty".to_string(),
        ));
    }

    let root = Path::new(&query.root_path);
    let root_meta = fs::metadata(root).map_err(|e| map_io_err(e, root))?;
    if !root_meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Search root is not a directory: {}",
            root.display()
        )));
    }

    let max_results = query
        .max_results
        .unwrap_or(DEFAULT_MAX_SEARCH_RESULTS)
        .min(MAX_SEARCH_RESULTS_CAP);
    if max_results == 0 {
        return Ok(Vec::new());
    }

    let name_matcher = match query.name_pattern.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(NameMatcher::compile(pat, query.use_regex)?),
        None => None,
    };

    let content_matcher = match query.content_query.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(ContentMatcher::compile(pat, query.use_regex)?),
        None => None,
    };

    let hex_needle = match query.hex_query.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => Some(parse_hex_query(raw)?),
        None => None,
    };

    let ctx = SearchContext {
        name_matcher,
        content_matcher,
        hex_needle,
        min_size: query.min_size,
        max_size: query.max_size,
        include_hidden: query.include_hidden,
        include_archives: query.include_archives,
        max_results,
    };

    let mut hits = Vec::new();
    walk_search(root, &ctx, 0, &mut hits);
    Ok(hits)
}

/// Computes a structured line-by-line text diff between `left_path` and `right_path`.
pub fn diff_text_files(left_path: &str, right_path: &str) -> Result<TextDiffResult, CoreError> {
    let left_text = read_utf8_text_file(Path::new(left_path))?;
    let right_text = read_utf8_text_file(Path::new(right_path))?;

    let diff = TextDiff::from_lines(&left_text, &right_text);
    let mut lines = Vec::new();
    let mut additions = 0usize;
    let mut deletions = 0usize;

    for change in diff.iter_all_changes() {
        let (kind, left_line, right_line) = match change.tag() {
            ChangeTag::Equal => (
                "equal",
                change.old_index().map(|i| i + 1),
                change.new_index().map(|i| i + 1),
            ),
            ChangeTag::Insert => {
                additions += 1;
                ("add", None, change.new_index().map(|i| i + 1))
            }
            ChangeTag::Delete => {
                deletions += 1;
                ("delete", change.old_index().map(|i| i + 1), None)
            }
        };

        let content = change
            .value()
            .trim_end_matches(['\r', '\n'])
            .to_string();

        lines.push(DiffLine {
            kind: kind.to_string(),
            left_line,
            right_line,
            content,
        });
    }

    let is_identical = additions == 0 && deletions == 0 && left_text == right_text;

    Ok(TextDiffResult {
        left_path: left_path.to_string(),
        right_path: right_path.to_string(),
        is_identical,
        additions,
        deletions,
        lines,
    })
}

/// Recursively compares `left_dir` and `right_dir`, reporting entries as
/// `"same"`, `"modified"`, `"left_only"`, or `"right_only"`.
pub fn diff_directories(left_dir: &str, right_dir: &str) -> Result<Vec<DirDiffItem>, CoreError> {
    let left_root = validate_existing_dir(left_dir)?;
    let right_root = validate_existing_dir(right_dir)?;

    let mut left_map = BTreeMap::new();
    let mut right_map = BTreeMap::new();
    collect_dir_snapshot(&left_root, &left_root, 0, &mut left_map)?;
    collect_dir_snapshot(&right_root, &right_root, 0, &mut right_map)?;

    let mut all_paths: BTreeSet<String> = BTreeSet::new();
    all_paths.extend(left_map.keys().cloned());
    all_paths.extend(right_map.keys().cloned());

    let mut items = Vec::with_capacity(all_paths.len());
    for rel in all_paths {
        match (left_map.get(&rel), right_map.get(&rel)) {
            (Some(l), None) => items.push(DirDiffItem {
                relative_path: rel,
                status: "left_only".to_string(),
                left_size: if l.is_dir { None } else { Some(l.size) },
                right_size: None,
                is_dir: l.is_dir,
            }),
            (None, Some(r)) => items.push(DirDiffItem {
                relative_path: rel,
                status: "right_only".to_string(),
                left_size: None,
                right_size: if r.is_dir { None } else { Some(r.size) },
                is_dir: r.is_dir,
            }),
            (Some(l), Some(r)) => {
                if l.is_dir && r.is_dir {
                    items.push(DirDiffItem {
                        relative_path: rel,
                        status: "same".to_string(),
                        left_size: None,
                        right_size: None,
                        is_dir: true,
                    });
                } else if l.is_dir != r.is_dir {
                    items.push(DirDiffItem {
                        relative_path: rel,
                        status: "modified".to_string(),
                        left_size: if l.is_dir { None } else { Some(l.size) },
                        right_size: if r.is_dir { None } else { Some(r.size) },
                        is_dir: false,
                    });
                } else if l.is_symlink || r.is_symlink {
                    let same = l.is_symlink
                        && r.is_symlink
                        && fs::read_link(&l.abs_path).ok() == fs::read_link(&r.abs_path).ok();
                    items.push(DirDiffItem {
                        relative_path: rel,
                        status: if same { "same" } else { "modified" }.to_string(),
                        left_size: Some(l.size),
                        right_size: Some(r.size),
                        is_dir: false,
                    });
                } else if !l.is_file || !r.is_file {
                    items.push(DirDiffItem {
                        relative_path: rel,
                        status: "modified".to_string(),
                        left_size: Some(l.size),
                        right_size: Some(r.size),
                        is_dir: false,
                    });
                } else {
                    let same = if l.size != r.size {
                        false
                    } else {
                        compute_sha256_bytes(&l.abs_path)? == compute_sha256_bytes(&r.abs_path)?
                    };
                    items.push(DirDiffItem {
                        relative_path: rel,
                        status: if same { "same" } else { "modified" }.to_string(),
                        left_size: Some(l.size),
                        right_size: Some(r.size),
                        is_dir: false,
                    });
                }
            }
            (None, None) => unreachable!(),
        }
    }

    Ok(items)
}

fn resolve_trusted_su_binary() -> PathBuf {
    for candidate in TRUSTED_SU_PATHS {
        let path = Path::new(candidate);
        if fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
            return path.to_path_buf();
        }
    }
    PathBuf::from("su")
}

fn spawn_bounded_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    max_bytes: usize,
) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    let _ = thread::spawn(move || {
        let mut captured = Vec::new();
        let mut truncated = false;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if captured.len() < max_bytes {
                        let keep = (max_bytes - captured.len()).min(n);
                        captured.extend_from_slice(&buf[..keep]);
                        if keep < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send((captured, truncated));
    });
    rx
}

fn format_bounded_output(bytes: Vec<u8>, truncated: bool) -> String {
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if truncated {
        if !text.ends_with('\n') && !text.is_empty() {
            text.push('\n');
        }
        text.push_str("[output truncated at 2 MiB limit]");
    }
    text
}

/// Executes a command via `su -c <cmd>` for Root mode operations.
pub fn run_root_helper(cmd: &str) -> Result<String, CoreError> {
    if cmd.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Root command cannot be empty".to_string(),
        ));
    }
    if cmd.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Root command cannot contain null bytes".to_string(),
        ));
    }
    if crate::vfs::get_privilege_mode() != "root" {
        return Err(CoreError::PermissionDenied(
            "Root helper requires privilege mode 'root'".to_string(),
        ));
    }

    let su_bin = resolve_trusted_su_binary();
    let mut child = Command::new(&su_bin)
        .arg("-c")
        .arg(cmd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| match err.kind() {
            ErrorKind::NotFound => CoreError::Unsupported(
                "Root helper 'su' is not available on this system".to_string(),
            ),
            ErrorKind::PermissionDenied => {
                CoreError::PermissionDenied(format!("Failed to invoke 'su': {err}"))
            }
            _ => CoreError::Io(err),
        })?;

    let stdout_rx = child
        .stdout
        .take()
        .map(|s| spawn_bounded_pipe_reader(s, ROOT_HELPER_MAX_OUTPUT_BYTES));
    let stderr_rx = child
        .stderr
        .take()
        .map(|s| spawn_bounded_pipe_reader(s, ROOT_HELPER_MAX_OUTPUT_BYTES));

    let deadline = Instant::now() + ROOT_HELPER_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CoreError::PermissionDenied(format!(
                        "su command timed out after {} seconds",
                        ROOT_HELPER_TIMEOUT.as_secs()
                    )));
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Io(err));
            }
        }
    };

    let collect_pipe = |rx_opt: Option<mpsc::Receiver<(Vec<u8>, bool)>>| -> (String, bool) {
        let Some(rx) = rx_opt else {
            return (String::new(), false);
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining.min(Duration::from_secs(2))) {
            Ok((bytes, truncated)) => (format_bounded_output(bytes, truncated), false),
            Err(_) => (String::new(), true),
        }
    };

    let (stdout, stdout_timed_out) = collect_pipe(stdout_rx);
    let (stderr, stderr_timed_out) = collect_pipe(stderr_rx);

    if stdout_timed_out || stderr_timed_out {
        return Err(CoreError::PermissionDenied(format!(
            "su command output stream timed out after {} seconds",
            ROOT_HELPER_TIMEOUT.as_secs()
        )));
    }

    if status.success() {
        Ok(stdout)
    } else {
        let stderr_trim = stderr.trim();
        let stdout_trim = stdout.trim();
        let detail = if !stderr_trim.is_empty() {
            stderr_trim
        } else {
            stdout_trim
        };
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".to_string());
        Err(CoreError::PermissionDenied(format!(
            "su command failed (exit {code}): {detail}"
        )))
    }
}

// ---------------------------------------------------------------------------
// Internal helpers — Batch Rename
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaseTransform {
    None,
    Lower,
    Upper,
    Title,
}

fn parse_case_transform(raw: Option<&str>) -> Result<CaseTransform, CoreError> {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("none") => Ok(CaseTransform::None),
        Some("lower") => Ok(CaseTransform::Lower),
        Some("upper") => Ok(CaseTransform::Upper),
        Some("title") => Ok(CaseTransform::Title),
        Some(other) => Err(CoreError::InvalidInput(format!(
            "Unsupported case_transform '{other}'; expected lower, upper, title, or none"
        ))),
    }
}

fn compute_renamed_name(
    original_name: &str,
    rule: &BatchRenameRule,
    compiled_regex: Option<&Regex>,
    case_mode: CaseTransform,
    counter: usize,
    date_str: &str,
) -> String {
    let mut candidate = if let Some(tpl) = rule.template.as_deref().filter(|s| !s.is_empty()) {
        apply_template(tpl, original_name, counter, date_str)
    } else {
        original_name.to_string()
    };

    if !rule.pattern.is_empty() {
        if let Some(re) = compiled_regex {
            candidate = re
                .replace_all(&candidate, rule.replacement.as_str())
                .into_owned();
        } else {
            candidate = candidate.replace(&rule.pattern, &rule.replacement);
        }
    }

    apply_case_transform(&candidate, case_mode)
}

fn split_stem_ext(file_name: &str) -> (&str, &str) {
    let p = Path::new(file_name);
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
    (stem, ext)
}

fn apply_template(template: &str, original_name: &str, counter: usize, date_str: &str) -> String {
    let (stem, ext) = split_stem_ext(original_name);
    let mut work = template.to_string();

    if ext.is_empty() {
        work = work.replace(".{ext}", "");
    }
    work = work.replace("{name}", stem);
    work = work.replace("{ext}", ext);
    work = work.replace("{date}", date_str);

    expand_num_placeholders(&work, counter)
}

fn expand_num_placeholders(input: &str, counter: usize) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    let mut rest = input;

    while let Some(start) = rest.find("{num") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end) = after.find('}') {
            let token = &after[..=end];
            if token == "{num}" {
                let _ = write!(out, "{counter}");
                rest = &after[end + 1..];
                continue;
            }
            if let Some(spec) = token
                .strip_prefix("{num:")
                .and_then(|s| s.strip_suffix('}'))
            {
                let zero_pad = spec.starts_with('0');
                let digits = spec.trim_start_matches('0');
                if !spec.is_empty() && spec.chars().all(|c| c.is_ascii_digit()) {
                    let width = spec
                        .parse::<usize>()
                        .unwrap_or(MAX_BATCH_RENAME_WIDTH)
                        .min(MAX_BATCH_RENAME_WIDTH);
                    if zero_pad || digits.is_empty() {
                        let _ = write!(out, "{counter:0width$}");
                    } else {
                        let _ = write!(out, "{counter:width$}");
                    }
                    rest = &after[end + 1..];
                    continue;
                }
            }
            out.push_str(token);
            rest = &after[end + 1..];
        } else {
            out.push_str(after);
            return out;
        }
    }

    out.push_str(rest);
    out
}

fn apply_case_transform(name: &str, mode: CaseTransform) -> String {
    match mode {
        CaseTransform::None => name.to_string(),
        CaseTransform::Lower => name.to_lowercase(),
        CaseTransform::Upper => name.to_uppercase(),
        CaseTransform::Title => {
            let (stem, ext) = split_stem_ext(name);
            let titled_stem = title_case_str(stem);
            if ext.is_empty() {
                titled_stem
            } else {
                format!("{titled_stem}.{ext}")
            }
        }
    }
}

fn title_case_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut start_of_word = true;
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            if start_of_word {
                for up in ch.to_uppercase() {
                    out.push(up);
                }
                start_of_word = false;
            } else {
                for lo in ch.to_lowercase() {
                    out.push(lo);
                }
            }
        } else {
            out.push(ch);
            start_of_word = true;
        }
    }
    out
}

fn current_utc_yyyymmdd() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}{m:02}{d:02}")
}

fn unique_temp_sibling(
    orig: &Path,
    pid: u32,
    idx: usize,
    is_real_dir: bool,
) -> Result<PathBuf, CoreError> {
    let parent = orig
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    for _ in 0u32..64 {
        let token = security::generate_random_token_hex(12);
        let candidate = parent.join(format!(".rs_batch_tmp_{pid}_{idx}_{token}"));
        let create_res = if is_real_dir {
            fs::create_dir(&candidate)
        } else {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
                .map(|_| ())
        };
        match create_res {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(map_io_err(e, &candidate)),
        }
    }
    Err(CoreError::AlreadyExists(format!(
        "Could not allocate temporary rename path in {}",
        parent.display()
    )))
}

fn normalize_path_strip_trailing(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    let trimmed = s.trim_end_matches('/');
    if trimmed.is_empty() && s.starts_with('/') {
        PathBuf::from("/")
    } else {
        PathBuf::from(trimmed)
    }
}

fn validate_entry_name(name: &str) -> Result<(), CoreError> {
    if name.is_empty() || name == "." || name == ".." {
        return Err(CoreError::InvalidInput(format!(
            "Invalid entry name: '{name}'"
        )));
    }
    if name.contains('/') || name.contains('\\') || security::contains_control_chars(name) {
        return Err(CoreError::InvalidInput(format!(
            "Entry name cannot contain path separators or control characters: '{name}'"
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Internal helpers — Properties, Checksums, Permissions
// ---------------------------------------------------------------------------

fn accumulate_dir_stats(
    dir: &Path,
    depth: usize,
    files: &mut usize,
    dirs: &mut usize,
    bytes: &mut u64,
) {
    if depth >= MAX_WALK_DEPTH {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    for item in read_dir.flatten() {
        let child = item.path();
        let Ok(meta) = fs::symlink_metadata(&child) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            *files += 1;
            *bytes += meta.len();
        } else if meta.is_dir() {
            *dirs += 1;
            accumulate_dir_stats(&child, depth + 1, files, dirs, bytes);
        } else {
            *files += 1;
            *bytes += meta.len();
        }
    }
}

fn extract_unix_ids_and_octal(meta: &Metadata) -> (String, Option<u32>, Option<u32>) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let mode = meta.permissions().mode() & 0o7777;
        (format!("{mode:04o}"), Some(meta.uid()), Some(meta.gid()))
    }
    #[cfg(not(unix))]
    {
        let mode = if meta.is_dir() {
            if meta.permissions().readonly() {
                "0555"
            } else {
                "0755"
            }
        } else if meta.permissions().readonly() {
            "0444"
        } else {
            "0644"
        };
        (mode.to_string(), None, None)
    }
}

fn compute_file_checksums(path: &Path) -> Result<FileChecksums, CoreError> {
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Refusing to hash non-regular file: {}",
            path.display()
        )));
    }
    let mut file = File::open(path).map_err(|e| map_io_err(e, path))?;
    if !file
        .metadata()
        .map_err(|e| map_io_err(e, path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Refusing to hash non-regular file: {}",
            path.display()
        )));
    }
    let mut buf = vec![0u8; HASH_BUFFER_SIZE];

    let mut crc = crc32fast::Hasher::new();
    let mut md5_hasher = md5::Md5::new();
    let mut sha1_hasher = sha1::Sha1::new();
    let mut sha256_hasher = sha2::Sha256::new();
    let mut total_size = 0u64;

    loop {
        let n = file.read(&mut buf).map_err(|e| map_io_err(e, path))?;
        if n == 0 {
            break;
        }
        let slice = &buf[..n];
        total_size += n as u64;
        crc.update(slice);
        md5_hasher.update(slice);
        sha1_hasher.update(slice);
        sha256_hasher.update(slice);
    }

    Ok(FileChecksums {
        path: path.to_string_lossy().into_owned(),
        size: total_size,
        crc32: format!("{:08x}", crc.finalize()),
        md5: bytes_to_lower_hex(&md5_hasher.finalize()),
        sha1: bytes_to_lower_hex(&sha1_hasher.finalize()),
        sha256: bytes_to_lower_hex(&sha256_hasher.finalize()),
    })
}

fn compute_sha256_bytes(path: &Path) -> Result<[u8; 32], CoreError> {
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Refusing to hash non-regular file: {}",
            path.display()
        )));
    }
    let mut file = File::open(path).map_err(|e| map_io_err(e, path))?;
    if !file
        .metadata()
        .map_err(|e| map_io_err(e, path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Refusing to hash non-regular file: {}",
            path.display()
        )));
    }
    let mut buf = vec![0u8; HASH_BUFFER_SIZE];
    let mut hasher = sha2::Sha256::new();
    loop {
        let n = file.read(&mut buf).map_err(|e| map_io_err(e, path))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().into())
}

fn bytes_to_lower_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn parse_octal_mode(raw: &str) -> Result<u32, CoreError> {
    let trimmed = raw.trim();
    if !(3..=4).contains(&trimmed.len()) || !trimmed.chars().all(|c| ('0'..='7').contains(&c)) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid octal permission mode '{raw}'; expected 3 or 4 octal digits (e.g. 755 or 0644)"
        )));
    }
    u32::from_str_radix(trimmed, 8)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid octal permission mode '{raw}': {e}")))
}

fn apply_permissions_recursive(
    path: &Path,
    mode: u32,
    recursive: bool,
    depth: usize,
) -> Result<(), CoreError> {
    if depth >= MAX_WALK_DEPTH {
        return Ok(());
    }
    let lmeta = fs::symlink_metadata(path).map_err(|e| map_io_err(e, path))?;
    if lmeta.file_type().is_symlink() {
        // Never dereference symlinks during chmod.
        return Ok(());
    }

    if lmeta.is_dir() && recursive {
        let dir_stays_accessible = (mode & 0o500) == 0o500;
        if dir_stays_accessible {
            apply_single_mode(path, mode)?;
        }

        let read_dir = fs::read_dir(path).map_err(|e| map_io_err(e, path))?;
        for item in read_dir {
            let entry = item.map_err(|e| map_io_err(e, path))?;
            apply_permissions_recursive(&entry.path(), mode, true, depth + 1)?;
        }

        if !dir_stays_accessible {
            apply_single_mode(path, mode)?;
        }
        return Ok(());
    }

    apply_single_mode(path, mode)
}

fn apply_single_mode(path: &Path, mode: u32) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|e| map_io_err(e, path))
    }
    #[cfg(not(unix))]
    {
        let mut perms = fs::metadata(path)
            .map_err(|e| map_io_err(e, path))?
            .permissions();
        perms.set_readonly((mode & 0o222) == 0);
        fs::set_permissions(path, perms).map_err(|e| map_io_err(e, path))
    }
}

// ---------------------------------------------------------------------------
// Internal helpers — Search
// ---------------------------------------------------------------------------

enum NameMatcher {
    Regex(Regex),
    Glob(Vec<char>),
    Substring(String),
}

impl NameMatcher {
    fn compile(pattern: &str, use_regex: bool) -> Result<Self, CoreError> {
        if use_regex {
            let re = Regex::new(pattern)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid name regex: {e}")))?;
            Ok(Self::Regex(re))
        } else if pattern.contains('*') || pattern.contains('?') {
            Ok(Self::Glob(pattern.to_lowercase().chars().collect()))
        } else {
            Ok(Self::Substring(pattern.to_lowercase()))
        }
    }

    fn is_match(&self, name: &str) -> bool {
        match self {
            Self::Regex(re) => re.is_match(name),
            Self::Glob(pat) => {
                let text: Vec<char> = name.to_lowercase().chars().collect();
                glob_match_chars(pat, &text)
            }
            Self::Substring(sub) => name.to_lowercase().contains(sub),
        }
    }
}

fn glob_match_chars(pattern: &[char], text: &[char]) -> bool {
    let (mut p, mut t) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0usize;

    while t < text.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star_idx = Some(p);
            match_idx = t;
            p += 1;
        } else if let Some(star) = star_idx {
            p = star + 1;
            match_idx += 1;
            t = match_idx;
        } else {
            return false;
        }
    }

    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }

    p == pattern.len()
}

enum ContentMatcher {
    Regex(Regex),
    Substring(String),
}

impl ContentMatcher {
    fn compile(pattern: &str, use_regex: bool) -> Result<Self, CoreError> {
        if use_regex {
            let re = Regex::new(pattern)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid content regex: {e}")))?;
            Ok(Self::Regex(re))
        } else {
            Ok(Self::Substring(pattern.to_lowercase()))
        }
    }

    fn is_match(&self, line: &str) -> bool {
        match self {
            Self::Regex(re) => re.is_match(line),
            Self::Substring(sub) => line.to_lowercase().contains(sub),
        }
    }
}

struct SearchContext {
    name_matcher: Option<NameMatcher>,
    content_matcher: Option<ContentMatcher>,
    hex_needle: Option<Vec<u8>>,
    min_size: Option<u64>,
    max_size: Option<u64>,
    include_hidden: bool,
    include_archives: bool,
    max_results: usize,
}

fn parse_hex_query(raw: &str) -> Result<Vec<u8>, CoreError> {
    let mut compact = String::new();
    for token in raw.split_whitespace() {
        let stripped = token
            .strip_prefix("0x")
            .or_else(|| token.strip_prefix("0X"))
            .unwrap_or(token);
        compact.push_str(stripped);
    }

    if compact.is_empty() || !compact.len().is_multiple_of(2) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid hex query '{raw}': must contain an even number of hex digits"
        )));
    }

    let mut bytes = Vec::with_capacity(compact.len() / 2);
    let raw_bytes = compact.as_bytes();
    for pair in raw_bytes.as_chunks::<2>().0 {
        let hex_pair = std::str::from_utf8(pair)
            .map_err(|_| CoreError::InvalidInput(format!("Invalid hex query '{raw}'")))?;
        let byte = u8::from_str_radix(hex_pair, 16)
            .map_err(|_| CoreError::InvalidInput(format!("Invalid hex byte '{hex_pair}'")))?;
        bytes.push(byte);
    }
    Ok(bytes)
}

fn walk_search(dir: &Path, ctx: &SearchContext, depth: usize, hits: &mut Vec<SearchHit>) {
    if hits.len() >= ctx.max_results || depth >= MAX_WALK_DEPTH {
        return;
    }

    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };

    let mut children: Vec<(String, PathBuf)> = read_dir
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    children.sort_by(|a, b| a.0.cmp(&b.0));

    let requires_file_body_or_size = ctx.content_matcher.is_some()
        || ctx.hex_needle.is_some()
        || ctx.min_size.is_some()
        || ctx.max_size.is_some();

    for (name, child_path) in children {
        if hits.len() >= ctx.max_results {
            return;
        }
        if !ctx.include_hidden && name.starts_with('.') {
            continue;
        }

        let Ok(lmeta) = fs::symlink_metadata(&child_path) else {
            continue;
        };
        let is_symlink = lmeta.file_type().is_symlink();
        let is_real_dir = lmeta.is_dir() && !is_symlink;
        let is_real_file = lmeta.is_file() && !is_symlink;

        let name_ok = ctx
            .name_matcher
            .as_ref()
            .is_none_or(|m| m.is_match(&name));

        if is_real_dir {
            if !requires_file_body_or_size && name_ok {
                if let Ok(entry) = entry_from_path(&child_path) {
                    hits.push(SearchHit {
                        entry,
                        matched_line: None,
                        snippet: None,
                    });
                }
            }
            walk_search(&child_path, ctx, depth + 1, hits);
            continue;
        }

        if name_ok && size_matches(lmeta.len(), ctx.min_size, ctx.max_size) {
            let mut matched_line: Option<usize> = None;
            let mut snippet: Option<String> = None;
            let mut body_ok = true;

            if let Some(cm) = &ctx.content_matcher {
                if is_real_file && lmeta.len() <= MAX_CONTENT_SEARCH_FILE_BYTES {
                    if let Some((line_no, line_snip)) = search_file_content(&child_path, cm) {
                        matched_line = Some(line_no);
                        snippet = Some(line_snip);
                    } else {
                        body_ok = false;
                    }
                } else {
                    body_ok = false;
                }
            }

            if body_ok {
                if let Some(needle) = &ctx.hex_needle {
                    if is_real_file && lmeta.len() <= MAX_HEX_SEARCH_FILE_BYTES {
                        if let Some(hex_snip) = search_file_hex(&child_path, needle) {
                            if snippet.is_none() {
                                snippet = Some(hex_snip);
                            }
                        } else {
                            body_ok = false;
                        }
                    } else {
                        body_ok = false;
                    }
                }
            }

            if body_ok {
                if let Ok(entry) = entry_from_path(&child_path) {
                    hits.push(SearchHit {
                        entry,
                        matched_line,
                        snippet,
                    });
                }
            }
        }

        if ctx.include_archives && is_real_file && is_zip_or_apk_path(&child_path) {
            search_zip_archive_entries(&child_path, ctx, hits);
        }
    }
}

fn size_matches(size: u64, min_size: Option<u64>, max_size: Option<u64>) -> bool {
    if let Some(min) = min_size {
        if size < min {
            return false;
        }
    }
    if let Some(max) = max_size {
        if size > max {
            return false;
        }
    }
    true
}

fn is_zip_or_apk_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip") || ext.eq_ignore_ascii_case("apk"))
}

fn search_file_content(path: &Path, matcher: &ContentMatcher) -> Option<(usize, String)> {
    let file = File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut reader = BufReader::new(file.take(MAX_CONTENT_SEARCH_FILE_BYTES));
    let mut raw_line = Vec::new();
    let mut line_no = 0usize;

    loop {
        raw_line.clear();
        let n = (&mut reader)
            .take(MAX_SEARCH_LINE_BYTES as u64)
            .read_until(b'\n', &mut raw_line)
            .ok()?;
        if n == 0 {
            break;
        }
        line_no += 1;

        if line_no == 1 && raw_line.contains(&0) {
            return None;
        }

        let Ok(line_str) = std::str::from_utf8(&raw_line) else {
            return None;
        };

        let clean = line_str.trim_end_matches(['\r', '\n']);
        if matcher.is_match(clean) {
            return Some((line_no, truncate_chars(clean.trim(), MAX_SNIPPET_CHARS)));
        }
    }

    None
}

fn search_file_hex(path: &Path, needle: &[u8]) -> Option<String> {
    if needle.is_empty() {
        return None;
    }

    let file = File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut limited = file.take(MAX_HEX_SEARCH_FILE_BYTES);
    let chunk_size = HASH_BUFFER_SIZE.max(needle.len().saturating_mul(2));
    let overlap = needle.len().saturating_sub(1);
    let mut read_buf = vec![0u8; chunk_size];
    let mut window = Vec::with_capacity(chunk_size.saturating_add(overlap));
    let mut window_start_offset: u64 = 0;

    loop {
        let n = limited.read(&mut read_buf).ok()?;
        if n == 0 {
            break;
        }

        window.extend_from_slice(&read_buf[..n]);
        if let Some(pos) = find_subslice(&window, needle) {
            let match_offset = window_start_offset + pos as u64;
            let end = (pos + needle.len().max(16)).min(window.len());
            let preview = format_spaced_hex(&window[pos..end]);
            return Some(format!("0x{match_offset:08x}: {preview}"));
        }

        if window.len() > overlap {
            let drain_len = window.len() - overlap;
            window.drain(..drain_len);
            window_start_offset += drain_len as u64;
        }
    }

    None
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn format_spaced_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 3);
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn search_zip_archive_entries(archive_path: &Path, ctx: &SearchContext, hits: &mut Vec<SearchHit>) {
    if hits.len() >= ctx.max_results {
        return;
    }
    // Archive inspection focuses on entry names (skip if body content/hex search is requested).
    if ctx.content_matcher.is_some() || ctx.hex_needle.is_some() {
        return;
    }

    let Ok(file) = File::open(archive_path) else {
        return;
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        return;
    };

    let archive_path_str = archive_path.to_string_lossy();
    let archive_modified = fs::metadata(archive_path)
        .map(|m| extract_modified_unix(&m))
        .unwrap_or(0);

    for i in 0..archive.len().min(MAX_ARCHIVE_SEARCH_ENTRIES) {
        if hits.len() >= ctx.max_results {
            break;
        }
        let Ok(zip_entry) = archive.by_index_raw(i) else {
            continue;
        };

        let Ok(raw_inner) = zip_entry.name() else {
            continue;
        };
        let trimmed = raw_inner.trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }

        let is_dir = zip_entry.is_dir();
        if is_dir && (ctx.min_size.is_some() || ctx.max_size.is_some()) {
            continue;
        }

        let base_name = trimmed.rsplit('/').next().unwrap_or(trimmed);
        if !ctx.include_hidden && trimmed.split('/').any(|seg| seg.starts_with('.')) {
            continue;
        }

        if let Some(nm) = &ctx.name_matcher {
            if !nm.is_match(base_name) && !nm.is_match(trimmed) {
                continue;
            }
        }

        let size = if is_dir { 0 } else { zip_entry.size() };
        if !is_dir && !size_matches(size, ctx.min_size, ctx.max_size) {
            continue;
        }

        let extension = if is_dir {
            None
        } else {
            Path::new(base_name)
                .extension()
                .map(|e| e.to_string_lossy().into_owned())
        };

        let virtual_path = format!("{archive_path_str}!/{trimmed}");
        hits.push(SearchHit {
            entry: FileEntry {
                name: base_name.to_string(),
                path: virtual_path,
                is_dir,
                is_symlink: false,
                size,
                modified_unix: archive_modified,
                permissions: if is_dir {
                    "drwxr-xr-x".to_string()
                } else {
                    "-rw-r--r--".to_string()
                },
                readonly: true,
                extension,
            },
            matched_line: None,
            snippet: Some(format!("archive: {trimmed}")),
        });
    }
}

// ---------------------------------------------------------------------------
// Internal helpers — Diff
// ---------------------------------------------------------------------------

fn read_utf8_text_file(path: &Path) -> Result<String, CoreError> {
    if path.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    if path.to_string_lossy().contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }
    let meta = fs::metadata(path).map_err(|e| map_io_err(e, path))?;
    if meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot diff directory as text file: {}",
            path.display()
        )));
    }
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Cannot diff non-regular file as text file: {}",
            path.display()
        )));
    }
    if meta.len() > MAX_DIFF_TEXT_FILE_BYTES as u64 {
        return Err(CoreError::FileTooLarge {
            size: meta.len(),
            limit: MAX_DIFF_TEXT_FILE_BYTES,
        });
    }
    let file = File::open(path).map_err(|e| map_io_err(e, path))?;
    if !file
        .metadata()
        .map_err(|e| map_io_err(e, path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Cannot diff non-regular file as text file: {}",
            path.display()
        )));
    }
    let bytes = security::read_limited(file, MAX_DIFF_TEXT_FILE_BYTES)?;
    if bytes.contains(&0) {
        return Err(CoreError::BinaryFile(path.to_string_lossy().into_owned()));
    }
    String::from_utf8(bytes)
        .map_err(|_| CoreError::BinaryFile(path.to_string_lossy().into_owned()))
}

fn validate_existing_dir(raw: &str) -> Result<PathBuf, CoreError> {
    if raw.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Directory path cannot be empty".to_string(),
        ));
    }
    let p = PathBuf::from(raw);
    let meta = fs::metadata(&p).map_err(|e| map_io_err(e, &p))?;
    if !meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Path is not a directory: {}",
            p.display()
        )));
    }
    Ok(p)
}

struct DirSnapshotEntry {
    abs_path: PathBuf,
    is_dir: bool,
    is_symlink: bool,
    is_file: bool,
    size: u64,
}

fn collect_dir_snapshot(
    root: &Path,
    current: &Path,
    depth: usize,
    out: &mut BTreeMap<String, DirSnapshotEntry>,
) -> Result<(), CoreError> {
    if depth >= MAX_WALK_DEPTH {
        return Ok(());
    }
    let read_dir = fs::read_dir(current).map_err(|e| map_io_err(e, current))?;
    for item in read_dir {
        let entry = item.map_err(|e| map_io_err(e, current))?;
        let child_path = entry.path();
        let lmeta = fs::symlink_metadata(&child_path).map_err(|e| map_io_err(e, &child_path))?;
        let is_symlink = lmeta.file_type().is_symlink();
        let is_dir = lmeta.is_dir() && !is_symlink;
        let is_file = lmeta.is_file() && !is_symlink;

        let rel_path = child_path
            .strip_prefix(root)
            .unwrap_or(&child_path)
            .to_string_lossy()
            .replace('\\', "/");

        out.insert(
            rel_path,
            DirSnapshotEntry {
                abs_path: child_path.clone(),
                is_dir,
                is_symlink,
                is_file,
                size: if is_dir { 0 } else { lmeta.len() },
            },
        );

        if is_dir {
            collect_dir_snapshot(root, &child_path, depth + 1, out)?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Internal helpers — FileEntry & Error Mapping (standalone-compatible)
// ---------------------------------------------------------------------------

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
