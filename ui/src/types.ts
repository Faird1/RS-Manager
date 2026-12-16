export type SortBy = "name" | "size" | "modified" | "kind";

export type ArchiveFormat = "zip" | "apk" | "tar_gz" | "tar" | "seven_z";

export type PaneId = "left" | "right";

export type ThemeMode = "dark" | "light" | "system";

export type ThemeSeed =
  | "system"
  | "ocean"
  | "emerald"
  | "indigo"
  | "amber"
  | "crimson"
  | "violet";

export type PrivilegeMode = "normal" | "root" | "shizuku";

export type ApkStudioTab =
  | "overview"
  | "axml"
  | "arsc"
  | "dex"
  | "sign"
  | "clone"
  | "installed";

export interface BookmarkPath {
  label: string;
  path: string;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  modified_unix: number;
  permissions: string;
  readonly: boolean;
  extension: string | null;
}

export interface DirListing {
  current_path: string;
  parent_path: string | null;
  entries: FileEntry[];
}

export interface OpStats {
  processed_files: number;
  processed_dirs: number;
  total_bytes: number;
}

export interface TextDocument {
  path: string;
  name: string;
  content: string;
  is_binary: boolean;
  truncated: boolean;
  size: number;
  hex_preview: string | null;
}

export interface ApiErrorPayload {
  code: string;
  message: string;
}

// --- VFS, Archive, Search & Diff Models ---

export interface BatchRenameRule {
  pattern: string;
  replacement: string;
  use_regex: boolean;
  template: string | null;
  start_index: number;
  case_transform: string | null;
}

export interface BatchRenamePreviewItem {
  original_path: string;
  original_name: string;
  new_name: string;
  conflict: boolean;
}

export interface FileChecksums {
  path: string;
  size: number;
  crc32: string;
  md5: string;
  sha1: string;
  sha256: string;
}

export interface EntryProperties {
  entry: FileEntry;
  target_path: string | null;
  total_files: number;
  total_dirs: number;
  total_size: number;
  mode_octal: string;
  uid: number | null;
  gid: number | null;
  checksums: FileChecksums | null;
}

export interface SearchQuery {
  root_path: string;
  name_pattern: string | null;
  use_regex: boolean;
  content_query: string | null;
  hex_query: string | null;
  min_size: number | null;
  max_size: number | null;
  include_hidden: boolean;
  include_archives: boolean;
  max_results: number | null;
}

export interface SearchHit {
  entry: FileEntry;
  matched_line: number | null;
  snippet: string | null;
}

export interface DiffLine {
  kind: "equal" | "add" | "delete" | (string & {});
  left_line: number | null;
  right_line: number | null;
  content: string;
}

export interface TextDiffResult {
  left_path: string;
  right_path: string;
  is_identical: boolean;
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

export interface DirDiffItem {
  relative_path: string;
  status: "same" | "modified" | "left_only" | "right_only" | (string & {});
  left_size: number | null;
  right_size: number | null;
  is_dir: boolean;
}

// --- APK Reverse-Engineering & Signing Models ---

export interface ApkCertInfo {
  subject: string;
  issuer: string;
  serial: string;
  sha256_fingerprint: string;
  sha1_fingerprint: string;
  signature_schemes: string[];
}

export interface ApkInfo {
  path: string;
  package_name: string;
  app_label: string | null;
  version_name: string | null;
  version_code: number | null;
  min_sdk: number | null;
  target_sdk: number | null;
  permissions: string[];
  activities: string[];
  services: string[];
  receivers: string[];
  providers: string[];
  native_abis: string[];
  dex_files: string[];
  has_resources_arsc: boolean;
  size: number;
  signature: ApkCertInfo | null;
}

export interface ApkEditMetaRequest {
  apk_path: string;
  output_path: string | null;
  new_package_name: string | null;
  new_app_label: string | null;
  new_version_name: string | null;
  new_version_code: number | null;
  debuggable: boolean | null;
  auto_sign: boolean;
}

export interface ArscStringEntry {
  resource_id: string;
  type_name: string;
  key: string;
  locale: string;
  value: string;
  pool_index: number;
}

export interface ArscUpdateItem {
  pool_index: number;
  new_value: string;
}

export interface DexClassSummary {
  dex_name: string;
  class_descriptor: string;
  package_name: string;
  simple_name: string;
  superclass: string | null;
  access_flags: string;
  method_count: number;
  field_count: number;
}

export interface DexStringHit {
  dex_name: string;
  index: number;
  value: string;
}

export interface ApkSignResult {
  output_path: string;
  aligned: boolean;
  v1_signed: boolean;
  v2_signed: boolean;
  cert_sha256: string;
}

export interface InstalledAppEntry {
  package_name: string;
  label: string | null;
  apk_path: string;
  size: number;
  is_system: boolean;
}

// --- Editors, Viewers, SQLite, Network, Wi-Fi Share & Shell Models ---

export interface EncodedTextDocument {
  path: string;
  name: string;
  content: string;
  encoding: string;
  line_ending: string;
  is_binary: boolean;
  truncated: boolean;
  size: number;
  syntax: string;
}

export interface HexChunk {
  path: string;
  offset: number;
  length: number;
  total_size: number;
  bytes: number[];
  ascii: string;
  formatted_lines: string[];
}

export interface HexBytePatch {
  offset: number;
  bytes: number[];
}

export interface MediaPreview {
  path: string;
  name: string;
  mime_type: string;
  size: number;
  data_base64: string;
  truncated: boolean;
}

export interface SqliteTableSummary {
  name: string;
  sql: string | null;
  root_page: number;
  row_count: number;
  columns: string[];
}

export interface SqliteDbOverview {
  path: string;
  page_size: number;
  tables: SqliteTableSummary[];
}

export interface SqliteTablePage {
  table_name: string;
  columns: string[];
  rows: (string | null)[][];
  offset: number;
  limit: number;
  total_rows: number;
}

export interface NetConnectionConfig {
  id: string;
  label: string;
  protocol: "ftp" | "ftps" | "webdav" | "webdavs" | (string & {});
  host: string;
  port: number;
  username: string | null;
  password?: string | null;
  base_path: string;
  has_password?: boolean;
}

export interface WifiShareStatus {
  running: boolean;
  port: number | null;
  urls: string[];
  shared_dir: string | null;
  auth_token?: string | null;
  auth_username?: string | null;
}

export interface ShellCommandResult {
  command: string;
  cwd: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  used_root: boolean;
}

// --- Storage Analyzer, Multi-Keystore & Dev Toolbox Models ---

export interface StorageItem {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  file_count: number;
  percent: number;
}

export interface StorageAnalysis {
  root_path: string;
  total_size: number;
  total_files: number;
  total_dirs: number;
  empty_dirs: string[];
  children: StorageItem[];
  largest_files: StorageItem[];
}

export interface SigningKeyInfo {
  id: string;
  name: string;
  subject: string;
  sha256_fingerprint: string;
  created_unix: number;
  is_builtin: boolean;
}

export interface TextTransformResult {
  operation: string;
  output: string;
  byte_length: number;
}

// --- Disjoint Wave-2 Modal Mount Contracts ---

export interface ApkStudioModalProps {
  open: boolean;
  apkPath: string | null;
  initialTab?: ApkStudioTab;
  targetPaneDir: string;
  privilegeMode?: PrivilegeMode;
  selectedSigningKeyId?: string;
  keystoreRefreshToken?: number;
  onInstallApk?: (apkPath: string) => void;
  onOpenKeystoreManager?: () => void;
  onClose: () => void;
  onOpenInCodeEditor: (virtualOrLocalPath: string) => void;
  onNavigatePane: (virtualOrLocalPath: string) => void;
  onRefreshPanes: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

export type ActiveToolModal =
  | null
  | { kind: "editor"; path: string }
  | { kind: "hex"; path: string }
  | { kind: "viewer"; entry: FileEntry }
  | { kind: "sqlite"; path: string }
  | { kind: "network"; activePane: PaneId; activePanePath?: string }
  | { kind: "wifi"; currentDir: string }
  | { kind: "terminal"; currentDir: string };

export interface ToolsModalHostProps {
  activeTool: ActiveToolModal;
  rootMode: boolean;
  privilegeMode?: PrivilegeMode;
  onClose: () => void;
  onOpenVirtualPath: (pane: PaneId, vfsPath: string) => void;
  onSwitchToHex: (path: string) => void;
  onRefreshPanes: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

// --- Request Wrapper Interfaces & UI State ---

export interface ListDirRequest {
  path: string | null;
  show_hidden: boolean;
  sort_by: SortBy;
}

export interface TransferEntriesRequest {
  sources: string[];
  target_dir: string;
  overwrite: boolean;
}

export interface DeleteEntriesRequest {
  paths: string[];
}

export interface CreateEntryRequest {
  parent_dir: string;
  name: string;
}

export interface RenameEntryRequest {
  path: string;
  new_name: string;
}

export interface ReadTextFileRequest {
  path: string;
  max_bytes?: number | null;
}

export interface WriteTextFileRequest {
  path: string;
  content: string;
}

export interface PaneState {
  id: PaneId;
  title: string;
  currentPath: string;
  parentPath: string | null;
  entries: FileEntry[];
  selectedPaths: string[];
  filterQuery: string;
  sortBy: SortBy;
  showHidden: boolean;
  loading: boolean;
  error: string | null;
}

export interface ToastItem {
  id: number;
  kind: "success" | "error" | "info";
  text: string;
}
