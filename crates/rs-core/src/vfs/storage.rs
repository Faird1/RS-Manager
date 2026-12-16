use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::error::{map_io_err, CoreError};
use crate::models::{BookmarkPath, StorageAnalysis, StorageItem};

const DEFAULT_TOP_N_FILES: usize = 20;

static BOOKMARKS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn bookmarks_lock() -> &'static Mutex<()> {
    BOOKMARKS_LOCK.get_or_init(|| Mutex::new(()))
}

fn validate_existing_dir(path: &str) -> Result<PathBuf, CoreError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    let dir_path = PathBuf::from(trimmed);
    let meta = fs::metadata(&dir_path).map_err(|e| map_io_err(e, &dir_path))?;
    if !meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Not a directory: {}",
            dir_path.display()
        )));
    }
    Ok(dir_path)
}

fn calc_percent(part: u64, total: u64) -> f32 {
    if total == 0 {
        0.0
    } else {
        ((part as f64 / total as f64) * 100.0) as f32
    }
}

struct WalkStats {
    size: u64,
    file_count: usize,
    dir_count: usize,
    is_empty: bool,
}

fn walk_dir_stats(
    dir: &Path,
    all_files: &mut Vec<(String, String, u64)>,
    empty_dirs: &mut Vec<String>,
) -> WalkStats {
    let Ok(read_dir) = fs::read_dir(dir) else {
        // Unreadable directories are skipped gracefully and never treated as empty.
        return WalkStats {
            size: 0,
            file_count: 0,
            dir_count: 0,
            is_empty: false,
        };
    };

    let mut entries: Vec<PathBuf> = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else {
            return WalkStats {
                size: 0,
                file_count: 0,
                dir_count: 0,
                is_empty: false,
            };
        };
        entries.push(entry.path());
    }
    entries.sort();

    let mut size: u64 = 0;
    let mut file_count: usize = 0;
    let mut dir_count: usize = 0;
    let mut all_children_empty = true;

    for child_path in entries {
        let Ok(lmeta) = fs::symlink_metadata(&child_path) else {
            all_children_empty = false;
            continue;
        };

        if lmeta.file_type().is_symlink() {
            all_children_empty = false;
            let len = lmeta.len();
            size = size.saturating_add(len);
            file_count = file_count.saturating_add(1);
            continue;
        }

        if lmeta.is_dir() {
            dir_count = dir_count.saturating_add(1);
            let sub = walk_dir_stats(&child_path, all_files, empty_dirs);
            size = size.saturating_add(sub.size);
            file_count = file_count.saturating_add(sub.file_count);
            dir_count = dir_count.saturating_add(sub.dir_count);
            if sub.is_empty {
                empty_dirs.push(child_path.to_string_lossy().into_owned());
            } else {
                all_children_empty = false;
            }
            continue;
        }

        // Regular file (or special file)
        all_children_empty = false;
        let len = lmeta.len();
        size = size.saturating_add(len);
        file_count = file_count.saturating_add(1);

        let name = child_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| child_path.to_string_lossy().into_owned());
        all_files.push((name, child_path.to_string_lossy().into_owned(), len));
    }

    WalkStats {
        size,
        file_count,
        dir_count,
        is_empty: all_children_empty,
    }
}

/// Recursively analyzes storage usage under `path`, returning immediate children sorted by
/// descending size with percentages, the top `top_n` largest files, and all empty directories.
pub fn analyze_storage(path: &str, top_n: Option<usize>) -> Result<StorageAnalysis, CoreError> {
    let root = validate_existing_dir(path)?;
    let read_dir = fs::read_dir(&root).map_err(|e| map_io_err(e, &root))?;

    let mut immediate_paths: Vec<PathBuf> = Vec::new();
    for item in read_dir {
        let entry = item.map_err(|e| map_io_err(e, &root))?;
        immediate_paths.push(entry.path());
    }
    immediate_paths.sort();

    let mut total_size: u64 = 0;
    let mut total_files: usize = 0;
    let mut total_dirs: usize = 0;
    let mut empty_dirs: Vec<String> = Vec::new();
    let mut all_files: Vec<(String, String, u64)> = Vec::new();
    let mut children: Vec<StorageItem> = Vec::with_capacity(immediate_paths.len());

    for child_path in immediate_paths {
        let lmeta = match fs::symlink_metadata(&child_path) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(_) => continue,
        };
        let name = child_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| child_path.to_string_lossy().into_owned());
        let child_str = child_path.to_string_lossy().into_owned();

        if lmeta.file_type().is_symlink() {
            let len = lmeta.len();
            total_size = total_size.saturating_add(len);
            total_files = total_files.saturating_add(1);
            children.push(StorageItem {
                name,
                path: child_str,
                is_dir: false,
                size: len,
                file_count: 1,
                percent: 0.0,
            });
            continue;
        }

        if lmeta.is_dir() {
            total_dirs = total_dirs.saturating_add(1);
            let sub = walk_dir_stats(&child_path, &mut all_files, &mut empty_dirs);
            total_size = total_size.saturating_add(sub.size);
            total_files = total_files.saturating_add(sub.file_count);
            total_dirs = total_dirs.saturating_add(sub.dir_count);
            if sub.is_empty {
                empty_dirs.push(child_str.clone());
            }
            children.push(StorageItem {
                name,
                path: child_str,
                is_dir: true,
                size: sub.size,
                file_count: sub.file_count,
                percent: 0.0,
            });
        } else {
            let len = lmeta.len();
            total_size = total_size.saturating_add(len);
            total_files = total_files.saturating_add(1);
            all_files.push((name.clone(), child_str.clone(), len));
            children.push(StorageItem {
                name,
                path: child_str,
                is_dir: false,
                size: len,
                file_count: 1,
                percent: 0.0,
            });
        }
    }

    for item in &mut children {
        item.percent = calc_percent(item.size, total_size);
    }
    children.sort_by(|a, b| {
        b.size
            .cmp(&a.size)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    all_files.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.1.cmp(&b.1)));
    let limit = top_n.unwrap_or(DEFAULT_TOP_N_FILES);
    let largest_files: Vec<StorageItem> = all_files
        .into_iter()
        .take(limit)
        .map(|(name, file_path, size)| StorageItem {
            name,
            path: file_path,
            is_dir: false,
            size,
            file_count: 1,
            percent: calc_percent(size, total_size),
        })
        .collect();

    Ok(StorageAnalysis {
        root_path: root.to_string_lossy().into_owned(),
        total_size,
        total_files,
        total_dirs,
        empty_dirs,
        children,
        largest_files,
    })
}

fn walk_clean_empty_dirs(
    dir: &Path,
    is_root: bool,
    dry_run: bool,
    cleaned: &mut Vec<String>,
) -> bool {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return false;
    };

    let mut entries: Vec<PathBuf> = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else {
            return false;
        };
        entries.push(entry.path());
    }
    entries.sort();

    let mut all_children_empty = true;
    for child in entries {
        let Ok(lmeta) = fs::symlink_metadata(&child) else {
            all_children_empty = false;
            continue;
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_dir() {
            all_children_empty = false;
            continue;
        }
        let child_cleaned = walk_clean_empty_dirs(&child, false, dry_run, cleaned);
        if !child_cleaned {
            all_children_empty = false;
        }
    }

    if all_children_empty && !is_root {
        if dry_run {
            cleaned.push(dir.to_string_lossy().into_owned());
            return true;
        }
        if fs::remove_dir(dir).is_ok() {
            cleaned.push(dir.to_string_lossy().into_owned());
            return true;
        }
        return false;
    }

    false
}

/// Finds bottom-up empty directories strictly under `path`.
/// When `dry_run` is `false`, removes each empty leaf directory recursively bottom-up.
/// Returns the list of found (or removed) directory paths.
pub fn clean_empty_dirs(path: &str, dry_run: bool) -> Result<Vec<String>, CoreError> {
    let root = validate_existing_dir(path)?;
    // Ensure root itself is readable before walking.
    let _ = fs::read_dir(&root).map_err(|e| map_io_err(e, &root))?;

    let mut cleaned = Vec::new();
    walk_clean_empty_dirs(&root, true, dry_run, &mut cleaned);
    Ok(cleaned)
}

// ============================================================================
// Custom User Bookmarks Persistence
// ============================================================================

fn bookmarks_file_path() -> PathBuf {
    if let Ok(dir) = std::env::var("RS_MANAGER_DATA_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("bookmarks.json");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".config")
                .join("rs-manager")
                .join("bookmarks.json");
        }
    }
    PathBuf::from("/tmp/rs-manager-bookmarks.json")
}

fn read_bookmarks_unlocked() -> Result<Vec<BookmarkPath>, CoreError> {
    let path = bookmarks_file_path();
    match fs::read_to_string(&path) {
        Ok(raw) => {
            if raw.trim().is_empty() {
                return Ok(Vec::new());
            }
            serde_json::from_str::<Vec<BookmarkPath>>(&raw).map_err(|err| {
                CoreError::InvalidInput(format!(
                    "Failed to parse bookmarks file {}: {err}",
                    path.display()
                ))
            })
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(map_io_err(err, &path)),
    }
}

fn write_bookmarks_unlocked(bookmarks: &[BookmarkPath]) -> Result<(), CoreError> {
    let path = bookmarks_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| map_io_err(err, parent))?;
    }
    let json = serde_json::to_string_pretty(bookmarks)
        .map_err(|err| CoreError::InvalidInput(format!("Failed to serialize bookmarks: {err}")))?;
    fs::write(&path, json).map_err(|err| map_io_err(err, &path))
}

fn normalize_bookmark_path(path: &str) -> Result<String, CoreError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Bookmark path cannot be empty".to_string(),
        ));
    }
    if trimmed.len() > 1 && trimmed.ends_with('/') {
        let without_trailing = trimmed.trim_end_matches('/');
        if without_trailing.is_empty() {
            Ok("/".to_string())
        } else {
            Ok(without_trailing.to_string())
        }
    } else {
        Ok(trimmed.to_string())
    }
}

pub fn list_user_bookmarks() -> Result<Vec<BookmarkPath>, CoreError> {
    let _guard = bookmarks_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_bookmarks_unlocked()
}

pub fn add_user_bookmark(label: &str, path: &str) -> Result<Vec<BookmarkPath>, CoreError> {
    let normalized_path = normalize_bookmark_path(path)?;
    let trimmed_label = label.trim();
    let final_label = if trimmed_label.is_empty() {
        Path::new(&normalized_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| normalized_path.clone())
    } else {
        trimmed_label.to_string()
    };

    let _guard = bookmarks_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut bookmarks = read_bookmarks_unlocked()?;

    if let Some(existing) = bookmarks.iter_mut().find(|b| b.path == normalized_path) {
        existing.label = final_label;
    } else {
        bookmarks.push(BookmarkPath {
            label: final_label,
            path: normalized_path,
        });
    }

    write_bookmarks_unlocked(&bookmarks)?;
    Ok(bookmarks)
}

pub fn remove_user_bookmark(path: &str) -> Result<Vec<BookmarkPath>, CoreError> {
    let normalized_path = normalize_bookmark_path(path)?;

    let _guard = bookmarks_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut bookmarks = read_bookmarks_unlocked()?;
    bookmarks.retain(|b| b.path != normalized_path && b.path != path.trim());
    write_bookmarks_unlocked(&bookmarks)?;
    Ok(bookmarks)
}
