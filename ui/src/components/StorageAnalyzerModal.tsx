import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Binary,
  CheckCircle2,
  ChevronRight,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileText,
  Folder,
  FolderOpen,
  FolderX,
  HardDrive,
  Image as ImageIcon,
  Package,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { callCommand } from "../api";
import {
  formatApiError,
  formatBytes,
  getPathBasename,
  pluralizeRu,
} from "../utils/format";

export interface StorageEntryStat {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  file_count: number;
  percent: number;
}

export interface StorageAnalysisResult {
  root_path: string;
  total_size: number;
  total_files: number;
  total_dirs: number;
  empty_dirs: string[];
  children: StorageEntryStat[];
  largest_files: StorageEntryStat[];
}

export interface StorageAnalyzerModalProps {
  open: boolean;
  rootPath: string;
  onClose: () => void;
  onNavigateToPath: (path: string) => void;
  onChanged: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type AnalyzerTab = "children" | "largest" | "empty";

const STYLE_ID = "rs-storage-analyzer-modal-md3";

const MODAL_CSS = `
.stga-backdrop {
  position: fixed;
  inset: 0;
  z-index: 75;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
}
.stga-dialog {
  width: 100%;
  max-width: 820px;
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
.stga-topbar {
  flex-shrink: 0;
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: calc(6px + env(safe-area-inset-top)) 10px 6px 8px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.stga-topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 0;
}
.stga-topbar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.stga-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}
.stga-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.stga-icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.stga-title-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  flex-shrink: 0;
}
.stga-title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.stga-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-subtitle {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-progress-track {
  height: 3px;
  width: 100%;
  background: var(--md-sys-color-surface-container-highest);
  overflow: hidden;
  flex-shrink: 0;
}
.stga-progress-bar {
  height: 100%;
  width: 42%;
  background: var(--md-sys-color-primary);
  border-radius: var(--md-sys-shape-corner-full);
  animation: stga-indeterminate 1.25s ease-in-out infinite;
}
@keyframes stga-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(260%); }
}
.stga-spin {
  animation: stga-rotate 900ms linear infinite;
}
@keyframes stga-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.stga-path-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  overflow-x: auto;
  scrollbar-width: none;
}
.stga-path-bar::-webkit-scrollbar {
  display: none;
}
.stga-crumb-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.stga-crumb-btn:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.stga-crumb-btn.is-current {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
  font-weight: 600;
}
.stga-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px calc(18px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.stga-summary-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.stga-summary-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.stga-summary-total-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface-variant);
}
.stga-summary-total-value {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 22px;
  font-weight: 700;
  line-height: 1.15;
  color: var(--md-sys-color-primary);
}
.stga-stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.stga-stat-tile {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  min-width: 0;
}
.stga-stat-tile--highlight {
  background: var(--md-sys-color-tertiary-container);
  border-color: transparent;
}
.stga-stat-tile--highlight .stga-stat-label,
.stga-stat-tile--highlight .stga-stat-value {
  color: var(--md-sys-color-on-tertiary-container);
}
.stga-stat-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-stat-value {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 14px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  padding: 4px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.stga-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.stga-tab-btn:hover:not(.is-active) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent);
  color: var(--md-sys-color-on-surface);
}
.stga-tab-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.stga-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-tab-count {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  font-weight: 700;
}
.stga-tab-btn.is-active .stga-tab-count {
  background: color-mix(in srgb, var(--md-sys-color-on-secondary-container) 14%, transparent);
}
.stga-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.stga-entry-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  transition: background-color 140ms ease, border-color 140ms ease;
}
.stga-entry-card:hover {
  background: var(--md-sys-color-surface-container-highest);
  border-color: var(--md-sys-color-outline);
}
.stga-entry-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.stga-entry-main {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1 1 0;
  min-width: 0;
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  color: inherit;
  cursor: pointer;
}
.stga-entry-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface-variant);
  flex-shrink: 0;
}
.stga-entry-icon--folder {
  background: color-mix(in srgb, var(--rs-folder) 16%, transparent);
  color: var(--rs-folder);
}
.stga-entry-icon--apk {
  background: color-mix(in srgb, var(--rs-apk) 16%, transparent);
  color: var(--rs-apk);
}
.stga-entry-icon--archive {
  background: color-mix(in srgb, var(--rs-archive) 16%, transparent);
  color: var(--rs-archive);
}
.stga-entry-icon--code {
  background: color-mix(in srgb, var(--rs-code) 16%, transparent);
  color: var(--rs-code);
}
.stga-entry-icon--media {
  background: color-mix(in srgb, var(--rs-media) 16%, transparent);
  color: var(--rs-media);
}
.stga-entry-icon--binary {
  background: color-mix(in srgb, var(--rs-binary) 16%, transparent);
  color: var(--rs-binary);
}
.stga-entry-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 0;
  min-width: 0;
}
.stga-entry-name {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-entry-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stga-entry-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.stga-entry-nums {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}
.stga-entry-size {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  white-space: nowrap;
}
.stga-entry-pct {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  font-weight: 600;
  color: var(--md-sys-color-primary);
  white-space: nowrap;
}
.stga-nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}
.stga-nav-btn:hover {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: transparent;
}
.stga-bar-track {
  width: 100%;
  height: 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  overflow: hidden;
}
.stga-bar-fill {
  height: 100%;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary);
  transition: width 240ms cubic-bezier(0.2, 0, 0, 1);
}
.stga-bar-fill--file {
  background: var(--md-sys-color-tertiary);
}
.stga-rank-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 24px;
  padding: 0 6px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
}
.stga-rank-pill--top {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}
.stga-empty-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.stga-empty-banner-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 180px;
}
.stga-empty-banner-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.stga-empty-banner-desc {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}
.stga-btn-filled {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 38px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: filter 140ms ease, opacity 140ms ease;
}
.stga-btn-filled:hover:not(:disabled) {
  filter: brightness(1.06);
}
.stga-btn-filled:disabled {
  opacity: 0.5;
  cursor: default;
}
.stga-btn-danger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 38px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: filter 140ms ease, opacity 140ms ease;
}
.stga-btn-danger:hover:not(:disabled) {
  filter: brightness(1.08);
}
.stga-btn-danger:disabled {
  opacity: 0.5;
  cursor: default;
}
.stga-empty-dir-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
  text-align: left;
  width: 100%;
  transition: background-color 140ms ease;
}
.stga-empty-dir-row:hover {
  background: var(--md-sys-color-surface-container-highest);
}
.stga-empty-dir-path {
  flex: 1 1 0;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}
.stga-state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 36px 16px;
  text-align: center;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.stga-state-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.stga-state-icon--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.stga-state-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.stga-state-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  max-width: 420px;
  overflow-wrap: anywhere;
}

@media (max-width: 639px) {
  .stga-backdrop {
    padding: 0;
  }
  .stga-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background: var(--md-sys-color-surface);
  }
  .stga-title-badge {
    display: none;
  }
  .stga-body {
    padding: 12px 12px calc(18px + env(safe-area-inset-bottom));
    gap: 10px;
  }
  .stga-stat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .stga-tab-btn {
    padding: 0 6px;
    font-size: 11.5px;
    gap: 4px;
  }
  .stga-entry-card {
    padding: 9px 10px;
  }
  .stga-empty-banner {
    flex-direction: column;
    align-items: stretch;
  }
  .stga-btn-danger,
  .stga-btn-filled {
    width: 100%;
  }
}
`;

function ensureStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = MODAL_CSS;
  document.head.appendChild(style);
}

function resolveParentDir(entryPath: string): string {
  if (!entryPath || entryPath === "/") return "/";
  const trimmed = entryPath.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function getRelativeDisplayPath(fullPath: string, basePath: string): string {
  const cleanBase = basePath.replace(/\/+$/, "");
  if (cleanBase && fullPath.startsWith(`${cleanBase}/`)) {
    return fullPath.slice(cleanBase.length + 1);
  }
  return fullPath;
}

function getEntryIconKind(
  name: string,
  isDir: boolean,
): "folder" | "apk" | "archive" | "code" | "media" | "binary" | "config" | "text" | "file" {
  if (isDir) return "folder";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext === "apk" || ext === "aab" || ext === "xapk" || ext === "apks") return "apk";
  if (["zip", "tar", "gz", "7z", "rar", "xz", "bz2", "jar"].includes(ext)) return "archive";
  if (["rs", "ts", "tsx", "js", "jsx", "py", "java", "kt", "c", "cpp", "go", "sh", "html", "css", "smali"].includes(ext)) return "code";
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "mp4", "mkv", "mp3", "ogg", "wav", "flac"].includes(ext)) return "media";
  if (["so", "dex", "bin", "o", "wasm", "db", "sqlite", "pdf", "exe", "dll"].includes(ext)) return "binary";
  if (["json", "xml", "toml", "yaml", "yml", "ini", "conf", "properties", "gradle"].includes(ext)) return "config";
  if (["txt", "md", "log", "csv"].includes(ext)) return "text";
  return "file";
}

function renderEntryIcon(name: string, isDir: boolean) {
  const kind = getEntryIconKind(name, isDir);
  switch (kind) {
    case "folder":
      return (
        <span className="stga-entry-icon stga-entry-icon--folder" aria-hidden="true">
          <Folder size={17} strokeWidth={2} />
        </span>
      );
    case "apk":
      return (
        <span className="stga-entry-icon stga-entry-icon--apk" aria-hidden="true">
          <Package size={17} strokeWidth={2} />
        </span>
      );
    case "archive":
      return (
        <span className="stga-entry-icon stga-entry-icon--archive" aria-hidden="true">
          <FileArchive size={17} strokeWidth={2} />
        </span>
      );
    case "code":
      return (
        <span className="stga-entry-icon stga-entry-icon--code" aria-hidden="true">
          <FileCode2 size={17} strokeWidth={2} />
        </span>
      );
    case "media":
      return (
        <span className="stga-entry-icon stga-entry-icon--media" aria-hidden="true">
          <ImageIcon size={17} strokeWidth={2} />
        </span>
      );
    case "binary":
      return (
        <span className="stga-entry-icon stga-entry-icon--binary" aria-hidden="true">
          <Binary size={17} strokeWidth={2} />
        </span>
      );
    case "config":
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <FileCog size={17} strokeWidth={2} />
        </span>
      );
    case "text":
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <FileText size={17} strokeWidth={2} />
        </span>
      );
    default:
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <File size={17} strokeWidth={2} />
        </span>
      );
  }
}

function clampBarPercent(percent: number, size: number): number {
  if (!Number.isFinite(percent) || size <= 0) return 0;
  return Math.max(1.5, Math.min(100, percent));
}

export function StorageAnalyzerModal({
  open,
  rootPath,
  onClose,
  onNavigateToPath,
  onChanged,
  onNotify,
}: StorageAnalyzerModalProps) {
  const [activeTab, setActiveTab] = useState<AnalyzerTab>("children");
  const [history, setHistory] = useState<string[]>([rootPath || "/"]);
  const [result, setResult] = useState<StorageAnalysisResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const currentPath = history[history.length - 1] || rootPath || "/";

  useEffect(() => {
    if (open) {
      ensureStyles();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const runAnalysis = useCallback(
    async (targetPath: string) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const data = await callCommand<StorageAnalysisResult>("analyze_storage", {
          path: targetPath,
          top_n: 30,
        });
        if (seq !== requestSeqRef.current) return;
        setResult(data);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        const msg = formatApiError(err);
        setErrorMsg(msg);
        onNotify("error", `Ошибка анализа: ${msg}`);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [onNotify],
  );

  // Reset navigation stack when opened or rootPath changes
  useEffect(() => {
    if (!open) return;
    const initialPath = rootPath || "/";
    setHistory([initialPath]);
    setActiveTab("children");
    setResult(null);
    void runAnalysis(initialPath);
  }, [open, rootPath, runAnalysis]);

  const handleDrillDown = useCallback(
    (dirPath: string) => {
      if (dirPath === currentPath) return;
      setHistory((prev) => [...prev, dirPath]);
      setActiveTab("children");
      void runAnalysis(dirPath);
    },
    [currentPath, runAnalysis],
  );

  const handleJumpHistory = useCallback(
    (index: number) => {
      const target = history[index];
      if (!target || index === history.length - 1) return;
      setHistory((prev) => prev.slice(0, index + 1));
      void runAnalysis(target);
    },
    [history, runAnalysis],
  );

  const handleStepBack = useCallback(() => {
    if (history.length <= 1) return;
    const nextHistory = history.slice(0, -1);
    const target = nextHistory[nextHistory.length - 1];
    setHistory(nextHistory);
    void runAnalysis(target);
  }, [history, runAnalysis]);

  const handleOpenInPane = useCallback(
    (targetPath: string) => {
      onNavigateToPath(targetPath);
      onClose();
    },
    [onNavigateToPath, onClose],
  );

  const handleCleanEmptyDirs = useCallback(async () => {
    if (cleaning) return;
    setCleaning(true);
    try {
      const removed = await callCommand<string[]>("clean_empty_dirs", {
        path: currentPath,
        dry_run: false,
      });
      const count = Array.isArray(removed) ? removed.length : 0;
      if (count > 0) {
        onNotify(
          "success",
          `Удалено ${pluralizeRu(count, "пустая папка", "пустые папки", "пустых папок")}`,
        );
        onChanged();
      } else {
        onNotify("info", "Пустые папки не обнаружены");
      }
      await runAnalysis(currentPath);
    } catch (err) {
      onNotify("error", `Не удалось очистить пустые папки: ${formatApiError(err)}`);
    } finally {
      setCleaning(false);
    }
  }, [cleaning, currentPath, onChanged, onNotify, runAnalysis]);

  const sortedChildren = useMemo(() => {
    if (!result?.children) return [];
    return [...result.children].sort((a, b) => b.size - a.size);
  }, [result]);

  const sortedLargest = useMemo(() => {
    if (!result?.largest_files) return [];
    return [...result.largest_files].sort((a, b) => b.size - a.size);
  }, [result]);

  const emptyDirs = result?.empty_dirs ?? [];

  if (!open) return null;

  return (
    <div
      className="stga-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="stga-dialog"
        data-testid="storage-analyzer-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-stga-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="stga-topbar">
          <div className="stga-topbar-left">
            {history.length > 1 ? (
              <button
                type="button"
                className="stga-icon-btn"
                onClick={handleStepBack}
                aria-label="Назад к родительской папке"
                title="Назад"
              >
                <ArrowLeft size={19} strokeWidth={2} />
              </button>
            ) : (
              <span className="stga-title-badge" aria-hidden="true">
                <HardDrive size={18} strokeWidth={2} />
              </span>
            )}
            <div className="stga-title-block">
              <h2 id="rs-stga-dialog-title" className="stga-title">
                Анализ хранилища
              </h2>
              <span className="stga-subtitle" title={currentPath}>
                {currentPath}
              </span>
            </div>
          </div>

          <div className="stga-topbar-actions">
            <button
              type="button"
              className="stga-icon-btn"
              onClick={() => handleOpenInPane(currentPath)}
              aria-label="Открыть эту папку в панели"
              title="Открыть папку в панели"
            >
              <FolderOpen size={18} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="stga-icon-btn"
              onClick={() => void runAnalysis(currentPath)}
              disabled={loading}
              aria-label="Обновить анализ"
              title="Обновить"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "stga-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="stga-icon-btn"
              onClick={onClose}
              aria-label="Закрыть анализ хранилища"
              title="Закрыть"
            >
              <X size={19} strokeWidth={2} />
            </button>
          </div>
        </header>

        {loading && (
          <div className="stga-progress-track" role="progressbar" aria-label="Сканирование">
            <div className="stga-progress-bar" />
          </div>
        )}

        {history.length > 1 && (
          <nav className="stga-path-bar" aria-label="История переходов">
            {history.map((crumbPath, idx) => {
              const isCurrent = idx === history.length - 1;
              return (
                <button
                  key={`${crumbPath}-${idx}`}
                  type="button"
                  className={`stga-crumb-btn ${isCurrent ? "is-current" : ""}`}
                  onClick={() => handleJumpHistory(idx)}
                  title={crumbPath}
                >
                  <span>{idx === 0 ? `Корень (${getPathBasename(crumbPath)})` : getPathBasename(crumbPath)}</span>
                  {!isCurrent && <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />}
                </button>
              );
            })}
          </nav>
        )}

        <div className="stga-body">
          {/* Summary Card */}
          <section className="stga-summary-card" aria-label="Сводка по хранилищу">
            <div className="stga-summary-top">
              <span className="stga-summary-total-label">Занятый объём в каталоге</span>
              <span className="stga-summary-total-value">
                {result ? formatBytes(result.total_size) : loading ? "…" : "0 Б"}
              </span>
            </div>

            <div className="stga-stat-grid">
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Объектов в корне</span>
                <span className="stga-stat-value">
                  {result ? sortedChildren.length.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Файлов</span>
                <span className="stga-stat-value">
                  {result ? result.total_files.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Папок</span>
                <span className="stga-stat-value">
                  {result ? result.total_dirs.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div
                className={`stga-stat-tile ${
                  emptyDirs.length > 0 ? "stga-stat-tile--highlight" : ""
                }`}
              >
                <span className="stga-stat-label">Пустых папок</span>
                <span className="stga-stat-value">
                  {result ? emptyDirs.length.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
            </div>
          </section>

          {/* MD3 Segmented Tabs */}
          <div className="stga-tabs" role="tablist" aria-label="Разделы анализа">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "children"}
              className={`stga-tab-btn ${activeTab === "children" ? "is-active" : ""}`}
              onClick={() => setActiveTab("children")}
            >
              <span className="stga-tab-label">Папки и файлы</span>
              {result && <span className="stga-tab-count">{sortedChildren.length}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "largest"}
              className={`stga-tab-btn ${activeTab === "largest" ? "is-active" : ""}`}
              onClick={() => setActiveTab("largest")}
            >
              <span className="stga-tab-label">Крупнейшие</span>
              {result && <span className="stga-tab-count">{sortedLargest.length}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "empty"}
              className={`stga-tab-btn ${activeTab === "empty" ? "is-active" : ""}`}
              onClick={() => setActiveTab("empty")}
            >
              <span className="stga-tab-label">Пустые папки</span>
              {result && <span className="stga-tab-count">{emptyDirs.length}</span>}
            </button>
          </div>

          {/* Error State */}
          {errorMsg && !loading && (
            <div className="stga-state-box" role="alert">
              <span className="stga-state-icon stga-state-icon--error" aria-hidden="true">
                <AlertTriangle size={22} strokeWidth={2} />
              </span>
              <h3 className="stga-state-title">Не удалось проанализировать каталог</h3>
              <p className="stga-state-desc">{errorMsg}</p>
              <button
                type="button"
                className="stga-btn-filled"
                onClick={() => void runAnalysis(currentPath)}
              >
                <RefreshCw size={15} strokeWidth={2} />
                <span>Повторить</span>
              </button>
            </div>
          )}

          {/* Initial Loading State */}
          {loading && !result && (
            <div className="stga-state-box">
              <span className="stga-state-icon" aria-hidden="true">
                <RefreshCw size={22} strokeWidth={2} className="stga-spin" />
              </span>
              <h3 className="stga-state-title">Сканирование хранилища…</h3>
              <p className="stga-state-desc">
                Подсчитываем размер папок, крупнейшие файлы и пустые каталоги.
              </p>
            </div>
          )}

          {/* Tab 1: Children Breakdown */}
          {result && activeTab === "children" && (
            <section className="stga-list" aria-label="Папки и файлы">
              {sortedChildren.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <FolderOpen size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Каталог пуст</h3>
                  <p className="stga-state-desc">
                    В выбранной папке нет вложенных файлов или подпапок.
                  </p>
                </div>
              ) : (
                sortedChildren.map((entry) => {
                  const pct = clampBarPercent(entry.percent, entry.size);
                  const pctLabel =
                    entry.percent >= 10
                      ? `${entry.percent.toFixed(1)}%`
                      : entry.percent > 0 && entry.percent < 0.1
                        ? "<0.1%"
                        : `${entry.percent.toFixed(1)}%`;

                  return (
                    <div key={entry.path} className="stga-entry-card">
                      <div className="stga-entry-row">
                        <button
                          type="button"
                          className="stga-entry-main"
                          onClick={() => {
                            if (entry.is_dir) {
                              handleDrillDown(entry.path);
                            } else {
                              handleOpenInPane(resolveParentDir(entry.path));
                            }
                          }}
                          title={
                            entry.is_dir
                              ? `Открыть анализ папки ${entry.name}`
                              : `Перейти к файлу ${entry.name}`
                          }
                        >
                          {renderEntryIcon(entry.name, entry.is_dir)}
                          <div className="stga-entry-text">
                            <span className="stga-entry-name">{entry.name}</span>
                            <span className="stga-entry-meta">
                              {entry.is_dir
                                ? pluralizeRu(entry.file_count, "файл", "файла", "файлов")
                                : "Файл · нажмите, чтобы перейти"}
                            </span>
                          </div>
                        </button>

                        <div className="stga-entry-right">
                          <div className="stga-entry-nums">
                            <span className="stga-entry-size">
                              {formatBytes(entry.size)}
                            </span>
                            <span className="stga-entry-pct">{pctLabel}</span>
                          </div>
                          <button
                            type="button"
                            className="stga-nav-btn"
                            onClick={() =>
                              handleOpenInPane(
                                entry.is_dir ? entry.path : resolveParentDir(entry.path),
                              )
                            }
                            aria-label={`Перейти в панели: ${entry.name}`}
                            title="Открыть в панели"
                          >
                            <ArrowUpRight size={15} strokeWidth={2} />
                          </button>
                        </div>
                      </div>

                      <div className="stga-bar-track" aria-hidden="true">
                        <div
                          className={`stga-bar-fill ${
                            entry.is_dir ? "" : "stga-bar-fill--file"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* Tab 2: Largest Files */}
          {result && activeTab === "largest" && (
            <section className="stga-list" aria-label="Крупнейшие файлы">
              {sortedLargest.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <File size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Файлы не найдены</h3>
                  <p className="stga-state-desc">
                    В этом каталоге и его подпапках нет файлов для отображения.
                  </p>
                </div>
              ) : (
                sortedLargest.map((file, index) => {
                  const pct = clampBarPercent(file.percent, file.size);
                  const relPath = getRelativeDisplayPath(file.path, currentPath);

                  return (
                    <div key={file.path} className="stga-entry-card">
                      <div className="stga-entry-row">
                        <button
                          type="button"
                          className="stga-entry-main"
                          onClick={() => handleOpenInPane(resolveParentDir(file.path))}
                          title={file.path}
                        >
                          <span
                            className={`stga-rank-pill ${
                              index < 3 ? "stga-rank-pill--top" : ""
                            }`}
                          >
                            #{index + 1}
                          </span>
                          {renderEntryIcon(file.name, false)}
                          <div className="stga-entry-text">
                            <span className="stga-entry-name">{file.name}</span>
                            <span className="stga-entry-meta" title={file.path}>
                              {relPath}
                            </span>
                          </div>
                        </button>

                        <div className="stga-entry-right">
                          <div className="stga-entry-nums">
                            <span className="stga-entry-size">
                              {formatBytes(file.size)}
                            </span>
                            <span className="stga-entry-pct">
                              {file.percent.toFixed(1)}%
                            </span>
                          </div>
                          <button
                            type="button"
                            className="stga-nav-btn"
                            onClick={() => handleOpenInPane(resolveParentDir(file.path))}
                            aria-label={`Показать папку файла ${file.name}`}
                            title="Открыть папку файла"
                          >
                            <ArrowUpRight size={15} strokeWidth={2} />
                          </button>
                        </div>
                      </div>

                      <div className="stga-bar-track" aria-hidden="true">
                        <div
                          className="stga-bar-fill stga-bar-fill--file"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* Tab 3: Empty Directories */}
          {result && activeTab === "empty" && (
            <section className="stga-list" aria-label="Пустые папки">
              {emptyDirs.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <CheckCircle2 size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Пустых папок не найдено</h3>
                  <p className="stga-state-desc">
                    Каталог {getPathBasename(currentPath)} уже чист от пустых подпапок.
                  </p>
                </div>
              ) : (
                <>
                  <div className="stga-empty-banner">
                    <div className="stga-empty-banner-info">
                      <span className="stga-empty-banner-title">
                        Обнаружено{" "}
                        {pluralizeRu(
                          emptyDirs.length,
                          "пустая папка",
                          "пустые папки",
                          "пустых папок",
                        )}
                      </span>
                      <span className="stga-empty-banner-desc">
                        Безопасная очистка удалит только каталоги без файлов внутри.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="stga-btn-danger"
                      disabled={cleaning || loading}
                      onClick={() => void handleCleanEmptyDirs()}
                    >
                      {cleaning ? (
                        <RefreshCw size={15} strokeWidth={2} className="stga-spin" />
                      ) : (
                        <Trash2 size={15} strokeWidth={2} />
                      )}
                      <span>
                        {cleaning ? "Очистка…" : "Очистить пустые папки"}
                      </span>
                    </button>
                  </div>

                  {emptyDirs.map((dirPath) => (
                    <button
                      key={dirPath}
                      type="button"
                      className="stga-empty-dir-row"
                      onClick={() => handleOpenInPane(dirPath)}
                      title={`Перейти к ${dirPath}`}
                    >
                      <span
                        className="stga-entry-icon stga-entry-icon--folder"
                        aria-hidden="true"
                      >
                        <FolderX size={17} strokeWidth={2} />
                      </span>
                      <span className="stga-empty-dir-path">
                        {getRelativeDisplayPath(dirPath, currentPath)}
                      </span>
                      <ArrowUpRight size={15} strokeWidth={2} aria-hidden="true" />
                    </button>
                  ))}
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
