import { invoke } from "@tauri-apps/api/core";
import type {
  ApiErrorPayload,
  BookmarkPath,
  CreateEntryRequest,
  DeleteEntriesRequest,
  DirListing,
  FileEntry,
  ListDirRequest,
  OpStats,
  ReadTextFileRequest,
  RenameEntryRequest,
  TextDocument,
  TransferEntriesRequest,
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

async function callCommand<T>(
  cmd: string,
  payload: Record<string, unknown>,
): Promise<T> {
  if (isTauriRuntime()) {
    try {
      return await invoke<T>(cmd, payload);
    } catch (err) {
      throw parseTauriError(err);
    }
  }

  let response: Response;
  try {
    response = await fetch(`/api/${cmd}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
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

export function getBookmarks(): Promise<BookmarkPath[]> {
  return callCommand<BookmarkPath[]>("get_bookmarks", {});
}

export function listDir(req: ListDirRequest): Promise<DirListing> {
  return callCommand<DirListing>("list_dir", {
    path: req.path,
    show_hidden: req.show_hidden,
    sort_by: req.sort_by,
  });
}

export function copyEntries(req: TransferEntriesRequest): Promise<OpStats> {
  return callCommand<OpStats>("copy_entries", {
    sources: req.sources,
    target_dir: req.target_dir,
    overwrite: req.overwrite,
  });
}

export function moveEntries(req: TransferEntriesRequest): Promise<OpStats> {
  return callCommand<OpStats>("move_entries", {
    sources: req.sources,
    target_dir: req.target_dir,
    overwrite: req.overwrite,
  });
}

export function deleteEntries(req: DeleteEntriesRequest): Promise<OpStats> {
  return callCommand<OpStats>("delete_entries", {
    paths: req.paths,
  });
}

export function createDir(req: CreateEntryRequest): Promise<FileEntry> {
  return callCommand<FileEntry>("create_dir", {
    parent_dir: req.parent_dir,
    name: req.name,
  });
}

export function createFile(req: CreateEntryRequest): Promise<FileEntry> {
  return callCommand<FileEntry>("create_file", {
    parent_dir: req.parent_dir,
    name: req.name,
  });
}

export function renameEntry(req: RenameEntryRequest): Promise<FileEntry> {
  return callCommand<FileEntry>("rename_entry", {
    path: req.path,
    new_name: req.new_name,
  });
}

export function readTextFile(req: ReadTextFileRequest): Promise<TextDocument> {
  return callCommand<TextDocument>("read_text_file", {
    path: req.path,
  });
}

export function writeTextFile(req: WriteTextFileRequest): Promise<FileEntry> {
  return callCommand<FileEntry>("write_text_file", {
    path: req.path,
    content: req.content,
  });
}
