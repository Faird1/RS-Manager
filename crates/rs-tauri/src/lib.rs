use std::sync::atomic::{AtomicUsize, Ordering};

use rs_core::{
    ApiError, ApkEditMetaRequest, ApkInfo, ApkSignResult, ArchiveFormat, ArscStringEntry,
    ArscUpdateItem, BatchRenamePreviewItem, BatchRenameRule, BookmarkPath, CoreError,
    DexClassSummary, DexStringHit, DirDiffItem, DirListing, EncodedTextDocument, EntryProperties,
    FileEntry, HexBytePatch, HexChunk, InstalledAppEntry, MediaPreview, NetConnectionConfig,
    OpStats, SearchHit, SearchQuery, ShellCommandResult, SigningKeyInfo, SortBy, SqliteDbOverview,
    SqliteTablePage, StorageAnalysis, TextDiffResult, TextDocument, TextTransformResult,
    WifiShareStatus,
};
use tauri::Manager;

const MAX_CONCURRENT_BLOCKING_TASKS: usize = 32;
const MAX_TEXT_READ_BYTES: usize = 16 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES: usize = 32 * 1024 * 1024;
const MAX_HEX_CHUNK_LEN: usize = 65_536;
const MAX_HEX_SEARCH_HITS: usize = 10_000;
const MAX_SQLITE_QUERY_LIMIT: usize = 10_000;
const MAX_STORAGE_TOP_N: usize = 1_000;
const MAX_SEARCH_RESULTS: usize = 10_000;

static ACTIVE_BLOCKING_TASKS: AtomicUsize = AtomicUsize::new(0);

struct BlockingSlotGuard;

impl BlockingSlotGuard {
    fn try_acquire() -> Option<Self> {
        let mut current = ACTIVE_BLOCKING_TASKS.load(Ordering::Acquire);
        while current < MAX_CONCURRENT_BLOCKING_TASKS {
            match ACTIVE_BLOCKING_TASKS.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(Self),
                Err(actual) => current = actual,
            }
        }
        None
    }
}

impl Drop for BlockingSlotGuard {
    fn drop(&mut self) {
        ACTIVE_BLOCKING_TASKS.fetch_sub(1, Ordering::Release);
    }
}

async fn run_blocking<T, F>(f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CoreError> + Send + 'static,
{
    let guard = BlockingSlotGuard::try_acquire().ok_or_else(|| ApiError {
        code: "busy".to_string(),
        message: "Too many concurrent background operations; please retry".to_string(),
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        f()
    })
    .await
    .map_err(|_| ApiError {
        code: "io_error".to_string(),
        message: "Internal background task failed".to_string(),
    })?
    .map_err(ApiError::from)
}

// --- VFS & Archive Commands ---

#[tauri::command(rename_all = "snake_case")]
async fn get_bookmarks() -> Result<Vec<BookmarkPath>, ApiError> {
    run_blocking(|| Ok(rs_core::default_bookmarks())).await
}

#[tauri::command(rename_all = "snake_case")]
async fn default_bookmarks() -> Result<Vec<BookmarkPath>, ApiError> {
    get_bookmarks().await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_dir(
    path: Option<String>,
    show_hidden: bool,
    sort_by: SortBy,
) -> Result<DirListing, ApiError> {
    run_blocking(move || rs_core::list_dir(path.as_deref(), show_hidden, sort_by)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn copy_entries(
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::copy_entries(&sources, &target_dir, overwrite)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn move_entries(
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::move_entries(&sources, &target_dir, overwrite)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn delete_entries(paths: Vec<String>) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::delete_entries(&paths)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_dir(parent_dir: String, name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::create_dir(&parent_dir, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_file(parent_dir: String, name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::create_file(&parent_dir, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn rename_entry(path: String, new_name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::rename_entry(&path, &new_name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn read_text_file(path: String, max_bytes: Option<usize>) -> Result<TextDocument, ApiError> {
    let clamped_max = max_bytes.map(|n| n.min(MAX_TEXT_READ_BYTES));
    run_blocking(move || rs_core::read_text_file(&path, clamped_max)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn write_text_file(path: String, content: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::write_text_file(&path, &content)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_archive(
    sources: Vec<String>,
    archive_path: String,
    format: ArchiveFormat,
) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::create_archive(&sources, &archive_path, format)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn extract_archive(
    archive_path: String,
    target_dir: String,
    overwrite: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::extract_archive(&archive_path, &target_dir, overwrite)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn batch_rename_preview(
    paths: Vec<String>,
    rule: BatchRenameRule,
) -> Result<Vec<BatchRenamePreviewItem>, ApiError> {
    run_blocking(move || rs_core::batch_rename_preview(&paths, &rule)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn batch_rename_apply(
    paths: Vec<String>,
    rule: BatchRenameRule,
) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::batch_rename_apply(&paths, &rule)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn get_entry_properties(
    path: String,
    compute_hashes: bool,
) -> Result<EntryProperties, ApiError> {
    run_blocking(move || rs_core::get_entry_properties(&path, compute_hashes)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn set_permissions(
    path: String,
    mode_octal: String,
    recursive: bool,
) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::set_permissions(&path, &mode_octal, recursive)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_symlink(target_path: String, link_path: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::create_symlink(&target_path, &link_path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn search_entries(query: SearchQuery) -> Result<Vec<SearchHit>, ApiError> {
    let mut query = query;
    query.max_results = query.max_results.map(|n| n.min(MAX_SEARCH_RESULTS));
    run_blocking(move || rs_core::search_entries(&query)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn diff_text_files(
    left_path: String,
    right_path: String,
) -> Result<TextDiffResult, ApiError> {
    run_blocking(move || rs_core::diff_text_files(&left_path, &right_path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn diff_directories(
    left_dir: String,
    right_dir: String,
) -> Result<Vec<DirDiffItem>, ApiError> {
    run_blocking(move || rs_core::diff_directories(&left_dir, &right_dir)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn set_root_mode(enabled: bool) -> Result<(), ApiError> {
    rs_core::set_root_mode(enabled);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
async fn get_root_mode() -> Result<bool, ApiError> {
    Ok(rs_core::get_root_mode())
}

// --- APK Toolkit Commands ---

#[tauri::command(rename_all = "snake_case")]
async fn inspect_apk(apk_path: String) -> Result<ApkInfo, ApiError> {
    run_blocking(move || rs_core::inspect_apk(&apk_path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn decompile_axml(path_or_vfs: String) -> Result<String, ApiError> {
    run_blocking(move || rs_core::decompile_axml(&path_or_vfs)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn save_axml_in_apk(
    apk_path: String,
    entry_name: String,
    xml_text: String,
) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::save_axml_in_apk(&apk_path, &entry_name, &xml_text)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn edit_apk_metadata(req: ApkEditMetaRequest) -> Result<ApkSignResult, ApiError> {
    run_blocking(move || rs_core::edit_apk_metadata(&req)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_arsc_strings(
    apk_path: String,
    locale_filter: Option<String>,
    query: Option<String>,
) -> Result<Vec<ArscStringEntry>, ApiError> {
    run_blocking(move || {
        rs_core::list_arsc_strings(&apk_path, locale_filter.as_deref(), query.as_deref())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn update_arsc_strings(
    apk_path: String,
    updates: Vec<ArscUpdateItem>,
    auto_sign: bool,
) -> Result<ApkSignResult, ApiError> {
    run_blocking(move || rs_core::update_arsc_strings(&apk_path, &updates, auto_sign)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_dex_classes(
    apk_or_dex_path: String,
    query: Option<String>,
) -> Result<Vec<DexClassSummary>, ApiError> {
    run_blocking(move || rs_core::list_dex_classes(&apk_or_dex_path, query.as_deref())).await
}

#[tauri::command(rename_all = "snake_case")]
async fn disassemble_dex_class(
    apk_or_dex_path: String,
    dex_name: Option<String>,
    class_descriptor: String,
) -> Result<String, ApiError> {
    run_blocking(move || {
        rs_core::disassemble_dex_class(&apk_or_dex_path, dex_name.as_deref(), &class_descriptor)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn search_dex_strings(
    apk_or_dex_path: String,
    query: String,
    use_regex: bool,
) -> Result<Vec<DexStringHit>, ApiError> {
    run_blocking(move || rs_core::search_dex_strings(&apk_or_dex_path, &query, use_regex)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn replace_dex_strings(
    apk_or_dex_path: String,
    dex_name: Option<String>,
    find: String,
    replace: String,
    auto_sign: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || {
        rs_core::replace_dex_strings(
            &apk_or_dex_path,
            dex_name.as_deref(),
            &find,
            &replace,
            auto_sign,
        )
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn sign_and_align_apk(
    apk_path: String,
    output_path: Option<String>,
    key_pem: Option<String>,
    cert_pem: Option<String>,
) -> Result<ApkSignResult, ApiError> {
    run_blocking(move || {
        rs_core::sign_and_align_apk(
            &apk_path,
            output_path.as_deref(),
            key_pem.as_deref(),
            cert_pem.as_deref(),
        )
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn merge_split_apk(
    bundle_path: String,
    output_apk_path: String,
    auto_sign: bool,
) -> Result<ApkSignResult, ApiError> {
    run_blocking(move || rs_core::merge_split_apk(&bundle_path, &output_apk_path, auto_sign)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_installed_apks() -> Result<Vec<InstalledAppEntry>, ApiError> {
    run_blocking(rs_core::list_installed_apks).await
}

// --- Editors, SQLite, Network, Wi-Fi Share, Shell Commands ---

#[tauri::command(rename_all = "snake_case")]
async fn read_encoded_text(
    path: String,
    encoding: Option<String>,
) -> Result<EncodedTextDocument, ApiError> {
    run_blocking(move || rs_core::read_encoded_text(&path, encoding.as_deref())).await
}

#[tauri::command(rename_all = "snake_case")]
async fn write_encoded_text(
    path: String,
    content: String,
    encoding: String,
    line_ending: String,
) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::write_encoded_text(&path, &content, &encoding, &line_ending))
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn read_hex_chunk(path: String, offset: u64, length: usize) -> Result<HexChunk, ApiError> {
    let clamped_len = length.clamp(1, MAX_HEX_CHUNK_LEN);
    run_blocking(move || rs_core::read_hex_chunk(&path, offset, clamped_len)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn patch_hex_bytes(path: String, patches: Vec<HexBytePatch>) -> Result<FileEntry, ApiError> {
    run_blocking(move || rs_core::patch_hex_bytes(&path, &patches)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn search_hex_bytes(
    path: String,
    pattern_hex_or_ascii: String,
    is_hex: bool,
    max_hits: usize,
) -> Result<Vec<u64>, ApiError> {
    let clamped_hits = max_hits.min(MAX_HEX_SEARCH_HITS);
    run_blocking(move || {
        rs_core::search_hex_bytes(&path, &pattern_hex_or_ascii, is_hex, clamped_hits)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn read_media_preview(
    path: String,
    max_bytes: Option<usize>,
) -> Result<MediaPreview, ApiError> {
    let clamped_max = max_bytes.map(|n| n.min(MAX_MEDIA_PREVIEW_BYTES));
    run_blocking(move || rs_core::read_media_preview(&path, clamped_max)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn inspect_sqlite_db(path: String) -> Result<SqliteDbOverview, ApiError> {
    run_blocking(move || rs_core::inspect_sqlite_db(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn query_sqlite_table(
    path: String,
    table_name: String,
    offset: usize,
    limit: usize,
) -> Result<SqliteTablePage, ApiError> {
    let clamped_limit = limit.min(MAX_SQLITE_QUERY_LIMIT);
    run_blocking(move || rs_core::query_sqlite_table(&path, &table_name, offset, clamped_limit))
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_net_connections() -> Result<Vec<NetConnectionConfig>, ApiError> {
    run_blocking(rs_core::list_net_connections).await
}

#[tauri::command(rename_all = "snake_case")]
async fn save_net_connection(config: NetConnectionConfig) -> Result<NetConnectionConfig, ApiError> {
    run_blocking(move || rs_core::save_net_connection(config)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn delete_net_connection(id: String) -> Result<(), ApiError> {
    run_blocking(move || rs_core::delete_net_connection(&id)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn net_list_dir(conn_id: String, remote_path: String) -> Result<DirListing, ApiError> {
    run_blocking(move || rs_core::net_list_dir(&conn_id, &remote_path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn net_download_to_local(
    conn_id: String,
    remote_path: String,
    local_target_dir: String,
) -> Result<OpStats, ApiError> {
    run_blocking(move || rs_core::net_download_to_local(&conn_id, &remote_path, &local_target_dir))
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn net_upload_from_local(
    conn_id: String,
    local_source_path: String,
    remote_target_dir: String,
) -> Result<OpStats, ApiError> {
    run_blocking(move || {
        rs_core::net_upload_from_local(&conn_id, &local_source_path, &remote_target_dir)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
async fn start_wifi_share(
    shared_dir: String,
    port: Option<u16>,
) -> Result<WifiShareStatus, ApiError> {
    run_blocking(move || rs_core::start_wifi_share(&shared_dir, port)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn stop_wifi_share() -> Result<WifiShareStatus, ApiError> {
    run_blocking(rs_core::stop_wifi_share).await
}

#[tauri::command(rename_all = "snake_case")]
async fn wifi_share_status() -> Result<WifiShareStatus, ApiError> {
    run_blocking(rs_core::wifi_share_status).await
}

#[tauri::command(rename_all = "snake_case")]
async fn run_shell_command(
    command: String,
    cwd: Option<String>,
    use_root: bool,
) -> Result<ShellCommandResult, ApiError> {
    run_blocking(move || rs_core::run_shell_command(&command, cwd.as_deref(), use_root)).await
}

// --- Storage Analyzer, Bookmarks, Privilege Mode, Multi-Keystore & Dev Toolbox ---

#[tauri::command(rename_all = "snake_case")]
async fn analyze_storage(path: String, top_n: Option<usize>) -> Result<StorageAnalysis, ApiError> {
    let clamped_top_n = top_n.map(|n| n.min(MAX_STORAGE_TOP_N));
    run_blocking(move || rs_core::analyze_storage(&path, clamped_top_n)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn clean_empty_dirs(path: String, dry_run: bool) -> Result<Vec<String>, ApiError> {
    run_blocking(move || rs_core::clean_empty_dirs(&path, dry_run)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn list_user_bookmarks() -> Result<Vec<BookmarkPath>, ApiError> {
    run_blocking(rs_core::list_user_bookmarks).await
}

#[tauri::command(rename_all = "snake_case")]
async fn add_user_bookmark(label: String, path: String) -> Result<Vec<BookmarkPath>, ApiError> {
    run_blocking(move || rs_core::add_user_bookmark(&label, &path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn remove_user_bookmark(path: String) -> Result<Vec<BookmarkPath>, ApiError> {
    run_blocking(move || rs_core::remove_user_bookmark(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn set_privilege_mode(mode: String) -> Result<String, ApiError> {
    rs_core::set_privilege_mode(&mode).map_err(ApiError::from)
}

#[tauri::command(rename_all = "snake_case")]
async fn get_privilege_mode() -> Result<String, ApiError> {
    Ok(rs_core::get_privilege_mode())
}

#[tauri::command(rename_all = "snake_case")]
async fn list_signing_keys() -> Result<Vec<SigningKeyInfo>, ApiError> {
    run_blocking(rs_core::list_signing_keys).await
}

#[tauri::command(rename_all = "snake_case")]
async fn generate_signing_key(
    name: String,
    common_name: String,
    organization: String,
) -> Result<SigningKeyInfo, ApiError> {
    run_blocking(move || rs_core::generate_signing_key(&name, &common_name, &organization)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn import_signing_key(
    name: String,
    key_pem: String,
    cert_pem: String,
) -> Result<SigningKeyInfo, ApiError> {
    run_blocking(move || rs_core::import_signing_key(&name, &key_pem, &cert_pem)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn delete_signing_key(id: String) -> Result<(), ApiError> {
    run_blocking(move || rs_core::delete_signing_key(&id)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn sign_apk_with_key_id(
    apk_path: String,
    output_path: Option<String>,
    key_id: String,
) -> Result<ApkSignResult, ApiError> {
    run_blocking(move || rs_core::sign_apk_with_key_id(&apk_path, output_path.as_deref(), &key_id))
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn transform_text(input: String, operation: String) -> Result<TextTransformResult, ApiError> {
    run_blocking(move || rs_core::transform_text(&input, &operation)).await
}

fn is_allowed_navigation_url(url: &tauri::Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    let scheme = url.scheme();
    let host = url.host_str();
    let port = url.port();

    let is_prod_origin = matches!(
        (scheme, host, port),
        ("tauri", Some("localhost"), None)
            | ("http", Some("tauri.localhost"), None)
            | ("https", Some("tauri.localhost"), None)
    );
    if is_prod_origin {
        return true;
    }

    #[cfg(debug_assertions)]
    if matches!(
        (scheme, host, port),
        ("http", Some("localhost" | "127.0.0.1"), Some(5173))
    ) {
        return true;
    }

    false
}

fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("rs-nav-guard")
        .on_navigation(|_webview, url| is_allowed_navigation_url(url))
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(navigation_guard_plugin())
        .setup(|app| {
            let app_dir = app.path().app_data_dir()?;
            rs_core::security::ensure_private_dir(&app_dir)?;
            rs_core::set_app_data_dir(app_dir);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // VFS & Archive
            get_bookmarks,
            default_bookmarks,
            list_dir,
            copy_entries,
            move_entries,
            delete_entries,
            create_dir,
            create_file,
            rename_entry,
            read_text_file,
            write_text_file,
            create_archive,
            extract_archive,
            batch_rename_preview,
            batch_rename_apply,
            get_entry_properties,
            set_permissions,
            create_symlink,
            search_entries,
            diff_text_files,
            diff_directories,
            set_root_mode,
            get_root_mode,
            analyze_storage,
            clean_empty_dirs,
            list_user_bookmarks,
            add_user_bookmark,
            remove_user_bookmark,
            set_privilege_mode,
            get_privilege_mode,
            // APK Toolkit
            inspect_apk,
            decompile_axml,
            save_axml_in_apk,
            edit_apk_metadata,
            list_arsc_strings,
            update_arsc_strings,
            list_dex_classes,
            disassemble_dex_class,
            search_dex_strings,
            replace_dex_strings,
            sign_and_align_apk,
            merge_split_apk,
            list_installed_apks,
            list_signing_keys,
            generate_signing_key,
            import_signing_key,
            delete_signing_key,
            sign_apk_with_key_id,
            // Editors, SQLite, Network, Wi-Fi Share, Shell & Dev Toolbox
            read_encoded_text,
            write_encoded_text,
            read_hex_chunk,
            patch_hex_bytes,
            search_hex_bytes,
            read_media_preview,
            inspect_sqlite_db,
            query_sqlite_table,
            list_net_connections,
            save_net_connection,
            delete_net_connection,
            net_list_dir,
            net_download_to_local,
            net_upload_from_local,
            start_wifi_share,
            stop_wifi_share,
            wifi_share_status,
            run_shell_command,
            transform_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running RS Manager tauri application");
}
