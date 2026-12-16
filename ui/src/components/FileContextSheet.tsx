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

import "./FileContextSheet.css";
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
