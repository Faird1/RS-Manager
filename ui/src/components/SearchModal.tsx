import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { search_entries } from "../api";
import type { SearchHit, SearchQuery } from "../types";
import {
  formatApiError,
  formatBytes,
  formatDate,
  getFileCategory,
  pluralizeRu,
} from "../utils/format";
import { CloseIcon, EntryIcon, SearchIcon } from "./Icons";

export interface SearchModalProps {
  open: boolean;
  rootPath: string;
  onClose: () => void;
  onNavigateToPath: (dirPath: string, filePath?: string) => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type SizeUnit = "B" | "KB" | "MB" | "GB";

const SIZE_UNIT_MULTIPLIERS: Record<SizeUnit, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
};

const SIZE_UNIT_LABELS: { value: SizeUnit; label: string }[] = [
  { value: "B", label: "Б" },
  { value: "KB", label: "КБ" },
  { value: "MB", label: "МБ" },
  { value: "GB", label: "ГБ" },
];

const RESULT_LIMITS = [100, 250, 500, 1000];

function resolveParentDir(entryPath: string): string {
  // Handle archive virtual paths like /path/app.apk!/res/layout/main.xml
  const archiveSepIdx = entryPath.lastIndexOf("!/");
  if (archiveSepIdx >= 0) {
    const archivePrefix = entryPath.slice(0, archiveSepIdx + 2);
    const inner = entryPath.slice(archiveSepIdx + 2).replace(/\/+$/, "");
    const slashIdx = inner.lastIndexOf("/");
    if (slashIdx <= 0) {
      return archivePrefix;
    }
    return `${archivePrefix}${inner.slice(0, slashIdx)}`;
  }

  // Handle Windows paths
  if (/^[A-Za-z]:[\\/]/.test(entryPath)) {
    const trimmed = entryPath.replace(/[\\/]+$/, "");
    const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
    if (idx <= 2) {
      return `${trimmed.slice(0, 2)}\\`;
    }
    return trimmed.slice(0, idx);
  }

  // Standard POSIX paths
  if (entryPath === "/") return "/";
  const trimmed = entryPath.replace(/\/+$/, "");
  const slashIdx = trimmed.lastIndexOf("/");
  if (slashIdx <= 0) return "/";
  return trimmed.slice(0, slashIdx);
}

function parseSizeBytes(raw: string, unit: SizeUnit): number | null {
  const trimmed = raw.trim().replace(",", ".");
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * SIZE_UNIT_MULTIPLIERS[unit]);
}

function validateHexInput(raw: string): string | null {
  const cleaned = raw.trim().replace(/0x/gi, "").replace(/[\s:,-]+/g, "");
  if (!cleaned) return null;
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
    return "HEX-последовательность может содержать только символы 0–9 и A–F";
  }
  if (cleaned.length % 2 !== 0) {
    return "HEX-последовательность должна содержать чётное количество символов (байты по 2 символа)";
  }
  return null;
}

export function SearchModal({
  open,
  rootPath,
  onClose,
  onNavigateToPath,
  onNotify,
}: SearchModalProps) {
  const [searchRoot, setSearchRoot] = useState(rootPath);
  const [namePattern, setNamePattern] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [contentQuery, setContentQuery] = useState("");
  const [hexQuery, setHexQuery] = useState("");
  const [minSizeVal, setMinSizeVal] = useState("");
  const [minSizeUnit, setMinSizeUnit] = useState<SizeUnit>("KB");
  const [maxSizeVal, setMaxSizeVal] = useState("");
  const [maxSizeUnit, setMaxSizeUnit] = useState<SizeUnit>("MB");
  const [includeHidden, setIncludeHidden] = useState(false);
  const [includeArchives, setIncludeArchives] = useState(false);
  const [maxResults, setMaxResults] = useState<number>(250);

  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setSearchRoot(rootPath);
      setError(null);
      const timer = window.setTimeout(() => {
        nameInputRef.current?.focus();
      }, 30);
      wasOpenRef.current = true;
      return () => window.clearTimeout(timer);
    }
    if (!open) {
      wasOpenRef.current = false;
    }
  }, [open, rootPath]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleReset = () => {
    setSearchRoot(rootPath);
    setNamePattern("");
    setUseRegex(false);
    setContentQuery("");
    setHexQuery("");
    setMinSizeVal("");
    setMaxSizeVal("");
    setIncludeHidden(false);
    setIncludeArchives(false);
    setMaxResults(250);
    setHits([]);
    setHasSearched(false);
    setElapsedMs(null);
    setError(null);
  };

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (searching) return;

    const trimmedRoot = searchRoot.trim();
    if (!trimmedRoot) {
      setError("Укажите корневую папку для поиска.");
      return;
    }

    const hexErr = validateHexInput(hexQuery);
    if (hexErr) {
      setError(hexErr);
      return;
    }

    const minBytes = parseSizeBytes(minSizeVal, minSizeUnit);
    const maxBytes = parseSizeBytes(maxSizeVal, maxSizeUnit);
    if (minSizeVal.trim() && minBytes === null) {
      setError("Некорректное значение минимального размера.");
      return;
    }
    if (maxSizeVal.trim() && maxBytes === null) {
      setError("Некорректное значение максимального размера.");
      return;
    }
    if (minBytes !== null && maxBytes !== null && minBytes > maxBytes) {
      setError("Минимальный размер не может превышать максимальный.");
      return;
    }

    const query: SearchQuery = {
      root_path: trimmedRoot,
      name_pattern: namePattern.trim() ? namePattern.trim() : null,
      use_regex: useRegex,
      content_query: contentQuery.trim() ? contentQuery : null,
      hex_query: hexQuery.trim() ? hexQuery.trim() : null,
      min_size: minBytes,
      max_size: maxBytes,
      include_hidden: includeHidden,
      include_archives: includeArchives,
      max_results: maxResults,
    };

    const seq = ++reqSeqRef.current;
    const started = performance.now();
    setSearching(true);
    setError(null);

    try {
      const results = await search_entries(query);
      if (reqSeqRef.current !== seq) return;
      setHits(results);
      setHasSearched(true);
      setElapsedMs(Math.round(performance.now() - started));
      if (results.length === 0) {
        onNotify("info", "Ничего не найдено по заданным критериям");
      }
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const msg = formatApiError(err);
      setError(msg);
      onNotify("error", msg);
    } finally {
      if (reqSeqRef.current === seq) {
        setSearching(false);
      }
    }
  };

  const handleOpenHit = (hit: SearchHit) => {
    if (hit.entry.is_dir) {
      onNavigateToPath(hit.entry.path);
    } else {
      const dirPath = resolveParentDir(hit.entry.path);
      onNavigateToPath(dirPath, hit.entry.path);
    }
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Поиск файлов и содержимого"
      style={styles.backdrop}
      onClick={onClose}
    >
      <div style={styles.dialog} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={styles.header}>
          <div style={styles.titleRow}>
            <span style={styles.titleIcon}>
              <SearchIcon size={18} />
            </span>
            <div style={styles.titleBlock}>
              <h2 style={styles.title}>Расширенный поиск</h2>
              <span className="mono" style={styles.subtitle}>
                {searchRoot || rootPath}
              </span>
            </div>
          </div>
          <button
            type="button"
            aria-label="Закрыть"
            onClick={onClose}
            style={styles.iconBtn}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        {/* Body */}
        <div style={styles.body}>
          <form onSubmit={handleSearch} style={styles.formCard}>
            {/* Root + Name Pattern */}
            <div style={styles.twoColGrid}>
              <div style={styles.fieldGroup}>
                <label htmlFor="search-root-input" style={styles.label}>
                  Где искать
                </label>
                <input
                  id="search-root-input"
                  type="text"
                  className="mono"
                  value={searchRoot}
                  disabled={searching}
                  onChange={(e) => setSearchRoot(e.target.value)}
                  placeholder="/storage/emulated/0"
                  style={styles.input}
                />
              </div>

              <div style={styles.fieldGroup}>
                <div style={styles.labelRow}>
                  <label htmlFor="search-name-input" style={styles.label}>
                    Имя файла / маска
                  </label>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useRegex}
                    disabled={searching}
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
                  id="search-name-input"
                  ref={nameInputRef}
                  type="text"
                  className="mono"
                  value={namePattern}
                  disabled={searching}
                  onChange={(e) => setNamePattern(e.target.value)}
                  placeholder={useRegex ? "Например: ^classes\\d*\\.dex$" : "Например: *.xml, *.apk, manifest"}
                  style={styles.input}
                />
              </div>
            </div>

            {/* Content & HEX queries */}
            <div style={styles.twoColGrid}>
              <div style={styles.fieldGroup}>
                <label htmlFor="search-content-input" style={styles.label}>
                  Текст внутри файлов
                </label>
                <input
                  id="search-content-input"
                  type="text"
                  className="mono"
                  value={contentQuery}
                  disabled={searching}
                  onChange={(e) => setContentQuery(e.target.value)}
                  placeholder="Строка или фрагмент кода…"
                  style={styles.input}
                />
              </div>

              <div style={styles.fieldGroup}>
                <label htmlFor="search-hex-input" style={styles.label}>
                  HEX-последовательность байт
                </label>
                <input
                  id="search-hex-input"
                  type="text"
                  className="mono"
                  value={hexQuery}
                  disabled={searching}
                  onChange={(e) => setHexQuery(e.target.value)}
                  placeholder="Например: 50 4B 03 04 или 6465780A"
                  style={styles.input}
                />
              </div>
            </div>

            {/* Size bounds & Max Results */}
            <div style={styles.sizeRow}>
              <div style={styles.fieldGroup}>
                <label htmlFor="search-min-size" style={styles.label}>
                  Мин. размер
                </label>
                <div style={styles.sizeInputCombo}>
                  <input
                    id="search-min-size"
                    type="number"
                    min={0}
                    step="any"
                    className="mono"
                    value={minSizeVal}
                    disabled={searching}
                    onChange={(e) => setMinSizeVal(e.target.value)}
                    placeholder="0"
                    style={styles.sizeNumInput}
                  />
                  <select
                    aria-label="Единица минимального размера"
                    value={minSizeUnit}
                    disabled={searching}
                    onChange={(e) => setMinSizeUnit(e.target.value as SizeUnit)}
                    style={styles.unitSelect}
                  >
                    {SIZE_UNIT_LABELS.map((u) => (
                      <option key={u.value} value={u.value}>
                        {u.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={styles.fieldGroup}>
                <label htmlFor="search-max-size" style={styles.label}>
                  Макс. размер
                </label>
                <div style={styles.sizeInputCombo}>
                  <input
                    id="search-max-size"
                    type="number"
                    min={0}
                    step="any"
                    className="mono"
                    value={maxSizeVal}
                    disabled={searching}
                    onChange={(e) => setMaxSizeVal(e.target.value)}
                    placeholder="∞"
                    style={styles.sizeNumInput}
                  />
                  <select
                    aria-label="Единица максимального размера"
                    value={maxSizeUnit}
                    disabled={searching}
                    onChange={(e) => setMaxSizeUnit(e.target.value as SizeUnit)}
                    style={styles.unitSelect}
                  >
                    {SIZE_UNIT_LABELS.map((u) => (
                      <option key={u.value} value={u.value}>
                        {u.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={styles.fieldGroup}>
                <label htmlFor="search-limit-select" style={styles.label}>
                  Лимит
                </label>
                <select
                  id="search-limit-select"
                  value={maxResults}
                  disabled={searching}
                  onChange={(e) => setMaxResults(Number(e.target.value))}
                  style={styles.limitSelect}
                >
                  {RESULT_LIMITS.map((limit) => (
                    <option key={limit} value={limit}>
                      до {limit}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Toggles & Submit Row */}
            <div style={styles.actionsStrip}>
              <div style={styles.togglesGroup}>
                <label
                  style={{
                    ...styles.filterChip,
                    ...(includeHidden ? styles.filterChipActive : {}),
                  }}
                >
                  <input
                    type="checkbox"
                    checked={includeHidden}
                    disabled={searching}
                    onChange={(e) => setIncludeHidden(e.target.checked)}
                    style={styles.checkbox}
                  />
                  <span>Скрытые файлы</span>
                </label>

                <label
                  style={{
                    ...styles.filterChip,
                    ...(includeArchives ? styles.filterChipActive : {}),
                  }}
                >
                  <input
                    type="checkbox"
                    checked={includeArchives}
                    disabled={searching}
                    onChange={(e) => setIncludeArchives(e.target.checked)}
                    style={styles.checkbox}
                  />
                  <span>Внутри архивов (ZIP/APK)</span>
                </label>
              </div>

              <div style={styles.formButtons}>
                <button
                  type="button"
                  disabled={searching}
                  onClick={handleReset}
                  style={styles.textBtn}
                >
                  Сбросить
                </button>
                <button
                  type="submit"
                  disabled={searching}
                  style={{
                    ...styles.filledBtn,
                    opacity: searching ? 0.65 : 1,
                  }}
                >
                  <SearchIcon size={15} />
                  <span>{searching ? "Поиск…" : "Найти"}</span>
                </button>
              </div>
            </div>
          </form>

          {error && (
            <div role="alert" style={styles.errorBanner}>
              {error}
            </div>
          )}

          {/* Results Header */}
          <div style={styles.resultsHeader}>
            <span style={styles.resultsTitle}>Результаты</span>
            <div style={styles.resultsMeta}>
              {hasSearched && (
                <span style={styles.countBadge}>
                  Найдено: {pluralizeRu(hits.length, "объект", "объекта", "объектов")}
                </span>
              )}
              {elapsedMs !== null && (
                <span className="mono" style={styles.timeBadge}>
                  {elapsedMs} мс
                </span>
              )}
            </div>
          </div>

          {/* Results List */}
          <div style={styles.resultsList}>
            {searching ? (
              <div style={styles.emptyBox}>Выполняется поиск…</div>
            ) : !hasSearched ? (
              <div style={styles.emptyBox}>
                Задайте имя, текст, HEX-байты или фильтр по размеру и нажмите
                «Найти».
              </div>
            ) : hits.length === 0 ? (
              <div style={styles.emptyBox}>
                По вашему запросу ничего не найдено.
              </div>
            ) : (
              hits.map((hit, idx) => (
                <button
                  key={`${hit.entry.path}:${hit.matched_line ?? 0}:${idx}`}
                  type="button"
                  onClick={() => handleOpenHit(hit)}
                  style={styles.hitRow}
                >
                  <div style={styles.hitTop}>
                    <div style={styles.hitMain}>
                      <EntryIcon
                        category={getFileCategory(hit.entry)}
                        isSymlink={hit.entry.is_symlink}
                        size={20}
                      />
                      <div style={styles.hitText}>
                        <span style={styles.hitName}>{hit.entry.name}</span>
                        <span className="mono" style={styles.hitPath}>
                          {hit.entry.path}
                        </span>
                      </div>
                    </div>

                    <div style={styles.hitMetaCol}>
                      <span className="mono" style={styles.hitSize}>
                        {hit.entry.is_dir ? "Папка" : formatBytes(hit.entry.size)}
                      </span>
                      <span className="mono" style={styles.hitDate}>
                        {formatDate(hit.entry.modified_unix)}
                      </span>
                    </div>
                  </div>

                  {(hit.matched_line !== null || hit.snippet) && (
                    <div style={styles.snippetBox}>
                      {hit.matched_line !== null && (
                        <span className="mono" style={styles.linePill}>
                          Строка {hit.matched_line}
                        </span>
                      )}
                      {hit.snippet && (
                        <code className="mono" style={styles.snippetCode}>
                          {hit.snippet}
                        </code>
                      )}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        </div>

        {/* Footer */}
        <div style={styles.footer}>
          <span style={styles.footerHint}>
            Нажмите на найденный элемент, чтобы перейти к нему в панели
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
    padding: "14px",
    background: "color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent)",
    backdropFilter: "blur(6px)",
  },
  dialog: {
    width: "100%",
    maxWidth: "900px",
    maxHeight: "92dvh",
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
    flex: "1 1 0",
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
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface-variant)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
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
  formCard: {
    display: "flex",
    flexDirection: "column",
    gap: "11px",
    padding: "14px",
    borderRadius: "var(--md-sys-shape-corner-lg)",
    background: "var(--md-sys-color-surface-container)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  twoColGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))",
    gap: "10px",
  },
  sizeRow: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
    gap: "10px",
  },
  fieldGroup: {
    display: "flex",
    flexDirection: "column",
    gap: "5px",
    minWidth: 0,
  },
  labelRow: {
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
    height: "38px",
    padding: "0 11px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    outline: "none",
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
    fontSize: "11px",
    fontWeight: 600,
    cursor: "pointer",
  },
  toggleChipActive: {
    background: "var(--md-sys-color-secondary-container)",
    borderColor: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
  sizeInputCombo: {
    display: "flex",
    gap: "6px",
  },
  sizeNumInput: {
    flex: "1 1 0",
    minWidth: 0,
    height: "36px",
    padding: "0 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    outline: "none",
  },
  unitSelect: {
    width: "66px",
    height: "36px",
    padding: "0 6px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "12.5px",
    fontWeight: 600,
    cursor: "pointer",
  },
  limitSelect: {
    height: "36px",
    padding: "0 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "12.5px",
    fontWeight: 600,
    cursor: "pointer",
  },
  actionsStrip: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "10px",
    paddingTop: "4px",
  },
  togglesGroup: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  },
  filterChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    padding: "6px 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  filterChipActive: {
    background: "var(--md-sys-color-secondary-container)",
    borderColor: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
  checkbox: {
    width: "15px",
    height: "15px",
    accentColor: "var(--md-sys-color-primary)",
    cursor: "pointer",
  },
  formButtons: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  textBtn: {
    height: "38px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "transparent",
    color: "var(--md-sys-color-primary)",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  filledBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: "7px",
    height: "38px",
    padding: "0 20px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-primary)",
    fontSize: "13px",
    fontWeight: 700,
    cursor: "pointer",
  },
  errorBanner: {
    padding: "10px 12px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    fontSize: "12.5px",
  },
  resultsHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  resultsTitle: {
    fontSize: "13px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
  },
  resultsMeta: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  countBadge: {
    padding: "2px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "11.5px",
    fontWeight: 700,
  },
  timeBadge: {
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  resultsList: {
    flex: "1 1 200px",
    minHeight: "170px",
    maxHeight: "360px",
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    padding: "8px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
  },
  emptyBox: {
    padding: "32px 16px",
    textAlign: "center",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "13px",
  },
  hitRow: {
    width: "100%",
    display: "flex",
    flexDirection: "column",
    gap: "7px",
    padding: "10px 12px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-low)",
    color: "var(--md-sys-color-on-surface)",
    textAlign: "left",
    cursor: "pointer",
  },
  hitTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    width: "100%",
  },
  hitMain: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minWidth: 0,
    flex: "1 1 0",
  },
  hitText: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    minWidth: 0,
  },
  hitName: {
    fontSize: "13.5px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  hitPath: {
    fontSize: "11px",
    color: "var(--md-sys-color-on-surface-variant)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  hitMetaCol: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: "2px",
    flexShrink: 0,
  },
  hitSize: {
    fontSize: "11.5px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface)",
  },
  hitDate: {
    fontSize: "10.5px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  snippetBox: {
    display: "flex",
    alignItems: "baseline",
    gap: "8px",
    padding: "6px 9px",
    borderRadius: "var(--md-sys-shape-corner-xs)",
    background: "var(--md-sys-color-surface-container-lowest)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    overflow: "hidden",
  },
  linePill: {
    flexShrink: 0,
    padding: "1px 6px",
    borderRadius: "var(--md-sys-shape-corner-xs)",
    background: "var(--md-sys-color-tertiary-container)",
    color: "var(--md-sys-color-on-tertiary-container)",
    fontSize: "10.5px",
    fontWeight: 700,
  },
  snippetCode: {
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    overflow: "hidden",
  },
  footer: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "14px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderTop: "1px solid var(--md-sys-color-outline-variant)",
  },
  footerHint: {
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  outlinedBtn: {
    height: "40px",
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

export default SearchModal;
