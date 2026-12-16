import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Binary,
  Check,
  ChevronRight,
  Copy,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileText,
  Folder,
  Hash,
  Image as ImageIcon,
  Info,
  Link2,
  Package,
  RefreshCw,
  Shield,
  X,
} from "lucide-react";
import { get_entry_properties, set_permissions } from "../api";
import type { EntryProperties } from "../types";
import {
  formatApiError,
  formatBytes,
  formatDate,
  getFileCategory,
  pluralizeRu,
  type FileCategory,
} from "../utils/format";

export interface PropertiesModalProps {
  open: boolean;
  path: string | null;
  onClose: () => void;
  onChanged: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const PERM_ROWS: {
  label: string;
  read: number;
  write: number;
  exec: number;
}[] = [
  { label: "Владелец", read: 0o400, write: 0o200, exec: 0o100 },
  { label: "Группа", read: 0o040, write: 0o020, exec: 0o010 },
  { label: "Остальные", read: 0o004, write: 0o002, exec: 0o001 },
];

const SPECIAL_BITS: { label: string; bit: number; hint: string }[] = [
  { label: "SUID", bit: 0o4000, hint: "Set User ID (4000)" },
  { label: "SGID", bit: 0o2000, hint: "Set Group ID (2000)" },
  { label: "Sticky", bit: 0o1000, hint: "Sticky Bit (1000)" },
];

const OCTAL_PRESETS = ["0644", "0755", "0600", "0777"];

function parseOctalMode(raw: string): number | null {
  const cleaned = raw.trim().replace(/^0[oO]/, "");
  if (!/^[0-7]{3,4}$/.test(cleaned)) {
    return null;
  }
  const value = Number.parseInt(cleaned, 8);
  if (Number.isNaN(value) || value < 0 || value > 0o7777) {
    return null;
  }
  return value;
}

function formatOctalMode(bits: number): string {
  return (bits & 0o7777).toString(8).padStart(4, "0");
}

function formatSymbolicMode(bits: number): string {
  const b = bits & 0o7777;
  const ur = b & 0o400 ? "r" : "-";
  const uw = b & 0o200 ? "w" : "-";
  const ux =
    b & 0o4000 ? (b & 0o100 ? "s" : "S") : b & 0o100 ? "x" : "-";

  const gr = b & 0o040 ? "r" : "-";
  const gw = b & 0o020 ? "w" : "-";
  const gx =
    b & 0o2000 ? (b & 0o010 ? "s" : "S") : b & 0o010 ? "x" : "-";

  const or = b & 0o004 ? "r" : "-";
  const ow = b & 0o002 ? "w" : "-";
  const ox =
    b & 0o1000 ? (b & 0o001 ? "t" : "T") : b & 0o001 ? "x" : "-";

  return `${ur}${uw}${ux}${gr}${gw}${gx}${or}${ow}${ox}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function renderCategoryIcon(
  category: FileCategory,
  isSymlink?: boolean,
  extension?: string | null,
) {
  if (isSymlink) return <Link2 size={18} strokeWidth={2} />;
  const ext = (extension || "").toLowerCase().replace(/^\./, "");
  if (ext === "apk" || ext === "aab") {
    return <Package size={18} strokeWidth={2} />;
  }
  switch (category) {
    case "folder":
      return <Folder size={18} strokeWidth={2} />;
    case "archive":
      return <FileArchive size={18} strokeWidth={2} />;
    case "code":
      return <FileCode2 size={18} strokeWidth={2} />;
    case "config":
      return <FileCog size={18} strokeWidth={2} />;
    case "image":
      return <ImageIcon size={18} strokeWidth={2} />;
    case "binary":
      return <Binary size={18} strokeWidth={2} />;
    case "text":
      return <FileText size={18} strokeWidth={2} />;
    default:
      return <File size={18} strokeWidth={2} />;
  }
}

const STYLE_ID = "rs-properties-modal-md3";

const MODAL_CSS = `
.prop-backdrop {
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
.prop-dialog {
  width: 100%;
  max-width: 720px;
  max-height: 90dvh;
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
.prop-topbar {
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
.prop-topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 0;
}
.prop-topbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.prop-icon-btn {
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
.prop-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.prop-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.prop-entry-badge {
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
.prop-title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.prop-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prop-subtitle {
  font-size: 12px;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prop-done-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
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
.prop-done-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}
.prop-done-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.prop-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px calc(18px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.prop-center {
  padding: 40px 16px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13.5px;
}
.prop-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 13px;
}
.prop-alert-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.prop-retry-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-on-error-container);
  background: transparent;
  color: var(--md-sys-color-on-error-container);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.prop-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.prop-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.prop-section-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.prop-section-icon {
  color: var(--md-sys-color-primary);
  flex-shrink: 0;
}
.prop-path-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.prop-path-text {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
  min-width: 0;
}
.prop-copy-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
}
.prop-copy-icon-btn.is-copied {
  background: var(--md-ext-color-success-container);
  border-color: var(--md-ext-color-success);
  color: var(--md-ext-color-on-success-container);
}
.prop-symlink-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 11px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.prop-symlink-label {
  font-size: 11px;
  font-weight: 600;
  opacity: 0.85;
}
.prop-symlink-val {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--font-mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.prop-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.prop-meta-tile {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  min-width: 0;
}
.prop-meta-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.prop-meta-val {
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prop-meta-val--mono {
  font-family: var(--font-mono);
}
.prop-meta-sub {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prop-meta-sub--mono {
  font-family: var(--font-mono);
}
.prop-symbolic-badge {
  padding: 3px 10px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.prop-matrix {
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  overflow: hidden;
}
.prop-matrix-head,
.prop-matrix-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 68px 68px 68px;
  align-items: center;
}
.prop-matrix-head {
  padding: 8px 10px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.prop-matrix-head > span:not(:first-child) {
  text-align: center;
}
.prop-matrix-row {
  padding: 4px 10px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.prop-matrix-row:last-child {
  border-bottom: none;
}
.prop-matrix-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface);
}
.prop-matrix-cell {
  display: flex;
  align-items: center;
  justify-content: center;
}
.prop-check-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  cursor: pointer;
}
.prop-check-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--md-sys-shape-corner-xs);
  border: 2px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-primary);
  transition: background-color 140ms ease, border-color 140ms ease;
}
.prop-check-btn.is-checked .prop-check-box {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}
.prop-check-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.prop-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.prop-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.prop-filter-chip.is-active {
  background: var(--md-sys-color-tertiary-container);
  border-color: var(--md-sys-color-tertiary);
  color: var(--md-sys-color-on-tertiary-container);
}
.prop-chmod-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}
.prop-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.prop-octal-input {
  width: 104px;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.08em;
  outline: none;
}
.prop-octal-input:focus {
  border-color: var(--md-sys-color-primary);
}
.prop-octal-input.is-invalid {
  border-color: var(--md-sys-color-error);
}
.prop-preset-btn {
  height: 36px;
  padding: 0 11px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.prop-preset-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-secondary-container);
}
.prop-inline-err {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--md-sys-color-error);
}
.prop-chmod-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 2px;
}
.prop-recursive-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
  background: transparent;
  border: none;
  padding: 4px 0;
}
.prop-recursive-toggle:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.prop-tonal-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.prop-tonal-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.prop-muted-note {
  margin: 0;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  line-height: 1.45;
}
.prop-hash-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.prop-hash-item {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.prop-hash-item.is-matched {
  border-color: var(--md-ext-color-success);
  background: color-mix(in srgb, var(--md-ext-color-success-container) 32%, var(--md-sys-color-surface-container-lowest));
}
.prop-hash-algo {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 700;
  color: var(--md-sys-color-primary);
}
.prop-hash-val {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface);
  word-break: break-all;
  min-width: 0;
}
.prop-hash-copy {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.prop-hash-copy.is-copied {
  background: var(--md-ext-color-success-container);
  border-color: var(--md-ext-color-success);
  color: var(--md-ext-color-on-success-container);
}
.prop-verify-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
}
.prop-verify-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.prop-verify-input {
  width: 100%;
  min-width: 0;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 12.5px;
  outline: none;
}
.prop-verify-input:focus {
  border-color: var(--md-sys-color-primary);
}
.prop-verify-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 11.5px;
  font-weight: 600;
}
.prop-verify-badge--match {
  background: var(--md-ext-color-success-container);
  color: var(--md-ext-color-on-success-container);
}
.prop-verify-badge--mismatch {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.prop-spin {
  animation: prop-rotate 900ms linear infinite;
}
@keyframes prop-rotate {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 639px) {
  .prop-backdrop {
    padding: 0;
  }
  .prop-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background: var(--md-sys-color-surface);
  }
  .prop-entry-badge {
    display: none;
  }
  .prop-body {
    padding: 12px 12px calc(18px + env(safe-area-inset-bottom));
    gap: 10px;
  }
  .prop-card {
    padding: 12px;
  }
  .prop-matrix-head,
  .prop-matrix-row {
    grid-template-columns: minmax(0, 1fr) 54px 54px 54px;
  }
  .prop-hash-item {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "algo copy"
      "val val";
    gap: 6px;
  }
  .prop-hash-algo {
    grid-area: algo;
  }
  .prop-hash-copy {
    grid-area: copy;
  }
  .prop-hash-val {
    grid-area: val;
    font-size: 11px;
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

export function PropertiesModal({
  open,
  path,
  onClose,
  onChanged,
  onNotify,
}: PropertiesModalProps) {
  const [data, setData] = useState<EntryProperties | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Visual chmod state
  const [modeBits, setModeBits] = useState<number>(0o644);
  const [octalInput, setOctalInput] = useState<string>("0644");
  const [recursive, setRecursive] = useState(false);
  const [savingPerms, setSavingPerms] = useState(false);

  // Checksums state
  const [computingHashes, setComputingHashes] = useState(false);
  const [verifyInput, setVerifyInput] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const reqSeqRef = useRef(0);

  useEffect(() => {
    ensureModalStyles();
  }, []);

  const loadProperties = useCallback(
    async (targetPath: string, withHashes: boolean) => {
      const seq = ++reqSeqRef.current;
      if (withHashes) {
        setComputingHashes(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const res = await get_entry_properties(targetPath, withHashes);
        if (reqSeqRef.current !== seq) return;
        setData(res);
        const rawOctal = (res.mode_octal || "").trim().replace(/^0[oO]/, "");
        const parsed = parseOctalMode(
          rawOctal.length > 4 ? rawOctal.slice(-4) : rawOctal,
        );
        if (parsed !== null) {
          setModeBits(parsed);
          setOctalInput(formatOctalMode(parsed));
        } else {
          setOctalInput(res.mode_octal || "0644");
        }
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        const msg = formatApiError(err);
        if (withHashes) {
          onNotify("error", msg);
        } else {
          setError(msg);
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
          setComputingHashes(false);
        }
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (!open || !path) return;
    setData(null);
    setError(null);
    setRecursive(false);
    setVerifyInput("");
    setCopiedKey(null);
    void loadProperties(path, false);
  }, [open, path, loadProperties]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingPerms) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, savingPerms, onClose]);

  const parsedOctal = useMemo(() => parseOctalMode(octalInput), [octalInput]);
  const octalValid = parsedOctal !== null;

  const checksumRows = useMemo(() => {
    if (!data?.checksums) return [];
    return [
      { key: "crc32", label: "CRC32", value: data.checksums.crc32 },
      { key: "md5", label: "MD5", value: data.checksums.md5 },
      { key: "sha1", label: "SHA-1", value: data.checksums.sha1 },
      { key: "sha256", label: "SHA-256", value: data.checksums.sha256 },
    ];
  }, [data?.checksums]);

  const verificationResult = useMemo(() => {
    const normalized = verifyInput.trim().toLowerCase().replace(/\s+/g, "");
    if (!normalized || !data?.checksums) {
      return null;
    }
    const matched = checksumRows.find(
      (row) => row.value.trim().toLowerCase() === normalized,
    );
    if (matched) {
      return { matched: true as const, algorithm: matched.label };
    }
    return { matched: false as const, algorithm: null };
  }, [verifyInput, data?.checksums, checksumRows]);

  if (!open || !path) return null;

  const toggleBit = (bit: number) => {
    const next = (modeBits ^ bit) & 0o7777;
    setModeBits(next);
    setOctalInput(formatOctalMode(next));
  };

  const handleOctalChange = (raw: string) => {
    setOctalInput(raw);
    const parsed = parseOctalMode(raw);
    if (parsed !== null) {
      setModeBits(parsed);
    }
  };

  const applyPreset = (preset: string) => {
    const parsed = parseOctalMode(preset);
    if (parsed !== null) {
      setModeBits(parsed);
      setOctalInput(formatOctalMode(parsed));
    }
  };

  const handleApplyPermissions = async () => {
    if (!path || parsedOctal === null || savingPerms) return;
    const normalized = formatOctalMode(parsedOctal);
    const applyRecursive = Boolean(data?.entry.is_dir && recursive);

    setSavingPerms(true);
    try {
      await set_permissions(path, normalized, applyRecursive);
      onNotify(
        "success",
        `Права обновлены: ${normalized}${applyRecursive ? " (рекурсивно)" : ""}`,
      );
      onChanged();
      await loadProperties(path, Boolean(data?.checksums));
    } catch (err) {
      onNotify("error", formatApiError(err));
    } finally {
      setSavingPerms(false);
    }
  };

  const handleCopy = async (key: string, label: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      onNotify("info", `${label} скопирован в буфер обмена`);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } else {
      onNotify("error", "Не удалось скопировать в буфер обмена");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Свойства и права доступа"
      className="prop-backdrop"
      onClick={() => {
        if (!savingPerms) onClose();
      }}
    >
      <div className="prop-dialog" onClick={(e) => e.stopPropagation()}>
        {/* 48px MD3 Full-Screen Dialog Top App Bar */}
        <header className="prop-topbar">
          <div className="prop-topbar-left">
            <button
              type="button"
              aria-label="Закрыть"
              disabled={savingPerms}
              onClick={onClose}
              className="prop-icon-btn"
            >
              <X size={20} strokeWidth={2} />
            </button>
            <span className="prop-entry-badge" aria-hidden="true">
              {data ? (
                renderCategoryIcon(
                  getFileCategory(data.entry),
                  data.entry.is_symlink,
                  data.entry.extension,
                )
              ) : (
                <Info size={18} strokeWidth={2} />
              )}
            </span>
            <div className="prop-title-block">
              <h2 className="prop-title">
                {data ? data.entry.name : "Свойства"}
              </h2>
              <span className="prop-subtitle">
                {data
                  ? data.entry.is_symlink
                    ? "Символическая ссылка"
                    : data.entry.is_dir
                      ? "Папка"
                      : "Файл"
                  : "Загрузка метаданных…"}
              </span>
            </div>
          </div>

          <div className="prop-topbar-actions">
            <button
              type="button"
              aria-label="Обновить свойства"
              disabled={loading || computingHashes || savingPerms}
              onClick={() => void loadProperties(path, Boolean(data?.checksums))}
              className="prop-icon-btn"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "prop-spin" : undefined}
              />
            </button>
            <button
              type="button"
              disabled={savingPerms}
              onClick={onClose}
              className="prop-done-btn"
            >
              Готово
            </button>
          </div>
        </header>

        {/* Scrollable Body */}
        <div className="prop-body">
          {loading && !data ? (
            <div className="prop-center">Загрузка свойств объекта…</div>
          ) : error && !data ? (
            <div role="alert" className="prop-alert">
              <div className="prop-alert-main">
                <AlertTriangle size={16} strokeWidth={2} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadProperties(path, false)}
                className="prop-retry-btn"
              >
                Повторить
              </button>
            </div>
          ) : data ? (
            <>
              {/* Metadata Card */}
              <section className="prop-card">
                <h3 className="prop-section-title">
                  <Info size={15} strokeWidth={2} className="prop-section-icon" />
                  <span>Основные сведения</span>
                </h3>

                <div className="prop-path-box">
                  <span className="prop-path-text">{data.entry.path}</span>
                  <button
                    type="button"
                    aria-label="Копировать путь"
                    title="Копировать путь"
                    onClick={() => void handleCopy("path", "Путь", data.entry.path)}
                    className={`prop-copy-icon-btn ${copiedKey === "path" ? "is-copied" : ""}`}
                  >
                    {copiedKey === "path" ? (
                      <Check size={15} strokeWidth={2.4} />
                    ) : (
                      <Copy size={15} strokeWidth={2} />
                    )}
                  </button>
                </div>

                {data.target_path && (
                  <div className="prop-symlink-box">
                    <span className="prop-symlink-label">Цель ссылки</span>
                    <span className="prop-symlink-val">
                      <ChevronRight size={14} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                      <span>{data.target_path}</span>
                    </span>
                  </div>
                )}

                <div className="prop-meta-grid">
                  <div className="prop-meta-tile">
                    <span className="prop-meta-label">Общий размер</span>
                    <span className="prop-meta-val prop-meta-val--mono">
                      {formatBytes(data.total_size)}
                    </span>
                    <span className="prop-meta-sub prop-meta-sub--mono">
                      {data.total_size.toLocaleString("ru-RU")} Б
                    </span>
                  </div>

                  <div className="prop-meta-tile">
                    <span className="prop-meta-label">Содержимое</span>
                    <span className="prop-meta-val">
                      {pluralizeRu(data.total_files, "файл", "файла", "файлов")}
                    </span>
                    <span className="prop-meta-sub">
                      {pluralizeRu(data.total_dirs, "папка", "папки", "папок")}
                    </span>
                  </div>

                  <div className="prop-meta-tile">
                    <span className="prop-meta-label">Изменён</span>
                    <span className="prop-meta-val prop-meta-val--mono">
                      {formatDate(data.entry.modified_unix)}
                    </span>
                    <span className="prop-meta-sub">
                      {data.entry.readonly ? "Только чтение" : "Доступна запись"}
                    </span>
                  </div>

                  <div className="prop-meta-tile">
                    <span className="prop-meta-label">Владелец / Права</span>
                    <span className="prop-meta-val prop-meta-val--mono">
                      {data.uid ?? "—"} : {data.gid ?? "—"}
                    </span>
                    <span className="prop-meta-sub prop-meta-sub--mono">
                      {data.entry.permissions} ({data.mode_octal})
                    </span>
                  </div>
                </div>
              </section>

              {/* Visual chmod Matrix */}
              <section className="prop-card">
                <div className="prop-section-head">
                  <h3 className="prop-section-title">
                    <Shield size={15} strokeWidth={2} className="prop-section-icon" />
                    <span>Права доступа (chmod)</span>
                  </h3>
                  <span className="prop-symbolic-badge">
                    {formatSymbolicMode(modeBits)}
                  </span>
                </div>

                {/* 3x3 Matrix */}
                <div className="prop-matrix">
                  <div className="prop-matrix-head">
                    <span>Категория</span>
                    <span title="Чтение (4)">R (4)</span>
                    <span title="Запись (2)">W (2)</span>
                    <span title="Выполнение (1)">X (1)</span>
                  </div>
                  {PERM_ROWS.map((row) => (
                    <div key={row.label} className="prop-matrix-row">
                      <span className="prop-matrix-label">{row.label}</span>
                      {[
                        { bit: row.read, name: "Чтение" },
                        { bit: row.write, name: "Запись" },
                        { bit: row.exec, name: "Выполнение" },
                      ].map((cell) => {
                        const checked = Boolean(modeBits & cell.bit);
                        return (
                          <div key={cell.bit} className="prop-matrix-cell">
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={checked}
                              aria-label={`${row.label}: ${cell.name}`}
                              disabled={savingPerms}
                              onClick={() => toggleBit(cell.bit)}
                              className={`prop-check-btn ${checked ? "is-checked" : ""}`}
                            >
                              <span className="prop-check-box" aria-hidden="true">
                                {checked && <Check size={13} strokeWidth={3} />}
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>

                {/* Special Bits: SUID / SGID / Sticky */}
                <div className="prop-chips-row">
                  {SPECIAL_BITS.map((sp) => {
                    const checked = Boolean(modeBits & sp.bit);
                    return (
                      <button
                        key={sp.label}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        title={sp.hint}
                        disabled={savingPerms}
                        onClick={() => toggleBit(sp.bit)}
                        className={`prop-filter-chip ${checked ? "is-active" : ""}`}
                      >
                        {checked && <Check size={13} strokeWidth={2.6} />}
                        <span>{sp.label}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Octal input + Presets */}
                <div className="prop-chmod-row">
                  <div className="prop-field">
                    <label htmlFor="chmod-octal-input" className="prop-meta-label">
                      Восьмеричный код
                    </label>
                    <input
                      id="chmod-octal-input"
                      type="text"
                      maxLength={4}
                      value={octalInput}
                      disabled={savingPerms}
                      onChange={(e) => handleOctalChange(e.target.value)}
                      placeholder="0755"
                      className={`prop-octal-input ${!octalValid ? "is-invalid" : ""}`}
                    />
                  </div>

                  <div className="prop-field">
                    <span className="prop-meta-label">Шаблоны</span>
                    <div className="prop-chips-row">
                      {OCTAL_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={savingPerms}
                          onClick={() => applyPreset(preset)}
                          className={`prop-preset-btn ${
                            formatOctalMode(modeBits) === preset ? "is-active" : ""
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {!octalValid && (
                  <p role="alert" className="prop-inline-err">
                    <AlertTriangle size={14} strokeWidth={2.2} />
                    <span>Введите 3 или 4 цифры (0–7), например 0755.</span>
                  </p>
                )}

                <div className="prop-chmod-actions">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={data.entry.is_dir ? recursive : false}
                    disabled={!data.entry.is_dir || savingPerms}
                    onClick={() => setRecursive((v) => !v)}
                    className="prop-recursive-toggle"
                  >
                    <span
                      className="prop-check-box"
                      style={
                        data.entry.is_dir && recursive
                          ? {
                              background: "var(--md-sys-color-primary)",
                              borderColor: "var(--md-sys-color-primary)",
                            }
                          : undefined
                      }
                      aria-hidden="true"
                    >
                      {data.entry.is_dir && recursive && (
                        <Check size={13} strokeWidth={3} />
                      )}
                    </span>
                    <span>
                      Рекурсивно{!data.entry.is_dir ? " (только папки)" : ""}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={!octalValid || savingPerms}
                    onClick={() => void handleApplyPermissions()}
                    className="prop-done-btn"
                  >
                    <Check size={15} strokeWidth={2.4} />
                    <span>{savingPerms ? "Применение…" : "Применить права"}</span>
                  </button>
                </div>
              </section>

              {/* Checksums Section */}
              <section className="prop-card">
                <div className="prop-section-head">
                  <h3 className="prop-section-title">
                    <Hash size={15} strokeWidth={2} className="prop-section-icon" />
                    <span>Контрольные суммы</span>
                  </h3>
                  {!data.entry.is_dir && (
                    <button
                      type="button"
                      disabled={computingHashes}
                      onClick={() => void loadProperties(path, true)}
                      className="prop-tonal-btn"
                    >
                      <Hash size={14} strokeWidth={2.2} />
                      <span>
                        {computingHashes
                          ? "Вычисление…"
                          : data.checksums
                            ? "Пересчитать"
                            : "Вычислить хеши"}
                      </span>
                    </button>
                  )}
                </div>

                {data.entry.is_dir ? (
                  <p className="prop-muted-note">
                    Контрольные суммы вычисляются только для отдельных файлов.
                  </p>
                ) : (
                  <>
                    {data.checksums ? (
                      <div className="prop-hash-list">
                        {checksumRows.map((row) => {
                          const isMatch =
                            verificationResult?.matched &&
                            verificationResult.algorithm === row.label;
                          const isCopied = copiedKey === row.key;
                          return (
                            <div
                              key={row.key}
                              className={`prop-hash-item ${isMatch ? "is-matched" : ""}`}
                            >
                              <span className="prop-hash-algo">{row.label}</span>
                              <span className="prop-hash-val">{row.value}</span>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopy(row.key, row.label, row.value)
                                }
                                className={`prop-hash-copy ${isCopied ? "is-copied" : ""}`}
                              >
                                {isCopied ? (
                                  <Check size={13} strokeWidth={2.4} />
                                ) : (
                                  <Copy size={13} strokeWidth={2} />
                                )}
                                <span>{isCopied ? "Готово" : "Копир."}</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="prop-muted-note">
                        Нажмите «Вычислить хеши», чтобы рассчитать CRC32, MD5,
                        SHA-1 и SHA-256 ({formatBytes(data.entry.size)}).
                      </p>
                    )}

                    {/* Verify Hash Input */}
                    <div className="prop-verify-box">
                      <div className="prop-verify-head">
                        <label
                          htmlFor="verify-hash-input"
                          className="prop-meta-label"
                        >
                          Сверить с хешем
                        </label>
                        {verificationResult && (
                          <span
                            role="status"
                            className={`prop-verify-badge ${
                              verificationResult.matched
                                ? "prop-verify-badge--match"
                                : "prop-verify-badge--mismatch"
                            }`}
                          >
                            {verificationResult.matched ? (
                              <>
                                <Check size={13} strokeWidth={2.6} />
                                <span>Совпадает ({verificationResult.algorithm})</span>
                              </>
                            ) : (
                              <>
                                <AlertTriangle size={13} strokeWidth={2.4} />
                                <span>Не совпадает</span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                      <input
                        id="verify-hash-input"
                        type="text"
                        value={verifyInput}
                        onChange={(e) => setVerifyInput(e.target.value)}
                        placeholder="Вставьте ожидаемый CRC32, MD5, SHA-1 или SHA-256…"
                        className="prop-verify-input"
                      />
                      {verifyInput.trim() && !data.checksums && (
                        <span className="prop-muted-note">
                          Для автоматической сверки сначала вычислите хеши файла.
                        </span>
                      )}
                    </div>
                  </>
                )}
              </section>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default PropertiesModal;
