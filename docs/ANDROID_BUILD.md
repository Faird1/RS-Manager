# Android Build & Release Guide

This guide covers setting up a local Android toolchain, understanding the patches applied by `scripts/init-android.sh`, signing release APKs, and configuring the GitHub Actions CI pipeline for **RS Manager** (`Faird1/RS-Manager`).

---

## Prerequisites

1. **Node.js 22+** and `npm`
2. **Rust stable** with the Android `aarch64` target:
   ```bash
   rustup target add aarch64-linux-android
   ```
3. **Tauri CLI v2**:
   ```bash
   npm install -g @tauri-apps/cli@^2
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

This compiles TypeScript (`tsc --noEmit`) and outputs static assets into `ui/dist/`, which `crates/rs-tauri/tauri.conf.json` bundles via `"frontendDist": "../../ui/dist"`.

### 2. Initialize & Patch the Android Project

```bash
chmod +x scripts/init-android.sh
./scripts/init-android.sh
```

`scripts/init-android.sh` is **idempotent** and safe to re-run. If `crates/rs-tauri/gen/android` does not exist yet, it executes `tauri android init --ci --skip-targets-install`, and then applies the following patches:

- **`app/build.gradle.kts`**: adds Shizuku dependencies (`dev.rikka.shizuku:api:13.1.5` and `dev.rikka.shizuku:provider:13.1.5`).
- **`app/src/main/res/xml/file_paths.xml`**: configures `FileProvider` path mappings (`external-path`, `files-path`, `cache-path`, `root-path`).
- **`app/src/main/AndroidManifest.xml`**:
  - Declares `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `MANAGE_EXTERNAL_STORAGE`, `REQUEST_INSTALL_PACKAGES`, `QUERY_ALL_PACKAGES`, `INTERNET`, and `ACCESS_WIFI_STATE`.
  - Sets `android:requestLegacyExternalStorage="true"` and `android:usesCleartextTraffic="true"`.
  - Registers `androidx.core.content.FileProvider` (`${applicationId}.fileprovider`) and `rikka.shizuku.ShizukuProvider` (`${applicationId}.shizuku`).
- **`MainActivity.kt`**: configures `WindowInsetsCompat` (consuming insets once to prevent double padding), storage permission prompts, and registers the `@JavascriptInterface` `AndroidBridge` on WebView creation.

### 3. Build the Release APK (`arm64-v8a`)

```bash
cd crates/rs-tauri
tauri android build --apk --target aarch64
```

`crates/rs-tauri/Cargo.toml` configures a size-optimized release profile (`opt-level = "z"`, `lto = true`, `codegen-units = 1`, `strip = true`, `panic = "abort"`).

For local debugging without release signing, you can build a debug APK instead:

```bash
cd crates/rs-tauri
tauri android build --apk --debug --target aarch64
```

---

## Aligning and Signing a Release APK

Locate the unsigned release APK under `crates/rs-tauri/gen/android/app/build/outputs/apk/`, then align and sign it with Android Build Tools (`35.0.0`):

```bash
APK_SRC="$(find crates/rs-tauri/gen/android/app/build/outputs/apk -type f -name '*release*.apk' | sort | head -n 1)"

# 1. Zipalign (4-byte alignment, page-aligning uncompressed shared libraries)
"$ANDROID_HOME/build-tools/35.0.0/zipalign" -f -p 4 "$APK_SRC" /tmp/rs-manager-aligned.apk

# 2. Sign with APK Signature Scheme v1 + v2
"$ANDROID_HOME/build-tools/35.0.0/apksigner" sign \
  --ks /path/to/release.jks \
  --ks-key-alias rsmanager \
  --ks-pass "pass:<keystore_password>" \
  --key-pass "pass:<key_password>" \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --out rs-manager-v0.1.0-arm64.apk \
  /tmp/rs-manager-aligned.apk

# 3. Verify signature and print certificate digests
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --print-certs rs-manager-v0.1.0-arm64.apk
```

Install on a connected device via ADB:

```bash
adb install -r rs-manager-v0.1.0-arm64.apk
```

---

## GitHub Actions CI & Rolling Releases

The workflow [`.github/workflows/android-apk.yml`](../.github/workflows/android-apk.yml) runs on pushes to `main` / `master`, pull requests, and manual `workflow_dispatch` triggers:

1. Builds `ui/` with Node.js 22 (`npm ci && npm run build`).
2. Installs Java 21, Rust stable + `aarch64-linux-android`, Tauri CLI v2, Android SDK (`android-35`, `android-36`, `build-tools;35.0.0`), and NDK 27.
3. Executes `./scripts/init-android.sh` and `tauri android build --apk --target aarch64 --ci`.
4. Runs `zipalign -f -p 4`, signs with `apksigner` (v1 + v2), and verifies the output APK.
5. On non-PR builds, uploads `rs-manager-v0.1.0-arm64.apk` to the rolling GitHub Release tag **`latest-apk`** at:
   `https://github.com/Faird1/RS-Manager/releases/tag/latest-apk`

### Optional Repository Secrets for Persistent Release Signing

To sign CI builds with a stable release key (allowing in-place Android upgrades without uninstalling), configure these GitHub Actions secrets in repository settings:

| Secret Name | Description |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded PKCS#12 or JKS keystore file (`base64 -w 0 release.jks`). |
| `ANDROID_KEYSTORE_PASS` | Keystore password. |
| `ANDROID_KEY_ALIAS` | Alias of the signing key inside the keystore. |
| `ANDROID_KEY_PASS` | Key password (defaults to `ANDROID_KEYSTORE_PASS` if omitted). |

If `ANDROID_KEYSTORE_BASE64` is not configured, the workflow generates a temporary RSA-2048 PKCS#12 keystore during the CI run so builds remain installable out of the box.
