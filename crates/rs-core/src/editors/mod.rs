pub mod media_hex_db;
pub mod net_shell;
pub mod toolbox;

use crate::error::CoreError;
use crate::models::{
    DirListing, EncodedTextDocument, FileEntry, HexBytePatch, HexChunk, MediaPreview,
    NetConnectionConfig, OpStats, ShellCommandResult, SqliteDbOverview, SqliteTablePage,
    TextTransformResult, WifiShareStatus,
};

pub fn read_encoded_text(
    path: &str,
    encoding: Option<&str>,
) -> Result<EncodedTextDocument, CoreError> {
    media_hex_db::read_encoded_text(path, encoding)
}

pub fn write_encoded_text(
    path: &str,
    content: &str,
    encoding: &str,
    line_ending: &str,
) -> Result<FileEntry, CoreError> {
    media_hex_db::write_encoded_text(path, content, encoding, line_ending)
}

pub fn read_hex_chunk(path: &str, offset: u64, length: usize) -> Result<HexChunk, CoreError> {
    media_hex_db::read_hex_chunk(path, offset, length)
}

pub fn patch_hex_bytes(path: &str, patches: &[HexBytePatch]) -> Result<FileEntry, CoreError> {
    media_hex_db::patch_hex_bytes(path, patches)
}

pub fn search_hex_bytes(
    path: &str,
    pattern_hex_or_ascii: &str,
    is_hex: bool,
    max_hits: usize,
) -> Result<Vec<u64>, CoreError> {
    media_hex_db::search_hex_bytes(path, pattern_hex_or_ascii, is_hex, max_hits)
}

pub fn read_media_preview(path: &str, max_bytes: Option<usize>) -> Result<MediaPreview, CoreError> {
    media_hex_db::read_media_preview(path, max_bytes)
}

pub fn inspect_sqlite_db(path: &str) -> Result<SqliteDbOverview, CoreError> {
    media_hex_db::inspect_sqlite_db(path)
}

pub fn query_sqlite_table(
    path: &str,
    table_name: &str,
    offset: usize,
    limit: usize,
) -> Result<SqliteTablePage, CoreError> {
    media_hex_db::query_sqlite_table(path, table_name, offset, limit)
}

pub fn list_net_connections() -> Result<Vec<NetConnectionConfig>, CoreError> {
    net_shell::list_net_connections()
}

pub fn save_net_connection(config: NetConnectionConfig) -> Result<NetConnectionConfig, CoreError> {
    net_shell::save_net_connection(config)
}

pub fn delete_net_connection(id: &str) -> Result<(), CoreError> {
    net_shell::delete_net_connection(id)
}

pub fn net_list_dir(conn_id: &str, remote_path: &str) -> Result<DirListing, CoreError> {
    net_shell::net_list_dir(conn_id, remote_path)
}

pub fn net_download_to_local(
    conn_id: &str,
    remote_path: &str,
    local_target_dir: &str,
) -> Result<OpStats, CoreError> {
    net_shell::net_download_to_local(conn_id, remote_path, local_target_dir)
}

pub fn net_upload_from_local(
    conn_id: &str,
    local_source_path: &str,
    remote_target_dir: &str,
) -> Result<OpStats, CoreError> {
    net_shell::net_upload_from_local(conn_id, local_source_path, remote_target_dir)
}

pub fn start_wifi_share(shared_dir: &str, port: Option<u16>) -> Result<WifiShareStatus, CoreError> {
    net_shell::start_wifi_share(shared_dir, port)
}

pub fn stop_wifi_share() -> Result<WifiShareStatus, CoreError> {
    net_shell::stop_wifi_share()
}

pub fn wifi_share_status() -> Result<WifiShareStatus, CoreError> {
    net_shell::wifi_share_status()
}

pub fn run_shell_command(
    command: &str,
    cwd: Option<&str>,
    use_root: bool,
) -> Result<ShellCommandResult, CoreError> {
    net_shell::run_shell_command(command, cwd, use_root)
}

pub fn transform_text(input: &str, operation: &str) -> Result<TextTransformResult, CoreError> {
    toolbox::transform_text(input, operation)
}
