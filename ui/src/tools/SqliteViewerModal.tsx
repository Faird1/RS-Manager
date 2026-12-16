import { useCallback, useEffect, useMemo, useState } from "react";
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
      onNotify("success", "SQL-схема скопирована в буфер обмена");
    } catch {
      onNotify("error", "Не удалось скопировать SQL в буфер обмена");
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр базы данных SQLite"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        background: "color-mix(in srgb, var(--md-sys-color-scrim) 72%, transparent)",
      }}
    >
      <div
        style={{
          width: "min(1120px, 100%)",
          height: "min(88dvh, 840px)",
          display: "flex",
          flexDirection: "column",
          background: "var(--md-sys-color-surface-container-high)",
          color: "var(--md-sys-color-on-surface)",
          borderRadius: "var(--md-sys-shape-corner-xl)",
          border: "1px solid var(--md-sys-color-outline-variant)",
          boxShadow: "var(--md-sys-elevation-3)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "16px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderBottom: "1px solid var(--md-sys-color-outline-variant)",
            flexWrap: "wrap",
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 260px" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                  padding: "3px 9px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  background: "var(--md-sys-color-primary-container)",
                  color: "var(--md-sys-color-on-primary-container)",
                }}
              >
                SQLite
              </span>
              <h2
                style={{
                  margin: 0,
                  fontSize: "16px",
                  fontWeight: 700,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={path}
              >
                {getPathBasename(path)}
              </h2>
              {overview && (
                <span
                  className="mono"
                  style={{
                    fontSize: "11.5px",
                    padding: "2px 8px",
                    borderRadius: "var(--md-sys-shape-corner-sm)",
                    background: "var(--md-sys-color-surface-container-highest)",
                    color: "var(--md-sys-color-on-surface-variant)",
                  }}
                >
                  {pluralizeRu(overview.tables.length, "таблица", "таблицы", "таблиц")} • стр. {overview.page_size} Б
                </span>
              )}
            </div>
            <div
              className="mono"
              style={{
                marginTop: "4px",
                fontSize: "11.5px",
                color: "var(--md-sys-color-on-surface-variant)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={path}
            >
              {path}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {onSwitchToHex && (
              <button
                type="button"
                onClick={() => onSwitchToHex(path)}
                style={{
                  height: "36px",
                  padding: "0 14px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                  background: "var(--md-sys-color-secondary-container)",
                  color: "var(--md-sys-color-on-secondary-container)",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                HEX
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadOverview()}
              disabled={loadingOverview}
              style={{
                height: "36px",
                padding: "0 12px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "var(--md-sys-color-surface-container-highest)",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 500,
                cursor: loadingOverview ? "wait" : "pointer",
              }}
            >
              Обновить
            </button>
            <button
              type="button"
              onClick={onClose}
              style={{
                height: "36px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Закрыть
            </button>
          </div>
        </div>

        {/* Table Pills Strip */}
        {overview && overview.tables.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "10px 20px",
              overflowX: "auto",
              flexShrink: 0,
              background: "var(--md-sys-color-surface-container-low)",
              borderBottom: "1px solid var(--md-sys-color-outline-variant)",
            }}
          >
            {overview.tables.map((tbl) => {
              const active = tbl.name === selectedTableName;
              return (
                <button
                  key={tbl.name}
                  type="button"
                  onClick={() => handleSelectTable(tbl.name)}
                  style={{
                    flexShrink: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "7px",
                    height: "32px",
                    padding: "0 12px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: active
                      ? "1px solid var(--md-sys-color-primary)"
                      : "1px solid var(--md-sys-color-outline-variant)",
                    background: active
                      ? "var(--md-sys-color-primary-container)"
                      : "var(--md-sys-color-surface-container-high)",
                    color: active
                      ? "var(--md-sys-color-on-primary-container)"
                      : "var(--md-sys-color-on-surface)",
                    fontSize: "12.5px",
                    fontWeight: active ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  <span className="mono">{tbl.name}</span>
                  <span
                    className="mono"
                    style={{
                      fontSize: "11px",
                      padding: "1px 6px",
                      borderRadius: "var(--md-sys-shape-corner-full)",
                      background: active
                        ? "var(--md-sys-color-primary)"
                        : "var(--md-sys-color-surface-container-highest)",
                      color: active
                        ? "var(--md-sys-color-on-primary)"
                        : "var(--md-sys-color-on-surface-variant)",
                    }}
                  >
                    {tbl.row_count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Collapsible CREATE TABLE SQL Viewer */}
        {selectedTableSummary && (
          <div
            style={{
              flexShrink: 0,
              background: "var(--md-sys-color-surface-container)",
              borderBottom: "1px solid var(--md-sys-color-outline-variant)",
              padding: "8px 20px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                flexWrap: "wrap",
              }}
            >
              <button
                type="button"
                onClick={() => setSqlExpanded((v) => !v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  border: "none",
                  background: "transparent",
                  color: "var(--md-sys-color-primary)",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  padding: "4px 0",
                }}
              >
                <span>{sqlExpanded ? "▼" : "▶"}</span>
                <span>Схема SQL (CREATE TABLE)</span>
                <span
                  className="mono"
                  style={{
                    fontSize: "11.5px",
                    color: "var(--md-sys-color-on-surface-variant)",
                    fontWeight: 400,
                  }}
                >
                  • {pluralizeRu(selectedTableSummary.columns.length, "столбец", "столбца", "столбцов")} • root page #{selectedTableSummary.root_page}
                </span>
              </button>

              {sqlExpanded && selectedTableSummary.sql && (
                <button
                  type="button"
                  onClick={() => void handleCopySql()}
                  style={{
                    height: "28px",
                    padding: "0 10px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "1px solid var(--md-sys-color-outline-variant)",
                    background: "var(--md-sys-color-surface-container-highest)",
                    color: "var(--md-sys-color-on-surface)",
                    fontSize: "11.5px",
                    fontWeight: 500,
                    cursor: "pointer",
                  }}
                >
                  Копировать SQL
                </button>
              )}
            </div>

            {sqlExpanded && (
              <pre
                className="mono"
                style={{
                  margin: "8px 0 4px",
                  padding: "10px 12px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  background: "var(--md-sys-color-surface-container-lowest)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                  color: "var(--md-sys-color-on-surface)",
                  fontSize: "12px",
                  lineHeight: 1.5,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  maxHeight: "160px",
                  overflow: "auto",
                }}
              >
                {selectedTableSummary.sql || "— SQL-определение отсутствует —"}
              </pre>
            )}
          </div>
        )}

        {/* Body / Data Table */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            background: "var(--md-sys-color-surface-container-lowest)",
            position: "relative",
          }}
        >
          {loadingOverview ? (
            <div
              style={{
                padding: "48px 20px",
                textAlign: "center",
                color: "var(--md-sys-color-on-surface-variant)",
              }}
            >
              Анализ базы данных SQLite…
            </div>
          ) : overviewError ? (
            <div
              style={{
                padding: "36px 20px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "12px",
              }}
            >
              <div
                style={{
                  padding: "14px 18px",
                  borderRadius: "var(--md-sys-shape-corner-md)",
                  background: "var(--md-sys-color-error-container)",
                  color: "var(--md-sys-color-on-error-container)",
                  maxWidth: "560px",
                  fontSize: "13.5px",
                }}
              >
                {overviewError}
              </div>
            </div>
          ) : overview && overview.tables.length === 0 ? (
            <div
              style={{
                padding: "48px 20px",
                textAlign: "center",
                color: "var(--md-sys-color-on-surface-variant)",
              }}
            >
              В этой базе данных нет пользовательских таблиц.
            </div>
          ) : pageError ? (
            <div style={{ padding: "24px 20px" }}>
              <div
                style={{
                  padding: "12px 16px",
                  borderRadius: "var(--md-sys-shape-corner-md)",
                  background: "var(--md-sys-color-error-container)",
                  color: "var(--md-sys-color-on-error-container)",
                  fontSize: "13px",
                }}
              >
                {pageError}
              </div>
            </div>
          ) : loadingPage && !page ? (
            <div
              style={{
                padding: "48px 20px",
                textAlign: "center",
                color: "var(--md-sys-color-on-surface-variant)",
              }}
            >
              Загрузка строк таблицы…
            </div>
          ) : page ? (
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "12.5px",
                opacity: loadingPage ? 0.6 : 1,
                transition: "opacity 0.15s ease",
              }}
            >
              <thead>
                <tr>
                  <th
                    className="mono"
                    style={{
                      position: "sticky",
                      top: 0,
                      zIndex: 2,
                      textAlign: "right",
                      padding: "9px 10px",
                      background: "var(--md-sys-color-surface-container-high)",
                      color: "var(--md-sys-color-on-surface-variant)",
                      borderBottom: "1px solid var(--md-sys-color-outline-variant)",
                      borderRight: "1px solid var(--md-sys-color-outline-variant)",
                      width: "48px",
                      fontWeight: 600,
                    }}
                  >
                    #
                  </th>
                  {page.columns.map((col) => (
                    <th
                      key={col}
                      className="mono"
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 2,
                        textAlign: "left",
                        padding: "9px 12px",
                        background: "var(--md-sys-color-surface-container-high)",
                        color: "var(--md-sys-color-on-surface)",
                        borderBottom: "1px solid var(--md-sys-color-outline-variant)",
                        borderRight: "1px solid var(--md-sys-color-outline-variant)",
                        whiteSpace: "nowrap",
                        fontWeight: 700,
                      }}
                    >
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
                      style={{
                        padding: "36px 16px",
                        textAlign: "center",
                        color: "var(--md-sys-color-on-surface-variant)",
                      }}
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
                        style={{
                          background:
                            rIdx % 2 === 1
                              ? "var(--md-sys-color-surface-container-low)"
                              : "transparent",
                        }}
                      >
                        <td
                          className="mono"
                          style={{
                            textAlign: "right",
                            padding: "7px 10px",
                            color: "var(--md-sys-color-on-surface-variant)",
                            borderBottom:
                              "1px solid var(--md-sys-color-outline-variant)",
                            borderRight:
                              "1px solid var(--md-sys-color-outline-variant)",
                            fontSize: "11.5px",
                            userSelect: "none",
                          }}
                        >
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
                              className="mono"
                              onClick={() =>
                                setSelectedCell({
                                  column: col,
                                  rowIndex: globalRowNumber,
                                  value: cellVal,
                                })
                              }
                              title={cellVal ?? "NULL"}
                              style={{
                                padding: "7px 12px",
                                maxWidth: "280px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                borderBottom:
                                  "1px solid var(--md-sys-color-outline-variant)",
                                borderRight:
                                  "1px solid var(--md-sys-color-outline-variant)",
                                cursor: "pointer",
                                background: isSelected
                                  ? "var(--md-sys-color-primary-container)"
                                  : undefined,
                                color: isSelected
                                  ? "var(--md-sys-color-on-primary-container)"
                                  : "var(--md-sys-color-on-surface)",
                              }}
                            >
                              {cellVal === null ? (
                                <span
                                  style={{
                                    fontStyle: "italic",
                                    fontSize: "11px",
                                    padding: "1px 6px",
                                    borderRadius: "var(--md-sys-shape-corner-xs)",
                                    background:
                                      "var(--md-sys-color-surface-container-highest)",
                                    color:
                                      "var(--md-sys-color-on-surface-variant)",
                                  }}
                                >
                                  NULL
                                </span>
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
          <div
            style={{
              flexShrink: 0,
              padding: "8px 20px",
              background: "var(--md-sys-color-surface-container-low)",
              borderTop: "1px solid var(--md-sys-color-outline-variant)",
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                className="mono"
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "var(--md-sys-color-primary)",
                }}
              >
                Строка #{selectedCell.rowIndex} • {selectedCell.column}
              </div>
              <div
                className="mono"
                style={{
                  marginTop: "3px",
                  fontSize: "12px",
                  color: "var(--md-sys-color-on-surface)",
                  maxHeight: "72px",
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {selectedCell.value === null ? "NULL" : selectedCell.value}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedCell(null)}
              style={{
                height: "26px",
                padding: "0 10px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface-variant)",
                fontSize: "11.5px",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              Скрыть
            </button>
          </div>
        )}

        {/* Pagination Footer */}
        <div
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "12px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderTop: "1px solid var(--md-sys-color-outline-variant)",
            flexWrap: "wrap",
          }}
        >
          <div
            className="mono"
            style={{
              fontSize: "12px",
              color: "var(--md-sys-color-on-surface-variant)",
            }}
          >
            {selectedTableName ? (
              <>
                Строки {rangeStart}–{rangeEnd} из {totalRows} • Стр.{" "}
                {currentPageNum} / {totalPages}
              </>
            ) : (
              "Нет выбранной таблицы"
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              disabled={!canPrev}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
              style={{
                height: "34px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: canPrev
                  ? "var(--md-sys-color-secondary-container)"
                  : "transparent",
                color: canPrev
                  ? "var(--md-sys-color-on-secondary-container)"
                  : "var(--md-sys-color-on-surface-variant)",
                opacity: canPrev ? 1 : 0.45,
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: canPrev ? "pointer" : "not-allowed",
              }}
            >
              ← Назад
            </button>
            <button
              type="button"
              disabled={!canNext}
              onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
              style={{
                height: "34px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: canNext
                  ? "var(--md-sys-color-primary)"
                  : "transparent",
                color: canNext
                  ? "var(--md-sys-color-on-primary)"
                  : "var(--md-sys-color-on-surface-variant)",
                opacity: canNext ? 1 : 0.45,
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: canNext ? "pointer" : "not-allowed",
              }}
            >
              Вперёд →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default SqliteViewerModal;
