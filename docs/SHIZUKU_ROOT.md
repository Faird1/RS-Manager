# Permissions, Shizuku & Root Access

RS Manager supports three privilege tiers on Android: **Normal** (standard external storage access), **Shizuku** (non-root elevated IPC via Shizuku API `13.1.5`), and **Root** (`su` shell execution).

---

## Android Permissions Reference

All manifest permissions and providers are configured idempotently by `scripts/init-android.sh`:

| Permission / Provider | Android API Scope | Purpose |
| :--- | :--- | :--- |
| `android.permission.MANAGE_EXTERNAL_STORAGE` | API 30+ (Android 11+) | Grants direct filesystem read/write access to `/storage/emulated/0` across all file types, archives, and directories. |
| `android.permission.READ_EXTERNAL_STORAGE` (`maxSdkVersion="32"`) / `WRITE_EXTERNAL_STORAGE` (`maxSdkVersion="29"`) | Legacy external storage | Scoped legacy external storage read/write access (`android:requestLegacyExternalStorage="true"`). |
| `android.permission.REQUEST_INSTALL_PACKAGES` | API 26+ (Android 8+) | Allows launching the system package installer for local, modified, or merged `.apk` files via `FileProvider`. |
| `android.permission.QUERY_ALL_PACKAGES` | API 30+ (Android 11+) | Enables `PackageManager.getInstalledApplications` to list and extract installed `.apk` files. |
| `android.permission.INTERNET` | All | Required for WebDAV/FTP remote clients and the local Wi-Fi HTTP file server. |
| `android.permission.ACCESS_WIFI_STATE` | All | Allows detecting the active LAN interface for the Wi-Fi transfer server URL. |
| `androidx.core.content.FileProvider` (`exported="false"`) | All | Exposes scoped `content://dev.rsmanager.app.fileprovider/...` URIs strictly for external storage (`external`, `external_files`, `external_cache`) and temporary `cache/shared/` staging (does not expose `<root-path>` or broad `<files-path>`; app private `dataDir` is blocked). |
| `rikka.shizuku.ShizukuProvider` (`exported="true"`) | API 23+ | Required by Shizuku API `13.1.5` (`dev.rikka.shizuku:provider:13.1.5`) to receive Binder handles from the privileged Shizuku service. Must remain `android:exported="true"` and is protected by `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"` (`signature\|privileged`, inaccessible to third-party apps). |

### First-Launch Storage Grant (Android 11+)

On first launch on Android 11+, `MainActivity.kt` checks `Environment.isExternalStorageManager()`. If not granted, it opens the system **All files access** screen (`ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION`) for `dev.rsmanager.app`. You can also grant or revoke this later in:

**Android Settings → Apps → RS Manager → Permissions → All files access**

---

## Shizuku Setup (Non-Root Elevated Access)

[Shizuku](https://shizuku.rikka.app/) allows RS Manager to execute privileged shell operations and install APKs (`pm install -r`) with ADB shell (`uid 2000`) or root (`uid 0`) privileges without rooting the device.

### Technical Integration

- Gradle dependencies added by `scripts/init-android.sh`:
  - `dev.rikka.shizuku:api:13.1.5`
  - `dev.rikka.shizuku:provider:13.1.5`
- Manifest provider: `rikka.shizuku.ShizukuProvider` with authority `${applicationId}.shizuku`, `android:exported="true"`, `android:multiprocess="false"`, `android:enabled="true"`, and `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`.
- `MainActivity.kt` exposes `getShizukuStatus()`, `requestShizukuPermission()`, and `execShizukuCommand(command)` on `window.AndroidBridge`. Every `@JavascriptInterface` method validates `isTrustedBridgeOrigin()` on the UI thread (permitting strictly `http(s)://tauri.localhost`, plus `localhost`/`127.0.0.1` only in debuggable builds) and hardens WebView `WebSettings` (`allowFileAccess = false`, `allowContentAccess = false`, `MIXED_CONTENT_NEVER_ALLOW`, etc.).

### Enabling Shizuku on a Device

1. Install the **Shizuku** manager app from [shizuku.rikka.app](https://shizuku.rikka.app/) or GitHub Releases.
2. Start the Shizuku service using one of its supported methods:
   - **Wireless Debugging (Android 11+, no PC required)**: enable Developer Options → Wireless Debugging → Pair with Shizuku.
   - **ADB over USB**: connect to a computer and run the `adb shell sh /sdcard/Android/data/moe.shizuku.privileged.api/start.sh` command shown in the Shizuku app.
3. Open **RS Manager → Settings → Privileged Access** (or the navigation drawer privilege selector).
4. Verify the status indicator reports that the Shizuku binder is active, tap **Request Shizuku Permission**, and allow `dev.rsmanager.app` in the Shizuku dialog.
5. Select **Shizuku** as the active privilege mode.

### Operations Accelerated by Shizuku

- **Shell Terminal**: interactive commands execute via Shizuku with a 30-second timeout, a `1 MiB` captured output limit, and guaranteed `destroyForcibly()` process cleanup.
- **Silent / Direct APK Installation**: `installApk` validates `.apk` extension, regular-file canonical path (blocking `applicationInfo.dataDir`), and ZIP header (`PK\x03\x04`), then executes `arrayOf("pm", "install", "-r", canonicalPath)` directly via Shizuku **without** a `sh -c` shell wrapper. If direct path access fails, it streams the APK bytes directly to `arrayOf("pm", "install", "-r", "-S", apkSize)` over `stdin` without invoking `sh -c` or `cat`.

---

## Root (`su`) Mode

On rooted Android devices (Magisk, KernelSU, APatch) or Linux hosts with `su` available:

1. Switch the privilege mode selector to **Root** in the navigation drawer or **Settings → Privileged Access**.
2. RS Manager calls `set_privilege_mode("root")` (which synchronizes `get_root_mode() == true` in `rs-core`).
3. Shell commands executed through `run_shell_command(..., use_root = true)` and `run_root_helper` verify that `PRIVILEGE_MODE == "root"`, reject NUL bytes, resolve canonical binary paths (`/system/bin/su`, `/system/xbin/su`, `/sbin/su`, `/usr/bin/su`, `/bin/su`) before PATH fallback, and enforce a 30-second timeout and `2 MiB` output cap per stream.

---

## Security Controls & Notes

- **Opt-in Privilege Model:** RS Manager starts in **Normal** mode on launch; elevated modes (`Shizuku` or `Root`) are opt-in.
- **Network Security Config (No Global Cleartext):** Release APKs do **not** declare `android:usesCleartextTraffic="true"`. `scripts/init-android.sh` wires `res/xml/network_security_config.xml` with `<base-config cleartextTrafficPermitted="false">` (trusting system CAs only) and permits cleartext strictly for `localhost`, `127.0.0.1`, and `tauri.localhost` (`includeSubdomains="false"`). Rust's native POSIX sockets (used for user-initiated LAN WebDAV/FTP and Wi-Fi Share) operate independently of Android's Java `NetworkSecurityPolicy`.
- **Backup & Data Extraction Disabled:** `AndroidManifest.xml` sets `android:allowBackup="false"`, `android:fullBackupContent="@xml/backup_rules"`, and `android:dataExtractionRules="@xml/data_extraction_rules"` so signing keystores (`keystores/`) and saved credentials (`connections.json`) are excluded from Auto Backup, `adb backup`, and Android 12+ device-to-device transfer.
- **Scoped File Sharing:** `res/xml/file_paths.xml` does not include `<root-path>` or broad `<files-path>`, and `resolveSafeShareableFile()` rejects any path resolving inside `applicationInfo.dataDir`, `/proc`, `/sys`, or `/dev`. Out-of-root external files are staged with a `512 MiB` cap into `cacheDir/shared/` (wiped on startup).
- **Wi-Fi Share Authentication:** The local Wi-Fi HTTP server only runs while explicitly enabled, requires per-session CSPRNG authentication (`rsmanager` + session PIN/token) plus CSRF validation on uploads, and refuses to overwrite existing files or follow symlinks.

See [SECURITY.md](../SECURITY.md) for the complete threat model and security policy.
