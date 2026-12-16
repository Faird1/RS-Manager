import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Binary,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  RotateCcw,
  Save,
  Search,
  X,
} from "lucide-react";
import { patch_hex_bytes, read_hex_chunk, search_hex_bytes } from "../api";
import type { HexBytePatch, HexChunk } from "../types";
import {
  formatApiError,
  formatBytes,
  getPathBasename,
} from "../utils/format";

export interface HexEditorModalProps {
  path: string;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const PAGE_SIZE = 512;
const SEARCH_MAX_HITS = 100;

function toHexByte(val: number): string {
  return (val & 0xff).toString(16).toUpperCase().padStart(2, "0");
}

function toHexOffset(offset: number): string {
  return Math.max(0, offset).toString(16).toUpperCase().padStart(8, "0");
}

function toPrintableAscii(val: number): string {
  return val >= 0x20 && val <= 0x7e ? String.fromCharCode(val) : ".";
}

function parseOffsetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]+$/i.test(trimmed)) {
    const parsed = Number.parseInt(trimmed.slice(2), 16);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  if (/^[0-9a-fA-F]+$/i.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 16);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function buildContiguousPatches(patchMap: Map<number, number>): HexBytePatch[] {
  if (patchMap.size === 0) return [];
  const entries = Array.from(patchMap.entries()).sort((a, b) => a[0] - b[0]);
  const patches: HexBytePatch[] = [];

  let runStart = entries[0][0];
  let runBytes: number[] = [entries[0][1]];

  for (let i = 1; i < entries.length; i += 1) {
    const [offset, byteVal] = entries[i];
    if (offset === runStart + runBytes.length) {
      runBytes.push(byteVal);
    } else {
      patches.push({ offset: runStart, bytes: runBytes });
      runStart = offset;
      runBytes = [byteVal];
    }
  }
  patches.push({ offset: runStart, bytes: runBytes });
  return patches;
}

export function HexEditorModal({
  path,
  onClose,
  onSaved,
  onNotify,
}: HexEditorModalProps) {
  const [chunk, setChunk] = useState<HexChunk | null>(null);
  const [pageOffset, setPageOffset] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  // Responsive row width: 8 bytes/row on narrow phone viewports (< 560px), 16 bytes/row on wider screens
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 560 : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 559px)");
    const update = () => setIsNarrow(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const bytesPerRow = isNarrow ? 8 : 16;
  const midGapIndex = bytesPerRow / 2;

  // Pending byte edits: absolute offset -> new u8 value
  const [pendingPatches, setPendingPatches] = useState<Map<number, number>>(
    () => new Map(),
  );
  // Original bytes seen from disk so reverting a byte removes it from pendingPatches
  const originalBytesRef = useRef<Map<number, number>>(new Map());

  // Inline editing & selection
  const [editingOffset, setEditingOffset] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<string>("");
  const [selectedOffset, setSelectedOffset] = useState<number | null>(null);
  const [hoveredOffset, setHoveredOffset] = useState<number | null>(null);
  const [highlightOffset, setHighlightOffset] = useState<number | null>(null);

  // Jump to offset
  const [jumpInput, setJumpInput] = useState<string>("0x0");

  // Search state
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [searchIsHex, setSearchIsHex] = useState<boolean>(true);
  const [searching, setSearching] = useState<boolean>(false);
  const [searchHits, setSearchHits] = useState<number[] | null>(null);

  // Unsaved discard confirm
  const [confirmDiscard, setConfirmDiscard] = useState<boolean>(false);

  const inlineInputRef = useRef<HTMLInputElement | null>(null);

  const fileName = getPathBasename(path);

  const loadChunk = useCallback(
    async (offset: number) => {
      const safeOffset = Math.max(0, offset);
      setLoading(true);
      setLoadError(null);
      setEditingOffset(null);
      try {
        const result = await read_hex_chunk(path, safeOffset, PAGE_SIZE);
        setChunk(result);
        setPageOffset(result.offset);
        for (let i = 0; i < result.bytes.length; i += 1) {
          originalBytesRef.current.set(result.offset + i, result.bytes[i] & 0xff);
        }
      } catch (err) {
        const msg = formatApiError(err);
        setLoadError(msg);
        onNotify("error", `Ошибка чтения HEX: ${msg}`);
      } finally {
        setLoading(false);
      }
    },
    [path, onNotify],
  );

  useEffect(() => {
    setPendingPatches(new Map());
    originalBytesRef.current = new Map();
    setSearchHits(null);
    setHighlightOffset(null);
    setSelectedOffset(null);
    setConfirmDiscard(false);
    void loadChunk(0);
  }, [loadChunk]);

  useEffect(() => {
    if (editingOffset !== null) {
      requestAnimationFrame(() => {
        inlineInputRef.current?.focus();
        inlineInputRef.current?.select();
      });
    }
  }, [editingOffset]);

  const totalSize = chunk?.total_size ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalSize / PAGE_SIZE));
  const currentPageIndex = Math.floor(pageOffset / PAGE_SIZE);
  const canPrev = pageOffset > 0;
  const canNext = chunk !== null && pageOffset + PAGE_SIZE < totalSize;

  const hitSet = useMemo(() => new Set(searchHits ?? []), [searchHits]);

  const getEffectiveByte = useCallback(
    (absOffset: number, diskByte: number): number => {
      const patched = pendingPatches.get(absOffset);
      return patched !== undefined ? patched : diskByte & 0xff;
    },
    [pendingPatches],
  );

  const commitInlineValue = useCallback(
    (absOffset: number, rawDraft: string): boolean => {
      const cleaned = rawDraft.trim();
      if (!/^[0-9a-fA-F]{1,2}$/.test(cleaned)) {
        return false;
      }
      const nextVal = Number.parseInt(cleaned, 16) & 0xff;
      const origVal = originalBytesRef.current.get(absOffset);
      setPendingPatches((prev) => {
        const next = new Map(prev);
        if (origVal !== undefined && origVal === nextVal) {
          next.delete(absOffset);
        } else {
          next.set(absOffset, nextVal);
        }
        return next;
      });
      return true;
    },
    [],
  );

  const openCellEditor = useCallback(
    (absOffset: number, currentVal: number) => {
      if (saving) return;
      if (editingOffset !== null && editingOffset !== absOffset) {
        commitInlineValue(editingOffset, editDraft);
      }
      setSelectedOffset(absOffset);
      setEditingOffset(absOffset);
      setEditDraft(toHexByte(currentVal));
    },
    [saving, editingOffset, editDraft, commitInlineValue],
  );

  const moveCellByDelta = useCallback(
    (fromOffset: number, delta: number) => {
      if (!chunk) return;
      const target = fromOffset + delta;
      const chunkStart = chunk.offset;
      const chunkEnd = chunk.offset + chunk.bytes.length - 1;
      if (target < chunkStart || target > chunkEnd) {
        setEditingOffset(null);
        return;
      }
      const diskByte = chunk.bytes[target - chunkStart];
      const eff = getEffectiveByte(target, diskByte);
      setSelectedOffset(target);
      setEditingOffset(target);
      setEditDraft(toHexByte(eff));
    },
    [chunk, getEffectiveByte],
  );

  const handleInlineKeyDown = (
    e: ReactKeyboardEvent<HTMLInputElement>,
    absOffset: number,
  ) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setEditingOffset(null);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (commitInlineValue(absOffset, editDraft)) {
        moveCellByDelta(absOffset, 1);
      } else {
        setEditingOffset(null);
      }
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      commitInlineValue(absOffset, editDraft);
      moveCellByDelta(absOffset, e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      commitInlineValue(absOffset, editDraft);
      moveCellByDelta(absOffset, 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      commitInlineValue(absOffset, editDraft);
      moveCellByDelta(absOffset, -1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      commitInlineValue(absOffset, editDraft);
      moveCellByDelta(absOffset, bytesPerRow);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      commitInlineValue(absOffset, editDraft);
      moveCellByDelta(absOffset, -bytesPerRow);
    }
  };

  const handleSavePatches = useCallback(async () => {
    if (saving) return;

    // Include currently open inline edit if valid
    const workingMap = new Map(pendingPatches);
    if (editingOffset !== null && /^[0-9a-fA-F]{1,2}$/.test(editDraft.trim())) {
      const val = Number.parseInt(editDraft.trim(), 16) & 0xff;
      const orig = originalBytesRef.current.get(editingOffset);
      if (orig !== undefined && orig === val) {
        workingMap.delete(editingOffset);
      } else {
        workingMap.set(editingOffset, val);
      }
      setEditingOffset(null);
    }

    if (workingMap.size === 0) return;

    const patches = buildContiguousPatches(workingMap);
    const totalPatchedBytes = workingMap.size;

    setSaving(true);
    try {
      await patch_hex_bytes(path, patches);
      setPendingPatches(new Map());
      onSaved();
      onNotify(
        "success",
        `Сохранено патчей: ${totalPatchedBytes} Б (${patches.length} блок.)`,
      );
      await loadChunk(pageOffset);
    } catch (err) {
      onNotify("error", `Не удалось применить патчи: ${formatApiError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [
    saving,
    pendingPatches,
    editingOffset,
    editDraft,
    path,
    onSaved,
    onNotify,
    loadChunk,
    pageOffset,
  ]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (pendingPatches.size > 0) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [saving, pendingPatches.size, onClose]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (editingOffset !== null) {
          setEditingOffset(null);
          return;
        }
        e.preventDefault();
        if (confirmDiscard) {
          setConfirmDiscard(false);
        } else {
          requestClose();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSavePatches();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingOffset, confirmDiscard, requestClose, handleSavePatches]);

  const jumpToAbsoluteOffset = useCallback(
    async (target: number) => {
      if (totalSize === 0) return;
      const clamped = Math.max(0, Math.min(target, totalSize - 1));
      const alignedPage = Math.floor(clamped / PAGE_SIZE) * PAGE_SIZE;
      setHighlightOffset(clamped);
      setSelectedOffset(clamped);
      setJumpInput(`0x${clamped.toString(16).toUpperCase()}`);
      if (alignedPage !== pageOffset) {
        await loadChunk(alignedPage);
      }
    },
    [totalSize, pageOffset, loadChunk],
  );

  const handleJumpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseOffsetInput(jumpInput);
    if (parsed === null) {
      onNotify("error", "Введите корректное смещение (например, 0x100 или 256)");
      return;
    }
    if (totalSize > 0 && parsed >= totalSize) {
      onNotify(
        "info",
        `Смещение 0x${parsed.toString(16).toUpperCase()} превышает размер файла — переход в конец`,
      );
    }
    void jumpToAbsoluteOffset(parsed);
  };

  const handleSearchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    try {
      const hits = await search_hex_bytes(path, q, searchIsHex, SEARCH_MAX_HITS);
      setSearchHits(hits);
      if (hits.length === 0) {
        onNotify("info", "Совпадения не найдены");
      } else {
        onNotify("info", `Найдено совпадений: ${hits.length}`);
        await jumpToAbsoluteOffset(hits[0]);
      }
    } catch (err) {
      onNotify("error", `Ошибка поиска: ${formatApiError(err)}`);
    } finally {
      setSearching(false);
    }
  };

  const rows = useMemo(() => {
    if (!chunk || chunk.bytes.length === 0) return [];
    const result: { rowOffset: number; bytes: number[] }[] = [];
    for (let i = 0; i < chunk.bytes.length; i += bytesPerRow) {
      result.push({
        rowOffset: chunk.offset + i,
        bytes: chunk.bytes.slice(i, i + bytesPerRow),
      });
    }
    return result;
  }, [chunk, bytesPerRow]);

  const inspectedOffset = hoveredOffset ?? selectedOffset;
  const inspectedDetails = useMemo(() => {
    if (inspectedOffset === null || !chunk) return null;
    const rel = inspectedOffset - chunk.offset;
    if (rel < 0 || rel >= chunk.bytes.length) return null;
    const b0 = getEffectiveByte(inspectedOffset, chunk.bytes[rel]);
    const u16Le =
      rel + 1 < chunk.bytes.length
        ? b0 | (getEffectiveByte(inspectedOffset + 1, chunk.bytes[rel + 1]) << 8)
        : null;
    const u32Le =
      rel + 3 < chunk.bytes.length
        ? (b0 |
            (getEffectiveByte(inspectedOffset + 1, chunk.bytes[rel + 1]) << 8) |
            (getEffectiveByte(inspectedOffset + 2, chunk.bytes[rel + 2]) << 16) |
            (getEffectiveByte(inspectedOffset + 3, chunk.bytes[rel + 3]) << 24)) >>>
          0
        : null;
    return {
      offset: inspectedOffset,
      byte: b0,
      hex: toHexByte(b0),
      bin: b0.toString(2).padStart(8, "0"),
      ascii: toPrintableAscii(b0),
      u16Le,
      u32Le,
      isModified: pendingPatches.has(inspectedOffset),
    };
  }, [inspectedOffset, chunk, getEffectiveByte, pendingPatches]);

  const rangeStart = chunk ? chunk.offset : 0;
  const rangeEnd =
    chunk && chunk.bytes.length > 0 ? chunk.offset + chunk.bytes.length - 1 : 0;

  return (
    <div
      className="md3-hex-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`HEX-редактор: ${fileName}`}
    >
      <style>{HEX_EDITOR_STYLES}</style>

      <div className="md3-hex-shell">
        {/* Top App Bar */}
        <header className="md3-hex-header">
          <div className="md3-hex-header-start">
            <div className="md3-hex-avatar" aria-hidden="true">
              <Binary size={20} strokeWidth={2} />
            </div>
            <div className="md3-hex-title-area">
              <div className="md3-hex-title-row">
                <h2 className="md3-hex-title" title={fileName}>
                  {fileName}
                </h2>
                <span className="md3-hex-badge md3-hex-badge--primary md3-hex-mono">
                  HEX · {bytesPerRow}Б
                </span>
                {pendingPatches.size > 0 && (
                  <span className="md3-hex-badge md3-hex-badge--dirty md3-hex-mono">
                    {pendingPatches.size}
                  </span>
                )}
              </div>
              <div className="md3-hex-subtitle md3-hex-mono" title={path}>
                <span className="md3-hex-path">{path}</span>
                {chunk && (
                  <span className="md3-hex-total">
                    {formatBytes(totalSize)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="md3-hex-header-actions">
            {pendingPatches.size > 0 && (
              <button
                type="button"
                className="md3-hex-icon-btn"
                title="Сбросить несохранённые патчи"
                aria-label="Сбросить патчи"
                disabled={saving}
                onClick={() => {
                  setPendingPatches(new Map());
                  setEditingOffset(null);
                  onNotify("info", "Несохранённые патчи сброшены");
                }}
              >
                <RotateCcw size={18} strokeWidth={2} />
              </button>
            )}
            <button
              type="button"
              className="md3-hex-filled-btn"
              disabled={saving || pendingPatches.size === 0}
              onClick={() => void handleSavePatches()}
              title="Сохранить патчи (Ctrl+S)"
            >
              <Save size={16} strokeWidth={2} />
              <span className="md3-hex-save-label">
                {saving ? "Сохранение…" : `Сохранить (${pendingPatches.size})`}
              </span>
            </button>
            <button
              type="button"
              className="md3-hex-icon-btn"
              aria-label="Закрыть HEX-редактор"
              title="Закрыть (Esc)"
              disabled={saving}
              onClick={requestClose}
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Discard Guard Banner */}
        {confirmDiscard && (
          <div className="md3-hex-banner" role="alert">
            <span>
              Есть несохранённые HEX-патчи ({pendingPatches.size} Б). Закрыть без
              сохранения?
            </span>
            <div className="md3-hex-banner-actions">
              <button
                type="button"
                className="md3-hex-tonal-btn"
                onClick={() => setConfirmDiscard(false)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-hex-danger-btn"
                onClick={onClose}
              >
                Закрыть без сохранения
              </button>
            </div>
          </div>
        )}

        {/* Toolbar: Jump, Pagination & Search */}
        <section className="md3-hex-toolbar" aria-label="Навигация и поиск HEX">
          <div className="md3-hex-toolbar-row">
            {/* Jump to Offset */}
            <form className="md3-hex-jump-form" onSubmit={handleJumpSubmit}>
              <input
                id="md3-hex-offset-input"
                type="text"
                className="md3-hex-input md3-hex-input--sm md3-hex-mono"
                aria-label="Перейти к смещению"
                placeholder="0x0 / 256"
                value={jumpInput}
                onChange={(e) => setJumpInput(e.target.value)}
              />
              <button
                type="submit"
                className="md3-hex-tonal-btn"
                disabled={loading || totalSize === 0}
                title="Перейти к смещению"
              >
                <CornerDownLeft size={15} strokeWidth={2} />
                <span className="md3-hex-btn-text-hide-xs">Перейти</span>
              </button>
            </form>

            {/* Pagination */}
            <div className="md3-hex-pagination">
              <button
                type="button"
                className="md3-hex-icon-btn md3-hex-icon-btn--tonal"
                disabled={!canPrev || loading}
                onClick={() => void loadChunk(Math.max(0, pageOffset - PAGE_SIZE))}
                aria-label="Предыдущая страница"
                title="Предыдущие 512 Б"
              >
                <ChevronLeft size={18} strokeWidth={2} />
              </button>
              <span className="md3-hex-page-info md3-hex-mono">
                {currentPageIndex + 1}/{totalPages}
                {chunk && chunk.bytes.length > 0 && (
                  <span className="md3-hex-page-range">
                    {" "}
                    · 0x{toHexOffset(rangeStart)}–{toHexOffset(rangeEnd)}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="md3-hex-icon-btn md3-hex-icon-btn--tonal"
                disabled={!canNext || loading}
                onClick={() => void loadChunk(pageOffset + PAGE_SIZE)}
                aria-label="Следующая страница"
                title="Следующие 512 Б"
              >
                <ChevronRight size={18} strokeWidth={2} />
              </button>
            </div>
          </div>

          {/* Search Row */}
          <form
            className="md3-hex-search-row"
            onSubmit={(e) => void handleSearchSubmit(e)}
          >
            <div className="md3-hex-segmented" role="group" aria-label="Режим поиска">
              <button
                type="button"
                className={`md3-hex-seg-btn ${searchIsHex ? "is-active" : ""}`}
                onClick={() => setSearchIsHex(true)}
              >
                HEX
              </button>
              <button
                type="button"
                className={`md3-hex-seg-btn ${!searchIsHex ? "is-active" : ""}`}
                onClick={() => setSearchIsHex(false)}
              >
                ASCII
              </button>
            </div>

            <input
              type="text"
              className="md3-hex-input md3-hex-mono"
              placeholder={
                searchIsHex
                  ? "50 4B 03 04 / 7F454C46"
                  : "ASCII строка…"
              }
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />

            <button
              type="submit"
              className="md3-hex-tonal-btn"
              disabled={searching || !searchQuery.trim()}
              aria-label="Найти в файле"
            >
              <Search size={15} strokeWidth={2} />
              <span className="md3-hex-btn-text-hide-xs">
                {searching ? "Поиск…" : "Найти"}
              </span>
            </button>

            {searchHits !== null && (
              <button
                type="button"
                className="md3-hex-icon-btn"
                title="Очистить результаты поиска"
                aria-label="Очистить результаты поиска"
                onClick={() => {
                  setSearchHits(null);
                  setHighlightOffset(null);
                }}
              >
                <X size={16} strokeWidth={2} />
              </button>
            )}
          </form>

          {/* Search Hit Chips */}
          {searchHits !== null && (
            <div className="md3-hex-hits-bar">
              <span className="md3-hex-hits-label">
                {searchHits.length > 0
                  ? `Найдено (${searchHits.length}${
                      searchHits.length >= SEARCH_MAX_HITS ? "+" : ""
                    }):`
                  : "Совпадений не найдено"}
              </span>
              {searchHits.length > 0 && (
                <div className="md3-hex-hits-chips">
                  {searchHits.map((hitOffset) => {
                    const isActive = highlightOffset === hitOffset;
                    return (
                      <button
                        key={hitOffset}
                        type="button"
                        className={`md3-hex-hit-chip md3-hex-mono ${
                          isActive ? "is-active" : ""
                        }`}
                        onClick={() => void jumpToAbsoluteOffset(hitOffset)}
                      >
                        0x{toHexOffset(hitOffset)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Main Responsive Grid (8 bytes/row on < 560px, 16 bytes/row on >= 560px) */}
        <main className="md3-hex-body">
          {loading && (
            <div className="md3-hex-state">
              <div className="md3-hex-spinner" aria-hidden="true" />
              <span>Загрузка блока 512 Б…</span>
            </div>
          )}

          {!loading && loadError && (
            <div className="md3-hex-state md3-hex-state--error">
              <p>{loadError}</p>
              <button
                type="button"
                className="md3-hex-tonal-btn"
                onClick={() => void loadChunk(pageOffset)}
              >
                Повторить
              </button>
            </div>
          )}

          {!loading && !loadError && chunk && chunk.bytes.length === 0 && (
            <div className="md3-hex-state">
              <span>Файл пуст (0 байт).</span>
            </div>
          )}

          {!loading && !loadError && chunk && chunk.bytes.length > 0 && (
            <div
              className={`md3-hex-grid-scroll md3-hex-mono ${
                isNarrow ? "is-narrow" : "is-wide"
              }`}
            >
              <div className="md3-hex-grid">
                {/* Column Header */}
                <div
                  className="md3-hex-row md3-hex-row--head"
                  aria-hidden="true"
                >
                  <div className="md3-hex-offset-col">OFFSET</div>
                  <div className="md3-hex-bytes-col">
                    {Array.from({ length: bytesPerRow }, (_, i) => (
                      <span
                        key={i}
                        className={`md3-hex-col-hdr ${
                          i === midGapIndex ? "md3-hex-mid-gap" : ""
                        }`}
                      >
                        {toHexByte(i)}
                      </span>
                    ))}
                  </div>
                  <div className="md3-hex-ascii-col md3-hex-ascii-hdr">
                    ASCII
                  </div>
                </div>

                {/* Data Rows */}
                {rows.map((row) => (
                  <div key={row.rowOffset} className="md3-hex-row">
                    <div className="md3-hex-offset-col">
                      {toHexOffset(row.rowOffset)}
                    </div>

                    {/* Hex Byte Cells (8 or 16) */}
                    <div className="md3-hex-bytes-col">
                      {Array.from({ length: bytesPerRow }, (_, colIdx) => {
                        const hasByte = colIdx < row.bytes.length;
                        if (!hasByte) {
                          return (
                            <span
                              key={colIdx}
                              className={`md3-hex-byte md3-hex-byte--empty ${
                                colIdx === midGapIndex ? "md3-hex-mid-gap" : ""
                              }`}
                            />
                          );
                        }

                        const absOffset = row.rowOffset + colIdx;
                        const effectiveVal = getEffectiveByte(
                          absOffset,
                          row.bytes[colIdx],
                        );
                        const isEditing = editingOffset === absOffset;
                        const isModified = pendingPatches.has(absOffset);
                        const isHighlighted =
                          highlightOffset === absOffset || hitSet.has(absOffset);
                        const isSelected = selectedOffset === absOffset;
                        const isHovered = hoveredOffset === absOffset;

                        const cellClass = [
                          "md3-hex-byte",
                          colIdx === midGapIndex ? "md3-hex-mid-gap" : "",
                          isModified ? "is-modified" : "",
                          isHighlighted ? "is-hit" : "",
                          isSelected ? "is-selected" : "",
                          isHovered ? "is-hovered" : "",
                          effectiveVal === 0 && !isModified ? "is-zero" : "",
                        ]
                          .filter(Boolean)
                          .join(" ");

                        if (isEditing) {
                          return (
                            <input
                              key={colIdx}
                              ref={inlineInputRef}
                              type="text"
                              inputMode="text"
                              maxLength={2}
                              className={`md3-hex-byte-input md3-hex-mono ${
                                colIdx === midGapIndex ? "md3-hex-mid-gap" : ""
                              }`}
                              aria-label={`Редактировать байт 0x${toHexOffset(absOffset)}`}
                              value={editDraft}
                              onChange={(e) => {
                                const filtered = e.target.value
                                  .replace(/[^0-9a-fA-F]/g, "")
                                  .toUpperCase()
                                  .slice(0, 2);
                                setEditDraft(filtered);
                              }}
                              onKeyDown={(e) => handleInlineKeyDown(e, absOffset)}
                              onBlur={() => {
                                commitInlineValue(absOffset, editDraft);
                                setEditingOffset((cur) =>
                                  cur === absOffset ? null : cur,
                                );
                              }}
                            />
                          );
                        }

                        return (
                          <button
                            key={colIdx}
                            type="button"
                            className={cellClass}
                            title={`0x${toHexOffset(absOffset)} = 0x${toHexByte(
                              effectiveVal,
                            )} (${effectiveVal}) — нажмите для правки`}
                            onMouseEnter={() => setHoveredOffset(absOffset)}
                            onMouseLeave={() => setHoveredOffset(null)}
                            onClick={() => openCellEditor(absOffset, effectiveVal)}
                          >
                            {toHexByte(effectiveVal)}
                          </button>
                        );
                      })}
                    </div>

                    {/* Synced ASCII Column (8 or 16 chars) */}
                    <div className="md3-hex-ascii-col">
                      {row.bytes.map((diskByte, colIdx) => {
                        const absOffset = row.rowOffset + colIdx;
                        const effectiveVal = getEffectiveByte(absOffset, diskByte);
                        const ch = toPrintableAscii(effectiveVal);
                        const isModified = pendingPatches.has(absOffset);
                        const isHighlighted =
                          highlightOffset === absOffset || hitSet.has(absOffset);
                        const isSelected = selectedOffset === absOffset;
                        const isHovered = hoveredOffset === absOffset;

                        const asciiClass = [
                          "md3-hex-ascii-char",
                          isModified ? "is-modified" : "",
                          isHighlighted ? "is-hit" : "",
                          isSelected ? "is-selected" : "",
                          isHovered ? "is-hovered" : "",
                          ch === "." && effectiveVal !== 0x2e ? "is-dot" : "",
                        ]
                          .filter(Boolean)
                          .join(" ");

                        return (
                          <span
                            key={colIdx}
                            className={asciiClass}
                            onMouseEnter={() => setHoveredOffset(absOffset)}
                            onMouseLeave={() => setHoveredOffset(null)}
                            onClick={() => openCellEditor(absOffset, effectiveVal)}
                          >
                            {ch}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </main>

        {/* Bottom Byte Inspector Status Bar */}
        <footer className="md3-hex-statusbar md3-hex-mono">
          {inspectedDetails ? (
            <div className="md3-hex-inspector">
              <span>
                Off: <strong>0x{toHexOffset(inspectedDetails.offset)}</strong>
              </span>
              <span>
                HEX: <strong>0x{inspectedDetails.hex}</strong>
              </span>
              <span>
                DEC: <strong>{inspectedDetails.byte}</strong>
              </span>
              <span>
                BIN: <strong>{inspectedDetails.bin}</strong>
              </span>
              <span>
                ASCII: <strong>{inspectedDetails.ascii}</strong>
              </span>
              {inspectedDetails.u16Le !== null && (
                <span>
                  u16: <strong>{inspectedDetails.u16Le}</strong>
                </span>
              )}
              {inspectedDetails.u32Le !== null && (
                <span>
                  u32: <strong>{inspectedDetails.u32Le}</strong>
                </span>
              )}
              {inspectedDetails.isModified && (
                <span className="md3-hex-mod-tag">изменён</span>
              )}
            </div>
          ) : (
            <span>
              Нажмите на байт для правки · 512 Б/стр. · {bytesPerRow} Б/строку
            </span>
          )}
        </footer>
      </div>
    </div>
  );
}

const HEX_EDITOR_STYLES = `
.md3-hex-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent);
  display: flex;
  align-items: stretch;
  justify-content: center;
  font-family: var(--font-sans);
}

.md3-hex-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-hex-shell {
  width: 100%;
  max-width: 100vw;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface);
  color: var(--md-sys-color-on-surface);
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
  overflow: hidden;
}

.md3-hex-header {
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

.md3-hex-header-start {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-hex-avatar {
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

.md3-hex-title-area {
  min-width: 0;
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md3-hex-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.md3-hex-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-hex-subtitle {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
}

.md3-hex-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.md3-hex-total {
  flex-shrink: 0;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-hex-badge {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.3;
}

.md3-hex-badge--primary {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-hex-badge--dirty {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-hex-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.md3-hex-tonal-btn,
.md3-hex-outlined-btn,
.md3-hex-filled-btn,
.md3-hex-danger-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  white-space: nowrap;
  flex-shrink: 0;
  transition: filter 0.14s ease, background-color 0.14s ease;
}

.md3-hex-tonal-btn {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-hex-outlined-btn {
  background: transparent;
  border-color: var(--md-sys-color-outline);
  color: var(--md-sys-color-on-surface);
}

.md3-hex-filled-btn {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-hex-danger-btn {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.md3-hex-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 40px;
  min-height: 40px;
  padding: 0;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.md3-hex-icon-btn--tonal {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.md3-hex-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-hex-tonal-btn:hover:not(:disabled),
.md3-hex-outlined-btn:hover:not(:disabled),
.md3-hex-filled-btn:hover:not(:disabled),
.md3-hex-danger-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.md3-hex-tonal-btn:disabled,
.md3-hex-outlined-btn:disabled,
.md3-hex-filled-btn:disabled,
.md3-hex-danger-btn:disabled,
.md3-hex-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

/* Discard Banner */
.md3-hex-banner {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  font-size: 12.5px;
}

.md3-hex-banner-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* Toolbar */
.md3-hex-toolbar {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-hex-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.md3-hex-jump-form {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 140px;
}

.md3-hex-input {
  flex: 1 1 0;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  outline: none;
}

.md3-hex-input--sm {
  max-width: 140px;
}

.md3-hex-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-hex-pagination {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.md3-hex-page-info {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
}

.md3-hex-search-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.md3-hex-segmented {
  display: inline-flex;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  overflow: hidden;
  background: var(--md-sys-color-surface-container);
  flex-shrink: 0;
}

.md3-hex-seg-btn {
  min-height: 34px;
  padding: 0 11px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-sans);
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
}

.md3-hex-seg-btn.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-hex-hits-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.md3-hex-hits-label {
  flex-shrink: 0;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-hex-hits-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  min-width: 0;
  padding-bottom: 2px;
}

.md3-hex-hit-chip {
  flex-shrink: 0;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.md3-hex-hit-chip:hover {
  border-color: var(--md-sys-color-primary);
}

.md3-hex-hit-chip.is-active {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  border-color: var(--md-sys-color-primary);
}

/* Body & Hex Grid */
.md3-hex-body {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-lowest);
}

.md3-hex-state {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--md-sys-color-on-surface-variant);
  text-align: center;
}

.md3-hex-state--error {
  color: var(--md-sys-color-error);
}

.md3-hex-spinner {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2.5px solid var(--md-sys-color-outline-variant);
  border-top-color: var(--md-sys-color-primary);
  animation: md3-hex-spin 0.8s linear infinite;
}

@keyframes md3-hex-spin {
  to {
    transform: rotate(360deg);
  }
}

.md3-hex-grid-scroll {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  padding: 8px 14px 14px;
}

.md3-hex-grid {
  display: inline-flex;
  flex-direction: column;
  min-width: 100%;
  gap: 2px;
}

.md3-hex-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 2px 6px;
  border-radius: var(--md-sys-shape-corner-xs);
}

.md3-hex-row:not(.md3-hex-row--head):hover {
  background: var(--md-sys-color-surface-container-low);
}

.md3-hex-row--head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  padding: 6px;
  margin-bottom: 4px;
  font-size: 11px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface-variant);
  letter-spacing: 0.04em;
}

.md3-hex-offset-col {
  flex-shrink: 0;
  width: 78px;
  font-size: 12.5px;
  color: var(--md-sys-color-primary);
  opacity: 0.9;
  user-select: none;
}

.md3-hex-row--head .md3-hex-offset-col {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 1;
}

.md3-hex-bytes-col {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.md3-hex-col-hdr {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  text-align: center;
}

.md3-hex-mid-gap {
  margin-left: 10px;
}

.md3-hex-byte {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--md-sys-shape-corner-xs);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-family: inherit;
  font-size: 12.5px;
  cursor: pointer;
  transition: background-color 0.1s ease, border-color 0.1s ease;
}

.md3-hex-byte--empty {
  cursor: default;
  pointer-events: none;
}

.md3-hex-byte.is-zero {
  opacity: 0.48;
}

.md3-hex-byte.is-hovered,
.md3-hex-byte:hover {
  background: var(--md-sys-color-surface-container-highest);
  opacity: 1;
}

.md3-hex-byte.is-selected {
  border-color: var(--md-sys-color-primary);
  opacity: 1;
}

.md3-hex-byte.is-hit {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: var(--md-sys-color-primary);
  font-weight: 700;
  opacity: 1;
}

.md3-hex-byte.is-modified {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  border-color: var(--md-sys-color-tertiary);
  font-weight: 700;
  opacity: 1;
}

.md3-hex-byte-input {
  width: 26px;
  height: 26px;
  padding: 0;
  text-align: center;
  border-radius: var(--md-sys-shape-corner-xs);
  border: 2px solid var(--md-sys-color-primary);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-size: 12.5px;
  font-weight: 700;
  outline: none;
}

.md3-hex-ascii-col {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding-left: 12px;
  border-left: 1px solid var(--md-sys-color-outline-variant);
  letter-spacing: 0;
}

.md3-hex-ascii-hdr {
  border-left-color: transparent;
}

.md3-hex-ascii-char {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 11px;
  height: 24px;
  border-radius: 3px;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.md3-hex-ascii-char.is-dot {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.45;
}

.md3-hex-ascii-char.is-hovered {
  background: var(--md-sys-color-surface-container-highest);
  opacity: 1;
}

.md3-hex-ascii-char.is-selected {
  outline: 1px solid var(--md-sys-color-primary);
  opacity: 1;
}

.md3-hex-ascii-char.is-hit {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 700;
  opacity: 1;
}

.md3-hex-ascii-char.is-modified {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-weight: 700;
  opacity: 1;
}

/* Narrow Phone Mode (< 560px): 8 bytes per row fitting 390px edge-to-edge with zero horizontal scroll */
.md3-hex-grid-scroll.is-narrow {
  padding: 6px 6px 12px;
  overflow-x: hidden;
  overflow-y: auto;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-grid {
  display: flex;
  width: 100%;
  min-width: 0;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) 86px;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 2px 4px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-row--head {
  padding: 6px 4px;
  font-size: 10px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-offset-col {
  width: 56px;
  font-size: 10.5px;
  letter-spacing: -0.02em;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-bytes-col {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  gap: 2px;
  min-width: 0;
  width: 100%;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-mid-gap {
  margin-left: 0;
  position: relative;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-col-hdr {
  width: 100%;
  font-size: 10px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-byte {
  width: 100%;
  min-width: 0;
  height: 30px;
  font-size: 11px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-byte-input {
  width: 100%;
  min-width: 0;
  height: 30px;
  font-size: 11px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-ascii-col {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  width: 86px;
  padding-left: 6px;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-ascii-hdr {
  display: flex;
  align-items: center;
}

.md3-hex-grid-scroll.is-narrow .md3-hex-ascii-char {
  width: 100%;
  height: 26px;
  font-size: 11px;
}

/* Status Bar / Byte Inspector */
.md3-hex-statusbar {
  flex-shrink: 0;
  padding: 8px 12px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11px;
}

.md3-hex-inspector {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}

.md3-hex-inspector strong {
  color: var(--md-sys-color-on-surface);
}

.md3-hex-mod-tag {
  padding: 1px 7px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-weight: 700;
}

@media (max-width: 680px) {
  .md3-hex-header {
    padding: 6px 8px 6px 12px;
    gap: 6px;
  }

  .md3-hex-avatar {
    width: 34px;
    height: 34px;
  }

  .md3-hex-icon-btn {
    min-width: 44px;
    min-height: 44px;
  }

  .md3-hex-filled-btn,
  .md3-hex-tonal-btn,
  .md3-hex-outlined-btn,
  .md3-hex-danger-btn {
    min-height: 40px;
    padding: 0 12px;
  }

  .md3-hex-toolbar {
    padding: 8px 10px;
    gap: 6px;
  }

  .md3-hex-input {
    height: 40px;
  }

  .md3-hex-seg-btn {
    min-height: 38px;
    padding: 0 10px;
  }
}

@media (max-width: 480px) {
  .md3-hex-page-range {
    display: none;
  }

  .md3-hex-btn-text-hide-xs {
    display: none;
  }

  .md3-hex-save-label {
    font-size: 12px;
  }
}
`;

export default HexEditorModal;
