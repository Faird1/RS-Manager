import { useEffect, type ReactNode } from "react";
import {
  ArchiveRestore,
  Binary,
  ChevronRight,
  Copy,
  Database,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileCode2,
  FileDiff,
  Folder,
  FolderArchive,
  FolderDown,
  FolderInput,
  FolderOpen,
  Image,
  ListOrdered,
  Package,
  Pencil,
  Share2,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import type { FileEntry } from "../types";
import { formatBytes, formatDate, getPathBasename } from "../utils/format";

export type FileContextAction =
  | "open"
  | "install_apk"
  | "open_with"
  | "share"
  | "browse_archive"
  | "extract_here"
  | "extract_to_other"
  | "apk_studio"
  | "code_editor"
  | "hex_editor"
  | "media_viewer"
  | "sqlite_viewer"
  | "copy"
  | "move"
  | "rename"
  | "batch_rename"
  | "create_archive"
  | "properties"
  | "diff_with_other"
  | "delete";

export interface FileContextSheetProps {
  entry: FileEntry | null;
  oppositePath: string;
  onClose: () => void;
  onAction: (action: FileContextAction, entry: FileEntry) => void;
}

const RS_CTX_STYLE_ID = "rs-context-sheet-styles";

const RS_CTX_CSS = `
.rs-ctx-scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 52%, transparent);
  backdrop-filter: blur(2px);
  animation: rs-ctx-fade 0.16s ease-out;
}
@keyframes rs-ctx-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes rs-ctx-slide-up {
  from { transform: translateY(22px); opacity: 0.92; }
  to { transform: translateY(0); opacity: 1; }
}
.rs-ctx-sheet {
  width: min(520px, 100%);
  max-height: 86dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-top-left-radius: var(--md-sys-shape-corner-xl);
  border-top-right-radius: var(--md-sys-shape-corner-xl);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  padding-bottom: max(12px, var(--rs-safe-bottom, 0px));
  overflow: hidden;
  animation: rs-ctx-slide-up 0.18s cubic-bezier(0.2, 0, 0, 1);
}
.rs-ctx-handle-row {
  display: flex;
  justify-content: center;
  padding: 10px 0 4px;
  flex-shrink: 0;
}
.rs-ctx-handle {
  width: 36px;
  height: 4px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline);
  opacity: 0.45;
}
.rs-ctx-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 14px 12px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  flex-shrink: 0;
}
.rs-ctx-head-icon {
  flex: 0 0 38px;
  width: 38px;
  height: 38px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.rs-ctx-head-icon--folder {
  background: color-mix(in srgb, var(--rs-folder) 18%, transparent);
  color: var(--rs-folder);
}
.rs-ctx-head-icon--apk {
  background: color-mix(in srgb, var(--rs-apk) 18%, transparent);
  color: var(--rs-apk);
}
.rs-ctx-head-icon--archive {
  background: color-mix(in srgb, var(--rs-archive) 18%, transparent);
  color: var(--rs-archive);
}
.rs-ctx-title-wrap {
  min-width: 0;
  flex: 1 1 auto;
}
.rs-ctx-filename {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-ctx-meta {
  margin-top: 2px;
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-ctx-close {
  flex: 0 0 34px;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.rs-ctx-close:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.rs-ctx-body {
  overflow-y: auto;
  overflow-x: hidden;
  padding: 12px 14px 4px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.rs-ctx-quick-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.rs-ctx-tile {
  min-width: 0;
  min-height: 54px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
}
.rs-ctx-tile:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
}
.rs-ctx-tile:active:not(:disabled) {
  transform: scale(0.98);
}
.rs-ctx-tile:disabled {
  opacity: 0.38;
  cursor: default;
}
.rs-ctx-tile--primary {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: transparent;
}
.rs-ctx-tile--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-primary-container) 8%, var(--md-sys-color-primary-container));
}
.rs-ctx-tile--danger {
  background: color-mix(in srgb, var(--md-sys-color-error-container) 72%, var(--md-sys-color-surface-container));
  color: var(--md-sys-color-on-error-container);
  border-color: color-mix(in srgb, var(--md-sys-color-error) 28%, transparent);
}
.rs-ctx-tile--danger:hover:not(:disabled) {
  background: var(--md-sys-color-error-container);
}
.rs-ctx-tile-text {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.rs-ctx-tile-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-ctx-tile-sub {
  font-size: 11px;
  opacity: 0.78;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-ctx-list {
  display: flex;
  flex-direction: column;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  overflow: hidden;
}
.rs-ctx-row {
  width: 100%;
  min-height: 48px;
  padding: 8px 12px;
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 55%, transparent);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease;
}
.rs-ctx-row:last-child {
  border-bottom: none;
}
.rs-ctx-row:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent);
}
.rs-ctx-row:disabled {
  opacity: 0.38;
  cursor: default;
}
.rs-ctx-row--accent {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 34%, transparent);
}
.rs-ctx-row--accent:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 50%, transparent);
}
.rs-ctx-row-icon {
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-primary);
  display: grid;
  place-items: center;
}
.rs-ctx-row--accent .rs-ctx-row-icon {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}
.rs-ctx-row-chevron {
  flex-shrink: 0;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.65;
}
`;

function ensureSheetStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(RS_CTX_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = RS_CTX_STYLE_ID;
  style.textContent = RS_CTX_CSS;
  document.head.appendChild(style);
}

function getExt(entry: FileEntry): string {
  if (entry.extension) {
    return entry.extension.toLowerCase().replace(/^\./, "");
  }
  const idx = entry.name.lastIndexOf(".");
  return idx > 0 ? entry.name.slice(idx + 1).toLowerCase() : "";
}

interface ListActionSpec {
  action: FileContextAction;
  title: string;
  subtitle?: string;
  icon: ReactNode;
  accent?: boolean;
  disabled?: boolean;
}

export function FileContextSheet({
  entry,
  oppositePath,
  onClose,
  onAction,
}: FileContextSheetProps) {
  useEffect(() => {
    ensureSheetStyles();
  }, []);

  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [entry, onClose]);

  if (!entry) return null;

  const ext = getExt(entry);
  const lowerName = entry.name.toLowerCase();
  const isApk = !entry.is_dir && (ext === "apk" || ext === "aab");
  const isSplitBundle = !entry.is_dir && (ext === "xapk" || ext === "apks");
  const isArchive =
    !entry.is_dir &&
    (lowerName.endsWith(".tar.gz") ||
      [
        "zip",
        "tar",
        "gz",
        "tgz",
        "bz2",
        "xz",
        "7z",
        "jar",
        "war",
        "xapk",
        "apks",
        "apk",
        "aab",
      ].includes(ext));
  const isSqlite =
    !entry.is_dir && ["db", "sqlite", "sqlite3", "db3"].includes(ext);
  const isMediaOrFont =
    !entry.is_dir &&
    [
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "svg",
      "ico",
      "bmp",
      "avif",
      "mp3",
      "wav",
      "ogg",
      "flac",
      "m4a",
      "aac",
      "opus",
      "mp4",
      "mkv",
      "webm",
      "mov",
      "avi",
      "ttf",
      "otf",
      "woff",
      "woff2",
    ].includes(ext);

  const otherName = oppositePath ? getPathBasename(oppositePath) : "—";
  const hasOpposite = Boolean(oppositePath);

  const trigger = (action: FileContextAction) => {
    onAction(action, entry);
    onClose();
  };

  // Rich list actions below the 2x2 quick action tiles
  const listActions: ListActionSpec[] = [];

  if (entry.is_dir) {
    listActions.push({
      action: "open",
      title: "Открыть папку",
      subtitle: "Перейти в каталог",
      icon: <FolderOpen size={17} />,
      accent: true,
    });
  } else if (isApk || isSplitBundle) {
    if (ext === "apk") {
      listActions.push({
        action: "install_apk",
        title: "Установить APK",
        subtitle: "Системный установщик или Shizuku",
        icon: <Download size={17} />,
        accent: true,
      });
    }
    listActions.push({
      action: "apk_studio",
      title: "APK Студия",
      subtitle: "AXML, ARSC, DEX/Smali, подпись и клон",
      icon: <Package size={17} />,
      accent: ext !== "apk",
    });
    listActions.push({
      action: "browse_archive",
      title: "Открыть как архив",
      subtitle: "Просмотр содержимого пакета",
      icon: <FolderArchive size={17} />,
    });
  } else if (isArchive) {
    listActions.push({
      action: "browse_archive",
      title: "Открыть как архив",
      subtitle: "Виртуальная файловая система",
      icon: <FolderArchive size={17} />,
      accent: true,
    });
  } else if (isSqlite) {
    listActions.push({
      action: "sqlite_viewer",
      title: "База SQLite",
      subtitle: "Таблицы, схемы и данные",
      icon: <Database size={17} />,
      accent: true,
    });
  } else if (isMediaOrFont) {
    listActions.push({
      action: "media_viewer",
      title: "Медиа / Шрифт",
      subtitle: "Просмотр изображения, аудио, видео или шрифта",
      icon: <Image size={17} />,
      accent: true,
    });
  }

  if (isArchive) {
    listActions.push({
      action: "extract_here",
      title: "Распаковать",
      subtitle: "Извлечь в текущую папку",
      icon: <FolderDown size={17} />,
    });
    listActions.push({
      action: "extract_to_other",
      title: "Распаковать →",
      subtitle: hasOpposite ? `В «${otherName}»` : "Нет целевой панели",
      icon: <ArchiveRestore size={17} />,
      disabled: !hasOpposite,
    });
  }

  if (!entry.is_dir) {
    listActions.push({
      action: "open_with",
      title: "Открыть с помощью",
      subtitle: "Выбрать внешнее приложение Android",
      icon: <ExternalLink size={17} />,
    });
    listActions.push({
      action: "share",
      title: "Поделиться",
      subtitle: "Отправить файл через системное меню",
      icon: <Share2 size={17} />,
    });
    listActions.push({
      action: "code_editor",
      title: "Редактор кода",
      subtitle: "Текст, подсветка, кодировки",
      icon: <FileCode2 size={17} />,
    });
    listActions.push({
      action: "hex_editor",
      title: "HEX-редактор",
      subtitle: "Байтовый просмотр и патчинг",
      icon: <Binary size={17} />,
    });
    if (!isMediaOrFont) {
      listActions.push({
        action: "media_viewer",
        title: "Медиа / Шрифт",
        subtitle: "Открыть просмотрщик",
        icon: <Image size={17} />,
      });
    }
    if (!isSqlite) {
      listActions.push({
        action: "sqlite_viewer",
        title: "База SQLite",
        subtitle: "Открыть как базу данных",
        icon: <Database size={17} />,
      });
    }
  }

  listActions.push({
    action: "create_archive",
    title: "Упаковать в архив",
    subtitle: "ZIP, TAR.GZ, TAR, 7Z",
    icon: <FileArchive size={17} />,
  });

  listActions.push({
    action: "batch_rename",
    title: "Пакетное переименование",
    subtitle: "Шаблон и регулярные выражения",
    icon: <ListOrdered size={17} />,
  });

  listActions.push({
    action: "properties",
    title: "Свойства и chmod",
    subtitle: "CRC32, MD5, SHA-256 и права доступа",
    icon: <Shield size={17} />,
  });

  listActions.push({
    action: "diff_with_other",
    title: "Сравнить",
    subtitle: hasOpposite ? `С «${otherName}»` : "Нет целевой панели",
    icon: <FileDiff size={17} />,
    disabled: !hasOpposite,
  });

  const headIconClass = entry.is_dir
    ? "rs-ctx-head-icon--folder"
    : isApk || isSplitBundle
      ? "rs-ctx-head-icon--apk"
      : isArchive
        ? "rs-ctx-head-icon--archive"
        : "";

  return (
    <div
      className="rs-ctx-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={`Действия для ${entry.name}`}
      onClick={onClose}
    >
      <div
        data-testid="context-sheet"
        className="md3-sheet-surface rs-ctx-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rs-ctx-handle-row" aria-hidden="true">
          <div className="rs-ctx-handle" />
        </div>

        <header className="rs-ctx-header">
          <span className={`rs-ctx-head-icon ${headIconClass}`} aria-hidden="true">
            {entry.is_dir ? (
              <Folder size={20} />
            ) : isApk || isSplitBundle ? (
              <Package size={20} />
            ) : isArchive ? (
              <FileArchive size={20} />
            ) : (
              <File size={20} />
            )}
          </span>

          <div className="rs-ctx-title-wrap">
            <h2 className="rs-ctx-filename" title={entry.name}>
              {entry.name}
            </h2>
            <div className="rs-ctx-meta" title={entry.path}>
              {entry.is_dir ? "Папка" : formatBytes(entry.size)}
              {entry.permissions ? ` · ${entry.permissions}` : ""} ·{" "}
              {formatDate(entry.modified_unix)}
            </div>
          </div>

          <button
            type="button"
            className="rs-ctx-close"
            aria-label="Закрыть меню"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="rs-ctx-body">
          {/* 2-Column Quick Action Tiles */}
          <div className="rs-ctx-quick-grid">
            <button
              type="button"
              className="rs-ctx-tile rs-ctx-tile--primary"
              disabled={!hasOpposite}
              onClick={() => trigger("copy")}
            >
              <Copy size={18} style={{ flexShrink: 0 }} />
              <span className="rs-ctx-tile-text">
                <span className="rs-ctx-tile-title">Копировать →</span>
                <span className="rs-ctx-tile-sub">
                  {hasOpposite ? `В «${otherName}»` : "Нет цели"}
                </span>
              </span>
            </button>

            <button
              type="button"
              className="rs-ctx-tile rs-ctx-tile--primary"
              disabled={!hasOpposite}
              onClick={() => trigger("move")}
            >
              <FolderInput size={18} style={{ flexShrink: 0 }} />
              <span className="rs-ctx-tile-text">
                <span className="rs-ctx-tile-title">Переместить →</span>
                <span className="rs-ctx-tile-sub">
                  {hasOpposite ? `В «${otherName}»` : "Нет цели"}
                </span>
              </span>
            </button>

            <button
              type="button"
              className="rs-ctx-tile"
              onClick={() => trigger("rename")}
            >
              <Pencil size={18} style={{ flexShrink: 0, color: "var(--md-sys-color-primary)" }} />
              <span className="rs-ctx-tile-text">
                <span className="rs-ctx-tile-title">Переименовать</span>
                <span className="rs-ctx-tile-sub">Изменить имя</span>
              </span>
            </button>

            <button
              type="button"
              className="rs-ctx-tile rs-ctx-tile--danger"
              onClick={() => trigger("delete")}
            >
              <Trash2 size={18} style={{ flexShrink: 0 }} />
              <span className="rs-ctx-tile-text">
                <span className="rs-ctx-tile-title">Удалить</span>
                <span className="rs-ctx-tile-sub">Безвозвратно</span>
              </span>
            </button>
          </div>

          {/* Rich List Actions */}
          <div className="rs-ctx-list">
            {listActions.map((item) => (
              <button
                key={item.action}
                type="button"
                className={`rs-ctx-row ${item.accent ? "rs-ctx-row--accent" : ""}`}
                disabled={item.disabled}
                onClick={() => trigger(item.action)}
              >
                <span className="rs-ctx-row-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="rs-ctx-tile-text">
                  <span className="rs-ctx-tile-title">{item.title}</span>
                  {item.subtitle && (
                    <span className="rs-ctx-tile-sub">{item.subtitle}</span>
                  )}
                </span>
                <ChevronRight
                  size={16}
                  className="rs-ctx-row-chevron"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
