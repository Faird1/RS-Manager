# Architecture

This document describes the repository layout, crate boundaries, virtual filesystem (VFS) routing, pure-Rust build invariants, and Android WebView bridge used by **RS Manager** (`dev.rsmanager.app`).

---

## Workspace & Directory Layout

```text
RS-Manager/
├── Cargo.toml                      # Workspace members: crates/rs-core, crates/rs-preview (excludes crates/rs-tauri)
├── SECURITY.md                     # Security policy, threat model, and release verification guide
├── crates/
│   ├── rs-core/                    # Pure-Rust core library (`rs_core`, `#![forbid(unsafe_code)]`)
│   │   └── src/
│   │       ├── lib.rs              # Re-exports apk, editors, error, models, security, vfs
│   │       ├── security.rs         # Private data dir (0700), atomic O_EXCL (0600), OsRng tokens, constant-time eq, read limits
│   │       ├── models.rs           # Shared serde request/response DTOs
│   │       ├── error.rs            # CoreError and wire ApiError mapping
│   │       ├── vfs/                # LocalFs, archive VFS, storage analyzer, search, diff, batch rename
│   │       ├── apk/                # AXML, ARSC, DEX/Smali, zipalign, v1/v2 signer, keystore manager
│   │       └── editors/            # Multi-encoding text, HEX, SQLite3, media preview, WebDAV/FTP, Wi-Fi HTTP, shell, dev toolbox
│   ├── rs-preview/                 # Axum 0.8 loopback HTTP server exposing POST /api/<cmd> and serving ui/dist
│   └── rs-tauri/                   # Tauri v2 host (`rs_tauri_lib`) for Android and desktop
│       ├── Cargo.toml, Cargo.lock  # Reproducible lockfile; size-optimized release profile (opt-level = "z", lto, strip)
│       ├── tauri.conf.json         # App ID dev.rsmanager.app, strict CSP, withGlobalTauri: false, freezePrototype: true
│       └── src/lib.rs              # #[tauri::command(rename_all = "snake_case")], on_navigation allowlist, set_app_data_dir
├── ui/                             # Material Design 3 frontend (`rs-manager-ui`)
│   └── src/
│       ├── api.ts                  # Dual-transport RPC client (Tauri invoke / authenticated HTTP /api with preview token)
│       ├── androidBridge.ts        # Validated wrapper for window.AndroidBridge (@JavascriptInterface)
│       ├── theme/md3DynamicTheme.ts# Material You dynamic token generation + Blend.harmonize semantic icon colors
│       ├── styles/                 # Offline Google Sans / Google Sans Flex / JetBrains Mono + MD3 tokens & components
│       ├── components/             # Dual-pane workspace, panes, drawers, context sheets, filesystem modals (+ static .css)
│       ├── apk/                    # APK Inspector, AXML, ARSC, DEX/Smali, Keystore manager modals (+ static .css)
│       └── tools/                  # Code editor, HEX editor, SQLite viewer, media viewer, network, Wi-Fi share, terminal (+ static .css)
├── scripts/
│   ├── init-android.sh             # Idempotent Tauri Android project initialization & native security patches
│   └── visual_audit.py             # Playwright mobile/desktop layout & geometry verification script
├── tests/security_e2e/             # Pure-stdlib Python 4-tier E2E security regression test suite
└── .github/workflows/
    └── android-apk.yml             # SHA-pinned CI pipeline for arm64-v8a Release APK signing & SHA256SUMS.txt publishing
```

### Why `crates/rs-tauri` Is Excluded from the Root Workspace

Root `Cargo.toml` sets `exclude = ["crates/rs-tauri"]` while keeping `crates/rs-core` and `crates/rs-preview` as workspace members. This allows headless CI environments and developer machines without desktop GTK/WebKit2GTK system packages (`webkit2gtk-4.1`, `gtk+-3.0`) to build and execute `cargo test --workspace`, `cargo clippy --workspace --all-targets`, and `cargo run -p rs-preview` with zero native GUI dependencies. `crates/rs-tauri/Cargo.lock` is committed separately to lock Android/desktop dependency resolution.

---

## Pure-Rust Dependency & Memory Safety Invariants

`crates/rs-core/src/lib.rs` enforces `#![forbid(unsafe_code)]`, and both `Cargo.lock` and `crates/rs-tauri/Cargo.lock` must not pull external C/C++ `*-sys` bindings (`openssl-sys`, `aws-lc-sys`, `libsqlite3-sys`, `bzip2-sys`, `zstd-sys`, `lzma-sys`, or `libssh2-sys`).

Key core dependencies in `crates/rs-core/Cargo.toml`:
- **Archives & Compression**: `zip` (`9`, `default-features = false, features = ["deflate"]`), `flate2`, `tar`, `lzma-rs`, `sevenz-rust2` (`0.28`, pure-Rust; legacy unmaintained 7z crate is no longer used)
- **Cryptography & Signing**: `rsa` (`0.9.10`), `pkcs8`, `x509-cert`, `der` (including `zeroize`), `signature`, `sha1`, `sha2`, `md-5`, `crc32fast`, `rand`
- **Text, Diff & Search**: `encoding_rs`, `similar`, `regex`, `base64`
- **Networking**: `ureq` (WebDAV, backed by `rustls`/`ring`), `suppaftp` (`13`, `default-features = false`), standard-library TCP server (authenticated Wi-Fi Share)
- **Database Inspection**: custom pure-Rust SQLite3 B-tree page parser in `crates/rs-core/src/editors/media_hex_db.rs`

Note: `ureq` uses `rustls` with `ring` (which compiles bundled cryptographic primitives via `cc` rather than linking external system `*-sys` libraries). Avoiding external system `*-sys` crates keeps Android NDK cross-compilation (`aarch64-linux-android`) reproducible without OpenSSL or CMake cross-build toolchains.

---

## Unified Virtual Filesystem (VFS) Routing

`crates/rs-core/src/vfs/mod.rs` routes operations across three address namespaces using a single path string convention:

| Namespace | Syntax | Backing Implementation |
| :--- | :--- | :--- |
| **Local Filesystem** | `/storage/emulated/0/...` or `/home/...` | `LocalFs` (`vfs/local_fs.rs`) |
| **Archive VFS** | `<archive_path>!/<inner_path>` (e.g., `/tmp/app.apk!/res/layout`) | `vfs/archive.rs` (`ZIP`, `APK`, `XAPK`, `APKS`, `JAR`, `TAR`, `TAR.GZ`, `TAR.XZ`, `7z`) |
| **Network VFS** | `net://<connection_id>/<remote_path>` | `editors/net_shell.rs` (WebDAV / FTP) |

### Cross-Namespace Transfer Rules

- **Local → Local**: handled directly by `LocalFs` with control-character filename rejection, regular-file guards, and atomic `O_EXCL` temp+rename writes.
- **Archive → Local**: extracts selected archive entries under bounded `ExtractBudget` limits (`100,000` entries, `2 GiB` total, `512 MiB` per entry, ratio bomb guard), rejecting ZIP Unix symlinks and using symlink-safe `O_EXCL` writes.
- **Local → Archive**: injects local files/directories (skipping symlinks and capping walk depth at `128`) into writable ZIP-family archives (`.zip`, `.apk`, `.apks`, `.xapk`, `.jar`) via atomic temporary-file rebuild while preserving existing entry compression methods (`Stored` vs. `Deflated`).
- **Network ↔ Local**: downloads from or uploads to the connection identified by `<connection_id>` with disabled WebDAV redirects (`redirects(0)`), FTP CRLF rejection, timeouts, and `256 MiB` streaming caps.
- **Virtual → Virtual**: rejected with `CoreError::Unsupported` (extract to local storage first to avoid unbounded in-memory staging).

---

## Command & Transport Layer

Both `crates/rs-tauri/src/lib.rs` and `crates/rs-preview/src/main.rs` expose the same 67-command `snake_case` surface backed by `rs-core`:

- **Tauri Host (`rs-tauri`)**: binds commands via `#[tauri::command(rename_all = "snake_case")]`, executes blocking I/O on `tauri::async_runtime::spawn_blocking`, initializes a `0700` app-data directory via `rs_core::set_app_data_dir(...)` (avoiding `std::env::set_var` races), enforces strict CSP (`style-src-elem 'self'`, `script-src 'self'`, `frame-src 'none'`), disables `withGlobalTauri`, enables `freezePrototype: true`, and restricts WebView navigation via `on_navigation` to `tauri://localhost` and `http(s)://tauri.localhost` (plus debug `localhost:5173` only in debug builds).
- **Preview Server (`rs-preview`)**: mounts all 67 commands at `POST /api/<command>` using Axum 0.8 and serves `ui/dist/` strictly on loopback **`127.0.0.1:${PORT:-3000}`** by default (non-loopback refused without explicit `RS_PREVIEW_ALLOW_REMOTE=1` and `RS_PREVIEW_TOKEN`, with shell/privilege commands additionally gated by `RS_PREVIEW_ENABLE_SHELL=1`). Injects a per-boot 32-byte CSPRNG token into `index.html` (`<meta name="rs-preview-token">`), verifies `X-RS-Preview-Token`, `Host`, `Origin`/`Sec-Fetch-Site`, and `Content-Type: application/json`, removes permissive CORS, and emits strict security headers + CSP with bounded concurrency and timeouts.
- **Error Contract**: `CoreError` converts to structured `ApiError { code, message }` (mapped to HTTP status codes in `rs-preview` and serialized Tauri command errors in `rs-tauri`).

---

## Frontend & Android Native Bridge

### Material Design 3, Static CSS & Typography

- **Typography**: `ui/src/styles/fonts.css` defines a composite `@font-face` family (`"RS Sans"`) split by `unicode-range` so Latin characters render in **Google Sans Flex**, Cyrillic characters render in **Google Sans**, and code/hex/paths render in **JetBrains Mono**. All font files are bundled locally as `.woff2` assets so the APK works completely offline.
- **CSP-Compatible Styling & Bundle Hygiene**: All component stylesheets are imported as static `.css` files compiled into `ui/dist/assets/index-*.css` (zero runtime `<style>` tag injection, enabling `style-src-elem 'self'`), and interactive browser DevTools (`eruda`) are excluded from production builds.
- **Dynamic Color**: `ui/src/theme/md3DynamicTheme.ts` uses `@material/material-color-utilities` to generate tonal MD3 color tokens from either the Android 12+ system Material You wallpaper seed or a selected preset seed, and applies `Blend.harmonize(...)` to file-type semantic colors so icons remain visually cohesive across light and dark themes.

### Android WebView Bridge (`window.AndroidBridge`)

When running inside the Android APK, `MainActivity.kt` (patched by `scripts/init-android.sh`) attaches a `@JavascriptInterface` object named `AndroidBridge` to the WebView and is wrapped by `ui/src/androidBridge.ts`:

- **Origin & WebView Hardening**: `onWebViewCreate` disables `allowFileAccess`, `allowContentAccess`, file-URL cross-origin access, geolocation, multi-window popups, and mixed content, and enables API 26+ Safe Browsing; `onDestroy` removes the JS interface. Every `@JavascriptInterface` method calls `isTrustedBridgeOrigin()` on the UI thread, permitting strictly `http(s)://tauri.localhost` (and `localhost`/`127.0.0.1` only in debuggable builds).
- **System Insets & Bars**: `MainActivity.kt` applies `WindowInsetsCompat` padding (`systemBars | displayCutout | ime`) once to `android.R.id.content` and returns `WindowInsetsCompat.CONSUMED`, preventing duplicate CSS `env(safe-area-inset-top)` padding. `setSystemBarStyle(topBgHex, navBgHex, isLight)` keeps status/navigation bar colors and icon contrast synchronized with the active MD3 theme.
- **Material You Extraction**: `getSystemMaterialYouColors()` reads `android.R.color.system_accent1_*` and `system_neutral1_*` on Android 12+ (API 31+).
- **Scoped Native Intents & Packages**: `installApk`, `openWithSystem`, `shareFiles` (backed by a restricted `FileProvider` + `resolveSafeShareableFile()` blocking `applicationInfo.dataDir` and `/proc`/`/sys`/`/dev`, with bounded `512 MiB` staging into `cacheDir/shared/`), and `listInstalledAppsNative` (backed by `PackageManager`).
- **Shizuku IPC**: `getShizukuStatus`, `requestShizukuPermission`, and `execShizukuCommand` interface with `rikka.shizuku.Shizuku` (API `13.1.5`) using direct `Array<String>` invocation for `pm install` (without `sh -c`), 30-second timeouts, `1 MiB` output caps, and `destroyForcibly()` cleanup.

For full threat modeling and security boundaries, see [SECURITY.md](../SECURITY.md).
