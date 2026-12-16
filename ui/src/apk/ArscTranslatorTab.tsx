import { useCallback, useEffect, useMemo, useState } from "react";
import { list_arsc_strings, update_arsc_strings } from "../api";
import type { ArscStringEntry, ArscUpdateItem } from "../types";
import { formatApiError } from "../utils/format";

export interface ArscTranslatorTabProps {
  apkPath: string;
  onRefreshPanes: () => void;
  onApkMutated: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const PAGE_STEP = 150;

export function ArscTranslatorTab({
  apkPath,
  onRefreshPanes,
  onApkMutated,
  onNotify,
}: ArscTranslatorTabProps) {
  const [entries, setEntries] = useState<ArscStringEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [localeFilter, setLocaleFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyDirty, setOnlyDirty] = useState(false);
  const [autoSign, setAutoSign] = useState(true);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP);

  // Map of pool_index -> edited value
  const [edits, setEdits] = useState<Record<number, string>>({});

  const loadStrings = useCallback(
    async (opts?: { locale?: string; query?: string; keepEdits?: boolean }) => {
      setLoading(true);
      setError(null);
      try {
        const localeArg = opts?.locale?.trim() ? opts.locale.trim() : null;
        const queryArg = opts?.query?.trim() ? opts.query.trim() : null;
        const rows = await list_arsc_strings(apkPath, localeArg, queryArg);
        setEntries(rows);
        setVisibleLimit(PAGE_STEP);
        if (!opts?.keepEdits) {
          setEdits({});
        }
      } catch (err) {
        setError(formatApiError(err));
      } finally {
        setLoading(false);
      }
    },
    [apkPath],
  );

  useEffect(() => {
    setLocaleFilter("");
    setSearchQuery("");
    setOnlyDirty(false);
    void loadStrings();
  }, [apkPath, loadStrings]);

  // Collect all unique locales present in the loaded table
  const availableLocales = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const loc = entry.locale || "default";
      counts.set(loc, (counts.get(loc) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => {
      if (a[0] === "default") return -1;
      if (b[0] === "default") return 1;
      return b[1] - a[1];
    });
  }, [entries]);

  // Original value lookup by pool_index so we can detect true dirty changes
  const originalByPoolIndex = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of entries) {
      if (!map.has(entry.pool_index)) {
        map.set(entry.pool_index, entry.value);
      }
    }
    return map;
  }, [entries]);

  const dirtyPoolIndices = useMemo(() => {
    const dirty = new Set<number>();
    for (const [keyStr, editedVal] of Object.entries(edits)) {
      const idx = Number(keyStr);
      const orig = originalByPoolIndex.get(idx);
      if (orig !== undefined && editedVal !== orig) {
        dirty.add(idx);
      }
    }
    return dirty;
  }, [edits, originalByPoolIndex]);

  const dirtyCount = dirtyPoolIndices.size;

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      const loc = entry.locale || "default";
      if (localeFilter && loc !== localeFilter) {
        return false;
      }
      if (onlyDirty && !dirtyPoolIndices.has(entry.pool_index)) {
        return false;
      }
      if (!q) return true;
      const currentVal = edits[entry.pool_index] ?? entry.value;
      return (
        entry.key.toLowerCase().includes(q) ||
        entry.resource_id.toLowerCase().includes(q) ||
        entry.value.toLowerCase().includes(q) ||
        currentVal.toLowerCase().includes(q)
      );
    });
  }, [entries, localeFilter, onlyDirty, dirtyPoolIndices, searchQuery, edits]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleLimit),
    [filteredEntries, visibleLimit],
  );

  const handleEditValue = (poolIndex: number, originalValue: string, nextValue: string) => {
    setEdits((prev) => {
      if (nextValue === originalValue) {
        const copy = { ...prev };
        delete copy[poolIndex];
        return copy;
      }
      return { ...prev, [poolIndex]: nextValue };
    });
  };

  const handleResetSingle = (poolIndex: number) => {
    setEdits((prev) => {
      const copy = { ...prev };
      delete copy[poolIndex];
      return copy;
    });
  };

  const handleSave = async () => {
    if (dirtyCount === 0) return;

    const updates: ArscUpdateItem[] = [];
    for (const poolIdx of dirtyPoolIndices) {
      updates.push({
        pool_index: poolIdx,
        new_value: edits[poolIdx] ?? "",
      });
    }

    setSaving(true);
    try {
      const result = await update_arsc_strings(apkPath, updates, autoSign);
      const signNote =
        autoSign && (result.v1_signed || result.v2_signed)
          ? " и переподписан"
          : "";
      onNotify(
        "success",
        `resources.arsc обновлён (строк: ${updates.length})${signNote}`,
      );
      setEdits({});
      onRefreshPanes();
      onApkMutated();
      await loadStrings();
    } catch (err) {
      onNotify("error", `Ошибка сохранения ARSC: ${formatApiError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="apks-tab-stack apks-tab-fill">
      {/* Top Filter & Save Bar */}
      <section className="apks-card apks-card--compact">
        <div className="apks-arsc-controls">
          <input
            type="text"
            className="apks-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setVisibleLimit(PAGE_STEP);
            }}
            placeholder="Поиск по ключу, тексту или 0x7f..."
          />

          <select
            className="apks-select"
            value={localeFilter}
            onChange={(e) => {
              setLocaleFilter(e.target.value);
              setVisibleLimit(PAGE_STEP);
            }}
            aria-label="Фильтр локали"
          >
            <option value="">Все локали ({entries.length})</option>
            {availableLocales.map(([loc, count]) => (
              <option key={loc} value={loc}>
                {loc} ({count})
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`apks-chip ${onlyDirty ? "is-selected" : ""}`}
            onClick={() => setOnlyDirty((v) => !v)}
          >
            Изменённые ({dirtyCount})
          </button>

          <button
            type="button"
            className="apks-btn-outlined"
            disabled={loading}
            onClick={() => void loadStrings({ keepEdits: true })}
          >
            Обновить
          </button>
        </div>

        {/* Quick Locale Chips */}
        {availableLocales.length > 1 && (
          <div className="apks-chip-strip">
            <button
              type="button"
              className={`apks-chip ${localeFilter === "" ? "is-selected" : ""}`}
              onClick={() => setLocaleFilter("")}
            >
              Все
            </button>
            {availableLocales.slice(0, 14).map(([loc, count]) => (
              <button
                key={loc}
                type="button"
                className={`apks-chip mono ${
                  localeFilter === loc ? "is-selected" : ""
                }`}
                onClick={() => setLocaleFilter(loc)}
              >
                {loc} · {count}
              </button>
            ))}
          </div>
        )}

        {/* Save Bar */}
        <div className="apks-arsc-savebar">
          <div className="apks-row-gap">
            <span className="apks-muted-text">
              Показано {visibleEntries.length} из {filteredEntries.length}
            </span>
            {dirtyCount > 0 && (
              <>
                <span className="apks-badge apks-badge--primary">
                  Изменено: {dirtyCount}
                </span>
                <button
                  type="button"
                  className="apks-btn-text apks-btn-xs"
                  disabled={saving}
                  onClick={() => setEdits({})}
                >
                  Отменить всё
                </button>
              </>
            )}
          </div>

          <div className="apks-row-gap">
            <label className="apks-switch-row">
              <input
                type="checkbox"
                checked={autoSign}
                onChange={(e) => setAutoSign(e.target.checked)}
              />
              <span className="apks-switch-track" aria-hidden="true">
                <span className="apks-switch-thumb" />
              </span>
              <span>Автоподпись APK</span>
            </label>

            <button
              type="button"
              className="apks-btn-filled"
              disabled={dirtyCount === 0 || saving || loading}
              onClick={() => void handleSave()}
            >
              {saving
                ? "Сохранение ARSC..."
                : `Сохранить в resources.arsc${dirtyCount > 0 ? ` (${dirtyCount})` : ""}`}
            </button>
          </div>
        </div>
      </section>

      {/* String Entries List */}
      {loading ? (
        <div className="apks-state-box">
          <div className="apks-spinner" />
          <div className="apks-state-title">Загрузка таблицы строк resources.arsc...</div>
        </div>
      ) : error ? (
        <div className="apks-state-box">
          <div className="apks-error-banner">
            <strong>Не удалось прочитать resources.arsc</strong>
            <div>{error}</div>
          </div>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => void loadStrings()}
          >
            Повторить
          </button>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div className="apks-state-box">
          <div className="apks-state-title">Строки не найдены</div>
          <div className="apks-state-sub">
            Попробуйте сбросить фильтр локали или изменить поисковый запрос.
          </div>
        </div>
      ) : (
        <div className="apks-arsc-list">
          {visibleEntries.map((entry, idx) => {
            const currentValue = edits[entry.pool_index] ?? entry.value;
            const isRowDirty = dirtyPoolIndices.has(entry.pool_index);
            const isMultiline =
              currentValue.includes("\n") || currentValue.length > 90;

            return (
              <div
                key={`${entry.resource_id}-${entry.locale}-${entry.pool_index}-${idx}`}
                className={`apks-arsc-item ${isRowDirty ? "is-dirty" : ""}`}
              >
                <div className="apks-arsc-item-head">
                  <div className="apks-arsc-key-group">
                    <span className="apks-arsc-key mono">{entry.key}</span>
                    <span className="apks-badge apks-badge--secondary mono">
                      {entry.locale || "default"}
                    </span>
                    <span className="apks-arsc-meta mono">
                      {entry.resource_id} • {entry.type_name} • #{entry.pool_index}
                    </span>
                  </div>
                  {isRowDirty && (
                    <button
                      type="button"
                      className="apks-btn-text apks-btn-xs"
                      onClick={() => handleResetSingle(entry.pool_index)}
                    >
                      Вернуть исходное
                    </button>
                  )}
                </div>

                {isMultiline ? (
                  <textarea
                    className="apks-input apks-arsc-textarea"
                    rows={Math.min(5, Math.max(2, currentValue.split("\n").length))}
                    value={currentValue}
                    onChange={(e) =>
                      handleEditValue(entry.pool_index, entry.value, e.target.value)
                    }
                  />
                ) : (
                  <input
                    type="text"
                    className="apks-input"
                    value={currentValue}
                    onChange={(e) =>
                      handleEditValue(entry.pool_index, entry.value, e.target.value)
                    }
                  />
                )}
              </div>
            );
          })}

          {visibleEntries.length < filteredEntries.length && (
            <div className="apks-load-more">
              <button
                type="button"
                className="apks-btn-tonal"
                onClick={() => setVisibleLimit((n) => n + PAGE_STEP)}
              >
                Показать ещё (осталось {filteredEntries.length - visibleEntries.length})
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
