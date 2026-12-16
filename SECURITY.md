# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch of [`Faird1/RS-Manager`](https://github.com/Faird1/RS-Manager) and published to the rolling [`latest-apk`](https://github.com/Faird1/RS-Manager/releases/tag/latest-apk) release.

| Branch / Release | Security Updates |
| :--- | :--- |
| `main` (`0.1.x` / `latest-apk`) | Supported |
| Older commits / forks | Not supported |

---

## Reporting a Vulnerability

Please **do not** disclose unpatched security vulnerabilities in public GitHub issues, discussions, or pull requests.

Report vulnerabilities privately through GitHub Security Advisories:

- **Private disclosure URL:** <https://github.com/Faird1/RS-Manager/security/advisories/new>

When submitting a report, please include:

1. Affected component and file paths (e.g., `rs-core`, `rs-preview`, `rs-tauri`, `ui`, `scripts/init-android.sh`, or CI workflow).
2. Exact commit SHA or release APK SHA-256.
3. Step-by-step reproduction instructions or a minimal proof of concept.
4. Expected security impact and any suggested remediation.

Maintainers aim to acknowledge private reports within 72 hours and coordinate a fix and disclosure timeline with the reporter before public release.

---

## Security Architecture & Threat Model

RS Manager is a local file manager and Android APK engineering utility with optional privileged access (`Shizuku` and `Root`). Because file management, archive inspection, local preview servers, and APK tooling operate on untrusted input files and host OS primitives, security controls are enforced across all layers.

### 1. Local HTTP Preview Server (`crates/rs-preview`)

`rs-preview` exposes the full 67-command backend API (`POST /api/<cmd>`) for local desktop browser development and automated layout verification.

- **Loopback-only by default:** Binds strictly to `127.0.0.1:${PORT:-3000}`. Non-loopback binding (such as `0.0.0.0`) is refused unless **both** `RS_PREVIEW_ALLOW_REMOTE=1` and a non-empty `RS_PREVIEW_TOKEN` are explicitly configured.
- **Per-boot authentication token:** Generates a 32-byte CSPRNG hex token via `OsRng` on startup (or uses `RS_PREVIEW_TOKEN`). When serving `index.html` (with `Cache-Control: no-store`), `rs-preview` injects `<meta name="rs-preview-token" content="<token>">`, which `ui/src/api.ts` sends in the `X-RS-Preview-Token` header on every `/api/<cmd>` request (verified in constant time).
- **DNS-rebinding & CSRF defenses:** Enforces a strict `Host` header allowlist (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, or the configured bind host), rejects `Sec-Fetch-Site: cross-site` and disallowed `Origin` headers (`403`), requires `Content-Type: application/json` on every `/api/*` route (`415` otherwise), and never enables permissive CORS.
- **Remote shell/privilege gate:** When remote binding is explicitly enabled (`RS_PREVIEW_ALLOW_REMOTE=1`), `run_shell_command`, `set_root_mode`, and `set_privilege_mode` return `403` unless `RS_PREVIEW_ENABLE_SHELL=1` is also set.
- **Security headers & resource bounds:** Emits `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` on `/api/*` and `index.html`, and a strict `Content-Security-Policy`, alongside bounded blocking-task concurrency, request timeouts, and body size caps.

### 2. Wi-Fi HTTP File Share Server (`crates/rs-core`)

The built-in Wi-Fi Share server allows transferring files over a local area network while explicitly started by the user.

- **Cleartext LAN threat model:** Wi-Fi Share serves plain HTTP without TLS. Only enable it on trusted local networks, never expose it to public Wi-Fi or the internet, and stop it immediately when finished.
- **Per-session authentication:** Starting Wi-Fi Share generates a fresh per-session CSPRNG PIN/token (`auth_username: "rsmanager"`, 24-hex `OsRng` token). Every request is authenticated before route dispatch or body reading via HTTP Basic Auth or `X-RS-Wifi-Token` using constant-time comparison (`401 Unauthorized` on failure).
- **CSRF & upload safety:** `POST /upload` enforces `Sec-Fetch-Site` (`same-origin` or `none`), `Origin` vs. `Host` matching, and a per-session 32-hex CSRF token (`X-RS-Wifi-Csrf` header or multipart `_csrf` / `csrf_token` field). Uploads stream in `64 KiB` buffers into `O_EXCL` `0600` sibling staging files (`.rs-wifi-tmp-*.part`) and commit without overwriting via `hard_link` (with `O_EXCL` `create_new(true)` fallback for Android FUSE/vfat filesystems): symlinks are rejected (`403`) and existing files/directories are never overwritten (`409 Conflict`).
- **Header/filename injection & DoS limits:** Rejects control characters (`\r`, `\n`, `\0`), traversal segments, and header-splitting payloads in upload filenames and `Content-Disposition`; enforces strict RFC 9112/9110 framing (rejecting `Transfer-Encoding` + `Content-Length` ambiguity, duplicate framing headers, and malformed chunk sizes); caps concurrent connections (`24`), header count (`64`), header sizes (`8 KiB` line / `32 KiB` total), header/request deadlines (`15s` / `60s`), and regular-file checks on `GET /download` (preventing FIFO exhaustion). All responses include strict security headers and CSP.

### 3. Credentials, Signing Keystores & Private Storage

- **Private data directory & atomic `0600` writes (`crates/rs-core/src/security.rs`):** Resolves private storage via `RS_MANAGER_DATA_DIR`, in-process `set_app_data_dir(...)`, or `$HOME/.config/rs-manager` — never falling back to world-writable `/tmp` paths (fails closed if unavailable). Sensitive directories (`data_dir`, `keystores/`, `keystores/<id>/`) are restricted to `0700`, and `connections.json`, `keystores/<id>/{key.pem,cert.pem,meta.json}`, and `bookmarks.json` are written atomically via `O_EXCL` `0600` sibling temp files and `rename`, eliminating `0644`-to-`0600` TOCTOU races.
- **Credential redaction & memory hygiene:** `list_net_connections` and `save_net_connection` always return `password: None` paired with `has_password: bool`. Updating an existing connection with `password: None` preserves the stored password; `Some("")` explicitly clears it. PEM private keys and credential JSON strings are cleared in memory using `zeroize` (`der::zeroize`), and frontend PEM inputs disable `spellCheck`/`autoComplete` and clear component state on close or unmount.
- **Keystore validation & built-in key:** Imported and stored RSA signing keys must be at least 2048 bits and match the SubjectPublicKeyInfo (SPKI) of their X.509 certificate. The built-in test signer (`builtin-rs-manager`) is generated ephemerally per process using `OsRng` (RSA-2048) rather than using any static hardcoded key.
- **WebDAV & FTP client hardening:** WebDAV disables HTTP redirects (`ureq` `redirects(0)`) and rejects non-`2xx` responses to mitigate SSRF/protocol downgrade, caps `PROPFIND` responses (`10 MiB`), and filters traversal/control characters. FTP uses `suppaftp 13.1.0` (fixing `RUSTSEC-2026-0271`) with pre-trim control-character/CRLF rejection across all command inputs, explicit connect (`10s`) and read/write (`30s`) timeouts, PASV NAT workaround, and `256 MiB` streaming download caps into atomic `O_EXCL` temp files.
- **Note on `rsa 0.9.10` (`RUSTSEC-2023-0071`):** `crates/rs-core` pins `rsa 0.9.10` (the latest pure-Rust release compatible with `x509-cert 0.2`, `pkcs8 0.10`, and `rand 0.8`). `RUSTSEC-2023-0071` (Marvin Attack) is a timing side-channel affecting PKCS#1 v1.5 *decryption* when exposed to an interactive decryption oracle. RS Manager uses `rsa` strictly for local offline APK signing and self-signed certificate generation and never operates a network RSA decryption oracle. Migration to `rsa 0.10` is tracked for upstream `x509-cert`/`pkcs8`/`spki`/`signature`/`rand_core` alignment.

### 4. Shell Execution, Privilege Modes & Binary/Archive Parsers

- **Privilege enforcement & bounded shell execution:** RS Manager starts in `normal` privilege mode. Elevated execution (`Shizuku` or `Root`) is opt-in. `run_shell_command(..., use_root = true)` and `run_root_helper` require `PRIVILEGE_MODE == "root"` before invoking `su -c`, reject NUL bytes, prefer canonical absolute paths (`/system/bin/sh`, `/bin/sh`, `/system/bin/su`, `/system/xbin/su`, `/sbin/su`, `/usr/bin/su`, `/bin/su`, `/system/bin/pm`), enforce a 30-second timeout across both child exit and pipe readers, and cap captured stdout/stderr at `2 MiB` per stream.
- **Compile-time memory safety:** `crates/rs-core/src/lib.rs` enforces `#![forbid(unsafe_code)]`, guaranteeing zero `unsafe` blocks across the core library.
- **Archive & binary parser hardening:**
  - **Archives (`zip 9.9.0`, `sevenz-rust2 0.28.0`, `tar`, `flate2`, `lzma-rs`):** Enforces `ExtractBudget` limits (`100,000` entries, `2 GiB` total output, `512 MiB` per entry, `>100x` compression-ratio guard above `10 MiB`), `128 MiB` 7z decoder and XZ decompression memory limits, explicit rejection of ZIP Unix symlink entries, symlink-safe `O_EXCL` extraction, `MAX_WALK_DEPTH = 128`, and control-character filename rejection.
  - **AXML / ARSC / DEX / SQLite3 / HEX / VFS:** Validates header tables and bounds before allocation, limits XML recursion (`MAX_XML_DEPTH = 256`) and attribute size (`>= 20`), guards SQLite `0x0A` page offsets and caps payload extraction (`16 MiB`), enforces regular-file `is_file()` checks against FIFO/device blocking, uses checked integer arithmetic for 32-bit ARMv7 safety, and clamps caller-supplied scan/result/rename-width parameters. `inspect_apk` bounds `.RSA`/`.DSA`/`.EC` reads (`256 KiB`) and fallback DER scans (`64` attempts) and reports structural certificate metadata without claiming full cryptographic signature verification (use `apksigner verify` to cryptographically validate an APK).

### 5. Android & Tauri Application Hardening

- **Tauri v2 configuration (`crates/rs-tauri`):** Enforces a strict Content Security Policy (`default-src 'self'; script-src 'self'; style-src-elem 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'`, permitting dynamic React style attributes and Material You CSS custom properties via `style-src-attr 'unsafe-inline'`), disables `withGlobalTauri` (`false`), enables `freezePrototype: true`, restricts WebView navigation via `on_navigation` to `tauri://localhost` and `http(s)://tauri.localhost` (plus debug `localhost:5173` only in debug builds), and initializes the `0700` app-data directory via `rs_core::set_app_data_dir(...)`.
- **Frontend hardening (`ui/`):** Removes `eruda` DevTools from production builds, compiles all 20 component stylesheets into static CSS assets (zero runtime `<style>` tag injection), validates `WifiShareModal` URLs (`http:`/`https:` only, non-navigating under Tauri), enforces an anchored MIME allowlist and `16 MiB` decode cap in `MediaViewerModal`, bounds regex search/replace time and match counts in `CodeEditorModal`, and validates paths/hex colors/MIME strings in `androidBridge.ts`.
- **Android WebView & `@JavascriptInterface AndroidBridge` (`scripts/init-android.sh` → `MainActivity.kt`):**
  - Hardens `WebSettings` (`allowFileAccess = false`, `allowContentAccess = false`, `allowFileAccessFromFileURLs = false`, `allowUniversalAccessFromFileURLs = false`, `setGeolocationEnabled(false)`, `javaScriptCanOpenWindowsAutomatically = false`, `setSupportMultipleWindows(false)`, `MIXED_CONTENT_NEVER_ALLOW`, API 26+ `safeBrowsingEnabled = true`) and calls `removeJavascriptInterface("AndroidBridge")` in `onDestroy()`.
  - Enforces a UI-thread `isTrustedBridgeOrigin()` check at the entry of all 9 `@JavascriptInterface` methods, allowing strictly `http(s)://tauri.localhost` (and `localhost`/`127.0.0.1` strictly when `ApplicationInfo.FLAG_DEBUGGABLE != 0`).
- **Scoped `FileProvider` & internal storage isolation:** `res/xml/file_paths.xml` omits `<root-path>` and broad `<files-path>`, permitting only `external`, `external_files`, `external_cache`, and `<cache-path name="shared" path="shared/" />`. `resolveSafeShareableFile()` canonicalizes paths and blocks `applicationInfo.dataDir` (protecting `keystores/`, `connections.json`, `shared_prefs/`, `databases/`, and `app_webview/`), `/data/data/<pkg>`, `/data/user*/<pkg>`, `/proc`, `/sys`, and `/dev`. Out-of-root external files are staged with a `512 MiB` streaming cap into `cacheDir/shared/` (cleaned on startup).
- **Backup & data extraction exclusion:** Sets `android:allowBackup="false"`, `android:fullBackupContent="@xml/backup_rules"`, and `android:dataExtractionRules="@xml/data_extraction_rules"`, excluding all domains (`root`, `file`, `database`, `sharedpref`, `external`) from Android Auto Backup, `adb backup`, and Android 12+ device-to-device (D2D) transfer.
- **Network Security Config:** Configures `res/xml/network_security_config.xml` with `<base-config cleartextTrafficPermitted="false">` trusting system CAs only, plus `<domain-config cleartextTrafficPermitted="true">` strictly for `localhost`, `127.0.0.1`, and `tauri.localhost` (`includeSubdomains="false"`). Global `android:usesCleartextTraffic="true"` is not enabled in release builds; Rust native POSIX sockets used for user-initiated LAN WebDAV/FTP/Wi-Fi Share connections do not use Android's Java `NetworkSecurityPolicy`.
- **Scoped legacy storage permissions:** `READ_EXTERNAL_STORAGE` is scoped to `android:maxSdkVersion="32"` and `WRITE_EXTERNAL_STORAGE` to `android:maxSdkVersion="29"`.
- **Direct Shizuku execution:** `installApk` validates `.apk` extension and ZIP magic (`PK\x03\x04`) and invokes `arrayOf("pm", "install", "-r", canonicalPath)` directly without `sh -c` (with streamed stdin fallback without `cat`). All Shizuku processes enforce a 30-second timeout, `1 MiB` output cap, and `destroyForcibly()` cleanup.
- **Why `rikka.shizuku.ShizukuProvider` remains `android:exported="true"`:** Per the Shizuku API `13.1.5` specification, `ShizukuProvider` must be declared `android:exported="true"` (`android:multiprocess="false"`, `android:enabled="true"`) so the Shizuku service can deliver its Binder handle to RS Manager. Access is protected by `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"` (a `signature|privileged` permission), which third-party apps cannot hold.

### 6. Pure-Rust Supply Chain & Release Integrity

- **Pure-Rust dependency policy:** `Cargo.lock` and `crates/rs-tauri/Cargo.lock` must contain zero forbidden native C `*-sys` crates (`openssl-sys`, `aws-lc-sys`, `libsqlite3-sys`, `bzip2-sys`, `zstd-sys`, `lzma-sys`, `libssh2-sys`). Core dependencies are pinned to audited pure-Rust versions including `suppaftp 13.1.0`, `sevenz-rust2 0.28.0`, `zip 9.9.0` (`default-features = false, features = ["deflate"]`), and `rsa 0.9.10`. Note that `ureq` uses `rustls` backed by `ring` (which compiles bundled C/assembly cryptographic primitives via `cc` rather than linking external system `*-sys` libraries).
- **CI/CD hardening (`.github/workflows/android-apk.yml`):**
  - All GitHub Actions are pinned to immutable 40-character commit SHAs, with `persist-credentials: false` on every checkout and top-level `permissions: contents: read`.
  - Pull requests run in a separate read-only `verify-pr` job with zero access to signing secrets and zero release permissions; `build-and-release` publishes only on `main` / `master` non-PR runs with `GH_TOKEN` scoped strictly to the final publish step.
  - Enforces strict `npm ci`, exact pinned `@tauri-apps/cli@2.13.1`, `--locked` Cargo builds against `crates/rs-tauri/Cargo.lock`, workflow `concurrency`, and `timeout-minutes: 45`.
  - Prohibits hardcoded fallback keystore passwords and CLI argv password passing: fails closed if `ANDROID_KEYSTORE_BASE64` is set without `ANDROID_KEYSTORE_PASS`, generates a masked 256-bit `openssl rand -base64 32` password for ephemeral CI builds, stages signing files under `umask 077` + `mktemp -d` + `trap` cleanup, and passes credentials exclusively via environment variables (`-storepass:env` / `--ks-pass env:`).

---

## Verifying Downloaded Release APKs

Every release published to [`latest-apk`](https://github.com/Faird1/RS-Manager/releases/tag/latest-apk) includes both `rs-manager-v0.1.0-arm64.apk` and `SHA256SUMS.txt`, along with the APK SHA-256, signing certificate SHA-256 digest, and `Signing Mode` (`persistent` vs. `ephemeral-ci`) in the release notes.

1. **Verify the file checksum:**
   ```bash
   sha256sum -c SHA256SUMS.txt
   ```
2. **Verify the APK v1/v2 signature and signing certificate fingerprint:**
   ```bash
   apksigner verify --print-certs rs-manager-v0.1.0-arm64.apk
   ```
3. **Compare the certificate digest and signing mode:**
   - Confirm `Signer #1 certificate SHA-256 digest` matches the `Signing Certificate SHA-256` published in the GitHub Release notes and workflow run summary.
   - Check `Signing Mode`: `persistent` builds use the repository's configured release keystore (preserving Android in-place upgrade continuity); `ephemeral-ci` builds use a fresh per-run CI key (each build has a distinct certificate digest and cannot upgrade in place over a differently signed build).
