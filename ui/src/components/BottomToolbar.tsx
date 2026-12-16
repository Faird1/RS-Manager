import type { PaneId } from "../types";
import {
  CopyIcon,
  MoveIcon,
  NewFileIcon,
  NewFolderIcon,
  RenameIcon,
  TrashIcon,
} from "./Icons";

interface BottomToolbarProps {
  activePaneId: PaneId;
  activePath: string;
  targetPath: string;
  selectedCount: number;
  busy: boolean;
  onCopy: () => void;
  onMove: () => void;
  onCreateDir: () => void;
  onCreateFile: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function BottomToolbar({
  activePaneId,
  activePath,
  targetPath,
  selectedCount,
  busy,
  onCopy,
  onMove,
  onCreateDir,
  onCreateFile,
  onRename,
  onDelete,
}: BottomToolbarProps) {
  const targetTitle = activePaneId === "left" ? "Правая" : "Левая";
  const canTransfer = selectedCount > 0 && Boolean(targetPath) && !busy;
  const canCreate = Boolean(activePath) && !busy;
  const canRename = selectedCount === 1 && !busy;
  const canDelete = selectedCount > 0 && !busy;

  return (
    <footer className="bottom-toolbar" aria-label="Панель действий">
      <div className="toolbar-context-strip">
        <span className="toolbar-selection-info">
          {selectedCount > 0 ? (
            <>
              Выбрано: <strong>{selectedCount}</strong>
            </>
          ) : (
            "Выберите файлы для операций"
          )}
        </span>
        <span className="toolbar-target-info mono" title={targetPath || "—"}>
          → {targetTitle}: {targetPath || "—"}
        </span>
      </div>

      <div className="toolbar-actions-grid">
        <button
          type="button"
          className="action-btn action-btn--primary"
          disabled={!canTransfer}
          onClick={onCopy}
        >
          <CopyIcon size={17} />
          <span>Копировать →</span>
        </button>

        <button
          type="button"
          className="action-btn action-btn--primary"
          disabled={!canTransfer}
          onClick={onMove}
        >
          <MoveIcon size={17} />
          <span>Переместить →</span>
        </button>

        <button
          type="button"
          className="action-btn"
          disabled={!canCreate}
          onClick={onCreateDir}
        >
          <NewFolderIcon size={17} />
          <span>+ Папка</span>
        </button>

        <button
          type="button"
          className="action-btn"
          disabled={!canCreate}
          onClick={onCreateFile}
        >
          <NewFileIcon size={17} />
          <span>+ Файл</span>
        </button>

        <button
          type="button"
          className="action-btn"
          disabled={!canRename}
          onClick={onRename}
        >
          <RenameIcon size={17} />
          <span>Переименовать</span>
        </button>

        <button
          type="button"
          className="action-btn action-btn--danger"
          disabled={!canDelete}
          onClick={onDelete}
        >
          <TrashIcon size={17} />
          <span>Удалить</span>
        </button>
      </div>
    </footer>
  );
}
