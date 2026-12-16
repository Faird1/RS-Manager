import { ApiError } from "../api";
import type { FileEntry, OpStats, SortBy } from "../types";

export const SORT_OPTIONS: { value: SortBy; label: string }[] = [
  { value: "name", label: "Имя" },
  { value: "size", label: "Размер" },
  { value: "modified", label: "Дата" },
  { value: "kind", label: "Тип" },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 Б";
  }
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  if (unitIdx === 0) {
    return `${Math.round(value)} ${units[unitIdx]}`;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

export function formatDate(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "—";
  }
  const d = new Date(unixSeconds * 1000);
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${dd}.${mm}.${yy} ${hh}:${min}`;
}

export function pluralizeRu(
  count: number,
  one: string,
  few: string,
  many: string,
): string {
  const abs = Math.abs(count) % 100;
  const mod10 = abs % 10;
  if (abs > 10 && abs < 20) {
    return `${count} ${many}`;
  }
  if (mod10 > 1 && mod10 < 5) {
    return `${count} ${few}`;
  }
  if (mod10 === 1) {
    return `${count} ${one}`;
  }
  return `${count} ${many}`;
}

export function formatOpStats(verb: string, stats: OpStats): string {
  const parts: string[] = [];
  if (stats.processed_files > 0) {
    parts.push(pluralizeRu(stats.processed_files, "файл", "файла", "файлов"));
  }
  if (stats.processed_dirs > 0) {
    parts.push(pluralizeRu(stats.processed_dirs, "папка", "папки", "папок"));
  }
  if (parts.length === 0) {
    parts.push("0 объектов");
  }
  const sizePart =
    stats.total_bytes > 0 ? ` (${formatBytes(stats.total_bytes)})` : "";
  return `${verb}: ${parts.join(", ")}${sizePart}`;
}

export function formatApiError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case "not_found":
        return `Не найдено: ${err.message}`;
      case "permission_denied":
        return `Нет доступа: ${err.message}`;
      case "already_exists":
        return `Уже существует: ${err.message}`;
      case "invalid_input":
        return `Некорректные данные: ${err.message}`;
      case "binary_file":
        return `Бинарный файл: ${err.message}`;
      case "file_too_large":
        return `Файл слишком большой: ${err.message}`;
      case "io_error":
        return `Ошибка чтения/записи: ${err.message}`;
      case "network_error":
        return `Нет связи с сервером: ${err.message}`;
      default:
        return err.message || "Неизвестная ошибка";
    }
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

export function splitBreadcrumbs(fullPath: string): BreadcrumbSegment[] {
  if (!fullPath) {
    return [{ label: "/", path: "/" }];
  }

  // Handle Windows drive paths gracefully if ever run on Windows desktop
  if (/^[A-Za-z]:[\\/]/.test(fullPath)) {
    const normalized = fullPath.replace(/\//g, "\\");
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(3).split("\\").filter(Boolean);
    const segments: BreadcrumbSegment[] = [{ label: `${drive}\\`, path: `${drive}\\` }];
    let acc = `${drive}\\`;
    for (const part of rest) {
      acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  if (fullPath === "/") {
    return [{ label: "/", path: "/" }];
  }

  const parts = fullPath.split("/").filter(Boolean);
  const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc += `/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function getPathBasename(fullPath: string): string {
  if (!fullPath) return "—";
  if (fullPath === "/") return "/";
  const trimmed = fullPath.replace(/[\\/]+$/, "");
  if (!trimmed) return "/";
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) || "/" : trimmed;
}

export type FileCategory =
  | "folder"
  | "code"
  | "config"
  | "text"
  | "archive"
  | "image"
  | "binary"
  | "file";

const CODE_EXTS = new Set([
  "rs",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "java",
  "kt",
  "kts",
  "c",
  "cpp",
  "cc",
  "h",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "css",
  "scss",
  "html",
  "htm",
  "vue",
  "svelte",
  "sql",
]);

const CONFIG_EXTS = new Set([
  "json",
  "toml",
  "yaml",
  "yml",
  "xml",
  "ini",
  "conf",
  "cfg",
  "env",
  "lock",
  "properties",
  "gradle",
]);

const TEXT_EXTS = new Set(["txt", "md", "markdown", "log", "csv", "tsv", "rst"]);

const ARCHIVE_EXTS = new Set([
  "apk",
  "aab",
  "zip",
  "tar",
  "gz",
  "bz2",
  "xz",
  "zst",
  "7z",
  "rar",
  "jar",
]);

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "avif",
]);

const BINARY_EXTS = new Set([
  "so",
  "dll",
  "exe",
  "bin",
  "dex",
  "class",
  "o",
  "a",
  "dylib",
  "wasm",
  "pdf",
  "db",
  "sqlite",
]);

export function getFileCategory(entry: FileEntry): FileCategory {
  if (entry.is_dir) return "folder";
  const ext = (entry.extension || "").toLowerCase().replace(/^\./, "");
  if (CODE_EXTS.has(ext)) return "code";
  if (CONFIG_EXTS.has(ext)) return "config";
  if (TEXT_EXTS.has(ext)) return "text";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (BINARY_EXTS.has(ext)) return "binary";
  return "file";
}

export function describeBinaryType(name: string): string {
  const idx = name.lastIndexOf(".");
  const ext = idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
  switch (ext) {
    case "apk":
      return "Android APK пакет";
    case "aab":
      return "Android App Bundle";
    case "so":
      return "Разделяемая библиотека (.so)";
    case "dex":
      return "Dalvik Executable (.dex)";
    case "zip":
    case "tar":
    case "gz":
    case "7z":
    case "rar":
      return `Архив (.${ext})`;
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
      return `Изображение (.${ext})`;
    case "pdf":
      return "Документ PDF";
    case "wasm":
      return "Модуль WebAssembly";
    default:
      return ext ? `Бинарный файл (.${ext})` : "Бинарный файл";
  }
}

export function validateSingleName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return "Введите имя";
  }
  if (trimmed === "." || trimmed === "..") {
    return "Имена «.» и «..» недопустимы";
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return "Имя не должно содержать символы / или \\";
  }
  if (trimmed.includes("\0")) {
    return "Имя содержит недопустимый символ";
  }
  return null;
}
