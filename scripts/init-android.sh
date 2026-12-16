#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$ROOT_DIR/crates/rs-tauri"
ANDROID_GEN_DIR="$TAURI_DIR/gen/android"
MANIFEST_PATH="$ANDROID_GEN_DIR/app/src/main/AndroidManifest.xml"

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

echo "==> Ensuring storage, network, and package query permissions in $MANIFEST_PATH..."
python3 - "$MANIFEST_PATH" <<'PY'
import re
import sys
from pathlib import Path

manifest_path = Path(sys.argv[1])
content = manifest_path.read_text(encoding="utf-8")
original = content

permissions = [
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
        "android.permission.INTERNET",
        '<uses-permission android:name="android.permission.INTERNET" />',
    ),
    (
        "android.permission.ACCESS_WIFI_STATE",
        '<uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />',
    ),
    (
        "android.permission.QUERY_ALL_PACKAGES",
        '<uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" tools:ignore="QueryAllPackagesPermission" />',
    ),
]

missing_lines = [line for perm, line in permissions if perm not in content]

if missing_lines:
    if any("tools:ignore=" in line for line in missing_lines) and "xmlns:tools=" not in content:
        content = re.sub(
            r"(<manifest\b[^>]*)(>)",
            r'\1\n    xmlns:tools="http://schemas.android.com/tools"\2',
            content,
            count=1,
        )

    insertion = "".join(f"    {line}\n" for line in missing_lines)
    if re.search(r"\n[ \t]*<application\b", content):
        content = re.sub(
            r"(\n)([ \t]*<application\b)",
            rf"\1{insertion}\2",
            content,
            count=1,
        )
    else:
        content = re.sub(
            r"(<manifest\b[^>]*>\s*\n?)",
            rf"\1{insertion}",
            content,
            count=1,
        )

if "android:requestLegacyExternalStorage=" not in content and "<application" in content:
    content = re.sub(
        r"(<application\b)",
        r'\1\n        android:requestLegacyExternalStorage="true"',
        content,
        count=1,
    )

if "android:usesCleartextTraffic=" not in content and "<application" in content:
    content = re.sub(
        r"(<application\b)",
        r'\1\n        android:usesCleartextTraffic="true"',
        content,
        count=1,
    )

if content != original:
    manifest_path.write_text(content, encoding="utf-8")
    print("Updated AndroidManifest.xml with storage, network, and package query permissions.")
else:
    print("AndroidManifest.xml already contains all required permissions.")
PY

MAIN_ACTIVITY_PATH="$(find "$ANDROID_GEN_DIR/app/src/main/java" -name "MainActivity.kt" -print -quit || true)"
if [ -n "$MAIN_ACTIVITY_PATH" ] && [ -f "$MAIN_ACTIVITY_PATH" ]; then
  echo "==> Patching $MAIN_ACTIVITY_PATH for WindowInsets & storage access prompt..."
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

new_content = f"""{package_line}

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.View
import android.view.WindowInsets
{edge_import}
class MainActivity : TauriActivity() {{
    override fun onCreate(savedInstanceState: Bundle?) {{
{edge_call}        super.onCreate(savedInstanceState)

        window.decorView.setBackgroundColor(Color.parseColor("#0d1117"))

        val rootView: View? = findViewById(android.R.id.content)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && rootView != null) {{
            rootView.setOnApplyWindowInsetsListener {{ view, insets ->
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or
                        WindowInsets.Type.displayCutout() or
                        WindowInsets.Type.ime()
                )
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }}
        }}

        requestStoragePermissionsIfNeeded()
    }}

    private fun requestStoragePermissionsIfNeeded() {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {{
            if (!Environment.isExternalStorageManager()) {{
                try {{
                    val intent = Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:$packageName")
                    )
                    startActivity(intent)
                }} catch (_: Exception) {{
                    try {{
                        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    }} catch (_: Exception) {{
                    }}
                }}
            }}
        }} else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {{
            val missing = arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ).filter {{ checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }}
            if (missing.isNotEmpty()) {{
                requestPermissions(missing.toTypedArray(), 1001)
            }}
        }}
    }}
}}
"""

if new_content != original:
    activity_path.write_text(new_content, encoding="utf-8")
    print(f"Updated {activity_path}.")
else:
    print(f"{activity_path} is already up to date.")
PY
else
  echo "Warning: MainActivity.kt not found under $ANDROID_GEN_DIR/app/src/main/java" >&2
fi
