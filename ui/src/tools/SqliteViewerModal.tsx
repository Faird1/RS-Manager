import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Binary,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  RefreshCw,
  Table2,
  X,
} from "lucide-react";
import { inspect_sqlite_db, query_sqlite_table } from "../api";
import type { SqliteDbOverview, SqliteTablePage } from "../types";
import { formatApiError, getPathBasename, pluralizeRu } from "../utils/format";

export interface SqliteViewerModalProps {
  path: string;
  onClose: () => void;
  onSwitchToHex?: (path: string) => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const PAGE_LIMIT = 50;

export function SqliteViewerModal({
  path,
  onClose,
  onSwitchToHex,
  onNotify,
}: SqliteViewerModalProps) {
  const [overview, setOverview] = useState<SqliteDbOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [selectedTableName, setSelectedTableName] = useState<string | null>(
    null,
  );
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<SqliteTablePage | null>(null);
  const [loadingPage, setLoadingPage] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const [sqlExpanded, setSqlExpanded] = useState(false);
  const [copiedSql, setCopiedSql] = useState(false);
  const [selectedCell, setSelectedCell] = useState<{
    column: string;
    rowIndex: number;
    value: string | null;
  } | null>(null);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    setSelectedCell(null);
    try {
      const db = await inspect_sqlite_db(path);
      setOverview(db);
      setSelectedTableName((prev) => {
        if (prev && db.tables.some((t) => t.name === prev)) {
          return prev;
        }
        return db.tables[0]?.name ?? null;
      });
      setOffset(0);
    } catch (err) {
      const msg = formatApiError(err);
      setOverviewError(msg);
      onNotify("error", `Ошибка открытия SQLite: ${msg}`);
    } finally {
      setLoadingOverview(false);
    }
  }, [path, onNotify]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!selectedTableName) {
      setPage(null);
      setPageError(null);
      return;
    }

    let cancelled = false;
    setLoadingPage(true);
    setPageError(null);
    setSelectedCell(null);

    query_sqlite_table(path, selectedTableName, offset, PAGE_LIMIT)
      .then((result) => {
        if (cancelled) return;
        setPage(result);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = formatApiError(err);
        setPageError(msg);
        onNotify("error", `Ошибка чтения таблицы ${selectedTableName}: ${msg}`);
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPage(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [path, selectedTableName, offset, onNotify]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const selectedTableSummary = useMemo(
    () =>
      overview?.tables.find((t) => t.name === selectedTableName) ?? null,
    [overview, selectedTableName],
  );

  const totalRows = page?.total_rows ?? selectedTableSummary?.row_count ?? 0;
  const currentPageNum = Math.floor(offset / PAGE_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_LIMIT));
  const rangeStart = totalRows === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(totalRows, offset + (page?.rows.length ?? 0));

  const canPrev = offset > 0 && !loadingPage;
  const canNext = offset + PAGE_LIMIT < totalRows && !loadingPage;

  const handleSelectTable = (tableName: string) => {
    if (tableName === selectedTableName) return;
    setSelectedTableName(tableName);
    setOffset(0);
    setSelectedCell(null);
  };

  const handleCopySql = async () => {
    if (!selectedTableSummary?.sql) return;
    try {
      await navigator.clipboard.writeText(selectedTableSummary.sql);
      setCopiedSql(true);
      onNotify("success", "SQL-схема скопирована в буфер обмена");
      window.setTimeout(() => setCopiedSql(false), 1800);
    } catch {
      onNotify("error", "Не удалось скопировать SQL в буфер обмена");
    }
  };

  const handleCopyCell = async () => {
    if (!selectedCell) return;
    try {
      await navigator.clipboard.writeText(
        selectedCell.value === null ? "NULL" : selectedCell.value,
      );
      onNotify("success", "Значение ячейки скопировано");
    } catch {
      onNotify("error", "Не удалось скопировать значение");
    }
  };

  return (
    <div
      className="md3-sql-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр базы данных SQLite"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>{SQLITE_VIEWER_STYLES}</style>

      <div className="md3-sql-shell">
        {/* MD3 Top App Bar */}
        <header className="md3-sql-header">
          <div className="md3-sql-header-start">
            <div className="md3-sql-avatar" aria-hidden="true">
              <Database size={20} strokeWidth={2} />
            </div>
            <div className="md3-sql-title-wrap">
              <div className="md3-sql-title-row">
                <h2 className="md3-sql-title" title={path}>
                  {getPathBasename(path)}
                </h2>
                <span className="md3-sql-badge">SQLite</span>
                {overview && (
                  <span className="md3-sql-meta-pill md3-sql-mono">
                    {pluralizeRu(
                      overview.tables.length,
                      "таблица",
                      "таблицы",
                      "таблиц",
                    )}{" "}
                    · {overview.page_size} Б
                  </span>
                )}
              </div>
              <div className="md3-sql-subtitle md3-sql-mono" title={path}>
                {path}
              </div>
            </div>
          </div>

          <div className="md3-sql-header-actions">
            {onSwitchToHex && (
              <button
                type="button"
                className="md3-sql-tonal-btn md3-sql-mono"
                onClick={() => onSwitchToHex(path)}
                title="Открыть в HEX-редакторе"
              >
                <Binary size={16} strokeWidth={2} />
                <span className="md3-sql-hide-xs">HEX</span>
              </button>
            )}
            <button
              type="button"
              className="md3-sql-icon-btn"
              onClick={() => void loadOverview()}
              disabled={loadingOverview}
              title="Обновить"
              aria-label="Обновить"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loadingOverview ? "md3-sql-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="md3-sql-icon-btn"
              onClick={onClose}
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Table Pills Strip */}
        {overview && overview.tables.length > 0 && (
          <div className="md3-sql-tables-strip">
            {overview.tables.map((tbl) => {
              const active = tbl.name === selectedTableName;
              return (
                <button
                  key={tbl.name}
                  type="button"
                  onClick={() => handleSelectTable(tbl.name)}
                  className={`md3-sql-table-pill ${active ? "is-active" : ""}`}
                >
                  <Table2 size={14} strokeWidth={2} aria-hidden="true" />
                  <span className="md3-sql-mono">{tbl.name}</span>
                  <span className="md3-sql-table-count md3-sql-mono">
                    {tbl.row_count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Collapsible CREATE TABLE SQL Viewer */}
        {selectedTableSummary && (
          <div className="md3-sql-schema-bar">
            <div className="md3-sql-schema-head">
              <button
                type="button"
                onClick={() => setSqlExpanded((v) => !v)}
                className="md3-sql-schema-toggle"
              >
                {sqlExpanded ? (
                  <ChevronDown size={16} strokeWidth={2.2} />
                ) : (
                  <ChevronRight size={16} strokeWidth={2.2} />
                )}
                <span>Схема SQL</span>
                <span className="md3-sql-schema-meta md3-sql-mono">
                  ·{" "}
                  {pluralizeRu(
                    selectedTableSummary.columns.length,
                    "столбец",
                    "столбца",
                    "столбцов",
                  )}{" "}
                  · p#{selectedTableSummary.root_page}
                </span>
              </button>

              {sqlExpanded && selectedTableSummary.sql && (
                <button
                  type="button"
                  onClick={() => void handleCopySql()}
                  className="md3-sql-copy-btn"
                >
                  {copiedSql ? (
                    <Check size={14} strokeWidth={2.2} />
                  ) : (
                    <Copy size={14} strokeWidth={2} />
                  )}
                  <span>{copiedSql ? "Скопировано" : "Копировать"}</span>
                </button>
              )}
            </div>

            {sqlExpanded && (
              <pre className="md3-sql-schema-pre md3-sql-mono">
                {selectedTableSummary.sql || "— SQL-определение отсутствует —"}
              </pre>
            )}
          </div>
        )}

        {/* Body / Data Table */}
        <div className="md3-sql-table-wrap">
          {loadingOverview ? (
            <div className="md3-sql-state">Анализ базы данных SQLite…</div>
          ) : overviewError ? (
            <div className="md3-sql-state">
              <div className="md3-sql-error-box">{overviewError}</div>
            </div>
          ) : overview && overview.tables.length === 0 ? (
            <div className="md3-sql-state">
              В этой базе данных нет пользовательских таблиц.
            </div>
          ) : pageError ? (
            <div className="md3-sql-state">
              <div className="md3-sql-error-box">{pageError}</div>
            </div>
          ) : loadingPage && !page ? (
            <div className="md3-sql-state">Загрузка строк таблицы…</div>
          ) : page ? (
            <table
              className={`md3-sql-table ${loadingPage ? "is-loading" : ""}`}
            >
              <thead>
                <tr>
                  <th className="md3-sql-th md3-sql-th--idx md3-sql-mono">#</th>
                  {page.columns.map((col) => (
                    <th key={col} className="md3-sql-th md3-sql-mono">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {page.rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={page.columns.length + 1}
                      className="md3-sql-empty-row"
                    >
                      Таблица пуста (0 строк)
                    </td>
                  </tr>
                ) : (
                  page.rows.map((row, rIdx) => {
                    const globalRowNumber = offset + rIdx + 1;
                    return (
                      <tr
                        key={globalRowNumber}
                        className={`md3-sql-tr ${rIdx % 2 === 1 ? "is-alt" : ""}`}
                      >
                        <td className="md3-sql-td md3-sql-td--idx md3-sql-mono">
                          {globalRowNumber}
                        </td>
                        {page.columns.map((col, cIdx) => {
                          const cellVal = row[cIdx] ?? null;
                          const isSelected =
                            selectedCell?.rowIndex === globalRowNumber &&
                            selectedCell?.column === col;
                          return (
                            <td
                              key={`${globalRowNumber}-${col}`}
                              className={`md3-sql-td md3-sql-mono ${
                                isSelected ? "is-selected" : ""
                              }`}
                              onClick={() =>
                                setSelectedCell({
                                  column: col,
                                  rowIndex: globalRowNumber,
                                  value: cellVal,
                                })
                              }
                              title={cellVal ?? "NULL"}
                            >
                              {cellVal === null ? (
                                <span className="md3-sql-null">NULL</span>
                              ) : (
                                cellVal
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          ) : null}
        </div>

        {/* Selected Cell Inspector Strip */}
        {selectedCell && (
          <div className="md3-sql-inspector">
            <div className="md3-sql-inspector-content">
              <div className="md3-sql-inspector-head md3-sql-mono">
                Строка #{selectedCell.rowIndex} · {selectedCell.column}
              </div>
              <div className="md3-sql-inspector-val md3-sql-mono">
                {selectedCell.value === null ? "NULL" : selectedCell.value}
              </div>
            </div>
            <div className="md3-sql-inspector-actions">
              <button
                type="button"
                className="md3-sql-icon-btn md3-sql-icon-btn--sm"
                onClick={() => void handleCopyCell()}
                title="Копировать значение"
                aria-label="Копировать значение"
              >
                <Copy size={16} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="md3-sql-icon-btn md3-sql-icon-btn--sm"
                onClick={() => setSelectedCell(null)}
                title="Скрыть инспектор"
                aria-label="Скрыть"
              >
                <X size={16} strokeWidth={2} />
              </button>
            </div>
          </div>
        )}

        {/* Pagination Footer */}
        <footer className="md3-sql-footer">
          <div className="md3-sql-footer-info md3-sql-mono">
            {selectedTableName ? (
              <>
                {rangeStart}–{rangeEnd} из {totalRows} · Стр. {currentPageNum}/
                {totalPages}
              </>
            ) : (
              "Нет выбранной таблицы"
            )}
          </div>

          <div className="md3-sql-pagination">
            <button
              type="button"
              disabled={!canPrev}
              onClick={() =>
                setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))
              }
              className="md3-sql-page-btn md3-sql-page-btn--tonal"
            >
              <ChevronLeft size={16} strokeWidth={2} />
              <span>Назад</span>
            </button>
            <button
              type="button"
              disabled={!canNext}
              onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
              className="md3-sql-page-btn md3-sql-page-btn--primary"
            >
              <span>Вперёд</span>
              <ChevronRight size={16} strokeWidth={2} />
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

const SQLITE_VIEWER_STYLES = `
.md3-sql-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
  font-family: var(--font-sans);
}

.md3-sql-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-sql-shell {
  width: min(1120px, 100%);
  max-width: 100%;
  height: min(88dvh, 840px);
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}

.md3-sql-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 58px;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-sql-header-start {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-sql-avatar {
  width: 38px;
  height: 38px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-sql-title-wrap {
  min-width: 0;
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md3-sql-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.md3-sql-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.md3-sql-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-sql-meta-pill {
  flex-shrink: 0;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-subtitle {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-sql-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.md3-sql-tonal-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.md3-sql-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
}

.md3-sql-icon-btn--sm {
  min-width: 38px;
  min-height: 38px;
}

.md3-sql-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-sql-icon-btn:disabled {
  opacity: 0.45;
  cursor: wait;
}

.md3-sql-spin {
  animation: md3-sql-rot 0.9s linear infinite;
}

@keyframes md3-sql-rot {
  to {
    transform: rotate(360deg);
  }
}

.md3-sql-tables-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  overflow-x: auto;
  flex-shrink: 0;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-sql-table-pill {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.md3-sql-table-pill.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: var(--md-sys-color-primary);
  font-weight: 700;
}

.md3-sql-table-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-table-pill.is-active .md3-sql-table-count {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-sql-schema-bar {
  flex-shrink: 0;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  padding: 6px 14px;
}

.md3-sql-schema-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.md3-sql-schema-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 34px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  padding: 0;
}

.md3-sql-schema-meta {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  font-weight: 400;
}

.md3-sql-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 0 11px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.md3-sql-schema-pre {
  margin: 6px 0 4px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 150px;
  overflow: auto;
}

.md3-sql-table-wrap {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  background: var(--md-sys-color-surface-container-lowest);
  position: relative;
}

.md3-sql-state {
  padding: 36px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13.5px;
}

.md3-sql-error-box {
  padding: 12px 16px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  max-width: 520px;
  font-size: 13px;
}

.md3-sql-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  transition: opacity 0.15s ease;
}

.md3-sql-table.is-loading {
  opacity: 0.6;
}

.md3-sql-th {
  position: sticky;
  top: 0;
  z-index: 2;
  text-align: left;
  padding: 9px 12px;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  border-right: 1px solid var(--md-sys-color-outline-variant);
  white-space: nowrap;
  font-weight: 700;
}

.md3-sql-th--idx {
  text-align: right;
  width: 44px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-tr.is-alt {
  background: var(--md-sys-color-surface-container-low);
}

.md3-sql-td {
  padding: 8px 12px;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  border-right: 1px solid var(--md-sys-color-outline-variant);
  cursor: pointer;
  color: var(--md-sys-color-on-surface);
}

.md3-sql-td--idx {
  text-align: right;
  padding: 8px 10px;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  user-select: none;
  cursor: default;
}

.md3-sql-td.is-selected {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-sql-null {
  font-style: italic;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--md-sys-shape-corner-xs);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-empty-row {
  padding: 36px 16px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-inspector {
  flex-shrink: 0;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.md3-sql-inspector-content {
  min-width: 0;
  flex: 1 1 0;
}

.md3-sql-inspector-head {
  font-size: 11px;
  font-weight: 700;
  color: var(--md-sys-color-primary);
}

.md3-sql-inspector-val {
  margin-top: 3px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface);
  max-height: 72px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.md3-sql-inspector-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.md3-sql-footer {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  flex-wrap: wrap;
}

.md3-sql-footer-info {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-sql-pagination {
  display: flex;
  align-items: center;
  gap: 8px;
}

.md3-sql-page-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid transparent;
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.md3-sql-page-btn--tonal {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-sql-page-btn--primary {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-sql-page-btn:disabled {
  background: transparent;
  border-color: var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 680px) {
  .md3-sql-overlay {
    padding: 0;
  }

  .md3-sql-shell {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }

  .md3-sql-icon-btn {
    min-width: 48px;
    min-height: 48px;
  }

  .md3-sql-tonal-btn {
    min-width: 44px;
    min-height: 44px;
    padding: 0 12px;
  }

  .md3-sql-table-pill {
    min-height: 40px;
  }

  .md3-sql-page-btn {
    min-height: 44px;
  }

  .md3-sql-meta-pill {
    display: none;
  }
}

@media (max-width: 440px) {
  .md3-sql-hide-xs {
    display: none;
  }
}
`;

export default SqliteViewerModal;
