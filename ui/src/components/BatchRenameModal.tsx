import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { batch_rename_apply, batch_rename_preview } from "../api";
import type {
  BatchRenamePreviewItem,
  BatchRenameRule,
  FileEntry,
} from "../types";
import { formatApiError, formatOpStats, pluralizeRu } from "../utils/format";
import { CloseIcon, RenameIcon } from "./Icons";

export interface BatchRenameModalProps {
  open: boolean;
  entries: FileEntry[];
  onClose: () => void;
  onApplied: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type CaseTransformOption = null | "lower" | "upper" | "title";

const TEMPLATE_TOKENS: { token: string; hint: string }[] = [
  { token: "{name}", hint: "Имя без расширения" },
  { token: "{ext}", hint: "Расширение" },
  { token: "{num:03}", hint: "Счётчик (001, 002…)" },
  { token: "{date}", hint: "Дата (ГГГГММДД)" },
];

const CASE_OPTIONS: { value: CaseTransformOption; label: string }[] = [
  { value: null, label: "Без изменений" },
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
      start_index: Number.isFinite(startIndex) && startIndex >= 0 ? Math.floor(startIndex) : 0,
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
      style={styles.backdrop}
      onClick={() => {
        if (!applying) onClose();
      }}
    >
      <div style={styles.dialog} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={styles.header}>
          <div style={styles.titleRow}>
            <span style={styles.titleIcon}>
              <RenameIcon size={20} />
            </span>
            <div style={styles.titleBlock}>
              <h2 style={styles.title}>Пакетное переименование</h2>
              <span style={styles.subtitle}>
                Выбрано: {pluralizeRu(entries.length, "объект", "объекта", "объектов")}
              </span>
            </div>
          </div>
          <button
            type="button"
            aria-label="Закрыть"
            disabled={applying}
            onClick={onClose}
            style={styles.iconBtn}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        {/* Body */}
        <div style={styles.body}>
          {/* Controls Section */}
          <div style={styles.controlsCard}>
            {/* Template */}
            <div style={styles.fieldGroup}>
              <div style={styles.fieldLabelRow}>
                <label htmlFor="batch-rename-template" style={styles.label}>
                  Шаблон имени
                </label>
                {template && (
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => setTemplate("")}
                    style={styles.textBtn}
                  >
                    Очистить шаблон
                  </button>
                )}
              </div>
              <input
                id="batch-rename-template"
                ref={templateInputRef}
                type="text"
                className="mono"
                value={template}
                disabled={applying}
                placeholder="Например: photo_{num:03}_{date}.{ext} (оставьте пустым для исходного имени)"
                onChange={(e) => setTemplate(e.target.value)}
                style={styles.input}
              />
              <div style={styles.chipsRow}>
                {TEMPLATE_TOKENS.map((item) => (
                  <button
                    key={item.token}
                    type="button"
                    disabled={applying}
                    title={item.hint}
                    onClick={() => insertToken(item.token)}
                    style={styles.assistChip}
                  >
                    <span className="mono" style={styles.assistChipToken}>
                      {item.token}
                    </span>
                    <span style={styles.assistChipHint}>{item.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Find & Replace + Regex */}
            <div style={styles.twoColGrid}>
              <div style={styles.fieldGroup}>
                <div style={styles.fieldLabelRow}>
                  <label htmlFor="batch-rename-pattern" style={styles.label}>
                    Поиск
                  </label>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useRegex}
                    disabled={applying}
                    onClick={() => setUseRegex((v) => !v)}
                    style={{
                      ...styles.toggleChip,
                      ...(useRegex ? styles.toggleChipActive : {}),
                    }}
                  >
                    <span className="mono">.*</span>
                    <span>Regex</span>
                  </button>
                </div>
                <input
                  id="batch-rename-pattern"
                  type="text"
                  className="mono"
                  value={pattern}
                  disabled={applying}
                  placeholder={useRegex ? "Регулярное выражение, напр. (\\d+)" : "Текст для замены"}
                  onChange={(e) => setPattern(e.target.value)}
                  style={styles.input}
                />
              </div>

              <div style={styles.fieldGroup}>
                <label htmlFor="batch-rename-replacement" style={styles.label}>
                  Замена
                </label>
                <input
                  id="batch-rename-replacement"
                  type="text"
                  className="mono"
                  value={replacement}
                  disabled={applying}
                  placeholder={useRegex ? "Например: img_$1" : "На что заменить"}
                  onChange={(e) => setReplacement(e.target.value)}
                  style={styles.input}
                />
              </div>
            </div>

            {/* Start Index + Case Transform */}
            <div style={styles.bottomControlsRow}>
              <div style={styles.startIndexWrap}>
                <label htmlFor="batch-rename-start" style={styles.label}>
                  Начальный номер
                </label>
                <input
                  id="batch-rename-start"
                  type="number"
                  min={0}
                  step={1}
                  className="mono"
                  value={startIndex}
                  disabled={applying}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    setStartIndex(Number.isNaN(parsed) ? 0 : Math.max(0, parsed));
                  }}
                  style={styles.numberInput}
                />
              </div>

              <div style={styles.caseGroup}>
                <span style={styles.label}>Регистр</span>
                <div style={styles.segmentedRow} role="radiogroup" aria-label="Регистр">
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
                        style={{
                          ...styles.segmentedBtn,
                          ...(selected ? styles.segmentedBtnActive : {}),
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Preview Status Strip */}
          <div style={styles.previewToolbar}>
            <div style={styles.previewStats}>
              <span style={styles.previewHeading}>Предпросмотр «Было → Станет»</span>
              <span style={styles.pillInfo}>
                Изменится: {changedCount} из {previewItems.length}
              </span>
              {conflictCount > 0 && (
                <span style={styles.pillError}>
                  Конфликтов: {conflictCount}
                </span>
              )}
              {loadingPreview && (
                <span style={styles.pillMuted}>Обновление…</span>
              )}
            </div>
            <button
              type="button"
              disabled={applying}
              onClick={handleReset}
              style={styles.textBtn}
            >
              Сбросить правила
            </button>
          </div>

          {previewError && (
            <div role="alert" style={styles.errorBanner}>
              <strong>Ошибка предпросмотра:</strong> {previewError}
            </div>
          )}

          {conflictCount > 0 && !previewError && (
            <div role="alert" style={styles.errorBanner}>
              Обнаружены конфликты имён ({conflictCount}). Измените шаблон или
              правило замены, чтобы избежать совпадений или недопустимых имён.
            </div>
          )}

          {/* Preview Table */}
          <div style={styles.tableContainer}>
            {entries.length === 0 ? (
              <div style={styles.emptyState}>Нет выбранных файлов для переименования.</div>
            ) : (
              <table style={styles.table}>
                <thead>
                  <tr>
                    <th style={{ ...styles.th, width: "44px", textAlign: "right" }}>#</th>
                    <th style={styles.th}>Было</th>
                    <th style={{ ...styles.th, width: "28px", textAlign: "center" }}>→</th>
                    <th style={styles.th}>Станет</th>
                    <th style={{ ...styles.th, width: "110px", textAlign: "right" }}>Статус</th>
                  </tr>
                </thead>
                <tbody>
                  {previewItems.map((item, idx) => {
                    const changed = item.original_name !== item.new_name;
                    const rowBg = item.conflict
                      ? "color-mix(in srgb, var(--md-sys-color-error-container) 55%, transparent)"
                      : changed
                        ? "color-mix(in srgb, var(--md-sys-color-primary-container) 24%, transparent)"
                        : "transparent";

                    return (
                      <tr
                        key={item.original_path}
                        style={{
                          ...styles.tr,
                          background: rowBg,
                        }}
                      >
                        <td
                          className="mono"
                          style={{
                            ...styles.td,
                            textAlign: "right",
                            color: "var(--md-sys-color-on-surface-variant)",
                          }}
                        >
                          {startIndex + idx}
                        </td>
                        <td
                          className="mono"
                          style={{
                            ...styles.td,
                            color: "var(--md-sys-color-on-surface-variant)",
                            wordBreak: "break-all",
                          }}
                        >
                          {item.original_name}
                        </td>
                        <td
                          style={{
                            ...styles.td,
                            textAlign: "center",
                            color: item.conflict
                              ? "var(--md-sys-color-error)"
                              : changed
                                ? "var(--md-sys-color-primary)"
                                : "var(--md-sys-color-outline)",
                          }}
                        >
                          →
                        </td>
                        <td
                          className="mono"
                          style={{
                            ...styles.td,
                            fontWeight: changed || item.conflict ? 600 : 400,
                            color: item.conflict
                              ? "var(--md-sys-color-error)"
                              : changed
                                ? "var(--md-sys-color-primary)"
                                : "var(--md-sys-color-on-surface)",
                            wordBreak: "break-all",
                          }}
                        >
                          {item.new_name || "(пустое имя)"}
                        </td>
                        <td style={{ ...styles.td, textAlign: "right" }}>
                          {item.conflict ? (
                            <span style={styles.statusConflict}>Конфликт</span>
                          ) : changed ? (
                            <span style={styles.statusChanged}>Изменится</span>
                          ) : (
                            <span style={styles.statusSame}>Без изм.</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Footer */}
        <div style={styles.footer}>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={styles.outlinedBtn}
          >
            Отмена
          </button>
          <button
            type="button"
            disabled={!canApply}
            onClick={handleApply}
            style={{
              ...styles.filledBtn,
              opacity: canApply ? 1 : 0.45,
              cursor: canApply ? "pointer" : "not-allowed",
            }}
          >
            {applying
              ? "Переименование…"
              : `Применить${changedCount > 0 ? ` (${changedCount})` : ""}`}
          </button>
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 70,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "14px",
    background: "color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent)",
    backdropFilter: "blur(6px)",
  },
  dialog: {
    width: "100%",
    maxWidth: "860px",
    maxHeight: "90dvh",
    display: "flex",
    flexDirection: "column",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    borderRadius: "var(--md-sys-shape-corner-xl)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    boxShadow: "var(--md-sys-elevation-3)",
    overflow: "hidden",
  },
  header: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "16px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  titleRow: {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    minWidth: 0,
  },
  titleIcon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "38px",
    height: "38px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    flexShrink: 0,
  },
  titleBlock: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: "17px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
  },
  subtitle: {
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "36px",
    height: "36px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    cursor: "pointer",
    flexShrink: 0,
  },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    padding: "16px 20px",
    overflowY: "auto",
  },
  controlsCard: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    padding: "14px",
    borderRadius: "var(--md-sys-shape-corner-lg)",
    background: "var(--md-sys-color-surface-container)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  fieldGroup: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    minWidth: 0,
  },
  fieldLabelRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  label: {
    fontSize: "12px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface-variant)",
  },
  input: {
    width: "100%",
    height: "40px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    outline: "none",
  },
  numberInput: {
    width: "110px",
    height: "38px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    outline: "none",
  },
  chipsRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
  },
  assistChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    padding: "4px 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "11.5px",
    cursor: "pointer",
  },
  assistChipToken: {
    color: "var(--md-sys-color-primary)",
    fontWeight: 700,
  },
  assistChipHint: {
    color: "var(--md-sys-color-on-surface-variant)",
  },
  twoColGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
    gap: "12px",
  },
  toggleChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "11.5px",
    fontWeight: 600,
    cursor: "pointer",
  },
  toggleChipActive: {
    background: "var(--md-sys-color-secondary-container)",
    borderColor: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
  bottomControlsRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: "14px",
  },
  startIndexWrap: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  caseGroup: {
    flex: "1 1 280px",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  segmentedRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: "4px",
    padding: "3px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-surface-container-lowest)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  segmentedBtn: {
    flex: "1 1 auto",
    height: "32px",
    padding: "0 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "none",
    background: "transparent",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  segmentedBtnActive: {
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
  previewToolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  previewStats: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
  },
  previewHeading: {
    fontSize: "13px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
  },
  pillInfo: {
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
    fontSize: "11.5px",
    fontWeight: 600,
  },
  pillError: {
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    fontSize: "11.5px",
    fontWeight: 700,
  },
  pillMuted: {
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  textBtn: {
    border: "none",
    background: "transparent",
    color: "var(--md-sys-color-primary)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
    padding: "2px 6px",
  },
  errorBanner: {
    padding: "10px 12px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    fontSize: "12.5px",
  },
  tableContainer: {
    flex: "1 1 200px",
    minHeight: "160px",
    maxHeight: "340px",
    overflow: "auto",
    borderRadius: "var(--md-sys-shape-corner-md)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "12.5px",
  },
  th: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    padding: "8px 10px",
    textAlign: "left",
    fontSize: "11.5px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface-variant)",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  tr: {
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  td: {
    padding: "7px 10px",
    verticalAlign: "middle",
  },
  statusConflict: {
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-error)",
    color: "var(--md-sys-color-on-error)",
    fontSize: "11px",
    fontWeight: 700,
  },
  statusChanged: {
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "11px",
    fontWeight: 600,
  },
  statusSame: {
    fontSize: "11px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  emptyState: {
    padding: "28px 16px",
    textAlign: "center",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "13px",
  },
  footer: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "10px",
    padding: "14px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderTop: "1px solid var(--md-sys-color-outline-variant)",
  },
  outlinedBtn: {
    height: "40px",
    padding: "0 18px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline)",
    background: "transparent",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  filledBtn: {
    height: "40px",
    padding: "0 22px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-primary)",
    fontSize: "13px",
    fontWeight: 700,
    cursor: "pointer",
  },
};

export default BatchRenameModal;
