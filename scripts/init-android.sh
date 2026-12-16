#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$ROOT_DIR/crates/lool-tauri"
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
    cargo tauri android init --ci
  )
else
  echo "==> Android project already exists at $ANDROID_GEN_DIR, skipping init."
fi

if [ ! -f "$MANIFEST_PATH" ]; then
  echo "Error: Expected AndroidManifest.xml not found at $MANIFEST_PATH" >&2
  exit 1
fi

echo "==> Ensuring storage permissions in $MANIFEST_PATH..."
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

if content != original:
    manifest_path.write_text(content, encoding="utf-8")
    print("Updated AndroidManifest.xml with external storage permissions.")
else:
    print("AndroidManifest.xml already contains required external storage permissions.")
PY
