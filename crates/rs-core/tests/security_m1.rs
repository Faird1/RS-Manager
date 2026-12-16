use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use der::pem::LineEnding;
use der::EncodePem;
use pkcs8::EncodePrivateKey;
use rsa::pkcs1v15::SigningKey;
use rsa::RsaPrivateKey;
use sha2::Sha256;
use tempfile::TempDir;
use x509_cert::builder::{Builder as _, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;

use rs_core::apk::keystore;
use rs_core::editors::net_shell;
use rs_core::error::CoreError;
use rs_core::models::{NetConnectionConfig, WifiShareStatus};
use rs_core::security;
use rs_core::vfs::{self, storage};

static ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static WIFI_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static PRIV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn env_lock() -> &'static Mutex<()> {
    ENV_LOCK.get_or_init(|| Mutex::new(()))
}

fn wifi_lock() -> &'static Mutex<()> {
    WIFI_LOCK.get_or_init(|| Mutex::new(()))
}

fn priv_lock() -> &'static Mutex<()> {
    PRIV_LOCK.get_or_init(|| Mutex::new(()))
}

struct ScopedEnvGuard {
    prev_data_dir: Option<std::ffi::OsString>,
    prev_home: Option<std::ffi::OsString>,
    prev_path: Option<std::ffi::OsString>,
    prev_app_dir: Option<PathBuf>,
}

impl ScopedEnvGuard {
    fn capture() -> Self {
        Self {
            prev_data_dir: std::env::var_os("RS_MANAGER_DATA_DIR"),
            prev_home: std::env::var_os("HOME"),
            prev_path: std::env::var_os("PATH"),
            prev_app_dir: security::get_app_data_dir(),
        }
    }

    fn with_temp_data_dir() -> (Self, TempDir) {
        let guard = Self::capture();
        let dir = TempDir::new().expect("create temp data dir");
        std::env::set_var("RS_MANAGER_DATA_DIR", dir.path());
        security::clear_app_data_dir();
        (guard, dir)
    }
}

impl Drop for ScopedEnvGuard {
    fn drop(&mut self) {
        match &self.prev_data_dir {
            Some(v) => std::env::set_var("RS_MANAGER_DATA_DIR", v),
            None => std::env::remove_var("RS_MANAGER_DATA_DIR"),
        }
        match &self.prev_home {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        match &self.prev_path {
            Some(v) => std::env::set_var("PATH", v),
            None => std::env::remove_var("PATH"),
        }
        match self.prev_app_dir.take() {
            Some(dir) => security::set_app_data_dir(dir),
            None => security::clear_app_data_dir(),
        }
    }
}

struct WifiStopGuard;

impl Drop for WifiStopGuard {
    fn drop(&mut self) {
        let _ = net_shell::stop_wifi_share();
    }
}

struct PrivilegeResetGuard {
    prev: String,
}

impl PrivilegeResetGuard {
    fn capture() -> Self {
        Self {
            prev: vfs::get_privilege_mode(),
        }
    }
}

impl Drop for PrivilegeResetGuard {
    fn drop(&mut self) {
        let _ = vfs::set_privilege_mode(&self.prev);
    }
}

fn send_raw_http(port: u16, raw_req: &[u8]) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect wifi share");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("set read timeout");
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .expect("set write timeout");
    stream.write_all(raw_req).expect("write raw request");
    let _ = stream.shutdown(std::net::Shutdown::Write);

    let mut resp = Vec::new();
    let _ = stream.read_to_end(&mut resp);
    let split = resp
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or_else(|| {
            panic!(
                "invalid raw HTTP response (no CRLFCRLF): {:?}",
                String::from_utf8_lossy(&resp)
            )
        });
    let head = String::from_utf8_lossy(&resp[..split]).into_owned();
    let body = resp[split + 4..].to_vec();
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| panic!("bad status line: {status_line:?}"));
    (status, head, body)
}

fn assert_security_headers(head: &str) {
    let lower = head.to_ascii_lowercase();
    assert!(
        lower.contains("x-content-type-options: nosniff"),
        "missing X-Content-Type-Options in:\n{head}"
    );
    assert!(
        lower.contains("x-frame-options: deny"),
        "missing X-Frame-Options in:\n{head}"
    );
    assert!(
        lower.contains("referrer-policy: no-referrer"),
        "missing Referrer-Policy in:\n{head}"
    );
    assert!(
        lower.contains("cache-control: no-store"),
        "missing Cache-Control in:\n{head}"
    );
    assert!(
        lower.contains("cross-origin-resource-policy: same-origin"),
        "missing CORP in:\n{head}"
    );
    assert!(
        lower.contains("content-security-policy:"),
        "missing CSP in:\n{head}"
    );
}

#[cfg(unix)]
fn unix_mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::symlink_metadata(path)
        .expect("symlink_metadata")
        .permissions()
        .mode()
        & 0o777
}

fn tmp_path_snapshot(path: &Path) -> Option<(u64, Option<std::time::SystemTime>, usize)> {
    let meta = fs::symlink_metadata(path).ok()?;
    let entry_count = if meta.is_dir() {
        fs::read_dir(path).map(|rd| rd.count()).unwrap_or(0)
    } else {
        0
    };
    Some((meta.len(), meta.modified().ok(), entry_count))
}

// ============================================================================
// 1. Shared Security Module & Wire DTO Compatibility (CORE-28, Contracts #1/#2)
// ============================================================================

#[test]
fn test_security_resolve_dir_atomic_writes_tokens_ct_eq_and_read_limited() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _env = ScopedEnvGuard::capture();

    let tmp_env = TempDir::new().unwrap();
    let tmp_app = TempDir::new().unwrap();
    let tmp_home = TempDir::new().unwrap();

    // Priority 1: RS_MANAGER_DATA_DIR
    std::env::set_var("RS_MANAGER_DATA_DIR", tmp_env.path());
    security::set_app_data_dir(tmp_app.path().to_path_buf());
    std::env::set_var("HOME", tmp_home.path());
    assert_eq!(
        security::resolve_private_data_dir().unwrap(),
        tmp_env.path()
    );

    // Priority 2: in-process APP_DATA_DIR
    std::env::remove_var("RS_MANAGER_DATA_DIR");
    assert_eq!(
        security::resolve_private_data_dir().unwrap(),
        tmp_app.path()
    );

    // Priority 3: $HOME/.config/rs-manager
    security::clear_app_data_dir();
    assert_eq!(
        security::resolve_private_data_dir().unwrap(),
        tmp_home.path().join(".config").join("rs-manager")
    );

    // Fail closed when all three are unset (NO /tmp fallback!)
    std::env::remove_var("HOME");
    let err = security::resolve_private_data_dir().unwrap_err();
    assert!(matches!(err, CoreError::PermissionDenied(_)));

    // End-to-end verification that set_app_data_dir works for connections, bookmarks, and keystores
    // even when both RS_MANAGER_DATA_DIR and HOME are unset.
    let app_only = TempDir::new().unwrap();
    security::set_app_data_dir(app_only.path().to_path_buf());
    assert!(net_shell::list_net_connections().unwrap().is_empty());
    let bms = storage::add_user_bookmark("AppOnly", "/tmp/apponly").unwrap();
    assert_eq!(bms.len(), 1);
    assert!(app_only.path().join("bookmarks.json").is_file());
    let keys = keystore::list_signing_keys().unwrap();
    assert_eq!(keys.len(), 1);
    security::clear_app_data_dir();

    // ensure_private_dir & write_private_file_atomic
    let work = TempDir::new().unwrap();
    let priv_dir = work.path().join("priv_sub");
    security::ensure_private_dir(&priv_dir).unwrap();
    #[cfg(unix)]
    assert_eq!(unix_mode(&priv_dir), 0o700);

    let secret_file = priv_dir.join("secret.json");
    security::write_private_file_atomic(&secret_file, b"v1").unwrap();
    #[cfg(unix)]
    assert_eq!(unix_mode(&secret_file), 0o600);
    assert_eq!(fs::read(&secret_file).unwrap(), b"v1");

    // Atomic overwrite preserves 0o600 and leaves zero temp files
    security::write_private_file_atomic(&secret_file, b"v2-updated").unwrap();
    #[cfg(unix)]
    assert_eq!(unix_mode(&secret_file), 0o600);
    assert_eq!(fs::read(&secret_file).unwrap(), b"v2-updated");
    let dir_entries: Vec<String> = fs::read_dir(&priv_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(dir_entries, vec!["secret.json".to_string()]);

    // Symlink protections on dir and file targets
    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let sentinel = outside.path().join("sentinel.txt");
        fs::write(&sentinel, b"ORIGINAL").unwrap();

        let sym_file = priv_dir.join("link.json");
        std::os::unix::fs::symlink(&sentinel, &sym_file).unwrap();
        let sym_err = security::write_private_file_atomic(&sym_file, b"OVERWRITTEN").unwrap_err();
        assert!(matches!(sym_err, CoreError::PermissionDenied(_)));
        assert_eq!(fs::read(&sentinel).unwrap(), b"ORIGINAL");

        let sym_dir = work.path().join("link_dir");
        std::os::unix::fs::symlink(outside.path(), &sym_dir).unwrap();
        let dir_err = security::ensure_private_dir(&sym_dir).unwrap_err();
        assert!(matches!(dir_err, CoreError::PermissionDenied(_)));
    }

    // Token generation
    assert_eq!(security::generate_random_token_hex(0), "");
    let t1 = security::generate_random_token_hex(16);
    let t2 = security::generate_random_token_hex(16);
    assert_eq!(t1.len(), 32);
    assert_eq!(t2.len(), 32);
    assert_ne!(t1, t2);
    assert!(t1
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));

    // constant_time_eq
    assert!(security::constant_time_eq(b"", b""));
    assert!(security::constant_time_eq(b"abcdef", b"abcdef"));
    assert!(!security::constant_time_eq(b"Xbcdef", b"abcdef"));
    assert!(!security::constant_time_eq(b"abcXef", b"abcdef"));
    assert!(!security::constant_time_eq(b"abcdeX", b"abcdef"));
    assert!(!security::constant_time_eq(b"abc", b"abcd"));

    // read_limited exact boundary and infinite reader cap
    let exact = security::read_limited(&b"12345"[..], 5).unwrap();
    assert_eq!(exact, b"12345");
    let over = security::read_limited(&b"123456"[..], 5).unwrap_err();
    assert!(matches!(over, CoreError::FileTooLarge { size: 6, limit: 5 }));
    let inf_err = security::read_limited(io::repeat(b'a'), 1024).unwrap_err();
    assert!(matches!(
        inf_err,
        CoreError::FileTooLarge {
            size: 1025,
            limit: 1024
        }
    ));
}

#[test]
fn test_models_backwards_compatible_deserialization() {
    let legacy_conn = r#"{
        "id": "legacy-1",
        "label": "Old",
        "protocol": "webdav",
        "host": "127.0.0.1",
        "port": 8080
    }"#;
    let parsed_conn: NetConnectionConfig = serde_json::from_str(legacy_conn).unwrap();
    assert_eq!(parsed_conn.id, "legacy-1");
    assert!(!parsed_conn.has_password);

    let legacy_wifi = r#"{
        "running": false,
        "port": null,
        "urls": [],
        "shared_dir": null
    }"#;
    let parsed_wifi: WifiShareStatus = serde_json::from_str(legacy_wifi).unwrap();
    assert!(!parsed_wifi.running);
    assert!(parsed_wifi.auth_token.is_none());
    assert!(parsed_wifi.auth_username.is_none());
}

// ============================================================================
// 2. Wi-Fi Share Server Hardening (CORE-01, CORE-02, CORE-03, CORE-09, CORE-23)
// ============================================================================

#[test]
fn test_core_01_wifi_share_auth_csrf_origin_and_no_overwrite() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    fs::write(shared.path().join("existing.txt"), b"keep-me").unwrap();

    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.clone().unwrap();
    assert_eq!(status.auth_username.as_deref(), Some("rsmanager"));
    let basic_rsmanager = format!("Basic {}", BASE64_STANDARD.encode(format!("rsmanager:{token}")));
    let basic_empty_user = format!("Basic {}", BASE64_STANDARD.encode(format!(":{token}")));
    let basic_wrong_user = format!("Basic {}", BASE64_STANDARD.encode(format!("admin:{token}")));
    let basic_wrong_pass = format!("Basic {}", BASE64_STANDARD.encode("rsmanager:wrongtoken"));

    // All endpoints reject unauthenticated requests with 401 + WWW-Authenticate
    for req in [
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        format!("GET /download?path=existing.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        format!(
            "POST /upload?filename=unauth.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 4\r\n\r\ntest"
        ),
        format!("GET /does-not-exist HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
    ] {
        let (code, head, _) = send_raw_http(port, req.as_bytes());
        assert_eq!(code, 401, "expected 401 for {req}");
        assert!(head.contains("WWW-Authenticate: Basic realm="));
        assert_security_headers(&head);
    }

    // Wrong credentials and duplicate auth headers rejected with 401
    for bad_auth in [
        format!("Authorization: {basic_wrong_user}\r\n"),
        format!("Authorization: {basic_wrong_pass}\r\n"),
        "X-RS-Wifi-Token: wrong\r\n".to_string(),
        format!("X-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Token: {token}\r\n"),
        format!("Authorization: {basic_rsmanager}\r\nAuthorization: {basic_rsmanager}\r\n"),
    ] {
        let raw = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{bad_auth}\r\n");
        let (code, _, _) = send_raw_http(port, raw.as_bytes());
        assert_eq!(code, 401);
    }

    // Valid auth methods: X-RS-Wifi-Token, Basic rsmanager:<token>, Basic :<token>
    let mut csrf_token = String::new();
    for ok_auth in [
        format!("X-RS-Wifi-Token: {token}\r\n"),
        format!("Authorization: {basic_rsmanager}\r\n"),
        format!("Authorization: {basic_empty_user}\r\n"),
    ] {
        let raw = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{ok_auth}\r\n");
        let (code, head, _) = send_raw_http(port, raw.as_bytes());
        assert_eq!(code, 200);
        for line in head.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("x-rs-wifi-csrf") {
                    csrf_token = v.trim().to_string();
                }
            }
        }
    }
    assert!(!csrf_token.is_empty());

    // Raw upload without CSRF rejected (403)
    let no_csrf = format!(
        "POST /upload?filename=nocsrf.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Length: 3\r\n\r\nabc"
    );
    let (code, head, _) = send_raw_http(port, no_csrf.as_bytes());
    assert_eq!(code, 403);
    assert_security_headers(&head);
    assert!(!shared.path().join("nocsrf.txt").exists());

    // Sec-Fetch-Site cross-site & same-site rejected (403)
    for bad_sfs in ["cross-site", "same-site"] {
        let req = format!(
            "POST /upload?filename=sfs.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf_token}\r\nSec-Fetch-Site: {bad_sfs}\r\nContent-Length: 3\r\n\r\nabc"
        );
        let (code, _, _) = send_raw_http(port, req.as_bytes());
        assert_eq!(code, 403, "expected 403 for Sec-Fetch-Site: {bad_sfs}");
    }

    // Bad Origin headers rejected (403)
    for bad_origin in [
        "http://evil.example",
        "null",
        &format!("https://127.0.0.1:{port}"),
        "http://127.0.0.1:1",
    ] {
        let req = format!(
            "POST /upload?filename=orig.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf_token}\r\nOrigin: {bad_origin}\r\nContent-Length: 3\r\n\r\nabc"
        );
        let (code, _, _) = send_raw_http(port, req.as_bytes());
        assert_eq!(code, 403, "expected 403 for Origin: {bad_origin}");
    }

    // Valid same-origin multipart upload with `_csrf` AFTER `file` part succeeds (303)
    let boundary = "----OrderAfterBoundary";
    let mp_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"after_csrf.txt\"\r\nContent-Type: text/plain\r\n\r\npayload-after\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf_token}\r\n--{boundary}--\r\n"
    );
    let mp_req = format!(
        "POST /upload?path= HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {basic_rsmanager}\r\nOrigin: http://127.0.0.1:{port}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: multipart/form-data; boundary={boundary}\r\nContent-Length: {}\r\n\r\n{mp_body}",
        mp_body.len()
    );
    let (code, head, _) = send_raw_http(port, mp_req.as_bytes());
    assert_eq!(code, 303);
    assert_security_headers(&head);
    assert_eq!(
        fs::read(shared.path().join("after_csrf.txt")).unwrap(),
        b"payload-after"
    );

    // No silent overwrite: re-uploading existing.txt returns 409 Conflict
    let overwrite_raw = format!(
        "POST /upload?filename=existing.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf_token}\r\nContent-Length: 4\r\n\r\nevil"
    );
    let (code, _, _) = send_raw_http(port, overwrite_raw.as_bytes());
    assert_eq!(code, 409);
    assert_eq!(
        fs::read(shared.path().join("existing.txt")).unwrap(),
        b"keep-me"
    );

    let overwrite_mp_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf_token}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"existing.txt\"\r\n\r\nevil\r\n--{boundary}--\r\n"
    );
    let overwrite_mp = format!(
        "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Type: multipart/form-data; boundary={boundary}\r\nContent-Length: {}\r\n\r\n{overwrite_mp_body}",
        overwrite_mp_body.len()
    );
    let (code, _, _) = send_raw_http(port, overwrite_mp.as_bytes());
    assert_eq!(code, 409);
    assert_eq!(
        fs::read(shared.path().join("existing.txt")).unwrap(),
        b"keep-me"
    );
}

#[cfg(unix)]
#[test]
fn test_core_02_wifi_share_upload_symlink_escape_blocked() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let outside_existing = outside.path().join("victim.txt");
    let outside_dangling = outside.path().join("dangling_target.txt");
    fs::write(&outside_existing, b"SENSITIVE").unwrap();

    std::os::unix::fs::symlink(&outside_existing, shared.path().join("sym_existing.txt")).unwrap();
    std::os::unix::fs::symlink(&outside_dangling, shared.path().join("sym_dangling.txt")).unwrap();

    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, root_body) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let root_html = String::from_utf8_lossy(&root_body);
    assert!(
        !root_html.contains("sym_existing.txt") && !root_html.contains("sym_dangling.txt"),
        "symlinks escaping shared root must not be listed in HTML"
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    for target_name in ["sym_existing.txt", "sym_dangling.txt"] {
        // Raw upload
        let raw_req = format!(
            "POST /upload?filename={target_name} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length: 6\r\n\r\npwned!"
        );
        let (code, _, _) = send_raw_http(port, raw_req.as_bytes());
        assert_eq!(code, 403, "raw upload should reject symlink {target_name}");

        // Multipart upload
        let b = "----SymBound";
        let body = format!(
            "--{b}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf}\r\n--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{target_name}\"\r\n\r\npwned!\r\n--{b}--\r\n"
        );
        let mp_req = format!(
            "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Type: multipart/form-data; boundary={b}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let (code, _, _) = send_raw_http(port, mp_req.as_bytes());
        assert_eq!(
            code, 403,
            "multipart upload should reject symlink {target_name}"
        );
    }

    assert_eq!(fs::read(&outside_existing).unwrap(), b"SENSITIVE");
    assert!(!outside_dangling.exists());
}

#[test]
fn test_core_03_wifi_share_header_injection_and_response_splitting() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    // Reject control chars, CRLF, NUL, and >255 filenames on raw upload
    let overlong = format!("{}.txt", "a".repeat(256));
    for bad_q in [
        "evil%0D%0AX-Injected%3A%201.txt",
        "evil%0A.txt",
        "evil%00.txt",
        "evil%07.txt",
        &overlong,
    ] {
        let req = format!(
            "POST /upload?filename={bad_q} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length: 3\r\n\r\nabc"
        );
        let (code, _, _) = send_raw_http(port, req.as_bytes());
        assert_eq!(code, 400, "expected 400 for filename query {bad_q}");
    }

    // Reject control char filename in multipart upload
    let b = "----CtrlBound";
    let bad_mp_body = format!(
        "--{b}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf}\r\n--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"evil\x07.txt\"\r\n\r\nabc\r\n--{b}--\r\n"
    );
    let bad_mp_req = format!(
        "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Type: multipart/form-data; boundary={b}\r\nContent-Length: {}\r\n\r\n{bad_mp_body}",
        bad_mp_body.len()
    );
    let (code, _, _) = send_raw_http(port, bad_mp_req.as_bytes());
    assert_eq!(code, 400);

    // Pre-existing file with CR/LF in filename cannot split /download HTTP response headers
    #[cfg(unix)]
    {
        let hostile_name = "bad\r\nX-Injected: yes.txt";
        fs::write(shared.path().join(hostile_name), b"file-data").unwrap();
        let req = format!(
            "GET /download?path=bad%0D%0AX-Injected%3A%20yes.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n"
        );
        let (code, head, body) = send_raw_http(port, req.as_bytes());
        assert_eq!(code, 200);
        assert_eq!(body, b"file-data");
        assert_security_headers(&head);
        for line in head.lines().skip(1) {
            assert!(
                !line.to_ascii_lowercase().starts_with("x-injected:"),
                "HTTP response splitting succeeded:\n{head}"
            );
        }
        let cd_line = head
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("content-disposition:"))
            .expect("Content-Disposition present");
        assert!(cd_line.contains("attachment; filename=\""));
        assert!(cd_line.contains("filename*=UTF-8''"));
    }
}

#[test]
fn test_core_09_wifi_share_dos_bounds_streaming_and_concurrency_cap() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    // 1. Pre-read OOM attack: Content-Length: 256 MiB + immediate EOF returns instantly without OOM
    let t0 = Instant::now();
    let (code_unauth, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=big.bin HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 268435456\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(code_unauth, 401);
    assert!(t0.elapsed() < Duration::from_secs(2));

    let t1 = Instant::now();
    let (code_auth, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=big.bin HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length: 268435456\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(code_auth, 400);
    assert!(t1.elapsed() < Duration::from_secs(2));
    // Staging temp file must have been cleaned up on abort
    assert_eq!(fs::read_dir(shared.path()).unwrap().count(), 0);

    // 2. Content-Length > 256 MiB rejected with 413 before reading body
    let (code_413, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=huge.bin HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length: 300000000\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(code_413, 413);

    // 3. Request line > 4 KiB -> 414
    let long_path = "a".repeat(5000);
    let (code_414, _, _) = send_raw_http(
        port,
        format!("GET /{long_path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
    );
    assert_eq!(code_414, 414);

    // 4. Header line > 8 KiB -> 431
    let long_hdr = "x".repeat(9000);
    let (code_431_line, _, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Big: {long_hdr}\r\n\r\n")
            .as_bytes(),
    );
    assert_eq!(code_431_line, 431);

    // 5. > 64 headers -> 431
    let mut many_hdrs = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n");
    for i in 0..70 {
        many_hdrs.push_str(&format!("X-H-{i}: v\r\n"));
    }
    many_hdrs.push_str("\r\n");
    let (code_431_cnt, _, _) = send_raw_http(port, many_hdrs.as_bytes());
    assert_eq!(code_431_cnt, 431);

    // 6. Total headers > 32 KiB -> 431
    let mut big_total = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n");
    let chunk_val = "v".repeat(4000);
    for i in 0..10 {
        big_total.push_str(&format!("X-T-{i}: {chunk_val}\r\n"));
    }
    big_total.push_str("\r\n");
    let (code_431_tot, _, _) = send_raw_http(port, big_total.as_bytes());
    assert_eq!(code_431_tot, 431);

    // 7. Bounded concurrency cap (24 active -> 25th gets 503 with Retry-After + security headers)
    let mut idle_conns: Vec<TcpStream> = Vec::with_capacity(24);
    for _ in 0..24 {
        let s = TcpStream::connect(("127.0.0.1", port)).expect("open idle conn");
        idle_conns.push(s);
    }
    // Brief settle so the accept loop acquires all 24 slots
    thread::sleep(Duration::from_millis(80));

    let (code_503, head_503, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    assert_eq!(code_503, 503);
    assert!(head_503.contains("Retry-After:"));
    assert_security_headers(&head_503);

    // Release idle connections and verify recovery
    drop(idle_conns);
    let mut recovered = false;
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(25));
        let (code, _, _) = send_raw_http(
            port,
            format!(
                "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n"
            )
            .as_bytes(),
        );
        if code == 200 {
            recovered = true;
            break;
        }
    }
    assert!(recovered, "server did not recover after releasing idle connections");
}

#[test]
fn test_core_23_wifi_share_http_framing_and_security_headers() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    fs::write(shared.path().join("doc.txt"), b"hello").unwrap();

    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    // Verify GET / security headers & matching style nonce
    let (code, root_head, root_body) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    assert_eq!(code, 200);
    assert_security_headers(&root_head);
    let csp_line = root_head
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("content-security-policy:"))
        .unwrap();
    let nonce = csp_line
        .split("style-src 'nonce-")
        .nth(1)
        .and_then(|s| s.split('\'').next())
        .expect("style nonce in CSP");
    assert_eq!(nonce.len(), 32);
    let root_html = String::from_utf8_lossy(&root_body);
    assert!(root_html.contains(&format!("<style nonce=\"{nonce}\">")));

    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    // Verify /download security headers
    let (dl_code, dl_head, dl_body) = send_raw_http(
        port,
        format!(
            "GET /download?path=doc.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(dl_code, 200);
    assert_eq!(dl_body, b"hello");
    assert_security_headers(&dl_head);

    // Reject TE + CL smuggling (400)
    let (code, head, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=smug.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n0\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(code, 400);
    assert_security_headers(&head);

    // Reject duplicate Host, duplicate CL, invalid CL
    for bad_req in [
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: evil\r\n\r\n"),
        format!(
            "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n"
        ),
        format!("POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: +5\r\n\r\n"),
        format!("POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: abc\r\n\r\n"),
    ] {
        let (c, _, _) = send_raw_http(port, bad_req.as_bytes());
        assert_eq!(c, 400, "expected 400 for {bad_req:?}");
    }

    // Reject unsupported Transfer-Encoding: gzip (400 or 501)
    let (te_code, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=gz.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: gzip\r\n\r\n"
        )
        .as_bytes(),
    );
    assert!(te_code == 400 || te_code == 501);

    // Invalid chunk hex -> 400
    let (bad_hex, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=badhex.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nabc\r\n0\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(bad_hex, 400);

    // Chunk missing trailing CRLF -> 400
    let (bad_crlf, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=badcrlf.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcXX0\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(bad_crlf, 400);

    // Valid chunked upload succeeds (201)
    let (ok_chunk, _, _) = send_raw_http(
        port,
        format!(
            "POST /upload?filename=chunked.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
        )
        .as_bytes(),
    );
    assert_eq!(ok_chunk, 201);
    assert_eq!(
        fs::read(shared.path().join("chunked.txt")).unwrap(),
        b"hello world"
    );
}

// ============================================================================
// 3. Network Credentials & WebDAV/FTP Client Hardening (CORE-04, CORE-06, CORE-16)
// ============================================================================

#[test]
fn test_core_04_credentials_redaction_permissions_preserve_and_fail_closed() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let (_env, data_dir) = ScopedEnvGuard::with_temp_data_dir();

    // Mock WebDAV verifying original Basic Auth header even after update with password: None
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dav_port = listener.local_addr().unwrap().port();
    let expected_auth = format!("Basic {}", BASE64_STANDARD.encode("alice:s3cr3t"));
    let expected_auth_srv = expected_auth.clone();
    let srv = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut req_line = String::new();
        reader.read_line(&mut req_line).unwrap();
        let mut auth = None;
        let mut cl = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let t = line.trim_end_matches(['\r', '\n']);
            if t.is_empty() {
                break;
            }
            if let Some((k, v)) = t.split_once(':') {
                if k.eq_ignore_ascii_case("authorization") {
                    auth = Some(v.trim().to_string());
                } else if k.eq_ignore_ascii_case("content-length") {
                    cl = v.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut body = vec![0u8; cl];
        if cl > 0 {
            let _ = reader.read_exact(&mut body);
        }
        assert_eq!(auth.as_deref(), Some(expected_auth_srv.as_str()));
        let xml = r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"></D:multistatus>"#;
        let resp = format!(
            "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
            xml.len()
        );
        stream.write_all(resp.as_bytes()).unwrap();
    });

    let saved = net_shell::save_net_connection(NetConnectionConfig {
        id: "cred-dav".to_string(),
        label: "Cred DAV".to_string(),
        protocol: "webdav".to_string(),
        host: "127.0.0.1".to_string(),
        port: dav_port,
        username: Some("alice".to_string()),
        password: Some("s3cr3t".to_string()),
        base_path: String::new(),
        has_password: false,
    })
    .unwrap();
    assert!(saved.password.is_none());
    assert!(saved.has_password);

    let listed = net_shell::list_net_connections().unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].password.is_none());
    assert!(listed[0].has_password);

    #[cfg(unix)]
    {
        let conns_path = data_dir.path().join("connections.json");
        assert_eq!(unix_mode(data_dir.path()), 0o700);
        assert_eq!(unix_mode(&conns_path), 0o600);
    }

    // Update label with password: None -> preserves stored secret
    let mut upd = saved.clone();
    upd.label = "Updated Label".to_string();
    upd.password = None;
    let updated = net_shell::save_net_connection(upd).unwrap();
    assert!(updated.password.is_none());
    assert!(updated.has_password);

    // Live WebDAV PROPFIND must still authenticate using preserved secret!
    let _ = net_shell::net_list_dir("cred-dav", "/").unwrap();
    srv.join().unwrap();

    // Update with password: Some("") clears stored secret
    let mut cleared_req = updated.clone();
    cleared_req.password = Some(String::new());
    let cleared = net_shell::save_net_connection(cleared_req).unwrap();
    assert!(cleared.password.is_none());
    assert!(!cleared.has_password);

    // Oversized connections.json (> 1 MiB) rejected
    fs::write(data_dir.path().join("connections.json"), vec![b' '; 1024 * 1024 + 16]).unwrap();
    assert!(matches!(
        net_shell::list_net_connections().unwrap_err(),
        CoreError::FileTooLarge { .. }
    ));

    // Symlinked connections.json rejected
    #[cfg(unix)]
    {
        fs::remove_file(data_dir.path().join("connections.json")).unwrap();
        let outside = TempDir::new().unwrap();
        let target = outside.path().join("ext.json");
        fs::write(&target, b"[]").unwrap();
        std::os::unix::fs::symlink(&target, data_dir.path().join("connections.json")).unwrap();
        assert!(matches!(
            net_shell::list_net_connections().unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
    }

    // Unset RS_MANAGER_DATA_DIR & HOME -> fail closed on both reads and writes, no /tmp fallback
    std::env::remove_var("RS_MANAGER_DATA_DIR");
    std::env::remove_var("HOME");
    security::clear_app_data_dir();
    let tmp_conns = Path::new("/tmp/rs-manager-connections.json");
    let before_tmp_conns = tmp_path_snapshot(tmp_conns);
    assert!(matches!(
        net_shell::list_net_connections().unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(matches!(
        net_shell::save_net_connection(NetConnectionConfig {
            id: "no-tmp-conn".to_string(),
            label: "No Tmp".to_string(),
            protocol: "webdav".to_string(),
            host: "127.0.0.1".to_string(),
            port: 80,
            username: None,
            password: None,
            base_path: String::new(),
            has_password: false,
        })
        .unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert_eq!(tmp_path_snapshot(tmp_conns), before_tmp_conns);
}

#[test]
fn test_core_06_core_16_validation_webdav_redirects_and_symlink_downloads() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let (_env, _data_dir) = ScopedEnvGuard::with_temp_data_dir();

    // 1. Strict host/id/username/password/base_path validation
    let make_cfg = || NetConnectionConfig {
        id: "valid_id-1".to_string(),
        label: "Test".to_string(),
        protocol: "ftp".to_string(),
        host: "127.0.0.1".to_string(),
        port: 21,
        username: Some("alice".to_string()),
        password: Some("pass".to_string()),
        base_path: "/pub".to_string(),
        has_password: false,
    };

    for bad_id in ["../escape", "a/b", "id\r\n", &"a".repeat(129)] {
        let mut c = make_cfg();
        c.id = bad_id.to_string();
        assert!(matches!(
            net_shell::save_net_connection(c).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }
    for bad_host in [
        "evil.com/path",
        "user@evil.com",
        "evil.com?q=1",
        "evil.com#frag",
        "127.0.0.1:8088",
        "bad host",
        "host\r\n",
        "host\0name",
    ] {
        let mut c = make_cfg();
        c.host = bad_host.to_string();
        assert!(
            matches!(
                net_shell::save_net_connection(c).unwrap_err(),
                CoreError::InvalidInput(_)
            ),
            "expected InvalidInput for host {bad_host:?}"
        );
    }
    for bad_user in ["alice:bob", "alice\r\nUSER root", "alice\0"] {
        let mut c = make_cfg();
        c.username = Some(bad_user.to_string());
        assert!(matches!(
            net_shell::save_net_connection(c).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }
    for bad_pass in ["p\r\nDELE /x", "p\n", "p\0"] {
        let mut c = make_cfg();
        c.password = Some(bad_pass.to_string());
        assert!(matches!(
            net_shell::save_net_connection(c).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }
    for bad_base in ["/pub\r\nDELE x", "/pub\0"] {
        let mut c = make_cfg();
        c.base_path = bad_base.to_string();
        assert!(matches!(
            net_shell::save_net_connection(c).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }

    // Accept IPv4, DNS, unbracketed IPv6, bracketed IPv6
    for (idx, ok_host) in ["127.0.0.1", "example.com", "::1", "[::1]"]
        .iter()
        .enumerate()
    {
        let mut c = make_cfg();
        c.id = format!("ok-host-{idx}");
        c.host = (*ok_host).to_string();
        net_shell::save_net_connection(c).unwrap();
    }

    // Reject CRLF/NUL in remote paths BEFORE reaching FTP/WebDAV transport
    for bad_path in ["/a\r\nDELE /x", "/a\n", "/a\0", " \r\n/a"] {
        assert!(matches!(
            net_shell::net_list_dir("ok-host-0", bad_path).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
        assert!(matches!(
            net_shell::net_download_to_local("ok-host-0", bad_path, "/tmp").unwrap_err(),
            CoreError::InvalidInput(_)
        ));
        assert!(matches!(
            net_shell::net_upload_from_local("ok-host-0", "/dev/null", bad_path).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }

    // Local filename containing LF rejected before connecting to FTP
    #[cfg(unix)]
    {
        let up_dir = TempDir::new().unwrap();
        let bad_local = up_dir.path().join("bad\nDELE_x.txt");
        fs::write(&bad_local, b"hi").unwrap();
        assert!(matches!(
            net_shell::net_upload_from_local("ok-host-0", bad_local.to_str().unwrap(), "/")
                .unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }

    // 2. WebDAV redirect rejection (SSRF/downgrade defense) — trap server MUST get 0 requests!
    let trap_hits = Arc::new(AtomicUsize::new(0));
    let trap_hits_srv = Arc::clone(&trap_hits);
    let trap_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let trap_port = trap_listener.local_addr().unwrap().port();
    trap_listener.set_nonblocking(true).unwrap();

    let redir_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let redir_port = redir_listener.local_addr().unwrap().port();
    let redir_srv = thread::spawn(move || {
        // 3 redirect responses (PROPFIND, GET, PUT) + 1 huge Content-Length GET response
        for i in 0..4 {
            let (mut stream, _) = redir_listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            let _ = reader.read_line(&mut line);
            let mut cl = 0usize;
            loop {
                let mut h = String::new();
                if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" || h == "\n" {
                    break;
                }
                if let Some((k, v)) = h.split_once(':') {
                    if k.eq_ignore_ascii_case("content-length") {
                        cl = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            if cl > 0 {
                let mut sink = vec![0u8; cl];
                let _ = reader.read_exact(&mut sink);
            }
            let resp = if i < 3 {
                format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{trap_port}/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
            } else {
                "HTTP/1.1 200 OK\r\nContent-Length: 999999999999\r\nConnection: close\r\n\r\n"
                    .to_string()
            };
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    net_shell::save_net_connection(NetConnectionConfig {
        id: "redir-dav".to_string(),
        label: "Redir DAV".to_string(),
        protocol: "webdav".to_string(),
        host: "127.0.0.1".to_string(),
        port: redir_port,
        username: Some("u".to_string()),
        password: Some("p".to_string()),
        base_path: String::new(),
        has_password: false,
    })
    .unwrap();

    let dl_dir = TempDir::new().unwrap();
    let up_file = dl_dir.path().join("up.txt");
    fs::write(&up_file, b"abc").unwrap();

    assert!(matches!(
        net_shell::net_list_dir("redir-dav", "/").unwrap_err(),
        CoreError::Network(_)
    ));
    assert!(matches!(
        net_shell::net_download_to_local("redir-dav", "/a.txt", dl_dir.path().to_str().unwrap())
            .unwrap_err(),
        CoreError::Network(_)
    ));
    assert!(matches!(
        net_shell::net_upload_from_local("redir-dav", up_file.to_str().unwrap(), "/").unwrap_err(),
        CoreError::Network(_)
    ));

    // Huge Content-Length rejected fast with FileTooLarge and zero temp files left
    let huge_dir = TempDir::new().unwrap();
    assert!(matches!(
        net_shell::net_download_to_local(
            "redir-dav",
            "/huge.bin",
            huge_dir.path().to_str().unwrap()
        )
        .unwrap_err(),
        CoreError::FileTooLarge { .. }
    ));
    assert_eq!(fs::read_dir(huge_dir.path()).unwrap().count(), 0);

    if trap_listener.accept().is_ok() {
        trap_hits_srv.fetch_add(1, Ordering::SeqCst);
    }
    assert_eq!(trap_hits.load(Ordering::SeqCst), 0);
    redir_srv.join().unwrap();

    // 3. Symlink-safe downloads for BOTH WebDAV and FTP
    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let sentinel = outside.path().join("protected.txt");
        fs::write(&sentinel, b"DO_NOT_TOUCH").unwrap();

        let sym_target_dir = TempDir::new().unwrap();
        std::os::unix::fs::symlink(&sentinel, sym_target_dir.path().join("note.txt")).unwrap();

        // Both WebDAV and FTP reject symlink BEFORE even connecting!
        assert!(matches!(
            net_shell::net_download_to_local(
                "redir-dav",
                "/note.txt",
                sym_target_dir.path().to_str().unwrap()
            )
            .unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(matches!(
            net_shell::net_download_to_local(
                "ok-host-0",
                "/note.txt",
                sym_target_dir.path().to_str().unwrap()
            )
            .unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert_eq!(fs::read(&sentinel).unwrap(), b"DO_NOT_TOUCH");
    }
}

// ============================================================================
// 4. Keystore Hardening (CORE-05, CORE-15)
// ============================================================================

fn generate_test_rsa_pair(bits: usize) -> (String, String) {
    let mut rng = rand::rngs::OsRng;
    let private_key = RsaPrivateKey::new(&mut rng, bits).unwrap();
    let subject = Name::from_str("CN=WeakTest,O=Test").unwrap();
    let serial = SerialNumber::new(&[1, 2, 3, 4]).unwrap();
    let validity = Validity::from_now(Duration::from_secs(3600 * 24 * 365)).unwrap();
    let profile = Profile::Leaf {
        issuer: subject.clone(),
        enable_key_agreement: false,
        enable_key_encipherment: false,
    };
    let spki = SubjectPublicKeyInfoOwned::from_key(private_key.to_public_key()).unwrap();
    let signer = SigningKey::<Sha256>::new(private_key.clone());
    let builder = CertificateBuilder::new(profile, serial, validity, subject, spki, &signer).unwrap();
    let cert = builder.build::<rsa::pkcs1v15::Signature>().unwrap();
    let key_pem = private_key.to_pkcs8_pem(LineEnding::LF).unwrap().to_string();
    let cert_pem = cert.to_pem(LineEnding::LF).unwrap();
    (key_pem, cert_pem)
}

#[test]
fn test_core_05_core_15_keystore_permissions_tampered_meta_and_weak_rsa() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let (_env, data_dir) = ScopedEnvGuard::with_temp_data_dir();

    // 1. Generated key uses 0o700 dirs and 0o600 files
    let gen = keystore::generate_signing_key("Audit Key", "AuditCN", "AuditOrg").unwrap();
    let ks_root = data_dir.path().join("keystores");
    let key_dir = ks_root.join(&gen.id);
    #[cfg(unix)]
    {
        assert_eq!(unix_mode(&ks_root), 0o700);
        assert_eq!(unix_mode(&key_dir), 0o700);
        assert_eq!(unix_mode(&key_dir.join("key.pem")), 0o600);
        assert_eq!(unix_mode(&key_dir.join("cert.pem")), 0o600);
        assert_eq!(unix_mode(&key_dir.join("meta.json")), 0o600);
    }

    // 2. Tampering meta.json ID causes list_signing_keys() to ignore tampered entry
    let meta_path = key_dir.join("meta.json");
    let orig_meta = fs::read_to_string(&meta_path).unwrap();
    let tampered = orig_meta.replace(&gen.id, "../escape");
    fs::write(&meta_path, tampered).unwrap();
    let listed = keystore::list_signing_keys().unwrap();
    assert!(
        !listed.iter().any(|k| k.id == "../escape" || k.id == gen.id),
        "tampered meta.json should be ignored"
    );

    let mismatched = orig_meta.replace(&gen.id, "other-valid-id");
    fs::write(&meta_path, mismatched).unwrap();
    let listed2 = keystore::list_signing_keys().unwrap();
    assert!(!listed2.iter().any(|k| k.id == "other-valid-id"));

    // 3. Reject weak 1024-bit RSA keypair on import
    let (weak_key_pem, weak_cert_pem) = generate_test_rsa_pair(1024);
    let weak_err = keystore::import_signing_key("Weak 1024", &weak_key_pem, &weak_cert_pem)
        .unwrap_err();
    assert!(matches!(weak_err, CoreError::InvalidInput(_)));

    // 4. Reject symlinked key dir on delete/sign
    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let sym_key = ks_root.join("sym-key-1");
        std::os::unix::fs::symlink(outside.path(), &sym_key).unwrap();
        assert!(matches!(
            keystore::delete_signing_key("sym-key-1").unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(matches!(
            keystore::sign_apk_with_key_id("/nonexistent.apk", None, "sym-key-1").unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
    }

    // 5. Fail closed when no data dir is configured (zero /tmp/rs-manager-keystores fallback)
    std::env::remove_var("RS_MANAGER_DATA_DIR");
    std::env::remove_var("HOME");
    security::clear_app_data_dir();
    let tmp_ks = Path::new("/tmp/rs-manager-keystores");
    let before_tmp_ks = tmp_path_snapshot(tmp_ks);
    assert!(matches!(
        keystore::list_signing_keys().unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    let (k2048, c2048) = generate_test_rsa_pair(2048);
    assert!(matches!(
        keystore::import_signing_key("NoTmpKey", &k2048, &c2048).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert_eq!(tmp_path_snapshot(tmp_ks), before_tmp_ks);
}

// ============================================================================
// 5. Bookmarks & Storage Analyzer Hardening (CORE-19, CORE-25)
// ============================================================================

#[test]
fn test_core_19_core_25_bookmarks_and_storage_hardening() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let (_env, data_dir) = ScopedEnvGuard::with_temp_data_dir();

    // 1. Bookmarks private permissions & NUL rejection
    assert!(matches!(
        storage::add_user_bookmark("Bad", "/tmp/a\0b").unwrap_err(),
        CoreError::InvalidInput(_)
    ));
    let bms = storage::add_user_bookmark("Work", "/tmp/work").unwrap();
    assert_eq!(bms.len(), 1);
    #[cfg(unix)]
    {
        let bm_path = data_dir.path().join("bookmarks.json");
        assert_eq!(unix_mode(data_dir.path()), 0o700);
        assert_eq!(unix_mode(&bm_path), 0o600);
    }

    // Oversized bookmarks.json rejected
    fs::write(
        data_dir.path().join("bookmarks.json"),
        vec![b' '; 1024 * 1024 + 32],
    )
    .unwrap();
    assert!(matches!(
        storage::list_user_bookmarks().unwrap_err(),
        CoreError::FileTooLarge { .. }
    ));

    // Symlinked bookmarks.json rejected
    #[cfg(unix)]
    {
        fs::remove_file(data_dir.path().join("bookmarks.json")).unwrap();
        let outside = TempDir::new().unwrap();
        let ext = outside.path().join("bm.json");
        fs::write(&ext, b"[]").unwrap();
        std::os::unix::fs::symlink(&ext, data_dir.path().join("bookmarks.json")).unwrap();
        assert!(matches!(
            storage::list_user_bookmarks().unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
    }

    // Fail closed with no data dir, while default_bookmarks() stays resilient
    std::env::remove_var("RS_MANAGER_DATA_DIR");
    std::env::remove_var("HOME");
    security::clear_app_data_dir();
    let tmp_bm = Path::new("/tmp/rs-manager-bookmarks.json");
    let before_tmp_bm = tmp_path_snapshot(tmp_bm);
    assert!(matches!(
        storage::list_user_bookmarks().unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(matches!(
        storage::add_user_bookmark("NoTmp", "/tmp/no-tmp").unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert_eq!(tmp_path_snapshot(tmp_bm), before_tmp_bm);
    let _defaults = vfs::default_bookmarks();

    // 2. Storage analyzer: top_n cap (<= 1000) & deterministic equal-size tie-break
    let tie_root = TempDir::new().unwrap();
    for name in ["e.bin", "b.bin", "d.bin", "a.bin", "c.bin"] {
        fs::write(tie_root.path().join(name), vec![0u8; 100]).unwrap();
    }
    let analysis_tie =
        storage::analyze_storage(tie_root.path().to_str().unwrap(), Some(2)).unwrap();
    assert_eq!(analysis_tie.largest_files.len(), 2);
    assert_eq!(analysis_tie.largest_files[0].name, "a.bin");
    assert_eq!(analysis_tie.largest_files[1].name, "b.bin");

    let cap_root = TempDir::new().unwrap();
    for i in 0..1050 {
        fs::write(cap_root.path().join(format!("f_{i:04}.dat")), b"x").unwrap();
    }
    let analysis_cap =
        storage::analyze_storage(cap_root.path().to_str().unwrap(), Some(5000)).unwrap();
    assert_eq!(analysis_cap.total_files, 1050);
    assert_eq!(analysis_cap.largest_files.len(), 1000);

    // 3. Depth guard (MAX_WALK_DEPTH = 128): >130 nested dirs terminates cleanly
    //    and NEVER marks/deletes depth-truncated dirs as empty!
    let deep_root = TempDir::new().unwrap();
    let mut cur = deep_root.path().to_path_buf();
    for i in 0..135 {
        cur.push(format!("d{i}"));
        fs::create_dir(&cur).unwrap();
    }
    // Put a real file at depth 135 so none of the ancestor dirs are truly empty
    fs::write(cur.join("leaf.txt"), b"keep").unwrap();

    let deep_stats =
        storage::analyze_storage(deep_root.path().to_str().unwrap(), Some(10)).unwrap();
    assert!(
        deep_stats.empty_dirs.is_empty(),
        "depth-truncated dirs must NOT be reported as empty: {:?}",
        deep_stats.empty_dirs
    );

    let cleaned = storage::clean_empty_dirs(deep_root.path().to_str().unwrap(), false).unwrap();
    assert!(
        cleaned.is_empty(),
        "depth-truncated dirs must NOT be deleted: {:?}",
        cleaned
    );
    assert!(cur.join("leaf.txt").exists());
}

// ============================================================================
// 6. Shell Execution Hardening (CORE-07)
// ============================================================================

#[test]
fn test_core_07_shell_nul_privilege_path_hijack_and_output_cap() {
    let _env_guard_lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _priv_guard_lock = priv_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _env = ScopedEnvGuard::capture();
    let _priv = PrivilegeResetGuard::capture();

    // 1. Reject NUL bytes in command and cwd
    assert!(matches!(
        net_shell::run_shell_command("echo a\0b", None, false).unwrap_err(),
        CoreError::InvalidInput(_)
    ));
    assert!(matches!(
        net_shell::run_shell_command("echo ok", Some("/tmp\0evil"), false).unwrap_err(),
        CoreError::InvalidInput(_)
    ));

    // 2. Enforce PRIVILEGE_MODE == "root" before allowing use_root: true
    vfs::set_privilege_mode("normal").unwrap();
    assert!(matches!(
        net_shell::run_shell_command("id", None, true).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    vfs::set_privilege_mode("shizuku").unwrap();
    assert!(matches!(
        net_shell::run_shell_command("id", None, true).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    vfs::set_privilege_mode("normal").unwrap();

    // 3. PATH hijacking defense: fake `sh` earlier in PATH must NOT be executed
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let hijack_dir = TempDir::new().unwrap();
        let fake_sh = hijack_dir.path().join("sh");
        fs::write(&fake_sh, "#!/bin/sh\necho HIJACKED\n").unwrap();
        fs::set_permissions(&fake_sh, fs::Permissions::from_mode(0o755)).unwrap();

        let prev_path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{prev_path}", hijack_dir.path().display()));

        let res = net_shell::run_shell_command("echo real_ok", None, false).unwrap();
        assert_eq!(res.exit_code, 0);
        assert_eq!(res.stdout.trim(), "real_ok");
        assert!(!res.stdout.contains("HIJACKED"));
    }

    // 4. Output byte cap (2 MiB) + truncation notice
    let res = net_shell::run_shell_command("yes A | head -c 3145728", None, false).unwrap();
    assert!(res.stdout.len() <= 2 * 1024 * 1024 + 128);
    assert!(res.stdout.contains("[output truncated"));
}

// ============================================================================
// 7. Iteration 2 Regression Tests (Audit Verifier & Challenger Findings)
// ============================================================================

fn encode_http_chunk(data: &[u8]) -> Vec<u8> {
    let mut out = format!("{:x}\r\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\r\n");
    out
}

#[test]
fn test_i2_wifi_origin_utf8_char_boundary_no_panic() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    for bad_origin in ["éééé", "aaaaaa€", "http://éééé", "🎉🎉🎉"] {
        // With CSRF header
        let req_with_csrf = format!(
            "POST /upload?filename=utf8_1.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nOrigin: {bad_origin}\r\nContent-Length: 3\r\n\r\nabc"
        );
        let (code, head, _) = send_raw_http(port, req_with_csrf.as_bytes());
        assert_eq!(
            code, 403,
            "expected clean 403 (no panic) with CSRF for Origin={bad_origin:?}"
        );
        assert_security_headers(&head);

        // Without CSRF header
        let req_no_csrf = format!(
            "POST /upload?filename=utf8_2.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nOrigin: {bad_origin}\r\nContent-Length: 3\r\n\r\nabc"
        );
        let (code2, head2, _) = send_raw_http(port, req_no_csrf.as_bytes());
        assert_eq!(
            code2, 403,
            "expected clean 403 (no panic) without CSRF for Origin={bad_origin:?}"
        );
        assert_security_headers(&head2);
    }
    assert_eq!(fs::read_dir(shared.path()).unwrap().count(), 0);
}

#[test]
fn test_i2_wifi_chunked_multipart_false_boundary_csrf_cap_and_file_fidelity() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    let boundary = "B";

    // (a) `_csrf` field > 256 bytes using chunk-aligned `\r\n--B` + `X` false boundaries -> immediate mid-stream 403
    // Keep client write half open (NO `0\r\n\r\n` and NO shutdown) to prove the server rejects immediately
    // on exceeding 256 bytes rather than buffering until EOF.
    let mut csrf_stream = TcpStream::connect(("127.0.0.1", port)).expect("connect wifi");
    csrf_stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    csrf_stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let csrf_head_req = format!(
        "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Type: multipart/form-data; boundary={boundary}\r\nTransfer-Encoding: chunked\r\n\r\n"
    );
    csrf_stream.write_all(csrf_head_req.as_bytes()).unwrap();
    csrf_stream
        .write_all(&encode_http_chunk(
            b"--B\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n",
        ))
        .unwrap();
    for _ in 0..6 {
        let mut c = vec![b'X'; 95];
        c.extend_from_slice(b"\r\n--B");
        if csrf_stream.write_all(&encode_http_chunk(&c)).is_err() {
            break;
        }
    }
    let _ = csrf_stream.flush();

    let t_csrf = Instant::now();
    let mut csrf_resp = Vec::new();
    let _ = csrf_stream.read_to_end(&mut csrf_resp);
    assert!(
        t_csrf.elapsed() < Duration::from_secs(2),
        "mid-stream _csrf cap check took too long: {:?}",
        t_csrf.elapsed()
    );
    let csrf_resp_str = String::from_utf8_lossy(&csrf_resp);
    let csrf_split = csrf_resp_str
        .find("\r\n\r\n")
        .unwrap_or_else(|| panic!("missing HTTP head in mid-stream _csrf resp: {csrf_resp_str:?}"));
    let csrf_head = &csrf_resp_str[..csrf_split];
    assert!(
        csrf_head.starts_with("HTTP/1.1 403 "),
        "oversized chunk-aligned _csrf must fail immediately with 403, got:\n{csrf_head}"
    );
    assert_security_headers(csrf_head);

    // (b) File upload with chunk-aligned `\r\n--B` + `X` across 64 KiB chunks & dense false matches -> 303 + exact bytes
    let mut expected_file = Vec::new();
    let mut file_req = format!(
        "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nContent-Type: multipart/form-data; boundary={boundary}\r\nTransfer-Encoding: chunked\r\n\r\n"
    )
    .into_bytes();
    let header_part = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"false_bnd.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    );
    file_req.extend_from_slice(&encode_http_chunk(header_part.as_bytes()));

    // 4 chunks (~64 KiB each) ending right on `\r\n--B`, followed by `X` in the next chunk.
    for i in 0..4u8 {
        let mut chunk = Vec::with_capacity(65_536);
        chunk.push(b'X');
        // Include dense inline false boundaries and non-CRLF `--B` occurrences too.
        for _ in 0..50 {
            chunk.extend_from_slice(b"\r\n--BX--B");
        }
        let pad_len = 65_536 - chunk.len() - 5;
        chunk.extend(std::iter::repeat_n(b'A' + i, pad_len));
        chunk.extend_from_slice(b"\r\n--B");
        expected_file.extend_from_slice(&chunk);
        file_req.extend_from_slice(&encode_http_chunk(&chunk));
    }
    let tail_data = b"X_FINAL_TAIL";
    expected_file.extend_from_slice(tail_data);
    file_req.extend_from_slice(&encode_http_chunk(tail_data));
    file_req.extend_from_slice(&encode_http_chunk(b"\r\n--B--\r\n"));
    file_req.extend_from_slice(b"0\r\n\r\n");

    let (file_code, file_head, _) = send_raw_http(port, &file_req);
    assert_eq!(file_code, 303, "chunked multipart false-boundary file upload must succeed");
    assert_security_headers(&file_head);
    let actual_file = fs::read(shared.path().join("false_bnd.bin")).unwrap();
    assert_eq!(actual_file.len(), expected_file.len());
    assert_eq!(actual_file, expected_file);
}

#[test]
fn test_i2_wifi_strict_rfc9112_framing_crlf_ows_ctl_and_chunk_size() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let (_, root_head, _) = send_raw_http(
        port,
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n")
            .as_bytes(),
    );
    let csrf = root_head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("x-rs-wifi-csrf")
                .then(|| v.trim().to_string())
        })
        .unwrap();

    let bad_requests: Vec<(&str, Vec<u8>)> = vec![
        (
            "bare_lf_unauth",
            format!("GET / HTTP/1.1\nHost: 127.0.0.1:{port}\n\n").into_bytes(),
        ),
        (
            "bare_lf_auth",
            format!("GET / HTTP/1.1\nHost: 127.0.0.1:{port}\nX-RS-Wifi-Token: {token}\n\n")
                .into_bytes(),
        ),
        (
            "bare_lf_header_line",
            format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\nX-RS-Wifi-Token: {token}\r\n\r\n")
                .into_bytes(),
        ),
        (
            "cl_vtab",
            format!("POST /upload?filename=vt.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length:\x0b5\r\n\r\nhello").into_bytes(),
        ),
        (
            "cl_formfeed",
            format!("POST /upload?filename=ff.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length:\x0c5\r\n\r\nhello").into_bytes(),
        ),
        (
            "cl_nbsp",
            format!("POST /upload?filename=nbsp.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nContent-Length:\u{00a0}5\r\n\r\nhello").into_bytes(),
        ),
        (
            "te_vtab",
            format!("POST /upload?filename=tvt.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding:\x0bchunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "te_formfeed",
            format!("POST /upload?filename=tff.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding:\x0cchunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "te_nbsp",
            format!("POST /upload?filename=tnbsp.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding:\u{00a0}chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "header_ctl_bel",
            format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-Evil: foo\x07bar\r\n\r\n").into_bytes(),
        ),
        (
            "chunk_size_leading_space",
            format!("POST /upload?filename=csp.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n 5\r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "chunk_size_leading_vtab",
            format!("POST /upload?filename=cvt.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n\x0b5\r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "chunk_size_trailing_space",
            format!("POST /upload?filename=cts.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n5 \r\nhello\r\n0\r\n\r\n").into_bytes(),
        ),
        (
            "chunk_trailer_ctl",
            format!("POST /upload?filename=ctctl.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\nX-RS-Wifi-Csrf: {csrf}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-T: a\x07b\r\n\r\n").into_bytes(),
        ),
    ];

    for (label, raw) in bad_requests {
        let (code, head, _) = send_raw_http(port, &raw);
        assert_eq!(code, 400, "expected 400 Bad Request for {label}");
        assert_security_headers(&head);
    }
    assert_eq!(fs::read_dir(shared.path()).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn test_i2_wifi_download_fifo_rejected_promptly_without_blocking() {
    let _lock = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _stop = WifiStopGuard;

    let shared = TempDir::new().unwrap();
    let fifo_path = shared.path().join("trap.fifo");
    let mkfifo_status = std::process::Command::new("/bin/sh")
        .args(["-c", "mkfifo \"$1\"", "--", fifo_path.to_str().unwrap()])
        .status()
        .expect("spawn mkfifo");
    assert!(mkfifo_status.success(), "mkfifo failed");

    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0)).unwrap();
    let port = status.port.unwrap();
    let token = status.auth_token.unwrap();

    let t0 = Instant::now();
    let (code, head, _) = send_raw_http(
        port,
        format!(
            "GET /download?path=trap.fifo HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RS-Wifi-Token: {token}\r\n\r\n"
        )
        .as_bytes(),
    );
    let elapsed = t0.elapsed();
    assert_eq!(code, 400, "FIFO download must be rejected with 400");
    assert!(
        elapsed < Duration::from_secs(2),
        "FIFO download blocked too long: {elapsed:?}"
    );
    assert_security_headers(&head);
}

#[cfg(unix)]
#[test]
fn test_i2_symlinked_data_dir_and_trailing_slash_lstat_bypass_blocked() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _env = ScopedEnvGuard::capture();
    security::clear_app_data_dir();

    let work = TempDir::new().unwrap();
    let victim = TempDir::new().unwrap();
    fs::write(
        victim.path().join("bookmarks.json"),
        r#"[{"label":"Victim","path":"/etc"}]"#,
    )
    .unwrap();
    fs::write(victim.path().join("connections.json"), "[]").unwrap();

    // 1. Symlinked RS_MANAGER_DATA_DIR (both without and with trailing slash)
    let data_link = work.path().join("data_link");
    std::os::unix::fs::symlink(victim.path(), &data_link).unwrap();
    let (k2048, c2048) = generate_test_rsa_pair(2048);

    for raw_env in [
        data_link.to_string_lossy().into_owned(),
        format!("{}/", data_link.display()),
    ] {
        std::env::set_var("RS_MANAGER_DATA_DIR", &raw_env);
        assert!(matches!(
            security::resolve_private_data_dir().unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(matches!(
            storage::list_user_bookmarks().unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(matches!(
            net_shell::list_net_connections().unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(matches!(
            keystore::import_signing_key("Escaped", &k2048, &c2048).unwrap_err(),
            CoreError::PermissionDenied(_)
        ));
        assert!(
            !victim.path().join("keystores").exists(),
            "keystore write escaped via symlinked RS_MANAGER_DATA_DIR={raw_env}"
        );
    }

    // 2. Symlinked $HOME/.config/rs-manager
    std::env::remove_var("RS_MANAGER_DATA_DIR");
    security::clear_app_data_dir();
    let fake_home = TempDir::new().unwrap();
    fs::create_dir_all(fake_home.path().join(".config")).unwrap();
    std::os::unix::fs::symlink(
        victim.path(),
        fake_home.path().join(".config").join("rs-manager"),
    )
    .unwrap();
    std::env::set_var("HOME", fake_home.path());
    assert!(matches!(
        security::resolve_private_data_dir().unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(matches!(
        storage::list_user_bookmarks().unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(matches!(
        keystore::import_signing_key("HomeEscaped", &k2048, &c2048).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(!victim.path().join("keystores").exists());

    // 3. Direct trailing-slash symlink call to ensure_private_dir / reject_symlink
    let trailing_link = PathBuf::from(format!("{}/", data_link.display()));
    assert!(matches!(
        security::reject_symlink(&trailing_link).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
    assert!(matches!(
        security::ensure_private_dir(&trailing_link).unwrap_err(),
        CoreError::PermissionDenied(_)
    ));
}

#[cfg(unix)]
#[test]
fn test_i2_keystore_only_write_tightens_preexisting_0755_data_dir() {
    use std::os::unix::fs::PermissionsExt;

    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _env = ScopedEnvGuard::capture();
    security::clear_app_data_dir();

    let (k2048, c2048) = generate_test_rsa_pair(2048);

    // Case A: import_signing_key on pre-existing 0o755 data_dir
    let dir_a = TempDir::new().unwrap();
    fs::set_permissions(dir_a.path(), fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(unix_mode(dir_a.path()), 0o755);
    std::env::set_var("RS_MANAGER_DATA_DIR", dir_a.path());

    let imported = keystore::import_signing_key("Pre755Import", &k2048, &c2048).unwrap();
    assert_eq!(unix_mode(dir_a.path()), 0o700);
    assert_eq!(unix_mode(&dir_a.path().join("keystores")), 0o700);
    assert_eq!(
        unix_mode(&dir_a.path().join("keystores").join(&imported.id)),
        0o700
    );
    assert_eq!(
        unix_mode(&dir_a.path().join("keystores").join(&imported.id).join("key.pem")),
        0o600
    );

    // Case B: generate_signing_key on pre-existing 0o755 data_dir
    let dir_b = TempDir::new().unwrap();
    fs::set_permissions(dir_b.path(), fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(unix_mode(dir_b.path()), 0o755);
    std::env::set_var("RS_MANAGER_DATA_DIR", dir_b.path());

    let generated = keystore::generate_signing_key("Pre755Gen", "CN", "Org").unwrap();
    assert_eq!(unix_mode(dir_b.path()), 0o700);
    assert_eq!(unix_mode(&dir_b.path().join("keystores")), 0o700);
    assert_eq!(
        unix_mode(&dir_b.path().join("keystores").join(&generated.id)),
        0o700
    );
}

#[test]
fn test_i2_password_control_chars_webdav_date_overflow_and_keystore_dn_pretrim() {
    let _lock = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let (_env, data_dir) = ScopedEnvGuard::with_temp_data_dir();

    // 1. validate_password rejects non-CRLF control chars on save_net_connection
    for bad_pass in ["p\x07bell", "p\x0bvt", "p\x0cff", "p\x1besc", "p\x7fdel"] {
        let cfg = NetConnectionConfig {
            id: "ctl-pw".to_string(),
            label: "CTL PW".to_string(),
            protocol: "ftp".to_string(),
            host: "127.0.0.1".to_string(),
            port: 21,
            username: Some("alice".to_string()),
            password: Some(bad_pass.to_string()),
            base_path: String::new(),
            has_password: false,
        };
        assert!(
            matches!(
                net_shell::save_net_connection(cfg).unwrap_err(),
                CoreError::InvalidInput(_)
            ),
            "expected InvalidInput for password {bad_pass:?}"
        );
    }

    // Also rejected at runtime when manually tampered into connections.json
    let tampered_json = r#"[{
        "id": "tampered-pw",
        "label": "Tampered",
        "protocol": "ftp",
        "host": "127.0.0.1",
        "port": 21,
        "username": "alice",
        "password": "p\u001besc",
        "base_path": "",
        "has_password": true
    }]"#;
    fs::write(data_dir.path().join("connections.json"), tampered_json).unwrap();
    assert!(matches!(
        net_shell::net_list_dir("tampered-pw", "/").unwrap_err(),
        CoreError::InvalidInput(_)
    ));

    // 2. Malicious WebDAV getlastmodified with extreme year parses cleanly without panic
    //    AND manually edited connections.json with padded host (" 127.0.0.1 ") trims at runtime.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dav_port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut req_line = String::new();
        let _ = reader.read_line(&mut req_line);
        let mut cl = 0usize;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    cl = v.trim().parse().unwrap_or(0);
                }
            }
        }
        if cl > 0 {
            let mut sink = vec![0u8; cl];
            let _ = reader.read_exact(&mut sink);
        }
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>/overflow_date.txt</D:href>
    <D:propstat><D:prop>
      <D:resourcetype/>
      <D:getcontentlength>42</D:getcontentlength>
      <D:getlastmodified>Wed, 1 Jan 999999999999999999 00:00:00 GMT</D:getlastmodified>
    </D:prop></D:propstat>
  </D:response>
</D:multistatus>"#;
        let resp = format!(
            "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
            xml.len()
        );
        let _ = stream.write_all(resp.as_bytes());
    });

    let padded_host_json = format!(
        r#"[{{
        "id": "dav-overflow",
        "label": "DAV Overflow",
        "protocol": "webdav",
        "host": " 127.0.0.1 ",
        "port": {dav_port},
        "username": null,
        "password": null,
        "base_path": "",
        "has_password": false
    }}]"#
    );
    fs::write(data_dir.path().join("connections.json"), padded_host_json).unwrap();
    let listing = net_shell::net_list_dir("dav-overflow", "/").unwrap();
    srv.join().unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "overflow_date.txt");
    assert_eq!(listing.entries[0].modified_unix, 0);

    // 3. generate_signing_key rejects trailing/only CRLF and control chars on common_name & organization
    for (cn, org) in [
        ("MyCN\r\n", "Org"),
        ("\r\n", "Org"),
        ("MyCN", "MyOrg\r\n"),
        ("MyCN", "\n"),
        ("MyCN\x07", "Org"),
        ("MyCN", "Org\x1b"),
    ] {
        assert!(
            matches!(
                keystore::generate_signing_key("DnTest", cn, org).unwrap_err(),
                CoreError::InvalidInput(_)
            ),
            "expected InvalidInput for cn={cn:?}, org={org:?}"
        );
    }
}

