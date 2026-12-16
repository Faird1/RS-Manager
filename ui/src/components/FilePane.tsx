import {
  useEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type TouchEvent,
} from "react";
import type { FileEntry, PaneState, SortBy } from "../types";
import {
  formatBytes,
  formatDate,
  getPathBasename,
  pluralizeRu,
  SORT_OPTIONS,
  splitBreadcrumbs,
  type BreadcrumbSegment,
} from "../utils/format";
import {
  CheckAllIcon,
  CloseIcon,
  EyeIcon,
  ParentUpIcon,
  RefreshIcon,
  SearchIcon,
} from "./Icons";

export interface FilePaneProps {
  pane: PaneState;
  isActive: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  oppositePath: string;
  onActivate: () => void;
  onNavigate: (path: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onSwapPanes: () => void;
  onSyncToOpposite: () => void;
  onRefresh: () => void;
  onOpenEntry: (entry: FileEntry) => void;
  onOpenContextMenu: (entry: FileEntry) => void;
  onToggleSelect: (path: string) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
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
  | "symlink"
  | "file";

const MD3_PANE_STYLE_ID = "md3-file-pane-styles";

const MD3_PANE_CSS = `
.md3-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-lg);
  border: 1px solid var(--md-sys-color-outline-variant);
  overflow: hidden;
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.md3-pane--active {
  border-color: var(--md-sys-color-primary);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--md-sys-color-primary) 35%, transparent);
}
.md3-pane-header {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.md3-pane--active .md3-pane-header {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 16%, var(--md-sys-color-surface-container-low));
}
.md3-pane-top-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.md3-pane-nav-group {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: nowrap;
}
.md3-pane-title-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
  white-space: nowrap;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
}
.md3-pane-title-pill--active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.md3-pane-status-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: currentColor;
}
.md3-pane .md3-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 32px;
  min-height: 32px;
  height: 32px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.md3-pane .md3-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.md3-pane .md3-icon-btn:active:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 14%, transparent);
}
.md3-pane .md3-icon-btn:disabled {
  opacity: 0.36;
  cursor: default;
}
.md3-pane .md3-icon-btn--tonal {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-pane .md3-icon-btn--tonal:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-secondary-container) 10%, var(--md-sys-color-secondary-container));
}
.md3-pane .md3-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.md3-pane .md3-chip:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}
.md3-pane .md3-chip--selected {
  background: var(--md-sys-color-secondary-container);
  border-color: transparent;
  color: var(--md-sys-color-on-secondary-container);
}
.md3-pane .md3-chip--selected:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-secondary-container) 8%, var(--md-sys-color-secondary-container));
}
.md3-pane .md3-chip:disabled {
  opacity: 0.4;
  cursor: default;
}
.md3-breadcrumbs-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 8px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.md3-breadcrumbs-scroll {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.md3-breadcrumbs-scroll::-webkit-scrollbar {
  display: none;
}
.md3-crumb-btn {
  flex-shrink: 0;
  height: 24px;
  padding: 0 7px;
  border: none;
  border-radius: var(--md-sys-shape-corner-xs);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.md3-crumb-btn:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  color: var(--md-sys-color-on-surface);
}
.md3-crumb-btn--current {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 70%, transparent);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 600;
}
.md3-crumb-sep {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--md-sys-color-outline);
  user-select: none;
}
.md3-vfs-pill {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.md3-vfs-pill--archive {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.md3-vfs-pill--network {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-exit-archive-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease;
}
.md3-exit-archive-btn:hover {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  border-color: transparent;
}
.md3-controls-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.md3-filter-wrap {
  flex: 1 1 130px;
  min-width: 100px;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid transparent;
  color: var(--md-sys-color-on-surface-variant);
  transition: border-color 0.14s ease, background-color 0.14s ease;
}
.md3-filter-wrap:focus-within {
  border-color: var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
}
.md3-filter-input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
}
.md3-filter-input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.75;
}
.md3-sort-select {
  height: 30px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  outline: none;
}
.md3-sort-select:focus {
  border-color: var(--md-sys-color-primary);
}
.md3-loading-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  background: color-mix(in srgb, var(--md-sys-color-primary) 18%, transparent);
}
.md3-loading-bar::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  width: 38%;
  background: var(--md-sys-color-primary);
  border-radius: var(--md-sys-shape-corner-full);
  animation: md3-indeterminate 1.1s ease-in-out infinite;
}
@keyframes md3-indeterminate {
  0% { left: -40%; }
  100% { left: 105%; }
}
@keyframes md3-spin {
  to { transform: rotate(360deg); }
}
.md3-spin {
  animation: md3-spin 0.85s linear infinite;
}
.md3-pane-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.md3-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 54px;
  padding: 6px 6px 6px 8px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  user-select: none;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.md3-row:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent);
}
.md3-row:active {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 11%, transparent);
}
.md3-row--selected {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 52%, transparent);
  border-color: color-mix(in srgb, var(--md-sys-color-primary) 55%, transparent);
}
.md3-row--selected:hover {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 66%, transparent);
}
.md3-row-check {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  cursor: pointer;
  padding: 0;
  transition: background-color 0.12s ease;
}
.md3-row-check:hover {
  background: color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent);
}
.md3-checkbox-box {
  width: 20px;
  height: 20px;
  border-radius: var(--md-sys-shape-corner-xs);
  border: 2px solid var(--md-sys-color-outline);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  color: var(--md-sys-color-on-primary);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.md3-row-check--checked .md3-checkbox-box {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}
.md3-icon-tile {
  position: relative;
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-md);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.md3-icon-tile--folder {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.md3-icon-tile--apk {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.md3-icon-tile--archive {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-icon-tile--dex {
  background: color-mix(in srgb, var(--md-sys-color-tertiary-container) 78%, var(--md-sys-color-primary-container));
  color: var(--md-sys-color-on-tertiary-container);
}
.md3-icon-tile--sqlite {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 75%, var(--md-sys-color-secondary-container));
  color: var(--md-sys-color-on-primary-container);
}
.md3-icon-tile--code {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 55%, var(--md-sys-color-surface-container-high));
  color: var(--md-sys-color-primary);
}
.md3-icon-tile--image,
.md3-icon-tile--audio,
.md3-icon-tile--video,
.md3-icon-tile--font {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.md3-icon-tile--symlink,
.md3-icon-tile--file {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
}
.md3-symlink-badge {
  position: absolute;
  right: -3px;
  bottom: -3px;
  width: 16px;
  height: 16px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  box-shadow: var(--md-sys-elevation-1);
}
.md3-row-info {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.md3-row-name-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.md3-row-name {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md3-row-name--dir {
  font-weight: 600;
}
.md3-mini-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: var(--md-sys-shape-corner-xs);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}
.md3-mini-tag--apk {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.md3-mini-tag--ro {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.md3-row-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  white-space: nowrap;
}
.md3-row-more {
  flex-shrink: 0;
  width: 38px;
  height: 38px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.md3-row-more:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  color: var(--md-sys-color-on-surface);
}
.md3-pane-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  margin-bottom: 6px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
}
.md3-pane-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 16px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
}
.md3-pane-footer-counts {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
}
.md3-sel-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 11.5px;
  font-weight: 600;
  border: none;
  cursor: pointer;
}
`;

function ensurePaneStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(MD3_PANE_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MD3_PANE_STYLE_ID;
  style.textContent = MD3_PANE_CSS;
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

function getEntryExt(entry: FileEntry): string {
  if (entry.extension) {
    return entry.extension.toLowerCase().replace(/^\./, "");
  }
  const idx = entry.name.lastIndexOf(".");
  return idx > 0 ? entry.name.slice(idx + 1).toLowerCase() : "";
}

function classifyBadge(entry: FileEntry): {
  kind: VisualBadgeKind;
  pill?: string;
} {
  if (entry.is_dir) return { kind: "folder" };
  const ext = getEntryExt(entry);
  const lower = entry.name.toLowerCase();

  if (ext === "apk" || ext === "aab" || ext === "xapk" || ext === "apks") {
    return { kind: "apk", pill: ext.toUpperCase() };
  }
  if (
    ext === "dex" ||
    ext === "odex" ||
    ext === "vdex" ||
    ext === "smali" ||
    ext === "arsc"
  ) {
    return { kind: "dex", pill: ext.toUpperCase() };
  }
  if (ext === "db" || ext === "sqlite" || ext === "sqlite3" || ext === "db3") {
    return { kind: "sqlite", pill: "SQL" };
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
    return { kind: "archive", pill: ext ? ext.toUpperCase() : "ARC" };
  }
  if (
    ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif"].includes(
      ext,
    )
  ) {
    return { kind: "image" };
  }
  if (["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"].includes(ext)) {
    return { kind: "audio" };
  }
  if (["mp4", "mkv", "webm", "mov", "avi", "3gp"].includes(ext)) {
    return { kind: "video" };
  }
  if (["ttf", "otf", "woff", "woff2"].includes(ext)) {
    return { kind: "font", pill: "FONT" };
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
      "sql",
      "gradle",
      "properties",
      "ini",
      "conf",
      "md",
    ].includes(ext)
  ) {
    return { kind: "code" };
  }
  if (entry.is_symlink) {
    return { kind: "symlink" };
  }
  return { kind: "file" };
}

function FileTypeTile({
  kind,
  isSymlink,
}: {
  kind: VisualBadgeKind;
  isSymlink: boolean;
}) {
  return (
    <span className={`md3-icon-tile md3-icon-tile--${kind}`} aria-hidden="true">
      {kind === "folder" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M3.5 6.5A2.5 2.5 0 0 1 6 4h3.9a2 2 0 0 1 1.48.65l1.37 1.5c.38.42.92.65 1.48.65H18a2.5 2.5 0 0 1 2.5 2.5v8.2A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5v-11Z"
            fill="currentColor"
            fillOpacity="0.22"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "apk" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M7.5 10.5h9a1.5 1.5 0 0 1 1.5 1.5v5.5a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V12a1.5 1.5 0 0 1 1.5-1.5Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M7.5 10.5a4.5 4.5 0 0 1 9 0M9.2 6.6 7.8 4.4M14.8 6.6l1.4-2.2"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <circle cx="10" cy="8.5" r="0.8" fill="currentColor" />
          <circle cx="14" cy="8.5" r="0.8" fill="currentColor" />
        </svg>
      )}
      {kind === "archive" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <rect
            x="4"
            y="4"
            width="16"
            height="16"
            rx="3"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M12 4v16M10 7.5h2M12 10.5h2M10 13.5h2M10 16h4v2h-4z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "dex" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <rect
            x="6.5"
            y="6.5"
            width="11"
            height="11"
            rx="2"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3M10 10.5h4M10 13.5h2.6"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      )}
      {kind === "sqlite" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <ellipse
            cx="12"
            cy="6.5"
            rx="7"
            ry="2.8"
            fill="currentColor"
            fillOpacity="0.2"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"
            stroke="currentColor"
            strokeWidth="1.55"
          />
        </svg>
      )}
      {kind === "code" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M8.5 8.5 4.5 12l4 3.5M15.5 8.5l4 3.5-4 3.5M13.5 6.5l-3 11"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "image" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <rect
            x="4"
            y="4.5"
            width="16"
            height="15"
            rx="2.5"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <circle cx="9.2" cy="9.4" r="1.4" fill="currentColor" />
          <path
            d="m5.5 17 4.2-4.2 3.1 3 2.4-2.3 3.3 3.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "audio" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M10 17.5V7l9-2v10.5"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="7.5" cy="17.5" r="2.5" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.7" />
          <circle cx="16.5" cy="15.5" r="2.5" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      )}
      {kind === "video" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <rect
            x="3.5"
            y="5"
            width="17"
            height="14"
            rx="2.5"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.7"
          />
          <path
            d="m10 9.2 5.2 2.8-5.2 2.8V9.2Z"
            fill="currentColor"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "font" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M4.5 18 9 6h1.5L15 18M6.2 14h7.1M16.5 11.5c1.5-1 3.5-.4 3.5 1.5V18m0-3.2c-2-.4-3.8.3-3.8 1.7 0 1 .9 1.6 2 1.5 1-.1 1.8-.8 1.8-1.7"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "symlink" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 1 0-5.66-5.66L11.4 6.9M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.4-1.4"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {kind === "file" && (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
          <path
            d="M6.5 3.5h7.5L18.5 8v11a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z"
            fill="currentColor"
            fillOpacity="0.12"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
          <path
            d="M14 3.5V8h4.5M8.5 12.5h7M8.5 15.8h4.8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )}
      {isSymlink && (
        <span className="md3-symlink-badge" title="Символическая ссылка">
          ↗
        </span>
      )}
    </span>
  );
}

export function FilePane({
  pane,
  isActive,
  canGoBack,
  canGoForward,
  oppositePath,
  onActivate,
  onNavigate,
  onGoBack,
  onGoForward,
  onSwapPanes,
  onSyncToOpposite,
  onRefresh,
  onOpenEntry,
  onOpenContextMenu,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onFilterChange,
  onSortChange,
  onToggleHidden,
}: FilePaneProps) {
  const breadcrumbRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    ensurePaneStyles();
  }, []);

  const parsedPath = useMemo(
    () => parsePanePath(pane.currentPath),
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

  const dirCount = useMemo(
    () => visibleEntries.filter((e) => e.is_dir).length,
    [visibleEntries],
  );
  const fileCount = visibleEntries.length - dirCount;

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
    onOpenEntry(entry);
  };

  const handleRowContextMenu = (
    e: MouseEvent<HTMLDivElement>,
    entry: FileEntry,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    onActivate();
    onOpenContextMenu(entry);
  };

  const effectiveParentPath =
    pane.parentPath !== null
      ? pane.parentPath
      : parsedPath.kind === "archive"
        ? parsedPath.exitDir
        : null;

  return (
    <section
      className={`md3-pane ${isActive ? "md3-pane--active" : ""}`}
      aria-label={`${pane.title} панель`}
      onPointerDown={() => {
        if (!isActive) onActivate();
      }}
    >
      <div className="md3-pane-header">
        {/* Row 1: Pane Badge, History, Dual-Pane Sync/Swap, Refresh, Counts */}
        <div className="md3-pane-top-row no-swipe">
          <div className="md3-pane-nav-group">
            <span
              className={`md3-pane-title-pill ${
                isActive ? "md3-pane-title-pill--active" : ""
              }`}
            >
              {isActive && <span className="md3-pane-status-dot" />}
              {pane.title}
            </span>

            <button
              type="button"
              className="md3-icon-btn"
              disabled={!canGoBack}
              onClick={(e) => {
                e.stopPropagation();
                onActivate();
                onGoBack();
              }}
              title="Назад"
              aria-label="Назад по истории"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M15 6l-6 6 6 6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            <button
              type="button"
              className="md3-icon-btn"
              disabled={!canGoForward}
              onClick={(e) => {
                e.stopPropagation();
                onActivate();
                onGoForward();
              }}
              title="Вперёд"
              aria-label="Вперёд по истории"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M9 6l6 6-6 6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            <button
              type="button"
              className="md3-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onSwapPanes();
              }}
              title="Поменять панели местами"
              aria-label="Поменять панели местами"
            >
              <span style={{ fontSize: 15, lineHeight: 1 }} aria-hidden="true">
                ⇄
              </span>
            </button>

            <button
              type="button"
              className="md3-icon-btn"
              disabled={!oppositePath}
              onClick={(e) => {
                e.stopPropagation();
                onActivate();
                onSyncToOpposite();
              }}
              title={
                oppositePath
                  ? `Открыть путь другой панели (${oppositePath})`
                  : "Синхронизировать путь с другой панелью"
              }
              aria-label="Синхронизировать с другой панелью"
            >
              <span
                style={{ fontSize: 15, fontWeight: 700, lineHeight: 1 }}
                aria-hidden="true"
              >
                =
              </span>
            </button>

            <button
              type="button"
              className="md3-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onActivate();
                onRefresh();
              }}
              title="Обновить"
              aria-label="Обновить список"
              disabled={pane.loading}
            >
              <RefreshIcon
                size={15}
                className={pane.loading ? "md3-spin" : undefined}
              />
            </button>
          </div>

          <div className="md3-pane-footer-counts mono">
            {pane.selectedPaths.length > 0 ? (
              <button
                type="button"
                className="md3-sel-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  onClearSelection();
                }}
                title="Сбросить выделение"
              >
                <span>Выбрано: {pane.selectedPaths.length}</span>
                <CloseIcon size={12} />
              </button>
            ) : (
              <span>
                {pluralizeRu(dirCount, "папка", "папки", "папок")} ·{" "}
                {pluralizeRu(fileCount, "файл", "файла", "файлов")}
              </span>
            )}
          </div>
        </div>

        {/* Row 2: Breadcrumbs + Archive / Network VFS Pill */}
        <div className="md3-breadcrumbs-row no-swipe">
          {parsedPath.kind === "archive" && (
            <span
              className="md3-vfs-pill md3-vfs-pill--archive"
              title={`Виртуальный архив: ${parsedPath.archiveFilePath}`}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="2.2" />
                <path d="M12 4v16" stroke="currentColor" strokeWidth="2" />
              </svg>
              {parsedPath.isApk ? "APK" : "Архив"}
            </span>
          )}

          {parsedPath.kind === "network" && (
            <span
              className="md3-vfs-pill md3-vfs-pill--network"
              title={`Сетевое подключение: ${parsedPath.connectionId}`}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="2" />
                <path d="M3.5 12h17M12 3.5c2.6 2.5 2.6 14.5 0 17M12 3.5c-2.6 2.5-2.6 14.5 0 17" stroke="currentColor" strokeWidth="1.6" />
              </svg>
              Сеть
            </span>
          )}

          <nav
            ref={breadcrumbRef}
            className="md3-breadcrumbs-scroll"
            aria-label="Путь"
          >
            {parsedPath.segments.map((seg, idx) => {
              const isLast = idx === parsedPath.segments.length - 1;
              const showSep =
                idx > 0 &&
                !(
                  parsedPath.kind === "local" &&
                  idx === 1 &&
                  parsedPath.segments[0]?.label === "/"
                );
              return (
                <span
                  key={`${seg.path}-${idx}`}
                  style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
                >
                  {showSep && (
                    <span className="md3-crumb-sep" aria-hidden="true">
                      /
                    </span>
                  )}
                  <button
                    type="button"
                    className={`md3-crumb-btn mono ${
                      isLast ? "md3-crumb-btn--current" : ""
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

          {parsedPath.kind === "archive" && (
            <button
              type="button"
              className="md3-exit-archive-btn"
              onClick={(e) => {
                e.stopPropagation();
                onActivate();
                onNavigate(parsedPath.exitDir);
              }}
              title={`Выйти из архива в ${parsedPath.exitDir}`}
            >
              <span>Выход</span>
              <CloseIcon size={12} />
            </button>
          )}
        </div>

        {/* Row 3: Inline Filter, Sort Selector, Hidden Chip, Select All */}
        <div className="md3-controls-row no-swipe">
          <div className="md3-filter-wrap">
            <SearchIcon size={14} />
            <input
              type="search"
              className="md3-filter-input"
              placeholder="Фильтр..."
              value={pane.filterQuery}
              aria-label={`Фильтр (${pane.title})`}
              onChange={(e) => onFilterChange(e.target.value)}
            />
            {pane.filterQuery && (
              <button
                type="button"
                className="md3-icon-btn"
                style={{ minWidth: 22, height: 22, padding: 0 }}
                aria-label="Очистить фильтр"
                onClick={() => onFilterChange("")}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>

          <select
            className="md3-sort-select"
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
            className={`md3-chip ${pane.showHidden ? "md3-chip--selected" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleHidden();
            }}
            aria-pressed={pane.showHidden}
            title="Показать скрытые файлы"
          >
            <EyeIcon off={!pane.showHidden} size={14} />
            <span>Скрытые</span>
          </button>

          <button
            type="button"
            className={`md3-chip ${allVisibleSelected ? "md3-chip--selected" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              onActivate();
              if (allVisibleSelected) {
                onClearSelection();
              } else {
                onSelectAll();
              }
            }}
            disabled={visibleEntries.length === 0}
            title={allVisibleSelected ? "Снять выделение" : "Выбрать все"}
            aria-label={allVisibleSelected ? "Снять выделение" : "Выбрать все"}
          >
            <CheckAllIcon size={14} />
          </button>
        </div>

        {pane.loading && <div className="md3-loading-bar" aria-hidden="true" />}
      </div>

      {/* Directory Entries List */}
      <div className="md3-pane-list" role="list">
        {pane.error && (
          <div className="md3-pane-error" role="alert">
            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
              {pane.error}
            </span>
            <button
              type="button"
              className="md3-chip"
              onClick={onRefresh}
              style={{
                background: "var(--md-sys-color-error)",
                color: "var(--md-sys-color-on-error)",
                borderColor: "transparent",
              }}
            >
              Повторить
            </button>
          </div>
        )}

        {effectiveParentPath !== null && (
          <div
            role="listitem"
            className="md3-row"
            onClick={() => {
              onActivate();
              onNavigate(effectiveParentPath);
            }}
          >
            <div style={{ width: 36, flexShrink: 0 }} aria-hidden="true" />
            <span
              className="md3-icon-tile md3-icon-tile--file"
              aria-hidden="true"
            >
              <ParentUpIcon size={20} />
            </span>
            <div className="md3-row-info">
              <div className="md3-row-name-line">
                <span className="md3-row-name md3-row-name--dir mono">..</span>
              </div>
              <div className="md3-row-meta mono">
                <span>
                  {parsedPath.kind === "archive" &&
                  effectiveParentPath === parsedPath.exitDir
                    ? "Выйти из архива"
                    : "Родительская папка"}
                </span>
              </div>
            </div>
          </div>
        )}

        {!pane.loading && visibleEntries.length === 0 && !pane.error && (
          <div className="md3-pane-empty">
            <span>
              {pane.filterQuery.trim()
                ? `Нет совпадений для «${pane.filterQuery.trim()}»`
                : "Папка пуста"}
            </span>
          </div>
        )}

        {pane.loading && pane.entries.length === 0 && (
          <div className="md3-pane-empty">Загрузка...</div>
        )}

        {visibleEntries.map((entry) => {
          const selected = selectedSet.has(entry.path);
          const badge = classifyBadge(entry);

          return (
            <div
              key={entry.path}
              role="listitem"
              className={`md3-row ${selected ? "md3-row--selected" : ""}`}
              onClick={() => handleRowClick(entry)}
              onContextMenu={(e) => handleRowContextMenu(e, entry)}
              onTouchStart={(e) => handleRowTouchStart(e, entry.path)}
              onTouchMove={handleRowTouchMove}
              onTouchEnd={clearLongPress}
              onTouchCancel={clearLongPress}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={selected}
                aria-label={`Выбрать ${entry.name}`}
                className={`md3-row-check ${selected ? "md3-row-check--checked" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onActivate();
                  onToggleSelect(entry.path);
                }}
                onTouchStart={(e) => e.stopPropagation()}
              >
                <span className="md3-checkbox-box">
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
                        strokeWidth="2.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </span>
              </button>

              <FileTypeTile kind={badge.kind} isSymlink={entry.is_symlink} />

              <div className="md3-row-info">
                <div className="md3-row-name-line">
                  <span
                    className={`md3-row-name ${entry.is_dir ? "md3-row-name--dir" : ""}`}
                    title={entry.name}
                  >
                    {entry.name}
                  </span>
                  {badge.pill && (
                    <span
                      className={`md3-mini-tag ${
                        badge.kind === "apk" ? "md3-mini-tag--apk" : ""
                      }`}
                    >
                      {badge.pill}
                    </span>
                  )}
                  {entry.readonly && (
                    <span className="md3-mini-tag md3-mini-tag--ro" title="Только чтение">
                      RO
                    </span>
                  )}
                </div>
                <div className="md3-row-meta mono">
                  <span>{entry.is_dir ? "Папка" : formatBytes(entry.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{entry.permissions || "---------"}</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatDate(entry.modified_unix)}</span>
                </div>
              </div>

              <button
                type="button"
                className="md3-row-more"
                aria-label={`Меню действий для ${entry.name}`}
                title="Действия"
                onClick={(e) => {
                  e.stopPropagation();
                  onActivate();
                  onOpenContextMenu(entry);
                }}
                onTouchStart={(e) => e.stopPropagation()}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="12" cy="5.5" r="1.7" />
                  <circle cx="12" cy="12" r="1.7" />
                  <circle cx="12" cy="18.5" r="1.7" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
