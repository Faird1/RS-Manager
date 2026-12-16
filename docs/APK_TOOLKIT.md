# APK Toolkit Reference

All APK parsing, binary resource compilation, Dalvik bytecode disassembly, alignment, and cryptographic signing in **RS Manager** are implemented in pure Rust under `crates/rs-core/src/apk/`. No external Java/JDK, `apktool`, `aapt2`, `baksmali`, or `apksigner` binaries are required at runtime.

---

## Module Breakdown

| File | Responsibility |
| :--- | :--- |
| `crates/rs-core/src/apk/axml_arsc.rs` | APK metadata inspection, X.509 certificate extraction, binary XML (`AXML`) decompiler/compiler, and `resources.arsc` string pool reader/editor. |
| `crates/rs-core/src/apk/dex.rs` | `classes*.dex` header/table parser, Dalvik-to-Smali disassembler, and live DEX string pool search & patcher. |
| `crates/rs-core/src/apk/sign.rs` | `zipalign`, APK Signature Scheme `v1` (JAR/PKCS#7) + `v2` (`APK Sig Block 42`) signer, `.xapk`/`.apks` split-APK merger, and installed app enumeration. |
| `crates/rs-core/src/apk/keystore.rs` | Persistent multi-keystore manager (built-in key, RSA-2048 keypair generation, PEM import, SHA-256 fingerprint inspection, key-ID signing). |

---

## 1. APK Metadata & Certificate Inspection

`inspect_apk(apk_path)` reads `AndroidManifest.xml` directly from the ZIP container (bounded to `16 MiB`; `resources.arsc` bounded to `64 MiB`) and scans both `META-INF/*.RSA` / `.DSA` / `.EC` entries (bounded to `256 KiB`, fallback DER scan capped at `64` attempts) and the ZIP APK Signing Block (`"APK Sig Block 42"`):

- Extracts package name, `versionCode`, `versionName`, `minSdkVersion`, `targetSdkVersion`, declared permissions, and component/activity entries.
- Detects present signature schemes: **v1** (JAR), **v2** (`0x7109871a`), **v3** (`0xf05368c0`), and **v3.1** (`0x1b93ad61`).
- Parses DER-encoded X.509 certificates to report subject, issuer, validity window, and SHA-1 / SHA-256 fingerprints.
- **Verification Scope:** `inspect_apk` reports **structural, unverified** certificate metadata extracted from the archive; it does not verify cryptographic JAR digests or APK Signing Block signatures over the entire file. Use `apksigner verify --print-certs` for full cryptographic signature verification.

---

## 2. Binary Android XML (`AXML`)

- **Decompilation (`decompile_axml`)**: parses `RES_XML_TYPE` (`0x0003`) chunks including the string pool (`RES_STRING_POOL_TYPE`), resource ID map (`RES_XML_RESOURCE_MAP_TYPE`), namespaces, start/end elements, CDATA, and typed attribute values (`TYPE_STRING`, `TYPE_REFERENCE`, `TYPE_DIMENSION`, `TYPE_FRACTION`, `TYPE_INT_BOOLEAN`, `TYPE_INT_COLOR_*`, etc.), enforcing bounds-before-allocation checks, `attr_size >= 20`, and `MAX_XML_DEPTH = 256`. Supports both standalone `.xml` files and archive VFS paths (`app.apk!/AndroidManifest.xml`).
- **Compilation (`save_axml_in_apk`)**: validates the target APK entry path (blocking traversal and control characters), re-encodes edited XML back into Android binary `AXML` format using the `android.R.attr` resource ID table, and rewrites the APK via an atomic `O_EXCL` sibling temp file while preserving uncompressed `Stored` entries elsewhere in the archive.
- **Metadata Patching (`edit_apk_metadata`)**: high-level helper for modifying manifest fields (such as package name, app label, version name/code) with optional automatic alignment and re-signing.

---

## 3. Resource Table (`resources.arsc`)

- **Inspection (`list_arsc_strings`)**: parses `RES_TABLE_TYPE` (`0x0002`), package chunks (`RES_TABLE_PACKAGE_TYPE`), type specs (`RES_TABLE_TYPE_SPEC_TYPE`), and type configs (`RES_TABLE_TYPE_TYPE`), including compact and sparse entry formats, supporting filtering by locale/configuration and search query.
- **String Editing (`update_arsc_strings`)**: updates targeted string pool entries in `resources.arsc`, writes `resources.arsc` back into the APK as an uncompressed `Stored` entry (required by Android 11+ / API 30+), and optionally triggers automatic `zipalign` + v1/v2 signing.

---

## 4. DEX & Smali (`classes*.dex`)

`crates/rs-core/src/apk/dex.rs` handles both standalone `.dex` files and multi-DEX APKs (`classes.dex`, `classes2.dex`, …):

- **Header & Tables**: validates little-endian 112-byte DEX headers (`dex\n035\0` through `dex\n041\0`) and all 6 section tables before allocation, decoding `string_ids`, `type_ids`, `proto_ids`, `field_ids`, `method_ids`, and `class_defs` (including MUTF-8 and ULEB128/SLEB128 encodings) with checked arithmetic safe on 32-bit targets.
- **Dalvik Disassembly (`disassemble_dex_class`)**: decodes `class_data_item` fields and `code_item` instruction streams into readable Smali method listings.
- **String Pool Search & Live Patching (`search_dex_strings`, `replace_dex_strings`)**: searches DEX string constants (plain substring or regular expression) and patches string pool entries in place (capped at `128 MiB`, written atomically via `O_EXCL` temp+rename), rebuilding affected data offsets and automatically recomputing:
  1. The 20-byte **SHA-1 signature** over bytes `32..EOF` (`header.signature`).
  2. The 4-byte **Adler-32 checksum** over bytes `12..EOF` (`header.checksum`).

---

## 5. Zipalign & APK Signature Scheme v1 + v2

`sign_and_align_apk` and `sign_apk_with_key_id` perform a full Android-compatible alignment and signing pipeline (rejecting control characters or duplicate normalized entry names in JAR manifests and writing outputs atomically via `O_EXCL` temp+rename):

1. **Archive Cleanup & Alignment (`zipalign`)**:
   - Strips previous `META-INF/*.SF`, `META-INF/*.RSA`/`DSA`/`EC`, and `META-INF/MANIFEST.MF` entries prior to re-signing.
   - Aligns uncompressed `Stored` entries to **4-byte boundaries** and native shared libraries (`*.so`) to **4096-byte page boundaries** using the Android alignment extra field (`0xd935`).
2. **APK Signature Scheme v1 (JAR Signing)**:
   - Generates `META-INF/MANIFEST.MF` with `SHA-256-Digest` entries, `META-INF/CERT.SF`, and a DER-encoded PKCS#7 / CMS `SignedData` signature block (`META-INF/CERT.RSA`).
3. **APK Signature Scheme v2 (`APK Sig Block 42`)**:
   - Computes 1 MiB chunked SHA-256 digests (`0xa5` chunk prefix, `0x5a` top-level digest prefix) over the ZIP contents, Central Directory, and patched EOCD.
   - Signs the `SignedData` structure using **RSA PKCS#1 v1.5 with SHA-256** (`0x0103`), embeds the v2 pair (`0x7109871a`) inside the `APK Sig Block 42` block immediately before the Central Directory, and updates the EOCD Central Directory offset.

---

## 6. Multi-Keystore Management

Signing keys are stored under `$RS_MANAGER_DATA_DIR/keystores/` (or the in-process directory registered via `rs_core::set_app_data_dir`, falling back to `$HOME/.config/rs-manager/keystores/` on desktop; world-writable `/tmp` fallbacks are not used). Directories are locked to `0700` and `key.pem`, `cert.pem`, and `meta.json` are written atomically via `O_EXCL` `0600` temp files; PEM strings are cleared in memory via `zeroize`.

- **Built-in Ephemeral Key (`builtin-rs-manager`)**: generated ephemerally per process at runtime via `OsRng` (RSA-2048) for quick local testing — never a hardcoded or deterministic key. Create or import a persistent keystore for reproducible app signatures.
- **Key Generation (`generate_signing_key`)**: generates a 2048-bit RSA private key (`PKCS#8` PEM) and self-signed X.509 certificate (PEM) in pure Rust with validated Common Name (`CN`) and Organization (`O`).
- **PEM Import (`import_signing_key`)**: enforces bounded PEM reads (`256 KiB`), minimum **2048-bit RSA** key size, and **SubjectPublicKeyInfo (SPKI) match** between the private key and X.509 certificate on both import and signing.
- **Split APK Merging (`merge_split_apk`)**: unpacks `.xapk` and `.apks` split bundles under bounded extraction budgets, merges base + config split resources, DEX files, and native ABI libraries into a single APK, and runs `zipalign` + v1/v2 signing.

See [SECURITY.md](../SECURITY.md) for keystore storage, Android backup exclusion, and `rsa 0.9.10` security notes.
