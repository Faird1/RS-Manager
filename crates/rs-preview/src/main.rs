#![forbid(unsafe_code)]

use std::fs;
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{rejection::JsonRejection, DefaultBodyLimit, FromRequest, Request, State};
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use rs_core::{
    ApiError, ApkEditMetaRequest, ApkInfo, ApkSignResult, ArchiveFormat, ArscStringEntry,
    ArscUpdateItem, BatchRenamePreviewItem, BatchRenameRule, BookmarkPath, CoreError,
    DexClassSummary, DexStringHit, DirDiffItem, DirListing, EncodedTextDocument, EntryProperties,
    FileEntry, HexBytePatch, HexChunk, InstalledAppEntry, MediaPreview, NetConnectionConfig,
    OpStats, SearchHit, SearchQuery, ShellCommandResult, SigningKeyInfo, SortBy, SqliteDbOverview,
    SqliteTablePage, StorageAnalysis, TextDiffResult, TextDocument, TextTransformResult,
    WifiShareStatus,
};
use serde::Deserialize;
use tokio::sync::Semaphore;

const MAX_API_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_STATIC_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CONCURRENT_BLOCKING_TASKS: usize = 32;
const BLOCKING_TASK_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_TEXT_READ_BYTES: usize = 16 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES: usize = 32 * 1024 * 1024;
const MAX_HEX_CHUNK_LEN: usize = 65_536;
const MAX_HEX_SEARCH_HITS: usize = 10_000;
const MAX_SQLITE_QUERY_LIMIT: usize = 10_000;
const MAX_STORAGE_TOP_N: usize = 1_000;
const MAX_SEARCH_RESULTS: usize = 10_000;

const PREVIEW_TOKEN_HEADER: &str = "x-rs-preview-token";
const SEC_FETCH_SITE_HEADER: &str = "sec-fetch-site";

const PREVIEW_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'";

#[derive(Clone, Debug)]
struct BindConfig {
    bind_host: IpAddr,
    port: u16,
    is_remote: bool,
    allow_remote_shell: bool,
    api_token: String,
    dev_origin: Option<String>,
    remote_origin: Option<String>,
}

#[derive(Clone, Debug)]
struct PreviewSecurityConfig {
    bind_host: IpAddr,
    port: u16,
    is_remote: bool,
    allow_remote_shell: bool,
    api_token: String,
    dev_origin: Option<String>,
    remote_origin: Option<String>,
    dist_dir: PathBuf,
    blocking_semaphore: Arc<Semaphore>,
    blocking_timeout: Duration,
}

impl PreviewSecurityConfig {
    fn from_bind(bind: BindConfig, dist_dir: PathBuf) -> Self {
        Self {
            bind_host: bind.bind_host,
            port: bind.port,
            is_remote: bind.is_remote,
            allow_remote_shell: bind.allow_remote_shell,
            api_token: bind.api_token,
            dev_origin: bind.dev_origin,
            remote_origin: bind.remote_origin,
            dist_dir,
            blocking_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BLOCKING_TASKS)),
            blocking_timeout: BLOCKING_TASK_TIMEOUT,
        }
    }

    #[cfg(test)]
    fn for_test(dist_dir: PathBuf) -> Self {
        Self {
            bind_host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 3000,
            is_remote: false,
            allow_remote_shell: false,
            api_token: rs_core::generate_random_token_hex(32),
            dev_origin: None,
            remote_origin: None,
            dist_dir,
            blocking_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BLOCKING_TASKS)),
            blocking_timeout: BLOCKING_TASK_TIMEOUT,
        }
    }
}

fn validate_optional_origin(raw: Option<String>, env_name: &str) -> Result<Option<String>, String> {
    let Some(val) = raw else {
        return Ok(None);
    };
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if rs_core::security::contains_control_chars(trimmed)
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(format!(
            "Invalid {env_name}: must not contain whitespace or control characters"
        ));
    }
    let normalized = trimmed.trim_end_matches('/');
    let rest = normalized
        .strip_prefix("http://")
        .or_else(|| normalized.strip_prefix("https://"))
        .ok_or_else(|| format!("Invalid {env_name}: must start with http:// or https://"))?;
    if rest.is_empty() || rest.contains('/') || rest.contains('?') || rest.contains('#') {
        return Err(format!(
            "Invalid {env_name}: must be an origin (scheme://host[:port]) without path"
        ));
    }
    Ok(Some(normalized.to_ascii_lowercase()))
}

fn parse_bind_host(host_env: Option<&str>) -> Result<IpAddr, String> {
    let Some(raw) = host_env.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    };
    if raw.eq_ignore_ascii_case("localhost") {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    let unbracketed = raw
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(raw);
    unbracketed.parse::<IpAddr>().map_err(|_| {
        format!("Invalid RS_PREVIEW_HOST '{raw}': expected a valid IP address or 'localhost'")
    })
}

fn resolve_bind_config(
    host_env: Option<String>,
    port_env: Option<String>,
    allow_remote_env: Option<String>,
    token_env: Option<String>,
    enable_shell_env: Option<String>,
    dev_origin_env: Option<String>,
    remote_origin_env: Option<String>,
) -> Result<BindConfig, String> {
    let port: u16 = match port_env.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => raw
            .parse::<u16>()
            .map_err(|_| format!("Invalid PORT '{raw}': expected 0..=65535"))?,
        None => 3000,
    };

    let bind_host = parse_bind_host(host_env.as_deref())?;
    let is_remote = !bind_host.is_loopback();
    let allow_remote = allow_remote_env.as_deref().map(str::trim) == Some("1");
    let allow_remote_shell = enable_shell_env.as_deref().map(str::trim) == Some("1");

    let env_token = match token_env {
        Some(raw) => {
            if raw.trim().is_empty() {
                None
            } else {
                if rs_core::security::contains_control_chars(&raw)
                    || raw.chars().any(char::is_whitespace)
                    || HeaderValue::from_str(&raw).is_err()
                {
                    return Err(
                        "Invalid RS_PREVIEW_TOKEN: must be printable ASCII without whitespace or control characters"
                            .to_string(),
                    );
                }
                Some(raw)
            }
        }
        None => None,
    };

    if is_remote && (!allow_remote || env_token.is_none()) {
        return Err(format!(
            "Refusing to bind rs-preview to non-loopback address {bind_host}: set both RS_PREVIEW_ALLOW_REMOTE=1 and a non-empty RS_PREVIEW_TOKEN to allow remote access."
        ));
    }

    let api_token = env_token.unwrap_or_else(|| rs_core::generate_random_token_hex(32));
    let dev_origin = validate_optional_origin(dev_origin_env, "RS_PREVIEW_DEV_ORIGIN")?;
    let remote_origin = validate_optional_origin(remote_origin_env, "RS_PREVIEW_REMOTE_ORIGIN")?;

    Ok(BindConfig {
        bind_host,
        port,
        is_remote,
        allow_remote_shell,
        api_token,
        dev_origin,
        remote_origin,
    })
}

fn resolve_bind_config_from_env() -> Result<BindConfig, String> {
    resolve_bind_config(
        std::env::var("RS_PREVIEW_HOST").ok(),
        std::env::var("PORT").ok(),
        std::env::var("RS_PREVIEW_ALLOW_REMOTE").ok(),
        std::env::var("RS_PREVIEW_TOKEN").ok(),
        std::env::var("RS_PREVIEW_ENABLE_SHELL").ok(),
        std::env::var("RS_PREVIEW_DEV_ORIGIN").ok(),
        std::env::var("RS_PREVIEW_REMOTE_ORIGIN").ok(),
    )
}

fn format_host_ip(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => format!("[{v6}]"),
    }
}

fn origin_host_port(origin: &str) -> Option<&str> {
    origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
}

fn is_allowed_host(raw_host: &str, config: &PreviewSecurityConfig) -> bool {
    if raw_host.is_empty()
        || raw_host.chars().any(char::is_whitespace)
        || rs_core::security::contains_control_chars(raw_host)
    {
        return false;
    }
    let host = raw_host.to_ascii_lowercase();
    let port = config.port;

    if host == "127.0.0.1"
        || host == format!("127.0.0.1:{port}")
        || host == "localhost"
        || host == format!("localhost:{port}")
        || host == "[::1]"
        || host == format!("[::1]:{port}")
    {
        return true;
    }

    if config.is_remote {
        let bind_host_str = format_host_ip(config.bind_host).to_ascii_lowercase();
        if host == bind_host_str || host == format!("{bind_host_str}:{port}") {
            return true;
        }
        if let Some(ref remote_origin) = config.remote_origin {
            if let Some(authority) = origin_host_port(remote_origin) {
                if host == authority {
                    return true;
                }
            }
        }
    }

    false
}

fn is_allowed_origin(raw_origin: &str, config: &PreviewSecurityConfig) -> bool {
    if raw_origin.is_empty()
        || raw_origin.chars().any(char::is_whitespace)
        || rs_core::security::contains_control_chars(raw_origin)
    {
        return false;
    }
    let origin = raw_origin.to_ascii_lowercase();
    let port = config.port;

    if origin == format!("http://127.0.0.1:{port}")
        || origin == format!("http://localhost:{port}")
        || origin == format!("http://[::1]:{port}")
    {
        return true;
    }
    if port == 80
        && (origin == "http://127.0.0.1"
            || origin == "http://localhost"
            || origin == "http://[::1]")
    {
        return true;
    }

    if let Some(ref dev_origin) = config.dev_origin {
        if origin == *dev_origin {
            return true;
        }
    }

    if config.is_remote {
        let bind_host_str = format_host_ip(config.bind_host).to_ascii_lowercase();
        if origin == format!("http://{bind_host_str}:{port}")
            || (port == 80 && origin == format!("http://{bind_host_str}"))
        {
            return true;
        }
        if let Some(ref remote_origin) = config.remote_origin {
            if origin == *remote_origin {
                return true;
            }
        }
    }

    false
}

fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

fn is_remote_gated_shell_or_privilege_path(path: &str) -> bool {
    let normalized = path.trim_end_matches('/');
    matches!(
        normalized,
        "/api/run_shell_command" | "/api/set_root_mode" | "/api/set_privilege_mode"
    )
}

fn json_error_response(status: StatusCode, code: &str, message: &str) -> Response {
    AppError(
        status,
        ApiError {
            code: code.to_string(),
            message: message.to_string(),
        },
    )
    .into_response()
}

fn enforce_request_security(
    config: &PreviewSecurityConfig,
    req: &Request,
    is_api: bool,
) -> Result<(), Response> {
    // 1. Host header validation (anti-DNS-rebinding) on ALL requests.
    let mut host_values = req.headers().get_all(header::HOST).iter();
    let Some(host_val) = host_values.next() else {
        return Err(json_error_response(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Missing or forbidden Host header",
        ));
    };
    if host_values.next().is_some() {
        return Err(json_error_response(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Duplicate Host header",
        ));
    }
    let Ok(host_str) = host_val.to_str() else {
        return Err(json_error_response(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Invalid Host header",
        ));
    };
    if !is_allowed_host(host_str, config) {
        return Err(json_error_response(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Forbidden Host header",
        ));
    }

    if !is_api {
        return Ok(());
    }

    // 2. Anti-CSRF: Sec-Fetch-Site and Origin validation on ALL /api/* routes.
    for val in req.headers().get_all(SEC_FETCH_SITE_HEADER).iter() {
        let Ok(s) = val.to_str() else {
            return Err(json_error_response(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Invalid Sec-Fetch-Site header",
            ));
        };
        if s.trim().eq_ignore_ascii_case("cross-site") {
            return Err(json_error_response(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Cross-site requests are forbidden",
            ));
        }
    }

    let mut origin_values = req.headers().get_all(header::ORIGIN).iter();
    if let Some(origin_val) = origin_values.next() {
        if origin_values.next().is_some() {
            return Err(json_error_response(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Duplicate Origin header",
            ));
        }
        let Ok(origin_str) = origin_val.to_str() else {
            return Err(json_error_response(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Invalid Origin header",
            ));
        };
        if !is_allowed_origin(origin_str, config) {
            return Err(json_error_response(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Forbidden Origin header",
            ));
        }
    }

    // Same-origin / no-Origin preflight OPTIONS has no CORS support; reject without ACAO.
    if req.method() == Method::OPTIONS {
        let mut resp = json_error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "Method not allowed",
        );
        resp.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST"));
        return Err(resp);
    }

    // 3. Enforce Content-Type: application/json on ALL /api/* routes (incl. zero-arg endpoints).
    let mut ct_values = req.headers().get_all(header::CONTENT_TYPE).iter();
    let Some(ct_val) = ct_values.next() else {
        return Err(json_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json",
        ));
    };
    if ct_values.next().is_some() {
        return Err(json_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Duplicate Content-Type header",
        ));
    }
    let Ok(ct_str) = ct_val.to_str() else {
        return Err(json_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Invalid Content-Type header",
        ));
    };
    let media_type = ct_str.split(';').next().unwrap_or("").trim();
    if !media_type.eq_ignore_ascii_case("application/json") {
        return Err(json_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json",
        ));
    }

    // 4. Enforce X-RS-Preview-Token via constant-time comparison.
    let mut token_values = req.headers().get_all(PREVIEW_TOKEN_HEADER).iter();
    let Some(token_val) = token_values.next() else {
        return Err(json_error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid X-RS-Preview-Token",
        ));
    };
    if token_values.next().is_some() {
        return Err(json_error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid X-RS-Preview-Token",
        ));
    }
    let Ok(provided_token) = token_val.to_str() else {
        return Err(json_error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid X-RS-Preview-Token",
        ));
    };
    if !rs_core::constant_time_eq(provided_token.as_bytes(), config.api_token.as_bytes()) {
        return Err(json_error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid X-RS-Preview-Token",
        ));
    }

    // 5. Remote shell/privilege gate when bound non-loopback.
    if config.is_remote
        && !config.allow_remote_shell
        && is_remote_gated_shell_or_privilege_path(req.uri().path())
    {
        return Err(json_error_response(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Shell and privilege endpoints are disabled on remote bindings unless RS_PREVIEW_ENABLE_SHELL=1",
        ));
    }

    Ok(())
}

fn apply_security_headers(response: &mut Response, is_api: bool) {
    let headers = response.headers_mut();
    headers.remove(header::ACCESS_CONTROL_ALLOW_ORIGIN);
    headers.remove(header::ACCESS_CONTROL_ALLOW_METHODS);
    headers.remove(header::ACCESS_CONTROL_ALLOW_HEADERS);
    headers.remove(header::ACCESS_CONTROL_EXPOSE_HEADERS);
    headers.remove(header::ACCESS_CONTROL_ALLOW_CREDENTIALS);

    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(PREVIEW_CSP),
    );
    if is_api {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
}

async fn security_middleware(
    State(config): State<Arc<PreviewSecurityConfig>>,
    req: Request,
    next: Next,
) -> Response {
    let is_api = is_api_path(req.uri().path());
    let mut response = match enforce_request_security(&config, &req, is_api) {
        Ok(()) => next.run(req).await,
        Err(err_resp) => err_resp,
    };
    apply_security_headers(&mut response, is_api);
    response
}

fn html_escape_attr(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}

fn inject_preview_token(html: &str, token: &str) -> String {
    let escaped = html_escape_attr(token);
    let meta_tag = format!(r#"<meta name="rs-preview-token" content="{escaped}" />"#);
    let lower = html.to_ascii_lowercase();

    if let Some(head_pos) = lower.find("<head") {
        if let Some(rel_end) = lower[head_pos..].find('>') {
            let insert_at = head_pos + rel_end + 1;
            let mut out = String::with_capacity(html.len() + meta_tag.len() + 2);
            out.push_str(&html[..insert_at]);
            out.push('\n');
            out.push_str(&meta_tag);
            out.push_str(&html[insert_at..]);
            return out;
        }
    }

    if let Some(html_pos) = lower.find("<html") {
        if let Some(rel_end) = lower[html_pos..].find('>') {
            let insert_at = html_pos + rel_end + 1;
            let head_block = format!("<head>{meta_tag}</head>");
            let mut out = String::with_capacity(html.len() + head_block.len());
            out.push_str(&html[..insert_at]);
            out.push_str(&head_block);
            out.push_str(&html[insert_at..]);
            return out;
        }
    }

    format!("{meta_tag}\n{html}")
}

fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_path(raw: &str) -> Result<String, StatusCode> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(StatusCode::BAD_REQUEST);
            }
            let hi = decode_hex_nibble(bytes[i + 1]).ok_or(StatusCode::BAD_REQUEST)?;
            let lo = decode_hex_nibble(bytes[i + 2]).ok_or(StatusCode::BAD_REQUEST)?;
            let decoded = (hi << 4) | lo;
            if matches!(decoded, b'\0' | b'/' | b'\\') {
                return Err(StatusCode::FORBIDDEN);
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| StatusCode::BAD_REQUEST)
}

fn infer_static_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn looks_like_asset_path(decoded_path: &str, segments: &[&str]) -> bool {
    if decoded_path.starts_with("/assets/") {
        return true;
    }
    let Some(last) = segments.last() else {
        return false;
    };
    let Some((_, ext)) = last.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs"
            | "css"
            | "map"
            | "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "gif"
            | "svg"
            | "ico"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "json"
            | "wasm"
            | "txt"
            | "xml"
    )
}

fn build_static_response(
    status: StatusCode,
    content_type: &'static str,
    cache_control: Option<&'static str>,
    body_bytes: Vec<u8>,
    is_head: bool,
) -> Response {
    let len = body_bytes.len();
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, len);
    if let Some(cc) = cache_control {
        builder = builder.header(header::CACHE_CONTROL, cc);
    }
    let body = if is_head {
        Body::empty()
    } else {
        Body::from(body_bytes)
    };
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn serve_index_html(canonical_dist: &Path, token: &str, is_head: bool) -> Response {
    let index_path = canonical_dist.join("index.html");
    let Ok(lmeta) = fs::symlink_metadata(&index_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if lmeta.file_type().is_symlink() {
        let Ok(canon) = fs::canonicalize(&index_path) else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if !canon.starts_with(canonical_dist) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let Ok(canon_index) = fs::canonicalize(&index_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !canon_index.starts_with(canonical_dist) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(file) = fs::File::open(&canon_index) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(fmeta) = file.metadata() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !fmeta.is_file() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(raw_bytes) = rs_core::security::read_limited(file, MAX_STATIC_FILE_BYTES) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let html = String::from_utf8_lossy(&raw_bytes);
    let injected = inject_preview_token(&html, token);
    build_static_response(
        StatusCode::OK,
        "text/html; charset=utf-8",
        Some("no-store"),
        injected.into_bytes(),
        is_head,
    )
}

fn serve_static_sync(config: &PreviewSecurityConfig, raw_path: &str, is_head: bool) -> Response {
    if raw_path.contains('\0') || raw_path.contains('\\') {
        return StatusCode::FORBIDDEN.into_response();
    }
    let decoded = match percent_decode_path(raw_path) {
        Ok(p) => p,
        Err(status) => return status.into_response(),
    };
    if decoded.contains('\0')
        || decoded.contains('\\')
        || rs_core::security::contains_control_chars(&decoded)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Ok(canonical_dist) = fs::canonicalize(&config.dist_dir) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !canonical_dist.is_dir() {
        return StatusCode::NOT_FOUND.into_response();
    }

    if decoded == "/" || decoded == "/index.html" {
        return serve_index_html(&canonical_dist, &config.api_token, is_head);
    }

    let segments: Vec<&str> = decoded.split('/').filter(|seg| !seg.is_empty()).collect();
    if segments.is_empty() {
        return serve_index_html(&canonical_dist, &config.api_token, is_head);
    }

    for seg in &segments {
        if *seg == "." || *seg == ".." || seg.starts_with('.') {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    let mut cur = canonical_dist.clone();
    let mut missing = false;
    for seg in &segments {
        cur = cur.join(seg);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let Ok(canon) = fs::canonicalize(&cur) else {
                        return StatusCode::FORBIDDEN.into_response();
                    };
                    if !canon.starts_with(&canonical_dist) {
                        return StatusCode::FORBIDDEN.into_response();
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                missing = true;
                break;
            }
            Err(_) => return StatusCode::FORBIDDEN.into_response(),
        }
    }

    if missing {
        if looks_like_asset_path(&decoded, &segments) {
            return StatusCode::NOT_FOUND.into_response();
        }
        return serve_index_html(&canonical_dist, &config.api_token, is_head);
    }

    let Ok(canon) = fs::canonicalize(&cur) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if !canon.starts_with(&canonical_dist) {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Ok(meta) = fs::metadata(&canon) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if meta.is_dir() {
        let dir_index = canon.join("index.html");
        if dir_index.is_file() {
            if let Ok(canon_dir_idx) = fs::canonicalize(&dir_index) {
                if !canon_dir_idx.starts_with(&canonical_dist) {
                    return StatusCode::FORBIDDEN.into_response();
                }
                if let Ok(file) = fs::File::open(&canon_dir_idx) {
                    if let Ok(bytes) = rs_core::security::read_limited(file, MAX_STATIC_FILE_BYTES)
                    {
                        let html = String::from_utf8_lossy(&bytes);
                        let injected = inject_preview_token(&html, &config.api_token);
                        return build_static_response(
                            StatusCode::OK,
                            "text/html; charset=utf-8",
                            Some("no-store"),
                            injected.into_bytes(),
                            is_head,
                        );
                    }
                }
            }
        }
        return serve_index_html(&canonical_dist, &config.api_token, is_head);
    }

    if !meta.is_file() {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Ok(file) = fs::File::open(&canon) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(fmeta) = file.metadata() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !fmeta.is_file() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(bytes) = rs_core::security::read_limited(file, MAX_STATIC_FILE_BYTES) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    let content_type = infer_static_content_type(&canon);
    let cache_control = if content_type.starts_with("text/html") {
        Some("no-store")
    } else {
        None
    };
    build_static_response(StatusCode::OK, content_type, cache_control, bytes, is_head)
}

async fn handle_static(State(config): State<Arc<PreviewSecurityConfig>>, req: Request) -> Response {
    let is_head = match *req.method() {
        Method::GET => false,
        Method::HEAD => true,
        _ => {
            let mut resp = StatusCode::METHOD_NOT_ALLOWED.into_response();
            resp.headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            return resp;
        }
    };
    let raw_path = req.uri().path().to_string();
    tokio::task::spawn_blocking(move || serve_static_sync(&config, &raw_path, is_head))
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Debug)]
struct AppError(StatusCode, ApiError);

impl From<CoreError> for AppError {
    fn from(err: CoreError) -> Self {
        let status = match &err {
            CoreError::NotFound(_) => StatusCode::NOT_FOUND,
            CoreError::PermissionDenied(_) => StatusCode::FORBIDDEN,
            CoreError::AlreadyExists(_) => StatusCode::CONFLICT,
            CoreError::InvalidInput(_)
            | CoreError::BinaryFile(_)
            | CoreError::FileTooLarge { .. }
            | CoreError::Archive(_) => StatusCode::BAD_REQUEST,
            CoreError::Network(_) => StatusCode::BAD_GATEWAY,
            CoreError::Unsupported(_) => StatusCode::NOT_IMPLEMENTED,
            CoreError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, ApiError::from(err))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

struct AppJson<T>(T);

impl<S, T> FromRequest<S> for AppJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(rejection) => {
                let (status, code, message) = match rejection.status() {
                    StatusCode::PAYLOAD_TOO_LARGE => (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "payload_too_large",
                        "Request body exceeds maximum allowed size",
                    ),
                    StatusCode::UNSUPPORTED_MEDIA_TYPE => (
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "unsupported_media_type",
                        "Content-Type must be application/json",
                    ),
                    _ => (
                        StatusCode::BAD_REQUEST,
                        "invalid_input",
                        "Invalid or malformed JSON request body",
                    ),
                };
                Err(AppError(
                    status,
                    ApiError {
                        code: code.to_string(),
                        message: message.to_string(),
                    },
                ))
            }
        }
    }
}

fn validate_optional_empty_body(body: &Bytes) -> Result<(), AppError> {
    if !body.is_empty() {
        serde_json::from_slice::<serde_json::Value>(body).map_err(|_| {
            AppError(
                StatusCode::BAD_REQUEST,
                ApiError {
                    code: "invalid_input".to_string(),
                    message: "Invalid JSON request body".to_string(),
                },
            )
        })?;
    }
    Ok(())
}

async fn run_blocking<T, F>(state: &PreviewSecurityConfig, f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CoreError> + Send + 'static,
{
    let permit = state
        .blocking_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            AppError(
                StatusCode::SERVICE_UNAVAILABLE,
                ApiError {
                    code: "busy".to_string(),
                    message: "Server is busy; too many concurrent requests".to_string(),
                },
            )
        })?;

    let handle = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        f()
    });

    match tokio::time::timeout(state.blocking_timeout, handle).await {
        Ok(Ok(result)) => result.map_err(AppError::from),
        Ok(Err(_)) => Err(AppError(
            StatusCode::INTERNAL_SERVER_ERROR,
            ApiError {
                code: "io_error".to_string(),
                message: "Internal background task failed".to_string(),
            },
        )),
        Err(_) => Err(AppError(
            StatusCode::GATEWAY_TIMEOUT,
            ApiError {
                code: "timeout".to_string(),
                message: "Operation timed out".to_string(),
            },
        )),
    }
}

// --- Request Payloads ---

#[derive(Debug, Deserialize)]
struct ListDirRequest {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
    #[serde(default)]
    sort_by: SortBy,
}

#[derive(Debug, Deserialize)]
struct TransferEntriesRequest {
    sources: Vec<String>,
    target_dir: String,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
struct DeleteEntriesRequest {
    paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CreateEntryRequest {
    parent_dir: String,
    name: String,
}

#[derive(Debug, Deserialize)]
struct RenameEntryRequest {
    path: String,
    new_name: String,
}

#[derive(Debug, Deserialize)]
struct ReadTextFileRequest {
    path: String,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct WriteTextFileRequest {
    path: String,
    content: String,
}

#[derive(Debug, Deserialize)]
struct CreateArchiveRequest {
    sources: Vec<String>,
    archive_path: String,
    format: ArchiveFormat,
}

#[derive(Debug, Deserialize)]
struct ExtractArchiveRequest {
    archive_path: String,
    target_dir: String,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
struct BatchRenameRequest {
    paths: Vec<String>,
    rule: BatchRenameRule,
}

#[derive(Debug, Deserialize)]
struct EntryPropertiesRequest {
    path: String,
    #[serde(default)]
    compute_hashes: bool,
}

#[derive(Debug, Deserialize)]
struct SetPermissionsRequest {
    path: String,
    mode_octal: String,
    #[serde(default)]
    recursive: bool,
}

#[derive(Debug, Deserialize)]
struct CreateSymlinkRequest {
    target_path: String,
    link_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SearchEntriesPayload {
    Wrapped { query: SearchQuery },
    Direct(SearchQuery),
}

#[derive(Debug, Deserialize)]
struct DiffTextFilesRequest {
    left_path: String,
    right_path: String,
}

#[derive(Debug, Deserialize)]
struct DiffDirectoriesRequest {
    left_dir: String,
    right_dir: String,
}

#[derive(Debug, Deserialize)]
struct SetRootModeRequest {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
struct InspectApkRequest {
    apk_path: String,
}

#[derive(Debug, Deserialize)]
struct DecompileAxmlRequest {
    path_or_vfs: String,
}

#[derive(Debug, Deserialize)]
struct SaveAxmlInApkRequest {
    apk_path: String,
    entry_name: String,
    xml_text: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum EditApkMetadataPayload {
    Wrapped { req: ApkEditMetaRequest },
    Direct(ApkEditMetaRequest),
}

#[derive(Debug, Deserialize)]
struct ListArscStringsRequest {
    apk_path: String,
    #[serde(default)]
    locale_filter: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateArscStringsRequest {
    apk_path: String,
    updates: Vec<ArscUpdateItem>,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct ListDexClassesRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DisassembleDexClassRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    dex_name: Option<String>,
    class_descriptor: String,
}

#[derive(Debug, Deserialize)]
struct SearchDexStringsRequest {
    apk_or_dex_path: String,
    query: String,
    #[serde(default)]
    use_regex: bool,
}

#[derive(Debug, Deserialize)]
struct ReplaceDexStringsRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    dex_name: Option<String>,
    find: String,
    replace: String,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct SignAndAlignApkRequest {
    apk_path: String,
    #[serde(default)]
    output_path: Option<String>,
    #[serde(default)]
    key_pem: Option<String>,
    #[serde(default)]
    cert_pem: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MergeSplitApkRequest {
    bundle_path: String,
    output_apk_path: String,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct ReadEncodedTextRequest {
    path: String,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WriteEncodedTextRequest {
    path: String,
    content: String,
    encoding: String,
    line_ending: String,
}

#[derive(Debug, Deserialize)]
struct ReadHexChunkRequest {
    path: String,
    offset: u64,
    length: usize,
}

#[derive(Debug, Deserialize)]
struct PatchHexBytesRequest {
    path: String,
    patches: Vec<HexBytePatch>,
}

#[derive(Debug, Deserialize)]
struct SearchHexBytesRequest {
    path: String,
    pattern_hex_or_ascii: String,
    #[serde(default)]
    is_hex: bool,
    max_hits: usize,
}

#[derive(Debug, Deserialize)]
struct ReadMediaPreviewRequest {
    path: String,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct PathOnlyRequest {
    path: String,
}

#[derive(Debug, Deserialize)]
struct QuerySqliteTableRequest {
    path: String,
    table_name: String,
    offset: usize,
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SaveNetConnectionPayload {
    Wrapped { config: NetConnectionConfig },
    Direct(NetConnectionConfig),
}

#[derive(Debug, Deserialize)]
struct DeleteNetConnectionRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
struct NetListDirRequest {
    conn_id: String,
    remote_path: String,
}

#[derive(Debug, Deserialize)]
struct NetDownloadRequest {
    conn_id: String,
    remote_path: String,
    local_target_dir: String,
}

#[derive(Debug, Deserialize)]
struct NetUploadRequest {
    conn_id: String,
    local_source_path: String,
    remote_target_dir: String,
}

#[derive(Debug, Deserialize)]
struct StartWifiShareRequest {
    shared_dir: String,
    #[serde(default)]
    port: Option<u16>,
}

#[derive(Debug, Deserialize)]
struct RunShellCommandRequest {
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    use_root: bool,
}

#[derive(Debug, Deserialize)]
struct AnalyzeStorageRequest {
    path: String,
    #[serde(default)]
    top_n: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct CleanEmptyDirsRequest {
    path: String,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, Deserialize)]
struct AddUserBookmarkRequest {
    label: String,
    path: String,
}

#[derive(Debug, Deserialize)]
struct SetPrivilegeModeRequest {
    mode: String,
}

#[derive(Debug, Deserialize)]
struct GenerateSigningKeyRequest {
    name: String,
    #[serde(default)]
    common_name: String,
    #[serde(default)]
    organization: String,
}

#[derive(Debug, Deserialize)]
struct ImportSigningKeyRequest {
    name: String,
    key_pem: String,
    cert_pem: String,
}

#[derive(Debug, Deserialize)]
struct DeleteSigningKeyRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
struct SignApkWithKeyIdRequest {
    apk_path: String,
    #[serde(default)]
    output_path: Option<String>,
    key_id: String,
}

#[derive(Debug, Deserialize)]
struct TransformTextRequest {
    input: String,
    operation: String,
}

// --- Handlers: VFS & Archive ---

async fn handle_get_bookmarks(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    validate_optional_empty_body(&body)?;
    let bookmarks = run_blocking(&state, || Ok(rs_core::default_bookmarks())).await?;
    Ok(Json(bookmarks))
}

async fn handle_list_dir(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ListDirRequest>,
) -> Result<Json<DirListing>, AppError> {
    let listing = run_blocking(&state, move || {
        rs_core::list_dir(req.path.as_deref(), req.show_hidden, req.sort_by)
    })
    .await?;
    Ok(Json(listing))
}

async fn handle_copy_entries(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::copy_entries(&req.sources, &req.target_dir, req.overwrite)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_move_entries(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::move_entries(&req.sources, &req.target_dir, req.overwrite)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_delete_entries(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DeleteEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || rs_core::delete_entries(&req.paths)).await?;
    Ok(Json(stats))
}

async fn handle_create_dir(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::create_dir(&req.parent_dir, &req.name)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_create_file(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::create_file(&req.parent_dir, &req.name)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_rename_entry(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<RenameEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::rename_entry(&req.path, &req.new_name)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_read_text_file(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ReadTextFileRequest>,
) -> Result<Json<TextDocument>, AppError> {
    let clamped_max = req.max_bytes.map(|n| n.min(MAX_TEXT_READ_BYTES));
    let doc = run_blocking(&state, move || {
        rs_core::read_text_file(&req.path, clamped_max)
    })
    .await?;
    Ok(Json(doc))
}

async fn handle_write_text_file(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<WriteTextFileRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::write_text_file(&req.path, &req.content)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_create_archive(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<CreateArchiveRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::create_archive(&req.sources, &req.archive_path, req.format)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_extract_archive(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ExtractArchiveRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::extract_archive(&req.archive_path, &req.target_dir, req.overwrite)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_batch_rename_preview(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<BatchRenameRequest>,
) -> Result<Json<Vec<BatchRenamePreviewItem>>, AppError> {
    let items = run_blocking(&state, move || {
        rs_core::batch_rename_preview(&req.paths, &req.rule)
    })
    .await?;
    Ok(Json(items))
}

async fn handle_batch_rename_apply(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<BatchRenameRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::batch_rename_apply(&req.paths, &req.rule)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_get_entry_properties(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<EntryPropertiesRequest>,
) -> Result<Json<EntryProperties>, AppError> {
    let props = run_blocking(&state, move || {
        rs_core::get_entry_properties(&req.path, req.compute_hashes)
    })
    .await?;
    Ok(Json(props))
}

async fn handle_set_permissions(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SetPermissionsRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::set_permissions(&req.path, &req.mode_octal, req.recursive)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_create_symlink(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<CreateSymlinkRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::create_symlink(&req.target_path, &req.link_path)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_search_entries(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(payload): AppJson<SearchEntriesPayload>,
) -> Result<Json<Vec<SearchHit>>, AppError> {
    let mut query = match payload {
        SearchEntriesPayload::Wrapped { query } | SearchEntriesPayload::Direct(query) => query,
    };
    query.max_results = query.max_results.map(|n| n.min(MAX_SEARCH_RESULTS));
    let hits = run_blocking(&state, move || rs_core::search_entries(&query)).await?;
    Ok(Json(hits))
}

async fn handle_diff_text_files(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DiffTextFilesRequest>,
) -> Result<Json<TextDiffResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::diff_text_files(&req.left_path, &req.right_path)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_diff_directories(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DiffDirectoriesRequest>,
) -> Result<Json<Vec<DirDiffItem>>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::diff_directories(&req.left_dir, &req.right_dir)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_set_root_mode(
    AppJson(req): AppJson<SetRootModeRequest>,
) -> Result<Json<()>, AppError> {
    rs_core::set_root_mode(req.enabled);
    Ok(Json(()))
}

async fn handle_get_root_mode(body: Bytes) -> Result<Json<bool>, AppError> {
    validate_optional_empty_body(&body)?;
    Ok(Json(rs_core::get_root_mode()))
}

// --- Handlers: APK Toolkit ---

async fn handle_inspect_apk(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<InspectApkRequest>,
) -> Result<Json<ApkInfo>, AppError> {
    let info = run_blocking(&state, move || rs_core::inspect_apk(&req.apk_path)).await?;
    Ok(Json(info))
}

async fn handle_decompile_axml(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DecompileAxmlRequest>,
) -> Result<Json<String>, AppError> {
    let xml = run_blocking(&state, move || rs_core::decompile_axml(&req.path_or_vfs)).await?;
    Ok(Json(xml))
}

async fn handle_save_axml_in_apk(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SaveAxmlInApkRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::save_axml_in_apk(&req.apk_path, &req.entry_name, &req.xml_text)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_edit_apk_metadata(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(payload): AppJson<EditApkMetadataPayload>,
) -> Result<Json<ApkSignResult>, AppError> {
    let req = match payload {
        EditApkMetadataPayload::Wrapped { req } | EditApkMetadataPayload::Direct(req) => req,
    };
    let res = run_blocking(&state, move || rs_core::edit_apk_metadata(&req)).await?;
    Ok(Json(res))
}

async fn handle_list_arsc_strings(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ListArscStringsRequest>,
) -> Result<Json<Vec<ArscStringEntry>>, AppError> {
    let entries = run_blocking(&state, move || {
        rs_core::list_arsc_strings(
            &req.apk_path,
            req.locale_filter.as_deref(),
            req.query.as_deref(),
        )
    })
    .await?;
    Ok(Json(entries))
}

async fn handle_update_arsc_strings(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<UpdateArscStringsRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::update_arsc_strings(&req.apk_path, &req.updates, req.auto_sign)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_list_dex_classes(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ListDexClassesRequest>,
) -> Result<Json<Vec<DexClassSummary>>, AppError> {
    let classes = run_blocking(&state, move || {
        rs_core::list_dex_classes(&req.apk_or_dex_path, req.query.as_deref())
    })
    .await?;
    Ok(Json(classes))
}

async fn handle_disassemble_dex_class(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DisassembleDexClassRequest>,
) -> Result<Json<String>, AppError> {
    let smali = run_blocking(&state, move || {
        rs_core::disassemble_dex_class(
            &req.apk_or_dex_path,
            req.dex_name.as_deref(),
            &req.class_descriptor,
        )
    })
    .await?;
    Ok(Json(smali))
}

async fn handle_search_dex_strings(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SearchDexStringsRequest>,
) -> Result<Json<Vec<DexStringHit>>, AppError> {
    let hits = run_blocking(&state, move || {
        rs_core::search_dex_strings(&req.apk_or_dex_path, &req.query, req.use_regex)
    })
    .await?;
    Ok(Json(hits))
}

async fn handle_replace_dex_strings(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ReplaceDexStringsRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::replace_dex_strings(
            &req.apk_or_dex_path,
            req.dex_name.as_deref(),
            &req.find,
            &req.replace,
            req.auto_sign,
        )
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_sign_and_align_apk(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SignAndAlignApkRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::sign_and_align_apk(
            &req.apk_path,
            req.output_path.as_deref(),
            req.key_pem.as_deref(),
            req.cert_pem.as_deref(),
        )
    })
    .await?;
    Ok(Json(res))
}

async fn handle_merge_split_apk(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<MergeSplitApkRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::merge_split_apk(&req.bundle_path, &req.output_apk_path, req.auto_sign)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_list_installed_apks(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<Vec<InstalledAppEntry>>, AppError> {
    validate_optional_empty_body(&body)?;
    let apps = run_blocking(&state, rs_core::list_installed_apks).await?;
    Ok(Json(apps))
}

// --- Handlers: Editors, SQLite, Network, Wi-Fi Share, Shell ---

async fn handle_read_encoded_text(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ReadEncodedTextRequest>,
) -> Result<Json<EncodedTextDocument>, AppError> {
    let doc = run_blocking(&state, move || {
        rs_core::read_encoded_text(&req.path, req.encoding.as_deref())
    })
    .await?;
    Ok(Json(doc))
}

async fn handle_write_encoded_text(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<WriteEncodedTextRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::write_encoded_text(&req.path, &req.content, &req.encoding, &req.line_ending)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_read_hex_chunk(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ReadHexChunkRequest>,
) -> Result<Json<HexChunk>, AppError> {
    let clamped_len = req.length.clamp(1, MAX_HEX_CHUNK_LEN);
    let chunk = run_blocking(&state, move || {
        rs_core::read_hex_chunk(&req.path, req.offset, clamped_len)
    })
    .await?;
    Ok(Json(chunk))
}

async fn handle_patch_hex_bytes(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<PatchHexBytesRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(&state, move || {
        rs_core::patch_hex_bytes(&req.path, &req.patches)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_search_hex_bytes(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SearchHexBytesRequest>,
) -> Result<Json<Vec<u64>>, AppError> {
    let clamped_hits = req.max_hits.min(MAX_HEX_SEARCH_HITS);
    let offsets = run_blocking(&state, move || {
        rs_core::search_hex_bytes(
            &req.path,
            &req.pattern_hex_or_ascii,
            req.is_hex,
            clamped_hits,
        )
    })
    .await?;
    Ok(Json(offsets))
}

async fn handle_read_media_preview(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ReadMediaPreviewRequest>,
) -> Result<Json<MediaPreview>, AppError> {
    let clamped_max = req.max_bytes.map(|n| n.min(MAX_MEDIA_PREVIEW_BYTES));
    let media = run_blocking(&state, move || {
        rs_core::read_media_preview(&req.path, clamped_max)
    })
    .await?;
    Ok(Json(media))
}

async fn handle_inspect_sqlite_db(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<PathOnlyRequest>,
) -> Result<Json<SqliteDbOverview>, AppError> {
    let db = run_blocking(&state, move || rs_core::inspect_sqlite_db(&req.path)).await?;
    Ok(Json(db))
}

async fn handle_query_sqlite_table(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<QuerySqliteTableRequest>,
) -> Result<Json<SqliteTablePage>, AppError> {
    let clamped_limit = req.limit.min(MAX_SQLITE_QUERY_LIMIT);
    let page = run_blocking(&state, move || {
        rs_core::query_sqlite_table(&req.path, &req.table_name, req.offset, clamped_limit)
    })
    .await?;
    Ok(Json(page))
}

async fn handle_list_net_connections(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<Vec<NetConnectionConfig>>, AppError> {
    validate_optional_empty_body(&body)?;
    let conns = run_blocking(&state, rs_core::list_net_connections).await?;
    Ok(Json(conns))
}

async fn handle_save_net_connection(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(payload): AppJson<SaveNetConnectionPayload>,
) -> Result<Json<NetConnectionConfig>, AppError> {
    let config = match payload {
        SaveNetConnectionPayload::Wrapped { config } | SaveNetConnectionPayload::Direct(config) => {
            config
        }
    };
    let saved = run_blocking(&state, move || rs_core::save_net_connection(config)).await?;
    Ok(Json(saved))
}

async fn handle_delete_net_connection(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DeleteNetConnectionRequest>,
) -> Result<Json<()>, AppError> {
    run_blocking(&state, move || rs_core::delete_net_connection(&req.id)).await?;
    Ok(Json(()))
}

async fn handle_net_list_dir(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<NetListDirRequest>,
) -> Result<Json<DirListing>, AppError> {
    let listing = run_blocking(&state, move || {
        rs_core::net_list_dir(&req.conn_id, &req.remote_path)
    })
    .await?;
    Ok(Json(listing))
}

async fn handle_net_download_to_local(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<NetDownloadRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::net_download_to_local(&req.conn_id, &req.remote_path, &req.local_target_dir)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_net_upload_from_local(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<NetUploadRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(&state, move || {
        rs_core::net_upload_from_local(&req.conn_id, &req.local_source_path, &req.remote_target_dir)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_start_wifi_share(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<StartWifiShareRequest>,
) -> Result<Json<WifiShareStatus>, AppError> {
    let status = run_blocking(&state, move || {
        rs_core::start_wifi_share(&req.shared_dir, req.port)
    })
    .await?;
    Ok(Json(status))
}

async fn handle_stop_wifi_share(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<WifiShareStatus>, AppError> {
    validate_optional_empty_body(&body)?;
    let status = run_blocking(&state, rs_core::stop_wifi_share).await?;
    Ok(Json(status))
}

async fn handle_wifi_share_status(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<WifiShareStatus>, AppError> {
    validate_optional_empty_body(&body)?;
    let status = run_blocking(&state, rs_core::wifi_share_status).await?;
    Ok(Json(status))
}

async fn handle_run_shell_command(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<RunShellCommandRequest>,
) -> Result<Json<ShellCommandResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::run_shell_command(&req.command, req.cwd.as_deref(), req.use_root)
    })
    .await?;
    Ok(Json(res))
}

// --- Handlers: Storage Analyzer, Bookmarks, Privilege Mode, Multi-Keystore & Dev Toolbox ---

async fn handle_analyze_storage(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<AnalyzeStorageRequest>,
) -> Result<Json<StorageAnalysis>, AppError> {
    let clamped_top_n = req.top_n.map(|n| n.min(MAX_STORAGE_TOP_N));
    let analysis = run_blocking(&state, move || {
        rs_core::analyze_storage(&req.path, clamped_top_n)
    })
    .await?;
    Ok(Json(analysis))
}

async fn handle_clean_empty_dirs(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<CleanEmptyDirsRequest>,
) -> Result<Json<Vec<String>>, AppError> {
    let removed = run_blocking(&state, move || {
        rs_core::clean_empty_dirs(&req.path, req.dry_run)
    })
    .await?;
    Ok(Json(removed))
}

async fn handle_list_user_bookmarks(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    validate_optional_empty_body(&body)?;
    let bookmarks = run_blocking(&state, rs_core::list_user_bookmarks).await?;
    Ok(Json(bookmarks))
}

async fn handle_add_user_bookmark(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<AddUserBookmarkRequest>,
) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    let bookmarks = run_blocking(&state, move || {
        rs_core::add_user_bookmark(&req.label, &req.path)
    })
    .await?;
    Ok(Json(bookmarks))
}

async fn handle_remove_user_bookmark(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<PathOnlyRequest>,
) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    let bookmarks = run_blocking(&state, move || rs_core::remove_user_bookmark(&req.path)).await?;
    Ok(Json(bookmarks))
}

async fn handle_set_privilege_mode(
    AppJson(req): AppJson<SetPrivilegeModeRequest>,
) -> Result<Json<String>, AppError> {
    let mode = rs_core::set_privilege_mode(&req.mode)?;
    Ok(Json(mode))
}

async fn handle_get_privilege_mode(body: Bytes) -> Result<Json<String>, AppError> {
    validate_optional_empty_body(&body)?;
    Ok(Json(rs_core::get_privilege_mode()))
}

async fn handle_list_signing_keys(
    State(state): State<Arc<PreviewSecurityConfig>>,
    body: Bytes,
) -> Result<Json<Vec<SigningKeyInfo>>, AppError> {
    validate_optional_empty_body(&body)?;
    let keys = run_blocking(&state, rs_core::list_signing_keys).await?;
    Ok(Json(keys))
}

async fn handle_generate_signing_key(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<GenerateSigningKeyRequest>,
) -> Result<Json<SigningKeyInfo>, AppError> {
    let info = run_blocking(&state, move || {
        rs_core::generate_signing_key(&req.name, &req.common_name, &req.organization)
    })
    .await?;
    Ok(Json(info))
}

async fn handle_import_signing_key(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<ImportSigningKeyRequest>,
) -> Result<Json<SigningKeyInfo>, AppError> {
    let info = run_blocking(&state, move || {
        rs_core::import_signing_key(&req.name, &req.key_pem, &req.cert_pem)
    })
    .await?;
    Ok(Json(info))
}

async fn handle_delete_signing_key(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<DeleteSigningKeyRequest>,
) -> Result<Json<()>, AppError> {
    run_blocking(&state, move || rs_core::delete_signing_key(&req.id)).await?;
    Ok(Json(()))
}

async fn handle_sign_apk_with_key_id(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<SignApkWithKeyIdRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::sign_apk_with_key_id(&req.apk_path, req.output_path.as_deref(), &req.key_id)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_transform_text(
    State(state): State<Arc<PreviewSecurityConfig>>,
    AppJson(req): AppJson<TransformTextRequest>,
) -> Result<Json<TextTransformResult>, AppError> {
    let res = run_blocking(&state, move || {
        rs_core::transform_text(&req.input, &req.operation)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_api_not_found() -> AppError {
    AppError(
        StatusCode::NOT_FOUND,
        ApiError {
            code: "not_found".to_string(),
            message: "Unknown API endpoint".to_string(),
        },
    )
}

fn resolve_ui_dist() -> PathBuf {
    if let Some(env_dist) = std::env::var_os("RS_MANAGER_UI_DIST").filter(|v| !v.is_empty()) {
        return PathBuf::from(env_dist);
    }

    let local_dist = PathBuf::from("./ui/dist");
    if local_dist.is_dir() {
        return local_dist;
    }

    let manifest_dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist");
    if manifest_dist.is_dir() {
        return manifest_dist;
    }

    local_dist
}

fn build_app_with_config(config: PreviewSecurityConfig) -> Router {
    let state = Arc::new(config);

    let api_router = Router::new()
        // VFS & Archive
        .route("/get_bookmarks", post(handle_get_bookmarks))
        .route("/default_bookmarks", post(handle_get_bookmarks))
        .route("/list_dir", post(handle_list_dir))
        .route("/copy_entries", post(handle_copy_entries))
        .route("/move_entries", post(handle_move_entries))
        .route("/delete_entries", post(handle_delete_entries))
        .route("/create_dir", post(handle_create_dir))
        .route("/create_file", post(handle_create_file))
        .route("/rename_entry", post(handle_rename_entry))
        .route("/read_text_file", post(handle_read_text_file))
        .route("/write_text_file", post(handle_write_text_file))
        .route("/create_archive", post(handle_create_archive))
        .route("/extract_archive", post(handle_extract_archive))
        .route("/batch_rename_preview", post(handle_batch_rename_preview))
        .route("/batch_rename_apply", post(handle_batch_rename_apply))
        .route("/get_entry_properties", post(handle_get_entry_properties))
        .route("/set_permissions", post(handle_set_permissions))
        .route("/create_symlink", post(handle_create_symlink))
        .route("/search_entries", post(handle_search_entries))
        .route("/diff_text_files", post(handle_diff_text_files))
        .route("/diff_directories", post(handle_diff_directories))
        .route("/set_root_mode", post(handle_set_root_mode))
        .route("/get_root_mode", post(handle_get_root_mode))
        .route("/analyze_storage", post(handle_analyze_storage))
        .route("/clean_empty_dirs", post(handle_clean_empty_dirs))
        .route("/list_user_bookmarks", post(handle_list_user_bookmarks))
        .route("/add_user_bookmark", post(handle_add_user_bookmark))
        .route("/remove_user_bookmark", post(handle_remove_user_bookmark))
        .route("/set_privilege_mode", post(handle_set_privilege_mode))
        .route("/get_privilege_mode", post(handle_get_privilege_mode))
        // APK Toolkit
        .route("/inspect_apk", post(handle_inspect_apk))
        .route("/decompile_axml", post(handle_decompile_axml))
        .route("/save_axml_in_apk", post(handle_save_axml_in_apk))
        .route("/edit_apk_metadata", post(handle_edit_apk_metadata))
        .route("/list_arsc_strings", post(handle_list_arsc_strings))
        .route("/update_arsc_strings", post(handle_update_arsc_strings))
        .route("/list_dex_classes", post(handle_list_dex_classes))
        .route("/disassemble_dex_class", post(handle_disassemble_dex_class))
        .route("/search_dex_strings", post(handle_search_dex_strings))
        .route("/replace_dex_strings", post(handle_replace_dex_strings))
        .route("/sign_and_align_apk", post(handle_sign_and_align_apk))
        .route("/merge_split_apk", post(handle_merge_split_apk))
        .route("/list_installed_apks", post(handle_list_installed_apks))
        .route("/list_signing_keys", post(handle_list_signing_keys))
        .route("/generate_signing_key", post(handle_generate_signing_key))
        .route("/import_signing_key", post(handle_import_signing_key))
        .route("/delete_signing_key", post(handle_delete_signing_key))
        .route("/sign_apk_with_key_id", post(handle_sign_apk_with_key_id))
        // Editors, SQLite, Network, Wi-Fi Share, Shell & Dev Toolbox
        .route("/read_encoded_text", post(handle_read_encoded_text))
        .route("/write_encoded_text", post(handle_write_encoded_text))
        .route("/read_hex_chunk", post(handle_read_hex_chunk))
        .route("/patch_hex_bytes", post(handle_patch_hex_bytes))
        .route("/search_hex_bytes", post(handle_search_hex_bytes))
        .route("/read_media_preview", post(handle_read_media_preview))
        .route("/inspect_sqlite_db", post(handle_inspect_sqlite_db))
        .route("/query_sqlite_table", post(handle_query_sqlite_table))
        .route("/list_net_connections", post(handle_list_net_connections))
        .route("/save_net_connection", post(handle_save_net_connection))
        .route("/delete_net_connection", post(handle_delete_net_connection))
        .route("/net_list_dir", post(handle_net_list_dir))
        .route("/net_download_to_local", post(handle_net_download_to_local))
        .route("/net_upload_from_local", post(handle_net_upload_from_local))
        .route("/start_wifi_share", post(handle_start_wifi_share))
        .route("/stop_wifi_share", post(handle_stop_wifi_share))
        .route("/wifi_share_status", post(handle_wifi_share_status))
        .route("/run_shell_command", post(handle_run_shell_command))
        .route("/transform_text", post(handle_transform_text))
        .fallback(handle_api_not_found)
        .layer(DefaultBodyLimit::max(MAX_API_BODY_BYTES))
        .with_state(state.clone());

    Router::new()
        .nest("/api", api_router)
        .fallback(handle_static)
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(state, security_middleware))
}

#[tokio::main]
async fn main() {
    let mut bind_cfg = match resolve_bind_config_from_env() {
        Ok(cfg) => cfg,
        Err(msg) => {
            eprintln!("Error: {msg}");
            std::process::exit(2);
        }
    };

    let dist_dir = resolve_ui_dist();
    if !dist_dir.join("index.html").is_file() {
        eprintln!(
            "Warning: UI dist not found at {}. Build frontend via `cd ui && npm install && npm run build`.",
            dist_dir.display()
        );
    }

    let requested_addr = SocketAddr::new(bind_cfg.bind_host, bind_cfg.port);
    let listener = match tokio::net::TcpListener::bind(requested_addr).await {
        Ok(l) => l,
        Err(err) => {
            eprintln!("Error: failed to bind {requested_addr}: {err}");
            std::process::exit(1);
        }
    };
    let bound_addr = listener.local_addr().unwrap_or(requested_addr);
    bind_cfg.port = bound_addr.port();

    let config = PreviewSecurityConfig::from_bind(bind_cfg, dist_dir.clone());
    let app = build_app_with_config(config);

    println!("rs-preview listening on http://{bound_addr}");
    println!("Serving static assets from {}", dist_dir.display());

    if let Err(err) = axum::serve(listener, app).await {
        eprintln!("Preview server error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request};
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use std::sync::OnceLock;
    use tempfile::TempDir;
    use tokio::sync::Mutex as AsyncMutex;
    use tower::ServiceExt;

    static STATE_TEST_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();

    fn state_lock() -> &'static AsyncMutex<()> {
        STATE_TEST_LOCK.get_or_init(|| AsyncMutex::new(()))
    }

    fn build_test_app(dist: &Path) -> (Router, String) {
        let cfg = PreviewSecurityConfig::for_test(dist.to_path_buf());
        let token = cfg.api_token.clone();
        (build_app_with_config(cfg), token)
    }

    async fn call_json(
        app: &Router,
        token: &str,
        uri: &str,
        payload: Value,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::HOST, "localhost:3000")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, token)
            .body(Body::from(payload.to_string()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json_val: Value = serde_json::from_slice(&bytes).unwrap();
        (status, json_val)
    }

    fn extract_meta_token(html: &str) -> Option<String> {
        let marker = r#"<meta name="rs-preview-token" content=""#;
        let start = html.find(marker)? + marker.len();
        let rest = &html[start..];
        let end = rest.find('"')?;
        Some(rest[..end].to_string())
    }

    #[tokio::test]
    async fn api_roundtrip_and_error_mapping() {
        let _guard = state_lock().lock().await;
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(
            dist.join("index.html"),
            "<html><head><title>RS</title></head><body>RS Manager</body></html>",
        )
        .unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let work_str = work.to_string_lossy().to_string();

        let (app, token) = build_test_app(&dist);

        // 1. get_bookmarks & default_bookmarks
        let (status, bookmarks) = call_json(&app, &token, "/api/get_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(bookmarks.as_array().is_some_and(|a| !a.is_empty()));

        let (status, bookmarks2) =
            call_json(&app, &token, "/api/default_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bookmarks, bookmarks2);

        // 2. create_dir & create_file & write_text_file & read_text_file
        let (status, _) = call_json(
            &app,
            &token,
            "/api/create_dir",
            json!({ "parent_dir": work_str, "name": "sub" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, created) = call_json(
            &app,
            &token,
            "/api/create_file",
            json!({ "parent_dir": work_str, "name": "hello.txt" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let file_path = created["path"].as_str().unwrap().to_string();

        let (status, _) = call_json(
            &app,
            &token,
            "/api/write_text_file",
            json!({ "path": file_path, "content": "Привет, RS Manager!" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, doc) = call_json(
            &app,
            &token,
            "/api/read_text_file",
            json!({ "path": file_path }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(doc["content"], "Привет, RS Manager!");

        // 3. list_dir
        let (status, listing) = call_json(
            &app,
            &token,
            "/api/list_dir",
            json!({ "path": work_str, "show_hidden": false, "sort_by": "name" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listing["entries"].as_array().unwrap().len(), 2);

        // 4. copy_entries + conflict 409 + overwrite 200
        let sub_dir = work.join("sub").to_string_lossy().to_string();
        let (status, stats) = call_json(
            &app,
            &token,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stats["processed_files"], 1);

        let (status, conflict) = call_json(
            &app,
            &token,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(conflict["code"], "already_exists");

        let (status, _) = call_json(
            &app,
            &token,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // 5. rename_entry & move_entries & delete_entries
        let (status, renamed) = call_json(
            &app,
            &token,
            "/api/rename_entry",
            json!({ "path": file_path, "new_name": "renamed.txt" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let renamed_path = renamed["path"].as_str().unwrap().to_string();

        let moved_dir = work.join("moved");
        std::fs::create_dir_all(&moved_dir).unwrap();
        let moved_dir_str = moved_dir.to_string_lossy().to_string();
        let (status, _) = call_json(
            &app,
            &token,
            "/api/move_entries",
            json!({ "sources": [renamed_path], "target_dir": moved_dir_str, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let moved_file = moved_dir.join("renamed.txt").to_string_lossy().to_string();
        let (status, deleted) = call_json(
            &app,
            &token,
            "/api/delete_entries",
            json!({ "paths": [moved_file] }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(deleted["processed_files"], 1);

        // 6. NotFound error mapping -> 404
        let missing = work.join("does-not-exist").to_string_lossy().to_string();
        let (status, err_json) = call_json(
            &app,
            &token,
            "/api/list_dir",
            json!({ "path": missing, "show_hidden": false, "sort_by": "name" }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        // 7. InvalidInput error mapping -> 400
        let (status, err_json) = call_json(
            &app,
            &token,
            "/api/read_text_file",
            json!({ "path": work_str }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_json["code"], "invalid_input");

        // 8. Malformed JSON payload -> 400 invalid_input (sanitized)
        let bad_req = Request::builder()
            .method(Method::POST)
            .uri("/api/list_dir")
            .header(header::HOST, "localhost:3000")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, &token)
            .body(Body::from("{bad json"))
            .unwrap();
        let bad_resp = app.clone().oneshot(bad_req).await.unwrap();
        assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
        let bad_bytes = bad_resp.into_body().collect().await.unwrap().to_bytes();
        let bad_json: Value = serde_json::from_slice(&bad_bytes).unwrap();
        assert_eq!(bad_json["code"], "invalid_input");
        assert_eq!(
            bad_json["message"],
            "Invalid or malformed JSON request body"
        );

        // 9. Binary file -> 200 OK with is_binary and hex_preview
        let bin_path = work.join("sample.bin");
        std::fs::write(&bin_path, b"\x7fELF\x00\x01\x02\x03").unwrap();
        let (status, bin_doc) = call_json(
            &app,
            &token,
            "/api/read_text_file",
            json!({ "path": bin_path.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bin_doc["is_binary"], true);
        assert!(bin_doc["hex_preview"].as_str().is_some());

        // 10. Root mode toggle roundtrip
        let (status, root_val) = call_json(&app, &token, "/api/get_root_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(root_val, false);
        let (status, _) = call_json(
            &app,
            &token,
            "/api/set_root_mode",
            json!({ "enabled": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, root_val2) = call_json(&app, &token, "/api/get_root_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(root_val2, true);
        let _ = call_json(
            &app,
            &token,
            "/api/set_root_mode",
            json!({ "enabled": false }),
        )
        .await;

        // 11. Unknown API endpoint -> 404 JSON
        let (status, err_json) = call_json(&app, &token, "/api/does_not_exist", json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        // 12. SPA fallback serves index.html with injected preview token & no-store
        let spa_req = Request::builder()
            .method(Method::GET)
            .uri("/pane/left")
            .header(header::HOST, "localhost:3000")
            .body(Body::empty())
            .unwrap();
        let spa_resp = app.oneshot(spa_req).await.unwrap();
        assert_eq!(spa_resp.status(), StatusCode::OK);
        assert_eq!(
            spa_resp
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let body_bytes = spa_resp.into_body().collect().await.unwrap().to_bytes();
        let body_str = String::from_utf8_lossy(&body_bytes);
        assert!(body_str.contains("RS Manager"));
        assert_eq!(
            extract_meta_token(&body_str).as_deref(),
            Some(token.as_str())
        );
    }

    #[tokio::test]
    async fn wave2_endpoints_roundtrip() {
        let _guard = state_lock().lock().await;
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html></html>").unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let f1 = work.join("photo_1.jpg");
        let f2 = work.join("photo_2.jpg");
        std::fs::write(&f1, b"jpg1").unwrap();
        std::fs::write(&f2, b"jpg2").unwrap();

        let (app, token) = build_test_app(&dist);

        // 1. batch_rename_preview
        let (status, preview) = call_json(
            &app,
            &token,
            "/api/batch_rename_preview",
            json!({
                "paths": [f1.to_string_lossy(), f2.to_string_lossy()],
                "rule": {
                    "pattern": "photo",
                    "replacement": "img",
                    "use_regex": false,
                    "start_index": 1
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let items = preview.as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["new_name"], "img_1.jpg");
        assert_eq!(items[1]["new_name"], "img_2.jpg");
        assert_eq!(items[0]["conflict"], false);

        // 2. inspect_apk error handling (missing file -> 404, invalid zip -> 400)
        let missing_apk = work.join("missing.apk");
        let (status, err_json) = call_json(
            &app,
            &token,
            "/api/inspect_apk",
            json!({ "apk_path": missing_apk.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        let bad_apk = work.join("not_an_apk.apk");
        std::fs::write(&bad_apk, b"not a zip archive").unwrap();
        let (status, err_json) = call_json(
            &app,
            &token,
            "/api/inspect_apk",
            json!({ "apk_path": bad_apk.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_json["code"], "archive_error");

        // 3. wifi_share_status
        let (status, wifi) = call_json(&app, &token, "/api/wifi_share_status", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(wifi.get("running").and_then(|v| v.as_bool()).is_some());

        // 4. run_shell_command
        let (status, shell) = call_json(
            &app,
            &token,
            "/api/run_shell_command",
            json!({
                "command": "echo rs-manager-ok",
                "cwd": work.to_string_lossy(),
                "use_root": false
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(shell["exit_code"], 0);
        assert_eq!(shell["stdout"].as_str().unwrap().trim(), "rs-manager-ok");
    }

    #[tokio::test]
    async fn s1_core_features_endpoints_roundtrip() {
        let _guard = state_lock().lock().await;
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let prev_data_dir = std::env::var("RS_MANAGER_DATA_DIR").ok();
        std::env::set_var("RS_MANAGER_DATA_DIR", &data_dir);

        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html></html>").unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(work.join("empty_outer/empty_inner")).unwrap();
        std::fs::write(work.join("big.dat"), vec![1u8; 512]).unwrap();

        let (app, token) = build_test_app(&dist);

        // 1. analyze_storage
        let (status, storage) = call_json(
            &app,
            &token,
            "/api/analyze_storage",
            json!({ "path": work.to_string_lossy(), "top_n": 5 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(storage["total_size"], 512);
        assert_eq!(storage["empty_dirs"].as_array().unwrap().len(), 2);

        // 2. clean_empty_dirs (dry_run + real)
        let (status, dry_clean) = call_json(
            &app,
            &token,
            "/api/clean_empty_dirs",
            json!({ "path": work.to_string_lossy(), "dry_run": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(dry_clean.as_array().unwrap().len(), 2);
        assert!(work.join("empty_outer/empty_inner").is_dir());

        let (status, real_clean) = call_json(
            &app,
            &token,
            "/api/clean_empty_dirs",
            json!({ "path": work.to_string_lossy(), "dry_run": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(real_clean, dry_clean);
        assert!(!work.join("empty_outer").exists());

        // 3. list_user_bookmarks / add_user_bookmark / remove_user_bookmark
        let (status, bm0) = call_json(&app, &token, "/api/list_user_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bm0.as_array().unwrap().len(), 0);

        let (status, bm1) = call_json(
            &app,
            &token,
            "/api/add_user_bookmark",
            json!({ "label": "Work", "path": work.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bm1.as_array().unwrap().len(), 1);
        assert_eq!(bm1[0]["label"], "Work");

        let (status, bm2) = call_json(
            &app,
            &token,
            "/api/remove_user_bookmark",
            json!({ "path": work.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bm2.as_array().unwrap().len(), 0);

        // 4. set_privilege_mode / get_privilege_mode synced with root mode
        let (status, mode) = call_json(
            &app,
            &token,
            "/api/set_privilege_mode",
            json!({ "mode": "root" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(mode, "root");
        let (status, root_flag) = call_json(&app, &token, "/api/get_root_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(root_flag, true);

        let (status, mode2) = call_json(
            &app,
            &token,
            "/api/set_privilege_mode",
            json!({ "mode": "shizuku" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(mode2, "shizuku");
        let (status, cur_mode) =
            call_json(&app, &token, "/api/get_privilege_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cur_mode, "shizuku");

        let (status, bad_mode) = call_json(
            &app,
            &token,
            "/api/set_privilege_mode",
            json!({ "mode": "invalid" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_mode["code"], "invalid_input");
        let _ = call_json(
            &app,
            &token,
            "/api/set_privilege_mode",
            json!({ "mode": "normal" }),
        )
        .await;

        // 5. Multi-Keystore: list / generate / import / sign_apk_with_key_id / delete
        let (status, keys) = call_json(&app, &token, "/api/list_signing_keys", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(keys.as_array().unwrap().len(), 1);
        assert_eq!(keys[0]["id"], "builtin-rs-manager");

        let (status, gen_key) = call_json(
            &app,
            &token,
            "/api/generate_signing_key",
            json!({ "name": "Preview Key", "common_name": "Preview", "organization": "RS" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let gen_id = gen_key["id"].as_str().unwrap().to_string();

        let key_dir = data_dir.join("keystores").join(&gen_id);
        let key_pem = std::fs::read_to_string(key_dir.join("key.pem")).unwrap();
        let cert_pem = std::fs::read_to_string(key_dir.join("cert.pem")).unwrap();

        let (status, imp_key) = call_json(
            &app,
            &token,
            "/api/import_signing_key",
            json!({ "name": "Imported", "key_pem": key_pem, "cert_pem": cert_pem }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let imp_id = imp_key["id"].as_str().unwrap().to_string();
        assert_eq!(imp_key["sha256_fingerprint"], gen_key["sha256_fingerprint"]);

        // Sign a minimal APK zip using create_archive first, then sign_apk_with_key_id
        let sample_file = work.join("AndroidManifest.xml");
        std::fs::write(&sample_file, b"<manifest/>").unwrap();
        let apk_path = work.join("test.apk");
        let (status, _) = call_json(
            &app,
            &token,
            "/api/create_archive",
            json!({
                "sources": [sample_file.to_string_lossy()],
                "archive_path": apk_path.to_string_lossy(),
                "format": "apk"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let signed_apk = work.join("test_signed.apk");
        let (status, sign_res) = call_json(
            &app,
            &token,
            "/api/sign_apk_with_key_id",
            json!({
                "apk_path": apk_path.to_string_lossy(),
                "output_path": signed_apk.to_string_lossy(),
                "key_id": gen_id
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(sign_res["v1_signed"], true);
        assert_eq!(sign_res["v2_signed"], true);
        assert_eq!(sign_res["cert_sha256"], gen_key["sha256_fingerprint"]);

        let (status, _) = call_json(
            &app,
            &token,
            "/api/delete_signing_key",
            json!({ "id": gen_id }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call_json(
            &app,
            &token,
            "/api/delete_signing_key",
            json!({ "id": imp_id }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // 6. transform_text
        let (status, tf) = call_json(
            &app,
            &token,
            "/api/transform_text",
            json!({ "input": "hello", "operation": "sha256" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            tf["output"],
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(tf["byte_length"], 64);

        // Restore env var
        match prev_data_dir {
            Some(v) => std::env::set_var("RS_MANAGER_DATA_DIR", v),
            None => std::env::remove_var("RS_MANAGER_DATA_DIR"),
        }
    }

    #[tokio::test]
    async fn security_host_header_blocks_dns_rebinding() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        let (app, token) = build_test_app(&dist);

        // Missing Host header -> 403 on both static and API
        let req = Request::builder()
            .method(Method::GET)
            .uri("/")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        let api_no_host = Request::builder()
            .method(Method::POST)
            .uri("/api/get_privilege_mode")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, &token)
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(api_no_host).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Foreign / mismatched port Hosts -> 403
        for bad_host in [
            "evil.example",
            "evil.example:3000",
            "localhost.evil.com:3000",
            "127.0.0.1:9999",
            "localhost:8080",
            "[::1]:9999",
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/get_privilege_mode")
                .header(header::HOST, bad_host)
                .header(header::CONTENT_TYPE, "application/json")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::from("{}"))
                .unwrap();
            assert_eq!(
                app.clone().oneshot(req).await.unwrap().status(),
                StatusCode::FORBIDDEN,
                "Expected 403 for Host: {bad_host}"
            );
        }

        // Valid loopback Hosts -> 200
        for ok_host in [
            "127.0.0.1",
            "127.0.0.1:3000",
            "localhost",
            "localhost:3000",
            "[::1]",
            "[::1]:3000",
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/get_privilege_mode")
                .header(header::HOST, ok_host)
                .header(header::CONTENT_TYPE, "application/json")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::from("{}"))
                .unwrap();
            assert_eq!(
                app.clone().oneshot(req).await.unwrap().status(),
                StatusCode::OK,
                "Expected 200 for Host: {ok_host}"
            );
        }
    }

    #[tokio::test]
    async fn security_cors_origin_and_sec_fetch_site_rejected() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        let mut cfg = PreviewSecurityConfig::for_test(dist);
        cfg.dev_origin = Some("http://localhost:5173".to_string());
        let token = cfg.api_token.clone();
        let app = build_app_with_config(cfg);

        // Preflight OPTIONS with foreign Origin -> 403 and ZERO Access-Control-Allow-Origin
        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/run_shell_command")
            .header(header::HOST, "127.0.0.1:3000")
            .header(header::ORIGIN, "https://evil.example")
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(preflight).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(resp
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none());

        // POST with foreign Origin -> 403
        for bad_origin in [
            "https://evil.example",
            "http://localhost:9999",
            "https://localhost:3000",
            "http://localhost.evil.com:3000",
            "null",
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/get_privilege_mode")
                .header(header::HOST, "127.0.0.1:3000")
                .header(header::ORIGIN, bad_origin)
                .header(header::CONTENT_TYPE, "application/json")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::from("{}"))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "Expected 403 for Origin: {bad_origin}"
            );
            assert!(resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none());
        }

        // POST with Sec-Fetch-Site: cross-site -> 403
        let cross_site = Request::builder()
            .method(Method::POST)
            .uri("/api/get_privilege_mode")
            .header(header::HOST, "127.0.0.1:3000")
            .header(SEC_FETCH_SITE_HEADER, "cross-site")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, &token)
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(cross_site).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Valid loopback Origins and configured dev origin -> 200 with ZERO ACAO
        for ok_origin in [
            "http://127.0.0.1:3000",
            "http://localhost:3000",
            "http://[::1]:3000",
            "http://localhost:5173",
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/get_privilege_mode")
                .header(header::HOST, "127.0.0.1:3000")
                .header(header::ORIGIN, ok_origin)
                .header(SEC_FETCH_SITE_HEADER, "same-origin")
                .header(header::CONTENT_TYPE, "application/json")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::from("{}"))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "Expected 200 for Origin: {ok_origin}"
            );
            assert!(resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none());
        }
    }

    #[tokio::test]
    async fn security_content_type_enforced_on_all_zero_arg_routes() {
        let _guard = state_lock().lock().await;
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        let (app, token) = build_test_app(&dist);

        let zero_arg_routes = [
            "/api/get_bookmarks",
            "/api/default_bookmarks",
            "/api/get_root_mode",
            "/api/list_installed_apks",
            "/api/list_net_connections",
            "/api/stop_wifi_share",
            "/api/wifi_share_status",
            "/api/list_user_bookmarks",
            "/api/get_privilege_mode",
            "/api/list_signing_keys",
        ];

        for route in zero_arg_routes {
            // text/plain CSRF attempt -> 415
            let req_text = Request::builder()
                .method(Method::POST)
                .uri(route)
                .header(header::HOST, "127.0.0.1:3000")
                .header(header::CONTENT_TYPE, "text/plain")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::from("{}"))
                .unwrap();
            assert_eq!(
                app.clone().oneshot(req_text).await.unwrap().status(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Expected 415 for text/plain on {route}"
            );

            // Missing Content-Type -> 415
            let req_missing = Request::builder()
                .method(Method::POST)
                .uri(route)
                .header(header::HOST, "127.0.0.1:3000")
                .header(PREVIEW_TOKEN_HEADER, &token)
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                app.clone().oneshot(req_missing).await.unwrap().status(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Expected 415 for missing Content-Type on {route}"
            );
        }

        // Case-insensitive application/json; charset=utf-8 -> 200
        let req_charset = Request::builder()
            .method(Method::POST)
            .uri("/api/get_privilege_mode")
            .header(header::HOST, "127.0.0.1:3000")
            .header(header::CONTENT_TYPE, "Application/JSON; charset=utf-8")
            .header(PREVIEW_TOKEN_HEADER, &token)
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(req_charset).await.unwrap().status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn security_preview_token_injection_and_enforcement() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(
            dist.join("index.html"),
            "<!doctype html><html><head><title>App</title></head><body>ok</body></html>",
        )
        .unwrap();

        let (app, expected_token) = build_test_app(&dist);
        assert_eq!(expected_token.len(), 64);

        // 1. Missing token -> 401
        let req_no_tok = Request::builder()
            .method(Method::POST)
            .uri("/api/get_privilege_mode")
            .header(header::HOST, "localhost:3000")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(req_no_tok).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        // 2. Wrong token -> 401
        let req_bad_tok = Request::builder()
            .method(Method::POST)
            .uri("/api/get_privilege_mode")
            .header(header::HOST, "localhost:3000")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, "0000deadbeef")
            .body(Body::from("{}"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(req_bad_tok).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        // 3. Extract <meta name="rs-preview-token"> from GET / and authenticate with it
        let index_req = Request::builder()
            .method(Method::GET)
            .uri("/")
            .header(header::HOST, "localhost:3000")
            .body(Body::empty())
            .unwrap();
        let index_resp = app.clone().oneshot(index_req).await.unwrap();
        assert_eq!(index_resp.status(), StatusCode::OK);
        assert_eq!(
            index_resp
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let html = String::from_utf8(
            index_resp
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
        .unwrap();
        let head_end = html.find("</head>").unwrap();
        let meta_pos = html.find(r#"<meta name="rs-preview-token""#).unwrap();
        assert!(meta_pos < head_end, "Token meta tag must be inside <head>");
        let extracted = extract_meta_token(&html).unwrap();
        assert_eq!(extracted, expected_token);

        let (status, mode) =
            call_json(&app, &extracted, "/api/get_privilege_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(mode.is_string());
    }

    #[tokio::test]
    async fn security_response_headers_on_static_and_api() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        let (app, token) = build_test_app(&dist);

        let check_headers = |resp: &Response, expect_no_store: bool| {
            let h = resp.headers();
            assert_eq!(
                h.get(header::X_CONTENT_TYPE_OPTIONS)
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff")
            );
            assert_eq!(
                h.get(header::X_FRAME_OPTIONS).and_then(|v| v.to_str().ok()),
                Some("DENY")
            );
            assert_eq!(
                h.get(header::REFERRER_POLICY).and_then(|v| v.to_str().ok()),
                Some("no-referrer")
            );
            assert_eq!(
                h.get("cross-origin-resource-policy")
                    .and_then(|v| v.to_str().ok()),
                Some("same-origin")
            );
            let csp = h
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok())
                .unwrap();
            assert!(csp.contains("default-src 'self'"));
            assert!(csp.contains("script-src 'self'"));
            assert!(csp.contains("style-src-elem 'self'"));
            assert!(csp.contains("object-src 'none'"));
            assert!(csp.contains("frame-ancestors 'none'"));
            assert!(h.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            if expect_no_store {
                assert_eq!(
                    h.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()),
                    Some("no-store")
                );
            }
        };

        let static_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/")
                    .header(header::HOST, "127.0.0.1:3000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(static_resp.status(), StatusCode::OK);
        check_headers(&static_resp, true);

        let api_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/get_privilege_mode")
                    .header(header::HOST, "127.0.0.1:3000")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(PREVIEW_TOKEN_HEADER, &token)
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(api_ok.status(), StatusCode::OK);
        check_headers(&api_ok, true);

        let api_unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/get_privilege_mode")
                    .header(header::HOST, "127.0.0.1:3000")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(api_unauth.status(), StatusCode::UNAUTHORIZED);
        check_headers(&api_unauth, true);
    }

    #[tokio::test]
    async fn security_static_blocks_dotfiles_traversal_and_symlinks() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(dist.join("assets")).unwrap();
        std::fs::create_dir_all(dist.join(".git")).unwrap();
        std::fs::create_dir_all(dist.join("sub")).unwrap();
        std::fs::write(
            dist.join("index.html"),
            "<html><head></head><body>UI</body></html>",
        )
        .unwrap();
        std::fs::write(dist.join("assets/app.js"), "console.log('ok');").unwrap();
        std::fs::write(dist.join(".env"), "SECRET=leaked").unwrap();
        std::fs::write(dist.join(".git/config"), "[core]\n").unwrap();
        std::fs::write(dist.join("sub/.secret"), "hidden").unwrap();

        let outside = tmp.path().join("outside_secret.txt");
        std::fs::write(&outside, "OUTSIDE_DATA").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dist.join("leak.txt")).unwrap();

        let (app, _) = build_test_app(&dist);

        // Normal asset served with JS Content-Type
        let ok_asset = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/assets/app.js")
                    .header(header::HOST, "127.0.0.1:3000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_asset.status(), StatusCode::OK);
        assert_eq!(
            ok_asset
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/javascript; charset=utf-8")
        );

        // Dotfiles, encoded dotfiles, traversal, and NUL paths -> 403
        for blocked in [
            "/.env",
            "/%2eenv",
            "/.git/config",
            "/sub/.secret",
            "/../outside_secret.txt",
            "/%2e%2e/outside_secret.txt",
            "/assets/..%2f.env",
            "/assets/app%00.js",
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(blocked)
                        .header(header::HOST, "127.0.0.1:3000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "Expected 403 for static path {blocked}"
            );
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            let text = String::from_utf8_lossy(&bytes);
            assert!(!text.contains("SECRET=leaked"));
            assert!(!text.contains("OUTSIDE_DATA"));
        }

        // Symlink resolving outside dist_dir -> 403
        #[cfg(unix)]
        {
            let sym_resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri("/leak.txt")
                        .header(header::HOST, "127.0.0.1:3000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(sym_resp.status(), StatusCode::FORBIDDEN);
            let bytes = sym_resp.into_body().collect().await.unwrap().to_bytes();
            assert!(!String::from_utf8_lossy(&bytes).contains("OUTSIDE_DATA"));
        }
    }

    #[tokio::test]
    async fn security_remote_bind_refusal_and_shell_gate() {
        let _guard = state_lock().lock().await;

        // Default config -> loopback 127.0.0.1:3000 with 64-hex CSPRNG token
        let default_cfg = resolve_bind_config(None, None, None, None, None, None, None).unwrap();
        assert_eq!(default_cfg.bind_host, IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(default_cfg.port, 3000);
        assert!(!default_cfg.is_remote);
        assert_eq!(default_cfg.api_token.len(), 64);

        // Non-loopback without RS_PREVIEW_ALLOW_REMOTE=1 -> refused
        assert!(resolve_bind_config(
            Some("0.0.0.0".to_string()),
            None,
            None,
            Some("strong-secret".to_string()),
            None,
            None,
            None,
        )
        .is_err());

        // Non-loopback with RS_PREVIEW_ALLOW_REMOTE=1 but missing/empty RS_PREVIEW_TOKEN -> refused
        assert!(resolve_bind_config(
            Some("0.0.0.0".to_string()),
            None,
            Some("1".to_string()),
            None,
            None,
            None,
            None,
        )
        .is_err());
        assert!(resolve_bind_config(
            Some("0.0.0.0".to_string()),
            None,
            Some("1".to_string()),
            Some("   ".to_string()),
            None,
            None,
            None,
        )
        .is_err());

        // Non-loopback with BOTH RS_PREVIEW_ALLOW_REMOTE=1 and non-empty RS_PREVIEW_TOKEN -> allowed, shell gated off by default
        let remote_bind = resolve_bind_config(
            Some("0.0.0.0".to_string()),
            Some("3000".to_string()),
            Some("1".to_string()),
            Some("remote-secret-token".to_string()),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(remote_bind.is_remote);
        assert!(!remote_bind.allow_remote_shell);

        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        let remote_cfg = PreviewSecurityConfig::from_bind(remote_bind.clone(), dist.clone());
        let remote_app = build_app_with_config(remote_cfg);
        let tok = "remote-secret-token";

        // Safe route still works on remote bind
        let (status, _) = call_json(&remote_app, tok, "/api/get_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);

        // Shell and privilege routes return 403 unless RS_PREVIEW_ENABLE_SHELL=1
        let (status, _) = call_json(
            &remote_app,
            tok,
            "/api/run_shell_command",
            json!({ "command": "echo hi", "use_root": false }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = call_json(
            &remote_app,
            tok,
            "/api/set_root_mode",
            json!({ "enabled": true }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = call_json(
            &remote_app,
            tok,
            "/api/set_privilege_mode",
            json!({ "mode": "root" }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // With RS_PREVIEW_ENABLE_SHELL=1 explicitly enabled, routes succeed
        let mut enabled_bind = remote_bind;
        enabled_bind.allow_remote_shell = true;
        let enabled_app =
            build_app_with_config(PreviewSecurityConfig::from_bind(enabled_bind, dist));
        let (status, res) = call_json(
            &enabled_app,
            tok,
            "/api/run_shell_command",
            json!({ "command": "echo remote-ok", "use_root": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(res["stdout"].as_str().unwrap().trim(), "remote-ok");
    }

    #[tokio::test]
    async fn security_body_limit_concurrency_timeout_and_error_sanitization() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();

        // 1. Body limit > 4 MiB -> 413 Payload Too Large
        let (app, token) = build_test_app(&dist);
        let huge_payload = format!(
            r#"{{"input":"{}","operation":"sha256"}}"#,
            "a".repeat(MAX_API_BODY_BYTES + 1024)
        );
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/transform_text")
            .header(header::HOST, "127.0.0.1:3000")
            .header(header::CONTENT_TYPE, "application/json")
            .header(PREVIEW_TOKEN_HEADER, &token)
            .body(Body::from(huge_payload))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // 2. Missing field deserialization error does NOT leak internal struct/field names
        let (status, err_json) = call_json(&app, &token, "/api/write_text_file", json!({})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_json["code"], "invalid_input");
        let msg = err_json["message"].as_str().unwrap();
        assert!(!msg.contains("missing field"));
        assert!(!msg.contains("WriteTextFileRequest"));

        // 3. Exhausted semaphore -> 503 Service Unavailable
        let mut busy_cfg = PreviewSecurityConfig::for_test(dist.clone());
        busy_cfg.blocking_semaphore = Arc::new(Semaphore::new(0));
        let busy_tok = busy_cfg.api_token.clone();
        let busy_app = build_app_with_config(busy_cfg);
        let (status, err_json) = call_json(
            &busy_app,
            &busy_tok,
            "/api/transform_text",
            json!({ "input": "hi", "operation": "sha256" }),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err_json["code"], "busy");

        // 4. Blocking task timeout -> 504 Gateway Timeout
        let mut slow_cfg = PreviewSecurityConfig::for_test(dist);
        slow_cfg.blocking_timeout = Duration::from_millis(50);
        let slow_tok = slow_cfg.api_token.clone();
        let slow_app = build_app_with_config(slow_cfg);
        let (status, err_json) = call_json(
            &slow_app,
            &slow_tok,
            "/api/run_shell_command",
            json!({ "command": "sleep 1", "use_root": false }),
        )
        .await;
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(err_json["code"], "timeout");
    }

    #[tokio::test]
    async fn security_set_privilege_mode_rejects_control_chars() {
        let _guard = state_lock().lock().await;
        rs_core::set_privilege_mode("normal").unwrap();

        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head></html>").unwrap();
        let (app, token) = build_test_app(&dist);

        for injected in ["root\n", "root\r\n", "root\0", "\troot", "shizuku\n"] {
            let (status, err_json) = call_json(
                &app,
                &token,
                "/api/set_privilege_mode",
                json!({ "mode": injected }),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "Expected 400 for control-char privilege mode {injected:?}"
            );
            assert_eq!(err_json["code"], "invalid_input");
            assert_eq!(rs_core::get_privilege_mode(), "normal");
        }
    }
}
