use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortBy {
    #[default]
    Name,
    Size,
    Modified,
    Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveFormat {
    #[default]
    Zip,
    Apk,
    #[serde(alias = "tar.gz", alias = "tgz")]
    TarGz,
    Tar,
    #[serde(alias = "7z")]
    SevenZ,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub modified_unix: i64,
    pub permissions: String,
    pub readonly: bool,
    pub extension: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirListing {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct OpStats {
    pub processed_files: usize,
    pub processed_dirs: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextDocument {
    pub path: String,
    pub name: String,
    pub content: String,
    pub is_binary: bool,
    pub truncated: bool,
    pub size: u64,
    pub hex_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BookmarkPath {
    pub label: String,
    pub path: String,
}

// --- VFS, Archive, Search & Diff Models ---

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct BatchRenameRule {
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub replacement: String,
    #[serde(default)]
    pub use_regex: bool,
    /// Optional filename template, e.g. `"{name}_{num}.{ext}"`.
    #[serde(default)]
    pub template: Option<String>,
    #[serde(default)]
    pub start_index: usize,
    /// Optional case transform: `"lower"`, `"upper"`, `"title"`, or `None`.
    #[serde(default)]
    pub case_transform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchRenamePreviewItem {
    pub original_path: String,
    pub original_name: String,
    pub new_name: String,
    pub conflict: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChecksums {
    pub path: String,
    pub size: u64,
    pub crc32: String,
    pub md5: String,
    pub sha1: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntryProperties {
    pub entry: FileEntry,
    pub target_path: Option<String>,
    pub total_files: usize,
    pub total_dirs: usize,
    pub total_size: u64,
    pub mode_octal: String,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub checksums: Option<FileChecksums>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SearchQuery {
    pub root_path: String,
    #[serde(default)]
    pub name_pattern: Option<String>,
    #[serde(default)]
    pub use_regex: bool,
    #[serde(default)]
    pub content_query: Option<String>,
    #[serde(default)]
    pub hex_query: Option<String>,
    #[serde(default)]
    pub min_size: Option<u64>,
    #[serde(default)]
    pub max_size: Option<u64>,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default)]
    pub include_archives: bool,
    #[serde(default)]
    pub max_results: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchHit {
    pub entry: FileEntry,
    pub matched_line: Option<usize>,
    pub snippet: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    /// Canonical values: `"equal"`, `"add"`, `"delete"`.
    pub kind: String,
    pub left_line: Option<usize>,
    pub right_line: Option<usize>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextDiffResult {
    pub left_path: String,
    pub right_path: String,
    pub is_identical: bool,
    pub additions: usize,
    pub deletions: usize,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirDiffItem {
    pub relative_path: String,
    /// Canonical values: `"same"`, `"modified"`, `"left_only"`, `"right_only"`.
    pub status: String,
    pub left_size: Option<u64>,
    pub right_size: Option<u64>,
    pub is_dir: bool,
}

// --- APK Reverse-Engineering & Signing Models ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApkCertInfo {
    pub subject: String,
    pub issuer: String,
    pub serial: String,
    pub sha256_fingerprint: String,
    pub sha1_fingerprint: String,
    pub signature_schemes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApkInfo {
    pub path: String,
    pub package_name: String,
    pub app_label: Option<String>,
    pub version_name: Option<String>,
    pub version_code: Option<u64>,
    pub min_sdk: Option<u32>,
    pub target_sdk: Option<u32>,
    pub permissions: Vec<String>,
    pub activities: Vec<String>,
    pub services: Vec<String>,
    pub receivers: Vec<String>,
    pub providers: Vec<String>,
    pub native_abis: Vec<String>,
    pub dex_files: Vec<String>,
    pub has_resources_arsc: bool,
    pub size: u64,
    pub signature: Option<ApkCertInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ApkEditMetaRequest {
    pub apk_path: String,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default)]
    pub new_package_name: Option<String>,
    #[serde(default)]
    pub new_app_label: Option<String>,
    #[serde(default)]
    pub new_version_name: Option<String>,
    #[serde(default)]
    pub new_version_code: Option<u64>,
    #[serde(default)]
    pub debuggable: Option<bool>,
    #[serde(default)]
    pub auto_sign: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArscStringEntry {
    pub resource_id: String,
    pub type_name: String,
    pub key: String,
    pub locale: String,
    pub value: String,
    pub pool_index: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArscUpdateItem {
    pub pool_index: usize,
    pub new_value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DexClassSummary {
    pub dex_name: String,
    pub class_descriptor: String,
    pub package_name: String,
    pub simple_name: String,
    pub superclass: Option<String>,
    /// Human-readable access modifiers, e.g. `"public final"`.
    pub access_flags: String,
    pub method_count: usize,
    pub field_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DexStringHit {
    pub dex_name: String,
    pub index: usize,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApkSignResult {
    pub output_path: String,
    pub aligned: bool,
    pub v1_signed: bool,
    pub v2_signed: bool,
    pub cert_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledAppEntry {
    pub package_name: String,
    pub label: Option<String>,
    pub apk_path: String,
    pub size: u64,
    pub is_system: bool,
}

// --- Editors, Viewers, SQLite, Network, Wi-Fi Share & Shell Models ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncodedTextDocument {
    pub path: String,
    pub name: String,
    pub content: String,
    pub encoding: String,
    /// Line ending style: `"lf"`, `"crlf"`, or `"cr"`.
    pub line_ending: String,
    pub is_binary: bool,
    pub truncated: bool,
    pub size: u64,
    pub syntax: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HexChunk {
    pub path: String,
    pub offset: u64,
    pub length: usize,
    pub total_size: u64,
    pub bytes: Vec<u8>,
    pub ascii: String,
    pub formatted_lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HexBytePatch {
    pub offset: u64,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaPreview {
    pub path: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    pub data_base64: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqliteTableSummary {
    pub name: String,
    pub sql: Option<String>,
    pub root_page: u32,
    pub row_count: usize,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqliteDbOverview {
    pub path: String,
    pub page_size: u32,
    pub tables: Vec<SqliteTableSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqliteTablePage {
    pub table_name: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub offset: usize,
    pub limit: usize,
    pub total_rows: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NetConnectionConfig {
    #[serde(default)]
    pub id: String,
    pub label: String,
    /// Canonical values: `"ftp"`, `"ftps"`, `"webdav"`, `"webdavs"`.
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub base_path: String,
    #[serde(default)]
    pub has_password: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct WifiShareStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub urls: Vec<String>,
    pub shared_dir: Option<String>,
    #[serde(default)]
    pub auth_token: Option<String>,
    #[serde(default)]
    pub auth_username: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellCommandResult {
    pub command: String,
    pub cwd: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub used_root: bool,
}

// --- Storage Analyzer, Multi-Keystore & Dev Toolbox Models ---

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub file_count: usize,
    pub percent: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageAnalysis {
    pub root_path: String,
    pub total_size: u64,
    pub total_files: usize,
    pub total_dirs: usize,
    pub empty_dirs: Vec<String>,
    pub children: Vec<StorageItem>,
    pub largest_files: Vec<StorageItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SigningKeyInfo {
    pub id: String,
    pub name: String,
    pub subject: String,
    pub sha256_fingerprint: String,
    pub created_unix: i64,
    pub is_builtin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextTransformResult {
    pub operation: String,
    pub output: String,
    pub byte_length: usize,
}

