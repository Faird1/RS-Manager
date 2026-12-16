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

const RS_DIALOG_STYLE_ID = "rs-action-dialogs-styles";

const RS_DIALOG_CSS = `
.rs-dlg-scrim {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 54%, transparent);
  backdrop-filter: blur(2px);
  animation: rs-dlg-fade 0.14s ease-out;
}
.rs-dlg-scrim--sheet {
  align-items: flex-end;
  padding: 0;
}
@keyframes rs-dlg-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes rs-dlg-pop {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
@keyframes rs-dlg-sheet-up {
  from { opacity: 0.92; transform: translateY(22px); }
  to { opacity: 1; transform: translateY(0); }
}
.rs-dlg-card {
  width: min(440px, 100%);
  max-height: 88dvh;
  display: flex;
  flex-direction: column;
  border-radius: var(--md-sys-shape-corner-xl);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
  animation: rs-dlg-pop 0.16s cubic-bezier(0.2, 0, 0, 1);
}
.rs-dlg-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 18px 18px 10px;
}
.rs-dlg-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.rs-dlg-badge {
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.rs-dlg-badge--danger {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.rs-dlg-badge--tertiary {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.rs-dlg-title {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 18px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-dlg-title--danger {
  color: var(--md-sys-color-error);
}
.rs-dlg-close {
  flex: 0 0 34px;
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
.rs-dlg-close:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  color: var(--md-sys-color-on-surface);
}
.rs-dlg-body {
  padding: 8px 18px 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.rs-dlg-path-box {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.rs-dlg-label {
  display: block;
  margin-bottom: 5px;
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.rs-dlg-input {
  width: 100%;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 13px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.rs-dlg-input:focus {
  border-color: var(--md-sys-color-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--md-sys-color-primary) 24%, transparent);
}
.rs-dlg-input:disabled {
  opacity: 0.55;
}
.rs-dlg-error {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12px;
}
.rs-dlg-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.48;
  color: var(--md-sys-color-on-surface-variant);
}
.rs-dlg-list {
  margin: 0;
  padding: 8px 10px;
  list-style: none;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--md-sys-color-on-surface);
}
.rs-dlg-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.rs-dlg-list-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-dlg-format-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}
.rs-dlg-format-chip {
  height: 36px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.rs-dlg-format-chip:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.rs-dlg-format-chip.is-active {
  background: var(--md-sys-color-primary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary-container);
}
.rs-dlg-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 18px 16px;
}
.rs-dlg-btn-text {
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
.rs-dlg-btn-text:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}
.rs-dlg-btn-filled {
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
.rs-dlg-btn-filled:hover:not(:disabled) {
  filter: brightness(1.06);
}
.rs-dlg-btn-filled--danger {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}
.rs-dlg-btn-filled--tertiary {
  background: var(--md-sys-color-tertiary);
  color: var(--md-sys-color-on-tertiary);
}
.rs-dlg-btn-text:disabled,
.rs-dlg-btn-filled:disabled {
  opacity: 0.45;
  cursor: default;
}

/* SortFilterModal MD3 Bottom Sheet */
.rs-sf-sheet {
  width: min(480px, 100%);
  max-height: 85dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-top-left-radius: var(--md-sys-shape-corner-xl);
  border-top-right-radius: var(--md-sys-shape-corner-xl);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  padding-bottom: max(14px, env(safe-area-inset-bottom, 0px));
  overflow: hidden;
  animation: rs-dlg-sheet-up 0.18s cubic-bezier(0.2, 0, 0, 1);
}
.rs-sf-handle-row {
  display: flex;
  justify-content: center;
  padding: 10px 0 4px;
}
.rs-sf-handle {
  width: 36px;
  height: 4px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline);
  opacity: 0.45;
}
.rs-sf-search {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
}
.rs-sf-search:focus-within {
  border-color: var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
}
.rs-sf-search input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 13.5px;
}
.rs-sf-search-clear {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.rs-sf-sort-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.rs-sf-sort-btn {
  min-height: 46px;
  padding: 8px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.rs-sf-sort-btn:hover {
  background: var(--md-sys-color-surface-container-high);
}
.rs-sf-sort-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
  font-weight: 600;
}
.rs-sf-sort-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.rs-sf-toggle-row {
  width: 100%;
  min-height: 54px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  text-align: left;
  cursor: pointer;
}
.rs-sf-toggle-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.rs-sf-toggle-title {
  font-size: 13.5px;
  font-weight: 500;
  display: block;
}
.rs-sf-toggle-sub {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  display: block;
}
.rs-sf-switch {
  flex-shrink: 0;
  width: 44px;
  height: 26px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  border: 2px solid var(--md-sys-color-outline);
  position: relative;
  transition: background-color 0.16s ease, border-color 0.16s ease;
}
.rs-sf-switch::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 3px;
  width: 14px;
  height: 14px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline);
  transform: translateY(-50%);
  transition: left 0.16s ease, width 0.16s ease, height 0.16s ease, background-color 0.16s ease;
}
.rs-sf-switch.is-on {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}
.rs-sf-switch.is-on::after {
  left: 20px;
  width: 18px;
  height: 18px;
  background: var(--md-sys-color-on-primary);
}
`;

function ensureDialogStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(RS_DIALOG_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = RS_DIALOG_STYLE_ID;
  style.textContent = RS_DIALOG_CSS;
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
    ensureDialogStyles();
  }, []);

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
