import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  CheckSquare,
  Copy,
  CornerLeftUp,
  FileArchive,
  FileDiff,
  FilePlus,
  FolderInput,
  FolderPlus,
  Info,
  Link2,
  ListOrdered,
  MoreHorizontal,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
  XCircle,
} from "lucide-react";

export interface BottomToolbarProps {
  selectedCount: number;
  activePaneLabel: string;
  targetPanePath: string;
  canGoUp: boolean;
  busy: boolean;
  onGoUp: () => void;
  onSyncToOpposite: () => void;
  onCreateDir: () => void;
  onCreateFile: () => void;
  onCreateSymlink: () => void;
  onOpenSortFilter: () => void;
  onToggleSelectAll: () => void;
  onCopy: () => void;
  onMove: () => void;
  onDelete: () => void;
  onCreateArchive: () => void;
  onRename: () => void;
  onBatchRename: () => void;
  onProperties: () => void;
  onDiffSelected: () => void;
  onClearSelection: () => void;
}

const RS_TOOLBAR_STYLE_ID = "rs-bottom-toolbar-styles";

const RS_TOOLBAR_CSS = `
.rs-bottom-cell {
  position: relative;
  min-width: 0;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.md3-bottom-action.is-primary {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}
.md3-bottom-action.is-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent);
}
.md3-bottom-action.is-danger {
  color: var(--md-sys-color-error);
  font-weight: 600;
}
.md3-bottom-action.is-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-error) 12%, transparent);
}
.md3-bottom-action.is-open {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-bottom-action-label {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-bottom-popover {
  position: absolute;
  bottom: calc(100% + 8px);
  min-width: 188px;
  max-width: calc(100vw - 16px);
  padding: 6px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 45;
  animation: rs-popover-up 0.14s cubic-bezier(0.2, 0, 0, 1);
}
.rs-bottom-popover--center {
  left: 50%;
  transform: translateX(-50%);
  animation-name: rs-popover-up-center;
}
.rs-bottom-popover--right {
  right: 2px;
}
@keyframes rs-popover-up {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@keyframes rs-popover-up-center {
  from {
    opacity: 0;
    transform: translate(-50%, 6px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}
.rs-bottom-popover-item {
  width: 100%;
  min-height: 40px;
  padding: 0 12px;
  border: none;
  border-radius: var(--md-sys-shape-corner-md);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  display: flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease;
}
.rs-bottom-popover-item:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 9%, transparent);
}
.rs-bottom-popover-item:disabled {
  opacity: 0.38;
  cursor: default;
}
.rs-bottom-popover-item--subtle {
  color: var(--md-sys-color-on-surface-variant);
}
.rs-bottom-popover-divider {
  height: 1px;
  margin: 3px 6px;
  background: var(--md-sys-color-outline-variant);
}
`;

function ensureToolbarStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(RS_TOOLBAR_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = RS_TOOLBAR_STYLE_ID;
  style.textContent = RS_TOOLBAR_CSS;
  document.head.appendChild(style);
}

export function BottomToolbar({
  selectedCount,
  activePaneLabel,
  targetPanePath,
  canGoUp,
  busy,
  onGoUp,
  onSyncToOpposite,
  onCreateDir,
  onCreateFile,
  onCreateSymlink,
  onOpenSortFilter,
  onToggleSelectAll,
  onCopy,
  onMove,
  onDelete,
  onCreateArchive,
  onRename,
  onBatchRename,
  onProperties,
  onDiffSelected,
  onClearSelection,
}: BottomToolbarProps) {
  const [openMenu, setOpenMenu] = useState<"create" | "more" | null>(null);
  const barRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    ensureToolbarStyles();
  }, []);

  const hasSelection = selectedCount > 0;

  // Close popover when switching between browse and selection modes
  useEffect(() => {
    setOpenMenu(null);
  }, [hasSelection]);

  // Dismiss popover on outside click or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenu(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const canTransfer = hasSelection && Boolean(targetPanePath) && !busy;
  const canSingle = selectedCount === 1 && !busy;

  return (
    <footer
      ref={barRef}
      data-testid="bottom-bar"
      className={`md3-bottom-bar ${hasSelection ? "is-contextual is-selection" : ""}`}
      aria-label="Нижняя панель действий"
    >
      {!hasSelection ? (
        <>
          {/* 1. Up */}
          <button
            type="button"
            className="md3-bottom-action"
            disabled={!canGoUp || busy}
            title={`На уровень вверх (${activePaneLabel})`}
            aria-label="На уровень вверх"
            onClick={onGoUp}
          >
            <CornerLeftUp size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Вверх</span>
          </button>

          {/* 2. Sync to opposite */}
          <button
            type="button"
            className="md3-bottom-action"
            disabled={!targetPanePath || busy}
            title={
              targetPanePath
                ? `Открыть путь противоположной панели: ${targetPanePath}`
                : "Синхронизировать панели"
            }
            aria-label="Синхронизировать панель"
            onClick={onSyncToOpposite}
          >
            <ArrowLeftRight size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Синхр.</span>
          </button>

          {/* 3. Create (upward MD3 popover) */}
          <div className="rs-bottom-cell">
            {openMenu === "create" && (
              <div
                className="rs-bottom-popover rs-bottom-popover--center"
                role="menu"
                aria-label="Создать объект"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onCreateDir();
                  }}
                >
                  <FolderPlus size={17} style={{ color: "var(--rs-folder)" }} />
                  <span>Папка</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onCreateFile();
                  }}
                >
                  <FilePlus size={17} style={{ color: "var(--md-sys-color-primary)" }} />
                  <span>Файл</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onCreateSymlink();
                  }}
                >
                  <Link2 size={17} style={{ color: "var(--md-sys-color-tertiary)" }} />
                  <span>Симлинк</span>
                </button>
              </div>
            )}

            <button
              type="button"
              className={`md3-bottom-action is-primary ${
                openMenu === "create" ? "is-open" : ""
              }`}
              disabled={busy}
              aria-haspopup="menu"
              aria-expanded={openMenu === "create"}
              title="Создать папку, файл или симлинк"
              onClick={() =>
                setOpenMenu((prev) => (prev === "create" ? null : "create"))
              }
            >
              <Plus size={19} strokeWidth={2.3} />
              <span className="md3-bottom-action-label">Создать</span>
            </button>
          </div>

          {/* 4. Sort & Filter */}
          <button
            type="button"
            className="md3-bottom-action"
            disabled={busy}
            title="Сортировка и фильтр"
            aria-label="Сортировка и фильтр"
            onClick={onOpenSortFilter}
          >
            <SlidersHorizontal size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Сорт.</span>
          </button>

          {/* 5. Select All */}
          <button
            type="button"
            className="md3-bottom-action"
            disabled={busy}
            title="Выбрать все элементы в активной панели"
            aria-label="Выбрать всё"
            onClick={onToggleSelectAll}
          >
            <CheckSquare size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Выбор</span>
          </button>
        </>
      ) : (
        <>
          {/* 1. Copy -> */}
          <button
            type="button"
            className="md3-bottom-action is-primary"
            disabled={!canTransfer}
            title={
              targetPanePath
                ? `Копировать (${selectedCount}) → ${targetPanePath}`
                : "Копировать в противоположную панель"
            }
            aria-label="Копировать"
            onClick={onCopy}
          >
            <Copy size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Копир. →</span>
          </button>

          {/* 2. Move -> */}
          <button
            type="button"
            className="md3-bottom-action is-primary"
            disabled={!canTransfer}
            title={
              targetPanePath
                ? `Переместить (${selectedCount}) → ${targetPanePath}`
                : "Переместить в противоположную панель"
            }
            aria-label="Переместить"
            onClick={onMove}
          >
            <FolderInput size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Перем. →</span>
          </button>

          {/* 3. Delete */}
          <button
            type="button"
            className="md3-bottom-action is-danger"
            disabled={busy}
            title={`Удалить выбранные (${selectedCount})`}
            aria-label="Удалить"
            onClick={onDelete}
          >
            <Trash2 size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Удалить</span>
          </button>

          {/* 4. Archive */}
          <button
            type="button"
            className="md3-bottom-action"
            disabled={busy}
            title="Упаковать выбранное в архив"
            aria-label="Создать архив"
            onClick={onCreateArchive}
          >
            <FileArchive size={18} strokeWidth={2} />
            <span className="md3-bottom-action-label">Архив</span>
          </button>

          {/* 5. More (upward MD3 popover) */}
          <div className="rs-bottom-cell">
            {openMenu === "more" && (
              <div
                className="rs-bottom-popover rs-bottom-popover--right"
                role="menu"
                aria-label="Дополнительные действия"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  disabled={!canSingle}
                  onClick={() => {
                    setOpenMenu(null);
                    onRename();
                  }}
                >
                  <Pencil size={16} />
                  <span>Переименовать</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  disabled={busy}
                  onClick={() => {
                    setOpenMenu(null);
                    onBatchRename();
                  }}
                >
                  <ListOrdered size={16} />
                  <span>Пакетно</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  disabled={!canSingle}
                  onClick={() => {
                    setOpenMenu(null);
                    onProperties();
                  }}
                >
                  <Info size={16} />
                  <span>Свойства</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item"
                  disabled={busy}
                  onClick={() => {
                    setOpenMenu(null);
                    onDiffSelected();
                  }}
                >
                  <FileDiff size={16} />
                  <span>Сравнить</span>
                </button>
                <div className="rs-bottom-popover-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="rs-bottom-popover-item rs-bottom-popover-item--subtle"
                  onClick={() => {
                    setOpenMenu(null);
                    onClearSelection();
                  }}
                >
                  <XCircle size={16} />
                  <span>Снять выбор</span>
                </button>
              </div>
            )}

            <button
              type="button"
              className={`md3-bottom-action ${openMenu === "more" ? "is-open" : ""}`}
              disabled={busy}
              aria-haspopup="menu"
              aria-expanded={openMenu === "more"}
              title="Ещё действия"
              onClick={() =>
                setOpenMenu((prev) => (prev === "more" ? null : "more"))
              }
            >
              <MoreHorizontal size={18} strokeWidth={2} />
              <span className="md3-bottom-action-label">Ещё</span>
            </button>
          </div>
        </>
      )}
    </footer>
  );
}
