import { useEffect, useRef, useState } from "react";
import { pluralizeRu } from "../utils/format";
import {
  CopyIcon,
  MoveIcon,
  NewFileIcon,
  NewFolderIcon,
  RenameIcon,
  TrashIcon,
} from "./Icons";

export interface BottomToolbarProps {
  selectedCount: number;
  activePaneLabel: string;
  targetPanePath: string;
  busy: boolean;
  onCopy: () => void;
  onMove: () => void;
  onCreateDir: () => void;
  onCreateFile: () => void;
  onCreateSymlink: () => void;
  onRename: () => void;
  onBatchRename: () => void;
  onCreateArchive: () => void;
  onProperties: () => void;
  onDelete: () => void;
}

const MD3_TOOLBAR_STYLE_ID = "md3-bottom-toolbar-styles";

const MD3_TOOLBAR_CSS = `
.md3-bottom-bar {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px max(8px, env(safe-area-inset-bottom));
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  z-index: 25;
}
.md3-bottom-bar--has-selection {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 16%, var(--md-sys-color-surface-container));
}
.md3-bottom-context {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  font-size: 12px;
}
.md3-bottom-left-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.md3-bottom-pane-tag {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11px;
  font-weight: 600;
}
.md3-bottom-sel-badge {
  flex-shrink: 0;
  padding: 2px 9px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-size: 11.5px;
  font-weight: 600;
}
.md3-bottom-hint {
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md3-bottom-target {
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  max-width: 48%;
}
.md3-bottom-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.md3-bottom-actions {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 2px 0;
}
.md3-bottom-actions::-webkit-scrollbar {
  display: none;
}
.md3-bar-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 38px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
}
.md3-bar-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
  border-color: var(--md-sys-color-outline);
}
.md3-bar-btn:disabled {
  opacity: 0.38;
  cursor: default;
}
.md3-bar-btn--primary {
  background: var(--md-sys-color-primary-container);
  border-color: transparent;
  color: var(--md-sys-color-on-primary-container);
}
.md3-bar-btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-primary-container) 10%, var(--md-sys-color-primary-container));
}
.md3-bar-btn--tonal {
  background: var(--md-sys-color-secondary-container);
  border-color: transparent;
  color: var(--md-sys-color-on-secondary-container);
}
.md3-bar-btn--tonal:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-secondary-container) 10%, var(--md-sys-color-secondary-container));
}
.md3-bar-btn--danger {
  background: var(--md-sys-color-error-container);
  border-color: transparent;
  color: var(--md-sys-color-on-error-container);
}
.md3-bar-btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-error) 22%, var(--md-sys-color-error-container));
}
.md3-create-wrap {
  position: relative;
  flex-shrink: 0;
}
.md3-fab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
  padding: 0 14px;
  border: none;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: var(--md-sys-elevation-1);
  transition: filter 0.14s ease, transform 0.1s ease;
}
.md3-fab-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}
.md3-fab-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.md3-fab-btn:disabled {
  opacity: 0.42;
  cursor: default;
}
.md3-create-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  min-width: 190px;
  padding: 6px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 40;
}
.md3-create-menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 42px;
  padding: 0 12px;
  border: none;
  border-radius: var(--md-sys-shape-corner-md);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease;
}
.md3-create-menu-item:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
}
`;

function ensureToolbarStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(MD3_TOOLBAR_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MD3_TOOLBAR_STYLE_ID;
  style.textContent = MD3_TOOLBAR_CSS;
  document.head.appendChild(style);
}

export function BottomToolbar({
  selectedCount,
  activePaneLabel,
  targetPanePath,
  busy,
  onCopy,
  onMove,
  onCreateDir,
  onCreateFile,
  onCreateSymlink,
  onRename,
  onBatchRename,
  onCreateArchive,
  onProperties,
  onDelete,
}: BottomToolbarProps) {
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    ensureToolbarStyles();
  }, []);

  useEffect(() => {
    if (!createMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        menuWrapRef.current &&
        !menuWrapRef.current.contains(e.target as Node)
      ) {
        setCreateMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setCreateMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [createMenuOpen]);

  const hasSelection = selectedCount > 0;
  const canTransfer = hasSelection && Boolean(targetPanePath) && !busy;
  const canSingle = selectedCount === 1 && !busy;
  const canMulti = hasSelection && !busy;

  return (
    <footer
      className={`md3-bottom-bar ${
        hasSelection ? "md3-bottom-bar--has-selection" : ""
      }`}
      aria-label="Нижняя панель действий"
    >
      <div className="md3-bottom-context">
        <div className="md3-bottom-left-meta">
          <span className="md3-bottom-pane-tag">{activePaneLabel}</span>
          {hasSelection ? (
            <span className="md3-bottom-sel-badge">
              Выбрано:{" "}
              {pluralizeRu(selectedCount, "объект", "объекта", "объектов")}
            </span>
          ) : (
            <span className="md3-bottom-hint">
              Выберите файлы или нажмите «+»
            </span>
          )}
        </div>

        <span
          className="md3-bottom-target mono"
          title={targetPanePath || "—"}
        >
          → {targetPanePath || "—"}
        </span>
      </div>

      <div className="md3-bottom-row">
        <div className="md3-bottom-actions" role="toolbar" aria-label="Операции с файлами">
          <button
            type="button"
            className={`md3-bar-btn ${canTransfer ? "md3-bar-btn--primary" : ""}`}
            disabled={!canTransfer}
            onClick={onCopy}
            title="Копировать выбранное в другую панель"
          >
            <CopyIcon size={16} />
            <span>Копировать</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canTransfer ? "md3-bar-btn--primary" : ""}`}
            disabled={!canTransfer}
            onClick={onMove}
            title="Переместить выбранное в другую панель"
          >
            <MoveIcon size={16} />
            <span>Переместить</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canSingle ? "md3-bar-btn--tonal" : ""}`}
            disabled={!canSingle}
            onClick={onRename}
            title="Переименовать"
          >
            <RenameIcon size={16} />
            <span>Имя</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canMulti ? "md3-bar-btn--tonal" : ""}`}
            disabled={!canMulti}
            onClick={onBatchRename}
            title="Пакетное переименование"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M4 7h10M4 12h7M4 17h10M17 7v10m-2.5-2.5L17 17l2.5-2.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>Пакетно</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canMulti ? "md3-bar-btn--tonal" : ""}`}
            disabled={!canMulti}
            onClick={onCreateArchive}
            title="Упаковать выбранное в архив"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.75" />
              <path d="M12 4v16M10 8h2M12 11h2M10 14h2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <span>Архив</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canSingle ? "md3-bar-btn--tonal" : ""}`}
            disabled={!canSingle}
            onClick={onProperties}
            title="Свойства, хеши и права доступа"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.75" />
              <path d="M12 10.5v5M12 7.8v.2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <span>Свойства</span>
          </button>

          <button
            type="button"
            className={`md3-bar-btn ${canMulti ? "md3-bar-btn--danger" : ""}`}
            disabled={!canMulti}
            onClick={onDelete}
            title="Удалить выбранное"
          >
            <TrashIcon size={16} />
            <span>Удалить</span>
          </button>
        </div>

        {/* MD3 Quick-Create (+) FAB Menu */}
        <div className="md3-create-wrap" ref={menuWrapRef}>
          {createMenuOpen && (
            <div
              className="md3-create-menu"
              role="menu"
              aria-label="Создать объект"
            >
              <button
                type="button"
                role="menuitem"
                className="md3-create-menu-item"
                onClick={() => {
                  setCreateMenuOpen(false);
                  onCreateDir();
                }}
              >
                <NewFolderIcon size={18} />
                <span>Папка</span>
              </button>

              <button
                type="button"
                role="menuitem"
                className="md3-create-menu-item"
                onClick={() => {
                  setCreateMenuOpen(false);
                  onCreateFile();
                }}
              >
                <NewFileIcon size={18} />
                <span>Файл</span>
              </button>

              <button
                type="button"
                role="menuitem"
                className="md3-create-menu-item"
                onClick={() => {
                  setCreateMenuOpen(false);
                  onCreateSymlink();
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path
                    d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 1 0-5.66-5.66L11.4 6.9M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.4-1.4"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span>Симлинк</span>
              </button>
            </div>
          )}

          <button
            type="button"
            className="md3-fab-btn"
            disabled={busy}
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
            aria-label="Создать папку, файл или симлинк"
            title="Создать..."
            onClick={() => setCreateMenuOpen((open) => !open)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M12 5v14M5 12h14"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
            </svg>
            <span>Создать</span>
          </button>
        </div>
      </div>
    </footer>
  );
}
