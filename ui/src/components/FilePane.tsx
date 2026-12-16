import { useEffect, useMemo, useRef, type TouchEvent } from "react";
import type { FileEntry, PaneState, SortBy } from "../types";
import {
  formatBytes,
  formatDate,
  getFileCategory,
  pluralizeRu,
  SORT_OPTIONS,
  splitBreadcrumbs,
} from "../utils/format";
import {
  CheckAllIcon,
  CloseIcon,
  EntryIcon,
  EyeIcon,
  ParentUpIcon,
  RefreshIcon,
  SearchIcon,
} from "./Icons";

interface FilePaneProps {
  pane: PaneState;
  isActive: boolean;
  isSplitView: boolean;
  onActivate: () => void;
  onNavigate: (path: string) => void;
  onOpenFile: (entry: FileEntry) => void;
  onToggleSelect: (path: string) => void;
  onSelectAllVisible: (paths: string[]) => void;
  onClearSelection: () => void;
  onFilterChange: (query: string) => void;
  onSortChange: (sortBy: SortBy) => void;
  onToggleHidden: () => void;
  onRefresh: () => void;
}

export function FilePane({
  pane,
  isActive,
  isSplitView,
  onActivate,
  onNavigate,
  onOpenFile,
  onToggleSelect,
  onSelectAllVisible,
  onClearSelection,
  onFilterChange,
  onSortChange,
  onToggleHidden,
  onRefresh,
}: FilePaneProps) {
  const breadcrumbRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const breadcrumbs = useMemo(
    () => splitBreadcrumbs(pane.currentPath),
    [pane.currentPath],
  );

  const selectedSet = useMemo(
    () => new Set(pane.selectedPaths),
    [pane.selectedPaths],
  );

  const visibleEntries = useMemo(() => {
    const q = pane.filterQuery.trim().toLowerCase();
    if (!q) return pane.entries;
    return pane.entries.filter((entry) =>
      entry.name.toLowerCase().includes(q),
    );
  }, [pane.entries, pane.filterQuery]);

  const allVisibleSelected = useMemo(() => {
    if (visibleEntries.length === 0) return false;
    return visibleEntries.every((entry) => selectedSet.has(entry.path));
  }, [visibleEntries, selectedSet]);

  useEffect(() => {
    const el = breadcrumbRef.current;
    if (el) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [pane.currentPath]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchOriginRef.current = null;
  };

  const handleRowTouchStart = (
    e: TouchEvent<HTMLDivElement>,
    entryPath: string,
  ) => {
    clearLongPress();
    longPressTriggeredRef.current = false;
    const touch = e.touches[0];
    if (!touch) return;
    touchOriginRef.current = { x: touch.clientX, y: touch.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true;
      onActivate();
      onToggleSelect(entryPath);
      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        try {
          navigator.vibrate(14);
        } catch {
          // Ignore unsupported vibration
        }
      }
    }, 430);
  };

  const handleRowTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const origin = touchOriginRef.current;
    const touch = e.touches[0];
    if (!origin || !touch) return;
    if (
      Math.abs(touch.clientX - origin.x) > 10 ||
      Math.abs(touch.clientY - origin.y) > 10
    ) {
      clearLongPress();
    }
  };

  const handleRowClick = (entry: FileEntry) => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    onActivate();
    if (entry.is_dir) {
      onNavigate(entry.path);
    } else {
      onOpenFile(entry);
    }
  };

  const dirCount = useMemo(
    () => visibleEntries.filter((e) => e.is_dir).length,
    [visibleEntries],
  );
  const fileCount = visibleEntries.length - dirCount;

  return (
    <section
      className={`file-pane ${isActive ? "file-pane--active" : "file-pane--inactive"} ${
        isSplitView ? "file-pane--split" : ""
      }`}
      aria-label={`${pane.title} панель`}
      onPointerDown={() => {
        if (!isActive) onActivate();
      }}
    >
      {/* Pane Identity & Breadcrumbs */}
      <div className="pane-header">
        <div className="pane-title-row">
          <div className="pane-badge-group">
            <span
              className={`pane-role-pill ${
                isActive ? "pane-role-pill--active" : "pane-role-pill--target"
              }`}
            >
              {pane.title}
            </span>
            <span className="pane-status-tag">
              {isActive ? "Активна" : "Цель →"}
            </span>
          </div>
          <div className="pane-counts mono">
            {pane.selectedPaths.length > 0 ? (
              <span className="pane-selected-pill">
                Выбрано: {pane.selectedPaths.length}
              </span>
            ) : (
              <span>
                {pluralizeRu(dirCount, "папка", "папки", "папок")} ·{" "}
                {pluralizeRu(fileCount, "файл", "файла", "файлов")}
              </span>
            )}
          </div>
        </div>

        <nav
          ref={breadcrumbRef}
          className="breadcrumbs no-swipe"
          aria-label="Путь"
        >
          {breadcrumbs.map((seg, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={seg.path} className="breadcrumb-item">
                {idx > 0 && idx > 1 && (
                  <span className="breadcrumb-sep" aria-hidden="true">
                    /
                  </span>
                )}
                {idx === 1 && breadcrumbs[0]?.label === "/" && (
                  <span className="breadcrumb-sep" aria-hidden="true">
                    {/* root slash already shown */}
                  </span>
                )}
                <button
                  type="button"
                  className={`breadcrumb-btn mono ${
                    isLast ? "breadcrumb-btn--current" : ""
                  }`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onActivate();
                    onNavigate(seg.path);
                  }}
                  title={seg.path}
                >
                  {seg.label}
                </button>
              </span>
            );
          })}
        </nav>

        {/* Pane Controls: Filter, Sort, Hidden, Refresh, Select */}
        <div className="pane-controls no-swipe">
          <div className="filter-box">
            <SearchIcon size={14} />
            <input
              type="search"
              className="filter-input"
              placeholder="Фильтр..."
              value={pane.filterQuery}
              aria-label={`Фильтр (${pane.title})`}
              onChange={(e) => onFilterChange(e.target.value)}
            />
            {pane.filterQuery && (
              <button
                type="button"
                className="filter-clear-btn"
                aria-label="Очистить фильтр"
                onClick={() => onFilterChange("")}
              >
                <CloseIcon size={13} />
              </button>
            )}
          </div>

          <div className="pane-control-buttons">
            <select
              className="sort-select"
              aria-label={`Сортировка (${pane.title})`}
              value={pane.sortBy}
              onChange={(e) => onSortChange(e.target.value as SortBy)}
              title="Сортировка"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              className={`pane-icon-btn ${pane.showHidden ? "is-on" : ""}`}
              onClick={onToggleHidden}
              title="Скрытые файлы"
              aria-pressed={pane.showHidden}
            >
              <EyeIcon off={!pane.showHidden} size={16} />
              <span className="pane-btn-label">Скрытые</span>
            </button>

            <button
              type="button"
              className="pane-icon-btn"
              onClick={onRefresh}
              title="Обновить"
              aria-label="Обновить список"
              disabled={pane.loading}
            >
              <RefreshIcon
                size={16}
                className={pane.loading ? "spin" : undefined}
              />
            </button>

            <button
              type="button"
              className={`pane-icon-btn ${allVisibleSelected ? "is-on" : ""}`}
              onClick={() => {
                if (allVisibleSelected) {
                  onClearSelection();
                } else {
                  onSelectAllVisible(visibleEntries.map((e) => e.path));
                }
              }}
              title={allVisibleSelected ? "Снять выделение" : "Выбрать все"}
              aria-label={allVisibleSelected ? "Снять выделение" : "Выбрать все"}
              disabled={visibleEntries.length === 0}
            >
              <CheckAllIcon size={16} />
            </button>

            {pane.selectedPaths.length > 0 && (
              <button
                type="button"
                className="pane-clear-sel-btn"
                onClick={onClearSelection}
                title="Сбросить выделение"
              >
                Сброс ({pane.selectedPaths.length})
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Directory Entries List */}
      <div className="pane-list" role="list">
        {pane.error && (
          <div className="pane-error-banner" role="alert">
            <span>{pane.error}</span>
            <button
              type="button"
              className="btn-inline-retry"
              onClick={onRefresh}
            >
              Повторить
            </button>
          </div>
        )}

        {pane.parentPath !== null && (
          <div
            role="listitem"
            className="entry-row entry-row--parent"
            onClick={() => {
              onActivate();
              if (pane.parentPath !== null) {
                onNavigate(pane.parentPath);
              }
            }}
          >
            <div className="entry-main">
              <span className="entry-icon entry-icon--parent">
                <ParentUpIcon size={21} />
              </span>
              <div className="entry-info">
                <div className="entry-name-line">
                  <span className="entry-name mono">..</span>
                </div>
                <div className="entry-meta mono">
                  <span>Родительская папка</span>
                </div>
              </div>
            </div>
            <div className="entry-spacer-check" aria-hidden="true" />
          </div>
        )}

        {!pane.loading && visibleEntries.length === 0 && !pane.error && (
          <div className="pane-empty">
            {pane.filterQuery.trim()
              ? `Нет совпадений для «${pane.filterQuery.trim()}»`
              : "Папка пуста"}
          </div>
        )}

        {pane.loading && pane.entries.length === 0 && (
          <div className="pane-empty">Загрузка...</div>
        )}

        {visibleEntries.map((entry) => {
          const selected = selectedSet.has(entry.path);
          const category = getFileCategory(entry);
          return (
            <div
              key={entry.path}
              role="listitem"
              className={`entry-row ${selected ? "entry-row--selected" : ""} ${
                entry.is_dir ? "entry-row--dir" : "entry-row--file"
              }`}
              onClick={() => handleRowClick(entry)}
              onTouchStart={(e) => handleRowTouchStart(e, entry.path)}
              onTouchMove={handleRowTouchMove}
              onTouchEnd={clearLongPress}
              onTouchCancel={clearLongPress}
            >
              <div className="entry-main">
                <EntryIcon
                  category={category}
                  isSymlink={entry.is_symlink}
                  size={22}
                />
                <div className="entry-info">
                  <div className="entry-name-line">
                    <span className="entry-name" title={entry.name}>
                      {entry.name}
                    </span>
                    {entry.readonly && (
                      <span
                        className="entry-tag-ro"
                        title="Только чтение"
                      >
                        RO
                      </span>
                    )}
                  </div>
                  <div className="entry-meta mono">
                    <span className="entry-meta-size">
                      {entry.is_dir ? "Папка" : formatBytes(entry.size)}
                    </span>
                    <span className="entry-meta-dot">·</span>
                    <span className="entry-meta-perm">{entry.permissions}</span>
                    <span className="entry-meta-dot hide-in-tiny">·</span>
                    <span className="entry-meta-date hide-in-tiny">
                      {formatDate(entry.modified_unix)}
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                role="checkbox"
                aria-checked={selected}
                aria-label={`Выбрать ${entry.name}`}
                className={`entry-check-btn ${selected ? "is-checked" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onActivate();
                  onToggleSelect(entry.path);
                }}
                onTouchStart={(e) => e.stopPropagation()}
              >
                <span className="entry-checkbox-box">
                  {selected && (
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        d="m3.5 8.3 3 3 6-6.3"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
