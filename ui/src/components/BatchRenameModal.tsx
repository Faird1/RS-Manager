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

import "./BatchRenameModal.css";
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
