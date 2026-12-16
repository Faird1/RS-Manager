#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$ROOT_DIR/crates/rs-tauri"
DEFAULT_ANDROID_GEN_DIR="$TAURI_DIR/gen/android"
ANDROID_GEN_DIR_CUSTOM=0
if [ -n "${ANDROID_GEN_DIR:-}" ]; then
  ANDROID_GEN_DIR_CUSTOM=1
  while [ "${ANDROID_GEN_DIR}" != "/" ] && [ "${ANDROID_GEN_DIR%/}" != "${ANDROID_GEN_DIR}" ]; do
    ANDROID_GEN_DIR="${ANDROID_GEN_DIR%/}"
  done
  case "$ANDROID_GEN_DIR" in
    -*|\(*|\)*|\!*|,*) ANDROID_GEN_DIR="./$ANDROID_GEN_DIR" ;;
  esac
else
  ANDROID_GEN_DIR="$DEFAULT_ANDROID_GEN_DIR"
fi
APP_DIR="${ANDROID_GEN_DIR%/}/app"
GRADLE_PATH="$APP_DIR/build.gradle.kts"
MANIFEST_PATH="$APP_DIR/src/main/AndroidManifest.xml"
RES_XML_DIR="$APP_DIR/src/main/res/xml"
PROGUARD_PATH="$APP_DIR/proguard-rules.pro"

if [ -z "${NDK_HOME:-}" ]; then
  if [ -n "${ANDROID_NDK_HOME:-}" ]; then
    export NDK_HOME="$ANDROID_NDK_HOME"
  elif [ -n "${ANDROID_NDK_LATEST_HOME:-}" ]; then
    export NDK_HOME="$ANDROID_NDK_LATEST_HOME"
  elif [ -n "${ANDROID_HOME:-}" ] && [ -d "${ANDROID_HOME%/}/ndk" ]; then
    NDK_ROOT="${ANDROID_HOME%/}/ndk"
    case "$NDK_ROOT" in
      -*|\(*|\)*|\!*|,*) NDK_ROOT="./$NDK_ROOT" ;;
    esac
    latest_ndk="$(find "$NDK_ROOT" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1 || true)"
    if [ -n "$latest_ndk" ]; then
      export NDK_HOME="$latest_ndk"
    fi
  fi
fi

if [ ! -d "$ANDROID_GEN_DIR" ]; then
  if [ "$ANDROID_GEN_DIR_CUSTOM" -eq 1 ] && [ "$ANDROID_GEN_DIR" != "$DEFAULT_ANDROID_GEN_DIR" ]; then
    echo "Error: Custom ANDROID_GEN_DIR does not exist: $ANDROID_GEN_DIR (refusing to run tauri android init)" >&2
    exit 1
  fi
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


def scan_kotlin_gradle(text: str) -> tuple[str, str]:
    uncommented: list[str] = []
    code_only: list[str] = []
    interp_stack: list[int] = []
    i = 0
    n = len(text)
    in_string = False

    while i < n:
        if in_string:
            c = text[i]
            uncommented.append(c)
            code_only.append(c if c in ("\n", "\r") else " ")
            i += 1
            if c == "\\" and i < n:
                nxt = text[i]
                uncommented.append(nxt)
                code_only.append(nxt if nxt in ("\n", "\r") else " ")
                i += 1
            elif c == "$" and i < n and text[i] == "{":
                uncommented.append("{")
                code_only.append(" ")
                i += 1
                interp_stack.append(1)
                in_string = False
            elif c == '"' or c in ("\n", "\r"):
                in_string = False
            continue

        ch = text[i]
        # Single-line comment: // ...
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            uncommented.append("  ")
            code_only.append("  ")
            i += 2
            while i < n and text[i] not in ("\n", "\r"):
                uncommented.append(" ")
                code_only.append(" ")
                i += 1
            continue
        # Nested block comment: /* ... /* ... */ ... */
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            depth = 1
            uncommented.append("  ")
            code_only.append("  ")
            i += 2
            while i < n and depth > 0:
                if text[i] == "/" and i + 1 < n and text[i + 1] == "*":
                    depth += 1
                    uncommented.append("  ")
                    code_only.append("  ")
                    i += 2
                elif text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    depth -= 1
                    uncommented.append("  ")
                    code_only.append("  ")
                    i += 2
                else:
                    masked = text[i] if text[i] in ("\n", "\r") else " "
                    uncommented.append(masked)
                    code_only.append(masked)
                    i += 1
            continue
        # Triple-quoted raw string: """...""" (mask body while preserving newlines/offsets)
        if text.startswith('"""', i):
            uncommented.append("   ")
            code_only.append("   ")
            i += 3
            while i < n:
                if text.startswith('"""', i):
                    while i + 3 < n and text[i + 3] == '"':
                        uncommented.append(" ")
                        code_only.append(" ")
                        i += 1
                    uncommented.append("   ")
                    code_only.append("   ")
                    i += 3
                    break
                masked = text[i] if text[i] in ("\n", "\r") else " "
                uncommented.append(masked)
                code_only.append(masked)
                i += 1
            continue
        # Standard double-quoted string literal: "..."
        if ch == '"':
            uncommented.append(ch)
            code_only.append(" ")
            i += 1
            in_string = True
            continue
        # Character literal: '.' or '\.' (prevents '"' from opening a string)
        if ch == "'":
            uncommented.append(ch)
            code_only.append(" ")
            i += 1
            while i < n:
                c = text[i]
                uncommented.append(c)
                code_only.append(c if c in ("\n", "\r") else " ")
                i += 1
                if c == "\\" and i < n:
                    nxt = text[i]
                    uncommented.append(nxt)
                    code_only.append(nxt if nxt in ("\n", "\r") else " ")
                    i += 1
                elif c == "'" or c in ("\n", "\r"):
                    break
            continue

        # Track brace depth for active "${...}" string template interpolations
        if interp_stack:
            uncommented.append(ch)
            code_only.append(ch if ch in ("\n", "\r") else " ")
            i += 1
            if ch == "{":
                interp_stack[-1] += 1
            elif ch == "}":
                interp_stack[-1] -= 1
                if interp_stack[-1] == 0:
                    interp_stack.pop()
                    in_string = True
            continue

        uncommented.append(ch)
        code_only.append(ch)
        i += 1

    u_str = "".join(uncommented)
    c_str = "".join(code_only)
    if len(u_str) != n or len(c_str) != n:
        raise AssertionError("Gradle lexical scanner length mismatch")
    return u_str, c_str


uncommented, code_only = scan_kotlin_gradle(content)

shizuku_deps = [
    ("dev.rikka.shizuku:api:", '    implementation("dev.rikka.shizuku:api:13.1.5")'),
    ("dev.rikka.shizuku:provider:", '    implementation("dev.rikka.shizuku:provider:13.1.5")'),
]

missing = [line for key, line in shizuku_deps if key not in uncommented]

if missing:
    insertion = "".join(f"{line}\n" for line in missing)
    match = re.search(r"^dependencies\s*\{", code_only, re.MULTILINE)
    if not match:
        match = re.search(r"^[ \t]*dependencies\s*\{", code_only, re.MULTILINE)
    if not match:
        match = re.search(r"\bdependencies\s*\{", code_only)
    if match:
        brace_end = match.end()
        nl_idx = content.find("\n", brace_end)
        cr_idx = content.find("\r", brace_end)
        if nl_idx != -1 and cr_idx != -1:
            line_end = min(nl_idx, cr_idx)
        elif nl_idx != -1:
            line_end = nl_idx
        elif cr_idx != -1:
            line_end = cr_idx
        else:
            line_end = len(content)

        if content[line_end : line_end + 2] == "\r\n":
            after_eol = line_end + 2
        elif line_end < len(content):
            after_eol = line_end + 1
        else:
            after_eol = None

        rest_of_line = content[brace_end:line_end]
        if after_eol is not None and re.fullmatch(r"[ \t]*(?://.*)?", rest_of_line):
            content = content[:after_eol] + insertion + content[after_eol:]
        else:
            content = content[:brace_end] + "\n" + insertion + content[brace_end:]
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
# 2. Write & validate res/xml/*.xml security resources (Idempotent)
# ---------------------------------------------------------------------------
echo "==> Ensuring Android XML security resources in $RES_XML_DIR..."
mkdir -p -- "$RES_XML_DIR"
python3 - "$RES_XML_DIR" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

res_xml_dir = Path(sys.argv[1])

resources = {
    "file_paths.xml": """<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-path name="external" path="." />
    <external-files-path name="external_files" path="." />
    <external-cache-path name="external_cache" path="." />
    <cache-path name="shared" path="shared/" />
</paths>
""",
    "backup_rules.xml": """<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
</full-backup-content>
""",
    "data_extraction_rules.xml": """<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="root" path="." />
        <exclude domain="file" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="external" path="." />
    </cloud-backup>
    <device-transfer>
        <exclude domain="root" path="." />
        <exclude domain="file" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="external" path="." />
    </device-transfer>
</data-extraction-rules>
""",
    "network_security_config.xml": """<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">localhost</domain>
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">tauri.localhost</domain>
    </domain-config>
</network-security-config>
""",
}

for filename, desired in resources.items():
    ET.fromstring(desired)
    target = res_xml_dir / filename
    existing = target.read_text(encoding="utf-8") if target.exists() else None
    if existing != desired:
        target.write_text(desired, encoding="utf-8")
        print(f"Wrote {target}.")
    else:
        print(f"{target} is already up to date.")
PY

# ---------------------------------------------------------------------------
# 3. Patch AndroidManifest.xml (Idempotent, comment-safe & XML-validated)
# ---------------------------------------------------------------------------
echo "==> Ensuring permissions, attributes, and providers in $MANIFEST_PATH..."
python3 - "$MANIFEST_PATH" <<'PY'
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ANDROID_NS = "http://schemas.android.com/apk/res/android"
TOOLS_NS = "http://schemas.android.com/tools"
ATTR_ITER_RE = re.compile(r'([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')')


def mask_non_markup(xml_text: str) -> str:
    def _blank(m: re.Match) -> str:
        return re.sub(r"[^\n]", " ", m.group(0))

    return re.sub(
        r"<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>",
        _blank,
        xml_text,
        flags=re.DOTALL,
    )


def find_tag_spans(xml_text: str, tag_name: str) -> list[tuple[int, int]]:
    masked = mask_non_markup(xml_text)
    pattern = re.compile(
        rf"<{re.escape(tag_name)}(?=[\s/>])(?:[^<>\"']|\"[^\"]*\"|'[^']*')*/?>",
        flags=re.DOTALL,
    )
    return [(m.start(), m.end()) for m in pattern.finditer(masked)]


def parse_tag_attrs(tag_text: str, tag_name: str) -> dict[str, tuple[str, int, int]]:
    attrs: dict[str, tuple[str, int, int]] = {}
    for m in ATTR_ITER_RE.finditer(tag_text, len(tag_name) + 1):
        val = m.group(2) if m.group(2) is not None else m.group(3)
        attrs[m.group(1)] = (val, m.start(), m.end())
    return attrs


def upsert_attr_in_tag(
    xml_text: str,
    start: int,
    end: int,
    tag_name: str,
    attr_name: str,
    desired_val: str,
    multiline_indent: str | None = None,
) -> str:
    tag_text = xml_text[start:end]
    attrs = parse_tag_attrs(tag_text, tag_name)
    if attr_name in attrs:
        cur_val, a_start, a_end = attrs[attr_name]
        if cur_val == desired_val:
            return xml_text
        new_tag = tag_text[:a_start] + f'{attr_name}="{desired_val}"' + tag_text[a_end:]
        return xml_text[:start] + new_tag + xml_text[end:]
    closing = "/>" if tag_text.endswith("/>") else ">"
    body = tag_text[: -len(closing)].rstrip()
    sep = f"\n{multiline_indent}" if multiline_indent is not None else " "
    suffix = f" {closing}" if closing == "/>" else closing
    new_tag = f'{body}{sep}{attr_name}="{desired_val}"{suffix}'
    return xml_text[:start] + new_tag + xml_text[end:]


def safe_insert_before(
    content: str,
    tag_start: int,
    block: str,
    fallback_indent: str = "    ",
) -> str:
    masked = mask_non_markup(content)
    line_start = content.rfind("\n", 0, tag_start) + 1
    prefix = content[line_start:tag_start]
    if prefix.strip(" \t") == "" and masked[line_start:tag_start] == prefix:
        return content[:line_start] + block + content[line_start:]
    return content[:tag_start] + "\n" + block + fallback_indent + content[tag_start:]


manifest_path = Path(sys.argv[1])
content = manifest_path.read_text(encoding="utf-8")
original = content

# Validate input XML before patching
ET.fromstring(content)

permissions: list[tuple[str, dict[str, str]]] = [
    ("android.permission.INTERNET", {}),
    ("android.permission.ACCESS_WIFI_STATE", {}),
    ("android.permission.READ_EXTERNAL_STORAGE", {"android:maxSdkVersion": "32"}),
    ("android.permission.WRITE_EXTERNAL_STORAGE", {"android:maxSdkVersion": "29"}),
    ("android.permission.MANAGE_EXTERNAL_STORAGE", {"tools:ignore": "ScopedStorage"}),
    ("android.permission.QUERY_ALL_PACKAGES", {"tools:ignore": "QueryAllPackagesPermission"}),
    ("android.permission.REQUEST_INSTALL_PACKAGES", {}),
]
perm_required_attrs = {name: extra for name, extra in permissions}

# Upgrade any existing active <uses-permission> tags (in reverse span order to preserve offsets)
existing_perms: set[str] = set()
perm_spans = find_tag_spans(content, "uses-permission")
for start, end in reversed(perm_spans):
    attrs = parse_tag_attrs(content[start:end], "uses-permission")
    name_entry = attrs.get("android:name")
    if not name_entry:
        continue
    perm_name = name_entry[0]
    existing_perms.add(perm_name)
    required_extra = perm_required_attrs.get(perm_name)
    if required_extra:
        cur_end = end
        for attr_name, desired_val in required_extra.items():
            before_len = len(content)
            content = upsert_attr_in_tag(
                content, start, cur_end, "uses-permission", attr_name, desired_val
            )
            cur_end += len(content) - before_len

missing_lines: list[str] = []
for perm_name, extra_attrs in permissions:
    if perm_name not in existing_perms:
        extra_str = "".join(f' {k}="{v}"' for k, v in extra_attrs.items())
        missing_lines.append(f'<uses-permission android:name="{perm_name}"{extra_str} />')

if missing_lines:
    insertion = "".join(f"    {line}\n" for line in missing_lines)
    app_spans = find_tag_spans(content, "application")
    if app_spans:
        content = safe_insert_before(content, app_spans[0][0], insertion, fallback_indent="    ")
    else:
        manifest_spans = find_tag_spans(content, "manifest")
        if not manifest_spans:
            raise ValueError("No active <manifest> element found in AndroidManifest.xml")
        insert_pos = manifest_spans[0][1]
        content = content[:insert_pos] + "\n" + insertion + content[insert_pos:]

# Ensure xmlns:tools is declared on active <manifest> whenever tools:* is used
if re.search(r"\btools:[A-Za-z_]", mask_non_markup(content)):
    manifest_spans = find_tag_spans(content, "manifest")
    if not manifest_spans:
        raise ValueError("No active <manifest> element found in AndroidManifest.xml")
    m_start, m_end = manifest_spans[0]
    content = upsert_attr_in_tag(
        content,
        m_start,
        m_end,
        "manifest",
        "xmlns:tools",
        TOOLS_NS,
        multiline_indent="    ",
    )

# Enforce security attributes on active <application>
app_spans = find_tag_spans(content, "application")
if not app_spans:
    raise ValueError("No active <application> element found in AndroidManifest.xml")

# Downgrade any pre-existing literal android:usesCleartextTraffic="true" -> "false"
# while preserving "${usesCleartextTraffic}", "false", or absence.
app_start, app_end = app_spans[0]
app_attrs = parse_tag_attrs(content[app_start:app_end], "application")
cleartext_entry = app_attrs.get("android:usesCleartextTraffic")
if cleartext_entry is not None and cleartext_entry[0].strip().lower() == "true":
    content = upsert_attr_in_tag(
        content,
        app_start,
        app_end,
        "application",
        "android:usesCleartextTraffic",
        "false",
        multiline_indent="        ",
    )

required_app_attrs = [
    ("android:requestLegacyExternalStorage", "true"),
    ("android:allowBackup", "false"),
    ("android:fullBackupContent", "@xml/backup_rules"),
    ("android:dataExtractionRules", "@xml/data_extraction_rules"),
    ("android:networkSecurityConfig", "@xml/network_security_config"),
]
for attr_name, desired_val in required_app_attrs:
    app_spans = find_tag_spans(content, "application")
    app_start, app_end = app_spans[0]
    content = upsert_attr_in_tag(
        content,
        app_start,
        app_end,
        "application",
        attr_name,
        desired_val,
        multiline_indent="        ",
    )

# Ensure FileProvider and ShizukuProvider are present as active <provider> elements
active_providers: set[str] = set()
for p_start, p_end in find_tag_spans(content, "provider"):
    p_attrs = parse_tag_attrs(content[p_start:p_end], "provider")
    name_entry = p_attrs.get("android:name")
    if name_entry:
        active_providers.add(name_entry[0])

providers_to_add: list[str] = []

if "androidx.core.content.FileProvider" not in active_providers:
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

if "rikka.shizuku.ShizukuProvider" not in active_providers:
    providers_to_add.append(
        """        <provider
            android:name="rikka.shizuku.ShizukuProvider"
            android:authorities="${applicationId}.shizuku"
            android:multiprocess="false"
            android:enabled="true"
            android:exported="true"
            android:permission="android.permission.INTERACT_ACROSS_USERS_FULL" />"""
    )

if providers_to_add:
    close_match = re.search(r"</application\s*>", mask_non_markup(content))
    if not close_match:
        raise ValueError("No active </application> closing tag found in AndroidManifest.xml")
    provider_block = "\n" + "\n\n".join(providers_to_add) + "\n"
    content = safe_insert_before(content, close_match.start(), provider_block, fallback_indent="    ")

# Pre-write XML syntax & semantic invariant validation
root = ET.fromstring(content)
if root.tag != "manifest":
    raise ValueError(f"Expected <manifest> root element, got <{root.tag}>")

app_el = root.find("application")
if app_el is None:
    raise ValueError("Validated AndroidManifest.xml missing <application>")

a_ns = f"{{{ANDROID_NS}}}"
t_ns = f"{{{TOOLS_NS}}}"

expected_app_invariants = {
    f"{a_ns}allowBackup": "false",
    f"{a_ns}fullBackupContent": "@xml/backup_rules",
    f"{a_ns}dataExtractionRules": "@xml/data_extraction_rules",
    f"{a_ns}networkSecurityConfig": "@xml/network_security_config",
    f"{a_ns}requestLegacyExternalStorage": "true",
}
for k, expected_v in expected_app_invariants.items():
    actual_v = app_el.attrib.get(k)
    if actual_v != expected_v:
        raise ValueError(f"Manifest invariant failed for {k}: expected {expected_v!r}, got {actual_v!r}")

cleartext_val = app_el.attrib.get(f"{a_ns}usesCleartextTraffic")
if cleartext_val is not None and cleartext_val.strip().lower() == "true":
    raise ValueError("Manifest invariant failed: android:usesCleartextTraffic must not be 'true'")

perm_elements = root.findall("uses-permission")
perm_names_found = {el.attrib.get(f"{a_ns}name") for el in perm_elements}
for req_perm, _ in permissions:
    if req_perm not in perm_names_found:
        raise ValueError(f"Manifest invariant failed: missing permission {req_perm}")

for el in perm_elements:
    pname = el.attrib.get(f"{a_ns}name")
    if pname == "android.permission.READ_EXTERNAL_STORAGE":
        if el.attrib.get(f"{a_ns}maxSdkVersion") != "32":
            raise ValueError("Manifest invariant failed: READ_EXTERNAL_STORAGE must have maxSdkVersion='32'")
    elif pname == "android.permission.WRITE_EXTERNAL_STORAGE":
        if el.attrib.get(f"{a_ns}maxSdkVersion") != "29":
            raise ValueError("Manifest invariant failed: WRITE_EXTERNAL_STORAGE must have maxSdkVersion='29'")
    elif pname == "android.permission.MANAGE_EXTERNAL_STORAGE":
        if el.attrib.get(f"{t_ns}ignore") != "ScopedStorage":
            raise ValueError("Manifest invariant failed: MANAGE_EXTERNAL_STORAGE missing tools:ignore='ScopedStorage'")
    elif pname == "android.permission.QUERY_ALL_PACKAGES":
        if el.attrib.get(f"{t_ns}ignore") != "QueryAllPackagesPermission":
            raise ValueError("Manifest invariant failed: QUERY_ALL_PACKAGES missing tools:ignore='QueryAllPackagesPermission'")

all_providers = app_el.findall("provider")
fp_providers = [
    el for el in all_providers if el.attrib.get(f"{a_ns}name") == "androidx.core.content.FileProvider"
]
if len(fp_providers) != 1:
    raise ValueError(
        f"Manifest invariant failed: expected exactly 1 androidx.core.content.FileProvider, found {len(fp_providers)}"
    )
fp = fp_providers[0]
if fp.attrib.get(f"{a_ns}exported") != "false" or fp.attrib.get(f"{a_ns}grantUriPermissions") != "true":
    raise ValueError("Manifest invariant failed: FileProvider attributes mismatch")
fp_meta_entries = [
    md
    for md in fp.findall("meta-data")
    if md.attrib.get(f"{a_ns}name") == "android.support.FILE_PROVIDER_PATHS"
]
if (
    len(fp_meta_entries) != 1
    or fp_meta_entries[0].attrib.get(f"{a_ns}resource") != "@xml/file_paths"
):
    raise ValueError(
        "Manifest invariant failed: FileProvider must declare "
        "android.support.FILE_PROVIDER_PATHS with android:resource='@xml/file_paths'"
    )

sp_providers = [
    el for el in all_providers if el.attrib.get(f"{a_ns}name") == "rikka.shizuku.ShizukuProvider"
]
if len(sp_providers) != 1:
    raise ValueError(
        f"Manifest invariant failed: expected exactly 1 rikka.shizuku.ShizukuProvider, found {len(sp_providers)}"
    )
sp = sp_providers[0]
for k, expected_v in (
    (f"{a_ns}exported", "true"),
    (f"{a_ns}multiprocess", "false"),
    (f"{a_ns}enabled", "true"),
    (f"{a_ns}permission", "android.permission.INTERACT_ACROSS_USERS_FULL"),
):
    if sp.attrib.get(k) != expected_v:
        raise ValueError(f"Manifest invariant failed: ShizukuProvider {k} expected {expected_v!r}")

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
import re
import sys
from pathlib import Path

proguard_path = Path(sys.argv[1])
content = proguard_path.read_text(encoding="utf-8")
original = content

active_rule_set = {
    re.sub(r"\s+", " ", stripped)
    for line in content.splitlines()
    if (stripped := line.split("#", 1)[0].strip())
}

rules = [
    "-keepattributes *Annotation*",
    "-keep class rikka.shizuku.** { *; }",
    "-keepclassmembers class * { @android.webkit.JavascriptInterface <methods>; }",
]

missing = [r for r in rules if re.sub(r"\s+", " ", r.strip()) not in active_rule_set]
if missing:
    suffix = "\n" if content and not content.endswith("\n") else ""
    content = content + suffix + "\n".join(missing) + "\n"

if content != original:
    proguard_path.write_text(content, encoding="utf-8")
    print(f"Updated {proguard_path} with Shizuku and JavascriptInterface keep rules.")
else:
    print(f"{proguard_path} already contains required keep rules.")
PY
fi

# ---------------------------------------------------------------------------
# 5. Patch MainActivity.kt — fix insets + hardened AndroidBridge JS interface
# ---------------------------------------------------------------------------
MAIN_ACTIVITY_PATH=""
if [ -d "$APP_DIR/src/main/java" ]; then
  MAIN_ACTIVITY_PATH="$(find "$APP_DIR/src/main/java" -type f -name "MainActivity.kt" -print -quit)"
fi
if [ -z "$MAIN_ACTIVITY_PATH" ] && [ -d "$APP_DIR/src/main/kotlin" ]; then
  MAIN_ACTIVITY_PATH="$(find "$APP_DIR/src/main/kotlin" -type f -name "MainActivity.kt" -print -quit)"
fi
if [ -n "$MAIN_ACTIVITY_PATH" ] && [ -f "$MAIN_ACTIVITY_PATH" ]; then
  echo "==> Patching $MAIN_ACTIVITY_PATH with WindowInsetsCompat fix & hardened AndroidBridge..."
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
import android.content.ClipData
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebSettings
import android.webkit.WebView
__EDGE_IMPORT__import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.lang.reflect.InvocationTargetException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class MainActivity : TauriActivity() {
    companion object {
        private const val STORAGE_PERMISSION_REQUEST_CODE = 1001
        private const val SHIZUKU_PERMISSION_REQUEST_CODE = 1002
        private const val BRIDGE_ORIGIN_TIMEOUT_MS = 500L
        private const val SHIZUKU_TIMEOUT_MS = 30_000L
        private const val SHIZUKU_INSTALL_TIMEOUT_MS = 60_000L
        private const val SHIZUKU_MAX_OUTPUT_BYTES = 1_048_576
        private const val MAX_STAGE_FILE_BYTES = 512L * 1024L * 1024L
        private const val STAGED_FILE_TTL_MS = 3_600_000L
        private const val MAX_SHARE_FILES = 64
        private const val MAX_SHARE_JSON_CHARS = 262_144
        private const val SHARED_STAGING_DIR_NAME = "shared"
        private const val APK_MIME_TYPE = "application/vnd.android.package-archive"

        private val SAFE_MIME_REGEX = Regex("^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+\$")
        private val HEX_COLOR_REGEX = Regex("^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\$")
        private val SAFE_EXT_REGEX = Regex("^[a-z0-9]{1,16}\$")
        private val DEBUG_AUTHORITY_REGEX =
            Regex("^(?:localhost|127\\.0\\.0\\.1)(?::([1-9][0-9]{0,4}))?\$")
    }

    @Volatile
    private var boundWebView: WebView? = null

    private val shizukuPermissionListener =
        Shizuku.OnRequestPermissionResultListener { _, _ -> }

    override fun onCreate(savedInstanceState: Bundle?) {
__EDGE_CALL__        super.onCreate(savedInstanceState)

        cleanupSharedStagingDir()
        applyInitialSystemBarStyle()
        installWindowInsetsHandler()

        try {
            Shizuku.addRequestPermissionResultListener(shizukuPermissionListener)
        } catch (_: Throwable) {
        }

        requestStoragePermissionsIfNeeded()
    }

    override fun onDestroy() {
        val webView = boundWebView
        boundWebView = null
        try {
            webView?.removeJavascriptInterface("AndroidBridge")
        } catch (_: Throwable) {
        }
        try {
            Shizuku.removeRequestPermissionResultListener(shizukuPermissionListener)
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        boundWebView = webView
        hardenWebViewSettings(webView)
        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")
    }

    private fun hardenWebViewSettings(webView: WebView) {
        webView.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            run {
                allowFileAccessFromFileURLs = false
                allowUniversalAccessFromFileURLs = false
            }
            setGeolocationEnabled(false)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                safeBrowsingEnabled = true
            }
        }
    }

    private fun isTrustedBridgeOrigin(): Boolean {
        val webView = boundWebView ?: return false
        val rawUrl: String? = if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                webView.url
            } catch (_: Throwable) {
                null
            }
        } else {
            val urlRef = AtomicReference<String?>(null)
            val latch = CountDownLatch(1)
            try {
                runOnUiThread {
                    try {
                        urlRef.set(boundWebView?.url)
                    } catch (_: Throwable) {
                        urlRef.set(null)
                    } finally {
                        latch.countDown()
                    }
                }
                if (!latch.await(BRIDGE_ORIGIN_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    return false
                }
                urlRef.get()
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            } catch (_: Throwable) {
                return false
            }
        }
        return isAllowedOriginUrl(rawUrl)
    }

    private fun hasControlChars(value: String): Boolean {
        return value.any { it.code < 0x20 || it.code == 0x7F }
    }

    private fun isAllowedOriginUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        if (rawUrl != rawUrl.trim()) return false
        if (hasControlChars(rawUrl)) return false
        val uri = try {
            Uri.parse(rawUrl)
        } catch (_: Throwable) {
            return false
        }
        if (!uri.isHierarchical || uri.isOpaque) return false
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        if (scheme != "http" && scheme != "https") return false
        val encodedAuthority = uri.encodedAuthority ?: return false
        if (uri.userInfo != null ||
            uri.encodedUserInfo != null ||
            encodedAuthority.isEmpty() ||
            encodedAuthority.any { it.isWhitespace() } ||
            encodedAuthority.contains('@') ||
            encodedAuthority.contains('\\') ||
            encodedAuthority.contains('%')
        ) {
            return false
        }
        val authority = encodedAuthority.lowercase(Locale.ROOT)
        val host = uri.host?.lowercase(Locale.ROOT) ?: return false
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        return when (host) {
            "tauri.localhost" -> {
                authority == "tauri.localhost" ||
                    (scheme == "http" && authority == "tauri.localhost:80") ||
                    (scheme == "https" && authority == "tauri.localhost:443")
            }
            "localhost", "127.0.0.1" -> {
                if (!isDebuggable) {
                    false
                } else if (authority != host && !authority.startsWith("$host:")) {
                    false
                } else {
                    val match = DEBUG_AUTHORITY_REGEX.matchEntire(authority) ?: return false
                    val portStr = match.groupValues[1]
                    if (portStr.isEmpty()) {
                        true
                    } else {
                        portStr.toIntOrNull()?.let { it in 1..65535 } == true
                    }
                }
            }
            else -> false
        }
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

    private fun isPathWithin(path: String, base: String): Boolean {
        val normalizedBase = base.trimEnd('/')
        if (normalizedBase.isEmpty()) return false
        return path == normalizedBase || path.startsWith("$normalizedBase/")
    }

    private fun addPathAndCanonical(target: MutableSet<String>, file: File?) {
        if (file == null) return
        val raw = file.path
        if (raw.isNotEmpty()) {
            target.add(raw)
        }
        try {
            val canonical = file.canonicalPath
            if (canonical.isNotEmpty()) {
                target.add(canonical)
            }
        } catch (_: Throwable) {
        }
    }

    private fun isBlockedInternalPath(canonicalPath: String): Boolean {
        val blockedRoots = HashSet<String>()
        applicationInfo?.dataDir?.takeIf { it.isNotBlank() }?.let {
            addPathAndCanonical(blockedRoots, File(it))
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            addPathAndCanonical(blockedRoots, dataDir)
        }
        addPathAndCanonical(blockedRoots, filesDir)
        addPathAndCanonical(blockedRoots, cacheDir)
        addPathAndCanonical(blockedRoots, noBackupFilesDir)
        addPathAndCanonical(blockedRoots, codeCacheDir)
        blockedRoots.add("/data/data/$packageName")
        blockedRoots.add("/proc")
        blockedRoots.add("/sys")
        blockedRoots.add("/dev")

        for (root in blockedRoots) {
            if (isPathWithin(canonicalPath, root)) {
                return true
            }
        }

        val escapedPkg = Regex.escape(packageName)
        val userDataRegex = Regex("^/data/user/\\d+/$escapedPkg(?:/.*)?\$", RegexOption.DOT_MATCHES_ALL)
        val userDeDataRegex = Regex("^/data/user_de/\\d+/$escapedPkg(?:/.*)?\$", RegexOption.DOT_MATCHES_ALL)
        val dataMirrorRegex = Regex(
            "^/data_mirror/data_[cd]e/[^/]+/\\d+/$escapedPkg(?:/.*)?\$",
            RegexOption.DOT_MATCHES_ALL
        )
        return userDataRegex.matches(canonicalPath) ||
            userDeDataRegex.matches(canonicalPath) ||
            dataMirrorRegex.matches(canonicalPath)
    }

    private fun normalizePosixPath(path: String): String {
        val stack = ArrayList<String>()
        for (segment in path.split('/')) {
            when (segment) {
                "", "." -> continue
                ".." -> if (stack.isNotEmpty()) {
                    stack.removeAt(stack.size - 1)
                }
                else -> stack.add(segment)
            }
        }
        return if (stack.isEmpty()) "/" else "/" + stack.joinToString("/")
    }

    private fun resolveSafeShareableFile(rawPath: String?): File? {
        if (rawPath == null || rawPath.indexOf('\u0000') >= 0) {
            return null
        }
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || !trimmed.startsWith("/")) {
            return null
        }
        if (trimmed.split('/').any { it == ".." }) {
            return null
        }
        val normalizedPath = normalizePosixPath(trimmed)
        if (isPathWithin(trimmed, "/proc") ||
            isPathWithin(trimmed, "/sys") ||
            isPathWithin(trimmed, "/dev") ||
            isPathWithin(normalizedPath, "/proc") ||
            isPathWithin(normalizedPath, "/sys") ||
            isPathWithin(normalizedPath, "/dev") ||
            isBlockedInternalPath(normalizedPath)
        ) {
            return null
        }
        val canonical = try {
            File(trimmed).canonicalFile
        } catch (_: IOException) {
            return null
        } catch (_: SecurityException) {
            return null
        }
        val canonicalPath = try {
            canonical.path
        } catch (_: Throwable) {
            return null
        }
        if (!canonicalPath.startsWith("/")) {
            return null
        }
        if (isBlockedInternalPath(canonicalPath)) {
            return null
        }
        if (!canonical.exists() || !canonical.isFile) {
            return null
        }
        return canonical
    }

    private fun cleanupSharedStagingDir() {
        try {
            val sharedDir = File(cacheDir, SHARED_STAGING_DIR_NAME)
            if (sharedDir.exists() && sharedDir.isDirectory) {
                sharedDir.listFiles()?.forEach { child ->
                    try {
                        child.deleteRecursively()
                    } catch (_: Throwable) {
                    }
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun pruneStaleStagedFiles(sharedDir: File) {
        try {
            val cutoff = System.currentTimeMillis() - STAGED_FILE_TTL_MS
            sharedDir.listFiles()?.forEach { child ->
                try {
                    if (child.lastModified() < cutoff) {
                        child.deleteRecursively()
                    }
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun stageFileForSharing(canonicalFile: File): File? {
        val declaredSize = try {
            canonicalFile.length()
        } catch (_: Throwable) {
            return null
        }
        if (declaredSize > MAX_STAGE_FILE_BYTES) {
            return null
        }
        val sharedDir = File(cacheDir, SHARED_STAGING_DIR_NAME)
        if (!sharedDir.exists() && !sharedDir.mkdirs()) {
            return null
        }
        if (!sharedDir.isDirectory) {
            return null
        }
        pruneStaleStagedFiles(sharedDir)

        val rawExt = canonicalFile.extension.lowercase(Locale.ROOT)
        val safeExt = if (SAFE_EXT_REGEX.matches(rawExt)) rawExt else ""
        val stagedName = if (safeExt.isNotEmpty()) {
            "${UUID.randomUUID()}.$safeExt"
        } else {
            UUID.randomUUID().toString()
        }
        val stagedFile = File(sharedDir, stagedName)
        var copySucceeded = false
        try {
            FileInputStream(canonicalFile).use { input ->
                FileOutputStream(stagedFile).use { output ->
                    val buf = ByteArray(65536)
                    var totalBytes = 0L
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        totalBytes += read.toLong()
                        if (totalBytes > MAX_STAGE_FILE_BYTES) {
                            return null
                        }
                        output.write(buf, 0, read)
                    }
                    output.flush()
                }
            }
            copySucceeded = true
            return stagedFile
        } catch (_: Throwable) {
            return null
        } finally {
            if (!copySucceeded) {
                try {
                    stagedFile.delete()
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun obtainShareableUri(canonicalFile: File): Uri? {
        val authority = "$packageName.fileprovider"
        try {
            return FileProvider.getUriForFile(this, authority, canonicalFile)
        } catch (_: IllegalArgumentException) {
            // File is outside configured FileProvider XML roots (e.g. secondary SD or /data/app);
            // stage a bounded copy under cacheDir/shared/ after canonical validation succeeded.
        } catch (_: Throwable) {
            return null
        }
        val stagedFile = stageFileForSharing(canonicalFile) ?: return null
        return try {
            FileProvider.getUriForFile(this, authority, stagedFile)
        } catch (_: Throwable) {
            try {
                stagedFile.delete()
            } catch (_: Throwable) {
            }
            null
        }
    }

    private fun hasZipMagicHeader(file: File): Boolean {
        return try {
            FileInputStream(file).use { input ->
                val header = ByteArray(4)
                var total = 0
                while (total < 4) {
                    val n = input.read(header, total, 4 - total)
                    if (n <= 0) return false
                    total += n
                }
                header[0] == 0x50.toByte() &&
                    header[1] == 0x4B.toByte() &&
                    header[2] == 0x03.toByte() &&
                    header[3] == 0x04.toByte()
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun resolveMimeType(file: File, requestedMime: String?): String {
        val isApkFile = file.name.lowercase(Locale.ROOT).endsWith(".apk")
        if (requestedMime != null && !hasControlChars(requestedMime)) {
            val trimmed = requestedMime.trim()
            if (trimmed.isNotEmpty() && trimmed != "*/*") {
                if (trimmed.length <= 128 && SAFE_MIME_REGEX.matches(trimmed)) {
                    if (!trimmed.equals(APK_MIME_TYPE, ignoreCase = true) || isApkFile) {
                        return trimmed
                    }
                }
            }
        }
        val ext = file.extension.lowercase(Locale.ROOT)
        if (ext.isNotEmpty()) {
            val detected = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            if (!detected.isNullOrBlank() &&
                !hasControlChars(detected) &&
                detected.length <= 128 &&
                SAFE_MIME_REGEX.matches(detected) &&
                (!detected.equals(APK_MIME_TYPE, ignoreCase = true) || isApkFile)
            ) {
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

    private fun terminateProcess(process: Process) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                process.destroyForcibly()
            } else {
                process.destroy()
            }
        } catch (_: Throwable) {
            try {
                process.destroy()
            } catch (_: Throwable) {
            }
        }
    }

    private fun readStreamBounded(stream: InputStream, maxBytes: Int): String {
        val safeMax = maxOf(0, maxBytes)
        val out = ByteArrayOutputStream(minOf(safeMax, 8192))
        var totalStored = 0
        var truncated = false
        val buf = ByteArray(8192)
        try {
            stream.use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    if (totalStored < safeMax) {
                        val toWrite = minOf(read, safeMax - totalStored)
                        out.write(buf, 0, toWrite)
                        totalStored += toWrite
                        if (toWrite < read) {
                            truncated = true
                        }
                    } else {
                        truncated = true
                    }
                }
            }
        } catch (_: Throwable) {
            // Stream closed due to timeout or process termination; return collected output.
        }
        val text = String(out.toByteArray(), Charsets.UTF_8)
        return if (truncated) {
            "$text\n[output truncated at $safeMax bytes]"
        } else {
            text
        }
    }

    private fun runShizukuProcess(
        argv: Array<String>,
        stdinFile: File? = null,
        timeoutMs: Long = SHIZUKU_TIMEOUT_MS,
        maxOutputBytes: Int = SHIZUKU_MAX_OUTPUT_BYTES,
    ): Triple<Int, String, String> {
        if (argv.isEmpty() || argv.any { it.indexOf('\u0000') >= 0 }) {
            return Triple(-1, "", "Invalid command arguments")
        }
        val effectiveTimeoutMs = maxOf(1_000L, timeoutMs)
        val process: Process = try {
            if (!Shizuku.pingBinder()) {
                return Triple(-1, "", "Shizuku service is not running")
            }
            if (Shizuku.isPreV11() ||
                Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED
            ) {
                return Triple(-1, "", "Shizuku permission is not granted")
            }
            val newProcessMethod = Shizuku::class.java.getDeclaredMethod(
                "newProcess",
                Array<String>::class.java,
                Array<String>::class.java,
                String::class.java
            )
            newProcessMethod.isAccessible = true
            newProcessMethod.invoke(null, argv, null, null) as Process
        } catch (e: InvocationTargetException) {
            val cause = e.targetException ?: e
            val reason = when (cause) {
                is SecurityException -> "Shizuku permission denied"
                is IllegalStateException -> "Shizuku service is unavailable"
                else -> "Shizuku execution failed"
            }
            return Triple(-1, "", reason)
        } catch (_: Throwable) {
            return Triple(-1, "", "Shizuku execution failed")
        }

        val stdoutRef = AtomicReference("")
        val stderrRef = AtomicReference("")
        var stdoutThread: Thread? = null
        var stderrThread: Thread? = null
        var stdinThread: Thread? = null

        try {
            stdoutThread = Thread {
                stdoutRef.set(readStreamBounded(process.inputStream, maxOutputBytes))
            }.apply {
                isDaemon = true
                start()
            }

            stderrThread = Thread {
                stderrRef.set(readStreamBounded(process.errorStream, maxOutputBytes))
            }.apply {
                isDaemon = true
                start()
            }

            if (stdinFile != null) {
                stdinThread = Thread {
                    try {
                        FileInputStream(stdinFile).use { input ->
                            process.outputStream.use { output ->
                                val buf = ByteArray(65536)
                                while (true) {
                                    val read = input.read(buf)
                                    if (read <= 0) break
                                    output.write(buf, 0, read)
                                }
                                output.flush()
                            }
                        }
                    } catch (_: Throwable) {
                        try {
                            process.outputStream.close()
                        } catch (_: Throwable) {
                        }
                    }
                }.apply {
                    isDaemon = true
                    start()
                }
            } else {
                try {
                    process.outputStream.close()
                } catch (_: Throwable) {
                }
            }

            val finished = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                process.waitFor(effectiveTimeoutMs, TimeUnit.MILLISECONDS)
            } else {
                val doneLatch = CountDownLatch(1)
                val timedOutFlag = AtomicBoolean(false)
                val watcher = Thread {
                    try {
                        if (!doneLatch.await(effectiveTimeoutMs, TimeUnit.MILLISECONDS)) {
                            timedOutFlag.set(true)
                            terminateProcess(process)
                        }
                    } catch (_: InterruptedException) {
                    }
                }.apply {
                    isDaemon = true
                    start()
                }
                try {
                    process.waitFor()
                } finally {
                    doneLatch.countDown()
                    watcher.interrupt()
                }
                !timedOutFlag.get()
            }

            if (!finished) {
                terminateProcess(process)
                try {
                    process.inputStream.close()
                } catch (_: Throwable) {
                }
                try {
                    process.errorStream.close()
                } catch (_: Throwable) {
                }
                try {
                    process.outputStream.close()
                } catch (_: Throwable) {
                }
                stdoutThread.join(1_000L)
                stderrThread.join(1_000L)
                stdinThread?.join(1_000L)
                val timeoutMsg = "Command timed out after ${effectiveTimeoutMs / 1000L}s"
                val existingErr = stderrRef.get().trim()
                val combinedErr = if (existingErr.isEmpty()) {
                    timeoutMsg
                } else {
                    "$existingErr\n$timeoutMsg"
                }
                return Triple(-1, stdoutRef.get(), combinedErr)
            }

            val exitCode = try {
                process.exitValue()
            } catch (_: Throwable) {
                -1
            }
            stdoutThread.join(1_000L)
            stderrThread.join(1_000L)
            stdinThread?.join(1_000L)
            return Triple(exitCode, stdoutRef.get(), stderrRef.get())
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return Triple(-1, stdoutRef.get(), "Command execution interrupted")
        } catch (_: Throwable) {
            return Triple(-1, "", "Shizuku execution failed")
        } finally {
            terminateProcess(process)
            try {
                process.inputStream.close()
            } catch (_: Throwable) {
            }
            try {
                process.errorStream.close()
            } catch (_: Throwable) {
            }
            try {
                process.outputStream.close()
            } catch (_: Throwable) {
            }
            try {
                stdoutThread?.join(250L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            try {
                stderrThread?.join(250L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            try {
                stdinThread?.join(250L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun getSystemMaterialYouColors(): String {
            if (!isTrustedBridgeOrigin()) {
                return JSONObject().put("available", false).toString()
            }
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
            if (!isTrustedBridgeOrigin()) return
            if (topBgHex == null || hasControlChars(topBgHex)) return
            if (navBgHex != null && hasControlChars(navBgHex)) return
            val topHex = topBgHex.trim()
            if (!HEX_COLOR_REGEX.matches(topHex)) return
            val rawNavHex = navBgHex?.trim().orEmpty()
            val navHex = if (rawNavHex.isEmpty()) topHex else rawNavHex
            if (!HEX_COLOR_REGEX.matches(navHex)) return

            val topColor = try {
                Color.parseColor(topHex)
            } catch (_: IllegalArgumentException) {
                return
            }
            val navColor = try {
                Color.parseColor(navHex)
            } catch (_: IllegalArgumentException) {
                return
            }

            runOnUiThread {
                try {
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
            if (!isTrustedBridgeOrigin()) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Access denied")
                    .toString()
            }
            return try {
                if (apkPath.isNullOrBlank()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "APK path is empty")
                        .toString()
                }
                val canonicalFile = resolveSafeShareableFile(apkPath)
                    ?: return JSONObject()
                        .put("ok", false)
                        .put("error", "Invalid or inaccessible APK file")
                        .toString()

                if (!canonicalFile.name.lowercase(Locale.ROOT).endsWith(".apk") ||
                    !canonicalFile.canRead() ||
                    !hasZipMagicHeader(canonicalFile)
                ) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "Invalid APK file")
                        .toString()
                }

                if (useShizuku && isShizukuPermissionGranted()) {
                    val canonicalPath = canonicalFile.path
                    var (exitCode, stdout, stderr) = runShizukuProcess(
                        argv = arrayOf("pm", "install", "-r", canonicalPath),
                        timeoutMs = SHIZUKU_INSTALL_TIMEOUT_MS,
                    )
                    if (exitCode != 0) {
                        val apkSize = canonicalFile.length()
                        if (apkSize > 0L) {
                            val streamed = runShizukuProcess(
                                argv = arrayOf("pm", "install", "-r", "-S", apkSize.toString()),
                                stdinFile = canonicalFile,
                                timeoutMs = SHIZUKU_INSTALL_TIMEOUT_MS,
                            )
                            if (streamed.first == 0 ||
                                streamed.second.isNotBlank() ||
                                streamed.third.isNotBlank()
                            ) {
                                exitCode = streamed.first
                                stdout = streamed.second
                                stderr = streamed.third
                            }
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
                            .put("error", "APK installation via Shizuku failed (exit code $exitCode)")
                            .toString()
                    }
                }

                val uri = obtainShareableUri(canonicalFile)
                    ?: return JSONObject()
                        .put("ok", false)
                        .put("error", "Unable to prepare APK for installation")
                        .toString()
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, APK_MIME_TYPE)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    clipData = ClipData.newRawUri(canonicalFile.name, uri)
                }
                startActivity(intent)
                JSONObject()
                    .put("ok", true)
                    .put("method", "intent")
                    .toString()
            } catch (_: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", "Failed to install APK")
                    .toString()
            }
        }

        @JavascriptInterface
        fun openWithSystem(filePath: String?, mimeType: String?): String {
            if (!isTrustedBridgeOrigin()) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Access denied")
                    .toString()
            }
            return try {
                if (filePath.isNullOrBlank()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "File path is empty")
                        .toString()
                }
                val canonicalFile = resolveSafeShareableFile(filePath)
                    ?: return JSONObject()
                        .put("ok", false)
                        .put("error", "File is invalid or inaccessible")
                        .toString()

                if (mimeType != null && hasControlChars(mimeType)) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "Invalid MIME type")
                        .toString()
                }
                val rawMime = mimeType?.trim().orEmpty()
                if (rawMime.isNotEmpty() && rawMime != "*/*") {
                    if (rawMime.length > 128 || !SAFE_MIME_REGEX.matches(rawMime)) {
                        return JSONObject()
                            .put("ok", false)
                            .put("error", "Invalid MIME type")
                            .toString()
                    }
                    val isApkFile = canonicalFile.name.lowercase(Locale.ROOT).endsWith(".apk")
                    if (rawMime.equals(APK_MIME_TYPE, ignoreCase = true) && !isApkFile) {
                        return JSONObject()
                            .put("ok", false)
                            .put("error", "Invalid MIME type for file")
                            .toString()
                    }
                }

                val uri = obtainShareableUri(canonicalFile)
                    ?: return JSONObject()
                        .put("ok", false)
                        .put("error", "Unable to share file")
                        .toString()
                val resolvedMime = resolveMimeType(canonicalFile, rawMime)
                val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, resolvedMime)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    clipData = ClipData.newRawUri(canonicalFile.name, uri)
                }
                val chooser = Intent.createChooser(viewIntent, canonicalFile.name).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(chooser)
                JSONObject().put("ok", true).toString()
            } catch (_: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", "Unable to open file")
                    .toString()
            }
        }

        @JavascriptInterface
        fun shareFiles(pathsJson: String?): String {
            if (!isTrustedBridgeOrigin()) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Access denied")
                    .toString()
            }
            return try {
                val raw = pathsJson?.trim().orEmpty()
                if (raw.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "No file paths provided")
                        .toString()
                }
                if (raw.length > MAX_SHARE_JSON_CHARS) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "Share request too large")
                        .toString()
                }
                val arr = JSONArray(raw)
                if (arr.length() == 0) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "No file paths provided")
                        .toString()
                }
                if (arr.length() > MAX_SHARE_FILES) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "Too many files selected (max $MAX_SHARE_FILES)")
                        .toString()
                }
                val uris = ArrayList<Uri>(arr.length())
                val files = ArrayList<File>(arr.length())
                for (i in 0 until arr.length()) {
                    val p = arr.optString(i, "")
                    if (p.isBlank()) continue
                    val safeFile = resolveSafeShareableFile(p) ?: continue
                    val uri = obtainShareableUri(safeFile) ?: continue
                    uris.add(uri)
                    files.add(safeFile)
                }
                if (uris.isEmpty()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "No shareable files found")
                        .toString()
                }

                val clip = ClipData.newRawUri("Share", uris[0])
                for (i in 1 until uris.size) {
                    clip.addItem(ClipData.Item(uris[i]))
                }

                val shareIntent = if (uris.size == 1) {
                    Intent(Intent.ACTION_SEND).apply {
                        type = resolveMimeType(files[0], null)
                        putExtra(Intent.EXTRA_STREAM, uris[0])
                        clipData = clip
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                } else {
                    Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                        type = "*/*"
                        putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                        clipData = clip
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                }

                val chooser = Intent.createChooser(shareIntent, "Share").apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(chooser)
                JSONObject().put("ok", true).toString()
            } catch (_: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", "Unable to share files")
                    .toString()
            }
        }

        @JavascriptInterface
        fun listInstalledAppsNative(): String {
            if (!isTrustedBridgeOrigin()) {
                return "[]"
            }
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
            if (!isTrustedBridgeOrigin()) {
                return JSONObject()
                    .put("available", false)
                    .put("binder_alive", false)
                    .put("permission_granted", false)
                    .put("uid", -1)
                    .put("version", -1)
                    .put("error", "Access denied")
                    .toString()
            }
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
            } catch (_: Throwable) {
                JSONObject()
                    .put("available", false)
                    .put("binder_alive", false)
                    .put("permission_granted", false)
                    .put("uid", -1)
                    .put("version", -1)
                    .put("error", "Shizuku status unavailable")
                    .toString()
            }
        }

        @JavascriptInterface
        fun requestShizukuPermission(): Boolean {
            if (!isTrustedBridgeOrigin()) {
                return false
            }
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
            if (!isTrustedBridgeOrigin()) {
                return JSONObject()
                    .put("exit_code", -1)
                    .put("stdout", "")
                    .put("stderr", "Access denied")
                    .toString()
            }
            return try {
                if (command == null || command.indexOf('\u0000') >= 0) {
                    return JSONObject()
                        .put("exit_code", -1)
                        .put("stdout", "")
                        .put("stderr", "Invalid command")
                        .toString()
                }
                val cmd = command.trim()
                if (cmd.isEmpty()) {
                    return JSONObject()
                        .put("exit_code", -1)
                        .put("stdout", "")
                        .put("stderr", "Command is empty")
                        .toString()
                }
                val (exitCode, stdout, stderr) = runShizukuProcess(
                    argv = arrayOf("sh", "-c", cmd),
                    timeoutMs = SHIZUKU_TIMEOUT_MS,
                    maxOutputBytes = SHIZUKU_MAX_OUTPUT_BYTES,
                )
                JSONObject()
                    .put("exit_code", exitCode)
                    .put("stdout", stdout)
                    .put("stderr", stderr)
                    .toString()
            } catch (_: Throwable) {
                JSONObject()
                    .put("exit_code", -1)
                    .put("stdout", "")
                    .put("stderr", "Command execution failed")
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
  echo "Warning: MainActivity.kt not found under $APP_DIR/src/main/{java,kotlin}" >&2
fi
