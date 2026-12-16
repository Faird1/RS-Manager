import { useEffect, type ReactNode } from "react";
import type { FileEntry } from "../types";
import { formatBytes, formatDate, getPathBasename } from "../utils/format";
import { CloseIcon, CopyIcon, MoveIcon, RenameIcon, TrashIcon } from "./Icons";

export type FileContextAction =
  | "open"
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

const MD3_SHEET_STYLE_ID = "md3-context-sheet-styles";

const MD3_SHEET_CSS = `
.md3-sheet-scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 52%, transparent);
  backdrop-filter: blur(2px);
  animation: md3-sheet-fade 0.16s ease-out;
}
@keyframes md3-sheet-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes md3-sheet-up {
  from { transform: translateY(24px); opacity: 0.9; }
  to { transform: translateY(0); opacity: 1; }
}
.md3-sheet-surface {
  width: min(560px, 100%);
  max-height: 86dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-top-left-radius: var(--md-sys-shape-corner-xl);
  border-top-right-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-bottom: none;
  box-shadow: var(--md-sys-elevation-3);
  padding-bottom: max(12px, env(safe-area-inset-bottom));
  overflow: hidden;
  animation: md3-sheet-up 0.18s cubic-bezier(0.2, 0, 0, 1);
}
.md3-sheet-handle-row {
  display: flex;
  justify-content: center;
  padding: 10px 0 4px;
  flex-shrink: 0;
}
.md3-sheet-handle {
  width: 36px;
  height: 4px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline);
  opacity: 0.45;
}
.md3-sheet-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 16px 12px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  flex-shrink: 0;
}
.md3-sheet-title-wrap {
  min-width: 0;
  flex: 1 1 auto;
}
.md3-sheet-filename {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md3-sheet-meta {
  margin-top: 3px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.md3-sheet-path {
  margin-top: 4px;
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md3-sheet-close {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.md3-sheet-close:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.md3-sheet-body {
  overflow-y: auto;
  padding: 12px 14px 6px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.md3-sheet-section-label {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--md-sys-color-on-surface-variant);
  padding: 0 4px 6px;
}
.md3-sheet-featured-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px;
}
.md3-sheet-featured-btn {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 56px;
  padding: 10px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  border: 1px solid transparent;
  text-align: left;
  cursor: pointer;
  transition: filter 0.14s ease, transform 0.1s ease;
}
.md3-sheet-featured-btn:hover:not(:disabled) {
  filter: brightness(1.04);
}
.md3-sheet-featured-btn:active:not(:disabled) {
  transform: scale(0.99);
}
.md3-sheet-featured-btn--primary {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.md3-sheet-featured-btn--tertiary {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.md3-sheet-featured-btn--secondary {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-sheet-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 6px;
}
.md3-sheet-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 8px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.md3-sheet-item:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
  border-color: var(--md-sys-color-outline);
}
.md3-sheet-item:disabled {
  opacity: 0.4;
  cursor: default;
}
.md3-sheet-item--danger {
  background: color-mix(in srgb, var(--md-sys-color-error-container) 60%, var(--md-sys-color-surface-container));
  border-color: color-mix(in srgb, var(--md-sys-color-error) 35%, transparent);
  color: var(--md-sys-color-on-error-container);
}
.md3-sheet-item--danger:hover:not(:disabled) {
  background: var(--md-sys-color-error-container);
  border-color: var(--md-sys-color-error);
}
.md3-sheet-item-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.md3-sheet-item-title {
  font-size: 13.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md3-sheet-item-sub {
  font-size: 11.5px;
  opacity: 0.78;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

function ensureSheetStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(MD3_SHEET_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MD3_SHEET_STYLE_ID;
  style.textContent = MD3_SHEET_CSS;
  document.head.appendChild(style);
}

function getExt(entry: FileEntry): string {
  if (entry.extension) {
    return entry.extension.toLowerCase().replace(/^\./, "");
  }
  const idx = entry.name.lastIndexOf(".");
  return idx > 0 ? entry.name.slice(idx + 1).toLowerCase() : "";
}

interface ActionSpec {
  action: FileContextAction;
  title: string;
  subtitle?: string;
  icon: ReactNode;
  tone?: "primary" | "secondary" | "tertiary" | "danger";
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

  const featured: ActionSpec[] = [];

  if (entry.is_dir) {
    featured.push({
      action: "open",
      title: "Открыть папку",
      subtitle: "Перейти в каталог",
      tone: "primary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3.5 6.5A2.5 2.5 0 0 1 6 4h3.9a2 2 0 0 1 1.48.65l1.37 1.5c.38.42.92.65 1.48.65H18a2.5 2.5 0 0 1 2.5 2.5v8.2A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5v-11Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      ),
    });
  } else if (isApk || isSplitBundle) {
    featured.push({
      action: "apk_studio",
      title: "APK Студия",
      subtitle: "AXML, ARSC, DEX/Smali, подпись и клон",
      tone: "primary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M7.5 10.5h9a1.5 1.5 0 0 1 1.5 1.5v5.5a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V12a1.5 1.5 0 0 1 1.5-1.5Z"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M7.5 10.5a4.5 4.5 0 0 1 9 0M9.2 6.6 7.8 4.4M14.8 6.6l1.4-2.2"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      ),
    });
    featured.push({
      action: "browse_archive",
      title: "Открыть как архив",
      subtitle: "Обзор содержимого пакета",
      tone: "tertiary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.8" />
          <path d="M12 4v16M10 8h2M12 11h2M10 14h2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      ),
    });
  } else if (isArchive) {
    featured.push({
      action: "browse_archive",
      title: "Просмотр архива",
      subtitle: "Открыть виртуальную файловую систему",
      tone: "primary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.8" />
          <path d="M12 4v16M10 8h2M12 11h2M10 14h2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      ),
    });
    featured.push({
      action: "extract_here",
      title: "Распаковать сюда",
      subtitle: "Извлечь в текущую папку",
      tone: "secondary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 4v11m0 0-4-4m4 4 4-4M4.5 18.5h15" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ),
    });
  } else if (isSqlite) {
    featured.push({
      action: "sqlite_viewer",
      title: "База SQLite",
      subtitle: "Таблицы, SQL-схемы и строки",
      tone: "primary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <ellipse cx="12" cy="6.5" rx="7" ry="2.8" stroke="currentColor" strokeWidth="1.8" />
          <path d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      ),
    });
  } else if (isMediaOrFont) {
    featured.push({
      action: "media_viewer",
      title: "Медиа / Шрифт",
      subtitle: "Просмотр изображения, аудио, видео или шрифта",
      tone: "primary",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4.5" width="16" height="15" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="9.2" cy="9.4" r="1.4" fill="currentColor" />
          <path d="m5.5 17 4.2-4.2 3.1 3 2.4-2.3 3.3 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ),
    });
  }

  const toolsActions: ActionSpec[] = [];

  if (isArchive) {
    if (isApk || isSplitBundle) {
      toolsActions.push({
        action: "extract_here",
        title: "Распаковать сюда",
        subtitle: "В текущую папку",
        icon: (
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 4v11m0 0-4-4m4 4 4-4M4.5 18.5h15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ),
      });
    }
    toolsActions.push({
      action: "extract_to_other",
      title: "Распаковать →",
      subtitle: hasOpposite ? `В «${otherName}»` : "Нет целевой панели",
      disabled: !hasOpposite,
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5 12h13m0 0-4.5-4.5M18 12l-4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ),
    });
  }

  if (!entry.is_dir) {
    toolsActions.push({
      action: "code_editor",
      title: "Редактор кода",
      subtitle: "Текст, подсветка, кодировки",
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8.5 8.5 4.5 12l4 3.5M15.5 8.5l4 3.5-4 3.5M13.5 6.5l-3 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ),
    });
    toolsActions.push({
      action: "hex_editor",
      title: "HEX-редактор",
      subtitle: "Байтовый просмотр и патчинг",
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.75" />
          <path d="M8 9.5h3M13.5 9.5H16M8 14.5h2.5M13 14.5h3" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        </svg>
      ),
    });
    if (!isMediaOrFont) {
      toolsActions.push({
        action: "media_viewer",
        title: "Медиа / Шрифт",
        subtitle: "Открыть просмотрщик",
        icon: (
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="4" y="5" width="16" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.75" />
            <path d="m10 9.5 5 2.5-5 2.5v-5Z" fill="currentColor" />
          </svg>
        ),
      });
    }
    if (!isSqlite) {
      toolsActions.push({
        action: "sqlite_viewer",
        title: "База SQLite",
        subtitle: "Открыть как БД",
        icon: (
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <ellipse cx="12" cy="6.5" rx="7" ry="2.8" stroke="currentColor" strokeWidth="1.75" />
            <path d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11" stroke="currentColor" strokeWidth="1.75" />
          </svg>
        ),
      });
    }
  }

  toolsActions.push({
    action: "diff_with_other",
    title: "Сравнить (Diff)",
    subtitle: hasOpposite ? `С «${otherName}»` : "Нет целевой панели",
    disabled: !hasOpposite,
    icon: (
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3.5" y="4.5" width="7.5" height="15" rx="1.8" stroke="currentColor" strokeWidth="1.7" />
        <rect x="13" y="4.5" width="7.5" height="15" rx="1.8" stroke="currentColor" strokeWidth="1.7" />
      </svg>
    ),
  });

  toolsActions.push({
    action: "properties",
    title: "Свойства и хеши / chmod",
    subtitle: "MD5, SHA-256, права доступа",
    icon: (
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.75" />
        <path d="M12 10.5v5M12 7.8v.2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    ),
  });

  const fileOps: ActionSpec[] = [
    {
      action: "copy",
      title: "Копировать →",
      subtitle: hasOpposite ? `В «${otherName}»` : "Нет целевой панели",
      disabled: !hasOpposite,
      icon: <CopyIcon size={17} />,
    },
    {
      action: "move",
      title: "Переместить →",
      subtitle: hasOpposite ? `В «${otherName}»` : "Нет целевой панели",
      disabled: !hasOpposite,
      icon: <MoveIcon size={17} />,
    },
    {
      action: "rename",
      title: "Переименовать",
      subtitle: "Изменить имя объекта",
      icon: <RenameIcon size={17} />,
    },
    {
      action: "batch_rename",
      title: "Пакетное переименование",
      subtitle: "Шаблон и регулярные выражения",
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4 7h10M4 12h7M4 17h10M17 7v10m-2.5-2.5L17 17l2.5-2.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ),
    },
    {
      action: "create_archive",
      title: "Упаковать в архив",
      subtitle: "ZIP, TAR.GZ, TAR, 7Z",
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.75" />
          <path d="M12 8v8M8 12h8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        </svg>
      ),
    },
    {
      action: "delete",
      title: "Удалить",
      subtitle: "Безвозвратное удаление",
      tone: "danger",
      icon: <TrashIcon size={17} />,
    },
  ];

  return (
    <div
      className="md3-sheet-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={`Действия для ${entry.name}`}
      onClick={onClose}
    >
      <div
        className="md3-sheet-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="md3-sheet-handle-row" aria-hidden="true">
          <div className="md3-sheet-handle" />
        </div>

        <header className="md3-sheet-header">
          <div className="md3-sheet-title-wrap">
            <h2 className="md3-sheet-filename" title={entry.name}>
              {entry.name}
            </h2>
            <div className="md3-sheet-meta mono">
              <span>{entry.is_dir ? "Папка" : formatBytes(entry.size)}</span>
              <span>·</span>
              <span>{entry.permissions || "---------"}</span>
              <span>·</span>
              <span>{formatDate(entry.modified_unix)}</span>
              {entry.is_symlink && <span>· Симлинк</span>}
            </div>
            <div className="md3-sheet-path mono" title={entry.path}>
              {entry.path}
            </div>
          </div>

          <button
            type="button"
            className="md3-sheet-close"
            aria-label="Закрыть меню"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </header>

        <div className="md3-sheet-body">
          {featured.length > 0 && (
            <div>
              <div className="md3-sheet-section-label">Быстрый выбор</div>
              <div className="md3-sheet-featured-grid">
                {featured.map((item) => (
                  <button
                    key={item.action}
                    type="button"
                    className={`md3-sheet-featured-btn md3-sheet-featured-btn--${
                      item.tone || "primary"
                    }`}
                    disabled={item.disabled}
                    onClick={() => trigger(item.action)}
                  >
                    <span style={{ flexShrink: 0, display: "inline-flex" }}>
                      {item.icon}
                    </span>
                    <span className="md3-sheet-item-text">
                      <span className="md3-sheet-item-title">{item.title}</span>
                      {item.subtitle && (
                        <span className="md3-sheet-item-sub">
                          {item.subtitle}
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="md3-sheet-section-label">
              Просмотр и инструменты
            </div>
            <div className="md3-sheet-list">
              {toolsActions.map((item) => (
                <button
                  key={item.action}
                  type="button"
                  className="md3-sheet-item"
                  disabled={item.disabled}
                  onClick={() => trigger(item.action)}
                >
                  <span
                    style={{
                      flexShrink: 0,
                      display: "inline-flex",
                      color: "var(--md-sys-color-primary)",
                    }}
                  >
                    {item.icon}
                  </span>
                  <span className="md3-sheet-item-text">
                    <span className="md3-sheet-item-title">{item.title}</span>
                    {item.subtitle && (
                      <span className="md3-sheet-item-sub">
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="md3-sheet-section-label">Операции</div>
            <div className="md3-sheet-list">
              {fileOps.map((item) => (
                <button
                  key={item.action}
                  type="button"
                  className={`md3-sheet-item ${
                    item.tone === "danger" ? "md3-sheet-item--danger" : ""
                  }`}
                  disabled={item.disabled}
                  onClick={() => trigger(item.action)}
                >
                  <span
                    style={{
                      flexShrink: 0,
                      display: "inline-flex",
                      color:
                        item.tone === "danger"
                          ? "var(--md-sys-color-error)"
                          : "var(--md-sys-color-on-surface-variant)",
                    }}
                  >
                    {item.icon}
                  </span>
                  <span className="md3-sheet-item-text">
                    <span className="md3-sheet-item-title">{item.title}</span>
                    {item.subtitle && (
                      <span className="md3-sheet-item-sub">
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
