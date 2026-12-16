use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::net::{
    IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket,
};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use der::zeroize::Zeroizing;
use regex::Regex;
use suppaftp::types::FileType;
use suppaftp::FtpStream;

use crate::error::CoreError;
use crate::models::{
    DirListing, FileEntry, NetConnectionConfig, OpStats, ShellCommandResult, WifiShareStatus,
};
use crate::security;

const MAX_CONNECTIONS_FILE_BYTES: usize = 1024 * 1024;
const MAX_WEBDAV_XML_BYTES: usize = 10 * 1024 * 1024;
const MAX_NET_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
const FTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const FTP_IO_TIMEOUT: Duration = Duration::from_secs(30);

const MAX_UPLOAD_BYTES: u64 = 256 * 1024 * 1024;
const WIFI_AUTH_USERNAME: &str = "rsmanager";
const WIFI_MAX_CONCURRENT_CONNS: usize = 24;
const WIFI_MAX_REQUEST_LINE_BYTES: usize = 4 * 1024;
const WIFI_MAX_HEADER_LINE_BYTES: usize = 8 * 1024;
const WIFI_MAX_TOTAL_HEADER_BYTES: usize = 32 * 1024;
const WIFI_MAX_HEADER_COUNT: usize = 64;
const WIFI_MAX_CHUNK_LINE_BYTES: usize = 1024;
const WIFI_MAX_TRAILER_LINES: usize = 16;
const WIFI_MAX_MULTIPART_PARTS: usize = 16;
const WIFI_MAX_PART_HEADER_BYTES: usize = 8 * 1024;
const WIFI_MAX_CSRF_FIELD_BYTES: usize = 256;
const WIFI_HEADER_TIMEOUT: Duration = Duration::from_secs(15);
const WIFI_REQUEST_DEADLINE: Duration = Duration::from_secs(60);
const WIFI_STREAM_BUF_SIZE: usize = 64 * 1024;
const WIFI_TEMP_PREFIX: &str = ".rs-wifi-tmp-";
const WIFI_TEMP_SUFFIX: &str = ".part";
const WIFI_DEFAULT_CSP: &str =
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'";

const MAX_SHELL_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_SHELL_TIMEOUT: Duration = Duration::from_secs(30);
const SH_CANONICAL_PATHS: &[&str] = &["/system/bin/sh", "/bin/sh"];
const SU_CANONICAL_PATHS: &[&str] = &[
    "/system/bin/su",
    "/system/xbin/su",
    "/sbin/su",
    "/usr/bin/su",
    "/bin/su",
];

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:displayname/>
    <D:getcontentlength/>
    <D:getlastmodified/>
    <D:resourcetype/>
  </D:prop>
</D:propfind>"#;

static CONNECTIONS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static WIFI_SERVER: OnceLock<Mutex<Option<WifiServerHandle>>> = OnceLock::new();
static WEBDAV_REGEXES: OnceLock<WebDavRegexes> = OnceLock::new();

struct WebDavRegexes {
    response: Regex,
    collection: Regex,
    href: Regex,
    displayname: Regex,
    resourcetype: Regex,
    getcontentlength: Regex,
    getlastmodified: Regex,
}

fn webdav_regexes() -> &'static WebDavRegexes {
    WEBDAV_REGEXES.get_or_init(|| {
        let tag_re = |local_name: &str| {
            let pattern = format!(
                r"(?is)<(?:[a-zA-Z0-9_-]+:)?{local_name}\b[^>]*>(.*?)</(?:[a-zA-Z0-9_-]+:)?{local_name}\s*>"
            );
            Regex::new(&pattern).expect("valid static WebDAV tag regex")
        };
        WebDavRegexes {
            response: tag_re("response"),
            collection: Regex::new(r"(?i)<(?:[a-zA-Z0-9_-]+:)?collection\b")
                .expect("valid static WebDAV collection regex"),
            href: tag_re("href"),
            displayname: tag_re("displayname"),
            resourcetype: tag_re("resourcetype"),
            getcontentlength: tag_re("getcontentlength"),
            getlastmodified: tag_re("getlastmodified"),
        }
    })
}

struct WifiSessionContext {
    root_canon: PathBuf,
    auth_token: String,
    csrf_token: String,
    active_connections: AtomicUsize,
}

struct ActiveConnGuard {
    ctx: Arc<WifiSessionContext>,
}

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.ctx.active_connections.fetch_sub(1, Ordering::AcqRel);
    }
}

struct TempPathGuard {
    path: Option<PathBuf>,
}

impl TempPathGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_deref().expect("temp path active")
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = fs::remove_file(p);
        }
    }
}

struct WifiServerHandle {
    port: u16,
    urls: Vec<String>,
    shared_dir: String,
    auth_token: String,
    stop_flag: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

fn connections_lock() -> &'static Mutex<()> {
    CONNECTIONS_LOCK.get_or_init(|| Mutex::new(()))
}

fn wifi_server_lock() -> &'static Mutex<Option<WifiServerHandle>> {
    WIFI_SERVER.get_or_init(|| Mutex::new(None))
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

// ============================================================================
// 1. Saved Network Connections & Input Validation
// ============================================================================

fn validate_no_control_chars(raw: &str, field: &str) -> Result<(), CoreError> {
    if security::contains_control_chars(raw) {
        return Err(CoreError::InvalidInput(format!(
            "{field} cannot contain control characters"
        )));
    }
    Ok(())
}

fn validate_connection_id(raw: &str) -> Result<&str, CoreError> {
    validate_no_control_chars(raw, "Connection id")?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Connection id cannot be empty".to_string(),
        ));
    }
    if trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CoreError::InvalidInput(
            "Connection id must be 1..=128 ASCII letters, digits, '_' or '-'".to_string(),
        ));
    }
    Ok(trimmed)
}

fn validate_net_host(raw: &str) -> Result<String, CoreError> {
    validate_no_control_chars(raw, "Host")?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput("Host cannot be empty".to_string()));
    }
    if trimmed.len() > 253 {
        return Err(CoreError::InvalidInput(
            "Host exceeds maximum length of 253 characters".to_string(),
        ));
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '/' | '\\' | '@' | '?' | '#' | '%' | ';' | '<' | '>' | '"' | '\''
            )
    }) {
        return Err(CoreError::InvalidInput(format!(
            "Host contains disallowed characters: '{trimmed}'"
        )));
    }

    if trimmed.starts_with('[') || trimmed.ends_with(']') {
        let Some(inner) = trimmed
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
        else {
            return Err(CoreError::InvalidInput(format!(
                "Malformed bracketed IPv6 host: '{trimmed}'"
            )));
        };
        if inner.parse::<Ipv6Addr>().is_ok() {
            return Ok(trimmed.to_string());
        }
        return Err(CoreError::InvalidInput(format!(
            "Invalid IPv6 host: '{trimmed}'"
        )));
    }

    if trimmed.contains(':') {
        if trimmed.parse::<Ipv6Addr>().is_ok() {
            return Ok(trimmed.to_string());
        }
        return Err(CoreError::InvalidInput(format!(
            "Host must not include a port or invalid IPv6 address: '{trimmed}'"
        )));
    }

    if trimmed.parse::<Ipv4Addr>().is_ok() {
        return Ok(trimmed.to_string());
    }

    if trimmed.starts_with('.') || trimmed.ends_with('.') || trimmed.contains("..") {
        return Err(CoreError::InvalidInput(format!(
            "Invalid hostname: '{trimmed}'"
        )));
    }
    for label in trimmed.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(CoreError::InvalidInput(format!(
                "Invalid hostname: '{trimmed}'"
            )));
        }
    }

    Ok(trimmed.to_string())
}

fn validate_username(user: &str) -> Result<(), CoreError> {
    validate_no_control_chars(user, "Username")?;
    if user.contains(':') {
        return Err(CoreError::InvalidInput(
            "Username cannot contain ':'".to_string(),
        ));
    }
    Ok(())
}

fn validate_password(pass: &str) -> Result<(), CoreError> {
    validate_no_control_chars(pass, "Password")
}

fn validate_remote_path_arg(raw: &str, field: &str) -> Result<(), CoreError> {
    validate_no_control_chars(raw, field)
}

fn validate_connection_runtime(config: &mut NetConnectionConfig) -> Result<(), CoreError> {
    config.id = validate_connection_id(&config.id)?.to_string();
    config.host = validate_net_host(&config.host)?;
    if let Some(ref user) = config.username {
        validate_username(user)?;
    }
    if let Some(ref pass) = config.password {
        validate_password(pass)?;
    }
    validate_remote_path_arg(&config.base_path, "base_path")?;
    Ok(())
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn connections_file_path() -> Result<PathBuf, CoreError> {
    Ok(security::resolve_private_data_dir()?.join("connections.json"))
}

fn read_connections_unlocked() -> Result<Vec<NetConnectionConfig>, CoreError> {
    let path = connections_file_path()?;
    match security::read_private_file_zeroizing(&path, MAX_CONNECTIONS_FILE_BYTES) {
        Ok(raw) => {
            if raw.trim().is_empty() {
                return Ok(Vec::new());
            }
            serde_json::from_str::<Vec<NetConnectionConfig>>(raw.as_str()).map_err(|err| {
                CoreError::InvalidInput(format!(
                    "Failed to parse connections file {}: {err}",
                    path.display()
                ))
            })
        }
        Err(CoreError::NotFound(_)) => Ok(Vec::new()),
        Err(err) => Err(err),
    }
}

fn write_connections_unlocked(conns: &[NetConnectionConfig]) -> Result<(), CoreError> {
    let path = connections_file_path()?;
    let json = Zeroizing::new(serde_json::to_string_pretty(conns).map_err(|err| {
        CoreError::InvalidInput(format!("Failed to serialize connections: {err}"))
    })?);
    security::write_private_file_atomic(&path, json.as_bytes())
}

fn redact_connection(mut conn: NetConnectionConfig) -> NetConnectionConfig {
    conn.has_password = conn.password.as_deref().is_some_and(|p| !p.is_empty());
    conn.password = None;
    conn
}

pub fn list_net_connections() -> Result<Vec<NetConnectionConfig>, CoreError> {
    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let conns = read_connections_unlocked()?;
    Ok(conns.into_iter().map(redact_connection).collect())
}

pub fn save_net_connection(
    mut config: NetConnectionConfig,
) -> Result<NetConnectionConfig, CoreError> {
    validate_no_control_chars(&config.protocol, "Protocol")?;
    let protocol = config.protocol.trim().to_ascii_lowercase();
    if !matches!(
        protocol.as_str(),
        "ftp" | "ftps" | "webdav" | "webdavs" | "http" | "https" | "sftp"
    ) {
        return Err(CoreError::InvalidInput(format!(
            "Unsupported network protocol: '{}'",
            config.protocol
        )));
    }
    config.protocol = protocol;

    config.host = validate_net_host(&config.host)?;

    validate_no_control_chars(&config.label, "Label")?;
    if config.label.trim().is_empty() {
        config.label = format!("{}://{}", config.protocol, config.host);
    } else {
        config.label = config.label.trim().to_string();
    }

    if config.port == 0 {
        config.port = match config.protocol.as_str() {
            "ftp" | "ftps" => 21,
            "webdav" | "http" => 80,
            "webdavs" | "https" => 443,
            "sftp" => 22,
            _ => 80,
        };
    }

    validate_no_control_chars(&config.id, "Connection id")?;
    if config.id.trim().is_empty() {
        config.id = format!("conn-{}", security::generate_random_token_hex(8));
    } else {
        config.id = validate_connection_id(&config.id)?.to_string();
    }

    if let Some(ref user) = config.username {
        validate_username(user)?;
    }
    if let Some(ref pass) = config.password {
        validate_password(pass)?;
    }

    validate_remote_path_arg(&config.base_path, "base_path")?;
    config.base_path = normalize_clean_path(&config.base_path);
    if config.base_path == "/" {
        config.base_path.clear();
    }

    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conns = read_connections_unlocked()?;
    if let Some(existing) = conns.iter_mut().find(|item| item.id == config.id) {
        match &config.password {
            None => {
                config.password = existing.password.clone();
            }
            Some(p) if p.is_empty() => {
                config.password = None;
            }
            Some(_) => {}
        }
        config.has_password = config.password.as_deref().is_some_and(|p| !p.is_empty());
        *existing = config.clone();
    } else {
        if config.password.as_deref() == Some("") {
            config.password = None;
        }
        config.has_password = config.password.as_deref().is_some_and(|p| !p.is_empty());
        conns.push(config.clone());
    }
    write_connections_unlocked(&conns)?;
    Ok(redact_connection(config))
}

pub fn delete_net_connection(id: &str) -> Result<(), CoreError> {
    let valid_id = validate_connection_id(id)?;

    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conns = read_connections_unlocked()?;
    let before = conns.len();
    conns.retain(|item| item.id != valid_id);
    if conns.len() == before {
        return Err(CoreError::NotFound(format!(
            "Network connection not found: {valid_id}"
        )));
    }
    write_connections_unlocked(&conns)
}

fn find_connection(conn_id: &str) -> Result<NetConnectionConfig, CoreError> {
    let valid_id = validate_connection_id(conn_id)?;
    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let conns = read_connections_unlocked()?;
    let mut found = conns
        .into_iter()
        .find(|item| item.id == valid_id)
        .ok_or_else(|| CoreError::NotFound(format!("Network connection not found: {valid_id}")))?;
    validate_connection_runtime(&mut found)?;
    Ok(found)
}

// ============================================================================
// 2. Remote Filesystem Operations (FTP & WebDAV — Pure Rust)
// ============================================================================

fn normalize_clean_path(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

fn normalize_remote_path(conn_id: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    let prefix = format!("net://{conn_id}");
    let stripped = if let Some(rest) = trimmed.strip_prefix(&prefix) {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("net://") {
        match rest.find('/') {
            Some(idx) => &rest[idx..],
            None => "/",
        }
    } else {
        trimmed
    };
    normalize_clean_path(stripped)
}

fn combine_base_and_remote(base_path: &str, norm_remote: &str) -> String {
    let base = normalize_clean_path(base_path);
    if base == "/" {
        norm_remote.to_string()
    } else if norm_remote == "/" {
        base
    } else {
        format!("{base}{norm_remote}")
    }
}

fn join_remote(parent: &str, name: &str) -> String {
    let name = name.trim_matches('/');
    if parent == "/" || parent.is_empty() {
        format!("/{name}")
    } else {
        format!("{}/{name}", parent.trim_end_matches('/'))
    }
}

fn parent_remote(norm_remote: &str) -> Option<String> {
    if norm_remote == "/" || norm_remote.is_empty() {
        return None;
    }
    let trimmed = norm_remote.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => Some("/".to_string()),
        Some(idx) => Some(trimmed[..idx].to_string()),
    }
}

fn net_uri(conn_id: &str, norm_remote: &str) -> String {
    if norm_remote == "/" {
        format!("net://{conn_id}/")
    } else {
        format!("net://{conn_id}{norm_remote}")
    }
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_encode_path(path: &str) -> String {
    let trailing_slash = path.ends_with('/') && path.len() > 1;
    let segments: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_encode_segment)
        .collect();
    if segments.is_empty() {
        "/".to_string()
    } else if trailing_slash {
        format!("/{}/", segments.join("/"))
    } else {
        format!("/{}", segments.join("/"))
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_decode_query_component(input: &str) -> String {
    percent_decode(&input.replace('+', " "))
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_safe_remote_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !security::contains_control_chars(name)
}

fn sanitize_download_filename(norm_remote: &str) -> Result<&str, CoreError> {
    let name = norm_remote
        .rsplit('/')
        .find(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput("Remote path must specify a file to download".to_string())
        })?;
    if name.len() > 255 || !is_safe_remote_entry_name(name) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid remote download filename: '{name}'"
        )));
    }
    let mut comps = Path::new(name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(name),
        _ => Err(CoreError::InvalidInput(format!(
            "Invalid remote download filename: '{name}'"
        ))),
    }
}

fn ensure_download_dest_safe(dest_path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(dest_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to overwrite symlink target: {}",
                    dest_path.display()
                )));
            }
            if meta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Download destination is a directory: {}",
                    dest_path.display()
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(map_io_err(err, dest_path)),
    }
}

fn create_download_temp_file(target_dir: &Path) -> Result<(File, TempPathGuard), CoreError> {
    let pid = std::process::id();
    for _ in 0..16 {
        let suffix = security::generate_random_token_hex(8);
        let candidate = target_dir.join(format!(".rs_dl_tmp_{pid}_{suffix}"));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&candidate) {
            Ok(file) => return Ok((file, TempPathGuard::new(candidate))),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(map_io_err(err, &candidate)),
        }
    }
    Err(CoreError::Io(io::Error::new(
        ErrorKind::AlreadyExists,
        "Failed to create unique download temporary file",
    )))
}

fn copy_limited_to_writer<R: Read + ?Sized, W: Write + ?Sized>(
    reader: &mut R,
    writer: &mut W,
    max_bytes: u64,
) -> Result<u64, CoreError> {
    let mut buf = vec![0u8; WIFI_STREAM_BUF_SIZE];
    let mut total: u64 = 0;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => return Err(CoreError::Network(format!("Network read failed: {err}"))),
        };
        let next_total = total.saturating_add(n as u64);
        if next_total > max_bytes {
            return Err(CoreError::FileTooLarge {
                size: next_total,
                limit: usize::try_from(max_bytes).unwrap_or(usize::MAX),
            });
        }
        writer.write_all(&buf[..n])?;
        total = next_total;
    }
    Ok(total)
}

fn build_webdav_url(config: &NetConnectionConfig, full_remote: &str, as_dir: bool) -> String {
    let scheme = match config.protocol.as_str() {
        "webdavs" | "https" => "https",
        _ => "http",
    };
    let mut encoded = percent_encode_path(full_remote);
    if as_dir && !encoded.ends_with('/') {
        encoded.push('/');
    }
    if config.port > 0 {
        let host_port = format_host_port(&config.host, config.port);
        format!("{scheme}://{host_port}{encoded}")
    } else {
        let host = if config.host.contains(':') && !config.host.starts_with('[') {
            format!("[{}]", config.host)
        } else {
            config.host.clone()
        };
        format!("{scheme}://{host}{encoded}")
    }
}

fn basic_auth_header(config: &NetConnectionConfig) -> Result<Option<String>, CoreError> {
    let user = config.username.as_deref().unwrap_or("");
    let pass = config.password.as_deref().unwrap_or("");
    if user.is_empty() && pass.is_empty() {
        Ok(None)
    } else {
        validate_username(user)?;
        validate_password(pass)?;
        let raw = Zeroizing::new(format!("{user}:{pass}"));
        let encoded = BASE64_STANDARD.encode(raw.as_bytes());
        Ok(Some(format!("Basic {encoded}")))
    }
}

fn build_http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(30))
        .build()
}

fn ensure_webdav_success(resp: &ureq::Response, context: &str) -> Result<(), CoreError> {
    let status = resp.status();
    if (300..400).contains(&status) {
        return Err(CoreError::Network(format!(
            "{context}: HTTP redirect ({status}) is not permitted"
        )));
    }
    if !(200..300).contains(&status) {
        return Err(CoreError::Network(format!(
            "{context}: unexpected HTTP {status} {}",
            resp.status_text()
        )));
    }
    Ok(())
}

fn map_ureq_err(err: ureq::Error, context: &str) -> CoreError {
    match err {
        ureq::Error::Status(404, _) => CoreError::NotFound(format!("{context}: HTTP 404")),
        ureq::Error::Status(401, _) | ureq::Error::Status(403, _) => {
            CoreError::PermissionDenied(format!("{context}: HTTP auth/permission error"))
        }
        ureq::Error::Status(code, resp) => {
            let status_text = resp.status_text().to_string();
            CoreError::Network(format!("{context}: HTTP {code} {status_text}"))
        }
        ureq::Error::Transport(transport) => {
            CoreError::Network(format!("{context}: transport error: {transport}"))
        }
    }
}

fn xml_unescape(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn extract_xml_tag_content(xml: &str, re: &Regex) -> Option<String> {
    re.captures(xml)
        .and_then(|caps| caps.get(1))
        .map(|m| xml_unescape(m.as_str().trim()))
}

fn strip_url_origin(href: &str) -> &str {
    let trimmed = href.trim();
    if let Some(after_scheme) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
    {
        match after_scheme.find('/') {
            Some(idx) => &after_scheme[idx..],
            None => "/",
        }
    } else {
        trimmed
    }
}

fn parse_webdav_multistatus(
    xml: &str,
    conn_id: &str,
    norm_remote: &str,
    full_remote: &str,
) -> Result<DirListing, CoreError> {
    let regexes = webdav_regexes();
    let req_trimmed = full_remote.trim_end_matches('/');
    let mut entries = Vec::new();

    for caps in regexes.response.captures_iter(xml) {
        let block = match caps.get(1) {
            Some(m) => m.as_str(),
            None => continue,
        };
        let raw_href = match extract_xml_tag_content(block, &regexes.href) {
            Some(h) if !h.is_empty() => h,
            _ => continue,
        };

        let href_path_raw = strip_url_origin(&raw_href);
        let href_no_query = href_path_raw.split(['?', '#']).next().unwrap_or("");
        let decoded_href = percent_decode(href_no_query);
        let trailing_slash = decoded_href.ends_with('/');
        let norm_href = normalize_clean_path(&decoded_href);
        let href_trimmed = norm_href.trim_end_matches('/');

        // Skip the directory itself in PROPFIND Depth: 1 responses.
        if href_trimmed == req_trimmed {
            continue;
        }

        let name = norm_href
            .rsplit('/')
            .find(|seg| !seg.is_empty())
            .map(ToString::to_string)
            .or_else(|| extract_xml_tag_content(block, &regexes.displayname))
            .unwrap_or_default();

        if !is_safe_remote_entry_name(&name) {
            continue;
        }

        let resourcetype =
            extract_xml_tag_content(block, &regexes.resourcetype).unwrap_or_default();
        let is_dir = regexes.collection.is_match(&resourcetype)
            || (resourcetype.is_empty() && trailing_slash);

        let size = if is_dir {
            0
        } else {
            extract_xml_tag_content(block, &regexes.getcontentlength)
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0)
        };

        let modified_unix = extract_xml_tag_content(block, &regexes.getlastmodified)
            .and_then(|s| parse_http_date_unix(&s))
            .unwrap_or(0);

        let extension = if is_dir {
            None
        } else {
            Path::new(&name)
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.to_ascii_lowercase())
        };

        let child_remote = join_remote(norm_remote, &name);
        entries.push(FileEntry {
            name,
            path: net_uri(conn_id, &child_remote),
            is_dir,
            is_symlink: false,
            size,
            modified_unix,
            permissions: if is_dir {
                "drwxr-xr-x".to_string()
            } else {
                "-rw-r--r--".to_string()
            },
            readonly: false,
            extension,
        });
    }

    sort_entries(&mut entries);

    Ok(DirListing {
        current_path: net_uri(conn_id, norm_remote),
        parent_path: parent_remote(norm_remote).map(|p| net_uri(conn_id, &p)),
        entries,
    })
}

fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
}

fn parse_http_date_unix(raw: &str) -> Option<i64> {
    // Handles IMF-fixdate / RFC 1123: "Wed, 21 Oct 2015 07:28:00 GMT"
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() >= 5 {
        let day: i64 = parts[1].parse().ok()?;
        let month: i64 = match parts[2].to_ascii_lowercase().as_str() {
            "jan" => 1,
            "feb" => 2,
            "mar" => 3,
            "apr" => 4,
            "may" => 5,
            "jun" => 6,
            "jul" => 7,
            "aug" => 8,
            "sep" => 9,
            "oct" => 10,
            "nov" => 11,
            "dec" => 12,
            _ => return None,
        };
        let year: i64 = parts[3].parse().ok()?;
        let time_parts: Vec<&str> = parts[4].split(':').collect();
        if time_parts.len() == 3 {
            let hour: i64 = time_parts[0].parse().ok()?;
            let min: i64 = time_parts[1].parse().ok()?;
            let sec: i64 = time_parts[2].parse().ok()?;
            if !(1..=31).contains(&day)
                || !(1970..=9999).contains(&year)
                || !(0..=23).contains(&hour)
                || !(0..=59).contains(&min)
                || !(0..=60).contains(&sec)
            {
                return None;
            }
            return civil_to_unix(year, month, day, hour, min, sec);
        }
    }
    None
}

fn civil_to_unix(year: i64, month: i64, day: i64, hour: i64, min: i64, sec: i64) -> Option<i64> {
    // Howard Hinnant's civil-from-days inverse algorithm using checked arithmetic.
    let y = year.checked_sub(i64::from(month <= 2))?;
    let era = if y >= 0 { y } else { y.checked_sub(399)? }.checked_div(400)?;
    let yoe = y.checked_sub(era.checked_mul(400)?)?;
    let mp = month.checked_add(if month > 2 { -3 } else { 9 })?;
    let doy = mp
        .checked_mul(153)?
        .checked_add(2)?
        .checked_div(5)?
        .checked_add(day)?
        .checked_sub(1)?;
    let doe = yoe
        .checked_mul(365)?
        .checked_add(yoe.checked_div(4)?)?
        .checked_sub(yoe.checked_div(100)?)?
        .checked_add(doy)?;
    let days = era
        .checked_mul(146_097)?
        .checked_add(doe)?
        .checked_sub(719_468)?;
    days.checked_mul(86_400)?
        .checked_add(hour.checked_mul(3_600)?)?
        .checked_add(min.checked_mul(60)?)?
        .checked_add(sec)
}

fn webdav_list_dir(
    config: &mut NetConnectionConfig,
    norm_remote: &str,
) -> Result<DirListing, CoreError> {
    validate_connection_runtime(config)?;
    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    validate_remote_path_arg(&full_remote, "WebDAV path")?;
    let url = build_webdav_url(config, &full_remote, true);
    let agent = build_http_agent();
    let mut req = agent
        .request("PROPFIND", &url)
        .set("Depth", "1")
        .set("Content-Type", "application/xml; charset=utf-8");
    if let Some(auth) = basic_auth_header(config)? {
        req = req.set("Authorization", &auth);
    }
    let resp = req
        .send_string(PROPFIND_BODY)
        .map_err(|err| map_ureq_err(err, &format!("WebDAV PROPFIND {url}")))?;
    ensure_webdav_success(&resp, &format!("WebDAV PROPFIND {url}"))?;
    let raw_bytes = security::read_limited(resp.into_reader(), MAX_WEBDAV_XML_BYTES)?;
    let body = String::from_utf8_lossy(&raw_bytes);
    parse_webdav_multistatus(&body, &config.id, norm_remote, &full_remote)
}

fn webdav_download_to_local(
    config: &mut NetConnectionConfig,
    norm_remote: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    validate_connection_runtime(config)?;
    if local_target_dir.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Local target directory cannot contain null bytes".to_string(),
        ));
    }
    let file_name = sanitize_download_filename(norm_remote)?;
    let target_dir = Path::new(local_target_dir);
    if target_dir.exists() && !target_dir.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Target is not a directory: {}",
            target_dir.display()
        )));
    }
    fs::create_dir_all(target_dir).map_err(|err| map_io_err(err, target_dir))?;

    let dest_path = target_dir.join(file_name);
    ensure_download_dest_safe(&dest_path)?;

    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    validate_remote_path_arg(&full_remote, "WebDAV path")?;
    let url = build_webdav_url(config, &full_remote, false);
    let agent = build_http_agent();
    let mut req = agent.get(&url);
    if let Some(auth) = basic_auth_header(config)? {
        req = req.set("Authorization", &auth);
    }
    let resp = req
        .call()
        .map_err(|err| map_ureq_err(err, &format!("WebDAV GET {url}")))?;
    ensure_webdav_success(&resp, &format!("WebDAV GET {url}"))?;

    if let Some(declared_len) = resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        if declared_len > MAX_NET_DOWNLOAD_BYTES {
            return Err(CoreError::FileTooLarge {
                size: declared_len,
                limit: usize::try_from(MAX_NET_DOWNLOAD_BYTES).unwrap_or(usize::MAX),
            });
        }
    }

    let (mut temp_file, mut temp_guard) = create_download_temp_file(target_dir)?;
    let mut reader = resp.into_reader();
    let total_bytes = copy_limited_to_writer(&mut reader, &mut temp_file, MAX_NET_DOWNLOAD_BYTES)?;
    temp_file
        .flush()
        .map_err(|err| map_io_err(err, temp_guard.path()))?;
    drop(temp_file);

    ensure_download_dest_safe(&dest_path)?;
    fs::rename(temp_guard.path(), &dest_path).map_err(|err| map_io_err(err, &dest_path))?;
    temp_guard.disarm();

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn webdav_upload_from_local(
    config: &mut NetConnectionConfig,
    local_source_path: &str,
    norm_remote_dir: &str,
) -> Result<OpStats, CoreError> {
    validate_connection_runtime(config)?;
    if local_source_path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Upload source path cannot contain null bytes".to_string(),
        ));
    }
    let source = Path::new(local_source_path);
    let meta = fs::metadata(source).map_err(|err| map_io_err(err, source))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Upload source must be a regular file: {}",
            source.display()
        )));
    }
    let file_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CoreError::InvalidInput("Invalid local filename".to_string()))?;
    validate_remote_path_arg(file_name, "Upload filename")?;

    let remote_file = join_remote(norm_remote_dir, file_name);
    let full_remote = combine_base_and_remote(&config.base_path, &remote_file);
    validate_remote_path_arg(&full_remote, "WebDAV path")?;
    let url = build_webdav_url(config, &full_remote, false);
    let total_bytes = meta.len();

    let file = File::open(source).map_err(|err| map_io_err(err, source))?;
    let agent = build_http_agent();
    let mut req = agent
        .put(&url)
        .set("Content-Type", "application/octet-stream")
        .set("Content-Length", &total_bytes.to_string());
    if let Some(auth) = basic_auth_header(config)? {
        req = req.set("Authorization", &auth);
    }
    let resp = req
        .send(file)
        .map_err(|err| map_ureq_err(err, &format!("WebDAV PUT {url}")))?;
    ensure_webdav_success(&resp, &format!("WebDAV PUT {url}"))?;

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn connect_ftp_with_timeouts(
    config: &mut NetConnectionConfig,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<FtpStream, CoreError> {
    validate_connection_runtime(config)?;
    let addr_str = format_host_port(&config.host, config.port);
    let addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|err| CoreError::Network(format!("FTP resolve {addr_str} failed: {err}")))?
        .collect();
    if addrs.is_empty() {
        return Err(CoreError::Network(format!(
            "FTP resolve {addr_str} returned no addresses"
        )));
    }

    let mut last_err: Option<io::Error> = None;
    let mut connected_stream: Option<TcpStream> = None;
    for sa in addrs {
        match TcpStream::connect_timeout(&sa, connect_timeout) {
            Ok(stream) => {
                connected_stream = Some(stream);
                break;
            }
            Err(err) => last_err = Some(err),
        }
    }
    let stream = connected_stream.ok_or_else(|| {
        CoreError::Network(format!(
            "FTP connect to {addr_str} failed: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown error".to_string())
        ))
    })?;

    // Set timeouts BEFORE `connect_with_stream` so even the initial 220 greeting is bounded.
    stream
        .set_read_timeout(Some(io_timeout))
        .map_err(|err| CoreError::Network(format!("FTP set_read_timeout failed: {err}")))?;
    stream
        .set_write_timeout(Some(io_timeout))
        .map_err(|err| CoreError::Network(format!("FTP set_write_timeout failed: {err}")))?;

    let mut ftp = FtpStream::connect_with_stream(stream)
        .map_err(|err| CoreError::Network(format!("FTP connect to {addr_str} failed: {err}")))?
        .passive_stream_builder(move |data_addr| {
            let data_stream = TcpStream::connect_timeout(&data_addr, connect_timeout)
                .map_err(suppaftp::FtpError::ConnectionError)?;
            data_stream
                .set_read_timeout(Some(io_timeout))
                .map_err(suppaftp::FtpError::ConnectionError)?;
            data_stream
                .set_write_timeout(Some(io_timeout))
                .map_err(suppaftp::FtpError::ConnectionError)?;
            Ok(data_stream)
        });
    ftp.set_passive_nat_workaround(true);

    let user = config
        .username
        .as_deref()
        .filter(|u| !u.is_empty())
        .unwrap_or("anonymous");
    let pass = config
        .password
        .as_deref()
        .unwrap_or("anonymous@rs-manager");
    validate_username(user)?;
    validate_password(pass)?;
    ftp.login(user, pass)
        .map_err(|err| CoreError::PermissionDenied(format!("FTP login failed for {user}: {err}")))?;
    Ok(ftp)
}

fn connect_ftp(config: &mut NetConnectionConfig) -> Result<FtpStream, CoreError> {
    connect_ftp_with_timeouts(config, FTP_CONNECT_TIMEOUT, FTP_IO_TIMEOUT)
}

fn parse_ftp_line(line: &str, conn_id: &str, norm_remote: &str) -> Option<FileEntry> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with("total ") {
        return None;
    }

    // 1. MLSD format: "type=file;size=123;modify=20240101120000; filename.txt"
    if trimmed.contains('=') && trimmed.contains(';') {
        if let Some((facts, raw_name)) = trimmed.split_once(' ') {
            let name = raw_name.trim();
            if !is_safe_remote_entry_name(name) {
                return None;
            }
            let mut is_dir = false;
            let mut size = 0u64;
            for fact in facts.split(';') {
                if let Some((k, v)) = fact.split_once('=') {
                    match k.to_ascii_lowercase().as_str() {
                        "type" => {
                            let lv = v.to_ascii_lowercase();
                            if lv == "cdir" || lv == "pdir" {
                                return None;
                            }
                            is_dir = lv == "dir";
                        }
                        "size" | "sizd" => {
                            size = v.parse::<u64>().unwrap_or(0);
                        }
                        _ => {}
                    }
                }
            }
            let extension = if is_dir {
                None
            } else {
                Path::new(name)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase())
            };
            let child_remote = join_remote(norm_remote, name);
            return Some(FileEntry {
                name: name.to_string(),
                path: net_uri(conn_id, &child_remote),
                is_dir,
                is_symlink: false,
                size,
                modified_unix: 0,
                permissions: if is_dir {
                    "drwxr-xr-x".to_string()
                } else {
                    "-rw-r--r--".to_string()
                },
                readonly: false,
                extension,
            });
        }
    }

    // 2. Unix `ls -l` format:
    // drwxr-xr-x 2 user group 4096 Jan 01 12:00 dirname
    let first = trimmed.as_bytes()[0];
    if matches!(first, b'-' | b'd' | b'l') {
        let mut tokens = Vec::new();
        let mut rest = trimmed;
        for _ in 0..8 {
            rest = rest.trim_start();
            let next_ws = rest.find(char::is_whitespace)?;
            tokens.push(&rest[..next_ws]);
            rest = &rest[next_ws..];
        }
        let raw_name = rest.trim_start();
        if raw_name.is_empty() {
            return None;
        }
        let perms = tokens[0];
        let is_dir = first == b'd';
        let is_symlink = first == b'l';
        let size = tokens[4].parse::<u64>().unwrap_or(0);
        let name = if is_symlink {
            raw_name.split(" -> ").next().unwrap_or(raw_name).trim()
        } else {
            raw_name.trim()
        };
        if !is_safe_remote_entry_name(name) {
            return None;
        }
        let extension = if is_dir {
            None
        } else {
            Path::new(name)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
        };
        let child_remote = join_remote(norm_remote, name);
        return Some(FileEntry {
            name: name.to_string(),
            path: net_uri(conn_id, &child_remote),
            is_dir,
            is_symlink,
            size,
            modified_unix: 0,
            permissions: perms.to_string(),
            readonly: false,
            extension,
        });
    }

    // 3. DOS/IIS format: "01-01-24  12:00PM  <DIR>  dirname" or "... 1234 file.txt"
    let mut dos_tokens = Vec::new();
    let mut rest = trimmed;
    for _ in 0..3 {
        rest = rest.trim_start();
        let next_ws = rest.find(char::is_whitespace)?;
        dos_tokens.push(&rest[..next_ws]);
        rest = &rest[next_ws..];
    }
    let name = rest.trim();
    if !is_safe_remote_entry_name(name) {
        return None;
    }
    let is_dir = dos_tokens[2].eq_ignore_ascii_case("<DIR>");
    let size = if is_dir {
        0
    } else {
        dos_tokens[2].parse::<u64>().unwrap_or(0)
    };
    let extension = if is_dir {
        None
    } else {
        Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
    };
    let child_remote = join_remote(norm_remote, name);
    Some(FileEntry {
        name: name.to_string(),
        path: net_uri(conn_id, &child_remote),
        is_dir,
        is_symlink: false,
        size,
        modified_unix: 0,
        permissions: if is_dir {
            "drwxr-xr-x".to_string()
        } else {
            "-rw-r--r--".to_string()
        },
        readonly: false,
        extension,
    })
}

fn ftp_list_dir(
    config: &mut NetConnectionConfig,
    norm_remote: &str,
) -> Result<DirListing, CoreError> {
    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    validate_remote_path_arg(&full_remote, "FTP path")?;
    let mut ftp = connect_ftp(config)?;
    let lines = ftp
        .list(Some(&full_remote))
        .map_err(|err| CoreError::Network(format!("FTP LIST {full_remote} failed: {err}")))?;
    let _ = ftp.quit();

    let mut entries: Vec<FileEntry> = lines
        .iter()
        .filter_map(|line| parse_ftp_line(line, &config.id, norm_remote))
        .collect();
    sort_entries(&mut entries);

    Ok(DirListing {
        current_path: net_uri(&config.id, norm_remote),
        parent_path: parent_remote(norm_remote).map(|p| net_uri(&config.id, &p)),
        entries,
    })
}

fn ftp_download_to_local(
    config: &mut NetConnectionConfig,
    norm_remote: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    if local_target_dir.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Local target directory cannot contain null bytes".to_string(),
        ));
    }
    let file_name = sanitize_download_filename(norm_remote)?;
    let target_dir = Path::new(local_target_dir);
    if target_dir.exists() && !target_dir.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Target is not a directory: {}",
            target_dir.display()
        )));
    }
    fs::create_dir_all(target_dir).map_err(|err| map_io_err(err, target_dir))?;

    let dest_path = target_dir.join(file_name);
    ensure_download_dest_safe(&dest_path)?;

    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    validate_remote_path_arg(&full_remote, "FTP path")?;

    let mut ftp = connect_ftp(config)?;
    ftp.transfer_type(FileType::Binary)
        .map_err(|err| CoreError::Network(format!("FTP TYPE I failed: {err}")))?;

    let (mut temp_file, mut temp_guard) = create_download_temp_file(target_dir)?;
    let mut transfer_err: Option<CoreError> = None;
    let retr_res = ftp.retr(&full_remote, |stream| {
        match copy_limited_to_writer(stream, &mut temp_file, MAX_NET_DOWNLOAD_BYTES) {
            Ok(bytes_written) => Ok(bytes_written),
            Err(err) => {
                transfer_err = Some(err);
                Err(suppaftp::FtpError::ConnectionError(io::Error::new(
                    ErrorKind::InvalidData,
                    "FTP download aborted",
                )))
            }
        }
    });
    if let Some(err) = transfer_err {
        return Err(err);
    }
    let total_bytes = retr_res
        .map_err(|err| CoreError::Network(format!("FTP RETR {full_remote} failed: {err}")))?;
    let _ = ftp.quit();

    temp_file
        .flush()
        .map_err(|err| map_io_err(err, temp_guard.path()))?;
    drop(temp_file);

    ensure_download_dest_safe(&dest_path)?;
    fs::rename(temp_guard.path(), &dest_path).map_err(|err| map_io_err(err, &dest_path))?;
    temp_guard.disarm();

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn ftp_upload_from_local(
    config: &mut NetConnectionConfig,
    local_source_path: &str,
    norm_remote_dir: &str,
) -> Result<OpStats, CoreError> {
    if local_source_path.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Upload source path cannot contain null bytes".to_string(),
        ));
    }
    let source = Path::new(local_source_path);
    let meta = fs::metadata(source).map_err(|err| map_io_err(err, source))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Upload source must be a regular file: {}",
            source.display()
        )));
    }
    let file_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CoreError::InvalidInput("Invalid local filename".to_string()))?;
    validate_remote_path_arg(file_name, "Upload filename")?;

    let remote_file = join_remote(norm_remote_dir, file_name);
    let full_remote = combine_base_and_remote(&config.base_path, &remote_file);
    validate_remote_path_arg(&full_remote, "FTP path")?;

    let mut ftp = connect_ftp(config)?;
    ftp.transfer_type(FileType::Binary)
        .map_err(|err| CoreError::Network(format!("FTP TYPE I failed: {err}")))?;

    let mut reader = BufReader::new(File::open(source).map_err(|err| map_io_err(err, source))?);
    let uploaded = ftp
        .put_file(&full_remote, &mut reader)
        .map_err(|err| CoreError::Network(format!("FTP STOR {full_remote} failed: {err}")))?;
    let _ = ftp.quit();

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes: if uploaded > 0 { uploaded } else { meta.len() },
    })
}

pub fn net_list_dir(conn_id: &str, remote_path: &str) -> Result<DirListing, CoreError> {
    validate_remote_path_arg(remote_path, "remote_path")?;
    let mut config = find_connection(conn_id)?;
    let norm_remote = normalize_remote_path(&config.id, remote_path);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => webdav_list_dir(&mut config, &norm_remote),
        "ftp" => ftp_list_dir(&mut config, &norm_remote),
        "ftps" => Err(CoreError::Unsupported(
            "FTPS requires TLS transport — use FTP or WebDAV/HTTPS".to_string(),
        )),
        "sftp" => Err(CoreError::Unsupported(
            "SFTP requires SSH transport — use WebDAV/FTPS or built-in Wi-Fi server".to_string(),
        )),
        other => Err(CoreError::Unsupported(format!(
            "Unsupported network protocol: {other}"
        ))),
    }
}

pub fn net_download_to_local(
    conn_id: &str,
    remote_path: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    validate_remote_path_arg(remote_path, "remote_path")?;
    let mut config = find_connection(conn_id)?;
    let norm_remote = normalize_remote_path(&config.id, remote_path);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => {
            webdav_download_to_local(&mut config, &norm_remote, local_target_dir)
        }
        "ftp" => ftp_download_to_local(&mut config, &norm_remote, local_target_dir),
        "ftps" => Err(CoreError::Unsupported(
            "FTPS requires TLS transport — use FTP or WebDAV/HTTPS".to_string(),
        )),
        "sftp" => Err(CoreError::Unsupported(
            "SFTP requires SSH transport — use WebDAV/FTPS or built-in Wi-Fi server".to_string(),
        )),
        other => Err(CoreError::Unsupported(format!(
            "Unsupported network protocol: {other}"
        ))),
    }
}

pub fn net_upload_from_local(
    conn_id: &str,
    local_source_path: &str,
    remote_target_dir: &str,
) -> Result<OpStats, CoreError> {
    validate_remote_path_arg(remote_target_dir, "remote_target_dir")?;
    let mut config = find_connection(conn_id)?;
    let norm_remote_dir = normalize_remote_path(&config.id, remote_target_dir);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => {
            webdav_upload_from_local(&mut config, local_source_path, &norm_remote_dir)
        }
        "ftp" => ftp_upload_from_local(&mut config, local_source_path, &norm_remote_dir),
        "ftps" => Err(CoreError::Unsupported(
            "FTPS requires TLS transport — use FTP or WebDAV/HTTPS".to_string(),
        )),
        "sftp" => Err(CoreError::Unsupported(
            "SFTP requires SSH transport — use WebDAV/FTPS or built-in Wi-Fi server".to_string(),
        )),
        other => Err(CoreError::Unsupported(format!(
            "Unsupported network protocol: {other}"
        ))),
    }
}

// ============================================================================
// 3. Built-in Wi-Fi HTTP File Share Server
// ============================================================================

fn discover_wifi_urls(port: u16) -> Vec<String> {
    let mut urls = Vec::new();
    for probe in ["8.8.8.8:80", "1.1.1.1:80", "192.0.2.1:80"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(probe).is_ok() {
                if let Ok(local_addr) = sock.local_addr() {
                    if let IpAddr::V4(v4) = local_addr.ip() {
                        if !v4.is_unspecified() && !v4.is_loopback() {
                            let url = format!("http://{v4}:{port}");
                            if !urls.contains(&url) {
                                urls.push(url);
                            }
                            break;
                        }
                    }
                }
            }
        }
    }
    let loopback = format!("http://127.0.0.1:{port}");
    if !urls.contains(&loopback) {
        urls.push(loopback);
    }
    urls
}

fn stop_handle(mut handle: WifiServerHandle) {
    handle.stop_flag.store(true, Ordering::SeqCst);
    let addr = SocketAddr::from(([127, 0, 0, 1], handle.port));
    let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(500));
    if let Some(join_handle) = handle.thread.take() {
        let _ = join_handle.join();
    }
}

fn send_service_unavailable(mut stream: TcpStream) {
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let _ = send_http_response(
        &mut stream,
        503,
        "Service Unavailable",
        "text/plain; charset=utf-8",
        &[("Retry-After", "2".to_string())],
        b"Too many concurrent connections",
    );
}

fn try_acquire_wifi_conn_slot(counter: &AtomicUsize) -> bool {
    let mut current = counter.load(Ordering::Acquire);
    loop {
        if current >= WIFI_MAX_CONCURRENT_CONNS {
            return false;
        }
        match counter.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

pub fn start_wifi_share(shared_dir: &str, port: Option<u16>) -> Result<WifiShareStatus, CoreError> {
    let raw_path = Path::new(shared_dir);
    let canonical_root = fs::canonicalize(raw_path).map_err(|err| map_io_err(err, raw_path))?;
    if !canonical_root.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Shared path is not a directory: {}",
            canonical_root.display()
        )));
    }

    let mut guard = wifi_server_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(prev) = guard.take() {
        stop_handle(prev);
    }

    let bind_port = port.unwrap_or(8088);
    let listener = TcpListener::bind(("0.0.0.0", bind_port)).map_err(|err| {
        CoreError::Network(format!("Failed to bind Wi-Fi server on port {bind_port}: {err}"))
    })?;
    let actual_port = listener.local_addr()?.port();
    let urls = discover_wifi_urls(actual_port);
    let shared_dir_str = canonical_root.to_string_lossy().into_owned();
    let auth_token = security::generate_random_token_hex(12);
    let csrf_token = security::generate_random_token_hex(16);

    let ctx = Arc::new(WifiSessionContext {
        root_canon: canonical_root,
        auth_token: auth_token.clone(),
        csrf_token,
        active_connections: AtomicUsize::new(0),
    });
    let ctx_bg = Arc::clone(&ctx);

    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_flag_bg = Arc::clone(&stop_flag);

    let thread = thread::Builder::new()
        .name("rs-wifi-share".to_string())
        .spawn(move || {
            for incoming in listener.incoming() {
                if stop_flag_bg.load(Ordering::SeqCst) {
                    break;
                }
                match incoming {
                    Ok(stream) => {
                        if stop_flag_bg.load(Ordering::SeqCst) {
                            break;
                        }
                        if !try_acquire_wifi_conn_slot(&ctx_bg.active_connections) {
                            send_service_unavailable(stream);
                            continue;
                        }

                        let conn_guard = ActiveConnGuard {
                            ctx: Arc::clone(&ctx_bg),
                        };
                        let ctx_clone = Arc::clone(&ctx_bg);
                        let spawn_res = thread::Builder::new()
                            .name("rs-wifi-conn".to_string())
                            .spawn(move || {
                                let _guard = conn_guard;
                                let _ = handle_wifi_connection(stream, &ctx_clone);
                            });
                        if spawn_res.is_err() {
                            // `conn_guard` was moved into closure and dropped on spawn failure.
                        }
                    }
                    Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => {
                        if stop_flag_bg.load(Ordering::SeqCst) {
                            break;
                        }
                    }
                }
            }
        })
        .map_err(|err| CoreError::Network(format!("Failed to spawn Wi-Fi server thread: {err}")))?;

    let status = WifiShareStatus {
        running: true,
        port: Some(actual_port),
        urls: urls.clone(),
        shared_dir: Some(shared_dir_str.clone()),
        auth_token: Some(auth_token.clone()),
        auth_username: Some(WIFI_AUTH_USERNAME.to_string()),
    };

    *guard = Some(WifiServerHandle {
        port: actual_port,
        urls,
        shared_dir: shared_dir_str,
        auth_token,
        stop_flag,
        thread: Some(thread),
    });

    Ok(status)
}

pub fn stop_wifi_share() -> Result<WifiShareStatus, CoreError> {
    let mut guard = wifi_server_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(handle) = guard.take() {
        stop_handle(handle);
    }
    Ok(WifiShareStatus {
        running: false,
        port: None,
        urls: Vec::new(),
        shared_dir: None,
        auth_token: None,
        auth_username: None,
    })
}

pub fn wifi_share_status() -> Result<WifiShareStatus, CoreError> {
    let guard = wifi_server_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(handle) = guard.as_ref() {
        if !handle.stop_flag.load(Ordering::SeqCst) {
            return Ok(WifiShareStatus {
                running: true,
                port: Some(handle.port),
                urls: handle.urls.clone(),
                shared_dir: Some(handle.shared_dir.clone()),
                auth_token: Some(handle.auth_token.clone()),
                auth_username: Some(WIFI_AUTH_USERNAME.to_string()),
            });
        }
    }
    Ok(WifiShareStatus {
        running: false,
        port: None,
        urls: Vec::new(),
        shared_dir: None,
        auth_token: None,
        auth_username: None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyFraming {
    None,
    ContentLength(u64),
    Chunked,
}

struct HttpRequestHead {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    framing: BodyFraming,
    expect_continue: bool,
}

impl HttpRequestHead {
    fn query_param(&self, key: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn headers_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers
            .iter()
            .filter(move |(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

struct HttpError {
    status: u16,
    reason: &'static str,
    message: String,
}

impl HttpError {
    fn new(status: u16, reason: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            reason,
            message: message.into(),
        }
    }
}

enum LineReadError {
    TooLong,
    TimedOut,
    InvalidUtf8,
    Io(io::Error),
}

struct ReadLineResult {
    line: String,
    byte_len: usize,
    ended_with_lf: bool,
}

fn set_remaining_read_timeout(stream: &TcpStream, deadline: Instant) -> Result<(), LineReadError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(LineReadError::TimedOut);
    }
    let remaining = deadline
        .saturating_duration_since(now)
        .min(Duration::from_secs(10));
    let timeout = if remaining.is_zero() {
        Duration::from_millis(1)
    } else {
        remaining
    };
    stream
        .set_read_timeout(Some(timeout))
        .map_err(LineReadError::Io)
}

fn read_line_limited(
    reader: &mut BufReader<TcpStream>,
    max_bytes: usize,
    deadline: Instant,
) -> Result<Option<ReadLineResult>, LineReadError> {
    let mut out = Vec::with_capacity(max_bytes.min(256));
    let mut ended_with_lf = false;

    loop {
        if Instant::now() >= deadline {
            return Err(LineReadError::TimedOut);
        }
        set_remaining_read_timeout(reader.get_ref(), deadline)?;

        let avail = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err)
                if matches!(err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
            {
                return Err(LineReadError::TimedOut);
            }
            Err(err) => return Err(LineReadError::Io(err)),
        };

        if avail.is_empty() {
            break;
        }

        if let Some(nl_pos) = avail.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            if out.len().saturating_add(take) > max_bytes {
                return Err(LineReadError::TooLong);
            }
            out.extend_from_slice(&avail[..take]);
            reader.consume(take);
            ended_with_lf = true;
            break;
        } else {
            let avail_len = avail.len();
            if out.len().saturating_add(avail_len) > max_bytes {
                return Err(LineReadError::TooLong);
            }
            out.extend_from_slice(avail);
            reader.consume(avail_len);
        }
    }

    if out.is_empty() {
        return Ok(None);
    }
    let byte_len = out.len();
    let line = String::from_utf8(out).map_err(|_| LineReadError::InvalidUtf8)?;
    Ok(Some(ReadLineResult {
        line,
        byte_len,
        ended_with_lf,
    }))
}

fn is_valid_http_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn is_valid_http_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(is_valid_http_token_byte)
}

fn trim_http_ows(s: &str) -> &str {
    s.trim_matches(|c| c == ' ' || c == '\t')
}

fn has_http_ctl_bytes(s: &str) -> bool {
    s.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
}

fn parse_query_string(raw: &str) -> Vec<(String, String)> {
    raw.split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (
                percent_decode_query_component(k),
                percent_decode_query_component(v),
            ),
            None => (percent_decode_query_component(pair), String::new()),
        })
        .collect()
}

fn read_http_head(
    reader: &mut BufReader<TcpStream>,
    head_deadline: Instant,
) -> Result<Option<HttpRequestHead>, HttpError> {
    let req_line_res = match read_line_limited(reader, WIFI_MAX_REQUEST_LINE_BYTES, head_deadline) {
        Ok(Some(r)) => r,
        Ok(None) => return Ok(None),
        Err(LineReadError::TooLong) => {
            return Err(HttpError::new(
                414,
                "URI Too Long",
                "Request line exceeds maximum length",
            ));
        }
        Err(LineReadError::TimedOut) => {
            return Err(HttpError::new(
                408,
                "Request Timeout",
                "Timed out reading request line",
            ));
        }
        Err(LineReadError::InvalidUtf8) => {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Invalid UTF-8 in request line",
            ));
        }
        Err(LineReadError::Io(err)) => {
            return Err(HttpError::new(
                400,
                "Bad Request",
                format!("Failed to read request line: {err}"),
            ));
        }
    };

    if !req_line_res.ended_with_lf {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Incomplete HTTP request line",
        ));
    }

    let Some(stripped_req) = req_line_res.line.strip_suffix("\r\n") else {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "HTTP request line must end with CRLF",
        ));
    };
    if stripped_req.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Malformed request line",
        ));
    }

    let parts: Vec<&str> = stripped_req.split(' ').collect();
    if parts.len() != 3 {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Invalid HTTP request line format",
        ));
    }
    let method_raw = parts[0];
    let target = parts[1];
    let version = parts[2];

    if !is_valid_http_token(method_raw)
        || !target.starts_with('/')
        || target.chars().any(|c| c.is_control() || c.is_whitespace())
        || !matches!(version, "HTTP/1.1" | "HTTP/1.0")
    {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Invalid HTTP method, target, or version",
        ));
    }

    let method = method_raw.to_ascii_uppercase();
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };
    let path = percent_decode(raw_path);
    let query = parse_query_string(raw_query);

    let mut headers: Vec<(String, String)> = Vec::new();
    let mut total_header_bytes: usize = 0;
    let mut host_count: usize = 0;
    let mut cl_count: usize = 0;
    let mut content_length: Option<u64> = None;
    let mut te_count: usize = 0;
    let mut te_value: Option<String> = None;
    let mut expect_continue = false;

    loop {
        let line_res = match read_line_limited(reader, WIFI_MAX_HEADER_LINE_BYTES, head_deadline) {
            Ok(Some(r)) => r,
            Ok(None) => {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Unexpected EOF while reading headers",
                ));
            }
            Err(LineReadError::TooLong) => {
                return Err(HttpError::new(
                    431,
                    "Request Header Fields Too Large",
                    "Header line exceeds maximum length",
                ));
            }
            Err(LineReadError::TimedOut) => {
                return Err(HttpError::new(
                    408,
                    "Request Timeout",
                    "Timed out reading request headers",
                ));
            }
            Err(LineReadError::InvalidUtf8) => {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Invalid UTF-8 in header",
                ));
            }
            Err(LineReadError::Io(err)) => {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    format!("Failed to read headers: {err}"),
                ));
            }
        };

        if !line_res.ended_with_lf {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Incomplete HTTP header line",
            ));
        }

        total_header_bytes = total_header_bytes.saturating_add(line_res.byte_len);
        if total_header_bytes > WIFI_MAX_TOTAL_HEADER_BYTES {
            return Err(HttpError::new(
                431,
                "Request Header Fields Too Large",
                "Total headers exceed maximum size",
            ));
        }

        let Some(trimmed) = line_res.line.strip_suffix("\r\n") else {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "HTTP header line must end with CRLF",
            ));
        };
        if trimmed.is_empty() {
            break;
        }
        if has_http_ctl_bytes(trimmed) {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Header contains forbidden control characters",
            ));
        }

        if headers.len() >= WIFI_MAX_HEADER_COUNT {
            return Err(HttpError::new(
                431,
                "Request Header Fields Too Large",
                "Too many HTTP headers",
            ));
        }

        let Some((raw_key, raw_val)) = trimmed.split_once(':') else {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Malformed HTTP header line",
            ));
        };
        // RFC 9112: no whitespace allowed between header field name and colon.
        if !is_valid_http_token(raw_key) {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Invalid HTTP header name",
            ));
        }
        if has_http_ctl_bytes(raw_val) {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Invalid HTTP header value",
            ));
        }
        let val = trim_http_ows(raw_val);

        if raw_key.eq_ignore_ascii_case("host") {
            host_count += 1;
            if host_count > 1 {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Duplicate Host header",
                ));
            }
        } else if raw_key.eq_ignore_ascii_case("content-length") {
            cl_count += 1;
            if cl_count > 1 {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Duplicate Content-Length header",
                ));
            }
            if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Invalid Content-Length header",
                ));
            }
            let parsed = val.parse::<u64>().map_err(|_| {
                HttpError::new(400, "Bad Request", "Content-Length overflow")
            })?;
            content_length = Some(parsed);
        } else if raw_key.eq_ignore_ascii_case("transfer-encoding") {
            te_count += 1;
            if te_count > 1 {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Duplicate Transfer-Encoding header",
                ));
            }
            te_value = Some(val.to_string());
        } else if raw_key.eq_ignore_ascii_case("expect")
            && val.to_ascii_lowercase().contains("100-continue")
        {
            expect_continue = true;
        }

        headers.push((raw_key.to_string(), val.to_string()));
    }

    // Strict RFC 9112 framing: NEVER accept both Transfer-Encoding and Content-Length.
    if te_count > 0 && cl_count > 0 {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Conflicting Transfer-Encoding and Content-Length headers",
        ));
    }

    let framing = if let Some(te) = te_value {
        let te_trimmed = trim_http_ows(&te);
        if te_trimmed.is_empty() || !te_trimmed.bytes().all(is_valid_http_token_byte) {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Invalid Transfer-Encoding header",
            ));
        }
        let lower = te_trimmed.to_ascii_lowercase();
        if lower == "chunked" {
            BodyFraming::Chunked
        } else {
            return Err(HttpError::new(
                501,
                "Not Implemented",
                "Unsupported Transfer-Encoding",
            ));
        }
    } else if let Some(cl) = content_length {
        BodyFraming::ContentLength(cl)
    } else {
        BodyFraming::None
    };

    Ok(Some(HttpRequestHead {
        method,
        path,
        query,
        headers,
        framing,
        expect_continue,
    }))
}

fn verify_wifi_auth(head: &HttpRequestHead, ctx: &WifiSessionContext) -> bool {
    let auth_headers: Vec<&str> = head.headers_named("authorization").collect();
    let token_headers: Vec<&str> = head.headers_named("x-rs-wifi-token").collect();
    if auth_headers.len() > 1 || token_headers.len() > 1 {
        return false;
    }

    if let Some(&token_val) = token_headers.first() {
        return !token_val.is_empty()
            && security::constant_time_eq(token_val.as_bytes(), ctx.auth_token.as_bytes());
    }

    if let Some(&auth_val) = auth_headers.first() {
        let mut parts = auth_val.split_ascii_whitespace();
        let Some(scheme) = parts.next() else {
            return false;
        };
        let Some(b64_part) = parts.next() else {
            return false;
        };
        if parts.next().is_some() || !scheme.eq_ignore_ascii_case("basic") || b64_part.len() > 512 {
            return false;
        }
        let Ok(decoded) = BASE64_STANDARD.decode(b64_part) else {
            return false;
        };
        let Ok(creds) = std::str::from_utf8(&decoded) else {
            return false;
        };
        let Some((user, pass)) = creds.split_once(':') else {
            return false;
        };
        let pass_ok = security::constant_time_eq(pass.as_bytes(), ctx.auth_token.as_bytes());
        return (user == WIFI_AUTH_USERNAME || user.is_empty()) && pass_ok;
    }

    false
}

fn normalize_http_host_default_port(authority: &str) -> &str {
    let trimmed = trim_http_ows(authority);
    // Strip default `:80` suffix (avoid stripping bare `:80` or unbracketed IPv6).
    if let Some(prefix) = trimmed.strip_suffix(":80") {
        if !prefix.is_empty() && (!prefix.contains(':') || prefix.ends_with(']')) {
            return prefix;
        }
    }
    trimmed
}

fn verify_upload_origin_and_csrf_header(
    head: &HttpRequestHead,
    ctx: &WifiSessionContext,
    is_multipart: bool,
) -> Result<bool, HttpError> {
    for sfs in head.headers_named("sec-fetch-site") {
        let lower = trim_http_ows(sfs).to_ascii_lowercase();
        if !matches!(lower.as_str(), "same-origin" | "none") {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Cross-site upload blocked by Sec-Fetch-Site policy",
            ));
        }
    }

    let origins: Vec<&str> = head.headers_named("origin").collect();
    if origins.len() > 1 {
        return Err(HttpError::new(
            403,
            "Forbidden",
            "Duplicate Origin header rejected",
        ));
    }
    if let Some(&origin) = origins.first() {
        let trimmed = trim_http_ows(origin);
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Null or empty Origin header rejected",
            ));
        }
        if !trimmed
            .as_bytes()
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"http://"))
        {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Origin scheme mismatch",
            ));
        }
        let origin_auth = &trimmed[7..];
        if origin_auth.is_empty()
            || origin_auth
                .chars()
                .any(|c| c.is_whitespace() || matches!(c, '/' | '\\' | '?' | '#' | '@'))
        {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Malformed Origin authority",
            ));
        }
        let Some(host) = head.header("host") else {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Missing Host header for Origin verification",
            ));
        };
        let norm_origin = normalize_http_host_default_port(origin_auth);
        let norm_host = normalize_http_host_default_port(host);
        if !norm_origin.eq_ignore_ascii_case(norm_host) {
            return Err(HttpError::new(
                403,
                "Forbidden",
                "Cross-origin upload rejected",
            ));
        }
    }

    let csrf_headers: Vec<&str> = head.headers_named("x-rs-wifi-csrf").collect();
    if csrf_headers.len() > 1 {
        return Err(HttpError::new(
            403,
            "Forbidden",
            "Duplicate CSRF token header",
        ));
    }
    if let Some(&token) = csrf_headers.first() {
        if security::constant_time_eq(token.as_bytes(), ctx.csrf_token.as_bytes()) {
            return Ok(true);
        }
        return Err(HttpError::new(403, "Forbidden", "Invalid CSRF token"));
    }

    if !is_multipart {
        return Err(HttpError::new(
            403,
            "Forbidden",
            "Missing X-RS-Wifi-Csrf header",
        ));
    }

    Ok(false)
}

enum BodyReadError {
    BadFraming(String),
    PayloadTooLarge,
    TimedOut,
    Io(io::Error),
}

impl From<BodyReadError> for HttpError {
    fn from(err: BodyReadError) -> Self {
        match err {
            BodyReadError::BadFraming(msg) => HttpError::new(400, "Bad Request", msg),
            BodyReadError::PayloadTooLarge => HttpError::new(
                413,
                "Payload Too Large",
                "Upload exceeds maximum allowed size",
            ),
            BodyReadError::TimedOut => {
                HttpError::new(408, "Request Timeout", "Upload timed out")
            }
            BodyReadError::Io(e) => HttpError::new(400, "Bad Request", format!("I/O error: {e}")),
        }
    }
}

struct HttpBodyReader<'a> {
    reader: &'a mut BufReader<TcpStream>,
    framing: BodyFraming,
    deadline: Instant,
    max_bytes: u64,
    total_read: u64,
    cl_remaining: u64,
    chunk_remaining: u64,
    eof: bool,
}

impl<'a> HttpBodyReader<'a> {
    fn new(
        reader: &'a mut BufReader<TcpStream>,
        framing: BodyFraming,
        deadline: Instant,
        max_bytes: u64,
    ) -> Self {
        let cl_remaining = match framing {
            BodyFraming::ContentLength(len) => len,
            _ => 0,
        };
        let eof = matches!(framing, BodyFraming::None)
            || matches!(framing, BodyFraming::ContentLength(0));
        Self {
            reader,
            framing,
            deadline,
            max_bytes,
            total_read: 0,
            cl_remaining,
            chunk_remaining: 0,
            eof,
        }
    }

    fn read_exact_with_deadline(&mut self, mut buf: &mut [u8]) -> Result<(), BodyReadError> {
        while !buf.is_empty() {
            if Instant::now() >= self.deadline {
                return Err(BodyReadError::TimedOut);
            }
            set_remaining_read_timeout(self.reader.get_ref(), self.deadline).map_err(|e| {
                match e {
                    LineReadError::TimedOut => BodyReadError::TimedOut,
                    LineReadError::Io(ioe) => BodyReadError::Io(ioe),
                    _ => BodyReadError::BadFraming("Read timeout error".to_string()),
                }
            })?;
            match self.reader.read(buf) {
                Ok(0) => {
                    return Err(BodyReadError::BadFraming(
                        "Unexpected EOF while reading body".to_string(),
                    ));
                }
                Ok(n) => {
                    let tmp = buf;
                    buf = &mut tmp[n..];
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err)
                    if matches!(err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
                {
                    return Err(BodyReadError::TimedOut);
                }
                Err(err) => return Err(BodyReadError::Io(err)),
            }
        }
        Ok(())
    }

    fn read_chunk(&mut self, dst: &mut [u8]) -> Result<usize, BodyReadError> {
        if self.eof || dst.is_empty() {
            return Ok(0);
        }
        if Instant::now() >= self.deadline {
            return Err(BodyReadError::TimedOut);
        }

        match self.framing {
            BodyFraming::None => {
                self.eof = true;
                Ok(0)
            }
            BodyFraming::ContentLength(_) => {
                if self.cl_remaining == 0 {
                    self.eof = true;
                    return Ok(0);
                }
                set_remaining_read_timeout(self.reader.get_ref(), self.deadline).map_err(|e| {
                    match e {
                        LineReadError::TimedOut => BodyReadError::TimedOut,
                        LineReadError::Io(ioe) => BodyReadError::Io(ioe),
                        _ => BodyReadError::BadFraming("Read timeout error".to_string()),
                    }
                })?;
                let to_read = (dst.len() as u64).min(self.cl_remaining) as usize;
                loop {
                    match self.reader.read(&mut dst[..to_read]) {
                        Ok(0) => {
                            return Err(BodyReadError::BadFraming(
                                "Unexpected EOF before Content-Length satisfied".to_string(),
                            ));
                        }
                        Ok(n) => {
                            self.cl_remaining -= n as u64;
                            self.total_read = self.total_read.saturating_add(n as u64);
                            if self.total_read > self.max_bytes {
                                return Err(BodyReadError::PayloadTooLarge);
                            }
                            if self.cl_remaining == 0 {
                                self.eof = true;
                            }
                            return Ok(n);
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(err)
                            if matches!(
                                err.kind(),
                                ErrorKind::TimedOut | ErrorKind::WouldBlock
                            ) =>
                        {
                            return Err(BodyReadError::TimedOut);
                        }
                        Err(err) => return Err(BodyReadError::Io(err)),
                    }
                }
            }
            BodyFraming::Chunked => {
                if self.chunk_remaining == 0 {
                    let size_line = match read_line_limited(
                        self.reader,
                        WIFI_MAX_CHUNK_LINE_BYTES,
                        self.deadline,
                    ) {
                        Ok(Some(r)) => r,
                        Ok(None) => {
                            return Err(BodyReadError::BadFraming(
                                "Unexpected EOF reading chunk size".to_string(),
                            ));
                        }
                        Err(LineReadError::TimedOut) => return Err(BodyReadError::TimedOut),
                        Err(_) => {
                            return Err(BodyReadError::BadFraming(
                                "Invalid chunk size line".to_string(),
                            ));
                        }
                    };
                    let Some(without_crlf) = size_line.line.strip_suffix("\r\n") else {
                        return Err(BodyReadError::BadFraming(
                            "Chunk size line missing CRLF".to_string(),
                        ));
                    };
                    if has_http_ctl_bytes(without_crlf) {
                        return Err(BodyReadError::BadFraming(
                            "Chunk size line contains forbidden control characters".to_string(),
                        ));
                    }
                    let size_raw = without_crlf.split(';').next().unwrap_or("");
                    if size_raw.is_empty() || !size_raw.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(BodyReadError::BadFraming(
                            "Invalid hexadecimal chunk size".to_string(),
                        ));
                    }
                    let chunk_size = u64::from_str_radix(size_raw, 16).map_err(|_| {
                        BodyReadError::BadFraming("Chunk size overflow".to_string())
                    })?;

                    if chunk_size == 0 {
                        // Drain bounded trailer section ending with empty CRLF line.
                        let mut trailer_lines = 0usize;
                        loop {
                            let tline = match read_line_limited(
                                self.reader,
                                WIFI_MAX_HEADER_LINE_BYTES,
                                self.deadline,
                            ) {
                                Ok(Some(r)) => r,
                                Ok(None) => {
                                    return Err(BodyReadError::BadFraming(
                                        "Unexpected EOF in chunk trailers".to_string(),
                                    ));
                                }
                                Err(LineReadError::TimedOut) => {
                                    return Err(BodyReadError::TimedOut);
                                }
                                Err(_) => {
                                    return Err(BodyReadError::BadFraming(
                                        "Invalid chunk trailer line".to_string(),
                                    ));
                                }
                            };
                            let Some(stripped) = tline.line.strip_suffix("\r\n") else {
                                return Err(BodyReadError::BadFraming(
                                    "Chunk trailer missing CRLF".to_string(),
                                ));
                            };
                            if stripped.is_empty() {
                                break;
                            }
                            if has_http_ctl_bytes(stripped) {
                                return Err(BodyReadError::BadFraming(
                                    "Chunk trailer contains forbidden control characters"
                                        .to_string(),
                                ));
                            }
                            trailer_lines += 1;
                            if trailer_lines > WIFI_MAX_TRAILER_LINES {
                                return Err(BodyReadError::BadFraming(
                                    "Too many chunk trailers".to_string(),
                                ));
                            }
                        }
                        self.eof = true;
                        return Ok(0);
                    }

                    let projected = self.total_read.checked_add(chunk_size);
                    if projected.is_none_or(|p| p > self.max_bytes) {
                        return Err(BodyReadError::PayloadTooLarge);
                    }
                    self.chunk_remaining = chunk_size;
                }

                set_remaining_read_timeout(self.reader.get_ref(), self.deadline).map_err(|e| {
                    match e {
                        LineReadError::TimedOut => BodyReadError::TimedOut,
                        LineReadError::Io(ioe) => BodyReadError::Io(ioe),
                        _ => BodyReadError::BadFraming("Read timeout error".to_string()),
                    }
                })?;

                let to_read = (dst.len() as u64).min(self.chunk_remaining) as usize;
                let n = loop {
                    match self.reader.read(&mut dst[..to_read]) {
                        Ok(0) => {
                            return Err(BodyReadError::BadFraming(
                                "Unexpected EOF inside chunk data".to_string(),
                            ));
                        }
                        Ok(n) => break n,
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(err)
                            if matches!(
                                err.kind(),
                                ErrorKind::TimedOut | ErrorKind::WouldBlock
                            ) =>
                        {
                            return Err(BodyReadError::TimedOut);
                        }
                        Err(err) => return Err(BodyReadError::Io(err)),
                    }
                };
                self.chunk_remaining -= n as u64;
                self.total_read = self.total_read.saturating_add(n as u64);
                if self.chunk_remaining == 0 {
                    let mut crlf = [0u8; 2];
                    self.read_exact_with_deadline(&mut crlf)?;
                    if &crlf != b"\r\n" {
                        return Err(BodyReadError::BadFraming(
                            "Missing CRLF after chunk payload".to_string(),
                        ));
                    }
                }
                Ok(n)
            }
        }
    }
}

fn resolve_safe_subpath(root_canon: &Path, rel: &str) -> Result<(PathBuf, String), u16> {
    if rel.contains('\0') {
        return Err(403);
    }
    let replaced = rel.replace('\\', "/");
    let mut clean_parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => return Err(403),
            other => clean_parts.push(other),
        }
    }
    let mut candidate = root_canon.to_path_buf();
    for part in &clean_parts {
        candidate.push(part);
    }
    let canon = fs::canonicalize(&candidate).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            404u16
        } else {
            403u16
        }
    })?;
    if !canon.starts_with(root_canon) {
        return Err(403);
    }
    let display_rel = if clean_parts.is_empty() {
        String::new()
    } else {
        clean_parts.join("/")
    };
    Ok((canon, display_rel))
}

fn is_wifi_temp_name(name: &str) -> bool {
    name.starts_with(WIFI_TEMP_PREFIX) && name.ends_with(WIFI_TEMP_SUFFIX)
}

fn sanitize_upload_filename(raw: &str) -> Option<String> {
    if security::contains_control_chars(raw) {
        return None;
    }
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || is_wifi_temp_name(trimmed)
    {
        return None;
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Some(trimmed.to_string()),
        _ => None,
    }
}

fn sanitize_content_disposition_filename(raw: &str) -> (String, String) {
    let mut ascii_safe = String::with_capacity(raw.len().min(255));
    for ch in raw.chars() {
        if matches!(ch, '\r' | '\n' | '\0') {
            continue;
        }
        let mapped = if ch.is_ascii()
            && !ch.is_ascii_control()
            && !matches!(ch, '"' | '\\' | ';' | '/')
        {
            ch
        } else {
            '_'
        };
        if ascii_safe.len() >= 255 {
            break;
        }
        ascii_safe.push(mapped);
    }
    if ascii_safe.trim().is_empty() || ascii_safe == "." || ascii_safe == ".." {
        ascii_safe = "download.bin".to_string();
    }

    let cleaned_utf8: String = raw
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\'))
        .take(255)
        .collect();
    let utf8_name = if cleaned_utf8.trim().is_empty() {
        "download.bin"
    } else {
        cleaned_utf8.as_str()
    };
    let encoded = percent_encode_segment(utf8_name);
    (ascii_safe, encoded)
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_human_size(size: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let s = size as f64;
    if s >= GB {
        format!("{:.2} ГБ", s / GB)
    } else if s >= MB {
        format!("{:.2} МБ", s / MB)
    } else if s >= KB {
        format!("{:.1} КБ", s / KB)
    } else {
        format!("{size} Б")
    }
}

fn write_http_response_headers(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    content_length: u64,
    csp: &str,
    extra_headers: &[(&str, String)],
) -> io::Result<()> {
    if security::contains_crlf_or_nul(reason)
        || security::contains_crlf_or_nul(content_type)
        || security::contains_crlf_or_nul(csp)
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Refusing to emit HTTP response header containing CR/LF/NUL",
        ));
    }
    for (k, v) in extra_headers {
        if !is_valid_http_token(k) || security::contains_crlf_or_nul(v) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Refusing to emit malformed HTTP response header",
            ));
        }
    }

    let mut header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {content_length}\r\n\
         Connection: close\r\n\
         X-Content-Type-Options: nosniff\r\n\
         X-Frame-Options: DENY\r\n\
         Referrer-Policy: no-referrer\r\n\
         Cache-Control: no-store\r\n\
         Cross-Origin-Resource-Policy: same-origin\r\n\
         Content-Security-Policy: {csp}\r\n"
    );
    for (k, v) in extra_headers {
        header.push_str(k);
        header.push_str(": ");
        header.push_str(v);
        header.push_str("\r\n");
    }
    header.push_str("\r\n");
    stream.write_all(header.as_bytes())
}

fn send_http_response_with_csp(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    csp: &str,
    extra_headers: &[(&str, String)],
    body: &[u8],
) -> io::Result<()> {
    write_http_response_headers(
        stream,
        status,
        reason,
        content_type,
        body.len() as u64,
        csp,
        extra_headers,
    )?;
    stream.write_all(body)?;
    stream.flush()
}

fn send_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    extra_headers: &[(&str, String)],
    body: &[u8],
) -> io::Result<()> {
    send_http_response_with_csp(
        stream,
        status,
        reason,
        content_type,
        WIFI_DEFAULT_CSP,
        extra_headers,
        body,
    )
}

fn send_http_error(stream: &mut TcpStream, err: &HttpError) -> io::Result<()> {
    send_http_response(
        stream,
        err.status,
        err.reason,
        "text/plain; charset=utf-8",
        &[],
        err.message.as_bytes(),
    )
}

fn render_wifi_browser_html(
    root_canon: &Path,
    dir_path: &Path,
    display_rel: &str,
    csrf_token: &str,
    style_nonce: &str,
) -> io::Result<String> {
    let mut rows: Vec<(bool, String, u64)> = Vec::new();
    for entry_res in fs::read_dir(dir_path)? {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_wifi_temp_name(&name) {
            continue;
        }
        let path = entry.path();
        let lmeta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let meta = if lmeta.file_type().is_symlink() {
            let Ok(canon) = fs::canonicalize(&path) else {
                continue;
            };
            if !canon.starts_with(root_canon) {
                continue;
            }
            match fs::metadata(&canon) {
                Ok(m) => m,
                Err(_) => continue,
            }
        } else {
            lmeta
        };
        rows.push((meta.is_dir(), name, if meta.is_dir() { 0 } else { meta.len() }));
    }
    rows.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()))
    });

    let encoded_dir = percent_encode_path(&format!("/{display_rel}"));
    let encoded_dir_param = encoded_dir.trim_start_matches('/');
    let display_path = if display_rel.is_empty() {
        "/".to_string()
    } else {
        format!("/{display_rel}")
    };

    let mut list_html = String::new();
    if !display_rel.is_empty() {
        let parent_rel = match display_rel.rfind('/') {
            Some(idx) => &display_rel[..idx],
            None => "",
        };
        let parent_href = if parent_rel.is_empty() {
            "/".to_string()
        } else {
            format!(
                "/?path={}",
                percent_encode_path(&format!("/{parent_rel}")).trim_start_matches('/')
            )
        };
        list_html.push_str(&format!(
            r#"<a class="row" href="{parent_href}"><span class="icon">⬆️</span><span class="name">.. (Назад)</span><span class="size">Папка</span></a>"#
        ));
    }

    if rows.is_empty() {
        list_html.push_str(
            r#"<div class="empty">Папка пуста. Загрузите файлы через форму выше.</div>"#,
        );
    } else {
        for (is_dir, name, size) in rows {
            let child_rel = if display_rel.is_empty() {
                name.clone()
            } else {
                format!("{display_rel}/{name}")
            };
            let encoded_child = percent_encode_path(&format!("/{child_rel}"));
            let encoded_child_param = encoded_child.trim_start_matches('/');
            let safe_name = html_escape(&name);
            if is_dir {
                list_html.push_str(&format!(
                    r#"<a class="row" href="/?path={encoded_child_param}"><span class="icon">📁</span><span class="name">{safe_name}</span><span class="size">Папка</span></a>"#
                ));
            } else {
                let human_size = format_human_size(size);
                list_html.push_str(&format!(
                    r#"<a class="row" href="/download?path={encoded_child_param}"><span class="icon">📄</span><span class="name">{safe_name}</span><span class="size">{human_size}</span></a>"#
                ));
            }
        }
    }

    let safe_path = html_escape(&display_path);
    let safe_csrf = html_escape(csrf_token);
    Ok(format!(
        r#"<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RS Manager — Удалённое управление (Wi-Fi)</title>
<style nonce="{style_nonce}">
:root {{
  --bg: #0f1419;
  --surface: #182028;
  --surface-2: #222c37;
  --primary: #8ab4f8;
  --on-primary: #062e6f;
  --text: #e6edf3;
  --muted: #9aa7b5;
  --border: #2c3846;
}}
* {{ box-sizing: border-box; }}
body {{
  margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: var(--bg); color: var(--text); padding: 24px 16px;
}}
.container {{ max-width: 880px; margin: 0 auto; }}
.header {{
  background: var(--surface); border: 1px solid var(--border); border-radius: 20px;
  padding: 20px 24px; margin-bottom: 16px;
}}
h1 {{ margin: 0 0 6px; font-size: 20px; font-weight: 600; }}
.path {{ color: var(--primary); font-family: ui-monospace, SFMono-Regular, monospace; font-size: 14px; }}
.upload-card {{
  background: var(--surface); border: 1px solid var(--border); border-radius: 20px;
  padding: 16px 24px; margin-bottom: 16px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap;
}}
input[type=file] {{ color: var(--text); flex: 1; min-width: 200px; }}
button {{
  background: var(--primary); color: var(--on-primary); border: none; border-radius: 999px;
  padding: 10px 20px; font-weight: 600; cursor: pointer;
}}
button:hover {{ filter: brightness(1.08); }}
.list {{
  background: var(--surface); border: 1px solid var(--border); border-radius: 20px; overflow: hidden;
}}
.row {{
  display: flex; align-items: center; gap: 12px; padding: 14px 20px; text-decoration: none;
  color: var(--text); border-bottom: 1px solid var(--border);
}}
.row:last-child {{ border-bottom: none; }}
.row:hover {{ background: var(--surface-2); }}
.icon {{ font-size: 18px; width: 24px; text-align: center; }}
.name {{ flex: 1; word-break: break-all; }}
.size {{ color: var(--muted); font-size: 13px; white-space: nowrap; }}
.empty {{ padding: 28px; text-align: center; color: var(--muted); }}
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>RS Manager — Удалённое управление</h1>
    <div class="path">Текущая папка: {safe_path}</div>
  </div>
  <form class="upload-card" action="/upload?path={encoded_dir_param}" method="post" enctype="multipart/form-data">
    <input type="hidden" name="_csrf" value="{safe_csrf}">
    <input type="file" name="file" required>
    <button type="submit">Загрузить файл</button>
  </form>
  <div class="list">{list_html}</div>
</div>
</body>
</html>"#
    ))
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn extract_boundary(content_type: &str) -> Option<String> {
    for param in content_type.split(';') {
        let trimmed = param.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let boundary = v.trim().trim_matches('"');
                if !boundary.is_empty()
                    && boundary.len() <= 128
                    && !security::contains_control_chars(boundary)
                {
                    return Some(boundary.to_string());
                }
            }
        }
    }
    None
}

fn split_semicolon_params(value: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let bytes = value.as_bytes();
    let mut start = 0usize;
    let mut in_quotes = false;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                in_quotes = !in_quotes;
                i += 1;
            }
            b'\\' if in_quotes && i + 1 < bytes.len() => {
                let next_len = value[i + 1..].chars().next().map_or(0, char::len_utf8);
                i += 1 + next_len;
            }
            b';' if !in_quotes => {
                parts.push(&value[start..i]);
                start = i + 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    parts.push(&value[start..]);
    parts
}

fn unquote_param_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix('"') {
        let inner = after_open.strip_suffix('"')?;
        Some(inner.to_string())
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_content_disposition(header_bytes: &[u8]) -> Result<(Option<String>, Option<String>), HttpError> {
    let headers_str = std::str::from_utf8(header_bytes).map_err(|_| {
        HttpError::new(400, "Bad Request", "Invalid UTF-8 in multipart part headers")
    })?;
    let mut part_name: Option<String> = None;
    let mut part_filename: Option<String> = None;

    for line in headers_str.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        if !k.trim().eq_ignore_ascii_case("content-disposition") {
            continue;
        }
        let mut params = split_semicolon_params(v.trim()).into_iter();
        let Some(disp_type) = params.next() else {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Missing Content-Disposition type",
            ));
        };
        if !disp_type.trim().eq_ignore_ascii_case("form-data") {
            continue;
        }
        for param in params {
            let trimmed = param.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some((pk, pv)) = trimmed.split_once('=') {
                let pk_trimmed = pk.trim();
                let val = unquote_param_value(pv).ok_or_else(|| {
                    HttpError::new(400, "Bad Request", "Malformed Content-Disposition parameter")
                })?;
                if pk_trimmed.eq_ignore_ascii_case("name") {
                    part_name = Some(val);
                } else if pk_trimmed.eq_ignore_ascii_case("filename") {
                    part_filename = Some(val);
                }
            }
        }
    }

    Ok((part_name, part_filename))
}

fn create_wifi_staging_file(target_dir: &Path) -> Result<(File, TempPathGuard), HttpError> {
    for _ in 0..16 {
        let name = format!(
            "{WIFI_TEMP_PREFIX}{}{WIFI_TEMP_SUFFIX}",
            security::generate_random_token_hex(8)
        );
        let path = target_dir.join(name);
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(file) => return Ok((file, TempPathGuard::new(path))),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(HttpError::new(
                    500,
                    "Internal Server Error",
                    format!("Failed to create staging upload file: {err}"),
                ));
            }
        }
    }
    Err(HttpError::new(
        500,
        "Internal Server Error",
        "Failed to allocate staging upload file",
    ))
}

fn check_wifi_upload_dest(dest: &Path) -> Result<(), HttpError> {
    match fs::symlink_metadata(dest) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                Err(HttpError::new(
                    403,
                    "Forbidden",
                    "Refusing to overwrite symlink target",
                ))
            } else {
                Err(HttpError::new(
                    409,
                    "Conflict",
                    "Destination file already exists",
                ))
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(HttpError::new(
            403,
            "Forbidden",
            format!("Cannot inspect upload destination: {err}"),
        )),
    }
}

fn commit_staged_upload(
    root_canon: &Path,
    target_dir: &Path,
    filename: &str,
    tmp_file: &mut File,
    tmp_guard: &TempPathGuard,
) -> Result<(), HttpError> {
    let dir_canon = fs::canonicalize(target_dir).map_err(|_| {
        HttpError::new(403, "Forbidden", "Upload directory no longer accessible")
    })?;
    if !dir_canon.starts_with(root_canon) || !dir_canon.is_dir() {
        return Err(HttpError::new(
            403,
            "Forbidden",
            "Upload directory escapes shared root",
        ));
    }

    let dest = dir_canon.join(filename);
    check_wifi_upload_dest(&dest)?;

    tmp_file.flush().map_err(|err| {
        HttpError::new(
            500,
            "Internal Server Error",
            format!("Failed to flush staged upload: {err}"),
        )
    })?;

    // Fast atomic path: `hard_link` never follows symlinks and never overwrites existing `dest`.
    match fs::hard_link(tmp_guard.path(), &dest) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            check_wifi_upload_dest(&dest)?;
            Err(HttpError::new(
                409,
                "Conflict",
                "Destination file already exists",
            ))
        }
        Err(_) => {
            // Android FUSE / vfat fallback where hard links are unsupported:
            // `create_new(true)` (`O_CREAT | O_EXCL`) never follows symlinks and never overwrites.
            let mut dest_file = match OpenOptions::new().write(true).create_new(true).open(&dest) {
                Ok(f) => f,
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                    check_wifi_upload_dest(&dest)?;
                    return Err(HttpError::new(
                        409,
                        "Conflict",
                        "Destination file already exists",
                    ));
                }
                Err(err) => {
                    return Err(HttpError::new(
                        500,
                        "Internal Server Error",
                        format!("Failed to create destination file: {err}"),
                    ));
                }
            };
            let mut dest_guard = TempPathGuard::new(dest);
            tmp_file.seek(SeekFrom::Start(0)).map_err(|err| {
                HttpError::new(
                    500,
                    "Internal Server Error",
                    format!("Failed to rewind staged upload: {err}"),
                )
            })?;
            io::copy(tmp_file, &mut dest_file).map_err(|err| {
                HttpError::new(
                    500,
                    "Internal Server Error",
                    format!("Failed to write upload destination: {err}"),
                )
            })?;
            dest_file.flush().map_err(|err| {
                HttpError::new(
                    500,
                    "Internal Server Error",
                    format!("Failed to flush destination file: {err}"),
                )
            })?;
            dest_guard.disarm();
            Ok(())
        }
    }
}

fn fill_buf_at_least(
    body_reader: &mut HttpBodyReader<'_>,
    buf: &mut Vec<u8>,
    scratch: &mut [u8],
    min_bytes: usize,
    eof: &mut bool,
) -> Result<(), HttpError> {
    while buf.len() < min_bytes && !*eof {
        let n = body_reader.read_chunk(scratch)?;
        if n == 0 {
            *eof = true;
            break;
        }
        buf.extend_from_slice(&scratch[..n]);
    }
    Ok(())
}

fn find_part_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    let crlf = find_subsequence(buf, b"\r\n\r\n");
    let lf = find_subsequence(buf, b"\n\n");
    match (crlf, lf) {
        (Some(a), Some(b)) => {
            if a <= b {
                Some((a, 4))
            } else {
                Some((b, 2))
            }
        }
        (Some(a), None) => Some((a, 4)),
        (None, Some(b)) => Some((b, 2)),
        (None, None) => None,
    }
}

enum MultipartSink<'a> {
    File { file: &'a mut File, written: u64 },
    BoundedField { out: Vec<u8>, max_len: usize },
    Discard,
}

impl MultipartSink<'_> {
    fn is_bounded_field(&self) -> bool {
        matches!(self, MultipartSink::BoundedField { .. })
    }

    fn write_bytes(&mut self, data: &[u8]) -> Result<(), HttpError> {
        if data.is_empty() {
            return Ok(());
        }
        match self {
            MultipartSink::File { file, written } => {
                file.write_all(data).map_err(|err| {
                    HttpError::new(
                        500,
                        "Internal Server Error",
                        format!("Failed writing staged upload: {err}"),
                    )
                })?;
                *written = written.saturating_add(data.len() as u64);
                Ok(())
            }
            MultipartSink::BoundedField { out, max_len } => {
                if out.len().saturating_add(data.len()) > *max_len {
                    return Err(HttpError::new(
                        403,
                        "Forbidden",
                        "Invalid CSRF token field",
                    ));
                }
                out.extend_from_slice(data);
                Ok(())
            }
            MultipartSink::Discard => Ok(()),
        }
    }
}

fn stream_part_until_boundary(
    body_reader: &mut HttpBodyReader<'_>,
    buf: &mut Vec<u8>,
    scratch: &mut [u8],
    dash_boundary: &[u8],
    eof: &mut bool,
    sink: &mut MultipartSink<'_>,
) -> Result<(), HttpError> {
    // Keep enough trailing bytes to recognize `\r\n--<boundary>` plus 2 follow-up bytes.
    let keep_tail = dash_boundary.len() + 4;
    let mut search_from = 0usize;

    loop {
        if let Some(rel_idx) = find_subsequence(&buf[search_from..], dash_boundary) {
            let mut pos = search_from + rel_idx;
            let delim_start = if pos >= 2 && &buf[pos - 2..pos] == b"\r\n" {
                Some(pos - 2)
            } else if pos >= 1 && buf[pos - 1] == b'\n' {
                Some(pos - 1)
            } else {
                None
            };

            if let Some(mut dstart) = delim_start {
                let mut after_idx = pos + dash_boundary.len();
                if after_idx + 2 > buf.len() {
                    // Flush the prefix before reading more chunks so `buf` never grows unboundedly
                    // and `BoundedField` limits trigger immediately under chunked false boundaries.
                    if dstart > 0 {
                        sink.write_bytes(&buf[..dstart])?;
                        buf.drain(..dstart);
                        pos -= dstart;
                        after_idx -= dstart;
                        dstart = 0;
                    }
                    fill_buf_at_least(body_reader, buf, scratch, after_idx + 2, eof)?;
                }
                let after = &buf[after_idx..];
                if after.starts_with(b"--")
                    || after.starts_with(b"\r\n")
                    || after.starts_with(b"\n")
                {
                    if dstart > 0 {
                        sink.write_bytes(&buf[..dstart])?;
                    }
                    buf.drain(..after_idx);
                    return Ok(());
                }
                if dstart > WIFI_MAX_CSRF_FIELD_BYTES && sink.is_bounded_field() {
                    sink.write_bytes(&buf[..dstart])?;
                    buf.drain(..dstart);
                    pos -= dstart;
                }
                search_from = pos + 1;
                continue;
            }

            if pos > WIFI_MAX_CSRF_FIELD_BYTES && sink.is_bounded_field() {
                sink.write_bytes(&buf[..pos])?;
                buf.drain(..pos);
                search_from = 1;
                continue;
            }

            search_from = pos + 1;
            continue;
        }

        if *eof {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Unterminated multipart upload part",
            ));
        }

        let flush_len = buf.len().saturating_sub(keep_tail);
        if flush_len > 0 {
            sink.write_bytes(&buf[..flush_len])?;
            buf.drain(..flush_len);
            search_from = search_from.saturating_sub(flush_len);
        }

        let n = body_reader.read_chunk(scratch)?;
        if n == 0 {
            *eof = true;
        } else {
            buf.extend_from_slice(&scratch[..n]);
        }
    }
}

struct StagedMultipartUpload {
    filename: String,
    tmp_file: File,
    tmp_guard: TempPathGuard,
    csrf_verified: bool,
}

fn stream_multipart_upload(
    body_reader: &mut HttpBodyReader<'_>,
    boundary: &str,
    target_dir: &Path,
    ctx: &WifiSessionContext,
    initial_csrf_verified: bool,
) -> Result<StagedMultipartUpload, HttpError> {
    let dash_boundary = format!("--{boundary}").into_bytes();
    let mut buf: Vec<u8> = Vec::with_capacity(WIFI_STREAM_BUF_SIZE + dash_boundary.len() + 64);
    let mut scratch = vec![0u8; WIFI_STREAM_BUF_SIZE];
    let mut eof = false;

    // 1. Locate initial `--{boundary}` within bounded preamble.
    loop {
        if let Some(idx) = find_subsequence(&buf, &dash_boundary) {
            buf.drain(..idx + dash_boundary.len());
            break;
        }
        if eof || buf.len() > WIFI_MAX_PART_HEADER_BYTES {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Invalid multipart upload boundary preamble",
            ));
        }
        let n = body_reader.read_chunk(&mut scratch)?;
        if n == 0 {
            eof = true;
        } else {
            buf.extend_from_slice(&scratch[..n]);
        }
    }

    let mut csrf_verified = initial_csrf_verified;
    let mut staged_file: Option<(String, File, TempPathGuard)> = None;
    let mut part_count = 0usize;

    loop {
        fill_buf_at_least(body_reader, &mut buf, &mut scratch, 2, &mut eof)?;
        if buf.starts_with(b"--") {
            break;
        } else if buf.starts_with(b"\r\n") {
            buf.drain(..2);
        } else if buf.starts_with(b"\n") {
            buf.drain(..1);
        } else {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Malformed multipart delimiter",
            ));
        }

        part_count += 1;
        if part_count > WIFI_MAX_MULTIPART_PARTS {
            return Err(HttpError::new(
                400,
                "Bad Request",
                "Too many multipart form parts",
            ));
        }

        // Read bounded part headers.
        let (sep_idx, sep_len) = loop {
            if let Some(found) = find_part_header_end(&buf) {
                if found.0 > WIFI_MAX_PART_HEADER_BYTES {
                    return Err(HttpError::new(
                        400,
                        "Bad Request",
                        "Multipart part headers too large",
                    ));
                }
                break found;
            }
            if buf.len() > WIFI_MAX_PART_HEADER_BYTES {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Multipart part headers too large",
                ));
            }
            if eof {
                return Err(HttpError::new(
                    400,
                    "Bad Request",
                    "Unexpected EOF in multipart part headers",
                ));
            }
            let n = body_reader.read_chunk(&mut scratch)?;
            if n == 0 {
                eof = true;
            } else {
                buf.extend_from_slice(&scratch[..n]);
            }
        };

        let (part_name, part_filename) = parse_content_disposition(&buf[..sep_idx])?;
        buf.drain(..sep_idx + sep_len);

        if let Some(raw_fname) = part_filename {
            if staged_file.is_some() {
                let mut sink = MultipartSink::Discard;
                stream_part_until_boundary(
                    body_reader,
                    &mut buf,
                    &mut scratch,
                    &dash_boundary,
                    &mut eof,
                    &mut sink,
                )?;
                continue;
            }

            let clean_name = sanitize_upload_filename(&raw_fname).ok_or_else(|| {
                HttpError::new(400, "Bad Request", "Invalid upload filename")
            })?;
            check_wifi_upload_dest(&target_dir.join(&clean_name))?;

            let (mut tmp_file, tmp_guard) = create_wifi_staging_file(target_dir)?;
            let mut sink = MultipartSink::File {
                file: &mut tmp_file,
                written: 0,
            };
            stream_part_until_boundary(
                body_reader,
                &mut buf,
                &mut scratch,
                &dash_boundary,
                &mut eof,
                &mut sink,
            )?;
            staged_file = Some((clean_name, tmp_file, tmp_guard));
        } else if matches!(part_name.as_deref(), Some("_csrf" | "csrf_token")) {
            let mut sink = MultipartSink::BoundedField {
                out: Vec::with_capacity(64),
                max_len: WIFI_MAX_CSRF_FIELD_BYTES,
            };
            stream_part_until_boundary(
                body_reader,
                &mut buf,
                &mut scratch,
                &dash_boundary,
                &mut eof,
                &mut sink,
            )?;
            if let MultipartSink::BoundedField { out, .. } = sink {
                if security::constant_time_eq(&out, ctx.csrf_token.as_bytes()) {
                    csrf_verified = true;
                }
            }
        } else {
            let mut sink = MultipartSink::Discard;
            stream_part_until_boundary(
                body_reader,
                &mut buf,
                &mut scratch,
                &dash_boundary,
                &mut eof,
                &mut sink,
            )?;
        }
    }

    if !csrf_verified {
        return Err(HttpError::new(
            403,
            "Forbidden",
            "Missing or invalid CSRF token",
        ));
    }
    let Some((filename, tmp_file, tmp_guard)) = staged_file else {
        return Err(HttpError::new(
            400,
            "Bad Request",
            "Invalid multipart upload payload",
        ));
    };

    Ok(StagedMultipartUpload {
        filename,
        tmp_file,
        tmp_guard,
        csrf_verified,
    })
}

fn handle_wifi_connection(mut stream: TcpStream, ctx: &WifiSessionContext) -> io::Result<()> {
    let start = Instant::now();
    let head_deadline = start + WIFI_HEADER_TIMEOUT;
    let req_deadline = start + WIFI_REQUEST_DEADLINE;

    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let head = match read_http_head(&mut reader, head_deadline) {
        Ok(Some(head)) => head,
        Ok(None) => return Ok(()),
        Err(err) => return send_http_error(&mut stream, &err),
    };

    // Global authentication gate BEFORE route dispatch, `100 Continue`, or body reads.
    if !verify_wifi_auth(&head, ctx) {
        return send_http_response(
            &mut stream,
            401,
            "Unauthorized",
            "text/plain; charset=utf-8",
            &[(
                "WWW-Authenticate",
                "Basic realm=\"RS Manager Wi-Fi Share\"".to_string(),
            )],
            b"Authentication required",
        );
    }

    match (head.method.as_str(), head.path.as_str()) {
        ("GET", "/") => {
            let rel = head.query_param("path").unwrap_or("");
            match resolve_safe_subpath(&ctx.root_canon, rel) {
                Ok((dir_path, display_rel)) if dir_path.is_dir() => {
                    let style_nonce = security::generate_random_token_hex(16);
                    let html_csp = format!(
                        "default-src 'none'; style-src 'nonce-{style_nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
                    );
                    match render_wifi_browser_html(
                        &ctx.root_canon,
                        &dir_path,
                        &display_rel,
                        &ctx.csrf_token,
                        &style_nonce,
                    ) {
                        Ok(html) => send_http_response_with_csp(
                            &mut stream,
                            200,
                            "OK",
                            "text/html; charset=utf-8",
                            &html_csp,
                            &[("X-RS-Wifi-Csrf", ctx.csrf_token.clone())],
                            html.as_bytes(),
                        ),
                        Err(err) => send_http_response(
                            &mut stream,
                            500,
                            "Internal Server Error",
                            "text/plain; charset=utf-8",
                            &[],
                            format!("Error reading directory: {err}").as_bytes(),
                        ),
                    }
                }
                Ok(_) => send_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Requested path is not a directory",
                ),
                Err(404) => send_http_response(
                    &mut stream,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Directory not found",
                ),
                Err(_) => send_http_response(
                    &mut stream,
                    403,
                    "Forbidden",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Access denied",
                ),
            }
        }
        ("GET", "/download") => {
            let rel = match head.query_param("path") {
                Some(p) if !p.is_empty() => p,
                _ => {
                    return send_http_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Missing path query parameter",
                    );
                }
            };
            match resolve_safe_subpath(&ctx.root_canon, rel) {
                Ok((file_path, _)) => {
                    // Check regular-file metadata BEFORE `File::open` so FIFOs/named pipes
                    // cannot block worker threads indefinitely inside kernel `open(O_RDONLY)`.
                    let pre_meta = match fs::metadata(&file_path) {
                        Ok(m) => m,
                        Err(err) if err.kind() == ErrorKind::NotFound => {
                            return send_http_response(
                                &mut stream,
                                404,
                                "Not Found",
                                "text/plain; charset=utf-8",
                                &[],
                                b"File not found",
                            );
                        }
                        Err(_) => {
                            return send_http_response(
                                &mut stream,
                                403,
                                "Forbidden",
                                "text/plain; charset=utf-8",
                                &[],
                                b"Cannot inspect file",
                            );
                        }
                    };
                    if !pre_meta.is_file() {
                        return send_http_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            "text/plain; charset=utf-8",
                            &[],
                            b"Requested path is not a file",
                        );
                    }
                    let file = match File::open(&file_path) {
                        Ok(f) => f,
                        Err(err) if err.kind() == ErrorKind::NotFound => {
                            return send_http_response(
                                &mut stream,
                                404,
                                "Not Found",
                                "text/plain; charset=utf-8",
                                &[],
                                b"File not found",
                            );
                        }
                        Err(_) => {
                            return send_http_response(
                                &mut stream,
                                403,
                                "Forbidden",
                                "text/plain; charset=utf-8",
                                &[],
                                b"Cannot open file",
                            );
                        }
                    };
                    let meta = match file.metadata() {
                        Ok(m) => m,
                        Err(_) => {
                            return send_http_response(
                                &mut stream,
                                404,
                                "Not Found",
                                "text/plain; charset=utf-8",
                                &[],
                                b"File not found",
                            );
                        }
                    };
                    if !meta.is_file() {
                        return send_http_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            "text/plain; charset=utf-8",
                            &[],
                            b"Requested path is not a file",
                        );
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if (pre_meta.dev(), pre_meta.ino()) != (meta.dev(), meta.ino()) {
                            return send_http_response(
                                &mut stream,
                                409,
                                "Conflict",
                                "text/plain; charset=utf-8",
                                &[],
                                b"File changed concurrently during download",
                            );
                        }
                    }
                    let file_len = meta.len();
                    let raw_fname = file_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("download.bin");
                    let (ascii_name, encoded_name) =
                        sanitize_content_disposition_filename(raw_fname);
                    let content_disp = format!(
                        "attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded_name}"
                    );
                    write_http_response_headers(
                        &mut stream,
                        200,
                        "OK",
                        "application/octet-stream",
                        file_len,
                        WIFI_DEFAULT_CSP,
                        &[("Content-Disposition", content_disp)],
                    )?;
                    let mut limited = file.take(file_len);
                    io::copy(&mut limited, &mut stream)?;
                    stream.flush()
                }
                Err(404) => send_http_response(
                    &mut stream,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    &[],
                    b"File not found",
                ),
                Err(_) => send_http_response(
                    &mut stream,
                    403,
                    "Forbidden",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Access denied",
                ),
            }
        }
        ("POST", "/upload") => {
            let content_type = head.header("content-type").unwrap_or("");
            let is_multipart = content_type
                .to_ascii_lowercase()
                .starts_with("multipart/form-data");

            let initial_csrf_ok =
                match verify_upload_origin_and_csrf_header(&head, ctx, is_multipart) {
                    Ok(ok) => ok,
                    Err(err) => return send_http_error(&mut stream, &err),
                };

            let rel = head.query_param("path").unwrap_or("");
            let (target_dir, display_rel) = match resolve_safe_subpath(&ctx.root_canon, rel) {
                Ok((dir, drel)) if dir.is_dir() => (dir, drel),
                Ok(_) => {
                    return send_http_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Upload target is not a directory",
                    );
                }
                Err(404) => {
                    return send_http_response(
                        &mut stream,
                        404,
                        "Not Found",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Upload directory not found",
                    );
                }
                Err(_) => {
                    return send_http_response(
                        &mut stream,
                        403,
                        "Forbidden",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Access denied",
                    );
                }
            };

            if let BodyFraming::ContentLength(cl) = head.framing {
                if cl > MAX_UPLOAD_BYTES {
                    return send_http_response(
                        &mut stream,
                        413,
                        "Payload Too Large",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Upload exceeds maximum allowed size",
                    );
                }
            }

            if is_multipart {
                let Some(boundary) = extract_boundary(content_type) else {
                    return send_http_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Invalid multipart boundary",
                    );
                };

                if head.expect_continue {
                    let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
                    let _ = stream.flush();
                }

                let mut body_reader =
                    HttpBodyReader::new(&mut reader, head.framing, req_deadline, MAX_UPLOAD_BYTES);
                let mut staged = match stream_multipart_upload(
                    &mut body_reader,
                    &boundary,
                    &target_dir,
                    ctx,
                    initial_csrf_ok,
                ) {
                    Ok(s) => s,
                    Err(err) => return send_http_error(&mut stream, &err),
                };

                debug_assert!(staged.csrf_verified);
                if let Err(err) = commit_staged_upload(
                    &ctx.root_canon,
                    &target_dir,
                    &staged.filename,
                    &mut staged.tmp_file,
                    &staged.tmp_guard,
                ) {
                    return send_http_error(&mut stream, &err);
                }

                let loc = if display_rel.is_empty() {
                    "/".to_string()
                } else {
                    format!(
                        "/?path={}",
                        percent_encode_path(&format!("/{display_rel}")).trim_start_matches('/')
                    )
                };
                send_http_response(
                    &mut stream,
                    303,
                    "See Other",
                    "text/plain; charset=utf-8",
                    &[("Location", loc)],
                    b"Uploaded",
                )
            } else {
                let raw_name = head
                    .query_param("filename")
                    .or_else(|| head.query_param("name"))
                    .or_else(|| head.header("x-filename"))
                    .unwrap_or("upload.bin");
                let Some(filename) = sanitize_upload_filename(raw_name) else {
                    return send_http_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        "text/plain; charset=utf-8",
                        &[],
                        b"Invalid upload filename",
                    );
                };
                if let Err(err) = check_wifi_upload_dest(&target_dir.join(&filename)) {
                    return send_http_error(&mut stream, &err);
                }

                if head.expect_continue {
                    let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
                    let _ = stream.flush();
                }

                let (mut tmp_file, tmp_guard) = match create_wifi_staging_file(&target_dir) {
                    Ok(pair) => pair,
                    Err(err) => return send_http_error(&mut stream, &err),
                };
                let mut body_reader =
                    HttpBodyReader::new(&mut reader, head.framing, req_deadline, MAX_UPLOAD_BYTES);
                let mut scratch = vec![0u8; WIFI_STREAM_BUF_SIZE];
                let mut written: u64 = 0;
                loop {
                    match body_reader.read_chunk(&mut scratch) {
                        Ok(0) => break,
                        Ok(n) => {
                            if let Err(err) = tmp_file.write_all(&scratch[..n]) {
                                return send_http_response(
                                    &mut stream,
                                    500,
                                    "Internal Server Error",
                                    "text/plain; charset=utf-8",
                                    &[],
                                    format!("Failed to write upload: {err}").as_bytes(),
                                );
                            }
                            written = written.saturating_add(n as u64);
                        }
                        Err(err) => return send_http_error(&mut stream, &err.into()),
                    }
                }

                if let Err(err) = commit_staged_upload(
                    &ctx.root_canon,
                    &target_dir,
                    &filename,
                    &mut tmp_file,
                    &tmp_guard,
                ) {
                    return send_http_error(&mut stream, &err);
                }

                let msg = format!("Uploaded {filename} ({written} bytes)");
                send_http_response(
                    &mut stream,
                    201,
                    "Created",
                    "text/plain; charset=utf-8",
                    &[],
                    msg.as_bytes(),
                )
            }
        }
        _ => send_http_response(
            &mut stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            &[],
            b"Not Found",
        ),
    }
}

// ============================================================================
// 4. Built-in Shell / Root Terminal
// ============================================================================

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn resolve_system_binary(candidates: &[&str], fallback: &str) -> PathBuf {
    for candidate in candidates {
        let path = Path::new(candidate);
        if is_executable_file(path) {
            return path.to_path_buf();
        }
    }
    PathBuf::from(fallback)
}

fn read_stream_capped<R: Read>(mut reader: R, max_bytes: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::with_capacity(max_bytes.min(8 * 1024));
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let remaining = max_bytes - out.len();
                    let take = n.min(remaining);
                    out.extend_from_slice(&buf[..take]);
                    if n > take {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (out, truncated)
}

fn format_shell_stream(bytes: Vec<u8>, truncated: bool) -> String {
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if truncated {
        text.push_str("\n[output truncated: exceeded limit]");
    }
    text
}

fn run_shell_command_with_limits(
    command: &str,
    cwd: Option<&str>,
    use_root: bool,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<ShellCommandResult, CoreError> {
    if command.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Shell command cannot contain null bytes".to_string(),
        ));
    }
    if command.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Shell command cannot be empty".to_string(),
        ));
    }

    if use_root && crate::vfs::get_privilege_mode() != "root" {
        return Err(CoreError::PermissionDenied(
            "Root shell execution requires privilege mode to be set to 'root'".to_string(),
        ));
    }

    let working_dir = match cwd {
        Some(raw_dir) => {
            if raw_dir.contains('\0') {
                return Err(CoreError::InvalidInput(
                    "Working directory cannot contain null bytes".to_string(),
                ));
            }
            let trimmed = raw_dir.trim();
            if trimmed.is_empty() {
                std::env::current_dir()?
            } else {
                let path = PathBuf::from(trimmed);
                let meta = fs::metadata(&path).map_err(|err| {
                    if err.kind() == ErrorKind::NotFound {
                        CoreError::NotFound(format!(
                            "Working directory not found: {}",
                            path.display()
                        ))
                    } else {
                        map_io_err(err, &path)
                    }
                })?;
                if !meta.is_dir() {
                    return Err(CoreError::InvalidInput(format!(
                        "Working directory is not a directory: {}",
                        path.display()
                    )));
                }
                path
            }
        }
        None => std::env::current_dir()?,
    };

    let program = if use_root {
        resolve_system_binary(SU_CANONICAL_PATHS, "su")
    } else {
        resolve_system_binary(SH_CANONICAL_PATHS, "sh")
    };

    let mut child = Command::new(&program)
        .arg("-c")
        .arg(command)
        .current_dir(&working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound && use_root {
                CoreError::NotFound("su binary not found (root access unavailable)".to_string())
            } else {
                CoreError::Io(err)
            }
        })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (stdout_tx, stdout_rx) = mpsc::channel();
    let (stderr_tx, stderr_rx) = mpsc::channel();

    thread::spawn(move || {
        let res = match stdout_pipe {
            Some(pipe) => read_stream_capped(pipe, max_output_bytes),
            None => (Vec::new(), false),
        };
        let _ = stdout_tx.send(res);
    });
    thread::spawn(move || {
        let res = match stderr_pipe {
            Some(pipe) => read_stream_capped(pipe, max_output_bytes),
            None => (Vec::new(), false),
        };
        let _ = stderr_tx.send(res);
    });

    let deadline = Instant::now() + timeout;
    let mut poll_ticks = 0usize;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CoreError::Io(io::Error::new(
                        ErrorKind::TimedOut,
                        format!("Shell command timed out after {}ms", timeout.as_millis()),
                    )));
                }
                let step = if poll_ticks < 20 {
                    Duration::from_millis(5)
                } else {
                    Duration::from_millis(25)
                };
                poll_ticks += 1;
                let sleep_dur = step.min(deadline.saturating_duration_since(now));
                thread::sleep(sleep_dur);
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Io(err));
            }
        }
    };

    let recv_stream = |rx: mpsc::Receiver<(Vec<u8>, bool)>| -> Result<(Vec<u8>, bool), CoreError> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining) {
            Ok(data) => Ok(data),
            Err(RecvTimeoutError::Timeout) => Err(CoreError::Io(io::Error::new(
                ErrorKind::TimedOut,
                format!(
                    "Shell command timed out after {}s waiting for output streams to close",
                    timeout.as_secs()
                ),
            ))),
            Err(RecvTimeoutError::Disconnected) => Ok((Vec::new(), false)),
        }
    };

    let (stdout_bytes, stdout_truncated) = recv_stream(stdout_rx)?;
    let (stderr_bytes, stderr_truncated) = recv_stream(stderr_rx)?;

    Ok(ShellCommandResult {
        command: command.to_string(),
        cwd: working_dir.to_string_lossy().into_owned(),
        exit_code: status.code().unwrap_or(-1),
        stdout: format_shell_stream(stdout_bytes, stdout_truncated),
        stderr: format_shell_stream(stderr_bytes, stderr_truncated),
        used_root: use_root,
    })
}

pub fn run_shell_command(
    command: &str,
    cwd: Option<&str>,
    use_root: bool,
) -> Result<ShellCommandResult, CoreError> {
    run_shell_command_with_limits(
        command,
        cwd,
        use_root,
        DEFAULT_SHELL_TIMEOUT,
        MAX_SHELL_OUTPUT_BYTES,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_shell_command_enforces_timeout() {
        let start = Instant::now();
        let err = run_shell_command_with_limits(
            "sleep 5",
            None,
            false,
            Duration::from_millis(200),
            4096,
        )
        .unwrap_err();
        let elapsed = start.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "timeout took too long: {elapsed:?}"
        );
        match err {
            CoreError::Io(io_err) => assert_eq!(io_err.kind(), ErrorKind::TimedOut),
            other => panic!("expected TimedOut IO error, got {other:?}"),
        }
    }

    #[test]
    fn unit_shell_command_enforces_timeout_with_background_grandchild() {
        let start = Instant::now();
        let err = run_shell_command_with_limits(
            "echo bg; sleep 5 &",
            None,
            false,
            Duration::from_millis(250),
            4096,
        )
        .unwrap_err();
        let elapsed = start.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "background grandchild bypassed timeout: {elapsed:?}"
        );
        match err {
            CoreError::Io(io_err) => assert_eq!(io_err.kind(), ErrorKind::TimedOut),
            other => panic!("expected TimedOut IO error, got {other:?}"),
        }
    }

    #[test]
    fn unit_parse_http_date_unix_rejects_overflow_without_panic() {
        assert_eq!(
            parse_http_date_unix("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(1_445_412_480)
        );
        assert_eq!(
            parse_http_date_unix("Wed, 1 Jan 999999999999999999 00:00:00 GMT"),
            None
        );
        assert_eq!(
            parse_http_date_unix("Wed, 32 Jan 2025 00:00:00 GMT"),
            None
        );
        assert_eq!(
            parse_http_date_unix("Wed, 1 Jan 1969 00:00:00 GMT"),
            None
        );
        assert_eq!(
            parse_http_date_unix("Wed, 1 Jan 2025 25:00:00 GMT"),
            None
        );
        assert_eq!(civil_to_unix(i64::MAX, 1, 1, 0, 0, 0), None);
    }

    #[test]
    fn unit_copy_limited_to_writer_enforces_cap() {
        let mut src = io::repeat(b'x');
        let mut sink = Vec::new();
        let err = copy_limited_to_writer(&mut src, &mut sink, 1024).unwrap_err();
        assert!(matches!(err, CoreError::FileTooLarge { limit: 1024, .. }));
        assert!(sink.len() <= 1024);
    }

    #[test]
    fn unit_ftp_connect_enforces_greeting_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stalling ftp");
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            if let Ok((_stream, _)) = listener.accept() {
                // Intentionally stall without sending 220 banner.
                thread::sleep(Duration::from_millis(600));
            }
        });

        let mut cfg = NetConnectionConfig {
            id: "stall-ftp".to_string(),
            label: "Stall FTP".to_string(),
            protocol: "ftp".to_string(),
            host: "127.0.0.1".to_string(),
            port,
            username: Some("u".to_string()),
            password: Some("p".to_string()),
            base_path: String::new(),
            has_password: true,
        };

        let start = Instant::now();
        let err = match connect_ftp_with_timeouts(
            &mut cfg,
            Duration::from_millis(200),
            Duration::from_millis(200),
        ) {
            Ok(_) => panic!("expected FTP connect timeout error"),
            Err(err) => err,
        };
        let elapsed = start.elapsed();
        assert!(
            matches!(err, CoreError::Network(_)),
            "expected Network timeout error, got {err:?}"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "FTP timeout took too long: {elapsed:?}"
        );
        let _ = server.join();
    }
}
