pub mod backend;
pub mod error;
pub mod local_fs;
pub mod model;

pub use backend::FsBackend;
pub use error::{ApiError, CoreError};
pub use local_fs::{default_bookmarks, LocalFs};
pub use model::{BookmarkPath, DirListing, FileEntry, OpStats, SortBy, TextDocument};

pub fn list_dir(
    path: Option<&str>,
    show_hidden: bool,
    sort_by: SortBy,
) -> Result<DirListing, CoreError> {
    LocalFs.list_dir(path, show_hidden, sort_by)
}

pub fn copy_entries(
    sources: &[String],
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    LocalFs.copy_entries(sources, target_dir, overwrite)
}

pub fn move_entries(
    sources: &[String],
    target_dir: &str,
    overwrite: bool,
) -> Result<OpStats, CoreError> {
    LocalFs.move_entries(sources, target_dir, overwrite)
}

pub fn delete_entries(paths: &[String]) -> Result<OpStats, CoreError> {
    LocalFs.delete_entries(paths)
}

pub fn create_dir(parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
    LocalFs.create_dir(parent_dir, name)
}

pub fn create_file(parent_dir: &str, name: &str) -> Result<FileEntry, CoreError> {
    LocalFs.create_file(parent_dir, name)
}

pub fn rename_entry(path: &str, new_name: &str) -> Result<FileEntry, CoreError> {
    LocalFs.rename_entry(path, new_name)
}

pub fn read_text_file(path: &str, max_bytes: Option<usize>) -> Result<TextDocument, CoreError> {
    LocalFs.read_text_file(path, max_bytes)
}

pub fn write_text_file(path: &str, content: &str) -> Result<FileEntry, CoreError> {
    LocalFs.write_text_file(path, content)
}
