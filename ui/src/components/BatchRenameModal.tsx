import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Regex,
  Replace,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { batch_rename_apply, batch_rename_preview } from "../api";
import type {
  BatchRenamePreviewItem,
  BatchRenameRule,
  FileEntry,
} from "../types";
import { formatApiError, formatOpStats, pluralizeRu } from "../utils/format";

export interface BatchRenameModalProps {
  open: boolean;
  entries: FileEntry[];
  onClose: () => void;
  onApplied: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type CaseTransformOption = null | "lower" | "upper" | "title";

const TEMPLATE_TOKENS: { token: string; hint: string }[] = [
  { token: "{name}", hint: "Имя" },
  { token: "{ext}", hint: "Расшир." },
  { token: "{num:03}", hint: "001…" },
  { token: "{date}", hint: "Дата" },
];

const CASE_OPTIONS: { value: CaseTransformOption; label: string }[] = [
  { value: null, label: "Без изм." },
  { value: "lower", label: "нижний" },
  { value: "upper", label: "ВЕРХНИЙ" },
  { value: "title", label: "Заглавные" },
];

const STYLE_ID = "rs-batch-rename-modal-md3";

const MODAL_CSS = `
.br-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
}
.br-dialog {
  width: 100%;
  max-width: 840px;
  max-height: 90dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}
.br-topbar {
  flex-shrink: 0;
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: calc(6px + env(safe-area-inset-top)) 12px 6px 8px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.br-topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 0;
}
.br-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}
.br-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.br-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.br-title-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  flex-shrink: 0;
}
.br-title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.br-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.br-subtitle {
  font-size: 12px;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface-variant);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.br-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
  transition: opacity 140ms ease, filter 140ms ease;
}
.br-primary-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}
.br-primary-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.br-body {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px calc(16px + env(safe-area-inset-bottom));
  overflow-y: auto;
  overflow-x: hidden;
}
.br-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.br-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.br-field-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.br-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.br-input {
  width: 100%;
  min-width: 0;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  outline: none;
  transition: border-color 140ms ease;
}
.br-input:focus {
  border-color: var(--md-sys-color-primary);
}
.br-input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}
.br-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.br-assist-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.br-assist-chip:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  border-color: var(--md-sys-color-outline);
}
.br-assist-token {
  font-family: var(--font-mono);
  font-weight: 600;
  color: var(--md-sys-color-primary);
}
.br-assist-hint {
  color: var(--md-sys-color-on-surface-variant);
}
.br-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.br-toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.br-toggle-chip.is-active {
  background: var(--md-sys-color-secondary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-secondary-container);
}
.br-bottom-controls {
  display: grid;
  grid-template-columns: 116px minmax(0, 1fr);
  gap: 10px;
  align-items: end;
}
.br-segmented {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 3px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.br-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 34px;
  padding: 0 6px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.br-seg-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.br-preview-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.br-preview-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.br-preview-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.br-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.br-pill--info {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.br-pill--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.br-pill--muted {
  color: var(--md-sys-color-on-surface-variant);
  padding: 2px 4px;
}
.br-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  padding: 4px 8px;
  border-radius: var(--md-sys-shape-corner-full);
}
.br-text-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}
.br-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
  line-height: 1.4;
}
.br-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.br-preview-list {
  flex: 1 1 200px;
  min-height: 140px;
  overflow-y: auto;
  overflow-x: hidden;
  border-radius: var(--md-sys-shape-corner-lg);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
}
.br-preview-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) 20px minmax(0, 1fr) 92px;
  gap: 8px;
  align-items: center;
  padding: 8px 12px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.br-preview-row {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) 20px minmax(0, 1fr) 92px;
  gap: 8px;
  align-items: center;
  padding: 9px 12px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  font-size: 12.5px;
}
.br-preview-row:last-child {
  border-bottom: none;
}
.br-preview-row.is-changed {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 22%, transparent);
}
.br-preview-row.is-conflict {
  background: color-mix(in srgb, var(--md-sys-color-error-container) 48%, transparent);
}
.br-col-idx {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  text-align: right;
}
.br-col-old {
  font-family: var(--font-mono);
  color: var(--md-sys-color-on-surface-variant);
  overflow-wrap: anywhere;
  min-width: 0;
}
.br-col-arrow {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--md-sys-color-outline);
}
.br-col-arrow.is-changed {
  color: var(--md-sys-color-primary);
}
.br-col-arrow.is-conflict {
  color: var(--md-sys-color-error);
}
.br-col-new {
  font-family: var(--font-mono);
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
  min-width: 0;
}
.br-col-new.is-changed {
  font-weight: 600;
  color: var(--md-sys-color-primary);
}
.br-col-new.is-conflict {
  font-weight: 600;
  color: var(--md-sys-color-error);
}
.br-col-status {
  display: flex;
  justify-content: flex-end;
}
.br-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.br-status-badge--conflict {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}
.br-status-badge--changed {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.br-status-badge--same {
  color: var(--md-sys-color-on-surface-variant);
}
.br-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
}

@media (max-width: 639px) {
  .br-backdrop {
    padding: 0;
  }
  .br-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background: var(--md-sys-color-surface);
  }
  .br-title-badge {
    display: none;
  }
  .br-body {
    padding: 12px 12px calc(16px + env(safe-area-inset-bottom));
    gap: 10px;
  }
  .br-card {
    padding: 12px;
    gap: 10px;
  }
  .br-two-col {
    grid-template-columns: minmax(0, 1fr);
  }
  .br-bottom-controls {
    grid-template-columns: minmax(0, 1fr);
  }
  .br-segmented {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .br-preview-head {
    display: none;
  }
  .br-preview-row {
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      "idx status"
      "old old"
      "arrow new";
    gap: 4px 6px;
    padding: 10px 12px;
  }
  .br-col-idx {
    grid-area: idx;
    text-align: left;
  }
  .br-col-status {
    grid-area: status;
  }
  .br-col-old {
    grid-area: old;
    font-size: 12px;
  }
  .br-col-arrow {
    grid-area: arrow;
    justify-content: flex-start;
  }
  .br-col-new {
    grid-area: new;
    font-size: 12.5px;
  }
}
`;

function ensureModalStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = MODAL_CSS;
  document.head.appendChild(style);
}

export function BatchRenameModal({
  open,
  entries,
  onClose,
  onApplied,
  onNotify,
}: BatchRenameModalProps) {
  const [template, setTemplate] = useState("");
  const [pattern, setPattern] = useState("");
  const [replacement, setReplacement] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [startIndex, setStartIndex] = useState(1);
  const [caseTransform, setCaseTransform] =
    useState<CaseTransformOption>(null);

  const [previewItems, setPreviewItems] = useState<BatchRenamePreviewItem[]>(
    [],
  );
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const templateInputRef = useRef<HTMLInputElement | null>(null);
  const requestSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    ensureModalStyles();
  }, []);

  const paths = useMemo(() => entries.map((entry) => entry.path), [entries]);

  const rule: BatchRenameRule = useMemo(
    () => ({
      pattern,
      replacement,
      use_regex: useRegex,
      template: template.trim() ? template : null,
      start_index:
        Number.isFinite(startIndex) && startIndex >= 0
          ? Math.floor(startIndex)
          : 0,
      case_transform: caseTransform,
    }),
    [pattern, replacement, useRegex, template, startIndex, caseTransform],
  );

  // Reset form when modal opens
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTemplate("");
      setPattern("");
      setReplacement("");
      setUseRegex(false);
      setStartIndex(1);
      setCaseTransform(null);
      setPreviewError(null);
      setPreviewItems(
        entries.map((entry) => ({
          original_path: entry.path,
          original_name: entry.name,
          new_name: entry.name,
          conflict: false,
        })),
      );
    }
    wasOpenRef.current = open;
  }, [open, entries]);

  // Escape to close
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !applying) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, applying, onClose]);

  // Live preview request (debounced)
  useEffect(() => {
    if (!open || paths.length === 0) {
      return;
    }

    const seq = ++requestSeqRef.current;
    const timer = window.setTimeout(async () => {
      setLoadingPreview(true);
      setPreviewError(null);
      try {
        const items = await batch_rename_preview(paths, rule);
        if (requestSeqRef.current === seq) {
          setPreviewItems(items);
        }
      } catch (err) {
        if (requestSeqRef.current === seq) {
          setPreviewError(formatApiError(err));
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setLoadingPreview(false);
        }
      }
    }, 180);

    return () => window.clearTimeout(timer);
  }, [open, paths, rule]);

  const conflictCount = useMemo(
    () => previewItems.filter((item) => item.conflict).length,
    [previewItems],
  );

  const changedCount = useMemo(
    () =>
      previewItems.filter((item) => item.original_name !== item.new_name)
        .length,
    [previewItems],
  );

  if (!open) return null;

  const insertToken = (token: string) => {
    const input = templateInputRef.current;
    if (!input) {
      setTemplate((prev) => `${prev}${token}`);
      return;
    }
    const start = input.selectionStart ?? template.length;
    const end = input.selectionEnd ?? template.length;
    const next = `${template.slice(0, start)}${token}${template.slice(end)}`;
    setTemplate(next);
    window.requestAnimationFrame(() => {
      input.focus();
      const caret = start + token.length;
      input.setSelectionRange(caret, caret);
    });
  };

  const handleReset = () => {
    setTemplate("");
    setPattern("");
    setReplacement("");
    setUseRegex(false);
    setStartIndex(1);
    setCaseTransform(null);
    setPreviewError(null);
  };

  const handleApply = async () => {
    if (
      applying ||
      loadingPreview ||
      previewError ||
      conflictCount > 0 ||
      changedCount === 0 ||
      paths.length === 0
    ) {
      return;
    }

    setApplying(true);
    try {
      const stats = await batch_rename_apply(paths, rule);
      onNotify("success", formatOpStats("Переименовано", stats));
      onApplied();
      onClose();
    } catch (err) {
      const msg = formatApiError(err);
      setPreviewError(msg);
      onNotify("error", msg);
    } finally {
      setApplying(false);
    }
  };

  const canApply =
    !applying &&
    !loadingPreview &&
    !previewError &&
    conflictCount === 0 &&
    changedCount > 0 &&
    paths.length > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Пакетное переименование"
      className="br-backdrop"
      onClick={() => {
        if (!applying) onClose();
      }}
    >
      <div className="br-dialog" onClick={(e) => e.stopPropagation()}>
        {/* 48px MD3 Full-Screen Dialog Top App Bar */}
        <header className="br-topbar">
          <div className="br-topbar-left">
            <button
              type="button"
              aria-label="Закрыть"
              disabled={applying}
              onClick={onClose}
              className="br-icon-btn"
            >
              <X size={20} strokeWidth={2} />
            </button>
            <span className="br-title-badge" aria-hidden="true">
              <Replace size={17} strokeWidth={2} />
            </span>
            <div className="br-title-block">
              <h2 className="br-title">Переименование</h2>
              <span className="br-subtitle">
                Выбрано: {pluralizeRu(entries.length, "объект", "объекта", "объектов")}
              </span>
            </div>
          </div>

          <button
            type="button"
            disabled={!canApply}
            onClick={() => void handleApply()}
            className="br-primary-btn"
          >
            <Check size={15} strokeWidth={2.25} />
            <span>
              {applying
                ? "Применяем…"
                : `Применить${changedCount > 0 ? ` (${changedCount})` : ""}`}
            </span>
          </button>
        </header>

        {/* Scrollable Body */}
        <div className="br-body">
          <section className="br-card">
            {/* Template */}
            <div className="br-field">
              <div className="br-field-header">
                <label htmlFor="batch-rename-template" className="br-label">
                  <Sparkles size={14} strokeWidth={2} />
                  <span>Шаблон имени</span>
                </label>
                {template && (
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => setTemplate("")}
                    className="br-text-btn"
                  >
                    Очистить
                  </button>
                )}
              </div>
              <input
                id="batch-rename-template"
                ref={templateInputRef}
                type="text"
                value={template}
                disabled={applying}
                placeholder="photo_{num:03}_{date}.{ext}"
                onChange={(e) => setTemplate(e.target.value)}
                className="br-input"
              />
              <div className="br-chips-row">
                {TEMPLATE_TOKENS.map((item) => (
                  <button
                    key={item.token}
                    type="button"
                    disabled={applying}
                    title={item.hint}
                    onClick={() => insertToken(item.token)}
                    className="br-assist-chip"
                  >
                    <span className="br-assist-token">{item.token}</span>
                    <span className="br-assist-hint">{item.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Find & Replace */}
            <div className="br-two-col">
              <div className="br-field">
                <div className="br-field-header">
                  <label htmlFor="batch-rename-pattern" className="br-label">
                    <Replace size={14} strokeWidth={2} />
                    <span>Поиск</span>
                  </label>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useRegex}
                    disabled={applying}
                    onClick={() => setUseRegex((v) => !v)}
                    className={`br-toggle-chip ${useRegex ? "is-active" : ""}`}
                  >
                    <Regex size={13} strokeWidth={2} />
                    <span>Regex</span>
                  </button>
                </div>
                <input
                  id="batch-rename-pattern"
                  type="text"
                  value={pattern}
                  disabled={applying}
                  placeholder={useRegex ? "Например: (\\d+)" : "Текст для замены"}
                  onChange={(e) => setPattern(e.target.value)}
                  className="br-input"
                />
              </div>

              <div className="br-field">
                <label htmlFor="batch-rename-replacement" className="br-label">
                  Замена
                </label>
                <input
                  id="batch-rename-replacement"
                  type="text"
                  value={replacement}
                  disabled={applying}
                  placeholder={useRegex ? "Например: img_$1" : "На что заменить"}
                  onChange={(e) => setReplacement(e.target.value)}
                  className="br-input"
                />
              </div>
            </div>

            {/* Start Index + Case Transform */}
            <div className="br-bottom-controls">
              <div className="br-field">
                <label htmlFor="batch-rename-start" className="br-label">
                  Нач. номер
                </label>
                <input
                  id="batch-rename-start"
                  type="number"
                  min={0}
                  step={1}
                  value={startIndex}
                  disabled={applying}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    setStartIndex(Number.isNaN(parsed) ? 0 : Math.max(0, parsed));
                  }}
                  className="br-input"
                />
              </div>

              <div className="br-field">
                <span className="br-label">Регистр</span>
                <div
                  className="br-segmented"
                  role="radiogroup"
                  aria-label="Регистр"
                >
                  {CASE_OPTIONS.map((opt) => {
                    const selected = caseTransform === opt.value;
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={applying}
                        onClick={() => setCaseTransform(opt.value)}
                        className={`br-seg-btn ${selected ? "is-active" : ""}`}
                      >
                        {selected && <Check size={13} strokeWidth={2.4} />}
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* Preview Status Strip */}
          <div className="br-preview-bar">
            <div className="br-preview-stats">
              <span className="br-preview-title">Предпросмотр</span>
              <span className="br-pill br-pill--info">
                Изменится: {changedCount} из {previewItems.length}
              </span>
              {conflictCount > 0 && (
                <span className="br-pill br-pill--error">
                  <AlertTriangle size={12} strokeWidth={2.2} />
                  <span>Конфликтов: {conflictCount}</span>
                </span>
              )}
              {loadingPreview && (
                <span className="br-pill br-pill--muted">Обновление…</span>
              )}
            </div>

            <button
              type="button"
              disabled={applying}
              onClick={handleReset}
              className="br-text-btn"
            >
              <RotateCcw size={13} strokeWidth={2} />
              <span>Сбросить</span>
            </button>
          </div>

          {previewError && (
            <div role="alert" className="br-alert">
              <AlertTriangle size={16} strokeWidth={2} className="br-alert-icon" />
              <span>
                <strong>Ошибка предпросмотра:</strong> {previewError}
              </span>
            </div>
          )}

          {conflictCount > 0 && !previewError && (
            <div role="alert" className="br-alert">
              <AlertTriangle size={16} strokeWidth={2} className="br-alert-icon" />
              <span>
                Обнаружены конфликты имён ({conflictCount}). Измените шаблон или
                правило замены, чтобы избежать совпадений.
              </span>
            </div>
          )}

          {/* Responsive Preview List */}
          <div className="br-preview-list">
            {entries.length === 0 ? (
              <div className="br-empty">
                Нет выбранных файлов для переименования.
              </div>
            ) : (
              <>
                <div className="br-preview-head" aria-hidden="true">
                  <span style={{ textAlign: "right" }}>#</span>
                  <span>Было</span>
                  <span />
                  <span>Станет</span>
                  <span style={{ textAlign: "right" }}>Статус</span>
                </div>

                {previewItems.map((item, idx) => {
                  const changed = item.original_name !== item.new_name;
                  const stateClass = item.conflict
                    ? "is-conflict"
                    : changed
                      ? "is-changed"
                      : "";

                  return (
                    <div
                      key={item.original_path}
                      className={`br-preview-row ${stateClass}`}
                    >
                      <span className="br-col-idx">#{startIndex + idx}</span>
                      <span className="br-col-old">{item.original_name}</span>
                      <span
                        className={`br-col-arrow ${stateClass}`}
                        aria-hidden="true"
                      >
                        <ChevronRight size={15} strokeWidth={2.2} />
                      </span>
                      <span className={`br-col-new ${stateClass}`}>
                        {item.new_name || "(пустое имя)"}
                      </span>
                      <span className="br-col-status">
                        {item.conflict ? (
                          <span className="br-status-badge br-status-badge--conflict">
                            <AlertTriangle size={11} strokeWidth={2.4} />
                            <span>Конфликт</span>
                          </span>
                        ) : changed ? (
                          <span className="br-status-badge br-status-badge--changed">
                            <Check size={11} strokeWidth={2.4} />
                            <span>Изменится</span>
                          </span>
                        ) : (
                          <span className="br-status-badge br-status-badge--same">
                            Без изм.
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default BatchRenameModal;
