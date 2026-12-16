export type SortBy = "name" | "size" | "modified" | "kind";

export type PaneId = "left" | "right";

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
