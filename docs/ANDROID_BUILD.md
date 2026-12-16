# Android Build & Release Guide

This guide covers setting up a local Android toolchain, understanding the patches applied by `scripts/init-android.sh`, signing release APKs, and configuring the GitHub Actions CI pipeline for **RS Manager** (`Faird1/RS-Manager`).

---

## Prerequisites

1. **Node.js 22+** and `npm`
2. **Rust stable** with the Android `aarch64` target:
   ```bash
   rustup target add aarch64-linux-android
   ```
3. **Tauri CLI v2** (pinned exact version matching CI):
   ```bash
   npm install -g @tauri-apps/cli@2.13.1
   ```
4. **Java JDK 21** (e.g., Eclipse Temurin 21) with `JAVA_HOME` configured
5. **Android SDK & NDK 27+**:
   - Required SDK packages:
     - `platform-tools`
     - `platforms;android-35`
     - `platforms;android-36`
     - `build-tools;35.0.0`
     - `ndk;27.2.12479018` (or another NDK 27.x release)
   - Required environment variables:
     ```bash
     export ANDROID_HOME="$HOME/Android/Sdk"
     export ANDROID_SDK_ROOT="$ANDROID_HOME"
     export NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018"
     export ANDROID_NDK_HOME="$NDK_HOME"
     export PATH="$PATH:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/35.0.0"
     ```
6. **Host Linux build utilities** (when building on Ubuntu/Debian):
   ```bash
   sudo apt-get update && sudo apt-get install -y pkg-config libssl-dev
   ```

---

## Step-by-Step Local Build

### 1. Build the Web Frontend

```bash
cd ui
npm ci
npm run build
cd ..
```

This compiles TypeScript (`tsc --noEmit`) and outputs static assets (including compiled static CSS with zero runtime `<style>` injections) into `ui/dist/`, which `crates/rs-tauri/tauri.conf.json` bundles via `"frontendDist": "../../ui/dist"`.

### 2. Initialize & Patch the Android Project

```bash
chmod +x scripts/init-android.sh
./scripts/init-android.sh
```

`scripts/init-android.sh` is **idempotent**, validates all modified XML resources with `xml.etree.ElementTree`, and is safe to re-run. If `crates/rs-tauri/gen/android` does not exist yet, it executes `tauri android init --ci --skip-targets-install`, and then applies the following patches:

- **`app/build.gradle.kts`**: adds Shizuku dependencies (`dev.rikka.shizuku:api:13.1.5` and `dev.rikka.shizuku:provider:13.1.5`).
- **`app/src/main/res/xml/file_paths.xml`**: configures scoped `FileProvider` mappings (`external-path`, `external-files-path`, `external-cache-path`, and `<cache-path name="shared" path="shared/" />`); does not include `<root-path>` or broad `<files-path>` so private app data cannot be shared.
- **`app/src/main/res/xml/network_security_config.xml`**: enforces `<base-config cleartextTrafficPermitted="false">` trusting system CAs only, with `<domain-config cleartextTrafficPermitted="true">` strictly scoped to `localhost`, `127.0.0.1`, and `tauri.localhost` (`includeSubdomains="false"`). Global `android:usesCleartextTraffic="true"` is **not** enabled; Rust native POSIX sockets used for LAN WebDAV/FTP/Wi-Fi Share do not use Android's Java `NetworkSecurityPolicy`.
- **`app/src/main/res/xml/backup_rules.xml` & `data_extraction_rules.xml`**: excludes all domains (`root`, `file`, `database`, `sharedpref`, `external`) from Android Auto Backup, `adb backup`, and Android 12+ device-to-device (D2D) transfer.
- **`app/src/main/AndroidManifest.xml`**:
  - Declares `MANAGE_EXTERNAL_STORAGE`, `READ_EXTERNAL_STORAGE` (`android:maxSdkVersion="32"`), `WRITE_EXTERNAL_STORAGE` (`android:maxSdkVersion="29"`), `REQUEST_INSTALL_PACKAGES`, `QUERY_ALL_PACKAGES`, `INTERNET`, and `ACCESS_WIFI_STATE`.
  - Sets `android:allowBackup="false"`, `android:fullBackupContent="@xml/backup_rules"`, `android:dataExtractionRules="@xml/data_extraction_rules"`, `android:networkSecurityConfig="@xml/network_security_config"`, and `android:requestLegacyExternalStorage="true"`.
  - Registers `androidx.core.content.FileProvider` (`${applicationId}.fileprovider`, `exported="false"`) and `rikka.shizuku.ShizukuProvider` (`${applicationId}.shizuku`, `exported="true"`, `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`).
- **`app/proguard-rules.pro`**: preserves Shizuku classes, annotations, and `AndroidBridge` `@JavascriptInterface` methods for R8 release builds.
- **`MainActivity.kt`**: configures `WindowInsetsCompat` (consuming insets once), hardens WebView `WebSettings`, enforces UI-thread `isTrustedBridgeOrigin()` on all `@JavascriptInterface` methods, blocks `applicationInfo.dataDir` via `resolveSafeShareableFile()` with bounded `512 MiB` staging into `cacheDir/shared/`, and invokes Shizuku `pm install` via direct `Array<String>` execution without `sh -c` under a 30-second timeout and `1 MiB` output cap.

### 3. Build the Release APK (`arm64-v8a`)

`crates/rs-tauri/Cargo.lock` is committed so Android builds resolve reproducible, pure-Rust dependencies:

```bash
cd crates/rs-tauri
tauri android build --apk --target aarch64 -- --locked
```

`crates/rs-tauri/Cargo.toml` configures a size-optimized release profile (`opt-level = "z"`, `lto = true`, `codegen-units = 1`, `strip = true`, `panic = "abort"`).

For local debugging without release signing, you can build a debug APK instead:

```bash
cd crates/rs-tauri
tauri android build --apk --debug --target aarch64 -- --locked
```

---

## Aligning and Signing a Release APK

Locate the unsigned release APK under `crates/rs-tauri/gen/android/app/build/outputs/apk/`, align it in a private temporary directory, and sign it with Android Build Tools (`35.0.0`) passing credentials via environment variables (avoiding CLI argv secret exposure):

```bash
umask 077
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

APK_SRC="$(find crates/rs-tauri/gen/android/app/build/outputs/apk -type f -name '*release*.apk' | sort | head -n 1)"

# 1. Zipalign (4-byte alignment, page-aligning uncompressed shared libraries)
"$ANDROID_HOME/build-tools/35.0.0/zipalign" -f -p 4 "$APK_SRC" "$WORK_DIR/aligned.apk"

# 2. Sign with APK Signature Scheme v1 + v2 (passwords via env:, never pass:... on argv)
export KEYSTORE_PASS="<keystore_password>"
export KEY_PASS="<key_password>"
"$ANDROID_HOME/build-tools/35.0.0/apksigner" sign \
  --ks /path/to/release.keystore \
  --ks-key-alias rsmanager \
  --ks-pass env:KEYSTORE_PASS \
  --key-pass env:KEY_PASS \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --out rs-manager-v0.1.0-arm64.apk \
  "$WORK_DIR/aligned.apk"

# 3. Verify signature, print certificate digests, and generate SHA256SUMS.txt
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --print-certs rs-manager-v0.1.0-arm64.apk
sha256sum rs-manager-v0.1.0-arm64.apk > SHA256SUMS.txt
```

Install on a connected device via ADB:

```bash
adb install -r rs-manager-v0.1.0-arm64.apk
```

---

## GitHub Actions CI & Rolling Releases

The workflow [`.github/workflows/android-apk.yml`](../.github/workflows/android-apk.yml) runs on pushes to `main` / `master`, pull requests, and manual `workflow_dispatch` triggers with hardened supply-chain controls:

- **Least-privilege split jobs & concurrency:** Top-level `permissions` are restricted to `contents: read` with workflow-level `concurrency` and `timeout-minutes: 45`:
  - `verify-pr` (PR builds): `contents: read`, zero access to signing secrets, zero release permissions; verifies build + ephemeral signing.
  - `build-and-release` (non-PR builds): `contents: write`, publishes to `latest-apk` only on `main` / `master` with `GH_TOKEN` passed solely to the final publish step.
- **Supply-chain pinning:** Every GitHub Action (`actions/checkout`, `actions/setup-node`, `actions/setup-java`, `dtolnay/rust-toolchain`, `Swatinem/rust-cache`) is pinned to a 40-character commit SHA; every checkout sets `persist-credentials: false`; frontend builds enforce strict `npm ci`; Tauri CLI is pinned to `@tauri-apps/cli@2.13.1`; Rust builds run with `--locked` against `crates/rs-tauri/Cargo.lock`; and the runner's preinstalled Android SDK (`/usr/local/lib/android/sdk`) is used directly.
- **Secure signing & release integrity:** Uses `umask 077`, `mktemp -d`, `trap` cleanup, and env-passed passwords (`-storepass:env` / `--ks-pass env:`), with zero hardcoded fallback passwords. Publishes both `rs-manager-v0.1.0-arm64.apk` and `SHA256SUMS.txt` to [`latest-apk`](https://github.com/Faird1/RS-Manager/releases/tag/latest-apk) (updating `--target "${GITHUB_SHA}"`) and records APK SHA-256, signing certificate SHA-256, and `Signing Mode` (`persistent` vs. `ephemeral-ci`) in release notes and workflow summary.

### Repository Secrets for Persistent Release Signing

To sign CI builds with a stable release key (preserving Android in-place upgrade continuity across releases), configure these GitHub Actions secrets in repository settings:

| Secret Name | Description |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded PKCS#12 or JKS keystore file (`base64 -w 0 release.keystore`). |
| `ANDROID_KEYSTORE_PASS` | Keystore password (**required** whenever `ANDROID_KEYSTORE_BASE64` is set; CI fails closed if omitted). |
| `ANDROID_KEY_ALIAS` | Alias of the signing key inside the keystore (defaults to `rsmanager` when empty). |
| `ANDROID_KEY_PASS` | Key password (defaults to `ANDROID_KEYSTORE_PASS` if omitted). |

If `ANDROID_KEYSTORE_BASE64` is not configured, the workflow logs a warning, generates a random masked 256-bit password (`openssl rand -base64 32`) for a one-off RSA-2048 PKCS#12 keystore, and marks the release `Signing Mode: ephemeral-ci` (note that `ephemeral-ci` builds rotate signing certificates on every run and cannot upgrade in place over previously installed APKs).

### Verifying Downloaded Release APKs

```bash
sha256sum -c SHA256SUMS.txt
apksigner verify --print-certs rs-manager-v0.1.0-arm64.apk
```

Compare `Signer #1 certificate SHA-256 digest` with the `Signing Certificate SHA-256` listed in the release notes. See [SECURITY.md](../SECURITY.md) for the full security policy.
