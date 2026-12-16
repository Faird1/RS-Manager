import { invoke } from "@tauri-apps/api/core";
import type {
  ApiErrorPayload,
  ApkEditMetaRequest,
  ApkInfo,
  ApkSignResult,
  ArchiveFormat,
  ArscStringEntry,
  ArscUpdateItem,
  BatchRenamePreviewItem,
  BatchRenameRule,
  BookmarkPath,
  CreateEntryRequest,
  DeleteEntriesRequest,
  DexClassSummary,
  DexStringHit,
  DirDiffItem,
  DirListing,
  EncodedTextDocument,
  EntryProperties,
  FileEntry,
  HexBytePatch,
  HexChunk,
  InstalledAppEntry,
  ListDirRequest,
  MediaPreview,
  NetConnectionConfig,
  OpStats,
  PrivilegeMode,
  ReadTextFileRequest,
  RenameEntryRequest,
  SearchHit,
  SearchQuery,
  ShellCommandResult,
  SigningKeyInfo,
  SortBy,
  SqliteDbOverview,
  SqliteTablePage,
  StorageAnalysis,
  TextDiffResult,
  TextDocument,
  TextTransformResult,
  TransferEntriesRequest,
  WifiShareStatus,
  WriteTextFileRequest,
} from "./types";

export class ApiError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isApiErrorPayload(value: unknown): value is ApiErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    "message" in value &&
    typeof (value as ApiErrorPayload).code === "string" &&
    typeof (value as ApiErrorPayload).message === "string"
  );
}

function parseTauriError(err: unknown): ApiError {
  if (err instanceof ApiError) {
    return err;
  }
  if (isApiErrorPayload(err)) {
    return new ApiError(err.code, err.message);
  }
  if (typeof err === "string") {
    try {
      const parsed: unknown = JSON.parse(err);
      if (isApiErrorPayload(parsed)) {
        return new ApiError(parsed.code, parsed.message);
      }
    } catch {
      // Fall through to generic message
    }
    return new ApiError("tauri_error", err);
  }
  if (err instanceof Error) {
    return new ApiError("tauri_error", err.message);
  }
  return new ApiError("unknown_error", String(err));
}

function readPreviewToken(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const token = document
    .querySelector('meta[name="rs-preview-token"]')
    ?.getAttribute("content")
    ?.trim();
  return token ? token : null;
}

export async function callCommand<T>(
  cmd: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const safePayload = payload ?? {};

  if (isTauriRuntime()) {
    try {
      return await invoke<T>(cmd, safePayload);
    } catch (err) {
      throw parseTauriError(err);
    }
  }

  let response: Response;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const previewToken = readPreviewToken();
    if (previewToken) {
      headers["X-RS-Preview-Token"] = previewToken;
    }

    response = await fetch(`/api/${cmd}`, {
      method: "POST",
      headers,
      body: JSON.stringify(safePayload),
    });
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Не удалось выполнить запрос";
    throw new ApiError("network_error", msg);
  }

  if (!response.ok) {
    let rawText = "";
    try {
      rawText = await response.text();
    } catch {
      rawText = "";
    }

    if (rawText) {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isApiErrorPayload(parsed)) {
          throw new ApiError(parsed.code, parsed.message, response.status);
        }
      } catch (inner) {
        if (inner instanceof ApiError) {
          throw inner;
        }
      }
    }

    throw new ApiError(
      "http_error",
      rawText || `Ошибка сервера HTTP ${response.status}`,
      response.status,
    );
  }

  return (await response.json()) as T;
}

// ============================================================================
// 1. VFS, Archive, Batch Rename, Properties, Search & Diff (`snake_case` API)
// ============================================================================

export function default_bookmarks(): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("default_bookmarks", {});
}

export function get_bookmarks(): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("get_bookmarks", {});
}

export function list_dir(
  path: string | null = null,
  show_hidden = false,
  sort_by: SortBy = "name",
): Promise<DirListing> {
  return callCommand<DirListing>("list_dir", {
    path,
    show_hidden,
    sort_by,
  });
}

export function copy_entries(
  sources: string[],
  target_dir: string,
  overwrite = false,
): Promise<OpStats> {
  return callCommand<OpStats>("copy_entries", {
    sources,
    target_dir,
    overwrite,
  });
}

export function move_entries(
  sources: string[],
  target_dir: string,
  overwrite = false,
): Promise<OpStats> {
  return callCommand<OpStats>("move_entries", {
    sources,
    target_dir,
    overwrite,
  });
}

export function delete_entries(paths: string[]): Promise<OpStats> {
  return callCommand<OpStats>("delete_entries", { paths });
}

export function create_dir(
  parent_dir: string,
  name: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("create_dir", { parent_dir, name });
}

export function create_file(
  parent_dir: string,
  name: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("create_file", { parent_dir, name });
}

export function rename_entry(
  path: string,
  new_name: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("rename_entry", { path, new_name });
}

export function read_text_file(
  path: string,
  max_bytes: number | null = null,
): Promise<TextDocument> {
  return callCommand<TextDocument>("read_text_file", { path, max_bytes });
}

export function write_text_file(
  path: string,
  content: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("write_text_file", { path, content });
}

export function create_archive(
  sources: string[],
  archive_path: string,
  format: ArchiveFormat,
): Promise<FileEntry> {
  return callCommand<FileEntry>("create_archive", {
    sources,
    archive_path,
    format,
  });
}

export function extract_archive(
  archive_path: string,
  target_dir: string,
  overwrite = false,
): Promise<OpStats> {
  return callCommand<OpStats>("extract_archive", {
    archive_path,
    target_dir,
    overwrite,
  });
}

export function batch_rename_preview(
  paths: string[],
  rule: BatchRenameRule,
): Promise<BatchRenamePreviewItem[]> {
  return callCommand<BatchRenamePreviewItem[]>("batch_rename_preview", {
    paths,
    rule,
  });
}

export function batch_rename_apply(
  paths: string[],
  rule: BatchRenameRule,
): Promise<OpStats> {
  return callCommand<OpStats>("batch_rename_apply", { paths, rule });
}

export function get_entry_properties(
  path: string,
  compute_hashes = false,
): Promise<EntryProperties> {
  return callCommand<EntryProperties>("get_entry_properties", {
    path,
    compute_hashes,
  });
}

export function set_permissions(
  path: string,
  mode_octal: string,
  recursive = false,
): Promise<FileEntry> {
  return callCommand<FileEntry>("set_permissions", {
    path,
    mode_octal,
    recursive,
  });
}

export function create_symlink(
  target_path: string,
  link_path: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("create_symlink", {
    target_path,
    link_path,
  });
}

export function search_entries(query: SearchQuery): Promise<SearchHit[]> {
  return callCommand<SearchHit[]>("search_entries", { query });
}

export function diff_text_files(
  left_path: string,
  right_path: string,
): Promise<TextDiffResult> {
  return callCommand<TextDiffResult>("diff_text_files", {
    left_path,
    right_path,
  });
}

export function diff_directories(
  left_dir: string,
  right_dir: string,
): Promise<DirDiffItem[]> {
  return callCommand<DirDiffItem[]>("diff_directories", {
    left_dir,
    right_dir,
  });
}

export function set_root_mode(enabled: boolean): Promise<void> {
  return callCommand<void>("set_root_mode", { enabled });
}

export function get_root_mode(): Promise<boolean> {
  return callCommand<boolean>("get_root_mode", {});
}

// ============================================================================
// 2. APK Reverse-Engineering, AXML, ARSC, DEX & Signing (`snake_case` API)
// ============================================================================

export function inspect_apk(apk_path: string): Promise<ApkInfo> {
  return callCommand<ApkInfo>("inspect_apk", { apk_path });
}

export function decompile_axml(path_or_vfs: string): Promise<string> {
  return callCommand<string>("decompile_axml", { path_or_vfs });
}

export function save_axml_in_apk(
  apk_path: string,
  entry_name: string,
  xml_text: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("save_axml_in_apk", {
    apk_path,
    entry_name,
    xml_text,
  });
}

export function edit_apk_metadata(
  req: ApkEditMetaRequest,
): Promise<ApkSignResult> {
  return callCommand<ApkSignResult>("edit_apk_metadata", { req });
}

export function list_arsc_strings(
  apk_path: string,
  locale_filter: string | null = null,
  query: string | null = null,
): Promise<ArscStringEntry[]> {
  return callCommand<ArscStringEntry[]>("list_arsc_strings", {
    apk_path,
    locale_filter,
    query,
  });
}

export function update_arsc_strings(
  apk_path: string,
  updates: ArscUpdateItem[],
  auto_sign = true,
): Promise<ApkSignResult> {
  return callCommand<ApkSignResult>("update_arsc_strings", {
    apk_path,
    updates,
    auto_sign,
  });
}

export function list_dex_classes(
  apk_or_dex_path: string,
  query: string | null = null,
): Promise<DexClassSummary[]> {
  return callCommand<DexClassSummary[]>("list_dex_classes", {
    apk_or_dex_path,
    query,
  });
}

export function disassemble_dex_class(
  apk_or_dex_path: string,
  dex_name: string | null,
  class_descriptor: string,
): Promise<string> {
  return callCommand<string>("disassemble_dex_class", {
    apk_or_dex_path,
    dex_name,
    class_descriptor,
  });
}

export function search_dex_strings(
  apk_or_dex_path: string,
  query: string,
  use_regex = false,
): Promise<DexStringHit[]> {
  return callCommand<DexStringHit[]>("search_dex_strings", {
    apk_or_dex_path,
    query,
    use_regex,
  });
}

export function replace_dex_strings(
  apk_or_dex_path: string,
  dex_name: string | null,
  find: string,
  replace: string,
  auto_sign = true,
): Promise<OpStats> {
  return callCommand<OpStats>("replace_dex_strings", {
    apk_or_dex_path,
    dex_name,
    find,
    replace,
    auto_sign,
  });
}

export function sign_and_align_apk(
  apk_path: string,
  output_path: string | null = null,
  key_pem: string | null = null,
  cert_pem: string | null = null,
): Promise<ApkSignResult> {
  return callCommand<ApkSignResult>("sign_and_align_apk", {
    apk_path,
    output_path,
    key_pem,
    cert_pem,
  });
}

export function merge_split_apk(
  bundle_path: string,
  output_apk_path: string,
  auto_sign = true,
): Promise<ApkSignResult> {
  return callCommand<ApkSignResult>("merge_split_apk", {
    bundle_path,
    output_apk_path,
    auto_sign,
  });
}

export function list_installed_apks(): Promise<InstalledAppEntry[]> {
  return callCommand<InstalledAppEntry[]>("list_installed_apks", {});
}

// ============================================================================
// 3. Editors, Hex, Media, SQLite, Network, Wi-Fi Share & Shell (`snake_case` API)
// ============================================================================

export function read_encoded_text(
  path: string,
  encoding: string | null = null,
): Promise<EncodedTextDocument> {
  return callCommand<EncodedTextDocument>("read_encoded_text", {
    path,
    encoding,
  });
}

export function write_encoded_text(
  path: string,
  content: string,
  encoding: string,
  line_ending: string,
): Promise<FileEntry> {
  return callCommand<FileEntry>("write_encoded_text", {
    path,
    content,
    encoding,
    line_ending,
  });
}

export function read_hex_chunk(
  path: string,
  offset: number,
  length: number,
): Promise<HexChunk> {
  return callCommand<HexChunk>("read_hex_chunk", { path, offset, length });
}

export function patch_hex_bytes(
  path: string,
  patches: HexBytePatch[],
): Promise<FileEntry> {
  return callCommand<FileEntry>("patch_hex_bytes", { path, patches });
}

export function search_hex_bytes(
  path: string,
  pattern_hex_or_ascii: string,
  is_hex = false,
  max_hits = 200,
): Promise<number[]> {
  return callCommand<number[]>("search_hex_bytes", {
    path,
    pattern_hex_or_ascii,
    is_hex,
    max_hits,
  });
}

export function read_media_preview(
  path: string,
  max_bytes: number | null = null,
): Promise<MediaPreview> {
  return callCommand<MediaPreview>("read_media_preview", { path, max_bytes });
}

export function inspect_sqlite_db(path: string): Promise<SqliteDbOverview> {
  return callCommand<SqliteDbOverview>("inspect_sqlite_db", { path });
}

export function query_sqlite_table(
  path: string,
  table_name: string,
  offset: number,
  limit: number,
): Promise<SqliteTablePage> {
  return callCommand<SqliteTablePage>("query_sqlite_table", {
    path,
    table_name,
    offset,
    limit,
  });
}

export function list_net_connections(): Promise<NetConnectionConfig[]> {
  return callCommand<NetConnectionConfig[]>("list_net_connections", {});
}

export function save_net_connection(
  config: NetConnectionConfig,
): Promise<NetConnectionConfig> {
  return callCommand<NetConnectionConfig>("save_net_connection", { config });
}

export function delete_net_connection(id: string): Promise<void> {
  return callCommand<void>("delete_net_connection", { id });
}

export function net_list_dir(
  conn_id: string,
  remote_path: string,
): Promise<DirListing> {
  return callCommand<DirListing>("net_list_dir", { conn_id, remote_path });
}

export function net_download_to_local(
  conn_id: string,
  remote_path: string,
  local_target_dir: string,
): Promise<OpStats> {
  return callCommand<OpStats>("net_download_to_local", {
    conn_id,
    remote_path,
    local_target_dir,
  });
}

export function net_upload_from_local(
  conn_id: string,
  local_source_path: string,
  remote_target_dir: string,
): Promise<OpStats> {
  return callCommand<OpStats>("net_upload_from_local", {
    conn_id,
    local_source_path,
    remote_target_dir,
  });
}

export function start_wifi_share(
  shared_dir: string,
  port: number | null = null,
): Promise<WifiShareStatus> {
  return callCommand<WifiShareStatus>("start_wifi_share", {
    shared_dir,
    port,
  });
}

export function stop_wifi_share(): Promise<WifiShareStatus> {
  return callCommand<WifiShareStatus>("stop_wifi_share", {});
}

export function wifi_share_status(): Promise<WifiShareStatus> {
  return callCommand<WifiShareStatus>("wifi_share_status", {});
}

export function run_shell_command(
  command: string,
  cwd: string | null = null,
  use_root = false,
): Promise<ShellCommandResult> {
  return callCommand<ShellCommandResult>("run_shell_command", {
    command,
    cwd,
    use_root,
  });
}

// ============================================================================
// 4. Storage Analyzer, User Bookmarks, Privilege Mode, Multi-Keystore & Toolbox
// ============================================================================

export function analyze_storage(
  path: string,
  top_n: number | null = null,
): Promise<StorageAnalysis> {
  return callCommand<StorageAnalysis>("analyze_storage", { path, top_n });
}

export function clean_empty_dirs(
  path: string,
  dry_run = false,
): Promise<string[]> {
  return callCommand<string[]>("clean_empty_dirs", { path, dry_run });
}

export function list_user_bookmarks(): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("list_user_bookmarks", {});
}

export function add_user_bookmark(
  label: string,
  path: string,
): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("add_user_bookmark", { label, path });
}

export function remove_user_bookmark(path: string): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("remove_user_bookmark", { path });
}

export function set_privilege_mode(mode: PrivilegeMode): Promise<PrivilegeMode> {
  return callCommand<PrivilegeMode>("set_privilege_mode", { mode });
}

export function get_privilege_mode(): Promise<PrivilegeMode> {
  return callCommand<PrivilegeMode>("get_privilege_mode", {});
}

export function list_signing_keys(): Promise<SigningKeyInfo[]> {
  return callCommand<SigningKeyInfo[]>("list_signing_keys", {});
}

export function generate_signing_key(
  name: string,
  common_name: string,
  organization: string,
): Promise<SigningKeyInfo> {
  return callCommand<SigningKeyInfo>("generate_signing_key", {
    name,
    common_name,
    organization,
  });
}

export function import_signing_key(
  name: string,
  key_pem: string,
  cert_pem: string,
): Promise<SigningKeyInfo> {
  return callCommand<SigningKeyInfo>("import_signing_key", {
    name,
    key_pem,
    cert_pem,
  });
}

export function delete_signing_key(id: string): Promise<void> {
  return callCommand<void>("delete_signing_key", { id });
}

export function sign_apk_with_key_id(
  apk_path: string,
  output_path: string | null = null,
  key_id = "builtin-rs-manager",
): Promise<ApkSignResult> {
  return callCommand<ApkSignResult>("sign_apk_with_key_id", {
    apk_path,
    output_path,
    key_id,
  });
}

export function transform_text(
  input: string,
  operation: string,
): Promise<TextTransformResult> {
  return callCommand<TextTransformResult>("transform_text", {
    input,
    operation,
  });
}

// ============================================================================
// 5. Existing Object-Style camelCase Wrappers (Backwards Compatibility)
// ============================================================================

export function getBookmarks(): Promise<BookmarkPath[]> {
  return get_bookmarks();
}

export function listDir(req: ListDirRequest): Promise<DirListing> {
  return list_dir(req.path, req.show_hidden, req.sort_by);
}

export function copyEntries(req: TransferEntriesRequest): Promise<OpStats> {
  return copy_entries(req.sources, req.target_dir, req.overwrite);
}

export function moveEntries(req: TransferEntriesRequest): Promise<OpStats> {
  return move_entries(req.sources, req.target_dir, req.overwrite);
}

export function deleteEntries(req: DeleteEntriesRequest): Promise<OpStats> {
  return delete_entries(req.paths);
}

export function createDir(req: CreateEntryRequest): Promise<FileEntry> {
  return create_dir(req.parent_dir, req.name);
}

export function createFile(req: CreateEntryRequest): Promise<FileEntry> {
  return create_file(req.parent_dir, req.name);
}

export function renameEntry(req: RenameEntryRequest): Promise<FileEntry> {
  return rename_entry(req.path, req.new_name);
}

export function readTextFile(req: ReadTextFileRequest): Promise<TextDocument> {
  return read_text_file(req.path, req.max_bytes ?? null);
}

export function writeTextFile(req: WriteTextFileRequest): Promise<FileEntry> {
  return write_text_file(req.path, req.content);
}
