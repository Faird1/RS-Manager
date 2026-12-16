import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  FileDiff,
  FileText,
  Folder,
  FolderGit2,
  RefreshCw,
  Search,
  SlidersHorizontal,
  WrapText,
  X,
} from "lucide-react";
import { diff_directories, diff_text_files } from "../api";
import type { DirDiffItem, DiffLine, TextDiffResult } from "../types";
import {
  formatApiError,
  formatBytes,
  getPathBasename,
  pluralizeRu,
} from "../utils/format";

import "./DiffModal.css";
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
  { value: "left_only", label: "Слева" },
  { value: "right_only", label: "Справа" },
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
  const trimmedBase = baseDir === "/" ? "" : baseDir.replace(/[\\/]+$/, "");
  const normalizedRel = isWin
    ? cleanRel.replace(/\//g, "\\")
    : cleanRel.replace(/\\/g, "/");

  return trimmedBase
    ? `${trimmedBase}${sep}${normalizedRel}`
    : `${sep}${normalizedRel}`;
}

type DisplayDiffRow =
  | { type: "line"; line: DiffLine; index: number }
  | { type: "gap"; skipped: number; key: string };

function filterChangedContext(
  lines: DiffLine[],
  context = 3,
): DisplayDiffRow[] {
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
        return (
          <span className="diff-status-badge diff-status-badge--modified">
            Изменён
          </span>
        );
      case "left_only":
        return (
          <span className="diff-status-badge diff-status-badge--left">
            Только слева
          </span>
        );
      case "right_only":
        return (
          <span className="diff-status-badge diff-status-badge--right">
            Только справа
          </span>
        );
      case "same":
        return (
          <span className="diff-status-badge diff-status-badge--same">
            Одинаковый
          </span>
        );
      default:
        return (
          <span className="diff-status-badge diff-status-badge--same">
            {status}
          </span>
        );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        activeMode === "files" ? "Сравнение файлов" : "Сравнение папок"
      }
      className="diff-backdrop"
      onClick={onClose}
    >
      <div className="diff-dialog" onClick={(e) => e.stopPropagation()}>
        {/* 48px MD3 Full-Screen Dialog Top App Bar */}
        <header className="diff-topbar">
          <div className="diff-topbar-left">
            {inlineFilePair ? (
              <button
                type="button"
                aria-label="Вернуться к каталогам"
                onClick={() => setInlineFilePair(null)}
                className="diff-icon-btn"
              >
                <ArrowLeft size={20} strokeWidth={2} />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Закрыть"
                onClick={onClose}
                className="diff-icon-btn"
              >
                <X size={20} strokeWidth={2} />
              </button>
            )}

            <span className="diff-title-badge" aria-hidden="true">
              {activeMode === "files" ? (
                <FileDiff size={17} strokeWidth={2} />
              ) : (
                <FolderGit2 size={17} strokeWidth={2} />
              )}
            </span>

            <div className="diff-title-block">
              <h2 className="diff-title">
                {activeMode === "files"
                  ? inlineFilePair
                    ? inlineFilePair.relativePath
                    : "Сравнение файлов"
                  : "Сравнение каталогов"}
              </h2>
              <span className="diff-subtitle">
                {getPathBasename(activeLeft)} · {getPathBasename(activeRight)}
              </span>
            </div>
          </div>

          <div className="diff-topbar-actions">
            <button
              type="button"
              aria-label="Обновить сравнение"
              disabled={loading}
              onClick={() => void loadDiff()}
              className="diff-icon-btn"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "diff-spin" : undefined}
              />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="diff-primary-btn"
            >
              Готово
            </button>
          </div>
        </header>

        {/* Paths Comparison Strip */}
        <div className="diff-paths-strip">
          <div className="diff-path-pill" title={activeLeft}>
            <span className="diff-side-tag">Слева</span>
            <span className="diff-path-val">{activeLeft}</span>
          </div>
          <div className="diff-path-pill" title={activeRight}>
            <span className="diff-side-tag">Справа</span>
            <span className="diff-path-val">{activeRight}</span>
          </div>
        </div>

        {/* Mode-Specific Toolbar */}
        {activeMode === "files" ? (
          <div className="diff-toolbar">
            <div className="diff-badges-row">
              {textDiff ? (
                textDiff.is_identical ? (
                  <span className="diff-stat-pill diff-stat-pill--success">
                    <Check size={13} strokeWidth={2.6} />
                    <span>Файлы идентичны</span>
                  </span>
                ) : (
                  <>
                    <span className="diff-stat-pill diff-stat-pill--mono diff-stat-pill--success">
                      +{textDiff.additions}
                    </span>
                    <span className="diff-stat-pill diff-stat-pill--mono diff-stat-pill--error">
                      −{textDiff.deletions}
                    </span>
                    <span className="diff-stat-pill diff-stat-pill--neutral">
                      Строк: {textDiff.lines.length}
                    </span>
                  </>
                )
              ) : (
                <span className="diff-stat-pill diff-stat-pill--neutral">
                  {loading ? "Вычисляем diff…" : "Нет данных"}
                </span>
              )}
            </div>

            <div className="diff-controls-row">
              <button
                type="button"
                role="switch"
                aria-checked={onlyChanges}
                disabled={!textDiff || textDiff.is_identical}
                onClick={() => setOnlyChanges((v) => !v)}
                className={`diff-chip-btn ${onlyChanges ? "is-active" : ""}`}
              >
                {onlyChanges ? (
                  <Check size={13} strokeWidth={2.5} />
                ) : (
                  <SlidersHorizontal size={13} strokeWidth={2} />
                )}
                <span>Изменения</span>
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={wrapLines}
                onClick={() => setWrapLines((v) => !v)}
                className={`diff-chip-btn ${wrapLines ? "is-active" : ""}`}
              >
                {wrapLines ? (
                  <Check size={13} strokeWidth={2.5} />
                ) : (
                  <WrapText size={13} strokeWidth={2} />
                )}
                <span>Перенос</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="diff-toolbar">
            <div className="diff-badges-row">
              {DIR_FILTER_CHIPS.map((chip) => {
                const active = dirFilter === chip.value;
                return (
                  <button
                    key={chip.value}
                    type="button"
                    onClick={() => setDirFilter(chip.value)}
                    className={`diff-chip-btn ${active ? "is-active" : ""}`}
                  >
                    {active && <Check size={12} strokeWidth={2.6} />}
                    <span>{chip.label}</span>
                    <span className="diff-chip-count">
                      {dirCounts[chip.value]}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="diff-filter-box">
              <Search
                size={14}
                strokeWidth={2}
                className="diff-filter-icon"
                aria-hidden="true"
              />
              <input
                type="text"
                value={pathFilter}
                onChange={(e) => setPathFilter(e.target.value)}
                placeholder="Фильтр по пути…"
                className="diff-filter-input"
              />
            </div>
          </div>
        )}

        {/* Main Scrollable Content */}
        <div className="diff-body">
          {loading ? (
            <div className="diff-center">
              {activeMode === "files"
                ? "Сравнение содержимого файлов…"
                : "Сравнение структуры каталогов…"}
            </div>
          ) : error ? (
            <div role="alert" className="diff-alert">
              <div className="diff-alert-main">
                <AlertTriangle
                  size={16}
                  strokeWidth={2}
                  style={{ flexShrink: 0, marginTop: 1 }}
                />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadDiff()}
                className="diff-retry-btn"
              >
                Повторить
              </button>
            </div>
          ) : activeMode === "files" ? (
            textDiff ? (
              <div className="diff-viewport">
                {displayTextRows.length === 0 ? (
                  <div className="diff-center">Файлы пусты.</div>
                ) : (
                  displayTextRows.map((row) => {
                    if (row.type === "gap") {
                      return (
                        <div key={row.key} className="diff-gap-row">
                          Скрыто без изменений:{" "}
                          {pluralizeRu(
                            row.skipped,
                            "строка",
                            "строки",
                            "строк",
                          )}
                        </div>
                      );
                    }

                    const { line, index } = row;
                    const isAdd = line.kind === "add";
                    const isDel = line.kind === "delete";
                    const prefix = isAdd ? "+" : isDel ? "-" : " ";
                    const lineClass = isAdd
                      ? "diff-line--add"
                      : isDel
                        ? "diff-line--del"
                        : "diff-line--equal";
                    const signClass = isAdd
                      ? "diff-sign--add"
                      : isDel
                        ? "diff-sign--del"
                        : "";

                    return (
                      <div key={index} className={`diff-line ${lineClass}`}>
                        <span className="diff-ln">
                          {line.left_line ?? ""}
                        </span>
                        <span className="diff-ln">
                          {line.right_line ?? ""}
                        </span>
                        <span className={`diff-sign ${signClass}`}>
                          {prefix}
                        </span>
                        <span
                          className="diff-code"
                          style={{
                            whiteSpace: wrapLines ? "pre-wrap" : "pre",
                            overflowWrap: wrapLines ? "anywhere" : "normal",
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
            <div className="diff-center">
              {dirItems.length === 0
                ? "Каталоги пусты."
                : "Нет элементов, соответствующих выбранному фильтру."}
            </div>
          ) : (
            <div className="diff-dir-list">
              <div className="diff-dir-head" aria-hidden="true">
                <span>Относительный путь</span>
                <span>Статус</span>
                <span style={{ textAlign: "right" }}>Слева</span>
                <span style={{ textAlign: "right" }}>Справа</span>
                <span style={{ textAlign: "right" }}>Действие</span>
              </div>

              {filteredDirItems.map((item) => {
                const canDiffFile = !item.is_dir && item.status === "modified";
                const leftSizeLabel =
                  item.left_size !== null
                    ? item.is_dir
                      ? "Папка"
                      : formatBytes(item.left_size)
                    : "—";
                const rightSizeLabel =
                  item.right_size !== null
                    ? item.is_dir
                      ? "Папка"
                      : formatBytes(item.right_size)
                    : "—";

                return (
                  <div
                    key={item.relative_path}
                    onClick={() => handleDirItemClick(item)}
                    className={`diff-dir-row ${canDiffFile ? "is-clickable" : ""}`}
                  >
                    <div className="diff-dir-path">
                      <span
                        className={`diff-dir-icon ${item.is_dir ? "diff-dir-icon--folder" : ""}`}
                        aria-hidden="true"
                      >
                        {item.is_dir ? (
                          <Folder size={16} strokeWidth={2} />
                        ) : (
                          <FileText size={16} strokeWidth={2} />
                        )}
                      </span>
                      <span className="diff-dir-pathtext">
                        {item.relative_path}
                      </span>
                    </div>

                    <div className="diff-dir-status">
                      {renderStatusBadge(item.status)}
                    </div>

                    <span className="diff-dir-size diff-dir-size--left">
                      {leftSizeLabel}
                    </span>

                    <span className="diff-dir-size diff-dir-size--right">
                      {rightSizeLabel}
                    </span>

                    <span className="diff-dir-sizes-mobile">
                      {item.status === "left_only"
                        ? leftSizeLabel
                        : item.status === "right_only"
                          ? rightSizeLabel
                          : item.status === "same"
                            ? leftSizeLabel
                            : `${leftSizeLabel} / ${rightSizeLabel}`}
                    </span>

                    <div className="diff-dir-action">
                      {canDiffFile ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDirItemClick(item);
                          }}
                          className="diff-open-btn"
                        >
                          <FileDiff size={13} strokeWidth={2.2} />
                          <span>Diff</span>
                          <ChevronRight size={13} strokeWidth={2.2} />
                        </button>
                      ) : (
                        <span className="diff-muted-dash">—</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default DiffModal;
