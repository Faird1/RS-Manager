import { useEffect, useRef, useState, type FormEvent } from "react";
import type { FileEntry } from "../types";
import {
  getPathBasename,
  pluralizeRu,
  validateSingleName,
} from "../utils/format";
import { CloseIcon } from "./Icons";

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

const MD3_DIALOG_STYLE_ID = "md3-action-dialogs-styles";

const MD3_DIALOG_CSS = `
.md3-dialog-scrim {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 54%, transparent);
  backdrop-filter: blur(2px);
}
.md3-dialog-card {
  width: min(460px, 100%);
  max-height: 88dvh;
  display: flex;
  flex-direction: column;
  border-radius: var(--md-sys-shape-corner-xl);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}
.md3-dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 20px 10px;
}
.md3-dialog-title {
  margin: 0;
  font-size: 19px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.md3-dialog-title--danger {
  color: var(--md-sys-color-error);
}
.md3-dialog-close {
  width: 34px;
  height: 34px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.md3-dialog-close:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  color: var(--md-sys-color-on-surface);
}
.md3-dialog-body {
  padding: 8px 20px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.md3-dialog-path-box {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.md3-dialog-label {
  display: block;
  margin-bottom: 5px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.md3-dialog-input {
  width: 100%;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13.5px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.md3-dialog-input:focus {
  border-color: var(--md-sys-color-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--md-sys-color-primary) 24%, transparent);
}
.md3-dialog-input:disabled {
  opacity: 0.55;
}
.md3-dialog-error {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
}
.md3-dialog-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--md-sys-color-on-surface-variant);
}
.md3-dialog-list {
  margin: 0;
  padding: 10px 12px;
  list-style: none;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface);
}
.md3-format-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
}
.md3-format-chip {
  height: 36px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.md3-format-chip:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.md3-format-chip--active {
  background: var(--md-sys-color-primary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary-container);
}
.md3-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px 18px;
}
.md3-dialog-card .md3-btn-text {
  height: 40px;
  padding: 0 16px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-primary);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
}
.md3-dialog-card .md3-btn-text:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}
.md3-dialog-card .md3-btn-filled {
  height: 40px;
  padding: 0 20px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
}
.md3-dialog-card .md3-btn-filled:hover:not(:disabled) {
  filter: brightness(1.06);
}
.md3-dialog-card .md3-btn-filled--danger {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}
.md3-dialog-card .md3-btn-filled--tertiary {
  background: var(--md-sys-color-tertiary);
  color: var(--md-sys-color-on-tertiary);
}
.md3-dialog-card .md3-btn-text:disabled,
.md3-dialog-card .md3-btn-filled:disabled {
  opacity: 0.45;
  cursor: default;
}
`;

function ensureDialogStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(MD3_DIALOG_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MD3_DIALOG_STYLE_ID;
  style.textContent = MD3_DIALOG_CSS;
  document.head.appendChild(style);
}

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
    ensureDialogStyles();
  }, []);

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
      className="md3-dialog-scrim"
      role="dialog"
      aria-modal="true"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div className="md3-dialog-card" onClick={(e) => e.stopPropagation()}>
        {/* 1, 2, 4: Create Dir / Create File / Rename */}
        {(modal.kind === "create_dir" ||
          modal.kind === "create_file" ||
          modal.kind === "rename") && (
          <form onSubmit={handleNameFormSubmit}>
            <div className="md3-dialog-header">
              <h2 className="md3-dialog-title">
                {modal.kind === "create_dir"
                  ? "Новая папка"
                  : modal.kind === "create_file"
                    ? "Новый файл"
                    : "Переименовать"}
              </h2>
              <button
                type="button"
                className="md3-dialog-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="md3-dialog-body">
              <p className="md3-dialog-path-box mono">
                {modal.kind === "rename" ? modal.entry.path : modal.parentDir}
              </p>

              <div>
                <label className="md3-dialog-label" htmlFor="md3-entry-name">
                  {modal.kind === "rename" ? "Новое имя" : "Имя"}
                </label>
                <input
                  id="md3-entry-name"
                  ref={inputRef}
                  type="text"
                  className="md3-dialog-input mono"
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
                <p className="md3-dialog-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="md3-dialog-footer">
              <button
                type="button"
                className="md3-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="md3-btn-filled"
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
            <div className="md3-dialog-header">
              <h2 className="md3-dialog-title">Новый симлинк</h2>
              <button
                type="button"
                className="md3-dialog-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="md3-dialog-body">
              <p className="md3-dialog-path-box mono">
                Каталог: {modal.parentDir}
              </p>

              <div>
                <label className="md3-dialog-label" htmlFor="md3-symlink-name">
                  Имя ссылки
                </label>
                <input
                  id="md3-symlink-name"
                  ref={inputRef}
                  type="text"
                  className="md3-dialog-input mono"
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
                <label
                  className="md3-dialog-label"
                  htmlFor="md3-symlink-target"
                >
                  Целевой путь
                </label>
                <input
                  id="md3-symlink-target"
                  type="text"
                  className="md3-dialog-input mono"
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
                <p className="md3-dialog-path-box mono">
                  {joinPath(modal.parentDir, nameInput.trim())} →{" "}
                  {targetInput.trim()}
                </p>
              )}

              {validationError && (
                <p className="md3-dialog-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="md3-dialog-footer">
              <button
                type="button"
                className="md3-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="md3-btn-filled"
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
            <div className="md3-dialog-header">
              <h2 className="md3-dialog-title md3-dialog-title--danger">
                Удалить выбранное?
              </h2>
              <button
                type="button"
                className="md3-dialog-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="md3-dialog-body">
              <p className="md3-dialog-text">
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

              <ul className="md3-dialog-list mono">
                {modal.entries.slice(0, 6).map((item) => (
                  <li key={item.path}>
                    {item.is_dir ? "📁 " : "📄 "}
                    {item.name}
                  </li>
                ))}
                {modal.entries.length > 6 && (
                  <li style={{ color: "var(--md-sys-color-on-surface-variant)" }}>
                    …и ещё {modal.entries.length - 6}
                  </li>
                )}
              </ul>
            </div>

            <div className="md3-dialog-footer">
              <button
                type="button"
                className="md3-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-btn-filled md3-btn-filled--danger"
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
            <div className="md3-dialog-header">
              <h2 className="md3-dialog-title">Файл уже существует</h2>
              <button
                type="button"
                className="md3-dialog-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="md3-dialog-body">
              <p className="md3-dialog-text">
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

              <p className="md3-dialog-path-box mono">{modal.targetDir}</p>

              {modal.errorMessage && (
                <p className="md3-dialog-error">{modal.errorMessage}</p>
              )}
            </div>

            <div className="md3-dialog-footer">
              <button
                type="button"
                className="md3-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-btn-filled md3-btn-filled--tertiary"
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
            <div className="md3-dialog-header">
              <h2 className="md3-dialog-title">Создать архив</h2>
              <button
                type="button"
                className="md3-dialog-close"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="md3-dialog-body">
              <p className="md3-dialog-text">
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
                <span className="md3-dialog-label">Формат архива</span>
                <div
                  className="md3-format-row"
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
                        className={`md3-format-chip ${
                          active ? "md3-format-chip--active" : ""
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
                <label className="md3-dialog-label" htmlFor="md3-archive-name">
                  Имя файла архива
                </label>
                <input
                  id="md3-archive-name"
                  ref={inputRef}
                  type="text"
                  className="md3-dialog-input mono"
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
                <p className="md3-dialog-path-box mono">
                  {joinPath(modal.defaultDir, nameInput.trim())}
                </p>
              )}

              {validationError && (
                <p className="md3-dialog-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="md3-dialog-footer">
              <button
                type="button"
                className="md3-btn-text"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="md3-btn-filled"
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
