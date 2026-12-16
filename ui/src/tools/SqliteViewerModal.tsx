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

import "./SqliteViewerModal.css";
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


export default SqliteViewerModal;
