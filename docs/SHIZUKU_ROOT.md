# Permissions, Shizuku & Root Access

RS Manager supports three privilege tiers on Android: **Normal** (standard external storage access), **Shizuku** (non-root elevated IPC via Shizuku API `13.1.5`), and **Root** (`su` shell execution).

---

## Android Permissions Reference

All manifest permissions and providers are configured idempotently by `scripts/init-android.sh`:

| Permission / Provider | Android API Scope | Purpose |
| :--- | :--- | :--- |
| `android.permission.MANAGE_EXTERNAL_STORAGE` | API 30+ (Android 11+) | Grants direct filesystem read/write access to `/storage/emulated/0` across all file types, archives, and directories. |
| `android.permission.READ_EXTERNAL_STORAGE` / `WRITE_EXTERNAL_STORAGE` | API 23–29 (Android 6–10) | Legacy external storage read/write access (`android:requestLegacyExternalStorage="true"`). |
| `android.permission.REQUEST_INSTALL_PACKAGES` | API 26+ (Android 8+) | Allows launching the system package installer for local, modified, or merged `.apk` files via `FileProvider`. |
| `android.permission.QUERY_ALL_PACKAGES` | API 30+ (Android 11+) | Enables `PackageManager.getInstalledApplications` to list and extract installed `.apk` files. |
| `android.permission.INTERNET` | All | Required for WebDAV/FTP remote clients and the local Wi-Fi HTTP file server. |
| `android.permission.ACCESS_WIFI_STATE` | All | Allows detecting the active LAN interface for the Wi-Fi transfer server URL. |
| `androidx.core.content.FileProvider` | All | Exposes local files safely as `content://dev.rsmanager.app.fileprovider/...` URIs for "Open With", system sharing, and APK installation. |
| `rikka.shizuku.ShizukuProvider` | API 23+ | Required by Shizuku (`dev.rikka.shizuku:provider:13.1.5`) with `INTERACT_ACROSS_USERS_FULL` to receive Shizuku binder handles. |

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
- Manifest provider: `rikka.shizuku.ShizukuProvider` with authority `${applicationId}.shizuku`.
- `MainActivity.kt` exposes `getShizukuStatus()`, `requestShizukuPermission()`, and `execShizukuCommand(command)` on `window.AndroidBridge`.

### Enabling Shizuku on a Device

1. Install the **Shizuku** manager app from [shizuku.rikka.app](https://shizuku.rikka.app/) or GitHub Releases.
2. Start the Shizuku service using one of its supported methods:
   - **Wireless Debugging (Android 11+, no PC required)**: enable Developer Options → Wireless Debugging → Pair with Shizuku.
   - **ADB over USB**: connect to a computer and run the `adb shell sh /sdcard/Android/data/moe.shizuku.privileged.api/start.sh` command shown in the Shizuku app.
3. Open **RS Manager → Settings → Privileged Access** (or the navigation drawer privilege selector).
4. Verify the status indicator reports that the Shizuku binder is active, tap **Request Shizuku Permission**, and allow `dev.rsmanager.app` in the Shizuku dialog.
5. Select **Shizuku** as the active privilege mode.

### Operations Accelerated by Shizuku

- **Shell Terminal**: commands execute via the Shizuku process interface instead of the unprivileged app sandbox.
- **Silent / Direct APK Installation**: when installing a modified or merged APK with Shizuku active, RS Manager runs `pm install -r "<path>"` directly through Shizuku instead of only opening the interactive package installer UI.

---

## Root (`su`) Mode

On rooted Android devices (Magisk, KernelSU, APatch) or Linux hosts with `su` available:

1. Switch the privilege mode selector to **Root** in the navigation drawer or **Settings → Privileged Access**.
2. RS Manager calls `set_privilege_mode("root")` (which synchronizes `get_root_mode() == true` in `rs-core`).
3. Shell commands executed through `run_shell_command(..., use_root = true)` invoke `su -c "<command>"` and return `stdout`, `stderr`, and the process exit code.

### Security Notes

- RS Manager defaults to **Normal** mode on startup; elevated modes (`Shizuku` or `Root`) are opt-in.
- Local Wi-Fi Share binds to the local network only while explicitly started by the user and stops immediately when toggled off.
- `android:usesCleartextTraffic="true"` is declared so users can connect to local-network HTTP WebDAV servers and the built-in LAN Wi-Fi transfer server.
