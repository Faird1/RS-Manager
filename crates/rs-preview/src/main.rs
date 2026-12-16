use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use axum::body::Bytes;
use axum::extract::{rejection::JsonRejection, FromRequest, Request};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use rs_core::{
    ApiError, ApkEditMetaRequest, ApkInfo, ApkSignResult, ArchiveFormat, ArscStringEntry,
    ArscUpdateItem, BatchRenamePreviewItem, BatchRenameRule, BookmarkPath, CoreError,
    DexClassSummary, DexStringHit, DirDiffItem, DirListing, EncodedTextDocument, EntryProperties,
    FileEntry, HexBytePatch, HexChunk, InstalledAppEntry, MediaPreview, NetConnectionConfig,
    OpStats, SearchHit, SearchQuery, ShellCommandResult, SortBy, SqliteDbOverview, SqliteTablePage,
    TextDiffResult, TextDocument, WifiShareStatus,
};
use serde::Deserialize;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

#[derive(Debug)]
struct AppError(StatusCode, ApiError);

impl From<CoreError> for AppError {
    fn from(err: CoreError) -> Self {
        let status = match &err {
            CoreError::NotFound(_) => StatusCode::NOT_FOUND,
            CoreError::PermissionDenied(_) => StatusCode::FORBIDDEN,
            CoreError::AlreadyExists(_) => StatusCode::CONFLICT,
            CoreError::InvalidInput(_)
            | CoreError::BinaryFile(_)
            | CoreError::FileTooLarge { .. }
            | CoreError::Archive(_) => StatusCode::BAD_REQUEST,
            CoreError::Network(_) => StatusCode::BAD_GATEWAY,
            CoreError::Unsupported(_) => StatusCode::NOT_IMPLEMENTED,
            CoreError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, ApiError::from(err))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

struct AppJson<T>(T);

impl<S, T> FromRequest<S> for AppJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(rejection) => Err(AppError(
                StatusCode::BAD_REQUEST,
                ApiError {
                    code: "invalid_input".to_string(),
                    message: rejection.body_text(),
                },
            )),
        }
    }
}

fn validate_optional_empty_body(body: &Bytes) -> Result<(), AppError> {
    if !body.is_empty() {
        serde_json::from_slice::<serde_json::Value>(body).map_err(|err| {
            AppError(
                StatusCode::BAD_REQUEST,
                ApiError {
                    code: "invalid_input".to_string(),
                    message: format!("Invalid JSON body: {err}"),
                },
            )
        })?;
    }
    Ok(())
}

async fn run_blocking<T, F>(f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CoreError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|err| {
            AppError(
                StatusCode::INTERNAL_SERVER_ERROR,
                ApiError {
                    code: "io_error".to_string(),
                    message: format!("Background task failed: {err}"),
                },
            )
        })?
        .map_err(AppError::from)
}

// --- Request Payloads ---

#[derive(Debug, Deserialize)]
struct ListDirRequest {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
    #[serde(default)]
    sort_by: SortBy,
}

#[derive(Debug, Deserialize)]
struct TransferEntriesRequest {
    sources: Vec<String>,
    target_dir: String,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
struct DeleteEntriesRequest {
    paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CreateEntryRequest {
    parent_dir: String,
    name: String,
}

#[derive(Debug, Deserialize)]
struct RenameEntryRequest {
    path: String,
    new_name: String,
}

#[derive(Debug, Deserialize)]
struct ReadTextFileRequest {
    path: String,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct WriteTextFileRequest {
    path: String,
    content: String,
}

#[derive(Debug, Deserialize)]
struct CreateArchiveRequest {
    sources: Vec<String>,
    archive_path: String,
    format: ArchiveFormat,
}

#[derive(Debug, Deserialize)]
struct ExtractArchiveRequest {
    archive_path: String,
    target_dir: String,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
struct BatchRenameRequest {
    paths: Vec<String>,
    rule: BatchRenameRule,
}

#[derive(Debug, Deserialize)]
struct EntryPropertiesRequest {
    path: String,
    #[serde(default)]
    compute_hashes: bool,
}

#[derive(Debug, Deserialize)]
struct SetPermissionsRequest {
    path: String,
    mode_octal: String,
    #[serde(default)]
    recursive: bool,
}

#[derive(Debug, Deserialize)]
struct CreateSymlinkRequest {
    target_path: String,
    link_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SearchEntriesPayload {
    Wrapped { query: SearchQuery },
    Direct(SearchQuery),
}

#[derive(Debug, Deserialize)]
struct DiffTextFilesRequest {
    left_path: String,
    right_path: String,
}

#[derive(Debug, Deserialize)]
struct DiffDirectoriesRequest {
    left_dir: String,
    right_dir: String,
}

#[derive(Debug, Deserialize)]
struct SetRootModeRequest {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
struct InspectApkRequest {
    apk_path: String,
}

#[derive(Debug, Deserialize)]
struct DecompileAxmlRequest {
    path_or_vfs: String,
}

#[derive(Debug, Deserialize)]
struct SaveAxmlInApkRequest {
    apk_path: String,
    entry_name: String,
    xml_text: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum EditApkMetadataPayload {
    Wrapped { req: ApkEditMetaRequest },
    Direct(ApkEditMetaRequest),
}

#[derive(Debug, Deserialize)]
struct ListArscStringsRequest {
    apk_path: String,
    #[serde(default)]
    locale_filter: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateArscStringsRequest {
    apk_path: String,
    updates: Vec<ArscUpdateItem>,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct ListDexClassesRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DisassembleDexClassRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    dex_name: Option<String>,
    class_descriptor: String,
}

#[derive(Debug, Deserialize)]
struct SearchDexStringsRequest {
    apk_or_dex_path: String,
    query: String,
    #[serde(default)]
    use_regex: bool,
}

#[derive(Debug, Deserialize)]
struct ReplaceDexStringsRequest {
    apk_or_dex_path: String,
    #[serde(default)]
    dex_name: Option<String>,
    find: String,
    replace: String,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct SignAndAlignApkRequest {
    apk_path: String,
    #[serde(default)]
    output_path: Option<String>,
    #[serde(default)]
    key_pem: Option<String>,
    #[serde(default)]
    cert_pem: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MergeSplitApkRequest {
    bundle_path: String,
    output_apk_path: String,
    #[serde(default)]
    auto_sign: bool,
}

#[derive(Debug, Deserialize)]
struct ReadEncodedTextRequest {
    path: String,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WriteEncodedTextRequest {
    path: String,
    content: String,
    encoding: String,
    line_ending: String,
}

#[derive(Debug, Deserialize)]
struct ReadHexChunkRequest {
    path: String,
    offset: u64,
    length: usize,
}

#[derive(Debug, Deserialize)]
struct PatchHexBytesRequest {
    path: String,
    patches: Vec<HexBytePatch>,
}

#[derive(Debug, Deserialize)]
struct SearchHexBytesRequest {
    path: String,
    pattern_hex_or_ascii: String,
    #[serde(default)]
    is_hex: bool,
    max_hits: usize,
}

#[derive(Debug, Deserialize)]
struct ReadMediaPreviewRequest {
    path: String,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct PathOnlyRequest {
    path: String,
}

#[derive(Debug, Deserialize)]
struct QuerySqliteTableRequest {
    path: String,
    table_name: String,
    offset: usize,
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SaveNetConnectionPayload {
    Wrapped { config: NetConnectionConfig },
    Direct(NetConnectionConfig),
}

#[derive(Debug, Deserialize)]
struct DeleteNetConnectionRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
struct NetListDirRequest {
    conn_id: String,
    remote_path: String,
}

#[derive(Debug, Deserialize)]
struct NetDownloadRequest {
    conn_id: String,
    remote_path: String,
    local_target_dir: String,
}

#[derive(Debug, Deserialize)]
struct NetUploadRequest {
    conn_id: String,
    local_source_path: String,
    remote_target_dir: String,
}

#[derive(Debug, Deserialize)]
struct StartWifiShareRequest {
    shared_dir: String,
    #[serde(default)]
    port: Option<u16>,
}

#[derive(Debug, Deserialize)]
struct RunShellCommandRequest {
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    use_root: bool,
}

// --- Handlers: VFS & Archive ---

async fn handle_get_bookmarks(body: Bytes) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    validate_optional_empty_body(&body)?;
    let bookmarks = tokio::task::spawn_blocking(rs_core::default_bookmarks)
        .await
        .map_err(|err| {
            AppError(
                StatusCode::INTERNAL_SERVER_ERROR,
                ApiError {
                    code: "io_error".to_string(),
                    message: format!("Background task failed: {err}"),
                },
            )
        })?;
    Ok(Json(bookmarks))
}

async fn handle_list_dir(
    AppJson(req): AppJson<ListDirRequest>,
) -> Result<Json<DirListing>, AppError> {
    let listing =
        run_blocking(move || rs_core::list_dir(req.path.as_deref(), req.show_hidden, req.sort_by))
            .await?;
    Ok(Json(listing))
}

async fn handle_copy_entries(
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats =
        run_blocking(move || rs_core::copy_entries(&req.sources, &req.target_dir, req.overwrite))
            .await?;
    Ok(Json(stats))
}

async fn handle_move_entries(
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats =
        run_blocking(move || rs_core::move_entries(&req.sources, &req.target_dir, req.overwrite))
            .await?;
    Ok(Json(stats))
}

async fn handle_delete_entries(
    AppJson(req): AppJson<DeleteEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || rs_core::delete_entries(&req.paths)).await?;
    Ok(Json(stats))
}

async fn handle_create_dir(
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rs_core::create_dir(&req.parent_dir, &req.name)).await?;
    Ok(Json(entry))
}

async fn handle_create_file(
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rs_core::create_file(&req.parent_dir, &req.name)).await?;
    Ok(Json(entry))
}

async fn handle_rename_entry(
    AppJson(req): AppJson<RenameEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rs_core::rename_entry(&req.path, &req.new_name)).await?;
    Ok(Json(entry))
}

async fn handle_read_text_file(
    AppJson(req): AppJson<ReadTextFileRequest>,
) -> Result<Json<TextDocument>, AppError> {
    let doc = run_blocking(move || rs_core::read_text_file(&req.path, req.max_bytes)).await?;
    Ok(Json(doc))
}

async fn handle_write_text_file(
    AppJson(req): AppJson<WriteTextFileRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rs_core::write_text_file(&req.path, &req.content)).await?;
    Ok(Json(entry))
}

async fn handle_create_archive(
    AppJson(req): AppJson<CreateArchiveRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry =
        run_blocking(move || rs_core::create_archive(&req.sources, &req.archive_path, req.format))
            .await?;
    Ok(Json(entry))
}

async fn handle_extract_archive(
    AppJson(req): AppJson<ExtractArchiveRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || {
        rs_core::extract_archive(&req.archive_path, &req.target_dir, req.overwrite)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_batch_rename_preview(
    AppJson(req): AppJson<BatchRenameRequest>,
) -> Result<Json<Vec<BatchRenamePreviewItem>>, AppError> {
    let items =
        run_blocking(move || rs_core::batch_rename_preview(&req.paths, &req.rule)).await?;
    Ok(Json(items))
}

async fn handle_batch_rename_apply(
    AppJson(req): AppJson<BatchRenameRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || rs_core::batch_rename_apply(&req.paths, &req.rule)).await?;
    Ok(Json(stats))
}

async fn handle_get_entry_properties(
    AppJson(req): AppJson<EntryPropertiesRequest>,
) -> Result<Json<EntryProperties>, AppError> {
    let props =
        run_blocking(move || rs_core::get_entry_properties(&req.path, req.compute_hashes)).await?;
    Ok(Json(props))
}

async fn handle_set_permissions(
    AppJson(req): AppJson<SetPermissionsRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry =
        run_blocking(move || rs_core::set_permissions(&req.path, &req.mode_octal, req.recursive))
            .await?;
    Ok(Json(entry))
}

async fn handle_create_symlink(
    AppJson(req): AppJson<CreateSymlinkRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry =
        run_blocking(move || rs_core::create_symlink(&req.target_path, &req.link_path)).await?;
    Ok(Json(entry))
}

async fn handle_search_entries(
    AppJson(payload): AppJson<SearchEntriesPayload>,
) -> Result<Json<Vec<SearchHit>>, AppError> {
    let query = match payload {
        SearchEntriesPayload::Wrapped { query } | SearchEntriesPayload::Direct(query) => query,
    };
    let hits = run_blocking(move || rs_core::search_entries(&query)).await?;
    Ok(Json(hits))
}

async fn handle_diff_text_files(
    AppJson(req): AppJson<DiffTextFilesRequest>,
) -> Result<Json<TextDiffResult>, AppError> {
    let res =
        run_blocking(move || rs_core::diff_text_files(&req.left_path, &req.right_path)).await?;
    Ok(Json(res))
}

async fn handle_diff_directories(
    AppJson(req): AppJson<DiffDirectoriesRequest>,
) -> Result<Json<Vec<DirDiffItem>>, AppError> {
    let res =
        run_blocking(move || rs_core::diff_directories(&req.left_dir, &req.right_dir)).await?;
    Ok(Json(res))
}

async fn handle_set_root_mode(
    AppJson(req): AppJson<SetRootModeRequest>,
) -> Result<Json<()>, AppError> {
    rs_core::set_root_mode(req.enabled);
    Ok(Json(()))
}

async fn handle_get_root_mode(body: Bytes) -> Result<Json<bool>, AppError> {
    validate_optional_empty_body(&body)?;
    Ok(Json(rs_core::get_root_mode()))
}

// --- Handlers: APK Toolkit ---

async fn handle_inspect_apk(
    AppJson(req): AppJson<InspectApkRequest>,
) -> Result<Json<ApkInfo>, AppError> {
    let info = run_blocking(move || rs_core::inspect_apk(&req.apk_path)).await?;
    Ok(Json(info))
}

async fn handle_decompile_axml(
    AppJson(req): AppJson<DecompileAxmlRequest>,
) -> Result<Json<String>, AppError> {
    let xml = run_blocking(move || rs_core::decompile_axml(&req.path_or_vfs)).await?;
    Ok(Json(xml))
}

async fn handle_save_axml_in_apk(
    AppJson(req): AppJson<SaveAxmlInApkRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || {
        rs_core::save_axml_in_apk(&req.apk_path, &req.entry_name, &req.xml_text)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_edit_apk_metadata(
    AppJson(payload): AppJson<EditApkMetadataPayload>,
) -> Result<Json<ApkSignResult>, AppError> {
    let req = match payload {
        EditApkMetadataPayload::Wrapped { req } | EditApkMetadataPayload::Direct(req) => req,
    };
    let res = run_blocking(move || rs_core::edit_apk_metadata(&req)).await?;
    Ok(Json(res))
}

async fn handle_list_arsc_strings(
    AppJson(req): AppJson<ListArscStringsRequest>,
) -> Result<Json<Vec<ArscStringEntry>>, AppError> {
    let entries = run_blocking(move || {
        rs_core::list_arsc_strings(
            &req.apk_path,
            req.locale_filter.as_deref(),
            req.query.as_deref(),
        )
    })
    .await?;
    Ok(Json(entries))
}

async fn handle_update_arsc_strings(
    AppJson(req): AppJson<UpdateArscStringsRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(move || {
        rs_core::update_arsc_strings(&req.apk_path, &req.updates, req.auto_sign)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_list_dex_classes(
    AppJson(req): AppJson<ListDexClassesRequest>,
) -> Result<Json<Vec<DexClassSummary>>, AppError> {
    let classes =
        run_blocking(move || rs_core::list_dex_classes(&req.apk_or_dex_path, req.query.as_deref()))
            .await?;
    Ok(Json(classes))
}

async fn handle_disassemble_dex_class(
    AppJson(req): AppJson<DisassembleDexClassRequest>,
) -> Result<Json<String>, AppError> {
    let smali = run_blocking(move || {
        rs_core::disassemble_dex_class(
            &req.apk_or_dex_path,
            req.dex_name.as_deref(),
            &req.class_descriptor,
        )
    })
    .await?;
    Ok(Json(smali))
}

async fn handle_search_dex_strings(
    AppJson(req): AppJson<SearchDexStringsRequest>,
) -> Result<Json<Vec<DexStringHit>>, AppError> {
    let hits = run_blocking(move || {
        rs_core::search_dex_strings(&req.apk_or_dex_path, &req.query, req.use_regex)
    })
    .await?;
    Ok(Json(hits))
}

async fn handle_replace_dex_strings(
    AppJson(req): AppJson<ReplaceDexStringsRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || {
        rs_core::replace_dex_strings(
            &req.apk_or_dex_path,
            req.dex_name.as_deref(),
            &req.find,
            &req.replace,
            req.auto_sign,
        )
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_sign_and_align_apk(
    AppJson(req): AppJson<SignAndAlignApkRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(move || {
        rs_core::sign_and_align_apk(
            &req.apk_path,
            req.output_path.as_deref(),
            req.key_pem.as_deref(),
            req.cert_pem.as_deref(),
        )
    })
    .await?;
    Ok(Json(res))
}

async fn handle_merge_split_apk(
    AppJson(req): AppJson<MergeSplitApkRequest>,
) -> Result<Json<ApkSignResult>, AppError> {
    let res = run_blocking(move || {
        rs_core::merge_split_apk(&req.bundle_path, &req.output_apk_path, req.auto_sign)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_list_installed_apks(
    body: Bytes,
) -> Result<Json<Vec<InstalledAppEntry>>, AppError> {
    validate_optional_empty_body(&body)?;
    let apps = run_blocking(rs_core::list_installed_apks).await?;
    Ok(Json(apps))
}

// --- Handlers: Editors, SQLite, Network, Wi-Fi Share, Shell ---

async fn handle_read_encoded_text(
    AppJson(req): AppJson<ReadEncodedTextRequest>,
) -> Result<Json<EncodedTextDocument>, AppError> {
    let doc =
        run_blocking(move || rs_core::read_encoded_text(&req.path, req.encoding.as_deref())).await?;
    Ok(Json(doc))
}

async fn handle_write_encoded_text(
    AppJson(req): AppJson<WriteEncodedTextRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || {
        rs_core::write_encoded_text(&req.path, &req.content, &req.encoding, &req.line_ending)
    })
    .await?;
    Ok(Json(entry))
}

async fn handle_read_hex_chunk(
    AppJson(req): AppJson<ReadHexChunkRequest>,
) -> Result<Json<HexChunk>, AppError> {
    let chunk =
        run_blocking(move || rs_core::read_hex_chunk(&req.path, req.offset, req.length)).await?;
    Ok(Json(chunk))
}

async fn handle_patch_hex_bytes(
    AppJson(req): AppJson<PatchHexBytesRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rs_core::patch_hex_bytes(&req.path, &req.patches)).await?;
    Ok(Json(entry))
}

async fn handle_search_hex_bytes(
    AppJson(req): AppJson<SearchHexBytesRequest>,
) -> Result<Json<Vec<u64>>, AppError> {
    let offsets = run_blocking(move || {
        rs_core::search_hex_bytes(
            &req.path,
            &req.pattern_hex_or_ascii,
            req.is_hex,
            req.max_hits,
        )
    })
    .await?;
    Ok(Json(offsets))
}

async fn handle_read_media_preview(
    AppJson(req): AppJson<ReadMediaPreviewRequest>,
) -> Result<Json<MediaPreview>, AppError> {
    let media =
        run_blocking(move || rs_core::read_media_preview(&req.path, req.max_bytes)).await?;
    Ok(Json(media))
}

async fn handle_inspect_sqlite_db(
    AppJson(req): AppJson<PathOnlyRequest>,
) -> Result<Json<SqliteDbOverview>, AppError> {
    let db = run_blocking(move || rs_core::inspect_sqlite_db(&req.path)).await?;
    Ok(Json(db))
}

async fn handle_query_sqlite_table(
    AppJson(req): AppJson<QuerySqliteTableRequest>,
) -> Result<Json<SqliteTablePage>, AppError> {
    let page = run_blocking(move || {
        rs_core::query_sqlite_table(&req.path, &req.table_name, req.offset, req.limit)
    })
    .await?;
    Ok(Json(page))
}

async fn handle_list_net_connections(
    body: Bytes,
) -> Result<Json<Vec<NetConnectionConfig>>, AppError> {
    validate_optional_empty_body(&body)?;
    let conns = run_blocking(rs_core::list_net_connections).await?;
    Ok(Json(conns))
}

async fn handle_save_net_connection(
    AppJson(payload): AppJson<SaveNetConnectionPayload>,
) -> Result<Json<NetConnectionConfig>, AppError> {
    let config = match payload {
        SaveNetConnectionPayload::Wrapped { config }
        | SaveNetConnectionPayload::Direct(config) => config,
    };
    let saved = run_blocking(move || rs_core::save_net_connection(config)).await?;
    Ok(Json(saved))
}

async fn handle_delete_net_connection(
    AppJson(req): AppJson<DeleteNetConnectionRequest>,
) -> Result<Json<()>, AppError> {
    run_blocking(move || rs_core::delete_net_connection(&req.id)).await?;
    Ok(Json(()))
}

async fn handle_net_list_dir(
    AppJson(req): AppJson<NetListDirRequest>,
) -> Result<Json<DirListing>, AppError> {
    let listing =
        run_blocking(move || rs_core::net_list_dir(&req.conn_id, &req.remote_path)).await?;
    Ok(Json(listing))
}

async fn handle_net_download_to_local(
    AppJson(req): AppJson<NetDownloadRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || {
        rs_core::net_download_to_local(&req.conn_id, &req.remote_path, &req.local_target_dir)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_net_upload_from_local(
    AppJson(req): AppJson<NetUploadRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || {
        rs_core::net_upload_from_local(&req.conn_id, &req.local_source_path, &req.remote_target_dir)
    })
    .await?;
    Ok(Json(stats))
}

async fn handle_start_wifi_share(
    AppJson(req): AppJson<StartWifiShareRequest>,
) -> Result<Json<WifiShareStatus>, AppError> {
    let status =
        run_blocking(move || rs_core::start_wifi_share(&req.shared_dir, req.port)).await?;
    Ok(Json(status))
}

async fn handle_stop_wifi_share(body: Bytes) -> Result<Json<WifiShareStatus>, AppError> {
    validate_optional_empty_body(&body)?;
    let status = run_blocking(rs_core::stop_wifi_share).await?;
    Ok(Json(status))
}

async fn handle_wifi_share_status(body: Bytes) -> Result<Json<WifiShareStatus>, AppError> {
    validate_optional_empty_body(&body)?;
    let status = run_blocking(rs_core::wifi_share_status).await?;
    Ok(Json(status))
}

async fn handle_run_shell_command(
    AppJson(req): AppJson<RunShellCommandRequest>,
) -> Result<Json<ShellCommandResult>, AppError> {
    let res = run_blocking(move || {
        rs_core::run_shell_command(&req.command, req.cwd.as_deref(), req.use_root)
    })
    .await?;
    Ok(Json(res))
}

async fn handle_api_not_found() -> AppError {
    AppError(
        StatusCode::NOT_FOUND,
        ApiError {
            code: "not_found".to_string(),
            message: "Unknown API endpoint".to_string(),
        },
    )
}

fn resolve_ui_dist() -> PathBuf {
    if let Some(env_dist) = std::env::var_os("RS_MANAGER_UI_DIST").filter(|v| !v.is_empty()) {
        return PathBuf::from(env_dist);
    }

    if let Some(legacy_dist) = std::env::var_os("LOOL_UI_DIST").filter(|v| !v.is_empty()) {
        return PathBuf::from(legacy_dist);
    }

    let local_dist = PathBuf::from("./ui/dist");
    if local_dist.is_dir() {
        return local_dist;
    }

    let repo_dist = PathBuf::from("/home/antigravity/Faird1/lool/ui/dist");
    if repo_dist.is_dir() {
        return repo_dist;
    }

    let manifest_dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist");
    if manifest_dist.is_dir() {
        return manifest_dist;
    }

    local_dist
}

fn build_app(dist_dir: &Path) -> Router {
    let api_router = Router::new()
        // VFS & Archive
        .route("/get_bookmarks", post(handle_get_bookmarks))
        .route("/default_bookmarks", post(handle_get_bookmarks))
        .route("/list_dir", post(handle_list_dir))
        .route("/copy_entries", post(handle_copy_entries))
        .route("/move_entries", post(handle_move_entries))
        .route("/delete_entries", post(handle_delete_entries))
        .route("/create_dir", post(handle_create_dir))
        .route("/create_file", post(handle_create_file))
        .route("/rename_entry", post(handle_rename_entry))
        .route("/read_text_file", post(handle_read_text_file))
        .route("/write_text_file", post(handle_write_text_file))
        .route("/create_archive", post(handle_create_archive))
        .route("/extract_archive", post(handle_extract_archive))
        .route("/batch_rename_preview", post(handle_batch_rename_preview))
        .route("/batch_rename_apply", post(handle_batch_rename_apply))
        .route("/get_entry_properties", post(handle_get_entry_properties))
        .route("/set_permissions", post(handle_set_permissions))
        .route("/create_symlink", post(handle_create_symlink))
        .route("/search_entries", post(handle_search_entries))
        .route("/diff_text_files", post(handle_diff_text_files))
        .route("/diff_directories", post(handle_diff_directories))
        .route("/set_root_mode", post(handle_set_root_mode))
        .route("/get_root_mode", post(handle_get_root_mode))
        // APK Toolkit
        .route("/inspect_apk", post(handle_inspect_apk))
        .route("/decompile_axml", post(handle_decompile_axml))
        .route("/save_axml_in_apk", post(handle_save_axml_in_apk))
        .route("/edit_apk_metadata", post(handle_edit_apk_metadata))
        .route("/list_arsc_strings", post(handle_list_arsc_strings))
        .route("/update_arsc_strings", post(handle_update_arsc_strings))
        .route("/list_dex_classes", post(handle_list_dex_classes))
        .route("/disassemble_dex_class", post(handle_disassemble_dex_class))
        .route("/search_dex_strings", post(handle_search_dex_strings))
        .route("/replace_dex_strings", post(handle_replace_dex_strings))
        .route("/sign_and_align_apk", post(handle_sign_and_align_apk))
        .route("/merge_split_apk", post(handle_merge_split_apk))
        .route("/list_installed_apks", post(handle_list_installed_apks))
        // Editors, SQLite, Network, Wi-Fi Share, Shell
        .route("/read_encoded_text", post(handle_read_encoded_text))
        .route("/write_encoded_text", post(handle_write_encoded_text))
        .route("/read_hex_chunk", post(handle_read_hex_chunk))
        .route("/patch_hex_bytes", post(handle_patch_hex_bytes))
        .route("/search_hex_bytes", post(handle_search_hex_bytes))
        .route("/read_media_preview", post(handle_read_media_preview))
        .route("/inspect_sqlite_db", post(handle_inspect_sqlite_db))
        .route("/query_sqlite_table", post(handle_query_sqlite_table))
        .route("/list_net_connections", post(handle_list_net_connections))
        .route("/save_net_connection", post(handle_save_net_connection))
        .route(
            "/delete_net_connection",
            post(handle_delete_net_connection),
        )
        .route("/net_list_dir", post(handle_net_list_dir))
        .route("/net_download_to_local", post(handle_net_download_to_local))
        .route("/net_upload_from_local", post(handle_net_upload_from_local))
        .route("/start_wifi_share", post(handle_start_wifi_share))
        .route("/stop_wifi_share", post(handle_stop_wifi_share))
        .route("/wifi_share_status", post(handle_wifi_share_status))
        .route("/run_shell_command", post(handle_run_shell_command))
        .fallback(handle_api_not_found);

    let index_file = dist_dir.join("index.html");
    let static_service = ServeDir::new(dist_dir)
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(index_file));

    Router::new()
        .nest("/api", api_router)
        .fallback_service(static_service)
        .layer(CorsLayer::permissive())
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(3000);
    let dist_dir = resolve_ui_dist();

    if !dist_dir.join("index.html").is_file() {
        eprintln!(
            "Warning: UI dist not found at {}. Build frontend via `cd ui && npm install && npm run build`.",
            dist_dir.display()
        );
    }

    let app = build_app(&dist_dir);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .unwrap_or_else(|err| panic!("Failed to bind {addr}: {err}"));

    println!("rs-preview listening on http://{addr}");
    println!("Serving static assets from {}", dist_dir.display());

    axum::serve(listener, app)
        .await
        .unwrap_or_else(|err| panic!("Preview server error: {err}"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request};
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use tempfile::TempDir;
    use tower::ServiceExt;

    async fn call_json(app: &Router, uri: &str, payload: Value) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json_val: Value = serde_json::from_slice(&bytes).unwrap();
        (status, json_val)
    }

    #[tokio::test]
    async fn api_roundtrip_and_error_mapping() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(
            dist.join("index.html"),
            "<html><body>RS Manager</body></html>",
        )
        .unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let work_str = work.to_string_lossy().to_string();

        let app = build_app(&dist);

        // 1. get_bookmarks & default_bookmarks
        let (status, bookmarks) = call_json(&app, "/api/get_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(bookmarks.as_array().is_some_and(|a| !a.is_empty()));

        let (status, bookmarks2) = call_json(&app, "/api/default_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bookmarks, bookmarks2);

        // 2. create_dir & create_file & write_text_file & read_text_file
        let (status, _) = call_json(
            &app,
            "/api/create_dir",
            json!({ "parent_dir": work_str, "name": "sub" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, created) = call_json(
            &app,
            "/api/create_file",
            json!({ "parent_dir": work_str, "name": "hello.txt" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let file_path = created["path"].as_str().unwrap().to_string();

        let (status, _) = call_json(
            &app,
            "/api/write_text_file",
            json!({ "path": file_path, "content": "Привет, RS Manager!" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, doc) =
            call_json(&app, "/api/read_text_file", json!({ "path": file_path })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(doc["content"], "Привет, RS Manager!");

        // 3. list_dir
        let (status, listing) = call_json(
            &app,
            "/api/list_dir",
            json!({ "path": work_str, "show_hidden": false, "sort_by": "name" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listing["entries"].as_array().unwrap().len(), 2);

        // 4. copy_entries + conflict 409 + overwrite 200
        let sub_dir = work.join("sub").to_string_lossy().to_string();
        let (status, stats) = call_json(
            &app,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stats["processed_files"], 1);

        let (status, conflict) = call_json(
            &app,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(conflict["code"], "already_exists");

        let (status, _) = call_json(
            &app,
            "/api/copy_entries",
            json!({ "sources": [file_path], "target_dir": sub_dir, "overwrite": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // 5. rename_entry & move_entries & delete_entries
        let (status, renamed) = call_json(
            &app,
            "/api/rename_entry",
            json!({ "path": file_path, "new_name": "renamed.txt" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let renamed_path = renamed["path"].as_str().unwrap().to_string();

        let moved_dir = work.join("moved");
        std::fs::create_dir_all(&moved_dir).unwrap();
        let moved_dir_str = moved_dir.to_string_lossy().to_string();
        let (status, _) = call_json(
            &app,
            "/api/move_entries",
            json!({ "sources": [renamed_path], "target_dir": moved_dir_str, "overwrite": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let moved_file = moved_dir.join("renamed.txt").to_string_lossy().to_string();
        let (status, deleted) = call_json(
            &app,
            "/api/delete_entries",
            json!({ "paths": [moved_file] }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(deleted["processed_files"], 1);

        // 6. NotFound error mapping -> 404
        let missing = work.join("does-not-exist").to_string_lossy().to_string();
        let (status, err_json) = call_json(
            &app,
            "/api/list_dir",
            json!({ "path": missing, "show_hidden": false, "sort_by": "name" }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        // 7. InvalidInput error mapping -> 400
        let (status, err_json) =
            call_json(&app, "/api/read_text_file", json!({ "path": work_str })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_json["code"], "invalid_input");

        // 8. Malformed JSON payload -> 400 invalid_input
        let bad_req = Request::builder()
            .method(Method::POST)
            .uri("/api/list_dir")
            .header("content-type", "application/json")
            .body(Body::from("{bad json"))
            .unwrap();
        let bad_resp = app.clone().oneshot(bad_req).await.unwrap();
        assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
        let bad_bytes = bad_resp.into_body().collect().await.unwrap().to_bytes();
        let bad_json: Value = serde_json::from_slice(&bad_bytes).unwrap();
        assert_eq!(bad_json["code"], "invalid_input");

        // 9. Binary file -> 200 OK with is_binary and hex_preview
        let bin_path = work.join("sample.bin");
        std::fs::write(&bin_path, b"\x7fELF\x00\x01\x02\x03").unwrap();
        let (status, bin_doc) = call_json(
            &app,
            "/api/read_text_file",
            json!({ "path": bin_path.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bin_doc["is_binary"], true);
        assert!(bin_doc["hex_preview"].as_str().is_some());

        // 10. Root mode toggle roundtrip
        let (status, root_val) = call_json(&app, "/api/get_root_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(root_val, false);
        let (status, _) =
            call_json(&app, "/api/set_root_mode", json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::OK);
        let (status, root_val2) = call_json(&app, "/api/get_root_mode", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(root_val2, true);
        let _ = call_json(&app, "/api/set_root_mode", json!({ "enabled": false })).await;

        // 11. Unknown API endpoint -> 404 JSON
        let (status, err_json) = call_json(&app, "/api/does_not_exist", json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        // 12. SPA fallback serves index.html
        let spa_req = Request::builder()
            .method(Method::GET)
            .uri("/pane/left")
            .body(Body::empty())
            .unwrap();
        let spa_resp = app.oneshot(spa_req).await.unwrap();
        assert_eq!(spa_resp.status(), StatusCode::OK);
        let body_bytes = spa_resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            String::from_utf8_lossy(&body_bytes),
            "<html><body>RS Manager</body></html>"
        );
    }

    #[tokio::test]
    async fn wave2_endpoints_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let dist = tmp.path().join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "<html></html>").unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let f1 = work.join("photo_1.jpg");
        let f2 = work.join("photo_2.jpg");
        std::fs::write(&f1, b"jpg1").unwrap();
        std::fs::write(&f2, b"jpg2").unwrap();

        let app = build_app(&dist);

        // 1. batch_rename_preview
        let (status, preview) = call_json(
            &app,
            "/api/batch_rename_preview",
            json!({
                "paths": [f1.to_string_lossy(), f2.to_string_lossy()],
                "rule": {
                    "pattern": "photo",
                    "replacement": "img",
                    "use_regex": false,
                    "start_index": 1
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let items = preview.as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["new_name"], "img_1.jpg");
        assert_eq!(items[1]["new_name"], "img_2.jpg");
        assert_eq!(items[0]["conflict"], false);

        // 2. inspect_apk error handling (missing file -> 404, invalid zip -> 400)
        let missing_apk = work.join("missing.apk");
        let (status, err_json) = call_json(
            &app,
            "/api/inspect_apk",
            json!({ "apk_path": missing_apk.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        let bad_apk = work.join("not_an_apk.apk");
        std::fs::write(&bad_apk, b"not a zip archive").unwrap();
        let (status, err_json) = call_json(
            &app,
            "/api/inspect_apk",
            json!({ "apk_path": bad_apk.to_string_lossy() }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_json["code"], "archive_error");

        // 3. wifi_share_status
        let (status, wifi) = call_json(&app, "/api/wifi_share_status", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(wifi.get("running").and_then(|v| v.as_bool()).is_some());

        // 4. run_shell_command
        let (status, shell) = call_json(
            &app,
            "/api/run_shell_command",
            json!({
                "command": "echo rs-manager-ok",
                "cwd": work.to_string_lossy(),
                "use_root": false
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(shell["exit_code"], 0);
        assert_eq!(shell["stdout"].as_str().unwrap().trim(), "rs-manager-ok");
    }
}
