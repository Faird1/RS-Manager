use rs_core::editors::net_shell;
use rs_core::{error, models};

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use error::CoreError;
use models::NetConnectionConfig;
use tempfile::TempDir;

static ENV_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static WIFI_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn env_lock() -> &'static Mutex<()> {
    ENV_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

fn wifi_lock() -> &'static Mutex<()> {
    WIFI_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

struct ScopedDataDir {
    _dir: TempDir,
    prev: Option<String>,
}

impl ScopedDataDir {
    fn new() -> Self {
        let dir = TempDir::new().expect("create temp data dir");
        let prev = std::env::var("RS_MANAGER_DATA_DIR").ok();
        std::env::set_var("RS_MANAGER_DATA_DIR", dir.path());
        Self { _dir: dir, prev }
    }
}

impl Drop for ScopedDataDir {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var("RS_MANAGER_DATA_DIR", v),
            None => std::env::remove_var("RS_MANAGER_DATA_DIR"),
        }
    }
}

#[test]
fn test_net_connections_crud_persistence() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _data_dir = ScopedDataDir::new();

    let initial = net_shell::list_net_connections().expect("list empty");
    assert!(initial.is_empty());

    let saved1 = net_shell::save_net_connection(NetConnectionConfig {
        id: String::new(),
        label: "Home WebDAV".to_string(),
        protocol: "WEBDAV".to_string(),
        host: "192.168.1.10".to_string(),
        port: 0,
        username: Some("alice".to_string()),
        password: Some("pass".to_string()),
        base_path: "/dav/".to_string(),
        has_password: false,
    })
    .expect("save conn 1");

    assert!(!saved1.id.is_empty());
    assert_eq!(saved1.protocol, "webdav");
    assert_eq!(saved1.port, 80);
    assert_eq!(saved1.base_path, "/dav");
    assert!(saved1.password.is_none());
    assert!(saved1.has_password);

    // Update existing connection in place (password: None preserves stored secret)
    let mut updated1 = saved1.clone();
    updated1.label = "Home WebDAV Updated".to_string();
    updated1.port = 8080;
    let updated1 = net_shell::save_net_connection(updated1).expect("update conn 1");
    assert_eq!(updated1.id, saved1.id);
    assert_eq!(updated1.label, "Home WebDAV Updated");
    assert_eq!(updated1.port, 8080);
    assert!(updated1.password.is_none());
    assert!(updated1.has_password);

    // Insert second connection
    let saved2 = net_shell::save_net_connection(NetConnectionConfig {
        id: "my-ftp".to_string(),
        label: "NAS FTP".to_string(),
        protocol: "ftp".to_string(),
        host: "10.0.0.5".to_string(),
        port: 2121,
        username: None,
        password: None,
        base_path: "/".to_string(),
        has_password: false,
    })
    .expect("save conn 2");
    assert_eq!(saved2.id, "my-ftp");
    assert_eq!(saved2.base_path, "");
    assert!(saved2.password.is_none());
    assert!(!saved2.has_password);

    let all = net_shell::list_net_connections().expect("list two");
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].label, "Home WebDAV Updated");
    assert!(all[0].password.is_none());
    assert!(all[0].has_password);
    assert_eq!(all[1].id, "my-ftp");
    assert!(all[1].password.is_none());
    assert!(!all[1].has_password);

    // Delete first connection
    net_shell::delete_net_connection(&saved1.id).expect("delete conn 1");
    let remaining = net_shell::list_net_connections().expect("list remaining");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, "my-ftp");

    // Deleting non-existent connection returns NotFound
    let err = net_shell::delete_net_connection("does-not-exist").unwrap_err();
    assert!(matches!(err, CoreError::NotFound(_)));
}

#[test]
fn test_wifi_share_browse_download_upload_and_stop() {
    let _guard = wifi_lock().lock().unwrap_or_else(|p| p.into_inner());

    let shared = TempDir::new().expect("create shared temp dir");
    fs::write(shared.path().join("hello.txt"), b"Hello from RS Manager Wi-Fi!").expect("write");
    fs::create_dir(shared.path().join("sub")).expect("mkdir sub");
    fs::write(shared.path().join("sub").join("nested.bin"), b"\x00\x01\x02RS").expect("write");

    let status = net_shell::start_wifi_share(shared.path().to_str().unwrap(), Some(0))
        .expect("start wifi share");
    assert!(status.running);
    let port = status.port.expect("ephemeral port");
    assert!(port > 0);
    assert!(status
        .urls
        .iter()
        .any(|u| u == &format!("http://127.0.0.1:{port}")));
    let auth_token = status.auth_token.clone().expect("session auth token");
    assert_eq!(auth_token.len(), 24);
    assert_eq!(status.auth_username.as_deref(), Some("rsmanager"));

    let queried = net_shell::wifi_share_status().expect("status");
    assert_eq!(queried, status);

    let base_url = format!("http://127.0.0.1:{port}");
    let auth_header = format!(
        "Basic {}",
        BASE64_STANDARD.encode(format!("rsmanager:{auth_token}"))
    );
    let agent = ureq::AgentBuilder::new().redirects(0).build();

    // 0. Unauthenticated request must be rejected with 401 + WWW-Authenticate
    let unauth_err = agent.get(&format!("{base_url}/")).call().unwrap_err();
    match unauth_err {
        ureq::Error::Status(code, resp) => {
            assert_eq!(code, 401);
            assert!(resp
                .header("WWW-Authenticate")
                .is_some_and(|v| v.contains("Basic")));
        }
        other => panic!("expected HTTP 401 for unauth GET /, got {other:?}"),
    }

    // 1. Browse root HTML (authenticated) and extract CSRF token
    let root_resp = agent
        .get(&format!("{base_url}/"))
        .set("Authorization", &auth_header)
        .call()
        .expect("GET /");
    let csrf_token = root_resp
        .header("X-RS-Wifi-Csrf")
        .expect("X-RS-Wifi-Csrf header")
        .to_string();
    assert!(!csrf_token.is_empty());
    let html = root_resp.into_string().expect("body");
    assert!(html.contains("RS Manager"));
    assert!(html.contains("Удалённое управление"));
    assert!(html.contains("hello.txt"));
    assert!(html.contains("sub"));
    assert!(html.contains(&format!(
        r#"<input type="hidden" name="_csrf" value="{csrf_token}">"#
    )));

    // 2. Browse subdirectory
    let sub_html = agent
        .get(&format!("{base_url}/?path=sub"))
        .set("Authorization", &auth_header)
        .call()
        .expect("GET /?path=sub")
        .into_string()
        .expect("sub body");
    assert!(sub_html.contains("nested.bin"));

    // 3. Download file
    let downloaded = agent
        .get(&format!("{base_url}/download?path=hello.txt"))
        .set("Authorization", &auth_header)
        .call()
        .expect("GET /download")
        .into_string()
        .expect("download body");
    assert_eq!(downloaded, "Hello from RS Manager Wi-Fi!");

    // 4. Download nested binary file
    let mut nested_bytes = Vec::new();
    agent
        .get(&format!("{base_url}/download?path=sub/nested.bin"))
        .set("Authorization", &auth_header)
        .call()
        .expect("GET nested")
        .into_reader()
        .read_to_end(&mut nested_bytes)
        .expect("read nested");
    assert_eq!(nested_bytes, b"\x00\x01\x02RS");

    // 5. Path traversal attempt must be rejected with 403
    let traversal_err = agent
        .get(&format!("{base_url}/download?path=../../etc/passwd"))
        .set("Authorization", &auth_header)
        .call()
        .unwrap_err();
    match traversal_err {
        ureq::Error::Status(code, _) => assert_eq!(code, 403),
        other => panic!("expected HTTP 403 for traversal, got {other:?}"),
    }

    // 6. Raw POST upload (authenticated + CSRF header)
    let raw_resp = agent
        .post(&format!("{base_url}/upload?path=sub&filename=raw_upload.txt"))
        .set("Authorization", &auth_header)
        .set("X-RS-Wifi-Csrf", &csrf_token)
        .set("Content-Type", "application/octet-stream")
        .send_bytes(b"raw uploaded payload")
        .expect("POST raw upload");
    assert_eq!(raw_resp.status(), 201);
    assert_eq!(
        fs::read(shared.path().join("sub").join("raw_upload.txt")).expect("read raw upload"),
        b"raw uploaded payload"
    );

    // 7. Multipart POST upload (authenticated + _csrf hidden field, no auto-redirect)
    let boundary = "----RSManagerBoundary77";
    let multipart_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"_csrf\"\r\n\r\n{csrf_token}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"mp.txt\"\r\nContent-Type: text/plain\r\n\r\nmultipart hello\r\n--{boundary}--\r\n"
    );
    let mp_resp = agent
        .post(&format!("{base_url}/upload?path="))
        .set("Authorization", &auth_header)
        .set(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        )
        .send_bytes(multipart_body.as_bytes())
        .expect("POST multipart upload");
    assert_eq!(mp_resp.status(), 303);
    assert_eq!(mp_resp.header("Location"), Some("/"));
    assert_eq!(
        fs::read(shared.path().join("mp.txt")).expect("read multipart upload"),
        b"multipart hello"
    );

    // 8. Stop Wi-Fi share cleanly
    let stopped = net_shell::stop_wifi_share().expect("stop wifi share");
    assert!(!stopped.running);
    assert!(stopped.port.is_none());
    assert!(stopped.urls.is_empty());
    assert!(stopped.auth_token.is_none());
    assert!(stopped.auth_username.is_none());

    let after_stop = net_shell::wifi_share_status().expect("status after stop");
    assert!(!after_stop.running);
    assert!(after_stop.auth_token.is_none());
    assert!(after_stop.auth_username.is_none());
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[test]
fn test_webdav_propfind_get_put_against_mock_server() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _data_dir = ScopedDataDir::new();

    let expected_auth = format!("Basic {}", BASE64_STANDARD.encode("alice:secret"));
    let uploaded_store: Arc<Mutex<HashMap<String, Vec<u8>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let uploaded_store_srv = Arc::clone(&uploaded_store);

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock webdav");
    let port = listener.local_addr().unwrap().port();

    // Serve 3 requests: PROPFIND, GET, PUT
    let server_thread = thread::spawn(move || {
        for _ in 0..3 {
            let (mut stream, _) = listener.accept().expect("accept webdav");
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_line = String::new();
            reader.read_line(&mut req_line).unwrap();
            let parts: Vec<&str> = req_line.split_whitespace().collect();
            let method = parts[0].to_string();
            let target = parts[1].to_string();

            let mut content_length = 0usize;
            let mut auth_header = None;
            let mut depth_header = None;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    if k.eq_ignore_ascii_case("content-length") {
                        content_length = v.trim().parse().unwrap_or(0);
                    } else if k.eq_ignore_ascii_case("authorization") {
                        auth_header = Some(v.trim().to_string());
                    } else if k.eq_ignore_ascii_case("depth") {
                        depth_header = Some(v.trim().to_string());
                    }
                }
            }

            let mut body = vec![0u8; content_length];
            if content_length > 0 {
                reader.read_exact(&mut body).unwrap();
            }

            assert_eq!(auth_header.as_deref(), Some(expected_auth.as_str()));

            match method.as_str() {
                "PROPFIND" => {
                    assert_eq!(depth_header.as_deref(), Some("1"));
                    assert_eq!(target, "/dav/");
                    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/docs/</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/notes.txt</D:href>
    <D:propstat><D:prop>
      <D:resourcetype/>
      <D:getcontentlength>18</D:getcontentlength>
      <D:getlastmodified>Wed, 21 Oct 2015 07:28:00 GMT</D:getlastmodified>
    </D:prop></D:propstat>
  </D:response>
</D:multistatus>"#;
                    let resp = format!(
                        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                        xml.len()
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                }
                "GET" => {
                    assert_eq!(target, "/dav/notes.txt");
                    let payload = b"webdav file body!!";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                    stream.write_all(payload).unwrap();
                }
                "PUT" => {
                    uploaded_store_srv
                        .lock()
                        .unwrap()
                        .insert(target.clone(), body);
                    stream
                        .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                }
                other => panic!("unexpected WebDAV method {other}"),
            }
            stream.flush().unwrap();
        }
    });

    let conn = net_shell::save_net_connection(NetConnectionConfig {
        id: "dav-test".to_string(),
        label: "Mock WebDAV".to_string(),
        protocol: "webdav".to_string(),
        host: "127.0.0.1".to_string(),
        port,
        username: Some("alice".to_string()),
        password: Some("secret".to_string()),
        base_path: "/dav".to_string(),
        has_password: false,
    })
    .expect("save webdav conn");

    // 1. PROPFIND listing
    let listing = net_shell::net_list_dir(&conn.id, "/").expect("webdav list");
    assert_eq!(listing.current_path, "net://dav-test/");
    assert_eq!(listing.parent_path, None);
    assert_eq!(listing.entries.len(), 2);

    assert_eq!(listing.entries[0].name, "docs");
    assert!(listing.entries[0].is_dir);
    assert_eq!(listing.entries[0].path, "net://dav-test/docs");

    assert_eq!(listing.entries[1].name, "notes.txt");
    assert!(!listing.entries[1].is_dir);
    assert_eq!(listing.entries[1].size, 18);
    assert_eq!(listing.entries[1].extension.as_deref(), Some("txt"));
    assert_eq!(listing.entries[1].modified_unix, 1_445_412_480);
    assert_eq!(listing.entries[1].path, "net://dav-test/notes.txt");

    // 2. GET download using net:// URI returned by net_list_dir
    let local_dir = TempDir::new().expect("local temp dir");
    let dl_stats = net_shell::net_download_to_local(
        &conn.id,
        &listing.entries[1].path,
        local_dir.path().to_str().unwrap(),
    )
    .expect("webdav download");
    assert_eq!(dl_stats.processed_files, 1);
    assert_eq!(dl_stats.total_bytes, 18);
    assert_eq!(
        fs::read_to_string(local_dir.path().join("notes.txt")).unwrap(),
        "webdav file body!!"
    );

    // 3. PUT upload
    let src_file = local_dir.path().join("upload_me.dat");
    fs::write(&src_file, b"binary\x00upload\xffdata").unwrap();
    let up_stats = net_shell::net_upload_from_local(
        &conn.id,
        src_file.to_str().unwrap(),
        "net://dav-test/",
    )
    .expect("webdav upload");
    assert_eq!(up_stats.processed_files, 1);
    assert_eq!(up_stats.total_bytes, 18);

    server_thread.join().expect("mock webdav thread");
    let stored = uploaded_store.lock().unwrap();
    assert_eq!(
        stored.get("/dav/upload_me.dat").map(Vec::as_slice),
        Some(&b"binary\x00upload\xffdata"[..])
    );
}

#[test]
fn test_ftp_list_download_upload_against_mock_server() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _data_dir = ScopedDataDir::new();

    let uploaded_bytes: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let uploaded_bytes_srv = Arc::clone(&uploaded_bytes);

    let ctrl_listener = TcpListener::bind("127.0.0.1:0").expect("bind mock ftp");
    let ctrl_port = ctrl_listener.local_addr().unwrap().port();

    let ftp_thread = thread::spawn(move || {
        // 3 sessions: LIST, RETR, STOR
        for _ in 0..3 {
            let (mut ctrl, _) = ctrl_listener.accept().expect("accept ftp ctrl");
            let mut reader = BufReader::new(ctrl.try_clone().unwrap());
            ctrl.write_all(b"220 Mock RS FTP Ready\r\n").unwrap();
            let mut data_listener: Option<TcpListener> = None;

            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                let cmd = line.trim();
                let upper = cmd.to_ascii_uppercase();
                if upper.starts_with("USER ") {
                    ctrl.write_all(b"331 Password required\r\n").unwrap();
                } else if upper.starts_with("PASS ") {
                    ctrl.write_all(b"230 Logged in\r\n").unwrap();
                } else if upper.starts_with("TYPE ") {
                    ctrl.write_all(b"200 Type set\r\n").unwrap();
                } else if upper == "PASV" {
                    let dl = TcpListener::bind("127.0.0.1:0").unwrap();
                    let p = dl.local_addr().unwrap().port();
                    let p1 = p / 256;
                    let p2 = p % 256;
                    data_listener = Some(dl);
                    let resp = format!("227 Entering Passive Mode (127,0,0,1,{p1},{p2})\r\n");
                    ctrl.write_all(resp.as_bytes()).unwrap();
                } else if upper.starts_with("LIST") {
                    ctrl.write_all(b"150 Opening ASCII mode data connection\r\n")
                        .unwrap();
                    let (mut data, _) = data_listener.take().unwrap().accept().unwrap();
                    data.write_all(
                        b"drwxr-xr-x 2 user group 4096 Jan 01 12:00 photos\r\n-rw-r--r-- 1 user group 12 Jan 01 12:00 readme.md\r\n",
                    )
                    .unwrap();
                    drop(data);
                    ctrl.write_all(b"226 Transfer complete\r\n").unwrap();
                } else if upper.starts_with("RETR ") {
                    ctrl.write_all(b"150 Opening binary data connection\r\n")
                        .unwrap();
                    let (mut data, _) = data_listener.take().unwrap().accept().unwrap();
                    data.write_all(b"hello ftp!!!").unwrap();
                    drop(data);
                    ctrl.write_all(b"226 Transfer complete\r\n").unwrap();
                } else if upper.starts_with("STOR ") {
                    ctrl.write_all(b"150 Ready to receive file\r\n").unwrap();
                    let (mut data, _) = data_listener.take().unwrap().accept().unwrap();
                    let mut buf = Vec::new();
                    data.read_to_end(&mut buf).unwrap();
                    *uploaded_bytes_srv.lock().unwrap() = buf;
                    drop(data);
                    ctrl.write_all(b"226 Transfer complete\r\n").unwrap();
                } else if upper == "QUIT" {
                    ctrl.write_all(b"221 Bye\r\n").unwrap();
                    break;
                } else {
                    ctrl.write_all(b"502 Command not implemented\r\n").unwrap();
                }
            }
        }
    });

    let conn = net_shell::save_net_connection(NetConnectionConfig {
        id: "ftp-test".to_string(),
        label: "Mock FTP".to_string(),
        protocol: "ftp".to_string(),
        host: "127.0.0.1".to_string(),
        port: ctrl_port,
        username: Some("bob".to_string()),
        password: Some("pw".to_string()),
        base_path: String::new(),
        has_password: false,
    })
    .expect("save ftp conn");

    // 1. LIST
    let listing = net_shell::net_list_dir(&conn.id, "/").expect("ftp list");
    assert_eq!(listing.entries.len(), 2);
    assert_eq!(listing.entries[0].name, "photos");
    assert!(listing.entries[0].is_dir);
    assert_eq!(listing.entries[0].path, "net://ftp-test/photos");
    assert_eq!(listing.entries[1].name, "readme.md");
    assert_eq!(listing.entries[1].size, 12);
    assert_eq!(listing.entries[1].extension.as_deref(), Some("md"));

    // 2. RETR
    let local_dir = TempDir::new().unwrap();
    let dl = net_shell::net_download_to_local(
        &conn.id,
        "/readme.md",
        local_dir.path().to_str().unwrap(),
    )
    .expect("ftp download");
    assert_eq!(dl.total_bytes, 12);
    assert_eq!(
        fs::read_to_string(local_dir.path().join("readme.md")).unwrap(),
        "hello ftp!!!"
    );

    // 3. STOR
    let up_src = local_dir.path().join("sent.txt");
    fs::write(&up_src, b"ftp upload bytes").unwrap();
    let up = net_shell::net_upload_from_local(&conn.id, up_src.to_str().unwrap(), "/")
        .expect("ftp upload");
    assert_eq!(up.processed_files, 1);
    assert_eq!(up.total_bytes, 16);

    ftp_thread.join().expect("mock ftp thread");
    assert_eq!(*uploaded_bytes.lock().unwrap(), b"ftp upload bytes");
}

#[test]
fn test_sftp_returns_informative_unsupported() {
    let _guard = env_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _data_dir = ScopedDataDir::new();

    let conn = net_shell::save_net_connection(NetConnectionConfig {
        id: "sftp-1".to_string(),
        label: "SSH Box".to_string(),
        protocol: "sftp".to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: Some("root".to_string()),
        password: None,
        base_path: String::new(),
        has_password: false,
    })
    .expect("save sftp");

    let err = net_shell::net_list_dir(&conn.id, "/").unwrap_err();
    match err {
        CoreError::Unsupported(msg) => assert!(msg.contains("SFTP")),
        other => panic!("expected Unsupported, got {other:?}"),
    }
}

#[test]
fn test_run_shell_command_basic_and_errors() {
    let tmp = TempDir::new().expect("temp cwd");
    let tmp_str = tmp.path().to_str().unwrap();

    let res = net_shell::run_shell_command("echo hello_rs", Some(tmp_str), false)
        .expect("run echo");
    assert_eq!(res.exit_code, 0);
    assert_eq!(res.stdout.trim(), "hello_rs");
    assert!(res.stderr.is_empty());
    assert!(!res.used_root);
    assert_eq!(res.command, "echo hello_rs");
    assert_eq!(res.cwd, tmp_str);

    let pwd_res = net_shell::run_shell_command("pwd", Some(tmp_str), false).expect("run pwd");
    assert_eq!(pwd_res.exit_code, 0);
    assert_eq!(
        fs::canonicalize(pwd_res.stdout.trim()).unwrap(),
        fs::canonicalize(tmp.path()).unwrap()
    );

    let err_res = net_shell::run_shell_command("echo boom >&2; exit 7", None, false)
        .expect("run failing command");
    assert_eq!(err_res.exit_code, 7);
    assert_eq!(err_res.stderr.trim(), "boom");
    assert!(!err_res.used_root);

    let empty_err = net_shell::run_shell_command("   ", None, false).unwrap_err();
    assert!(matches!(empty_err, CoreError::InvalidInput(_)));
}
