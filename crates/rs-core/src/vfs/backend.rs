use crate::{CoreError, DirListing, FileEntry, OpStats, SortBy, TextDocument};

/// Abstraction over filesystem backends (e.g., local filesystem, ZIP/APK archive).
pub trait FsBackend {
    fn list_dir(
        &self,
        path: Option<&str>,
        show_hidden: bool,
        sort_by: SortBy,
    ) -> Result<DirListing, CoreError>;

    fn copy_entries(
        &self,
        sources: &[String],
        target_dir: &str,
        overwrite: bool,
    ) -> Result<OpStats, CoreError>;

    fn move_entries(
        &self,
        sources: &[String],
        target_dir: &str,
        overwrite: bool,
    ) -> Result<OpStats, CoreError>;

    fn delete_entries(&self, paths: &[String]) -> Result<OpStats, CoreError>;

    fn create_dir(&self, parent_dir: &str, name: &str) -> Result<FileEntry, CoreError>;

    fn create_file(&self, parent_dir: &str, name: &str) -> Result<FileEntry, CoreError>;

    fn rename_entry(&self, path: &str, new_name: &str) -> Result<FileEntry, CoreError>;

    fn read_text_file(
        &self,
        path: &str,
        max_bytes: Option<usize>,
    ) -> Result<TextDocument, CoreError>;

    fn write_text_file(&self, path: &str, content: &str) -> Result<FileEntry, CoreError>;
}
