#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$ROOT_DIR/crates/rs-tauri"
ANDROID_GEN_DIR="${ANDROID_GEN_DIR:-$TAURI_DIR/gen/android}"
APP_DIR="$ANDROID_GEN_DIR/app"
GRADLE_PATH="$APP_DIR/build.gradle.kts"
MANIFEST_PATH="$APP_DIR/src/main/AndroidManifest.xml"
FILE_PATHS_XML="$APP_DIR/src/main/res/xml/file_paths.xml"
PROGUARD_PATH="$APP_DIR/proguard-rules.pro"

if [ -z "${NDK_HOME:-}" ]; then
  if [ -n "${ANDROID_NDK_HOME:-}" ]; then
    export NDK_HOME="$ANDROID_NDK_HOME"
  elif [ -n "${ANDROID_NDK_LATEST_HOME:-}" ]; then
    export NDK_HOME="$ANDROID_NDK_LATEST_HOME"
  elif [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
    latest_ndk="$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1 || true)"
    if [ -n "$latest_ndk" ]; then
      export NDK_HOME="$latest_ndk"
    fi
  fi
fi

if [ ! -d "$ANDROID_GEN_DIR" ]; then
  echo "==> Initializing Tauri Android project in $TAURI_DIR..."
  (
    cd "$TAURI_DIR"
    if command -v tauri >/dev/null 2>&1; then
      tauri android init --ci --skip-targets-install
    else
      cargo tauri android init --ci --skip-targets-install
    fi
  )
else
  echo "==> Android project already exists at $ANDROID_GEN_DIR, skipping init."
fi

if [ ! -f "$MANIFEST_PATH" ]; then
  echo "Error: Expected AndroidManifest.xml not found at $MANIFEST_PATH" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 1. Patch app/build.gradle.kts (Idempotent) — add Shizuku Maven dependencies
# ---------------------------------------------------------------------------
if [ -f "$GRADLE_PATH" ]; then
  echo "==> Ensuring Shizuku dependencies in $GRADLE_PATH..."
  python3 - "$GRADLE_PATH" <<'PY'
import re
import sys
from pathlib import Path

gradle_path = Path(sys.argv[1])
content = gradle_path.read_text(encoding="utf-8")
original = content

shizuku_deps = [
    ("dev.rikka.shizuku:api:", '    implementation("dev.rikka.shizuku:api:13.1.5")'),
    ("dev.rikka.shizuku:provider:", '    implementation("dev.rikka.shizuku:provider:13.1.5")'),
]

missing = [line for key, line in shizuku_deps if key not in content]

if missing:
    insertion = "".join(f"{line}\n" for line in missing)
    match = re.search(r"^[ \t]*dependencies\s*\{[ \t]*\r?\n", content, re.MULTILINE)
    if match:
        content = content[: match.end()] + insertion + content[match.end() :]
    else:
        match_inline = re.search(r"\bdependencies\s*\{", content)
        if match_inline:
            content = (
                content[: match_inline.end()]
                + "\n"
                + insertion
                + content[match_inline.end() :]
            )
        else:
            content = content.rstrip() + "\n\ndependencies {\n" + insertion + "}\n"

if content != original:
    gradle_path.write_text(content, encoding="utf-8")
    print("Updated app/build.gradle.kts with Shizuku dependencies.")
else:
    print("app/build.gradle.kts already contains Shizuku dependencies.")
PY
else
  echo "Warning: build.gradle.kts not found at $GRADLE_PATH" >&2
fi

# ---------------------------------------------------------------------------
# 2. Write res/xml/file_paths.xml (Idempotent) for FileProvider
# ---------------------------------------------------------------------------
echo "==> Ensuring FileProvider paths in $FILE_PATHS_XML..."
mkdir -p "$(dirname "$FILE_PATHS_XML")"
python3 - "$FILE_PATHS_XML" <<'PY'
import sys
from pathlib import Path

file_paths_xml = Path(sys.argv[1])
desired = """<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-path name="external" path="." />
    <files-path name="files" path="." />
    <cache-path name="cache" path="." />
    <external-files-path name="external_files" path="." />
    <external-cache-path name="external_cache" path="." />
    <root-path name="root" path="." />
</paths>
"""

existing = file_paths_xml.read_text(encoding="utf-8") if file_paths_xml.exists() else None
if existing != desired:
    file_paths_xml.write_text(desired, encoding="utf-8")
    print(f"Wrote {file_paths_xml}.")
else:
    print(f"{file_paths_xml} is already up to date.")
PY

# ---------------------------------------------------------------------------
# 3. Patch AndroidManifest.xml (Idempotent) — permissions, attrs & providers
# ---------------------------------------------------------------------------
echo "==> Ensuring permissions, attributes, and providers in $MANIFEST_PATH..."
python3 - "$MANIFEST_PATH" <<'PY'
import re
import sys
from pathlib import Path

manifest_path = Path(sys.argv[1])
content = manifest_path.read_text(encoding="utf-8")
original = content

permissions = [
    (
        "android.permission.INTERNET",
        '<uses-permission android:name="android.permission.INTERNET" />',
    ),
    (
        "android.permission.ACCESS_WIFI_STATE",
        '<uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />',
    ),
    (
        "android.permission.READ_EXTERNAL_STORAGE",
        '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />',
    ),
    (
        "android.permission.WRITE_EXTERNAL_STORAGE",
        '<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" />',
    ),
    (
        "android.permission.MANAGE_EXTERNAL_STORAGE",
        '<uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" tools:ignore="ScopedStorage" />',
    ),
    (
        "android.permission.QUERY_ALL_PACKAGES",
        '<uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" tools:ignore="QueryAllPackagesPermission" />',
    ),
    (
        "android.permission.REQUEST_INSTALL_PACKAGES",
        '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
    ),
]

missing_lines = [line for perm, line in permissions if perm not in content]

if missing_lines:
    if any("tools:ignore=" in line for line in missing_lines) and "xmlns:tools=" not in content:
        content = re.sub(
            r"(<manifest\b[^>]*)(>)",
            lambda m: f'{m.group(1)}\n    xmlns:tools="http://schemas.android.com/tools"{m.group(2)}',
            content,
            count=1,
        )

    insertion = "".join(f"    {line}\n" for line in missing_lines)
    if re.search(r"\n[ \t]*<application\b", content):
        content = re.sub(
            r"(\n)([ \t]*<application\b)",
            lambda m: f"{m.group(1)}{insertion}{m.group(2)}",
            content,
            count=1,
        )
    else:
        content = re.sub(
            r"(<manifest\b[^>]*>\s*\n?)",
            lambda m: f"{m.group(1)}{insertion}",
            content,
            count=1,
        )

if "android:requestLegacyExternalStorage=" not in content and "<application" in content:
    content = re.sub(
        r"(<application\b)",
        lambda m: f'{m.group(1)}\n        android:requestLegacyExternalStorage="true"',
        content,
        count=1,
    )

if "android:usesCleartextTraffic=" not in content and "<application" in content:
    content = re.sub(
        r"(<application\b)",
        lambda m: f'{m.group(1)}\n        android:usesCleartextTraffic="true"',
        content,
        count=1,
    )

providers_to_add = []

if "androidx.core.content.FileProvider" not in content:
    providers_to_add.append(
        """        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>"""
    )

if "rikka.shizuku.ShizukuProvider" not in content:
    providers_to_add.append(
        """        <provider
            android:name="rikka.shizuku.ShizukuProvider"
            android:authorities="${applicationId}.shizuku"
            android:multiprocess="false"
            android:enabled="true"
            android:exported="true"
            android:permission="android.permission.INTERACT_ACROSS_USERS_FULL" />"""
    )

if providers_to_add and "</application>" in content:
    provider_block = "\n" + "\n\n".join(providers_to_add) + "\n"
    content = re.sub(
        r"([ \t]*</application>)",
        lambda m: f"{provider_block}{m.group(1)}",
        content,
        count=1,
    )

if content != original:
    manifest_path.write_text(content, encoding="utf-8")
    print("Updated AndroidManifest.xml with permissions, attributes, and providers.")
else:
    print("AndroidManifest.xml already contains all required entries.")
PY

# ---------------------------------------------------------------------------
# 4. Ensure R8/ProGuard keeps Shizuku reflection & @JavascriptInterface bridge
# ---------------------------------------------------------------------------
if [ -f "$PROGUARD_PATH" ]; then
  python3 - "$PROGUARD_PATH" <<'PY'
import sys
from pathlib import Path

proguard_path = Path(sys.argv[1])
content = proguard_path.read_text(encoding="utf-8")
original = content

rules = [
    "-keep class rikka.shizuku.** { *; }",
    "-keepclassmembers class * { @android.webkit.JavascriptInterface <methods>; }",
]

missing = [r for r in rules if r not in content]
if missing:
    suffix = "\n" if content and not content.endswith("\n") else ""
    content = content + suffix + "\n".join(missing) + "\n"

if content != original:
    proguard_path.write_text(content, encoding="utf-8")
    print(f"Updated {proguard_path} with Shizuku and JavascriptInterface keep rules.")
PY
fi

# ---------------------------------------------------------------------------
# 5. Patch MainActivity.kt — fix insets + expose AndroidBridge JS interface
# ---------------------------------------------------------------------------
MAIN_ACTIVITY_PATH="$(find "$APP_DIR/src/main/java" -name "MainActivity.kt" -print -quit || true)"
if [ -n "$MAIN_ACTIVITY_PATH" ] && [ -f "$MAIN_ACTIVITY_PATH" ]; then
  echo "==> Patching $MAIN_ACTIVITY_PATH with WindowInsetsCompat fix & AndroidBridge..."
  python3 - "$MAIN_ACTIVITY_PATH" <<'PY'
import re
import sys
from pathlib import Path

activity_path = Path(sys.argv[1])
original = activity_path.read_text(encoding="utf-8")

pkg_match = re.search(r"^\s*(package\s+[^\r\n]+)", original, re.MULTILINE)
package_line = pkg_match.group(1).strip() if pkg_match else "package dev.rsmanager.app"

has_edge_to_edge = "enableEdgeToEdge" in original
edge_import = "import androidx.activity.enableEdgeToEdge\n" if has_edge_to_edge else ""
edge_call = "        enableEdgeToEdge()\n" if has_edge_to_edge else ""

template = r"""__PACKAGE_LINE__

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
__EDGE_IMPORT__import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.io.File
import java.util.Locale

class MainActivity : TauriActivity() {
    companion object {
        private const val STORAGE_PERMISSION_REQUEST_CODE = 1001
        private const val SHIZUKU_PERMISSION_REQUEST_CODE = 1002
    }

    private val shizukuPermissionListener =
        Shizuku.OnRequestPermissionResultListener { _, _ -> }

    override fun onCreate(savedInstanceState: Bundle?) {
__EDGE_CALL__        super.onCreate(savedInstanceState)

        applyInitialSystemBarStyle()
        installWindowInsetsHandler()

        try {
            Shizuku.addRequestPermissionResultListener(shizukuPermissionListener)
        } catch (_: Throwable) {
        }

        requestStoragePermissionsIfNeeded()
    }

    override fun onDestroy() {
        try {
            Shizuku.removeRequestPermissionResultListener(shizukuPermissionListener)
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")
    }

    private fun applyInitialSystemBarStyle() {
        try {
            val isNight =
                (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                    Configuration.UI_MODE_NIGHT_YES
            val initialBg = Color.parseColor(if (isNight) "#1C2026" else "#F0F4F9")
            window.decorView.setBackgroundColor(initialBg)
            @Suppress("DEPRECATION")
            run {
                window.statusBarColor = initialBg
                window.navigationBarColor = initialBg
            }
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.isAppearanceLightStatusBars = !isNight
            controller.isAppearanceLightNavigationBars = !isNight
        } catch (_: Throwable) {
        }
    }

    private fun installWindowInsetsHandler() {
        val rootView: View? = findViewById(android.R.id.content)
        if (rootView != null) {
            ViewCompat.setOnApplyWindowInsetsListener(rootView) { view, windowInsets ->
                val bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
                )
                val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
                view.setPadding(
                    bars.left,
                    bars.top,
                    bars.right,
                    maxOf(bars.bottom, ime.bottom)
                )
                WindowInsetsCompat.CONSUMED
            }
            ViewCompat.requestApplyInsets(rootView)
        }
    }

    private fun requestStoragePermissionsIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (!Environment.isExternalStorageManager()) {
                try {
                    val intent = Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:$packageName")
                    )
                    startActivity(intent)
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    } catch (_: Exception) {
                    }
                }
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val missing = arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ).filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (missing.isNotEmpty()) {
                requestPermissions(missing.toTypedArray(), STORAGE_PERMISSION_REQUEST_CODE)
            }
        }
    }

    private fun colorResToHex(resId: Int): String {
        val colorInt = ContextCompat.getColor(this, resId)
        return String.format(Locale.US, "#%06X", 0xFFFFFF and colorInt)
    }

    private fun resolveMimeType(file: File, requestedMime: String?): String {
        val trimmed = requestedMime?.trim().orEmpty()
        if (trimmed.isNotEmpty() && trimmed != "*/*") {
            return trimmed
        }
        val ext = file.extension.lowercase(Locale.US)
        if (ext.isNotEmpty()) {
            val detected = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            if (!detected.isNullOrBlank()) {
                return detected
            }
        }
        return "*/*"
    }

    private fun isShizukuPermissionGranted(): Boolean {
        return try {
            Shizuku.pingBinder() &&
                !Shizuku.isPreV11() &&
                Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        } catch (_: Throwable) {
            false
        }
    }

    private fun runShizukuShell(command: String): Triple<Int, String, String> {
        if (!Shizuku.pingBinder()) {
            return Triple(-1, "", "Shizuku service is not running")
        }
        if (Shizuku.isPreV11() || Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            return Triple(-1, "", "Shizuku permission is not granted")
        }
        val newProcessMethod = Shizuku::class.java.getDeclaredMethod(
            "newProcess",
            Array<String>::class.java,
            Array<String>::class.java,
            String::class.java
        )
        newProcessMethod.isAccessible = true
        val process = newProcessMethod.invoke(
            null,
            arrayOf("sh", "-c", command),
            null,
            null
        ) as Process

        val stderrBuf = StringBuilder()
        val stderrThread = Thread {
            try {
                process.errorStream.bufferedReader().use { reader ->
                    stderrBuf.append(reader.readText())
                }
            } catch (_: Throwable) {
            }
        }
        stderrThread.start()

        val stdout = try {
            process.inputStream.bufferedReader().use { it.readText() }
        } catch (_: Throwable) {
            ""
        }

        val exitCode = process.waitFor()
        stderrThread.join(2000)
        return Triple(exitCode, stdout, stderrBuf.toString())
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun getSystemMaterialYouColors(): String {
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    JSONObject()
                        .put("available", true)
                        .put("seed", colorResToHex(android.R.color.system_accent1_500))
                        .put("accent1_200", colorResToHex(android.R.color.system_accent1_200))
                        .put("accent1_600", colorResToHex(android.R.color.system_accent1_600))
                        .put("accent2_500", colorResToHex(android.R.color.system_accent2_500))
                        .put("accent3_500", colorResToHex(android.R.color.system_accent3_500))
                        .put("neutral1_900", colorResToHex(android.R.color.system_neutral1_900))
                        .put("neutral1_50", colorResToHex(android.R.color.system_neutral1_50))
                        .toString()
                } else {
                    JSONObject().put("available", false).toString()
                }
            } catch (_: Throwable) {
                JSONObject().put("available", false).toString()
            }
        }

        @JavascriptInterface
        fun setSystemBarStyle(topBgHex: String?, navBgHex: String?, isLight: Boolean) {
            val topHex = topBgHex?.trim().orEmpty()
            val navHex = navBgHex?.trim().orEmpty().ifEmpty { topHex }
            if (topHex.isEmpty()) return

            runOnUiThread {
                try {
                    val topColor = Color.parseColor(topHex)
                    val navColor = Color.parseColor(navHex)
                    window.decorView.setBackgroundColor(topColor)
                    @Suppress("DEPRECATION")
                    run {
                        window.statusBarColor = topColor
                        window.navigationBarColor = navColor
                    }
                    val controller = WindowInsetsControllerCompat(window, window.decorView)
                    controller.isAppearanceLightStatusBars = isLight
                    controller.isAppearanceLightNavigationBars = isLight
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun installApk(apkPath: String?, useShizuku: Boolean): String {
            return try {
                val path = apkPath?.trim().orEmpty()
                if (path.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "APK path is empty")
                        .toString()
                }
                val apkFile = File(path)
                if (!apkFile.exists()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "APK file not found: $path")
                        .toString()
                }

                if (useShizuku && isShizukuPermissionGranted()) {
                    val escapedPath = "'" + path.replace("'", "'\\''") + "'"
                    var (exitCode, stdout, stderr) = runShizukuShell("pm install -r $escapedPath")
                    if (exitCode != 0 && apkFile.canRead()) {
                        val streamed = runShizukuShell(
                            "cat $escapedPath | pm install -r -S ${apkFile.length()}"
                        )
                        if (streamed.first == 0) {
                            exitCode = streamed.first
                            stdout = streamed.second
                            stderr = streamed.third
                        }
                    }
                    val output = listOf(stdout.trim(), stderr.trim())
                        .filter { it.isNotEmpty() }
                        .joinToString("\n")
                    return if (exitCode == 0) {
                        JSONObject()
                            .put("ok", true)
                            .put("method", "shizuku")
                            .put("output", output)
                            .toString()
                    } else {
                        JSONObject()
                            .put("ok", false)
                            .put("method", "shizuku")
                            .put("output", output)
                            .put("error", output.ifEmpty { "pm install exited with code $exitCode" })
                            .toString()
                    }
                }

                val uri = FileProvider.getUriForFile(
                    this@MainActivity,
                    "$packageName.fileprovider",
                    apkFile
                )
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(intent)
                JSONObject()
                    .put("ok", true)
                    .put("method", "intent")
                    .toString()
            } catch (e: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", e.message ?: e.javaClass.simpleName)
                    .toString()
            }
        }

        @JavascriptInterface
        fun openWithSystem(filePath: String?, mimeType: String?): String {
            return try {
                val path = filePath?.trim().orEmpty()
                if (path.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "File path is empty")
                        .toString()
                }
                val file = File(path)
                if (!file.exists()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "File not found: $path")
                        .toString()
                }
                val uri = FileProvider.getUriForFile(
                    this@MainActivity,
                    "$packageName.fileprovider",
                    file
                )
                val resolvedMime = resolveMimeType(file, mimeType)
                val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, resolvedMime)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(viewIntent, file.name).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(chooser)
                JSONObject().put("ok", true).toString()
            } catch (e: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", e.message ?: e.javaClass.simpleName)
                    .toString()
            }
        }

        @JavascriptInterface
        fun shareFiles(pathsJson: String?): String {
            return try {
                val raw = pathsJson?.trim().orEmpty()
                if (raw.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "No file paths provided")
                        .toString()
                }
                val arr = JSONArray(raw)
                val uris = ArrayList<Uri>()
                val files = ArrayList<File>()
                for (i in 0 until arr.length()) {
                    val p = arr.optString(i, "").trim()
                    if (p.isEmpty()) continue
                    val file = File(p)
                    if (file.exists() && file.isFile) {
                        val uri = FileProvider.getUriForFile(
                            this@MainActivity,
                            "$packageName.fileprovider",
                            file
                        )
                        uris.add(uri)
                        files.add(file)
                    }
                }
                if (uris.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "No readable files found to share")
                        .toString()
                }

                val shareIntent = if (uris.size == 1) {
                    Intent(Intent.ACTION_SEND).apply {
                        type = resolveMimeType(files[0], null)
                        putExtra(Intent.EXTRA_STREAM, uris[0])
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                } else {
                    Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                        type = "*/*"
                        putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                }

                val chooser = Intent.createChooser(shareIntent, "Share").apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(chooser)
                JSONObject().put("ok", true).toString()
            } catch (e: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", e.message ?: e.javaClass.simpleName)
                    .toString()
            }
        }

        @JavascriptInterface
        fun listInstalledAppsNative(): String {
            return try {
                val apps = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    packageManager.getInstalledApplications(
                        PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong())
                    )
                } else {
                    @Suppress("DEPRECATION")
                    packageManager.getInstalledApplications(PackageManager.GET_META_DATA)
                }

                val entries = apps.map { appInfo ->
                    val label = try {
                        packageManager.getApplicationLabel(appInfo).toString()
                    } catch (_: Throwable) {
                        appInfo.packageName
                    }
                    val apkPath = appInfo.publicSourceDir ?: appInfo.sourceDir ?: ""
                    val size = if (apkPath.isNotEmpty()) {
                        try {
                            val f = File(apkPath)
                            if (f.exists()) f.length() else 0L
                        } catch (_: Throwable) {
                            0L
                        }
                    } else {
                        0L
                    }
                    val isSystem = (appInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0
                    JSONObject()
                        .put("package_name", appInfo.packageName)
                        .put("label", label)
                        .put("apk_path", apkPath)
                        .put("size", size)
                        .put("is_system", isSystem)
                }.sortedWith(
                    compareBy<JSONObject>(
                        { it.optBoolean("is_system", false) },
                        { it.optString("label", "").lowercase(Locale.US) }
                    )
                )

                val result = JSONArray()
                for (entry in entries) {
                    result.put(entry)
                }
                result.toString()
            } catch (_: Throwable) {
                "[]"
            }
        }

        @JavascriptInterface
        fun getShizukuStatus(): String {
            return try {
                val binderAlive = try {
                    Shizuku.pingBinder()
                } catch (_: Throwable) {
                    false
                }
                var version = -1
                var permissionGranted = false
                var uid = -1
                if (binderAlive) {
                    version = try {
                        Shizuku.getVersion()
                    } catch (_: Throwable) {
                        -1
                    }
                    permissionGranted = try {
                        !Shizuku.isPreV11() &&
                            Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
                    } catch (_: Throwable) {
                        false
                    }
                    uid = try {
                        Shizuku.getUid()
                    } catch (_: Throwable) {
                        -1
                    }
                }
                JSONObject()
                    .put("available", true)
                    .put("binder_alive", binderAlive)
                    .put("permission_granted", permissionGranted)
                    .put("uid", uid)
                    .put("version", version)
                    .toString()
            } catch (e: Throwable) {
                JSONObject()
                    .put("available", false)
                    .put("binder_alive", false)
                    .put("permission_granted", false)
                    .put("uid", -1)
                    .put("version", -1)
                    .put("error", e.message ?: e.javaClass.simpleName)
                    .toString()
            }
        }

        @JavascriptInterface
        fun requestShizukuPermission(): Boolean {
            return try {
                if (!Shizuku.pingBinder() || Shizuku.isPreV11()) {
                    false
                } else if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
                    true
                } else {
                    Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE)
                    true
                }
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun execShizukuCommand(command: String?): String {
            return try {
                val cmd = command?.trim().orEmpty()
                if (cmd.isEmpty()) {
                    return JSONObject()
                        .put("exit_code", -1)
                        .put("stdout", "")
                        .put("stderr", "Command is empty")
                        .toString()
                }
                val (exitCode, stdout, stderr) = runShizukuShell(cmd)
                JSONObject()
                    .put("exit_code", exitCode)
                    .put("stdout", stdout)
                    .put("stderr", stderr)
                    .toString()
            } catch (e: Throwable) {
                JSONObject()
                    .put("exit_code", -1)
                    .put("stdout", "")
                    .put("stderr", e.message ?: e.javaClass.simpleName)
                    .toString()
            }
        }
    }
}
"""

new_content = (
    template.replace("__PACKAGE_LINE__", package_line)
    .replace("__EDGE_IMPORT__", edge_import)
    .replace("__EDGE_CALL__", edge_call)
)

if new_content != original:
    activity_path.write_text(new_content, encoding="utf-8")
    print(f"Updated {activity_path}.")
else:
    print(f"{activity_path} is already up to date.")
PY
else
  echo "Warning: MainActivity.kt not found under $APP_DIR/src/main/java" >&2
fi
