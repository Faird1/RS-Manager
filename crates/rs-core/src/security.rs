use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use der::zeroize::{Zeroize, Zeroizing};
use rand::RngCore;

use crate::error::{map_io_err, CoreError};

const INITIAL_READ_CAPACITY_CAP: usize = 64 * 1024;
const TEMP_FILE_CREATE_ATTEMPTS: usize = 16;

static APP_DATA_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Stores a process-wide private application data directory override.
///
/// Native hosts (such as Tauri) should call this once during setup instead of
/// mutating process environment variables at runtime.
pub fn set_app_data_dir(dir: PathBuf) {
    let mut slot = APP_DATA_DIR
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let is_blank = dir.as_os_str().is_empty()
        || dir.to_str().is_some_and(|text| text.trim().is_empty());
    if is_blank {
        *slot = None;
    } else {
        *slot = Some(dir);
    }
}

/// Clears any process-wide private application data directory override.
pub fn clear_app_data_dir() {
    let mut slot = APP_DATA_DIR
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = None;
}

/// Returns the currently configured in-process application data directory override, if any.
pub fn get_app_data_dir() -> Option<PathBuf> {
    let slot = APP_DATA_DIR
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    slot.clone()
}

fn validate_no_nul_os_str(raw: &OsStr, field: &str) -> Result<(), CoreError> {
    #[cfg(unix)]
    let has_nul = {
        use std::os::unix::ffi::OsStrExt;
        raw.as_bytes().contains(&0)
    };
    #[cfg(not(unix))]
    let has_nul = raw.to_string_lossy().contains('\0');

    if has_nul {
        return Err(CoreError::InvalidInput(format!(
            "{field} cannot contain null bytes"
        )));
    }
    Ok(())
}

fn normalize_env_path(var_name: &str) -> Result<Option<PathBuf>, CoreError> {
    let Some(val) = std::env::var_os(var_name) else {
        return Ok(None);
    };
    validate_no_nul_os_str(&val, var_name)?;
    if let Some(s) = val.to_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        return Ok(Some(PathBuf::from(trimmed)));
    }
    if val.is_empty() {
        Ok(None)
    } else {
        Ok(Some(PathBuf::from(val)))
    }
}

fn normalize_path_for_lstat(path: &Path) -> PathBuf {
    let normalized: PathBuf = path.components().collect();
    if normalized.as_os_str().is_empty() {
        path.to_path_buf()
    } else {
        normalized
    }
}

fn resolve_raw_private_data_dir() -> Result<PathBuf, CoreError> {
    if let Some(env_dir) = normalize_env_path("RS_MANAGER_DATA_DIR")? {
        return Ok(env_dir);
    }

    if let Some(app_dir) = get_app_data_dir() {
        validate_no_nul_os_str(app_dir.as_os_str(), "app_data_dir")?;
        if let Some(s) = app_dir.to_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed));
            }
        } else if !app_dir.as_os_str().is_empty() {
            return Ok(app_dir);
        }
    }

    if let Some(home) = normalize_env_path("HOME")? {
        return Ok(home.join(".config").join("rs-manager"));
    }

    #[cfg(windows)]
    if let Some(profile) = normalize_env_path("USERPROFILE")? {
        return Ok(profile.join(".config").join("rs-manager"));
    }

    Err(CoreError::PermissionDenied(
        "Private application data directory is not configured: set RS_MANAGER_DATA_DIR, call set_app_data_dir, or set HOME".to_string(),
    ))
}

/// Resolves the private application data directory in priority order:
/// 1. `RS_MANAGER_DATA_DIR` environment variable (non-empty)
/// 2. In-process override configured via [`set_app_data_dir`]
/// 3. `$HOME/.config/rs-manager` (or `%USERPROFILE%\.config\rs-manager` on Windows)
///
/// Fails closed with [`CoreError::PermissionDenied`] when none of the above is set
/// or when the resolved directory path itself is a symbolic link; never falls back to shared `/tmp`.
pub fn resolve_private_data_dir() -> Result<PathBuf, CoreError> {
    let dir = normalize_path_for_lstat(&resolve_raw_private_data_dir()?);
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(
                    "Private application data directory cannot be a symbolic link".to_string(),
                ));
            }
            if !meta.is_dir() {
                return Err(CoreError::InvalidInput(
                    "Private application data directory path is not a directory".to_string(),
                ));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(map_io_err(err, &dir)),
    }
    Ok(dir)
}

/// Rejects an existing symlink at `path` (ignores `NotFound`).
pub fn reject_symlink(path: &Path) -> Result<(), CoreError> {
    let target = normalize_path_for_lstat(path);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to access symlink: {}",
                    target.display()
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(map_io_err(err, &target)),
    }
}

/// Creates `dir` recursively (if absent), rejects symlinks and non-directories,
/// and enforces Unix `0o700` permissions on `dir`.
pub fn ensure_private_dir(dir: &Path) -> Result<(), CoreError> {
    if dir.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput(
            "Private directory path cannot be empty".to_string(),
        ));
    }
    validate_no_nul_os_str(dir.as_os_str(), "private directory path")?;

    let target = normalize_path_for_lstat(dir);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to use symlink as private directory: {}",
                    target.display()
                )));
            }
            if !meta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Private directory path is not a directory: {}",
                    target.display()
                )));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&target)
                    .map_err(|e| map_io_err(e, &target))?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(&target).map_err(|e| map_io_err(e, &target))?;
            }
        }
        Err(err) => return Err(map_io_err(err, &target)),
    }

    let post_meta = fs::symlink_metadata(&target).map_err(|e| map_io_err(e, &target))?;
    if post_meta.file_type().is_symlink() {
        return Err(CoreError::PermissionDenied(format!(
            "Refusing to use symlink as private directory: {}",
            target.display()
        )));
    }
    if !post_meta.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Private directory path is not a directory: {}",
            target.display()
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o700))
            .map_err(|e| map_io_err(e, &target))?;
    }

    Ok(())
}

struct AtomicTempFileGuard {
    path: Option<PathBuf>,
}

impl AtomicTempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for AtomicTempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

fn check_private_write_target(path: &Path) -> Result<(), CoreError> {
    let target = normalize_path_for_lstat(path);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to overwrite symlink: {}",
                    target.display()
                )));
            }
            if meta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Target path is a directory: {}",
                    target.display()
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(map_io_err(err, &target)),
    }
}

/// Atomically writes `bytes` to `path` with strict private permissions:
/// - Ensures parent directory exists with mode `0o700` (Unix)
/// - Rejects symlinks and directories at `path`
/// - Creates an exclusive (`O_CREAT | O_EXCL`) sibling temp file born with mode `0o600` (Unix)
///   and a CSPRNG suffix, writes/flushes/syncs, then atomically renames into place.
pub fn write_private_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    validate_no_nul_os_str(path.as_os_str(), "private file path")?;
    let target = normalize_path_for_lstat(path);

    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput(format!(
                "Private file path has no parent directory: {}",
                target.display()
            ))
        })?;
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput(format!(
                "Private file path has invalid file name: {}",
                target.display()
            ))
        })?;

    ensure_private_dir(parent)?;
    check_private_write_target(&target)?;

    let mut created: Option<(File, PathBuf)> = None;
    for _ in 0..TEMP_FILE_CREATE_ATTEMPTS {
        let suffix = generate_random_token_hex(12);
        let candidate = parent.join(format!(".{file_name}.tmp.{suffix}"));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&candidate) {
            Ok(file) => {
                created = Some((file, candidate));
                break;
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(map_io_err(err, &candidate)),
        }
    }

    let (mut file, tmp_path) = created.ok_or_else(|| {
        CoreError::Io(std::io::Error::new(
            ErrorKind::AlreadyExists,
            "Failed to allocate unique temporary file for atomic write",
        ))
    })?;
    let mut guard = AtomicTempFileGuard::new(tmp_path.clone());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| map_io_err(e, &tmp_path))?;
    }

    file.write_all(bytes)
        .map_err(|e| map_io_err(e, &tmp_path))?;
    file.flush().map_err(|e| map_io_err(e, &tmp_path))?;
    file.sync_all().map_err(|e| map_io_err(e, &tmp_path))?;
    drop(file);

    check_private_write_target(&target)?;
    fs::rename(&tmp_path, &target).map_err(|e| map_io_err(e, &target))?;
    guard.disarm();
    Ok(())
}

/// Generates a lowercase hexadecimal CSPRNG token containing `byte_len` random bytes
/// (`2 * byte_len` hex characters) sourced from [`rand::rngs::OsRng`].
pub fn generate_random_token_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let mut out = String::with_capacity(byte_len.saturating_mul(2));
    for &b in &bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    bytes.zeroize();
    out
}

/// Compares two byte slices without short-circuiting on byte mismatches.
#[inline(never)]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff: usize = std::hint::black_box(a.len() ^ b.len());
    let mut byte_diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        byte_diff |= std::hint::black_box(x ^ y);
    }
    diff |= usize::from(std::hint::black_box(byte_diff));
    std::hint::black_box(diff) == 0
}

/// Reads at most `max_bytes` from `reader`, capping initial allocation at `64 KiB`
/// and failing with [`CoreError::FileTooLarge`] if more than `max_bytes` bytes exist.
pub fn read_limited<R: Read>(reader: R, max_bytes: usize) -> Result<Vec<u8>, CoreError> {
    let cap_plus_one = (max_bytes as u64).saturating_add(1);
    let mut limited = reader.take(cap_plus_one);
    let mut buf = Vec::with_capacity(max_bytes.min(INITIAL_READ_CAPACITY_CAP));
    limited.read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Err(CoreError::FileTooLarge {
            size: buf.len() as u64,
            limit: max_bytes,
        });
    }
    Ok(buf)
}

/// Returns `true` if `s` contains any Unicode control character (including `\r`, `\n`, `\0`).
pub fn contains_control_chars(s: &str) -> bool {
    s.chars().any(char::is_control)
}

/// Returns `true` if `s` contains CR (`\r`), LF (`\n`), or NUL (`\0`).
pub fn contains_crlf_or_nul(s: &str) -> bool {
    s.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
}

fn open_private_regular_file(path: &Path) -> Result<File, CoreError> {
    validate_no_nul_os_str(path.as_os_str(), "private file path")?;
    let target = normalize_path_for_lstat(path);
    let lmeta = fs::symlink_metadata(&target).map_err(|e| map_io_err(e, &target))?;
    if lmeta.file_type().is_symlink() {
        return Err(CoreError::PermissionDenied(format!(
            "Refusing to read symlink: {}",
            target.display()
        )));
    }
    if !lmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            target.display()
        )));
    }
    let file = File::open(&target).map_err(|e| map_io_err(e, &target))?;
    let fmeta = file.metadata().map_err(|e| map_io_err(e, &target))?;
    if !fmeta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            target.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (lmeta.dev(), lmeta.ino()) != (fmeta.dev(), fmeta.ino()) {
            return Err(CoreError::PermissionDenied(format!(
                "Private file changed concurrently during open: {}",
                target.display()
            )));
        }
    }
    Ok(file)
}

/// Reads a private regular file (rejecting symlinks and special files) into a UTF-8 `String`,
/// enforcing an upper limit of `max_bytes`.
pub fn read_private_file_to_string_limited(
    path: &Path,
    max_bytes: usize,
) -> Result<String, CoreError> {
    let file = open_private_regular_file(path)?;
    let bytes = read_limited(file, max_bytes)?;
    String::from_utf8(bytes).map_err(|err| {
        CoreError::InvalidInput(format!(
            "Private file {} is not valid UTF-8: {err}",
            path.display()
        ))
    })
}

/// Reads a private regular file (rejecting symlinks and special files) into a zeroizing
/// UTF-8 string (`der::zeroize::Zeroizing<String>`), enforcing an upper limit of `max_bytes`.
pub fn read_private_file_zeroizing(
    path: &Path,
    max_bytes: usize,
) -> Result<Zeroizing<String>, CoreError> {
    let file = open_private_regular_file(path)?;
    let mut raw_bytes = Zeroizing::new(read_limited(file, max_bytes)?);
    let owned = std::mem::take(&mut *raw_bytes);
    match String::from_utf8(owned) {
        Ok(text) => Ok(Zeroizing::new(text)),
        Err(err) => {
            let mut invalid_bytes = err.into_bytes();
            invalid_bytes.zeroize();
            Err(CoreError::InvalidInput(format!(
                "Private file {} is not valid UTF-8",
                path.display()
            )))
        }
    }
}
