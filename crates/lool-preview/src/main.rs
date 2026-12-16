use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use axum::body::Bytes;
use axum::extract::{rejection::JsonRejection, FromRequest, Request};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use lool_core::{
    copy_entries, create_dir, create_file, default_bookmarks, delete_entries, list_dir,
    move_entries, read_text_file, rename_entry, write_text_file, ApiError, BookmarkPath, CoreError,
    DirListing, FileEntry, OpStats, SortBy, TextDocument,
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
            | CoreError::FileTooLarge { .. } => StatusCode::BAD_REQUEST,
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
}

#[derive(Debug, Deserialize)]
struct WriteTextFileRequest {
    path: String,
    content: String,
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

async fn handle_get_bookmarks(body: Bytes) -> Result<Json<Vec<BookmarkPath>>, AppError> {
    if !body.is_empty() {
        serde_json::from_slice::<serde_json::Value>(&body).map_err(|err| {
            AppError(
                StatusCode::BAD_REQUEST,
                ApiError {
                    code: "invalid_input".to_string(),
                    message: format!("Invalid JSON body: {err}"),
                },
            )
        })?;
    }
    let bookmarks = tokio::task::spawn_blocking(default_bookmarks)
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
        run_blocking(move || list_dir(req.path.as_deref(), req.show_hidden, req.sort_by)).await?;
    Ok(Json(listing))
}

async fn handle_copy_entries(
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats =
        run_blocking(move || copy_entries(&req.sources, &req.target_dir, req.overwrite)).await?;
    Ok(Json(stats))
}

async fn handle_move_entries(
    AppJson(req): AppJson<TransferEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats =
        run_blocking(move || move_entries(&req.sources, &req.target_dir, req.overwrite)).await?;
    Ok(Json(stats))
}

async fn handle_delete_entries(
    AppJson(req): AppJson<DeleteEntriesRequest>,
) -> Result<Json<OpStats>, AppError> {
    let stats = run_blocking(move || delete_entries(&req.paths)).await?;
    Ok(Json(stats))
}

async fn handle_create_dir(
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || create_dir(&req.parent_dir, &req.name)).await?;
    Ok(Json(entry))
}

async fn handle_create_file(
    AppJson(req): AppJson<CreateEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || create_file(&req.parent_dir, &req.name)).await?;
    Ok(Json(entry))
}

async fn handle_rename_entry(
    AppJson(req): AppJson<RenameEntryRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || rename_entry(&req.path, &req.new_name)).await?;
    Ok(Json(entry))
}

async fn handle_read_text_file(
    AppJson(req): AppJson<ReadTextFileRequest>,
) -> Result<Json<TextDocument>, AppError> {
    let doc = run_blocking(move || read_text_file(&req.path, None)).await?;
    Ok(Json(doc))
}

async fn handle_write_text_file(
    AppJson(req): AppJson<WriteTextFileRequest>,
) -> Result<Json<FileEntry>, AppError> {
    let entry = run_blocking(move || write_text_file(&req.path, &req.content)).await?;
    Ok(Json(entry))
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
    if let Some(env_dist) = std::env::var_os("LOOL_UI_DIST") {
        if !env_dist.is_empty() {
            return PathBuf::from(env_dist);
        }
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
        .route("/get_bookmarks", post(handle_get_bookmarks))
        .route("/list_dir", post(handle_list_dir))
        .route("/copy_entries", post(handle_copy_entries))
        .route("/move_entries", post(handle_move_entries))
        .route("/delete_entries", post(handle_delete_entries))
        .route("/create_dir", post(handle_create_dir))
        .route("/create_file", post(handle_create_file))
        .route("/rename_entry", post(handle_rename_entry))
        .route("/read_text_file", post(handle_read_text_file))
        .route("/write_text_file", post(handle_write_text_file))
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

    println!("lool-preview listening on http://{addr}");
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
        std::fs::write(dist.join("index.html"), "<html><body>lool</body></html>").unwrap();

        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let work_str = work.to_string_lossy().to_string();

        let app = build_app(&dist);

        // 1. get_bookmarks
        let (status, bookmarks) = call_json(&app, "/api/get_bookmarks", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(bookmarks.as_array().is_some_and(|a| !a.is_empty()));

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
            json!({ "path": file_path, "content": "Привет, lool!" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, doc) =
            call_json(&app, "/api/read_text_file", json!({ "path": file_path })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(doc["content"], "Привет, lool!");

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

        // 7. InvalidInput error mapping -> 400 (reading a directory as text file)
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

        // 10. Unknown API endpoint -> 404 JSON
        let (status, err_json) = call_json(&app, "/api/does_not_exist", json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(err_json["code"], "not_found");

        // 11. SPA fallback serves index.html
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
            "<html><body>lool</body></html>"
        );
    }
}
