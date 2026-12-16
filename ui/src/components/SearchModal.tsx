import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Binary,
  Check,
  ChevronRight,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileText,
  Folder,
  Image as ImageIcon,
  Link2,
  Package,
  Regex,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { search_entries } from "../api";
import type { SearchHit, SearchQuery } from "../types";
import {
  formatApiError,
  formatBytes,
  formatDate,
  getFileCategory,
  pluralizeRu,
  type FileCategory,
} from "../utils/format";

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

function renderHitCategoryIcon(
  category: FileCategory,
  isSymlink?: boolean,
  extension?: string | null,
) {
  if (isSymlink) return <Link2 size={17} strokeWidth={2} />;
  const ext = (extension || "").toLowerCase().replace(/^\./, "");
  if (ext === "apk" || ext === "aab") {
    return <Package size={17} strokeWidth={2} />;
  }
  switch (category) {
    case "folder":
      return <Folder size={17} strokeWidth={2} />;
    case "archive":
      return <FileArchive size={17} strokeWidth={2} />;
    case "code":
      return <FileCode2 size={17} strokeWidth={2} />;
    case "config":
      return <FileCog size={17} strokeWidth={2} />;
    case "image":
      return <ImageIcon size={17} strokeWidth={2} />;
    case "binary":
      return <Binary size={17} strokeWidth={2} />;
    case "text":
      return <FileText size={17} strokeWidth={2} />;
    default:
      return <File size={17} strokeWidth={2} />;
  }
}

const STYLE_ID = "rs-search-modal-md3";

const MODAL_CSS = `
.srch-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
}
.srch-dialog {
  width: 100%;
  max-width: 880px;
  max-height: 92dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}
.srch-topbar {
  flex-shrink: 0;
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: calc(6px + env(safe-area-inset-top)) 12px 6px 8px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.srch-topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 0;
}
.srch-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}
.srch-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.srch-title-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  flex-shrink: 0;
}
.srch-title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.srch-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srch-subtitle {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srch-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
}
.srch-primary-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}
.srch-primary-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.srch-body {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px calc(16px + env(safe-area-inset-bottom));
  overflow-y: auto;
  overflow-x: hidden;
}
.srch-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.srch-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.srch-size-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 112px;
  gap: 10px;
}
.srch-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.srch-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.srch-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.srch-input {
  width: 100%;
  min-width: 0;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 13px;
  outline: none;
}
.srch-input:focus {
  border-color: var(--md-sys-color-primary);
}
.srch-input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}
.srch-toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.srch-toggle-chip.is-active {
  background: var(--md-sys-color-secondary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-secondary-container);
}
.srch-size-combo {
  display: flex;
  gap: 6px;
  min-width: 0;
}
.srch-size-num {
  flex: 1 1 0;
  min-width: 0;
  height: 38px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 13px;
  outline: none;
}
.srch-size-num:focus {
  border-color: var(--md-sys-color-primary);
}
.srch-select {
  height: 38px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.srch-unit-select {
  width: 62px;
  flex-shrink: 0;
}
.srch-actions-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}
.srch-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.srch-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.srch-filter-chip.is-active {
  background: var(--md-sys-color-secondary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-secondary-container);
}
.srch-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.srch-text-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}
.srch-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
  line-height: 1.4;
}
.srch-results-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.srch-results-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.srch-results-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}
.srch-count-badge {
  padding: 2px 10px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.srch-time-badge {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
}
.srch-results-list {
  flex: 1 1 200px;
  min-height: 160px;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--md-sys-shape-corner-lg);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
}
.srch-empty {
  padding: 32px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
}
.srch-hit-row {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  text-align: left;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.srch-hit-row:hover {
  background: var(--md-sys-color-surface-container);
  border-color: var(--md-sys-color-outline);
}
.srch-hit-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-width: 0;
}
.srch-hit-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}
.srch-hit-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-primary);
  flex-shrink: 0;
}
.srch-hit-icon--folder {
  color: var(--rs-folder, var(--md-sys-color-primary));
}
.srch-hit-icon--apk {
  color: var(--rs-apk, var(--md-sys-color-tertiary));
}
.srch-hit-icon--archive {
  color: var(--rs-archive, var(--md-sys-color-secondary));
}
.srch-hit-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 0;
}
.srch-hit-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srch-hit-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srch-hit-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.srch-hit-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
}
.srch-hit-size {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.srch-hit-date {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--md-sys-color-on-surface-variant);
}
.srch-hit-chevron {
  color: var(--md-sys-color-on-surface-variant);
  flex-shrink: 0;
}
.srch-snippet {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 9px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  overflow: hidden;
}
.srch-line-pill {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--md-sys-shape-corner-xs);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  font-weight: 700;
}
.srch-snippet-code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-width: 0;
}
.srch-advanced-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.srch-advanced-toggle.is-open {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: var(--md-sys-color-outline);
}

@media (max-width: 639px) {
  .srch-backdrop {
    padding: 0;
  }
  .srch-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background: var(--md-sys-color-surface);
  }
  .srch-title-badge {
    display: none;
  }
  .srch-body {
    padding: 12px 12px calc(16px + env(safe-area-inset-bottom));
    gap: 10px;
  }
  .srch-card {
    padding: 12px;
  }
  .srch-two-col {
    grid-template-columns: minmax(0, 1fr);
  }
  .srch-size-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .srch-size-grid > :last-child {
    grid-column: 1 / -1;
  }
  .srch-hit-date {
    display: none;
  }
}
`;

function ensureModalStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = MODAL_CSS;
  document.head.appendChild(style);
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
  const [showAdvanced, setShowAdvanced] = useState(true);

  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    ensureModalStyles();
  }, []);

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

  const activeAdvancedCount =
    (contentQuery.trim() ? 1 : 0) +
    (hexQuery.trim() ? 1 : 0) +
    (minSizeVal.trim() ? 1 : 0) +
    (maxSizeVal.trim() ? 1 : 0) +
    (includeHidden ? 1 : 0) +
    (includeArchives ? 1 : 0);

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
      if (results.length > 0 && window.innerWidth < 640) {
        setShowAdvanced(false);
      }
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
      className="srch-backdrop"
      onClick={onClose}
    >
      <div className="srch-dialog" onClick={(e) => e.stopPropagation()}>
        {/* 48px MD3 Full-Screen Dialog Top App Bar */}
        <header className="srch-topbar">
          <div className="srch-topbar-left">
            <button
              type="button"
              aria-label="Закрыть"
              onClick={onClose}
              className="srch-icon-btn"
            >
              <X size={20} strokeWidth={2} />
            </button>
            <span className="srch-title-badge" aria-hidden="true">
              <Search size={17} strokeWidth={2} />
            </span>
            <div className="srch-title-block">
              <h2 className="srch-title">Поиск</h2>
              <span className="srch-subtitle">{searchRoot || rootPath}</span>
            </div>
          </div>

          <button
            type="submit"
            form="rs-search-form"
            disabled={searching}
            className="srch-primary-btn"
          >
            <Search size={15} strokeWidth={2.2} />
            <span>{searching ? "Поиск…" : "Найти"}</span>
          </button>
        </header>

        {/* Scrollable Body */}
        <div className="srch-body">
          <form
            id="rs-search-form"
            onSubmit={(e) => void handleSearch(e)}
            className="srch-card"
          >
            {/* Primary Name + Root */}
            <div className="srch-two-col">
              <div className="srch-field">
                <div className="srch-field-head">
                  <label htmlFor="search-name-input" className="srch-label">
                    Имя файла / маска
                  </label>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useRegex}
                    disabled={searching}
                    onClick={() => setUseRegex((v) => !v)}
                    className={`srch-toggle-chip ${useRegex ? "is-active" : ""}`}
                  >
                    <Regex size={13} strokeWidth={2} />
                    <span>Regex</span>
                  </button>
                </div>
                <input
                  id="search-name-input"
                  ref={nameInputRef}
                  type="text"
                  value={namePattern}
                  disabled={searching}
                  onChange={(e) => setNamePattern(e.target.value)}
                  placeholder={
                    useRegex
                      ? "^classes\\d*\\.dex$"
                      : "*.xml, *.apk, manifest"
                  }
                  className="srch-input"
                />
              </div>

              <div className="srch-field">
                <label htmlFor="search-root-input" className="srch-label">
                  Где искать
                </label>
                <input
                  id="search-root-input"
                  type="text"
                  value={searchRoot}
                  disabled={searching}
                  onChange={(e) => setSearchRoot(e.target.value)}
                  placeholder="/storage/emulated/0"
                  className="srch-input"
                />
              </div>
            </div>

            {showAdvanced && (
              <>
                {/* Content & HEX queries */}
                <div className="srch-two-col">
                  <div className="srch-field">
                    <label
                      htmlFor="search-content-input"
                      className="srch-label"
                    >
                      Текст внутри файлов
                    </label>
                    <input
                      id="search-content-input"
                      type="text"
                      value={contentQuery}
                      disabled={searching}
                      onChange={(e) => setContentQuery(e.target.value)}
                      placeholder="Строка или фрагмент кода…"
                      className="srch-input"
                    />
                  </div>

                  <div className="srch-field">
                    <label htmlFor="search-hex-input" className="srch-label">
                      HEX-последовательность байт
                    </label>
                    <input
                      id="search-hex-input"
                      type="text"
                      value={hexQuery}
                      disabled={searching}
                      onChange={(e) => setHexQuery(e.target.value)}
                      placeholder="50 4B 03 04 или 6465780A"
                      className="srch-input"
                    />
                  </div>
                </div>

                {/* Size bounds & Max Results */}
                <div className="srch-size-grid">
                  <div className="srch-field">
                    <label htmlFor="search-min-size" className="srch-label">
                      Мин. размер
                    </label>
                    <div className="srch-size-combo">
                      <input
                        id="search-min-size"
                        type="number"
                        min={0}
                        step="any"
                        value={minSizeVal}
                        disabled={searching}
                        onChange={(e) => setMinSizeVal(e.target.value)}
                        placeholder="0"
                        className="srch-size-num"
                      />
                      <select
                        aria-label="Единица минимального размера"
                        value={minSizeUnit}
                        disabled={searching}
                        onChange={(e) =>
                          setMinSizeUnit(e.target.value as SizeUnit)
                        }
                        className="srch-select srch-unit-select"
                      >
                        {SIZE_UNIT_LABELS.map((u) => (
                          <option key={u.value} value={u.value}>
                            {u.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="srch-field">
                    <label htmlFor="search-max-size" className="srch-label">
                      Макс. размер
                    </label>
                    <div className="srch-size-combo">
                      <input
                        id="search-max-size"
                        type="number"
                        min={0}
                        step="any"
                        value={maxSizeVal}
                        disabled={searching}
                        onChange={(e) => setMaxSizeVal(e.target.value)}
                        placeholder="∞"
                        className="srch-size-num"
                      />
                      <select
                        aria-label="Единица максимального размера"
                        value={maxSizeUnit}
                        disabled={searching}
                        onChange={(e) =>
                          setMaxSizeUnit(e.target.value as SizeUnit)
                        }
                        className="srch-select srch-unit-select"
                      >
                        {SIZE_UNIT_LABELS.map((u) => (
                          <option key={u.value} value={u.value}>
                            {u.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="srch-field">
                    <label htmlFor="search-limit-select" className="srch-label">
                      Лимит
                    </label>
                    <select
                      id="search-limit-select"
                      value={maxResults}
                      disabled={searching}
                      onChange={(e) => setMaxResults(Number(e.target.value))}
                      className="srch-select"
                    >
                      {RESULT_LIMITS.map((limit) => (
                        <option key={limit} value={limit}>
                          до {limit}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}

            {/* Toggles & Filter Strip */}
            <div className="srch-actions-row">
              <div className="srch-chips">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className={`srch-advanced-toggle ${showAdvanced ? "is-open" : ""}`}
                >
                  <SlidersHorizontal size={13} strokeWidth={2} />
                  <span>
                    Фильтры
                    {activeAdvancedCount > 0 ? ` (${activeAdvancedCount})` : ""}
                  </span>
                </button>

                {showAdvanced && (
                  <>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={includeHidden}
                      disabled={searching}
                      onClick={() => setIncludeHidden((v) => !v)}
                      className={`srch-filter-chip ${includeHidden ? "is-active" : ""}`}
                    >
                      {includeHidden && <Check size={13} strokeWidth={2.5} />}
                      <span>Скрытые</span>
                    </button>

                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={includeArchives}
                      disabled={searching}
                      onClick={() => setIncludeArchives((v) => !v)}
                      className={`srch-filter-chip ${includeArchives ? "is-active" : ""}`}
                    >
                      {includeArchives && <Check size={13} strokeWidth={2.5} />}
                      <span>В архивах (ZIP/APK)</span>
                    </button>
                  </>
                )}
              </div>

              <button
                type="button"
                disabled={searching}
                onClick={handleReset}
                className="srch-text-btn"
              >
                <RotateCcw size={13} strokeWidth={2} />
                <span>Сбросить</span>
              </button>
            </div>
          </form>

          {error && (
            <div role="alert" className="srch-alert">
              <AlertTriangle
                size={16}
                strokeWidth={2}
                style={{ flexShrink: 0, marginTop: 1 }}
              />
              <span>{error}</span>
            </div>
          )}

          {/* Results Header */}
          <div className="srch-results-bar">
            <span className="srch-results-title">Результаты</span>
            <div className="srch-results-meta">
              {hasSearched && (
                <span className="srch-count-badge">
                  Найдено:{" "}
                  {pluralizeRu(hits.length, "объект", "объекта", "объектов")}
                </span>
              )}
              {elapsedMs !== null && (
                <span className="srch-time-badge">{elapsedMs} мс</span>
              )}
            </div>
          </div>

          {/* Results List */}
          <div className="srch-results-list">
            {searching ? (
              <div className="srch-empty">
                <Search size={22} strokeWidth={1.8} />
                <span>Выполняется поиск…</span>
              </div>
            ) : !hasSearched ? (
              <div className="srch-empty">
                <Search size={22} strokeWidth={1.8} />
                <span>
                  Задайте имя, текст, HEX-байты или фильтр по размеру и нажмите
                  «Найти».
                </span>
              </div>
            ) : hits.length === 0 ? (
              <div className="srch-empty">
                <span>По вашему запросу ничего не найдено.</span>
              </div>
            ) : (
              hits.map((hit, idx) => {
                const category = getFileCategory(hit.entry);
                const ext = (hit.entry.extension || "")
                  .toLowerCase()
                  .replace(/^\./, "");
                const isApk = ext === "apk" || ext === "aab";
                const iconTone =
                  category === "folder"
                    ? "srch-hit-icon--folder"
                    : isApk
                      ? "srch-hit-icon--apk"
                      : category === "archive"
                        ? "srch-hit-icon--archive"
                        : "";

                return (
                  <button
                    key={`${hit.entry.path}:${hit.matched_line ?? 0}:${idx}`}
                    type="button"
                    onClick={() => handleOpenHit(hit)}
                    className="srch-hit-row"
                  >
                    <div className="srch-hit-top">
                      <div className="srch-hit-main">
                        <span className={`srch-hit-icon ${iconTone}`} aria-hidden="true">
                          {renderHitCategoryIcon(
                            category,
                            hit.entry.is_symlink,
                            hit.entry.extension,
                          )}
                        </span>
                        <div className="srch-hit-text">
                          <span className="srch-hit-name">{hit.entry.name}</span>
                          <span className="srch-hit-path">{hit.entry.path}</span>
                        </div>
                      </div>

                      <div className="srch-hit-right">
                        <div className="srch-hit-meta">
                          <span className="srch-hit-size">
                            {hit.entry.is_dir
                              ? "Папка"
                              : formatBytes(hit.entry.size)}
                          </span>
                          <span className="srch-hit-date">
                            {formatDate(hit.entry.modified_unix)}
                          </span>
                        </div>
                        <ChevronRight
                          size={16}
                          strokeWidth={2}
                          className="srch-hit-chevron"
                          aria-hidden="true"
                        />
                      </div>
                    </div>

                    {(hit.matched_line !== null || hit.snippet) && (
                      <div className="srch-snippet">
                        {hit.matched_line !== null && (
                          <span className="srch-line-pill">
                            L{hit.matched_line}
                          </span>
                        )}
                        {hit.snippet && (
                          <code className="srch-snippet-code">
                            {hit.snippet}
                          </code>
                        )}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default SearchModal;
