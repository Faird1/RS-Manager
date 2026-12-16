import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { diff_directories, diff_text_files } from "../api";
import type { DirDiffItem, DiffLine, TextDiffResult } from "../types";
import {
  formatApiError,
  formatBytes,
  getPathBasename,
  pluralizeRu,
} from "../utils/format";
import { CloseIcon, RefreshIcon } from "./Icons";

export interface DiffModalProps {
  open: boolean;
  mode: "files" | "dirs";
  leftPath: string;
  rightPath: string;
  onClose: () => void;
  onOpenFileDiff?: (leftFile: string, rightFile: string) => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type DirFilter = "all" | "modified" | "left_only" | "right_only" | "same";

const DIR_FILTER_CHIPS: { value: DirFilter; label: string }[] = [
  { value: "all", label: "Все" },
  { value: "modified", label: "Изменённые" },
  { value: "left_only", label: "Только слева" },
  { value: "right_only", label: "Только справа" },
  { value: "same", label: "Одинаковые" },
];

function joinDiffPath(baseDir: string, relativePath: string): string {
  const cleanRel = relativePath.replace(/^[\\/]+/, "");
  if (!cleanRel) return baseDir;

  if (baseDir.endsWith("!/")) {
    return `${baseDir}${cleanRel}`;
  }

  const isWin = /^[A-Za-z]:\\/.test(baseDir);
  const sep = isWin ? "\\" : "/";
  const trimmedBase =
    baseDir === "/" ? "" : baseDir.replace(/[\\/]+$/, "");
  const normalizedRel = isWin
    ? cleanRel.replace(/\//g, "\\")
    : cleanRel.replace(/\\/g, "/");

  return trimmedBase ? `${trimmedBase}${sep}${normalizedRel}` : `${sep}${normalizedRel}`;
}

type DisplayDiffRow =
  | { type: "line"; line: DiffLine; index: number }
  | { type: "gap"; skipped: number; key: string };

function filterChangedContext(lines: DiffLine[], context = 3): DisplayDiffRow[] {
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind !== "equal") {
      const start = Math.max(0, i - context);
      const end = Math.min(lines.length - 1, i + context);
      for (let j = start; j <= end; j += 1) {
        keep[j] = 1;
      }
    }
  }

  const rows: DisplayDiffRow[] = [];
  let skipCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) {
      if (skipCount > 0) {
        rows.push({ type: "gap", skipped: skipCount, key: `gap-${i}` });
        skipCount = 0;
      }
      rows.push({ type: "line", line: lines[i], index: i });
    } else {
      skipCount += 1;
    }
  }
  if (skipCount > 0) {
    rows.push({ type: "gap", skipped: skipCount, key: "gap-end" });
  }
  return rows;
}

export function DiffModal({
  open,
  mode,
  leftPath,
  rightPath,
  onClose,
  onOpenFileDiff,
  onNotify,
}: DiffModalProps) {
  const [inlineFilePair, setInlineFilePair] = useState<{
    left: string;
    right: string;
    relativePath: string;
  } | null>(null);

  const [textDiff, setTextDiff] = useState<TextDiffResult | null>(null);
  const [dirItems, setDirItems] = useState<DirDiffItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Text diff view options
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);

  // Directory diff filter options
  const [dirFilter, setDirFilter] = useState<DirFilter>("all");
  const [pathFilter, setPathFilter] = useState("");

  const reqSeqRef = useRef(0);

  const activeMode: "files" | "dirs" =
    mode === "dirs" && inlineFilePair ? "files" : mode;
  const activeLeft = inlineFilePair ? inlineFilePair.left : leftPath;
  const activeRight = inlineFilePair ? inlineFilePair.right : rightPath;

  // Reset inline drill-down when top-level props change
  useEffect(() => {
    setInlineFilePair(null);
    setDirFilter("all");
    setPathFilter("");
    setOnlyChanges(false);
  }, [open, mode, leftPath, rightPath]);

  const loadDiff = useCallback(async () => {
    if (!open || !activeLeft || !activeRight) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);

    try {
      if (activeMode === "files") {
        const res = await diff_text_files(activeLeft, activeRight);
        if (reqSeqRef.current !== seq) return;
        setTextDiff(res);
      } else {
        const res = await diff_directories(activeLeft, activeRight);
        if (reqSeqRef.current !== seq) return;
        setDirItems(res);
      }
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const msg = formatApiError(err);
      setError(msg);
      onNotify("error", msg);
    } finally {
      if (reqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [open, activeMode, activeLeft, activeRight, onNotify]);

  useEffect(() => {
    if (!open) return;
    void loadDiff();
  }, [open, loadDiff]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (inlineFilePair) {
          setInlineFilePair(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, inlineFilePair, onClose]);

  const dirCounts = useMemo(() => {
    const counts: Record<DirFilter, number> = {
      all: dirItems.length,
      modified: 0,
      left_only: 0,
      right_only: 0,
      same: 0,
    };
    for (const item of dirItems) {
      if (item.status === "modified") counts.modified += 1;
      else if (item.status === "left_only") counts.left_only += 1;
      else if (item.status === "right_only") counts.right_only += 1;
      else if (item.status === "same") counts.same += 1;
    }
    return counts;
  }, [dirItems]);

  const filteredDirItems = useMemo(() => {
    const needle = pathFilter.trim().toLowerCase();
    return dirItems.filter((item) => {
      if (dirFilter !== "all" && item.status !== dirFilter) {
        return false;
      }
      if (needle && !item.relative_path.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
  }, [dirItems, dirFilter, pathFilter]);

  const displayTextRows = useMemo<DisplayDiffRow[]>(() => {
    if (!textDiff) return [];
    if (onlyChanges && !textDiff.is_identical) {
      return filterChangedContext(textDiff.lines, 3);
    }
    return textDiff.lines.map((line, index) => ({
      type: "line",
      line,
      index,
    }));
  }, [textDiff, onlyChanges]);

  if (!open) return null;

  const handleDirItemClick = (item: DirDiffItem) => {
    if (item.is_dir || item.status !== "modified") return;
    const leftFile = joinDiffPath(leftPath, item.relative_path);
    const rightFile = joinDiffPath(rightPath, item.relative_path);
    if (onOpenFileDiff) {
      onOpenFileDiff(leftFile, rightFile);
    } else {
      setTextDiff(null);
      setInlineFilePair({
        left: leftFile,
        right: rightFile,
        relativePath: item.relative_path,
      });
    }
  };

  const renderStatusBadge = (status: DirDiffItem["status"]) => {
    switch (status) {
      case "modified":
        return <span style={styles.badgeModified}>Изменён</span>;
      case "left_only":
        return <span style={styles.badgeLeftOnly}>Только слева</span>;
      case "right_only":
        return <span style={styles.badgeRightOnly}>Только справа</span>;
      case "same":
        return <span style={styles.badgeSame}>Одинаковый</span>;
      default:
        return <span style={styles.badgeSame}>{status}</span>;
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        activeMode === "files" ? "Сравнение файлов" : "Сравнение папок"
      }
      style={styles.backdrop}
      onClick={onClose}
    >
      <div style={styles.dialog} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={styles.header}>
          <div style={styles.headerLeft}>
            {inlineFilePair && (
              <button
                type="button"
                onClick={() => setInlineFilePair(null)}
                style={styles.backBtn}
              >
                ← К папкам
              </button>
            )}
            <div style={styles.titleBlock}>
              <h2 style={styles.title}>
                {activeMode === "files"
                  ? `Сравнение файлов${inlineFilePair ? `: ${inlineFilePair.relativePath}` : ""}`
                  : "Сравнение каталогов"}
              </h2>
              <span className="mono" style={styles.subtitle}>
                {getPathBasename(activeLeft)} ↔ {getPathBasename(activeRight)}
              </span>
            </div>
          </div>

          <div style={styles.headerActions}>
            <button
              type="button"
              aria-label="Обновить сравнение"
              disabled={loading}
              onClick={() => void loadDiff()}
              style={styles.iconBtn}
            >
              <RefreshIcon size={16} className={loading ? "spin" : undefined} />
            </button>
            <button
              type="button"
              aria-label="Закрыть"
              onClick={onClose}
              style={styles.iconBtn}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </div>

        {/* Paths Comparison Strip */}
        <div style={styles.pathsStrip}>
          <div style={styles.pathPill}>
            <span style={styles.sideLabel}>Слева</span>
            <span className="mono" style={styles.pathValue}>
              {activeLeft}
            </span>
          </div>
          <div style={styles.pathPill}>
            <span style={styles.sideLabel}>Справа</span>
            <span className="mono" style={styles.pathValue}>
              {activeRight}
            </span>
          </div>
        </div>

        {/* Mode-Specific Toolbar */}
        {activeMode === "files" ? (
          <div style={styles.toolbar}>
            <div style={styles.badgesRow}>
              {textDiff ? (
                textDiff.is_identical ? (
                  <span style={styles.identicalBadge}>✓ Файлы идентичны</span>
                ) : (
                  <>
                    <span className="mono" style={styles.addBadge}>
                      +{textDiff.additions}
                    </span>
                    <span className="mono" style={styles.delBadge}>
                      −{textDiff.deletions}
                    </span>
                    <span style={styles.neutralBadge}>
                      Всего строк: {textDiff.lines.length}
                    </span>
                  </>
                )
              ) : (
                <span style={styles.neutralBadge}>
                  {loading ? "Вычисляем diff…" : "Нет данных"}
                </span>
              )}
            </div>

            <div style={styles.toolbarControls}>
              <button
                type="button"
                role="switch"
                aria-checked={onlyChanges}
                disabled={!textDiff || textDiff.is_identical}
                onClick={() => setOnlyChanges((v) => !v)}
                style={{
                  ...styles.chipBtn,
                  ...(onlyChanges ? styles.chipBtnActive : {}),
                  opacity: !textDiff || textDiff.is_identical ? 0.5 : 1,
                }}
              >
                Только изменения
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={wrapLines}
                onClick={() => setWrapLines((v) => !v)}
                style={{
                  ...styles.chipBtn,
                  ...(wrapLines ? styles.chipBtnActive : {}),
                }}
              >
                Перенос строк
              </button>
            </div>
          </div>
        ) : (
          <div style={styles.toolbar}>
            <div style={styles.badgesRow}>
              {DIR_FILTER_CHIPS.map((chip) => {
                const active = dirFilter === chip.value;
                return (
                  <button
                    key={chip.value}
                    type="button"
                    onClick={() => setDirFilter(chip.value)}
                    style={{
                      ...styles.chipBtn,
                      ...(active ? styles.chipBtnActive : {}),
                    }}
                  >
                    <span>{chip.label}</span>
                    <span className="mono" style={styles.chipCount}>
                      {dirCounts[chip.value]}
                    </span>
                  </button>
                );
              })}
            </div>

            <input
              type="text"
              value={pathFilter}
              onChange={(e) => setPathFilter(e.target.value)}
              placeholder="Фильтр по пути…"
              style={styles.filterInput}
            />
          </div>
        )}

        {/* Main Scrollable Content */}
        <div style={styles.body}>
          {loading ? (
            <div style={styles.centerBox}>
              {activeMode === "files"
                ? "Сравнение содержимого файлов…"
                : "Сравнение структуры каталогов…"}
            </div>
          ) : error ? (
            <div role="alert" style={styles.errorBanner}>
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void loadDiff()}
                style={styles.retryBtn}
              >
                Повторить
              </button>
            </div>
          ) : activeMode === "files" ? (
            textDiff ? (
              <div style={styles.diffViewport} className="mono">
                {displayTextRows.length === 0 ? (
                  <div style={styles.centerBox}>Файлы пусты.</div>
                ) : (
                  displayTextRows.map((row) => {
                    if (row.type === "gap") {
                      return (
                        <div key={row.key} style={styles.diffGapRow}>
                          ⋯ скрыто без изменений:{" "}
                          {pluralizeRu(row.skipped, "строка", "строки", "строк")}{" "}
                          ⋯
                        </div>
                      );
                    }

                    const { line, index } = row;
                    const isAdd = line.kind === "add";
                    const isDel = line.kind === "delete";
                    const prefix = isAdd ? "+" : isDel ? "-" : " ";

                    const rowStyle: CSSProperties = {
                      ...styles.diffLine,
                      ...(isAdd
                        ? styles.diffLineAdd
                        : isDel
                          ? styles.diffLineDel
                          : styles.diffLineEqual),
                    };

                    return (
                      <div key={index} style={rowStyle}>
                        <span style={styles.lineNum}>
                          {line.left_line ?? ""}
                        </span>
                        <span style={styles.lineNum}>
                          {line.right_line ?? ""}
                        </span>
                        <span
                          style={{
                            ...styles.lineSign,
                            color: isAdd
                              ? "#3fb950"
                              : isDel
                                ? "var(--md-sys-color-error)"
                                : "var(--md-sys-color-outline)",
                          }}
                        >
                          {prefix}
                        </span>
                        <span
                          style={{
                            ...styles.lineContent,
                            whiteSpace: wrapLines ? "pre-wrap" : "pre",
                            wordBreak: wrapLines ? "break-word" : "normal",
                          }}
                        >
                          {line.content}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            ) : null
          ) : filteredDirItems.length === 0 ? (
            <div style={styles.centerBox}>
              {dirItems.length === 0
                ? "Каталоги пусты."
                : "Нет элементов, соответствующих выбранному фильтру."}
            </div>
          ) : (
            <div style={styles.dirTableWrap}>
              <table style={styles.dirTable}>
                <thead>
                  <tr>
                    <th style={styles.th}>Относительный путь</th>
                    <th style={{ ...styles.th, width: "136px" }}>Статус</th>
                    <th style={{ ...styles.th, width: "96px", textAlign: "right" }}>
                      Слева
                    </th>
                    <th style={{ ...styles.th, width: "96px", textAlign: "right" }}>
                      Справа
                    </th>
                    <th style={{ ...styles.th, width: "100px", textAlign: "right" }}>
                      Действие
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredDirItems.map((item) => {
                    const canDiffFile =
                      !item.is_dir && item.status === "modified";
                    return (
                      <tr
                        key={item.relative_path}
                        onClick={() => handleDirItemClick(item)}
                        style={{
                          ...styles.dirTr,
                          cursor: canDiffFile ? "pointer" : "default",
                        }}
                      >
                        <td className="mono" style={styles.dirPathTd}>
                          <span style={styles.dirIcon}>
                            {item.is_dir ? "📁" : "📄"}
                          </span>
                          <span style={styles.dirPathText}>
                            {item.relative_path}
                          </span>
                        </td>
                        <td style={styles.td}>{renderStatusBadge(item.status)}</td>
                        <td
                          className="mono"
                          style={{
                            ...styles.td,
                            textAlign: "right",
                            color: "var(--md-sys-color-on-surface-variant)",
                          }}
                        >
                          {item.left_size !== null
                            ? item.is_dir
                              ? "Папка"
                              : formatBytes(item.left_size)
                            : "—"}
                        </td>
                        <td
                          className="mono"
                          style={{
                            ...styles.td,
                            textAlign: "right",
                            color: "var(--md-sys-color-on-surface-variant)",
                          }}
                        >
                          {item.right_size !== null
                            ? item.is_dir
                              ? "Папка"
                              : formatBytes(item.right_size)
                            : "—"}
                        </td>
                        <td style={{ ...styles.td, textAlign: "right" }}>
                          {canDiffFile ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDirItemClick(item);
                              }}
                              style={styles.compareRowBtn}
                            >
                              Diff →
                            </button>
                          ) : (
                            <span style={styles.mutedDash}>—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        <div style={styles.footer}>
          <span style={styles.footerHint}>
            {activeMode === "dirs"
              ? "Нажмите на изменённый файл, чтобы открыть текстовый Diff"
              : inlineFilePair
                ? "Нажмите Esc или «К папкам», чтобы вернуться к дереву каталогов"
                : "Сравнение строк: зелёный — добавлено, красный — удалено"}
          </span>
          <button type="button" onClick={onClose} style={styles.outlinedBtn}>
            Закрыть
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
    padding: "12px",
    background: "color-mix(in srgb, var(--md-sys-color-scrim) 70%, transparent)",
    backdropFilter: "blur(6px)",
  },
  dialog: {
    width: "100%",
    maxWidth: "1040px",
    height: "92dvh",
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
    padding: "14px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  headerLeft: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minWidth: 0,
    flex: "1 1 0",
  },
  backBtn: {
    height: "34px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
    fontSize: "12px",
    fontWeight: 700,
    cursor: "pointer",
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
    fontSize: "16px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  subtitle: {
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface-variant)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  headerActions: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexShrink: 0,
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
  },
  pathsStrip: {
    flexShrink: 0,
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
    gap: "8px",
    padding: "10px 20px",
    background: "var(--md-sys-color-surface-container-low)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  pathPill: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: 0,
    padding: "6px 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    background: "var(--md-sys-color-surface-container-lowest)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  sideLabel: {
    flexShrink: 0,
    fontSize: "11px",
    fontWeight: 700,
    color: "var(--md-sys-color-primary)",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  },
  pathValue: {
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface-variant)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  toolbar: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "10px",
    padding: "10px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  badgesRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  toolbarControls: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  identicalBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "4px 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "color-mix(in srgb, #2ea043 18%, var(--md-sys-color-surface-container-lowest))",
    border: "1px solid #2ea043",
    color: "#3fb950",
    fontSize: "12px",
    fontWeight: 700,
  },
  addBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "color-mix(in srgb, #2ea043 20%, var(--md-sys-color-surface-container-lowest))",
    border: "1px solid #2ea043",
    color: "#3fb950",
    fontSize: "12px",
    fontWeight: 700,
  },
  delBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    color: "var(--md-sys-color-on-error-container)",
    fontSize: "12px",
    fontWeight: 700,
  },
  neutralBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
  },
  chipBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    height: "32px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  chipBtnActive: {
    background: "var(--md-sys-color-primary-container)",
    borderColor: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-primary-container)",
  },
  chipCount: {
    fontSize: "11px",
    opacity: 0.85,
  },
  filterInput: {
    width: "220px",
    maxWidth: "100%",
    height: "32px",
    padding: "0 11px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "12.5px",
    outline: "none",
  },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    background: "var(--md-sys-color-surface-container-lowest)",
  },
  centerBox: {
    flex: "1 1 0",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "32px 16px",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "13.5px",
    textAlign: "center",
  },
  errorBanner: {
    margin: "16px 20px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "12px 14px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    fontSize: "13px",
  },
  retryBtn: {
    padding: "6px 14px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-on-error-container)",
    background: "transparent",
    color: "var(--md-sys-color-on-error-container)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  diffViewport: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
    fontSize: "12.5px",
    lineHeight: 1.55,
  },
  diffGapRow: {
    padding: "5px 14px",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface-variant)",
    borderTop: "1px solid var(--md-sys-color-outline-variant)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
    fontSize: "11.5px",
    textAlign: "center",
  },
  diffLine: {
    display: "flex",
    alignItems: "stretch",
    minWidth: "100%",
    borderLeft: "3px solid transparent",
  },
  diffLineEqual: {
    background: "transparent",
    color: "var(--md-sys-color-on-surface)",
  },
  diffLineAdd: {
    background:
      "color-mix(in srgb, #2ea043 16%, var(--md-sys-color-surface-container-lowest))",
    borderLeftColor: "#2ea043",
    color: "var(--md-sys-color-on-surface)",
  },
  diffLineDel: {
    background:
      "color-mix(in srgb, var(--md-sys-color-error) 16%, var(--md-sys-color-surface-container-lowest))",
    borderLeftColor: "var(--md-sys-color-error)",
    color: "var(--md-sys-color-on-surface)",
  },
  lineNum: {
    flexShrink: 0,
    width: "48px",
    padding: "1px 8px 1px 6px",
    textAlign: "right",
    color: "var(--md-sys-color-on-surface-variant)",
    opacity: 0.72,
    userSelect: "none",
    borderRight: "1px solid var(--md-sys-color-outline-variant)",
  },
  lineSign: {
    flexShrink: 0,
    width: "22px",
    textAlign: "center",
    fontWeight: 700,
    userSelect: "none",
  },
  lineContent: {
    flex: "1 1 0",
    padding: "1px 12px 1px 4px",
  },
  dirTableWrap: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
  },
  dirTable: {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "12.5px",
  },
  th: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    padding: "9px 14px",
    textAlign: "left",
    fontSize: "11.5px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface-variant)",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  dirTr: {
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  dirPathTd: {
    padding: "8px 14px",
    display: "flex",
    alignItems: "center",
    gap: "8px",
    color: "var(--md-sys-color-on-surface)",
  },
  dirIcon: {
    flexShrink: 0,
    fontSize: "14px",
  },
  dirPathText: {
    wordBreak: "break-all",
  },
  td: {
    padding: "8px 14px",
    verticalAlign: "middle",
  },
  badgeModified: {
    display: "inline-block",
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-tertiary-container)",
    color: "var(--md-sys-color-on-tertiary-container)",
    fontSize: "11px",
    fontWeight: 700,
  },
  badgeLeftOnly: {
    display: "inline-block",
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "11px",
    fontWeight: 700,
  },
  badgeRightOnly: {
    display: "inline-block",
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
    fontSize: "11px",
    fontWeight: 700,
  },
  badgeSame: {
    display: "inline-block",
    padding: "2px 9px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "11px",
    fontWeight: 600,
  },
  compareRowBtn: {
    height: "28px",
    padding: "0 11px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "11.5px",
    fontWeight: 700,
    cursor: "pointer",
  },
  mutedDash: {
    color: "var(--md-sys-color-on-surface-variant)",
    opacity: 0.6,
  },
  footer: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "12px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderTop: "1px solid var(--md-sys-color-outline-variant)",
  },
  footerHint: {
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  outlinedBtn: {
    height: "38px",
    padding: "0 20px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline)",
    background: "transparent",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
};

export default DiffModal;
