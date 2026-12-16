import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowDownAZ,
  Check,
  Clock,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FilePlus,
  FileType,
  Folder,
  FolderPlus,
  HardDrive,
  Link2,
  Pencil,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type { FileEntry, SortBy } from "../types";
import {
  getPathBasename,
  pluralizeRu,
  SORT_OPTIONS,
  validateSingleName,
} from "../utils/format";

import "./ActionModals.css";
export type ArchiveCreateFormat = "zip" | "tar_gz" | "tar" | "seven_z";

export type ActionModalState =
  | null
  | { kind: "create_dir"; parentDir: string }
  | { kind: "create_file"; parentDir: string }
  | { kind: "create_symlink"; parentDir: string }
  | { kind: "rename"; entry: FileEntry }
  | { kind: "delete"; entries: FileEntry[] }
  | {
      kind: "overwrite";
      operation: "copy" | "move";
      sources: string[];
      targetDir: string;
      errorMessage?: string;
    }
  | { kind: "create_archive"; sources: string[]; defaultDir: string };

export interface ActionModalsProps {
  modal: ActionModalState;
  submitting: boolean;
  onClose: () => void;
  onCreateDir: (parentDir: string, name: string) => Promise<void> | void;
  onCreateFile: (parentDir: string, name: string) => Promise<void> | void;
  onCreateSymlink: (
    targetPath: string,
    linkPath: string,
  ) => Promise<void> | void;
  onRename: (path: string, newName: string) => Promise<void> | void;
  onDelete: (paths: string[]) => Promise<void> | void;
  onConfirmOverwrite: (
    operation: "copy" | "move",
    sources: string[],
    targetDir: string,
  ) => Promise<void> | void;
  onCreateArchive: (
    sources: string[],
    archivePath: string,
    format: ArchiveCreateFormat,
  ) => Promise<void> | void;
}

export interface SortFilterModalProps {
  open: boolean;
  sortBy: SortBy;
  showHidden: boolean;
  filterQuery: string;
  onSortChange: (sortBy: SortBy) => void;
  onToggleHidden: () => void;
  onFilterChange: (query: string) => void;
  onClose: () => void;
}

const ARCHIVE_FORMATS: {
  value: ArchiveCreateFormat;
  label: string;
  ext: string;
}[] = [
  { value: "zip", label: "ZIP", ext: ".zip" },
  { value: "tar_gz", label: "TAR.GZ", ext: ".tar.gz" },
  { value: "tar", label: "TAR", ext: ".tar" },
  { value: "seven_z", label: "7Z", ext: ".7z" },
];




function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  if (dir.endsWith("/") || dir.endsWith("\\")) {
    return `${dir}${name}`;
  }
  return `${dir}${sep}${name}`;
}

function replaceArchiveExt(fileName: string, nextExt: string): string {
  const trimmed = fileName.trim();
  const knownExts = [".tar.gz", ".tgz", ".zip", ".tar", ".7z"];
  const lower = trimmed.toLowerCase();
  for (const ext of knownExts) {
    if (lower.endsWith(ext)) {
      const stem = trimmed.slice(0, trimmed.length - ext.length) || "archive";
      return `${stem}${nextExt}`;
    }
  }
  return trimmed ? `${trimmed}${nextExt}` : `archive${nextExt}`;
}

function defaultArchiveFilename(sources: string[], ext: string): string {
  if (sources.length === 1) {
    const base = getPathBasename(sources[0]);
    if (base && base !== "/" && base !== "—") {
      return `${base}${ext}`;
    }
  }
  return `archive${ext}`;
}

function renderSortIcon(sortBy: SortBy) {
  switch (sortBy) {
    case "size":
      return <HardDrive size={16} />;
    case "modified":
      return <Clock size={16} />;
    case "kind":
      return <FileType size={16} />;
    case "name":
    default:
      return <ArrowDownAZ size={16} />;
  }
}

export function ActionModals({
  modal,
  submitting,
  onClose,
  onCreateDir,
  onCreateFile,
  onCreateSymlink,
  onRename,
  onDelete,
  onConfirmOverwrite,
  onCreateArchive,
}: ActionModalsProps) {
  const [nameInput, setNameInput] = useState("");
  const [targetInput, setTargetInput] = useState("");
  const [archiveFormat, setArchiveFormat] =
    useState<ArchiveCreateFormat>("zip");
  const [validationError, setValidationError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);


  useEffect(() => {
    if (!modal) return;
    setValidationError(null);

    if (modal.kind === "create_dir" || modal.kind === "create_file") {
      setNameInput("");
    } else if (modal.kind === "create_symlink") {
      setNameInput("");
      setTargetInput("");
    } else if (modal.kind === "rename") {
      setNameInput(modal.entry.name);
    } else if (modal.kind === "create_archive") {
      setArchiveFormat("zip");
      setNameInput(defaultArchiveFilename(modal.sources, ".zip"));
    }

    const timer = window.setTimeout(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      if (modal.kind === "rename" && !modal.entry.is_dir) {
        const dotIdx = modal.entry.name.lastIndexOf(".");
        if (dotIdx > 0) {
          input.setSelectionRange(0, dotIdx);
          return;
        }
      }
      if (modal.kind === "create_archive") {
        const dotIdx = input.value.indexOf(".");
        if (dotIdx > 0) {
          input.setSelectionRange(0, dotIdx);
          return;
        }
      }
      input.select();
    }, 20);

    return () => window.clearTimeout(timer);
  }, [modal]);

  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, submitting, onClose]);

  if (!modal) return null;

  const handleNameFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = nameInput.trim();
    const err = validateSingleName(trimmed);
    if (err) {
      setValidationError(err);
      return;
    }

    if (modal.kind === "create_dir") {
      await onCreateDir(modal.parentDir, trimmed);
    } else if (modal.kind === "create_file") {
      await onCreateFile(modal.parentDir, trimmed);
    } else if (modal.kind === "rename") {
      if (trimmed === modal.entry.name) {
        onClose();
        return;
      }
      await onRename(modal.entry.path, trimmed);
    }
  };

  const handleSymlinkSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || modal.kind !== "create_symlink") return;
    const linkName = nameInput.trim();
    const targetPath = targetInput.trim();

    const nameErr = validateSingleName(linkName);
    if (nameErr) {
      setValidationError(nameErr);
      return;
    }
    if (!targetPath) {
      setValidationError("Укажите целевой путь для символической ссылки");
      return;
    }
    if (targetPath.includes("\0")) {
      setValidationError("Целевой путь содержит недопустимый символ");
      return;
    }

    const linkPath = joinPath(modal.parentDir, linkName);
    await onCreateSymlink(targetPath, linkPath);
  };

  const handleArchiveSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || modal.kind !== "create_archive") return;
    const trimmed = nameInput.trim();
    const err = validateSingleName(trimmed);
    if (err) {
      setValidationError(err);
      return;
    }
    const formatMeta =
      ARCHIVE_FORMATS.find((f) => f.value === archiveFormat) ??
      ARCHIVE_FORMATS[0];
    const finalName = trimmed.toLowerCase().endsWith(formatMeta.ext)
      ? trimmed
      : `${trimmed}${formatMeta.ext}`;
    const fullArchivePath = joinPath(modal.defaultDir, finalName);
    await onCreateArchive(modal.sources, fullArchivePath, archiveFormat);
  };

  const handleFormatChange = (nextFormat: ArchiveCreateFormat) => {
    setArchiveFormat(nextFormat);
    const meta = ARCHIVE_FORMATS.find((f) => f.value === nextFormat);
    if (meta) {
      setNameInput((prev) => replaceArchiveExt(prev, meta.ext));
    }
    if (validationError) setValidationError(null);
  };

  return (
    <div
      className="rs-dlg-scrim"
      role="dialog"
      aria-modal="true"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div className="rs-dlg-card" onClick={(e) => e.stopPropagation()}>
        {/* 1, 2, 4: Create Dir / Create File / Rename */}
        {(modal.kind === "create_dir" ||
          modal.kind === "create_file" ||
          modal.kind === "rename") && (
          <form onSubmit={handleNameFormSubmit}>
            <div className="rs-dlg-header">
              <div className="rs-dlg-title-row">
                <span className="rs-dlg-badge" aria-hidden="true">
                  {modal.kind === "create_dir" ? (
                    <FolderPlus size={18} />
                  ) : modal.kind === "create_file" ? (
                    <FilePlus size={18} />
                  ) : (
                    <Pencil size={18} />
                  )}
                </span>
                <h2 className="rs-dlg-title">
                  {modal.kind === "create_dir"
                    ? "Новая папка"
                    : modal.kind === "create_file"
                      ? "Новый файл"
                      : "Переименовать"}
                </h2>
              </div>
              <button
                type="button"
                className="rs-dlg-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>

            <div className="rs-dlg-body">
              <p className="rs-dlg-path-box">
                {modal.kind === "rename" ? modal.entry.path : modal.parentDir}
              </p>

              <div>
                <label className="rs-dlg-label" htmlFor="rs-entry-name">
                  {modal.kind === "rename" ? "Новое имя" : "Имя"}
                </label>
                <input
                  id="rs-entry-name"
                  ref={inputRef}
                  type="text"
                  className="rs-dlg-input"
                  value={nameInput}
                  disabled={submitting}
                  placeholder={
                    modal.kind === "create_dir"
                      ? "Например: assets"
                      : modal.kind === "create_file"
                        ? "Например: notes.txt"
                        : ""
                  }
                  onChange={(e) => {
                    setNameInput(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                />
              </div>

              {validationError && (
                <p className="rs-dlg-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="rs-dlg-footer">
              <button
                type="button"
                className="rs-dlg-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="rs-dlg-btn-filled"
                disabled={submitting}
              >
                {submitting
                  ? "Выполнение..."
                  : modal.kind === "rename"
                    ? "Переименовать"
                    : "Создать"}
              </button>
            </div>
          </form>
        )}

        {/* 3: Create Symlink */}
        {modal.kind === "create_symlink" && (
          <form onSubmit={handleSymlinkSubmit}>
            <div className="rs-dlg-header">
              <div className="rs-dlg-title-row">
                <span className="rs-dlg-badge" aria-hidden="true">
                  <Link2 size={18} />
                </span>
                <h2 className="rs-dlg-title">Новый симлинк</h2>
              </div>
              <button
                type="button"
                className="rs-dlg-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>

            <div className="rs-dlg-body">
              <p className="rs-dlg-path-box">Каталог: {modal.parentDir}</p>

              <div>
                <label className="rs-dlg-label" htmlFor="rs-symlink-name">
                  Имя ссылки
                </label>
                <input
                  id="rs-symlink-name"
                  ref={inputRef}
                  type="text"
                  className="rs-dlg-input"
                  value={nameInput}
                  disabled={submitting}
                  placeholder="Например: current_apk"
                  onChange={(e) => {
                    setNameInput(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                />
              </div>

              <div>
                <label className="rs-dlg-label" htmlFor="rs-symlink-target">
                  Целевой путь
                </label>
                <input
                  id="rs-symlink-target"
                  type="text"
                  className="rs-dlg-input"
                  value={targetInput}
                  disabled={submitting}
                  placeholder="Например: /storage/emulated/0/Download"
                  onChange={(e) => {
                    setTargetInput(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                />
              </div>

              {nameInput.trim() && targetInput.trim() && (
                <p className="rs-dlg-path-box">
                  {joinPath(modal.parentDir, nameInput.trim())} →{" "}
                  {targetInput.trim()}
                </p>
              )}

              {validationError && (
                <p className="rs-dlg-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="rs-dlg-footer">
              <button
                type="button"
                className="rs-dlg-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="rs-dlg-btn-filled"
                disabled={submitting}
              >
                {submitting ? "Создание..." : "Создать ссылку"}
              </button>
            </div>
          </form>
        )}

        {/* 5: Delete */}
        {modal.kind === "delete" && (
          <>
            <div className="rs-dlg-header">
              <div className="rs-dlg-title-row">
                <span
                  className="rs-dlg-badge rs-dlg-badge--danger"
                  aria-hidden="true"
                >
                  <Trash2 size={18} />
                </span>
                <h2 className="rs-dlg-title rs-dlg-title--danger">
                  Удалить выбранное?
                </h2>
              </div>
              <button
                type="button"
                className="rs-dlg-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>

            <div className="rs-dlg-body">
              <p className="rs-dlg-text">
                Будет удалено:{" "}
                <strong style={{ color: "var(--md-sys-color-on-surface)" }}>
                  {pluralizeRu(
                    modal.entries.length,
                    "объект",
                    "объекта",
                    "объектов",
                  )}
                </strong>
                . Это действие необратимо.
              </p>

              <ul className="rs-dlg-list">
                {modal.entries.slice(0, 6).map((item) => (
                  <li key={item.path}>
                    {item.is_dir ? (
                      <Folder
                        size={14}
                        style={{ flexShrink: 0, color: "var(--rs-folder)" }}
                      />
                    ) : (
                      <File
                        size={14}
                        style={{
                          flexShrink: 0,
                          color: "var(--md-sys-color-on-surface-variant)",
                        }}
                      />
                    )}
                    <span className="rs-dlg-list-name">{item.name}</span>
                  </li>
                ))}
                {modal.entries.length > 6 && (
                  <li style={{ color: "var(--md-sys-color-on-surface-variant)" }}>
                    …и ещё {modal.entries.length - 6}
                  </li>
                )}
              </ul>
            </div>

            <div className="rs-dlg-footer">
              <button
                type="button"
                className="rs-dlg-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="rs-dlg-btn-filled rs-dlg-btn-filled--danger"
                disabled={submitting}
                onClick={() => onDelete(modal.entries.map((e) => e.path))}
              >
                {submitting ? "Удаление..." : "Удалить"}
              </button>
            </div>
          </>
        )}

        {/* 6: Overwrite confirmation */}
        {modal.kind === "overwrite" && (
          <>
            <div className="rs-dlg-header">
              <div className="rs-dlg-title-row">
                <span
                  className="rs-dlg-badge rs-dlg-badge--tertiary"
                  aria-hidden="true"
                >
                  <AlertTriangle size={18} />
                </span>
                <h2 className="rs-dlg-title">Файл уже существует</h2>
              </div>
              <button
                type="button"
                className="rs-dlg-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>

            <div className="rs-dlg-body">
              <p className="rs-dlg-text">
                При{" "}
                {modal.operation === "copy" ? "копировании" : "перемещении"}{" "}
                обнаружены совпадающие файлы или папки в каталоге назначения (
                {pluralizeRu(
                  modal.sources.length,
                  "объект",
                  "объекта",
                  "объектов",
                )}
                ). Перезаписать их?
              </p>

              <p className="rs-dlg-path-box">{modal.targetDir}</p>

              {modal.errorMessage && (
                <p className="rs-dlg-error">{modal.errorMessage}</p>
              )}
            </div>

            <div className="rs-dlg-footer">
              <button
                type="button"
                className="rs-dlg-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="rs-dlg-btn-filled rs-dlg-btn-filled--tertiary"
                disabled={submitting}
                onClick={() =>
                  onConfirmOverwrite(
                    modal.operation,
                    modal.sources,
                    modal.targetDir,
                  )
                }
              >
                {submitting ? "Выполнение..." : "Перезаписать"}
              </button>
            </div>
          </>
        )}

        {/* 7: Create Archive */}
        {modal.kind === "create_archive" && (
          <form onSubmit={handleArchiveSubmit}>
            <div className="rs-dlg-header">
              <div className="rs-dlg-title-row">
                <span className="rs-dlg-badge" aria-hidden="true">
                  <FileArchive size={18} />
                </span>
                <h2 className="rs-dlg-title">Создать архив</h2>
              </div>
              <button
                type="button"
                className="rs-dlg-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>

            <div className="rs-dlg-body">
              <p className="rs-dlg-text">
                Будет упаковано:{" "}
                <strong style={{ color: "var(--md-sys-color-on-surface)" }}>
                  {pluralizeRu(
                    modal.sources.length,
                    "объект",
                    "объекта",
                    "объектов",
                  )}
                </strong>
              </p>

              <div>
                <span className="rs-dlg-label">Формат архива</span>
                <div
                  className="rs-dlg-format-row"
                  role="radiogroup"
                  aria-label="Формат архива"
                >
                  {ARCHIVE_FORMATS.map((fmt) => {
                    const active = archiveFormat === fmt.value;
                    return (
                      <button
                        key={fmt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={submitting}
                        className={`rs-dlg-format-chip ${
                          active ? "is-active" : ""
                        }`}
                        onClick={() => handleFormatChange(fmt.value)}
                      >
                        {fmt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="rs-dlg-label" htmlFor="rs-archive-name">
                  Имя файла архива
                </label>
                <input
                  id="rs-archive-name"
                  ref={inputRef}
                  type="text"
                  className="rs-dlg-input"
                  value={nameInput}
                  disabled={submitting}
                  placeholder="archive.zip"
                  onChange={(e) => {
                    setNameInput(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                />
              </div>

              {nameInput.trim() && (
                <p className="rs-dlg-path-box">
                  {joinPath(modal.defaultDir, nameInput.trim())}
                </p>
              )}

              {validationError && (
                <p className="rs-dlg-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="rs-dlg-footer">
              <button
                type="button"
                className="rs-dlg-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="rs-dlg-btn-filled"
                disabled={submitting}
              >
                {submitting ? "Упаковка..." : "Создать архив"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

export function SortFilterModal({
  open,
  sortBy,
  showHidden,
  filterQuery,
  onSortChange,
  onToggleHidden,
  onFilterChange,
  onClose,
}: SortFilterModalProps) {

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="rs-dlg-scrim rs-dlg-scrim--sheet"
      role="dialog"
      aria-modal="true"
      aria-label="Сортировка и фильтр"
      onClick={onClose}
    >
      <div className="rs-sf-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="rs-sf-handle-row" aria-hidden="true">
          <div className="rs-sf-handle" />
        </div>

        <div className="rs-dlg-header" style={{ paddingTop: 6 }}>
          <div className="rs-dlg-title-row">
            <span className="rs-dlg-badge" aria-hidden="true">
              <SlidersHorizontal size={18} />
            </span>
            <h2 className="rs-dlg-title">Сортировка и фильтр</h2>
          </div>
          <button
            type="button"
            className="rs-dlg-close"
            aria-label="Закрыть"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="rs-dlg-body">
          {/* Quick Name Filter */}
          <div>
            <label className="rs-dlg-label" htmlFor="rs-sf-filter-input">
              Быстрый фильтр
            </label>
            <div className="rs-sf-search">
              <Search size={16} style={{ flexShrink: 0 }} />
              <input
                id="rs-sf-filter-input"
                type="text"
                value={filterQuery}
                placeholder="Фильтр по имени в текущей папке..."
                onChange={(e) => onFilterChange(e.target.value)}
              />
              {filterQuery && (
                <button
                  type="button"
                  className="rs-sf-search-clear"
                  aria-label="Очистить фильтр"
                  onClick={() => onFilterChange("")}
                >
                  <X size={15} />
                </button>
              )}
            </div>
          </div>

          {/* Sort Criteria */}
          <div>
            <span className="rs-dlg-label">Сортировать по</span>
            <div
              className="rs-sf-sort-grid"
              role="radiogroup"
              aria-label="Порядок сортировки"
            >
              {SORT_OPTIONS.map((opt) => {
                const active = sortBy === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`rs-sf-sort-btn ${active ? "is-active" : ""}`}
                    onClick={() => onSortChange(opt.value)}
                  >
                    <span className="rs-sf-sort-left">
                      {renderSortIcon(opt.value)}
                      <span>{opt.label}</span>
                    </span>
                    {active && <Check size={16} strokeWidth={2.5} />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Show Hidden Files Toggle */}
          <button
            type="button"
            role="switch"
            aria-checked={showHidden}
            className="rs-sf-toggle-row"
            onClick={onToggleHidden}
          >
            <span className="rs-sf-toggle-left">
              {showHidden ? (
                <Eye
                  size={18}
                  style={{ flexShrink: 0, color: "var(--md-sys-color-primary)" }}
                />
              ) : (
                <EyeOff
                  size={18}
                  style={{
                    flexShrink: 0,
                    color: "var(--md-sys-color-on-surface-variant)",
                  }}
                />
              )}
              <span>
                <span className="rs-sf-toggle-title">Скрытые файлы</span>
                <span className="rs-sf-toggle-sub">
                  Показывать файлы с точкой (.git, .env)
                </span>
              </span>
            </span>
            <span
              className={`rs-sf-switch ${showHidden ? "is-on" : ""}`}
              aria-hidden="true"
            />
          </button>
        </div>

        <div className="rs-dlg-footer">
          {filterQuery && (
            <button
              type="button"
              className="rs-dlg-btn-text"
              onClick={() => onFilterChange("")}
            >
              Сбросить фильтр
            </button>
          )}
          <button
            type="button"
            className="rs-dlg-btn-filled"
            onClick={onClose}
          >
            Готово
          </button>
        </div>
      </div>
    </div>
  );
}
