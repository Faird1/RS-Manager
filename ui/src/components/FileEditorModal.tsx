import { useEffect, useMemo, useState } from "react";
import type { TextDocument } from "../types";
import { describeBinaryType, formatBytes } from "../utils/format";
import { CloseIcon } from "./Icons";

interface FileEditorModalProps {
  open: boolean;
  loading: boolean;
  loadError: string | null;
  document: TextDocument | null;
  saving: boolean;
  onClose: () => void;
  onSave: (path: string, content: string) => Promise<void>;
}

export function FileEditorModal({
  open,
  loading,
  loadError,
  document,
  saving,
  onClose,
  onSave,
}: FileEditorModalProps) {
  const [draftContent, setDraftContent] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmTruncatedSave, setConfirmTruncatedSave] = useState(false);
  const [copiedHex, setCopiedHex] = useState(false);

  useEffect(() => {
    setDraftContent(document?.content ?? "");
    setConfirmDiscard(false);
    setConfirmTruncatedSave(false);
    setCopiedHex(false);
  }, [document]);

  const isDirty = useMemo(() => {
    if (!document || document.is_binary) return false;
    return draftContent !== document.content;
  }, [document, draftContent]);

  const lineCount = useMemo(() => {
    if (!draftContent) return 1;
    return draftContent.split("\n").length;
  }, [draftContent]);

  const requestClose = () => {
    if (saving) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  const triggerSave = async () => {
    if (!document || document.is_binary || saving) return;
    if (document.truncated && !confirmTruncatedSave) {
      setConfirmTruncatedSave(true);
      return;
    }
    setConfirmTruncatedSave(false);
    await onSave(document.path, draftContent);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmDiscard) {
          setConfirmDiscard(false);
        } else if (confirmTruncatedSave) {
          setConfirmTruncatedSave(false);
        } else {
          requestClose();
        }
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "s" &&
        document &&
        !document.is_binary
      ) {
        e.preventDefault();
        void triggerSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!open) return null;

  const handleCopyHex = async () => {
    if (!document?.hex_preview) return;
    try {
      await navigator.clipboard.writeText(document.hex_preview);
      setCopiedHex(true);
      window.setTimeout(() => setCopiedHex(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  return (
    <div
      className="modal-backdrop editor-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={document ? document.name : "Просмотр файла"}
      onClick={requestClose}
    >
      <div className="editor-modal" onClick={(e) => e.stopPropagation()}>
        <header className="editor-header">
          <div className="editor-title-block">
            <div className="editor-title-line">
              <h2 className="editor-title">
                {document ? document.name : "Открытие файла..."}
              </h2>
              {document && (
                <span
                  className={`editor-badge ${
                    document.is_binary
                      ? "editor-badge--binary"
                      : isDirty
                        ? "editor-badge--dirty"
                        : "editor-badge--clean"
                  }`}
                >
                  {document.is_binary
                    ? "Бинарный"
                    : isDirty
                      ? "Изменён"
                      : "Текст"}
                </span>
              )}
            </div>
            {document && (
              <div className="editor-meta-line mono">
                <span className="editor-path" title={document.path}>
                  {document.path}
                </span>
                <span className="editor-size">
                  {formatBytes(document.size)} ({document.size.toLocaleString("ru-RU")} Б)
                </span>
              </div>
            )}
          </div>

          <div className="editor-header-actions">
            {document && !document.is_binary && (
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={saving || !isDirty}
                onClick={() => void triggerSave()}
              >
                {saving ? "Сохранение..." : "Сохранить"}
              </button>
            )}
            <button
              type="button"
              className="modal-close-btn"
              aria-label="Закрыть редактор"
              disabled={saving}
              onClick={requestClose}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </header>

        {document?.truncated && (
          <div className="editor-warning-banner" role="alert">
            {document.is_binary
              ? "Файл бинарный и превышает 256 байт — показан шестнадцатеричный предпросмотр первых 256 байт."
              : "Файл превышает лимит предпросмотра и был обрезан. Показана только начальная часть файла."}
          </div>
        )}

        {confirmDiscard && (
          <div className="editor-confirm-banner" role="alert">
            <span>Есть несохранённые изменения. Закрыть без сохранения?</span>
            <div className="editor-confirm-btns">
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => setConfirmDiscard(false)}
              >
                Продолжить правку
              </button>
              <button
                type="button"
                className="btn-danger btn-xs"
                onClick={onClose}
              >
                Закрыть без сохранения
              </button>
            </div>
          </div>
        )}

        {confirmTruncatedSave && (
          <div className="editor-confirm-banner" role="alert">
            <span>
              Файл был обрезан при чтении. Сохранение перезапишет весь файл
              только видимым текстом. Продолжить?
            </span>
            <div className="editor-confirm-btns">
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => setConfirmTruncatedSave(false)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="btn-warning btn-xs"
                onClick={() => void triggerSave()}
              >
                Перезаписать файл
              </button>
            </div>
          </div>
        )}

        <div className="editor-body">
          {loading && <div className="editor-state-box">Чтение файла...</div>}

          {!loading && loadError && (
            <div className="editor-state-box editor-state-box--error">
              <p>{loadError}</p>
              <button type="button" className="btn-secondary" onClick={onClose}>
                Закрыть
              </button>
            </div>
          )}

          {!loading && !loadError && document && !document.is_binary && (
            <>
              <textarea
                className="code-textarea mono"
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                disabled={saving}
                aria-label="Содержимое текстового файла"
              />
              <div className="editor-statusbar mono">
                <span>Строк: {lineCount}</span>
                <span>Символов: {draftContent.length}</span>
                <span>
                  {isDirty ? "● Есть несохранённые изменения" : "✓ Без изменений"}
                </span>
              </div>
            </>
          )}

          {!loading && !loadError && document && document.is_binary && (
            <div className="binary-view">
              <div className="binary-summary-card">
                <div className="binary-summary-row">
                  <span className="binary-label">Тип</span>
                  <span className="binary-value">
                    {describeBinaryType(document.name)}
                  </span>
                </div>
                <div className="binary-summary-row">
                  <span className="binary-label">Размер</span>
                  <span className="binary-value mono">
                    {formatBytes(document.size)} ({document.size.toLocaleString("ru-RU")} Б)
                  </span>
                </div>
                <div className="binary-summary-row">
                  <span className="binary-label">Режим</span>
                  <span className="binary-value">Только чтение (Hex-дамп)</span>
                </div>
              </div>

              <div className="hex-section">
                <div className="hex-header">
                  <span className="hex-title mono">HEX ПРЕДПРОСМОТР</span>
                  {document.hex_preview && (
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      onClick={() => void handleCopyHex()}
                    >
                      {copiedHex ? "Скопировано" : "Копировать hex"}
                    </button>
                  )}
                </div>
                <pre className="hex-dump mono">
                  {document.hex_preview || "Пустой файл (0 байт)"}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
