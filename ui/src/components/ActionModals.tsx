import { useEffect, useRef, useState, type FormEvent } from "react";
import type { FileEntry } from "../types";
import { pluralizeRu, validateSingleName } from "../utils/format";
import { CloseIcon } from "./Icons";

export type ActiveModal =
  | { kind: "create_dir"; parentDir: string }
  | { kind: "create_file"; parentDir: string }
  | { kind: "rename"; entry: FileEntry }
  | { kind: "delete"; entries: FileEntry[] }
  | {
      kind: "overwrite";
      operation: "copy" | "move";
      sources: string[];
      targetDir: string;
      errorMessage: string;
    };

interface ActionModalsProps {
  modal: ActiveModal | null;
  submitting: boolean;
  onClose: () => void;
  onCreateDir: (parentDir: string, name: string) => Promise<void>;
  onCreateFile: (parentDir: string, name: string) => Promise<void>;
  onRename: (path: string, newName: string) => Promise<void>;
  onDelete: (paths: string[]) => Promise<void>;
  onConfirmOverwrite: (
    operation: "copy" | "move",
    sources: string[],
    targetDir: string,
  ) => Promise<void>;
}

export function ActionModals({
  modal,
  submitting,
  onClose,
  onCreateDir,
  onCreateFile,
  onRename,
  onDelete,
  onConfirmOverwrite,
}: ActionModalsProps) {
  const [nameInput, setNameInput] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!modal) return;
    setValidationError(null);
    if (modal.kind === "create_dir" || modal.kind === "create_file") {
      setNameInput("");
    } else if (modal.kind === "rename") {
      setNameInput(modal.entry.name);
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

  const handleNameSubmit = async (e: FormEvent) => {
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

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        {(modal.kind === "create_dir" ||
          modal.kind === "create_file" ||
          modal.kind === "rename") && (
          <form onSubmit={handleNameSubmit}>
            <div className="modal-header">
              <h2 className="modal-title">
                {modal.kind === "create_dir"
                  ? "Новая папка"
                  : modal.kind === "create_file"
                    ? "Новый файл"
                    : "Переименовать"}
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="modal-body">
              <p className="modal-path-hint mono">
                {modal.kind === "rename" ? modal.entry.path : modal.parentDir}
              </p>
              <label className="field-label" htmlFor="entry-name-input">
                {modal.kind === "rename" ? "Новое имя" : "Имя"}
              </label>
              <input
                id="entry-name-input"
                ref={inputRef}
                type="text"
                className="text-input mono"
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
              {validationError && (
                <p className="field-error" role="alert">
                  {validationError}
                </p>
              )}
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="submit"
                className="btn-primary"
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

        {modal.kind === "delete" && (
          <>
            <div className="modal-header">
              <h2 className="modal-title modal-title--danger">
                Удалить выбранное?
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="modal-body">
              <p className="modal-text">
                Будет удалено:{" "}
                <strong>
                  {pluralizeRu(modal.entries.length, "объект", "объекта", "объектов")}
                </strong>
                . Это действие необратимо.
              </p>
              <ul className="confirm-item-list mono">
                {modal.entries.slice(0, 6).map((item) => (
                  <li key={item.path}>
                    {item.is_dir ? "📁 " : "📄 "}
                    {item.name}
                  </li>
                ))}
                {modal.entries.length > 6 && (
                  <li className="confirm-item-more">
                    …и ещё {modal.entries.length - 6}
                  </li>
                )}
              </ul>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={submitting}
                onClick={() => onDelete(modal.entries.map((e) => e.path))}
              >
                {submitting ? "Удаление..." : "Удалить"}
              </button>
            </div>
          </>
        )}

        {modal.kind === "overwrite" && (
          <>
            <div className="modal-header">
              <h2 className="modal-title modal-title--warn">
                Файл уже существует
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Закрыть"
                disabled={submitting}
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="modal-body">
              <p className="modal-text">
                В папке назначения уже есть совпадающие файлы или папки.
                Перезаписать их?
              </p>
              <p className="modal-path-hint mono">{modal.targetDir}</p>
              <p className="modal-error-detail">{modal.errorMessage}</p>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                Отмена
              </button>
              <button
                type="button"
                className="btn-warning"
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
      </div>
    </div>
  );
}
