use lool_core::{
    copy_entries as core_copy_entries, create_dir as core_create_dir,
    create_file as core_create_file, default_bookmarks, delete_entries as core_delete_entries,
    list_dir as core_list_dir, move_entries as core_move_entries,
    read_text_file as core_read_text_file, rename_entry as core_rename_entry,
    write_text_file as core_write_text_file, ApiError, BookmarkPath, CoreError, DirListing,
    FileEntry, OpStats, SortBy, TextDocument,
};

async fn run_blocking<T, F>(f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CoreError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|err| ApiError {
            code: "io_error".to_string(),
            message: format!("Background task failed: {err}"),
        })?
        .map_err(ApiError::from)
}

#[tauri::command(rename_all = "snake_case")]
async fn get_bookmarks() -> Result<Vec<BookmarkPath>, ApiError> {
    tauri::async_runtime::spawn_blocking(default_bookmarks)
        .await
        .map_err(|err| ApiError {
            code: "io_error".to_string(),
            message: format!("Background task failed: {err}"),
        })
}

#[tauri::command(rename_all = "snake_case")]
async fn list_dir(
    path: Option<String>,
    show_hidden: bool,
    sort_by: SortBy,
) -> Result<DirListing, ApiError> {
    run_blocking(move || core_list_dir(path.as_deref(), show_hidden, sort_by)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn copy_entries(
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || core_copy_entries(&sources, &target_dir, overwrite)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn move_entries(
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<OpStats, ApiError> {
    run_blocking(move || core_move_entries(&sources, &target_dir, overwrite)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn delete_entries(paths: Vec<String>) -> Result<OpStats, ApiError> {
    run_blocking(move || core_delete_entries(&paths)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_dir(parent_dir: String, name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || core_create_dir(&parent_dir, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn create_file(parent_dir: String, name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || core_create_file(&parent_dir, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn rename_entry(path: String, new_name: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || core_rename_entry(&path, &new_name)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn read_text_file(path: String) -> Result<TextDocument, ApiError> {
    run_blocking(move || core_read_text_file(&path, None)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn write_text_file(path: String, content: String) -> Result<FileEntry, ApiError> {
    run_blocking(move || core_write_text_file(&path, &content)).await
}

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if let Ok(app_dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&app_dir);
                std::env::set_var("LOOL_APP_DATA_DIR", &app_dir);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_bookmarks,
            list_dir,
            copy_entries,
            move_entries,
            delete_entries,
            create_dir,
            create_file,
            rename_entry,
            read_text_file,
            write_text_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
