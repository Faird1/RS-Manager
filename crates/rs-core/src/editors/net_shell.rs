use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use regex::Regex;
use suppaftp::types::FileType;
use suppaftp::FtpStream;

use crate::error::CoreError;
use crate::models::{
    DirListing, FileEntry, NetConnectionConfig, OpStats, ShellCommandResult, WifiShareStatus,
};

const MAX_UPLOAD_BYTES: usize = 256 * 1024 * 1024;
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

struct WifiServerHandle {
    port: u16,
    urls: Vec<String>,
    shared_dir: String,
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
// 1. Saved Network Connections
// ============================================================================

fn connections_file_path() -> PathBuf {
    if let Ok(dir) = std::env::var("RS_MANAGER_DATA_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("connections.json");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".config")
                .join("rs-manager")
                .join("connections.json");
        }
    }
    PathBuf::from("/tmp/rs-manager-connections.json")
}

fn read_connections_unlocked() -> Result<Vec<NetConnectionConfig>, CoreError> {
    let path = connections_file_path();
    match fs::read_to_string(&path) {
        Ok(raw) => {
            if raw.trim().is_empty() {
                return Ok(Vec::new());
            }
            serde_json::from_str::<Vec<NetConnectionConfig>>(&raw).map_err(|err| {
                CoreError::InvalidInput(format!(
                    "Failed to parse connections file {}: {err}",
                    path.display()
                ))
            })
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(map_io_err(err, &path)),
    }
}

fn write_connections_unlocked(conns: &[NetConnectionConfig]) -> Result<(), CoreError> {
    let path = connections_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| map_io_err(err, parent))?;
    }
    let json = serde_json::to_string_pretty(conns)
        .map_err(|err| CoreError::InvalidInput(format!("Failed to serialize connections: {err}")))?;
    fs::write(&path, json).map_err(|err| map_io_err(err, &path))
}

pub fn list_net_connections() -> Result<Vec<NetConnectionConfig>, CoreError> {
    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_connections_unlocked()
}

pub fn save_net_connection(
    mut config: NetConnectionConfig,
) -> Result<NetConnectionConfig, CoreError> {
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

    let host = config.host.trim().to_string();
    if host.is_empty() {
        return Err(CoreError::InvalidInput("Host cannot be empty".to_string()));
    }
    config.host = host;

    if config.port == 0 {
        config.port = match config.protocol.as_str() {
            "ftp" | "ftps" => 21,
            "webdav" | "http" => 80,
            "webdavs" | "https" => 443,
            "sftp" => 22,
            _ => 80,
        };
    }

    if config.label.trim().is_empty() {
        config.label = format!("{}://{}", config.protocol, config.host);
    } else {
        config.label = config.label.trim().to_string();
    }

    if config.id.trim().is_empty() {
        config.id = format!("conn-{:016x}", rand::random::<u64>());
    } else {
        config.id = config.id.trim().to_string();
    }

    config.base_path = normalize_clean_path(&config.base_path);
    if config.base_path == "/" {
        config.base_path.clear();
    }

    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conns = read_connections_unlocked()?;
    if let Some(existing) = conns.iter_mut().find(|item| item.id == config.id) {
        *existing = config.clone();
    } else {
        conns.push(config.clone());
    }
    write_connections_unlocked(&conns)?;
    Ok(config)
}

pub fn delete_net_connection(id: &str) -> Result<(), CoreError> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Connection id cannot be empty".to_string(),
        ));
    }

    let _guard = connections_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conns = read_connections_unlocked()?;
    let before = conns.len();
    conns.retain(|item| item.id != trimmed);
    if conns.len() == before {
        return Err(CoreError::NotFound(format!(
            "Network connection not found: {trimmed}"
        )));
    }
    write_connections_unlocked(&conns)
}

fn find_connection(conn_id: &str) -> Result<NetConnectionConfig, CoreError> {
    let trimmed = conn_id.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Connection id cannot be empty".to_string(),
        ));
    }
    let conns = list_net_connections()?;
    conns
        .into_iter()
        .find(|item| item.id == trimmed)
        .ok_or_else(|| CoreError::NotFound(format!("Network connection not found: {trimmed}")))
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

fn build_webdav_url(config: &NetConnectionConfig, full_remote: &str, as_dir: bool) -> String {
    let scheme = match config.protocol.as_str() {
        "webdavs" | "https" => "https",
        _ => "http",
    };
    let host = if config.host.contains(':') && !config.host.starts_with('[') {
        format!("[{}]", config.host)
    } else {
        config.host.clone()
    };
    let mut encoded = percent_encode_path(full_remote);
    if as_dir && !encoded.ends_with('/') {
        encoded.push('/');
    }
    if config.port > 0 {
        format!("{scheme}://{host}:{}{encoded}", config.port)
    } else {
        format!("{scheme}://{host}{encoded}")
    }
}

fn basic_auth_header(config: &NetConnectionConfig) -> Option<String> {
    let user = config.username.as_deref().unwrap_or("");
    let pass = config.password.as_deref().unwrap_or("");
    if user.is_empty() && pass.is_empty() {
        None
    } else {
        let encoded = BASE64_STANDARD.encode(format!("{user}:{pass}"));
        Some(format!("Basic {encoded}"))
    }
}

fn build_http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(30))
        .build()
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

fn extract_xml_tag_content(xml: &str, local_name: &str) -> Option<String> {
    let pattern = format!(
        r"(?is)<(?:[a-zA-Z0-9_-]+:)?{local_name}\b[^>]*>(.*?)</(?:[a-zA-Z0-9_-]+:)?{local_name}\s*>"
    );
    let re = Regex::new(&pattern).ok()?;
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
    let resp_re = Regex::new(
        r"(?is)<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>(.*?)</(?:[a-zA-Z0-9_-]+:)?response\s*>",
    )
    .map_err(|err| CoreError::Network(format!("Regex build error: {err}")))?;
    let collection_re = Regex::new(r"(?i)<(?:[a-zA-Z0-9_-]+:)?collection\b")
        .map_err(|err| CoreError::Network(format!("Regex build error: {err}")))?;

    let req_trimmed = full_remote.trim_end_matches('/');
    let mut entries = Vec::new();

    for caps in resp_re.captures_iter(xml) {
        let block = match caps.get(1) {
            Some(m) => m.as_str(),
            None => continue,
        };
        let raw_href = match extract_xml_tag_content(block, "href") {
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
            .or_else(|| extract_xml_tag_content(block, "displayname"))
            .unwrap_or_default();

        if name.is_empty() || name == "." || name == ".." {
            continue;
        }

        let resourcetype = extract_xml_tag_content(block, "resourcetype").unwrap_or_default();
        let is_dir = collection_re.is_match(&resourcetype)
            || (resourcetype.is_empty() && trailing_slash);

        let size = if is_dir {
            0
        } else {
            extract_xml_tag_content(block, "getcontentlength")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0)
        };

        let modified_unix = extract_xml_tag_content(block, "getlastmodified")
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
            return Some(civil_to_unix(year, month, day, hour, min, sec));
        }
    }
    None
}

fn civil_to_unix(year: i64, month: i64, day: i64, hour: i64, min: i64, sec: i64) -> i64 {
    // Howard Hinnant's civil-from-days inverse algorithm
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    days * 86_400 + hour * 3_600 + min * 60 + sec
}

fn webdav_list_dir(
    config: &NetConnectionConfig,
    norm_remote: &str,
) -> Result<DirListing, CoreError> {
    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    let url = build_webdav_url(config, &full_remote, true);
    let agent = build_http_agent();
    let mut req = agent
        .request("PROPFIND", &url)
        .set("Depth", "1")
        .set("Content-Type", "application/xml; charset=utf-8");
    if let Some(auth) = basic_auth_header(config) {
        req = req.set("Authorization", &auth);
    }
    let resp = req
        .send_string(PROPFIND_BODY)
        .map_err(|err| map_ureq_err(err, &format!("WebDAV PROPFIND {url}")))?;
    let body = resp
        .into_string()
        .map_err(|err| CoreError::Network(format!("Failed to read WebDAV response: {err}")))?;
    parse_webdav_multistatus(&body, &config.id, norm_remote, &full_remote)
}

fn webdav_download_to_local(
    config: &NetConnectionConfig,
    norm_remote: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    let file_name = norm_remote
        .rsplit('/')
        .find(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput("Remote path must specify a file to download".to_string())
        })?;
    let target_dir = Path::new(local_target_dir);
    if target_dir.exists() && !target_dir.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Target is not a directory: {}",
            target_dir.display()
        )));
    }
    fs::create_dir_all(target_dir).map_err(|err| map_io_err(err, target_dir))?;

    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    let url = build_webdav_url(config, &full_remote, false);
    let agent = build_http_agent();
    let mut req = agent.get(&url);
    if let Some(auth) = basic_auth_header(config) {
        req = req.set("Authorization", &auth);
    }
    let resp = req
        .call()
        .map_err(|err| map_ureq_err(err, &format!("WebDAV GET {url}")))?;

    let dest_path = target_dir.join(file_name);
    let mut dest_file = File::create(&dest_path).map_err(|err| map_io_err(err, &dest_path))?;
    let mut reader = resp.into_reader();
    let total_bytes = io::copy(&mut reader, &mut dest_file)
        .map_err(|err| CoreError::Network(format!("WebDAV download I/O failed: {err}")))?;
    dest_file
        .flush()
        .map_err(|err| map_io_err(err, &dest_path))?;

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn webdav_upload_from_local(
    config: &NetConnectionConfig,
    local_source_path: &str,
    norm_remote_dir: &str,
) -> Result<OpStats, CoreError> {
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

    let remote_file = join_remote(norm_remote_dir, file_name);
    let full_remote = combine_base_and_remote(&config.base_path, &remote_file);
    let url = build_webdav_url(config, &full_remote, false);
    let total_bytes = meta.len();

    let file = File::open(source).map_err(|err| map_io_err(err, source))?;
    let agent = build_http_agent();
    let mut req = agent
        .put(&url)
        .set("Content-Type", "application/octet-stream")
        .set("Content-Length", &total_bytes.to_string());
    if let Some(auth) = basic_auth_header(config) {
        req = req.set("Authorization", &auth);
    }
    let _resp = req
        .send(file)
        .map_err(|err| map_ureq_err(err, &format!("WebDAV PUT {url}")))?;

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn connect_ftp(config: &NetConnectionConfig) -> Result<FtpStream, CoreError> {
    let addr = format!("{}:{}", config.host, config.port);
    let mut ftp = FtpStream::connect(&addr)
        .map_err(|err| CoreError::Network(format!("FTP connect to {addr} failed: {err}")))?;
    let user = config
        .username
        .as_deref()
        .filter(|u| !u.is_empty())
        .unwrap_or("anonymous");
    let pass = config
        .password
        .as_deref()
        .unwrap_or("anonymous@rs-manager");
    ftp.login(user, pass)
        .map_err(|err| CoreError::PermissionDenied(format!("FTP login failed for {user}: {err}")))?;
    Ok(ftp)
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
            if name.is_empty() || name == "." || name == ".." {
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
        if name.is_empty() || name == "." || name == ".." {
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
    if name.is_empty() || name == "." || name == ".." {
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
    config: &NetConnectionConfig,
    norm_remote: &str,
) -> Result<DirListing, CoreError> {
    let mut ftp = connect_ftp(config)?;
    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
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
    config: &NetConnectionConfig,
    norm_remote: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    let file_name = norm_remote
        .rsplit('/')
        .find(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidInput("Remote path must specify a file to download".to_string())
        })?;
    let target_dir = Path::new(local_target_dir);
    if target_dir.exists() && !target_dir.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Target is not a directory: {}",
            target_dir.display()
        )));
    }
    fs::create_dir_all(target_dir).map_err(|err| map_io_err(err, target_dir))?;

    let mut ftp = connect_ftp(config)?;
    ftp.transfer_type(FileType::Binary)
        .map_err(|err| CoreError::Network(format!("FTP TYPE I failed: {err}")))?;
    let full_remote = combine_base_and_remote(&config.base_path, norm_remote);
    let cursor = ftp
        .retr_as_buffer(&full_remote)
        .map_err(|err| CoreError::Network(format!("FTP RETR {full_remote} failed: {err}")))?;
    let _ = ftp.quit();

    let bytes = cursor.into_inner();
    let total_bytes = bytes.len() as u64;
    let dest_path = target_dir.join(file_name);
    fs::write(&dest_path, &bytes).map_err(|err| map_io_err(err, &dest_path))?;

    Ok(OpStats {
        processed_files: 1,
        processed_dirs: 0,
        total_bytes,
    })
}

fn ftp_upload_from_local(
    config: &NetConnectionConfig,
    local_source_path: &str,
    norm_remote_dir: &str,
) -> Result<OpStats, CoreError> {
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

    let mut ftp = connect_ftp(config)?;
    ftp.transfer_type(FileType::Binary)
        .map_err(|err| CoreError::Network(format!("FTP TYPE I failed: {err}")))?;

    let remote_file = join_remote(norm_remote_dir, file_name);
    let full_remote = combine_base_and_remote(&config.base_path, &remote_file);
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
    let config = find_connection(conn_id)?;
    let norm_remote = normalize_remote_path(&config.id, remote_path);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => webdav_list_dir(&config, &norm_remote),
        "ftp" => ftp_list_dir(&config, &norm_remote),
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
    let config = find_connection(conn_id)?;
    let norm_remote = normalize_remote_path(&config.id, remote_path);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => {
            webdav_download_to_local(&config, &norm_remote, local_target_dir)
        }
        "ftp" => ftp_download_to_local(&config, &norm_remote, local_target_dir),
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
    let config = find_connection(conn_id)?;
    let norm_remote_dir = normalize_remote_path(&config.id, remote_target_dir);
    match config.protocol.as_str() {
        "webdav" | "webdavs" | "http" | "https" => {
            webdav_upload_from_local(&config, local_source_path, &norm_remote_dir)
        }
        "ftp" => ftp_upload_from_local(&config, local_source_path, &norm_remote_dir),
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
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_flag_bg = Arc::clone(&stop_flag);
    let root_bg = canonical_root;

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
                        let root_clone = root_bg.clone();
                        let _ = thread::spawn(move || {
                            let _ = handle_wifi_connection(stream, &root_clone);
                        });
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
    };

    *guard = Some(WifiServerHandle {
        port: actual_port,
        urls,
        shared_dir: shared_dir_str,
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
            });
        }
    }
    Ok(WifiShareStatus {
        running: false,
        port: None,
        urls: Vec::new(),
        shared_dir: None,
    })
}

struct HttpRequest {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl HttpRequest {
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

fn read_http_request(stream: &mut TcpStream) -> io::Result<Option<HttpRequest>> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line)?;
    if n == 0 {
        return Ok(None);
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(None);
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1];
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };
    let path = percent_decode(raw_path);
    let query = parse_query_string(raw_query);

    let mut headers = Vec::new();
    let mut content_length: usize = 0;
    let mut is_chunked = false;
    let mut expect_continue = false;

    loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line)?;
        if bytes == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().unwrap_or(0);
            } else if key.eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if key.eq_ignore_ascii_case("expect")
                && val.to_ascii_lowercase().contains("100-continue")
            {
                expect_continue = true;
            }
            headers.push((key, val));
        }
    }

    if expect_continue {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }

    let mut body = Vec::new();
    if is_chunked {
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line)? == 0 {
                break;
            }
            let size_str = size_line.trim().split(';').next().unwrap_or("0");
            let chunk_size = usize::from_str_radix(size_str, 16).unwrap_or(0);
            if chunk_size == 0 {
                break;
            }
            if body.len().saturating_add(chunk_size) > MAX_UPLOAD_BYTES {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "Upload exceeds maximum allowed size",
                ));
            }
            let start = body.len();
            body.resize(start + chunk_size, 0);
            reader.read_exact(&mut body[start..])?;
            let mut crlf = [0u8; 2];
            let _ = reader.read_exact(&mut crlf);
        }
    } else if content_length > 0 {
        if content_length > MAX_UPLOAD_BYTES {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "Upload exceeds maximum allowed size",
            ));
        }
        body.resize(content_length, 0);
        reader.read_exact(&mut body)?;
    }

    Ok(Some(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    }))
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

fn sanitize_upload_filename(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let replaced = trimmed.replace('\\', "/");
    let base = replaced.rsplit('/').next()?.trim();
    if base.is_empty() || base == "." || base == ".." {
        return None;
    }
    let mut comps = Path::new(base).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Some(base.to_string()),
        _ => None,
    }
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

fn send_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    extra_headers: &[(&str, String)],
    body: &[u8],
) -> io::Result<()> {
    let mut header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        header.push_str(&format!("{k}: {v}\r\n"));
    }
    header.push_str("\r\n");
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn render_wifi_browser_html(dir_path: &Path, display_rel: &str) -> io::Result<String> {
    let mut rows: Vec<(bool, String, u64)> = Vec::new();
    for entry_res in fs::read_dir(dir_path)? {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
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
    Ok(format!(
        r#"<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RS Manager — Удалённое управление (Wi-Fi)</title>
<style>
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

fn extract_multipart_file(body: &[u8], boundary: &str) -> Option<(String, Vec<u8>)> {
    let delim = format!("--{boundary}").into_bytes();
    let mut pos = 0;
    while let Some(idx) = find_subsequence(&body[pos..], &delim) {
        let part_start = pos + idx + delim.len();
        if part_start + 2 <= body.len() && &body[part_start..part_start + 2] == b"--" {
            break;
        }
        let part_start = if part_start + 2 <= body.len()
            && &body[part_start..part_start + 2] == b"\r\n"
        {
            part_start + 2
        } else if part_start < body.len() && body[part_start] == b'\n' {
            part_start + 1
        } else {
            part_start
        };
        let next_delim = find_subsequence(&body[part_start..], &delim)?;
        let mut part = &body[part_start..part_start + next_delim];
        if part.ends_with(b"\r\n") {
            part = &part[..part.len() - 2];
        } else if part.ends_with(b"\n") {
            part = &part[..part.len() - 1];
        }

        let (header_bytes, payload) = if let Some(sep) = find_subsequence(part, b"\r\n\r\n") {
            (&part[..sep], &part[sep + 4..])
        } else if let Some(sep) = find_subsequence(part, b"\n\n") {
            (&part[..sep], &part[sep + 2..])
        } else {
            pos = part_start + next_delim;
            continue;
        };

        let headers_str = String::from_utf8_lossy(header_bytes);
        if let Some(fname_idx) = headers_str.find("filename=") {
            let after = &headers_str[fname_idx + "filename=".len()..];
            let raw_name = if let Some(quoted) = after.strip_prefix('"') {
                quoted.split('"').next().unwrap_or("")
            } else {
                after.split([';', '\r', '\n']).next().unwrap_or("")
            };
            if let Some(clean_name) = sanitize_upload_filename(raw_name) {
                return Some((clean_name, payload.to_vec()));
            }
        }
        pos = part_start + next_delim;
    }
    None
}

fn extract_boundary(content_type: &str) -> Option<String> {
    for param in content_type.split(';') {
        let trimmed = param.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let boundary = v.trim().trim_matches('"');
                if !boundary.is_empty() {
                    return Some(boundary.to_string());
                }
            }
        }
    }
    None
}

fn handle_wifi_connection(mut stream: TcpStream, root_canon: &Path) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let req = match read_http_request(&mut stream) {
        Ok(Some(req)) => req,
        Ok(None) => return Ok(()),
        Err(err) => {
            let msg = format!("Bad Request: {err}");
            return send_http_response(
                &mut stream,
                400,
                "Bad Request",
                "text/plain; charset=utf-8",
                &[],
                msg.as_bytes(),
            );
        }
    };

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/") => {
            let rel = req.query_param("path").unwrap_or("");
            match resolve_safe_subpath(root_canon, rel) {
                Ok((dir_path, display_rel)) if dir_path.is_dir() => {
                    match render_wifi_browser_html(&dir_path, &display_rel) {
                        Ok(html) => send_http_response(
                            &mut stream,
                            200,
                            "OK",
                            "text/html; charset=utf-8",
                            &[],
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
            let rel = match req.query_param("path") {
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
            match resolve_safe_subpath(root_canon, rel) {
                Ok((file_path, _)) if file_path.is_file() => {
                    let meta = match fs::metadata(&file_path) {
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
                    let mut file = match File::open(&file_path) {
                        Ok(f) => f,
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
                    let fname = file_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("download.bin")
                        .replace('"', "_");
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nContent-Disposition: attachment; filename=\"{fname}\"\r\nConnection: close\r\n\r\n",
                        meta.len()
                    );
                    stream.write_all(header.as_bytes())?;
                    io::copy(&mut file, &mut stream)?;
                    stream.flush()
                }
                Ok(_) => send_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    "text/plain; charset=utf-8",
                    &[],
                    b"Requested path is not a file",
                ),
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
            let rel = req.query_param("path").unwrap_or("");
            let (target_dir, display_rel) = match resolve_safe_subpath(root_canon, rel) {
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

            let content_type = req.header("content-type").unwrap_or("");
            let is_multipart = content_type
                .to_ascii_lowercase()
                .starts_with("multipart/form-data");

            let (filename, payload) = if is_multipart {
                match extract_boundary(content_type)
                    .and_then(|b| extract_multipart_file(&req.body, &b))
                {
                    Some(parsed) => parsed,
                    None => {
                        return send_http_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            "text/plain; charset=utf-8",
                            &[],
                            b"Invalid multipart upload payload",
                        );
                    }
                }
            } else {
                let raw_name = req
                    .query_param("filename")
                    .or_else(|| req.header("x-filename"))
                    .unwrap_or("upload.bin");
                match sanitize_upload_filename(raw_name) {
                    Some(clean) => (clean, req.body),
                    None => {
                        return send_http_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            "text/plain; charset=utf-8",
                            &[],
                            b"Invalid upload filename",
                        );
                    }
                }
            };

            let dest = target_dir.join(&filename);
            if let Err(err) = fs::write(&dest, &payload) {
                return send_http_response(
                    &mut stream,
                    500,
                    "Internal Server Error",
                    "text/plain; charset=utf-8",
                    &[],
                    format!("Failed to save upload: {err}").as_bytes(),
                );
            }

            if is_multipart {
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
                let msg = format!("Uploaded {filename} ({} bytes)", payload.len());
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

pub fn run_shell_command(
    command: &str,
    cwd: Option<&str>,
    use_root: bool,
) -> Result<ShellCommandResult, CoreError> {
    if command.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "Shell command cannot be empty".to_string(),
        ));
    }

    let working_dir = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => {
            let path = PathBuf::from(dir);
            if !path.exists() {
                return Err(CoreError::NotFound(format!(
                    "Working directory not found: {}",
                    path.display()
                )));
            }
            if !path.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Working directory is not a directory: {}",
                    path.display()
                )));
            }
            path
        }
        None => std::env::current_dir()?,
    };

    let program = if use_root { "su" } else { "sh" };
    let output = Command::new(program)
        .arg("-c")
        .arg(command)
        .current_dir(&working_dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound && use_root {
                CoreError::NotFound("su binary not found (root access unavailable)".to_string())
            } else {
                CoreError::Io(err)
            }
        })?;

    Ok(ShellCommandResult {
        command: command.to_string(),
        cwd: working_dir.to_string_lossy().into_owned(),
        exit_code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        used_root: use_root,
    })
}
