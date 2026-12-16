import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  CornerDownLeft,
  CornerLeftUp,
  CornerUpLeft,
  Cpu,
  Database,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Film,
  Filter,
  Folder,
  FolderOpen,
  Globe,
  Link2,
  MoreVertical,
  Music,
  Package,
  RefreshCw,
  Search,
  SearchX,
  Type,
  X,
} from "lucide-react";
import type { FileEntry, PaneState, SortBy } from "../types";
import {
  formatBytes,
  getPathBasename,
  SORT_OPTIONS,
  splitBreadcrumbs,
  type BreadcrumbSegment,
} from "../utils/format";

export interface FilePaneProps {
  pane: PaneState;
  isActive: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  widthPercent: number;
  onActivate: () => void;
  onNavigate: (path: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onRefresh: () => void;
  onOpenEntry: (entry: FileEntry) => void;
  onOpenContextMenu: (entry: FileEntry) => void;
  onToggleSelect: (path: string) => void;
  onFilterChange: (query: string) => void;
  onSortChange: (sortBy: SortBy) => void;
  onToggleHidden: () => void;
}

type PathKind =
  | { kind: "local"; segments: BreadcrumbSegment[] }
  | {
      kind: "archive";
      archiveFilePath: string;
      archiveName: string;
      exitDir: string;
      isApk: boolean;
      segments: BreadcrumbSegment[];
    }
  | {
      kind: "network";
      connectionId: string;
      segments: BreadcrumbSegment[];
    };

type VisualBadgeKind =
  | "folder"
  | "apk"
  | "archive"
  | "dex"
  | "sqlite"
  | "code"
  | "image"
  | "audio"
  | "video"
  | "font"
  | "text"
  | "symlink"
  | "file";

const RS_PANE_STYLE_ID = "rs-file-pane-styles";

const RS_PANE_CSS = `
.rs-pane-pathbar {
  width: 100%;
  border-top: none;
  border-left: none;
  border-right: none;
  text-align: left;
  font-family: var(--font-sans);
}
.rs-pathbar-badge {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.rs-pathbar-badge--archive {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.rs-pathbar-badge--network {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.rs-pathbar-path {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1;
}
.rs-pathbar-prefix {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}
.rs-pathbar-leaf {
  flex: 0 0 auto;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: inherit;
}
.rs-pathbar-count {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 1px 5px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
}
.rs-pathbar-count.is-selected {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}
.rs-pathbar-chevron {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--md-sys-color-on-surface-variant);
  transition: transform 0.16s ease;
}
.rs-pathbar-chevron.is-open {
  transform: rotate(180deg);
  color: var(--md-sys-color-primary);
}
.rs-pane-loading {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  background: color-mix(in srgb, var(--md-sys-color-primary) 20%, transparent);
  pointer-events: none;
}
.rs-pane-loading::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  width: 40%;
  background: var(--md-sys-color-primary);
  border-radius: var(--md-sys-shape-corner-full);
  animation: rs-pane-indeterminate 1s ease-in-out infinite;
}
@keyframes rs-pane-indeterminate {
  0% { left: -42%; }
  100% { left: 105%; }
}
@keyframes rs-pane-spin {
  to { transform: rotate(360deg); }
}
.rs-pane-spin {
  animation: rs-pane-spin 0.8s linear infinite;
}
.rs-path-popover {
  position: absolute;
  top: 36px;
  left: 4px;
  right: 4px;
  z-index: 35;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  max-height: calc(100% - 44px);
  overflow-y: auto;
}
.rs-popover-nav {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}
.rs-popover-icon-btn {
  width: 30px;
  height: 30px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.rs-popover-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
}
.rs-popover-icon-btn:disabled {
  opacity: 0.36;
  cursor: default;
}
.rs-popover-icon-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
}
.rs-popover-exit-btn {
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}
.rs-popover-crumbs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  max-height: 82px;
  overflow-y: auto;
  padding: 5px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container);
  border: 1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 65%, transparent);
}
.rs-popover-crumb {
  max-width: 100%;
  height: 22px;
  padding: 0 6px;
  border: none;
  border-radius: var(--md-sys-shape-corner-xs);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rs-popover-crumb:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  color: var(--md-sys-color-on-surface);
}
.rs-popover-crumb.is-current {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 600;
}
.rs-popover-crumb-sep {
  font-size: 10px;
  color: var(--md-sys-color-outline);
  user-select: none;
}
.rs-popover-pathform {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 4px 0 8px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
}
.rs-popover-pathform:focus-within {
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-surface);
}
.rs-popover-pathform input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.rs-popover-pathform input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}
.rs-popover-pathgo {
  flex-shrink: 0;
  height: 24px;
  padding: 0 7px;
  border: none;
  border-radius: var(--md-sys-shape-corner-xs);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.rs-popover-pathgo:disabled {
  opacity: 0.4;
  cursor: default;
}
.rs-popover-filter {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
}
.rs-popover-filter:focus-within {
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-surface);
}
.rs-popover-filter input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
}
.rs-popover-filter input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}
.rs-popover-clear {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}
.rs-popover-sorts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}
.rs-popover-sort-chip {
  height: 28px;
  padding: 0 6px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rs-popover-sort-chip.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
  font-weight: 600;
}
.rs-filter-strip {
  flex-shrink: 0;
  height: 26px;
  min-height: 26px;
  padding: 0 6px 0 8px;
  display: flex;
  align-items: center;
  gap: 5px;
  background: color-mix(in srgb, var(--md-sys-color-secondary-container) 65%, var(--md-sys-color-surface));
  color: var(--md-sys-color-on-secondary-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  font-size: 11px;
}
.rs-filter-strip-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.rs-filter-strip-close {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: inherit;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}
.rs-file-row--parent {
  min-height: 44px;
}
.rs-file-icon-btn {
  position: relative;
}
.rs-file-name.is-dir {
  font-weight: 600;
}
.rs-symlink-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 14px;
  height: 14px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.rs-pane-error {
  margin: 8px 6px;
  padding: 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}
.rs-pane-error-head {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  word-break: break-word;
}
.rs-pane-retry-btn {
  align-self: flex-start;
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.rs-pane-empty {
  padding: 28px 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
}
.rs-pane-empty-btn {
  margin-top: 4px;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-primary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
`;

function ensurePaneStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(RS_PANE_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = RS_PANE_STYLE_ID;
  style.textContent = RS_PANE_CSS;
  document.head.appendChild(style);
}

function getParentDirectoryPath(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/") return "/";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slashIdx <= 0) return "/";
  const parent = trimmed.slice(0, slashIdx);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

function parsePanePath(fullPath: string): PathKind {
  if (!fullPath) {
    return { kind: "local", segments: [{ label: "/", path: "/" }] };
  }

  const archiveSep = fullPath.indexOf("!/");
  if (archiveSep !== -1) {
    const archiveFilePath = fullPath.slice(0, archiveSep);
    const innerRaw = fullPath.slice(archiveSep + 2).replace(/^\/+|\/+$/g, "");
    const archiveName = getPathBasename(archiveFilePath);
    const lowerName = archiveName.toLowerCase();
    const isApk =
      lowerName.endsWith(".apk") ||
      lowerName.endsWith(".aab") ||
      lowerName.endsWith(".xapk") ||
      lowerName.endsWith(".apks");
    const rootVirtual = `${archiveFilePath}!/`;
    const segments: BreadcrumbSegment[] = [
      { label: archiveName, path: rootVirtual },
    ];
    if (innerRaw) {
      const parts = innerRaw.split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        segments.push({ label: part, path: `${archiveFilePath}!/${acc}` });
      }
    }
    return {
      kind: "archive",
      archiveFilePath,
      archiveName,
      exitDir: getParentDirectoryPath(archiveFilePath),
      isApk,
      segments,
    };
  }

  if (fullPath.startsWith("net://")) {
    const withoutScheme = fullPath.slice("net://".length);
    const firstSlash = withoutScheme.indexOf("/");
    const connectionId =
      firstSlash === -1 ? withoutScheme : withoutScheme.slice(0, firstSlash);
    const innerRaw =
      firstSlash === -1
        ? ""
        : withoutScheme.slice(firstSlash + 1).replace(/^\/+|\/+$/g, "");
    const rootNet = `net://${connectionId}/`;
    const segments: BreadcrumbSegment[] = [
      { label: connectionId || "net", path: rootNet },
    ];
    if (innerRaw) {
      const parts = innerRaw.split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        segments.push({ label: part, path: `net://${connectionId}/${acc}` });
      }
    }
    return {
      kind: "network",
      connectionId: connectionId || "net",
      segments,
    };
  }

  return {
    kind: "local",
    segments: splitBreadcrumbs(fullPath),
  };
}

function formatShortDate(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "—";
  }
  const d = new Date(unixSeconds * 1000);
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}`;
}

function getCompactPathParts(parsed: PathKind): {
  prefix: string;
  leaf: string;
} {
  const segs = parsed.segments;
  if (segs.length === 0) {
    return { prefix: "", leaf: "/" };
  }
  if (segs.length === 1) {
    return { prefix: "", leaf: segs[0].label };
  }
  const leaf = segs[segs.length - 1].label;
  if (segs.length === 2) {
    const first = segs[0].label;
    return {
      prefix: first === "/" || first.endsWith("\\") ? first : `${first}/`,
      leaf,
    };
  }
  const parentLabel = segs[segs.length - 2].label;
  if (segs.length === 3 && (segs[0].label === "/" || segs[0].label.endsWith("\\"))) {
    const rootSep = segs[0].label;
    return {
      prefix: `${rootSep}${parentLabel}/`,
      leaf,
    };
  }
  return {
    prefix: `…/${parentLabel}/`,
    leaf,
  };
}

function getEntryExt(entry: FileEntry): string {
  if (entry.extension) {
    return entry.extension.toLowerCase().replace(/^\./, "");
  }
  const idx = entry.name.lastIndexOf(".");
  return idx > 0 ? entry.name.slice(idx + 1).toLowerCase() : "";
}

function classifyBadge(entry: FileEntry): VisualBadgeKind {
  if (entry.is_dir) return "folder";
  const ext = getEntryExt(entry);
  const lower = entry.name.toLowerCase();

  if (ext === "apk" || ext === "aab" || ext === "xapk" || ext === "apks") {
    return "apk";
  }
  if (
    ext === "dex" ||
    ext === "odex" ||
    ext === "vdex" ||
    ext === "smali" ||
    ext === "arsc" ||
    ext === "so" ||
    ext === "elf" ||
    ext === "bin" ||
    ext === "wasm" ||
    ext === "dll" ||
    ext === "exe"
  ) {
    return "dex";
  }
  if (ext === "db" || ext === "sqlite" || ext === "sqlite3" || ext === "db3") {
    return "sqlite";
  }
  if (
    lower.endsWith(".tar.gz") ||
    [
      "zip",
      "tar",
      "gz",
      "tgz",
      "bz2",
      "xz",
      "zst",
      "7z",
      "rar",
      "jar",
      "war",
    ].includes(ext)
  ) {
    return "archive";
  }
  if (
    ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif"].includes(
      ext,
    )
  ) {
    return "image";
  }
  if (["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"].includes(ext)) {
    return "audio";
  }
  if (["mp4", "mkv", "webm", "mov", "avi", "3gp"].includes(ext)) {
    return "video";
  }
  if (["ttf", "otf", "woff", "woff2"].includes(ext)) {
    return "font";
  }
  if (
    [
      "rs",
      "ts",
      "tsx",
      "js",
      "jsx",
      "mjs",
      "cjs",
      "py",
      "go",
      "java",
      "kt",
      "kts",
      "c",
      "cpp",
      "cc",
      "h",
      "hpp",
      "sh",
      "bash",
      "zsh",
      "css",
      "scss",
      "html",
      "htm",
      "xml",
      "json",
      "toml",
      "yaml",
      "yml",
      "ini",
      "conf",
      "cfg",
      "env",
      "gradle",
      "properties",
      "sql",
      "vue",
      "svelte",
    ].includes(ext)
  ) {
    return "code";
  }
  if (["txt", "md", "markdown", "log", "csv", "tsv", "rst", "pdf"].includes(ext)) {
    return "text";
  }
  if (entry.is_symlink) {
    return "symlink";
  }
  return "file";
}

function renderEntryIcon(kind: VisualBadgeKind) {
  switch (kind) {
    case "folder":
      return <Folder size={18} strokeWidth={1.9} />;
    case "apk":
      return <Package size={18} strokeWidth={1.9} />;
    case "archive":
      return <FileArchive size={18} strokeWidth={1.9} />;
    case "dex":
      return <Cpu size={18} strokeWidth={1.9} />;
    case "sqlite":
      return <Database size={18} strokeWidth={1.9} />;
    case "code":
      return <FileCode2 size={18} strokeWidth={1.9} />;
    case "image":
      return <FileImage size={18} strokeWidth={1.9} />;
    case "audio":
      return <Music size={18} strokeWidth={1.9} />;
    case "video":
      return <Film size={18} strokeWidth={1.9} />;
    case "font":
      return <Type size={18} strokeWidth={1.9} />;
    case "text":
      return <FileText size={18} strokeWidth={1.9} />;
    case "symlink":
      return <Link2 size={18} strokeWidth={1.9} />;
    case "file":
    default:
      return <File size={18} strokeWidth={1.9} />;
  }
}

export function FilePane({
  pane,
  isActive,
  canGoBack,
  canGoForward,
  widthPercent,
  onActivate,
  onNavigate,
  onGoBack,
  onGoForward,
  onRefresh,
  onOpenEntry,
  onOpenContextMenu,
  onToggleSelect,
  onFilterChange,
  onSortChange,
  onToggleHidden,
}: FilePaneProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState(pane.currentPath || "/");
  const pathbarRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressFiredRef = useRef(false);

  useEffect(() => {
    ensurePaneStyles();
  }, []);

  useEffect(() => {
    if (popoverOpen) {
      setPathDraft(pane.currentPath || "/");
    }
  }, [popoverOpen, pane.currentPath]);

  // Close popover on outside pointerdown or Escape
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        popoverRef.current?.contains(target) ||
        pathbarRef.current?.contains(target)
      ) {
        return;
      }
      setPopoverOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPopoverOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  // Cleanup any pending long-press timer on unmount
  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  const parsedPath = useMemo(
    () => parsePanePath(pane.currentPath),
    [pane.currentPath],
  );

  const compactPath = useMemo(
    () => getCompactPathParts(parsedPath),
    [parsedPath],
  );

  const selectedSet = useMemo(
    () => new Set(pane.selectedPaths),
    [pane.selectedPaths],
  );

  const filteredEntries = useMemo(() => {
    const q = pane.filterQuery.trim().toLowerCase();
    if (!q) return pane.entries;
    return pane.entries.filter((entry) =>
      entry.name.toLowerCase().includes(q),
    );
  }, [pane.entries, pane.filterQuery]);

  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  };

  const handleRowPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    entry: FileEntry,
  ) => {
    // Only primary touch/mouse button initiates long-press
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cancelLongPress();
    longPressFiredRef.current = false;
    longPressStartRef.current = { x: e.clientX, y: e.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      longPressTimerRef.current = null;
      onActivate();
      onOpenContextMenu(entry);
    }, 420);
  };

  const handleRowPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!longPressStartRef.current) return;
    const dx = e.clientX - longPressStartRef.current.x;
    const dy = e.clientY - longPressStartRef.current.y;
    if (Math.hypot(dx, dy) > 10) {
      cancelLongPress();
    }
  };

  const handleRowClick = (
    e: MouseEvent<HTMLDivElement>,
    entry: FileEntry,
  ) => {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      e.preventDefault();
      return;
    }
    onActivate();
    if (e.ctrlKey || e.metaKey || pane.selectedPaths.length > 0) {
      onToggleSelect(entry.path);
      return;
    }
    onOpenEntry(entry);
  };

  const handleRowContextMenu = (
    e: MouseEvent<HTMLDivElement>,
    entry: FileEntry,
  ) => {
    e.preventDefault();
    cancelLongPress();
    onActivate();
    onOpenContextMenu(entry);
  };

  const hasFilter = pane.filterQuery.trim().length > 0;
  const selectedCount = pane.selectedPaths.length;

  return (
    <section
      data-pane={pane.id}
      className={`rs-pane ${isActive ? "is-active" : ""}`}
      style={{ flexBasis: `${widthPercent}%`, width: `${widthPercent}%` }}
      onPointerDown={onActivate}
      aria-label={
        pane.title || (pane.id === "left" ? "Левая панель" : "Правая панель")
      }
    >
      {/* Slim 34px Path Header — ONLY ONE compact header bar per pane */}
      <button
        ref={pathbarRef}
        type="button"
        className="rs-pane-pathbar"
        title={pane.currentPath || "/"}
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        onClick={() => {
          onActivate();
          setPopoverOpen((open) => !open);
        }}
      >
        {parsedPath.kind === "archive" && (
          <span
            className="rs-pathbar-badge rs-pathbar-badge--archive"
            title={parsedPath.archiveName}
          >
            {parsedPath.isApk ? (
              <Package size={11} strokeWidth={2.2} />
            ) : (
              <FileArchive size={11} strokeWidth={2.2} />
            )}
            <span>{parsedPath.isApk ? "APK" : "ZIP"}</span>
          </span>
        )}

        {parsedPath.kind === "network" && (
          <span
            className="rs-pathbar-badge rs-pathbar-badge--network"
            title={`net://${parsedPath.connectionId}`}
          >
            <Globe size={11} strokeWidth={2.2} />
            <span>NET</span>
          </span>
        )}

        <span className="rs-pathbar-path">
          {compactPath.prefix && (
            <span className="rs-pathbar-prefix">{compactPath.prefix}</span>
          )}
          <span className="rs-pathbar-leaf">{compactPath.leaf}</span>
        </span>

        <span
          className={`rs-pathbar-count ${selectedCount > 0 ? "is-selected" : ""}`}
          title={
            selectedCount > 0
              ? `Выбрано ${selectedCount} из ${filteredEntries.length}`
              : `Элементов: ${filteredEntries.length}`
          }
        >
          {selectedCount > 0
            ? `${selectedCount}/${filteredEntries.length}`
            : filteredEntries.length}
        </span>

        <span
          className={`rs-pathbar-chevron ${popoverOpen ? "is-open" : ""}`}
          aria-hidden="true"
        >
          <ChevronDown size={13} strokeWidth={2.2} />
        </span>

        {pane.loading && (
          <span className="rs-pane-loading" aria-label="Загрузка каталога" />
        )}
      </button>

      {/* Floating Path / Nav / Filter / Sort / Hidden Popover */}
      {popoverOpen && (
        <div
          ref={popoverRef}
          className="rs-path-popover"
          role="region"
          aria-label="Навигация и параметры панели"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="rs-popover-nav">
            <button
              type="button"
              className="rs-popover-icon-btn"
              disabled={!canGoBack}
              aria-label="Назад"
              title="Назад"
              onClick={() => {
                onGoBack();
                setPopoverOpen(false);
              }}
            >
              <ArrowLeft size={14} />
            </button>

            <button
              type="button"
              className="rs-popover-icon-btn"
              disabled={!canGoForward}
              aria-label="Вперёд"
              title="Вперёд"
              onClick={() => {
                onGoForward();
                setPopoverOpen(false);
              }}
            >
              <ArrowRight size={14} />
            </button>

            <button
              type="button"
              className="rs-popover-icon-btn"
              aria-label="Обновить"
              title="Обновить"
              onClick={() => {
                onRefresh();
                setPopoverOpen(false);
              }}
            >
              <RefreshCw
                size={14}
                className={pane.loading ? "rs-pane-spin" : undefined}
              />
            </button>

            <button
              type="button"
              className={`rs-popover-icon-btn ${pane.showHidden ? "is-active" : ""}`}
              aria-pressed={pane.showHidden}
              aria-label={
                pane.showHidden ? "Скрыть скрытые файлы" : "Показать скрытые файлы"
              }
              title={pane.showHidden ? "Скрытые: вкл." : "Скрытые: выкл."}
              onClick={onToggleHidden}
            >
              {pane.showHidden ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>

            {parsedPath.kind === "archive" && (
              <button
                type="button"
                className="rs-popover-exit-btn"
                title={`Выйти из ${parsedPath.archiveName}`}
                onClick={() => {
                  onNavigate(parsedPath.exitDir);
                  setPopoverOpen(false);
                }}
              >
                <CornerUpLeft size={12} />
                <span>Выйти</span>
              </button>
            )}
          </div>

          {/* Direct Path Jump Input */}
          <form
            className="rs-popover-pathform"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              const next = pathDraft.trim();
              if (!next) return;
              onNavigate(next);
              setPopoverOpen(false);
            }}
          >
            <input
              type="text"
              value={pathDraft}
              placeholder="/storage/emulated/0/..."
              aria-label="Перейти по пути"
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setPathDraft(e.target.value)}
            />
            <button
              type="submit"
              className="rs-popover-pathgo"
              disabled={!pathDraft.trim()}
              aria-label="Перейти"
              title="Перейти по пути (Enter)"
            >
              <CornerDownLeft size={13} />
            </button>
          </form>

          {/* Clickable Breadcrumb Segments */}
          <div className="rs-popover-crumbs" aria-label="Путь каталога">
            {parsedPath.segments.map((seg, idx) => {
              const isLast = idx === parsedPath.segments.length - 1;
              return (
                <span
                  key={`${seg.path}-${idx}`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "2px",
                    maxWidth: "100%",
                  }}
                >
                  {idx > 0 && (
                    <span className="rs-popover-crumb-sep" aria-hidden="true">
                      /
                    </span>
                  )}
                  <button
                    type="button"
                    className={`rs-popover-crumb ${isLast ? "is-current" : ""}`}
                    title={seg.path}
                    onClick={() => {
                      onNavigate(seg.path);
                      setPopoverOpen(false);
                    }}
                  >
                    {seg.label}
                  </button>
                </span>
              );
            })}
          </div>

          {/* Inline Filter Input */}
          <div className="rs-popover-filter">
            <Search size={13} />
            <input
              type="text"
              value={pane.filterQuery}
              placeholder="Фильтр..."
              aria-label="Фильтр файлов в панели"
              onChange={(e) => onFilterChange(e.target.value)}
            />
            {pane.filterQuery && (
              <button
                type="button"
                className="rs-popover-clear"
                aria-label="Сбросить фильтр"
                onClick={() => onFilterChange("")}
              >
                <X size={12} />
              </button>
            )}
          </div>

          {/* Sort Chips */}
          <div
            className="rs-popover-sorts"
            role="radiogroup"
            aria-label="Сортировка"
          >
            {SORT_OPTIONS.map((opt) => {
              const active = pane.sortBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`rs-popover-sort-chip ${active ? "is-active" : ""}`}
                  onClick={() => onSortChange(opt.value)}
                >
                  {active && <Check size={11} strokeWidth={2.5} />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Dismissible 26px Filter Chip Bar (only when filterQuery is active) */}
      {hasFilter && (
        <div className="rs-filter-strip" role="status">
          <Filter size={11} style={{ flexShrink: 0 }} />
          <span className="rs-filter-strip-text">
            «{pane.filterQuery.trim()}» ({filteredEntries.length})
          </span>
          <button
            type="button"
            className="rs-filter-strip-close"
            aria-label="Сбросить фильтр"
            title="Сбросить фильтр"
            onClick={() => onFilterChange("")}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Dense Dual-Pane File List */}
      <div className="rs-file-list" role="list" data-testid="pane-list">
        {pane.error && (
          <div className="rs-pane-error" role="alert">
            <div className="rs-pane-error-head">
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{pane.error}</span>
            </div>
            <button
              type="button"
              className="rs-pane-retry-btn"
              onClick={onRefresh}
            >
              Повторить
            </button>
          </div>
        )}

        {/* Parent directory row (..) */}
        {pane.parentPath && (
          <div
            role="button"
            tabIndex={0}
            className="rs-file-row rs-file-row--parent"
            onClick={() => {
              onActivate();
              if (pane.parentPath) {
                onNavigate(pane.parentPath);
              }
            }}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && pane.parentPath) {
                e.preventDefault();
                onActivate();
                onNavigate(pane.parentPath);
              }
            }}
          >
            <span
              className="rs-file-icon-btn rs-file-icon-btn--parent"
              aria-hidden="true"
            >
              <CornerLeftUp size={17} strokeWidth={2} />
            </span>
            <div className="rs-file-info">
              <span className="rs-file-name is-dir">..</span>
              <span className="rs-file-meta">Вверх</span>
            </div>
          </div>
        )}

        {/* File & Folder Rows */}
        {filteredEntries.map((entry) => {
          const isSelected = selectedSet.has(entry.path);
          const badgeKind = classifyBadge(entry);
          const shortDate = formatShortDate(entry.modified_unix);
          const metaLine = entry.is_dir
            ? entry.permissions
              ? `${shortDate} · ${entry.permissions}`
              : `Папка · ${shortDate}`
            : `${formatBytes(entry.size)} · ${shortDate}`;

          return (
            <div
              key={entry.path}
              role="listitem"
              data-testid="file-row"
              data-selected={isSelected ? "true" : undefined}
              className={`rs-file-row ${isSelected ? "is-selected" : ""}`}
              onPointerDown={(e) => handleRowPointerDown(e, entry)}
              onPointerMove={handleRowPointerMove}
              onPointerUp={cancelLongPress}
              onPointerCancel={cancelLongPress}
              onPointerLeave={cancelLongPress}
              onClick={(e) => handleRowClick(e, entry)}
              onContextMenu={(e) => handleRowContextMenu(e, entry)}
            >
              {/* Left 34x34px icon badge — 1-tap multi-select */}
              <button
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                data-testid="row-select"
                data-kind={badgeKind}
                className={`rs-file-icon-btn rs-file-icon-btn--${badgeKind} ${
                  isSelected ? "is-selected" : ""
                }`}
                aria-label={
                  isSelected
                    ? `Снять выбор с ${entry.name}`
                    : `Выбрать ${entry.name}`
                }
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onActivate();
                  onToggleSelect(entry.path);
                }}
              >
                {isSelected ? (
                  <Check size={18} strokeWidth={2.6} />
                ) : (
                  renderEntryIcon(badgeKind)
                )}
                {!isSelected && entry.is_symlink && badgeKind !== "symlink" && (
                  <span className="rs-symlink-dot" aria-hidden="true">
                    <Link2 size={9} strokeWidth={2.5} />
                  </span>
                )}
              </button>

              {/* Entry Name + Compact Single-Line Meta */}
              <div className="rs-file-info">
                <span
                  className={`rs-file-name ${entry.is_dir ? "is-dir" : ""}`}
                  title={entry.name}
                >
                  {entry.name}
                </span>
                <span className="rs-file-meta" title={metaLine}>
                  {metaLine}
                </span>
              </div>

              {/* Subtle 24px Context Menu Trigger */}
              <button
                type="button"
                data-entry-menu=""
                data-testid="row-more"
                className="rs-file-more"
                aria-label={`Действия для ${entry.name}`}
                title="Действия"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onActivate();
                  onOpenContextMenu(entry);
                }}
              >
                <MoreVertical size={15} />
              </button>
            </div>
          );
        })}

        {/* Empty State */}
        {!pane.loading && !pane.error && filteredEntries.length === 0 && (
          <div className="rs-pane-empty">
            {hasFilter ? (
              <>
                <SearchX size={24} strokeWidth={1.6} />
                <span>Ничего не найдено</span>
                <button
                  type="button"
                  className="rs-pane-empty-btn"
                  onClick={() => onFilterChange("")}
                >
                  Сбросить фильтр
                </button>
              </>
            ) : (
              <>
                <FolderOpen size={24} strokeWidth={1.6} />
                <span>Папка пуста</span>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
