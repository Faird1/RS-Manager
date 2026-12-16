[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh-CN.md)

# RS Manager

RS Manager is an open-source, dual-pane file manager and Android APK inspection and modification utility built on a pure-Rust core (`rs-core`) and Tauri v2, with a Material Design 3 interface.

- **Repository:** [Faird1/RS-Manager](https://github.com/Faird1/RS-Manager)
- **Android Package ID:** `dev.rsmanager.app`
- **Target Platforms:** Android (`arm64-v8a`), Linux / desktop WebView (Tauri v2), and local web preview (`rs-preview`)

---

## Overview

RS Manager combines side-by-side dual-pane filesystem navigation, archive virtual filesystem access, binary APK engineering tools, and built-in file viewers in a single cross-platform codebase:

- **Pure-Rust Core (`rs-core`)**: All filesystem, archive, cryptographic signing, DEX/AXML/ARSC, SQLite, and network protocol code is implemented in pure Rust with zero native C `*-sys` library dependencies, enabling straightforward cross-compilation to `aarch64-linux-android` via the Android NDK.
- **Material Design 3 Interface (`ui`)**: Built with React, TypeScript, Vite, and `@material/material-color-utilities`. Uses offline-bundled **Google Sans Flex** (Latin), **Google Sans** (Cyrillic), and **JetBrains Mono** (monospace/code), with **Android 12+ Material You** system dynamic colors and harmonized tonal surfaces.
- **Android Native Bridge & Privileged Access**: Supports standard external storage access (`MANAGE_EXTERNAL_STORAGE`), non-root elevated operations via **Shizuku** (API `13.1.5`), and optional **Root (`su`)** shell execution.

---

## Feature Matrix

### Dual-Pane File Management & Virtual Filesystem

| Capability | Details |
| :--- | :--- |
| **Dual-Pane Workspace** | 50/50 split panes with an interactive resizable divider, independent navigation history, sorting, hidden-file toggles, and inline filtering. |
| **Unified VFS Routing** | Transparent path routing across local storage, virtual archive trees (`<archive>!/<entry>`), and remote network shares (`net://<conn_id>/<path>`). |
| **Batch Operations** | Multi-select copy, move, delete, archive creation/extraction, and batch rename with live preview (templates, regex replace, sequential numbering, case transforms). |
| **Metadata & Permissions** | File properties inspector, interactive Unix `chmod` permission matrix (with recursive mode), symlink creation, and checksum calculation (`CRC32`, `MD5`, `SHA-1`, `SHA-256`). |
| **Search & Comparison** | Recursive search by filename, text content, or binary HEX patterns; unified text diff and directory tree comparison. |
| **Storage & Bookmarks** | Recursive storage space analyzer (largest files and folder breakdown), bottom-up empty directory cleaner, and persistent custom user bookmarks. |

### Archive Engine

- **Supported Formats**: `.zip`, `.apk`, `.xapk`, `.apks`, `.jar`, `.tar`, `.tar.gz`, `.tar.xz`, `.7z`.
- **Virtual Browsing & Editing**: Open archives directly in either pane without full extraction; extract selected entries, create new archives, and modify ZIP/APK entries in place.
- **Android Entry Preservation**: Rebuilds modified ZIP/APK containers while preserving uncompressed `Stored` entries (`resources.arsc`, native `*.so` libraries) required by the Android runtime.

### APK Inspection & Reverse-Engineering

| Module | Capabilities |
| :--- | :--- |
| **APK Inspector** | Extracts package metadata, version codes/names, min/target SDK, permissions, activities, archive structure, and X.509 signing certificates (v1 / v2 / v3 / v3.1 detection). |
| **Binary XML (`AXML`)** | Decompiles binary Android XML (`AndroidManifest.xml`, layout/resource XML) to readable XML and recompiles edited XML back into the APK. |
| **Resource Table (`resources.arsc`)** | Parses Android resource string pools, filters by locale or query, and patches string entries in place with optional automatic re-signing. |
| **DEX & Smali (`classes*.dex`)** | Parses DEX headers (`dex\n035\0`–`dex\n041\0`), lists classes, disassembles Dalvik bytecode methods to Smali, and searches/patches the DEX string pool with automatic SHA-1 signature and Adler-32 checksum recalculation. |
| **Alignment & Signing** | 4-byte and 4096-byte page-aligned `zipalign` (`0xd935` alignment extra field) and pure-Rust APK Signature Scheme `v1` (JAR/PKCS#7) + `v2` (`APK Sig Block 42`, RSA PKCS#1 v1.5 SHA-256) signing. |
| **Keystore Management** | Built-in test keystore plus persistent multi-keystore management: pure-Rust RSA-2048 X.509 keypair generation, PEM key/certificate import, fingerprint inspection, and per-operation key selection. |
| **Split APK & Apps** | Merges `.xapk` / `.apks` split bundles into a standalone signed `.apk`; enumerates and extracts installed applications; triggers native Android APK installation via `FileProvider` intent or Shizuku `pm install -r`. |

### Editors, Viewers & Utilities

- **Multi-Encoding Text & Code Editor**: Syntax highlighting, line-ending conversion (`LF` / `CRLF`), undo/redo, search, and encoding detection/conversion (`UTF-8`, `UTF-16LE`, `UTF-16BE`, `Windows-1251`, `KOI8-R`, and additional `encoding_rs` character sets).
- **Paginated Binary HEX Editor**: Byte-level inspection and in-place patching for large files, HEX and ASCII pattern search, responsive 8-byte (mobile) and 16-byte (wide) row layouts.
- **Pure-Rust SQLite3 Inspector**: Direct B-tree file reader for inspecting schemas, tables, and paginated rows without `libsqlite3` C dependencies.
- **Media & Font Previewer**: Built-in viewer for images, audio, video, and font files (`.ttf`, `.otf`, `.woff`, `.woff2`).
- **Developer Toolbox**: Offline text/encoding/hash utility supporting Base64, HEX, URL encoding/decoding, `MD5`, `SHA-1`, `SHA-256`, `CRC32`, JSON pretty-print/minify, Unicode escape/unescape, and Unix timestamp decoding.
- **Network, Wi-Fi Transfer & Shell**: Saved WebDAV and FTP connections mounted under `net://`, built-in LAN Wi-Fi HTTP file transfer server protected by a per-session authentication PIN/token (`rsmanager`), and an interactive shell command runner with Normal, Shizuku, and Root (`su`) modes.

### Privileged Access

- **Standard Storage**: Android `MANAGE_EXTERNAL_STORAGE` (Android 11+) and legacy storage permissions (Android 10 and earlier) for full access to `/storage/emulated/0`.
- **Shizuku Integration**: Integrates `dev.rikka.shizuku:api:13.1.5` and `dev.rikka.shizuku:provider:13.1.5` for elevated shell execution and silent package installation without device root.
- **Root Mode (`su`)**: Optional superuser execution path for rooted devices.

---

## Architecture

```text
RS-Manager/
├── Cargo.toml                      # Root Cargo workspace (rs-core, rs-preview; excludes rs-tauri)
├── SECURITY.md                     # Security policy, threat model, and release verification guide
├── crates/
│   ├── rs-core/                    # Pure-Rust core library (vfs, apk, editors, security, models, error)
│   ├── rs-preview/                 # Axum HTTP server exposing POST /api/<cmd> and serving ui/dist
│   └── rs-tauri/                   # Tauri v2 host (dev.rsmanager.app) for Android and desktop
├── ui/                             # Material Design 3 frontend (React 19, TypeScript, Vite)
├── scripts/
│   ├── init-android.sh             # Idempotent Tauri Android init, manifest/Gradle/MainActivity patcher
│   └── visual_audit.py             # Playwright mobile/desktop visual and layout assertion suite
├── tests/security_e2e/             # Standalone Python security E2E regression test suite
├── docs/                           # Detailed technical documentation
└── .github/workflows/
    └── android-apk.yml             # SHA-pinned CI workflow building, signing, and publishing arm64-v8a APK + SHA256SUMS.txt
```

- `crates/rs-tauri` is excluded from the root Cargo workspace (`exclude = ["crates/rs-tauri"]`) so `cargo test --workspace` and `rs-preview` build on headless systems without desktop WebKit/GTK development headers.
- The frontend (`ui/src/api.ts`) automatically routes commands to Tauri `invoke(...)` when running inside the native WebView and to `POST /api/<command>` when running against `rs-preview`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module details, VFS routing rules, pure-Rust build invariants, and the Android WebView bridge.

---

## Building & Development

### Prerequisites

- **Rust** (`stable` toolchain via [rustup](https://rustup.rs/), with `clippy` and `rustfmt`)
- **Node.js 22+** and `npm`
- **Python 3** with `playwright` (optional, for automated visual layout audits)

### Frontend Build & Rust Verification

```bash
# Build frontend assets into ui/dist/
cd ui && npm ci && npm run build && cd ..

# Run unit and integration tests across rs-core and rs-preview
cargo test --workspace

# Run strict lint checks
cargo clippy --workspace --all-targets -- -D warnings
```

### Local Web Preview

```bash
cargo run -p rs-preview
```

By default, `rs-preview` binds strictly to loopback **`127.0.0.1:3000`** with a per-boot CSPRNG authentication token injected into `index.html` and serves `ui/dist/`. Override port or UI path with `PORT=8080` or `RS_MANAGER_UI_DIST=/path/to/dist`. Non-loopback binding requires explicit opt-in via `RS_PREVIEW_HOST`, `RS_PREVIEW_ALLOW_REMOTE=1`, and a non-empty `RS_PREVIEW_TOKEN` (remote shell/privilege endpoints remain disabled unless `RS_PREVIEW_ENABLE_SHELL=1` is also set).

### Visual Layout Audit (Playwright)

With `rs-preview` running on `http://127.0.0.1:3000`:

```bash
python3 scripts/visual_audit.py \
  --url http://127.0.0.1:3000 \
  --strict
```

When `--out-dir` is omitted, the script creates a private `0700` temporary output directory via `mkdtemp`. It captures 2x DPR screenshots across mobile portrait (`390x844`, `412x915` dark/light), navigation drawer, context bottom sheet, contextual selection bar, landscape (`844x390`), and desktop (`1280x800`), asserting zero console/page errors, zero horizontal overflow, 50/50 split geometry, and zero bottom-bar overlaps.

### Building a Signed Release Android APK

Requires **Java 21**, **Android SDK** (platforms `android-35` / `android-36`, `build-tools;35.0.0`), **Android NDK 27+**, the `aarch64-linux-android` Rust target, and **Tauri CLI v2** (`@tauri-apps/cli@2.13.1`):

```bash
rustup target add aarch64-linux-android
npm install -g @tauri-apps/cli@2.13.1

# 1. Build frontend
cd ui && npm ci && npm run build && cd ..

# 2. Initialize Android project and apply manifest, Gradle, FileProvider, Shizuku, and MainActivity patches
./scripts/init-android.sh

# 3. Build Release APK for arm64-v8a
cd crates/rs-tauri
tauri android build --apk --target aarch64 -- --locked
```

Then run `zipalign -f -p 4` and `apksigner sign --v1-signing-enabled true --v2-signing-enabled true` (passing keystore passwords via `env:` variables) on the generated release APK.

**Prebuilt CI Releases & Verification:** Pushes to `main` and manual runs of [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) automatically build, align, sign, verify, and publish `rs-manager-v0.1.0-arm64.apk` and `SHA256SUMS.txt` (along with the signing certificate SHA-256 digest and signing mode) to the rolling [`latest-apk`](https://github.com/Faird1/RS-Manager/releases/tag/latest-apk) GitHub Release. Verify downloads with `sha256sum -c SHA256SUMS.txt` and `apksigner verify --print-certs rs-manager-v0.1.0-arm64.apk`.

See [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md) for complete SDK/NDK configuration, signing secret setup, and troubleshooting.

---

## Android Permissions & Shizuku Setup

| Permission / Component | Purpose |
| :--- | :--- |
| `MANAGE_EXTERNAL_STORAGE` | Full read/write access to shared internal storage (`/storage/emulated/0`) on Android 11+ (API 30+). |
| `READ_EXTERNAL_STORAGE` (`maxSdkVersion="32"`) / `WRITE_EXTERNAL_STORAGE` (`maxSdkVersion="29"`) | Scoped legacy external storage access on older Android releases. |
| `REQUEST_INSTALL_PACKAGES` | Invoking the Android package installer for local, modified, or merged `.apk` files. |
| `QUERY_ALL_PACKAGES` | Listing installed applications via `PackageManager` for inspection and APK extraction on Android 11+. |
| `INTERNET` / `ACCESS_WIFI_STATE` | WebDAV/FTP remote clients and the local Wi-Fi HTTP transfer server. |
| `androidx.core.content.FileProvider` | Scoped `content://` URI sharing limited to external storage and temporary `cache/shared/` staging (app private data directory is blocked) for "Open With", system share sheets, and APK install intents. |
| `rikka.shizuku.ShizukuProvider` | Binder IPC endpoint (`INTERACT_ACROSS_USERS_FULL`) for Shizuku API `13.1.5` authorization and non-root elevated commands. |

To enable Shizuku support on Android, install and start the [Shizuku](https://shizuku.rikka.app/) service (via Wireless Debugging or ADB), then open **Settings → Privileged Access** inside RS Manager and grant Shizuku permission.

---

## Documentation

- [Security Policy & Threat Model](SECURITY.md) — Vulnerability reporting, security boundaries (`rs-preview`, Wi-Fi Share, keystores, Android WebView/FileProvider), pure-Rust supply chain, and APK verification.
- [Architecture Overview](docs/ARCHITECTURE.md) — Workspace layout, VFS path routing, pure-Rust invariants, and Android WebView bridge.
- [APK Toolkit Reference](docs/APK_TOOLKIT.md) — Technical details of AXML, ARSC, DEX/Smali, zipalign, APK v1/v2 signing, and keystore storage.
- [Android Build & Release Guide](docs/ANDROID_BUILD.md) — Local SDK/NDK setup, `init-android.sh` patches, release signing, and GitHub Actions CI.
- [Permissions, Shizuku & Root](docs/SHIZUKU_ROOT.md) — Storage access model, Shizuku API `13.1.5` configuration, and Root (`su`) behavior.
- [Contributing Guide](CONTRIBUTING.md) — Development workflow, testing standards, clippy rules, and visual audit verification.
