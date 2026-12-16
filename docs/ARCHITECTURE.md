# Architecture

This document describes the repository layout, crate boundaries, virtual filesystem (VFS) routing, pure-Rust build invariants, and Android WebView bridge used by **RS Manager** (`dev.rsmanager.app`).

---

## Workspace & Directory Layout

```text
RS-Manager/
├── Cargo.toml                      # Workspace members: crates/rs-core, crates/rs-preview (excludes crates/rs-tauri)
├── crates/
│   ├── rs-core/                    # Pure-Rust core library (`rs_core`)
│   │   └── src/
│   │       ├── lib.rs              # Re-exports apk, editors, error, models, vfs
│   │       ├── models.rs           # Shared serde request/response DTOs
│   │       ├── error.rs            # CoreError and wire ApiError mapping
│   │       ├── vfs/                # LocalFs, archive VFS, storage analyzer, search, diff, batch rename
│   │       ├── apk/                # AXML, ARSC, DEX/Smali, zipalign, v1/v2 signer, keystore manager
│   │       └── editors/            # Multi-encoding text, HEX, SQLite3, media preview, WebDAV/FTP, Wi-Fi HTTP, shell, dev toolbox
│   ├── rs-preview/                 # Axum 0.8 HTTP server exposing POST /api/<cmd> and serving ui/dist
│   └── rs-tauri/                   # Tauri v2 host (`rs_tauri_lib`) for Android and desktop
│       ├── Cargo.toml              # Release profile: opt-level = "z", lto = true, codegen-units = 1, strip = true, panic = "abort"
│       ├── tauri.conf.json         # App ID dev.rsmanager.app, frontendDist = ../../ui/dist
│       └── src/lib.rs              # #[tauri::command(rename_all = "snake_case")] bindings + RS_MANAGER_DATA_DIR setup
├── ui/                             # Material Design 3 frontend (`rs-manager-ui`)
│   └── src/
│       ├── api.ts                  # Dual-transport RPC client (Tauri invoke / HTTP /api)
│       ├── androidBridge.ts        # Typed wrapper for window.AndroidBridge (@JavascriptInterface)
│       ├── theme/md3DynamicTheme.ts# Material You dynamic token generation + Blend.harmonize semantic icon colors
│       ├── styles/                 # Offline Google Sans / Google Sans Flex / JetBrains Mono + MD3 tokens & components
│       ├── components/             # Dual-pane workspace, panes, drawers, context sheets, filesystem modals
│       ├── apk/                    # APK Inspector, AXML, ARSC, DEX/Smali, Keystore manager modals
│       └── tools/                  # Code editor, HEX editor, SQLite viewer, media viewer, network, Wi-Fi share, terminal
├── scripts/
│   ├── init-android.sh             # Idempotent Tauri Android project initialization & native patches
│   └── visual_audit.py             # Playwright mobile/desktop layout & geometry verification script
└── .github/workflows/
    └── android-apk.yml             # CI pipeline for arm64-v8a Release APK signing & GitHub Release publishing
```

### Why `crates/rs-tauri` Is Excluded from the Root Workspace

Root `Cargo.toml` sets `exclude = ["crates/rs-tauri"]` while keeping `crates/rs-core` and `crates/rs-preview` as workspace members. This allows headless CI environments and developer machines without desktop GTK/WebKit2GTK system packages (`webkit2gtk-4.1`, `gtk+-3.0`) to build and execute `cargo test --workspace`, `cargo clippy --workspace --all-targets`, and `cargo run -p rs-preview` with zero native GUI dependencies.

---

## Pure-Rust Dependency Invariant

`crates/rs-core` is intentionally restricted to pure-Rust crates and must not pull C/C++ `*-sys` bindings into `Cargo.lock` (specifically excluding `openssl-sys`, `aws-lc-sys`, `libsqlite3-sys`, `bzip2-sys`, `zstd-sys`, `lzma-sys`, and `libssh2-sys`).

Key pure-Rust dependencies in `crates/rs-core/Cargo.toml`:
- **Archives & Compression**: `zip` (`deflate`), `flate2`, `tar`, `lzma-rs`, `sevenz-rust`
- **Cryptography & Signing**: `rsa`, `pkcs8`, `x509-cert`, `der`, `signature`, `sha1`, `sha2`, `md-5`, `crc32fast`, `rand`
- **Text, Diff & Search**: `encoding_rs`, `similar`, `regex`, `base64`
- **Networking**: `ureq` (WebDAV), `suppaftp` (FTP), standard-library TCP server (Wi-Fi Share)
- **Database Inspection**: custom pure-Rust SQLite3 B-tree page parser in `crates/rs-core/src/editors/media_hex_db.rs`

This constraint keeps Android NDK cross-compilation (`aarch64-linux-android`) reproducible without external OpenSSL or CMake cross-build toolchains.

---

## Unified Virtual Filesystem (VFS) Routing

`crates/rs-core/src/vfs/mod.rs` routes operations across three address namespaces using a single path string convention:

| Namespace | Syntax | Backing Implementation |
| :--- | :--- | :--- |
| **Local Filesystem** | `/storage/emulated/0/...` or `/home/...` | `LocalFs` (`vfs/local_fs.rs`) |
| **Archive VFS** | `<archive_path>!/<inner_path>` (e.g., `/tmp/app.apk!/res/layout`) | `vfs/archive.rs` (`ZIP`, `APK`, `XAPK`, `APKS`, `JAR`, `TAR`, `TAR.GZ`, `TAR.XZ`, `7z`) |
| **Network VFS** | `net://<connection_id>/<remote_path>` | `editors/net_shell.rs` (WebDAV / FTP) |

### Cross-Namespace Transfer Rules

- **Local → Local**: handled directly by `LocalFs`.
- **Archive → Local**: extracts selected archive entries into the local target directory.
- **Local → Archive**: injects local files/directories into writable ZIP-family archives (`.zip`, `.apk`, `.apks`, `.xapk`, `.jar`) via atomic temporary-file rebuild while preserving existing entry compression methods (`Stored` vs. `Deflated`).
- **Network ↔ Local**: downloads from or uploads to the connection identified by `<connection_id>`.
- **Virtual → Virtual**: rejected with `CoreError::Unsupported` (extract to local storage first to avoid unbounded in-memory staging).

---

## Command & Transport Layer

Both `crates/rs-tauri/src/lib.rs` and `crates/rs-preview/src/main.rs` expose the same `snake_case` command surface backed by `rs-core`:

- **Tauri Host (`rs-tauri`)**: binds commands via `#[tauri::command(rename_all = "snake_case")]`, executes blocking I/O on `tauri::async_runtime::spawn_blocking`, and initializes `RS_MANAGER_DATA_DIR` to the platform app-data directory at startup for persistent bookmarks, network configs, and signing keystores.
- **Preview Server (`rs-preview`)**: mounts each command at `POST /api/<command>` using Axum 0.8 and serves the compiled SPA from `ui/dist/` with fallback to `index.html`.
- **Error Contract**: `CoreError` converts to structured `ApiError { code, message }` (mapped to HTTP status codes in `rs-preview` and serialized Tauri command errors in `rs-tauri`).

---

## Frontend & Android Native Bridge

### Material Design 3 & Typography

- **Typography**: `ui/src/styles/fonts.css` defines a composite `@font-face` family (`"RS Sans"`) split by `unicode-range` so Latin characters render in **Google Sans Flex**, Cyrillic characters render in **Google Sans**, and code/hex/paths render in **JetBrains Mono**. All font files are bundled locally as `.woff2` assets so the APK works completely offline.
- **Dynamic Color**: `ui/src/theme/md3DynamicTheme.ts` uses `@material/material-color-utilities` to generate tonal MD3 color tokens from either the Android 12+ system Material You wallpaper seed or a selected preset seed, and applies `Blend.harmonize(...)` to file-type semantic colors so icons remain visually cohesive across light and dark themes.

### Android WebView Bridge (`window.AndroidBridge`)

When running inside the Android APK, `MainActivity.kt` (patched by `scripts/init-android.sh`) attaches a `@JavascriptInterface` object named `AndroidBridge` to the WebView and is wrapped by `ui/src/androidBridge.ts`:

- **System Insets & Bars**: `MainActivity.kt` applies `WindowInsetsCompat` padding (`systemBars | displayCutout | ime`) once to `android.R.id.content` and returns `WindowInsetsCompat.CONSUMED`, preventing duplicate CSS `env(safe-area-inset-top)` padding. `setSystemBarStyle(topBgHex, navBgHex, isLight)` keeps status/navigation bar colors and icon contrast synchronized with the active MD3 theme.
- **Material You Extraction**: `getSystemMaterialYouColors()` reads `android.R.color.system_accent1_*` and `system_neutral1_*` on Android 12+ (API 31+).
- **Native Intents & Packages**: `installApk`, `openWithSystem`, `shareFiles` (backed by `FileProvider`), and `listInstalledAppsNative` (backed by `PackageManager`).
- **Shizuku IPC**: `getShizukuStatus`, `requestShizukuPermission`, and `execShizukuCommand` interface with `rikka.shizuku.Shizuku` (API `13.1.5`).
