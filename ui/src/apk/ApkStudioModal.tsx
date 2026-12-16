import { useCallback, useEffect, useState } from "react";
import type { ApkInfo, ApkStudioModalProps, ApkStudioTab } from "../types";
import { getPathBasename } from "../utils/format";
import { ApkOverviewTab } from "./ApkOverviewTab";
import { ApkSignCloneTab, type SignCloneSection } from "./ApkSignCloneTab";
import { ArscTranslatorTab } from "./ArscTranslatorTab";
import { AxmlEditorTab } from "./AxmlEditorTab";
import { DexExplorerTab } from "./DexExplorerTab";
import { InstalledAppsTab } from "./InstalledAppsTab";

type ModalTabId = "overview" | "axml" | "arsc" | "dex" | "sign_clone" | "installed";

const TABS: { id: ModalTabId; label: string }[] = [
  { id: "overview", label: "Обзор" },
  { id: "axml", label: "Manifest / AXML" },
  { id: "arsc", label: "Ресурсы ARSC" },
  { id: "dex", label: "DEX / Smali" },
  { id: "sign_clone", label: "Клон и Подпись" },
  { id: "installed", label: "Приложения" },
];

function isSplitBundle(path: string | null): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".xapk") ||
    lower.endsWith(".apks") ||
    lower.endsWith(".apkm")
  );
}

function resolveTabState(
  initialTab: ApkStudioTab | undefined,
  apkPath: string | null,
): { tab: ModalTabId; signSection: SignCloneSection } {
  if (initialTab === "sign") {
    return { tab: "sign_clone", signSection: "sign" };
  }
  if (initialTab === "clone") {
    return { tab: "sign_clone", signSection: "clone" };
  }
  if (
    initialTab === "overview" ||
    initialTab === "axml" ||
    initialTab === "arsc" ||
    initialTab === "dex" ||
    initialTab === "installed"
  ) {
    return { tab: initialTab, signSection: "clone" };
  }
  if (!apkPath) {
    return { tab: "installed", signSection: "clone" };
  }
  if (isSplitBundle(apkPath)) {
    return { tab: "sign_clone", signSection: "merge" };
  }
  return { tab: "overview", signSection: "clone" };
}

export function ApkStudioModal(props: ApkStudioModalProps) {
  const {
    open,
    apkPath,
    initialTab,
    targetPaneDir,
    onClose,
    onOpenInCodeEditor,
    onNavigatePane,
    onRefreshPanes,
    onNotify,
  } = props;

  const [currentApkPath, setCurrentApkPath] = useState<string | null>(apkPath);
  const [manualPathInput, setManualPathInput] = useState(apkPath ?? "");
  const [activeTab, setActiveTab] = useState<ModalTabId>(
    () => resolveTabState(initialTab, apkPath).tab,
  );
  const [signSection, setSignSection] = useState<SignCloneSection>(
    () => resolveTabState(initialTab, apkPath).signSection,
  );
  const [cachedInfo, setCachedInfo] = useState<ApkInfo | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  // Sync state whenever modal opens or target apkPath/initialTab changes
  useEffect(() => {
    if (!open) return;
    setCurrentApkPath(apkPath);
    setManualPathInput(apkPath ?? "");
    setCachedInfo(null);
    const resolved = resolveTabState(initialTab, apkPath);
    setActiveTab(resolved.tab);
    setSignSection(resolved.signSection);
  }, [open, apkPath, initialTab]);

  // Close on Escape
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

  const handleSwitchStudioTab = useCallback((tab: ApkStudioTab) => {
    if (tab === "sign") {
      setActiveTab("sign_clone");
      setSignSection("sign");
    } else if (tab === "clone") {
      setActiveTab("sign_clone");
      setSignSection("clone");
    } else {
      setActiveTab(tab);
    }
  }, []);

  const handleSelectApk = useCallback((nextPath: string) => {
    const trimmed = nextPath.trim();
    if (!trimmed) return;
    setCurrentApkPath(trimmed);
    setManualPathInput(trimmed);
    setCachedInfo(null);
    setReloadToken((n) => n + 1);
    if (isSplitBundle(trimmed)) {
      setActiveTab("sign_clone");
      setSignSection("merge");
    } else {
      setActiveTab("overview");
    }
  }, []);

  const handleApkMutated = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  const handleNavigateArchive = useCallback(
    (virtualPath: string) => {
      onNavigatePane(virtualPath);
      onClose();
    },
    [onNavigatePane, onClose],
  );

  if (!open) {
    return null;
  }

  const requiresApk =
    activeTab === "overview" ||
    activeTab === "axml" ||
    activeTab === "arsc" ||
    activeTab === "dex";

  return (
    <div
      className="apks-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="APK Студия"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <style>{APK_STUDIO_CSS}</style>

      <div className="apks-shell">
        {/* MD3 Top App Bar */}
        <header className="apks-topbar">
          <div className="apks-brand">
            <div className="apks-brand-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                <path
                  d="M6.5 9.5h11a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-6.5a2 2 0 0 1 2-2Z"
                  fill="currentColor"
                  fillOpacity="0.18"
                  stroke="currentColor"
                  strokeWidth="1.7"
                />
                <path
                  d="M8.5 9.5a3.5 3.5 0 0 1 7 0M9.3 4.8 8 3.3M14.7 4.8 16 3.3"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                />
                <circle cx="9.8" cy="14.5" r="1.1" fill="currentColor" />
                <circle cx="14.2" cy="14.5" r="1.1" fill="currentColor" />
              </svg>
            </div>
            <div className="apks-brand-text">
              <div className="apks-title-row">
                <h2 className="apks-title">APK Студия</h2>
                <span className="apks-free-pill">100% Бесплатно</span>
              </div>
              <div className="apks-subtitle mono" title={currentApkPath ?? ""}>
                {currentApkPath
                  ? `${getPathBasename(currentApkPath)} • ${currentApkPath}`
                  : "Выберите APK-файл или установленное приложение"}
              </div>
            </div>
          </div>

          <div className="apks-topbar-actions">
            {currentApkPath && (
              <button
                type="button"
                className="apks-btn-tonal apks-btn-xs"
                onClick={() => handleNavigateArchive(`${currentApkPath}!/`)}
                title="Открыть содержимое APK как архив в файловой панели"
              >
                Открыть архив
              </button>
            )}
            <button
              type="button"
              className="apks-close-btn"
              onClick={onClose}
              aria-label="Закрыть APK Студию"
              title="Закрыть (Esc)"
            >
              ✕
            </button>
          </div>
        </header>

        {/* Scrollable MD3 Primary Tabs */}
        <nav className="apks-tabs" role="tablist" aria-label="Разделы APK Студии">
          {TABS.map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`apks-tab-btn ${isSelected ? "is-active" : ""}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {isSelected && <span className="apks-tab-indicator" />}
              </button>
            );
          })}
        </nav>

        {/* Active Tab Viewport */}
        <div className="apks-body">
          {requiresApk && !currentApkPath ? (
            <div className="apks-state-box">
              <div className="apks-empty-card">
                <h3 className="apks-card-title">APK-файл не выбран</h3>
                <p className="apks-card-desc">
                  Укажите путь к файлу <code>.apk</code>, <code>.xapk</code> или{" "}
                  <code>.apks</code>, либо выберите установленное приложение.
                </p>
                <div className="apks-row-gap" style={{ width: "100%" }}>
                  <input
                    type="text"
                    className="apks-input mono"
                    value={manualPathInput}
                    onChange={(e) => setManualPathInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && manualPathInput.trim()) {
                        handleSelectApk(manualPathInput);
                      }
                    }}
                    placeholder={`${targetPaneDir ? `${targetPaneDir.replace(/\/+$/, "")}/` : "/"}app.apk`}
                  />
                  <button
                    type="button"
                    className="apks-btn-filled"
                    disabled={!manualPathInput.trim()}
                    onClick={() => handleSelectApk(manualPathInput)}
                  >
                    Открыть
                  </button>
                </div>
                <div className="apks-row-gap" style={{ marginTop: "12px" }}>
                  <button
                    type="button"
                    className="apks-btn-tonal"
                    onClick={() => setActiveTab("installed")}
                  >
                    Выбрать из установленных приложений
                  </button>
                  <button
                    type="button"
                    className="apks-btn-outlined"
                    onClick={() => {
                      setActiveTab("sign_clone");
                      setSignSection("merge");
                    }}
                  >
                    Объединить .xapk / .apks
                  </button>
                </div>
              </div>
            </div>
          ) : activeTab === "overview" && currentApkPath ? (
            <ApkOverviewTab
              apkPath={currentApkPath}
              reloadToken={reloadToken}
              onNavigatePane={handleNavigateArchive}
              onSwitchTab={handleSwitchStudioTab}
              onInfoLoaded={setCachedInfo}
              onNotify={onNotify}
            />
          ) : activeTab === "axml" && currentApkPath ? (
            <AxmlEditorTab
              apkPath={currentApkPath}
              onOpenInCodeEditor={(path) => {
                onOpenInCodeEditor(path);
              }}
              onRefreshPanes={onRefreshPanes}
              onApkMutated={handleApkMutated}
              onNotify={onNotify}
            />
          ) : activeTab === "arsc" && currentApkPath ? (
            <ArscTranslatorTab
              apkPath={currentApkPath}
              onRefreshPanes={onRefreshPanes}
              onApkMutated={handleApkMutated}
              onNotify={onNotify}
            />
          ) : activeTab === "dex" && currentApkPath ? (
            <DexExplorerTab
              apkPath={currentApkPath}
              onRefreshPanes={onRefreshPanes}
              onNotify={onNotify}
            />
          ) : activeTab === "sign_clone" ? (
            <ApkSignCloneTab
              apkPath={currentApkPath}
              apkInfo={cachedInfo}
              targetPaneDir={targetPaneDir}
              initialSection={signSection}
              onOpenApk={handleSelectApk}
              onRefreshPanes={onRefreshPanes}
              onApkMutated={handleApkMutated}
              onNotify={onNotify}
            />
          ) : (
            <InstalledAppsTab
              targetPaneDir={targetPaneDir}
              onOpenInStudio={handleSelectApk}
              onRefreshPanes={onRefreshPanes}
              onNotify={onNotify}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export default ApkStudioModal;

const APK_STUDIO_CSS = `
.apks-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent);
  backdrop-filter: blur(6px);
}

.apks-shell {
  width: min(1180px, 100%);
  height: min(880px, 94dvh);
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-xl);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}

.apks-topbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.apks-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.apks-brand-icon {
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.apks-brand-text {
  min-width: 0;
  flex: 1;
}

.apks-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.apks-free-pill {
  padding: 2px 9px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.apks-subtitle {
  margin-top: 2px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.apks-close-btn {
  width: 36px;
  height: 36px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  transition: background 140ms ease, color 140ms ease;
}

.apks-close-btn:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

/* Scrollable MD3 Tabs */
.apks-tabs {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 0 12px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  overflow-x: auto;
  scrollbar-width: none;
}

.apks-tabs::-webkit-scrollbar {
  display: none;
}

.apks-tab-btn {
  position: relative;
  flex-shrink: 0;
  padding: 12px 16px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: color 140ms ease, background 140ms ease;
  border-radius: var(--md-sys-shape-corner-sm) var(--md-sys-shape-corner-sm) 0 0;
}

.apks-tab-btn:hover {
  color: var(--md-sys-color-on-surface);
  background: color-mix(in srgb, var(--md-sys-color-primary) 8%, transparent);
}

.apks-tab-btn.is-active {
  color: var(--md-sys-color-primary);
}

.apks-tab-indicator {
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 0;
  height: 3px;
  border-radius: 3px 3px 0 0;
  background: var(--md-sys-color-primary);
}

/* Body & Layout */
.apks-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px;
  background: var(--md-sys-color-surface);
  display: flex;
  flex-direction: column;
}

.apks-tab-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.apks-tab-fill {
  flex: 1;
  min-height: 0;
}

.apks-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.apks-row-gap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* Cards */
.apks-card {
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-lg);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.apks-card--compact {
  padding: 12px 14px;
  gap: 10px;
}

.apks-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.apks-card-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.apks-card-desc {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-section-heading {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--md-sys-color-on-surface-variant);
  padding: 4px 2px 0;
}

/* Hero Card */
.apks-hero-card {
  background: linear-gradient(
    135deg,
    var(--md-sys-color-surface-container-high),
    var(--md-sys-color-surface-container)
  );
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-xl);
  padding: 18px;
  box-shadow: var(--md-sys-elevation-1);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.apks-hero-main {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}

.apks-hero-avatar {
  flex-shrink: 0;
  width: 56px;
  height: 56px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: flex;
  align-items: center;
  justify-content: center;
}

.apks-hero-meta {
  min-width: 0;
  flex: 1;
}

.apks-hero-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.apks-hero-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-pkg-copy {
  margin-top: 3px;
  padding: 2px 8px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: color-mix(in srgb, var(--md-sys-color-primary) 14%, transparent);
  color: var(--md-sys-color-primary);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  word-break: break-all;
}

.apks-pkg-copy:hover {
  background: color-mix(in srgb, var(--md-sys-color-primary) 22%, transparent);
}

.apks-hero-path {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-hero-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.apks-stat-tile {
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-md);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.apks-stat-label {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-stat-value {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.apks-quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* MD3 Buttons */
.apks-btn-filled,
.apks-btn-tonal,
.apks-btn-outlined,
.apks-btn-text {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 16px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 140ms ease, background 140ms ease, opacity 140ms ease;
  white-space: nowrap;
}

.apks-btn-xs {
  padding: 6px 12px;
  font-size: 12px;
}

.apks-btn-filled {
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.apks-btn-filled:hover:not(:disabled) {
  filter: brightness(1.08);
}

.apks-btn-tonal {
  border: none;
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.apks-btn-tonal:hover:not(:disabled) {
  filter: brightness(1.08);
}

.apks-btn-outlined {
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-primary);
}

.apks-btn-outlined:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}

.apks-btn-text {
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
}

.apks-btn-text:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}

.apks-btn-filled:disabled,
.apks-btn-tonal:disabled,
.apks-btn-outlined:disabled,
.apks-btn-text:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Badges & Chips */
.apks-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 11.5px;
  font-weight: 600;
}

.apks-badge--primary {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.apks-badge--secondary {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.apks-badge--tertiary {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.apks-badge--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.apks-badge--muted {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.apks-count-pill {
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  font-weight: 700;
}

.apks-chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.apks-chip-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
}

.apks-chip {
  flex-shrink: 0;
  padding: 6px 12px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}

.apks-chip:hover {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.apks-chip.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: var(--md-sys-color-primary);
}

/* Certificate Grid */
.apks-cert-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.apks-cert-row {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  gap: 10px;
  align-items: start;
  font-size: 12.5px;
}

.apks-cert-label {
  color: var(--md-sys-color-on-surface-variant);
  font-weight: 600;
}

.apks-cert-value {
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-cert-copy {
  padding: 4px 8px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-primary);
  text-align: left;
  cursor: pointer;
  font-size: 12px;
  word-break: break-all;
}

.apks-cert-copy:hover {
  border-color: var(--md-sys-color-primary);
}

.apks-unsigned-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 13px;
}

/* Accordions */
.apks-accordions-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.apks-accordion {
  padding: 0;
  gap: 0;
  overflow: hidden;
}

.apks-accordion-header {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
  font-size: 14px;
  font-weight: 600;
  text-align: left;
}

.apks-accordion-header:hover {
  background: var(--md-sys-color-surface-container);
}

.apks-accordion-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.apks-chevron {
  transition: transform 160ms ease;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-chevron.is-open {
  transform: rotate(180deg);
}

.apks-accordion-body {
  padding: 0 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  padding-top: 12px;
}

.apks-list-scroll {
  max-height: 260px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.apks-list-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.apks-list-row:hover {
  border-color: var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
}

.apks-list-row-text {
  overflow-wrap: anywhere;
}

.apks-copy-hint {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--md-sys-color-primary);
  opacity: 0;
  transition: opacity 120ms ease;
}

.apks-list-row:hover .apks-copy-hint {
  opacity: 1;
}

/* Inputs & Selects */
.apks-input,
.apks-select {
  width: 100%;
  min-width: 0;
  padding: 9px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13.5px;
  outline: none;
  transition: border-color 140ms ease;
}

.apks-input--compact {
  padding: 7px 10px;
  font-size: 12.5px;
}

.apks-input:focus,
.apks-select:focus {
  border-color: var(--md-sys-color-primary);
}

.apks-select {
  width: auto;
  cursor: pointer;
}

.apks-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-label-sm {
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
}

.apks-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.apks-field-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 240px;
}

/* MD3 Switch */
.apks-switch-row {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  user-select: none;
}

.apks-switch-row input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
}

.apks-switch-track {
  position: relative;
  width: 44px;
  height: 24px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  border: 1px solid var(--md-sys-color-outline);
  transition: background 150ms ease, border-color 150ms ease;
}

.apks-switch-thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--md-sys-color-outline);
  transition: transform 150ms ease, background 150ms ease;
}

.apks-switch-row input:checked + .apks-switch-track {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}

.apks-switch-row input:checked + .apks-switch-track .apks-switch-thumb {
  transform: translateX(20px);
  background: var(--md-sys-color-on-primary);
}

.apks-inline-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  user-select: none;
}

/* AXML Editor */
.apks-axml-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.apks-toolbar-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.apks-find-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 220px;
  flex: 1;
  max-width: 380px;
}

.apks-code-shell {
  flex: 1;
  min-height: 360px;
  display: flex;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  overflow: hidden;
}

.apks-code-gutter {
  flex-shrink: 0;
  width: 48px;
  padding: 12px 6px;
  background: var(--md-sys-color-surface-container-low);
  border-right: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  line-height: 20px;
  text-align: right;
  overflow: hidden;
  user-select: none;
}

.apks-gutter-line {
  height: 20px;
}

.apks-code-editor {
  flex: 1;
  width: 100%;
  min-height: 360px;
  padding: 12px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  line-height: 20px;
  resize: none;
  outline: none;
  white-space: pre;
  overflow: auto;
  tab-size: 2;
}

.apks-code-editor.is-wrap {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.apks-status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
}

/* ARSC Translator */
.apks-arsc-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-arsc-controls .apks-input {
  flex: 1;
  min-width: 200px;
}

.apks-arsc-savebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.apks-arsc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 2px;
}

.apks-arsc-item {
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.apks-arsc-item.is-dirty {
  border-color: var(--md-sys-color-primary);
  background: color-mix(
    in srgb,
    var(--md-sys-color-primary-container) 24%,
    var(--md-sys-color-surface-container-low)
  );
}

.apks-arsc-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-arsc-key-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-arsc-key {
  font-size: 13px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.apks-arsc-meta {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-arsc-textarea {
  resize: vertical;
}

.apks-load-more {
  display: flex;
  justify-content: center;
  padding: 8px 0;
}

/* Segmented Control & Forms */
.apks-segmented {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-corner-full);
  overflow: hidden;
  background: var(--md-sys-color-surface-container-low);
}

.apks-seg-btn {
  padding: 10px 12px;
  border: none;
  border-right: 1px solid var(--md-sys-color-outline-variant);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.apks-seg-btn:last-child {
  border-right: none;
}

.apks-seg-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.apks-form-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.apks-form-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.apks-info-note {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  font-size: 13px;
}

.apks-pem-area {
  font-size: 11.5px;
  resize: vertical;
}

.apks-result-card {
  margin-top: 4px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-primary);
  background: color-mix(
    in srgb,
    var(--md-sys-color-primary-container) 22%,
    var(--md-sys-color-surface-container)
  );
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.apks-result-title {
  color: var(--md-sys-color-primary);
  font-size: 14px;
}

/* Installed Apps */
.apks-installed-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-installed-controls .apks-input {
  flex: 1;
  min-width: 220px;
}

.apks-installed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.apks-target-hint {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apks-apps-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.apks-app-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
}

.apks-app-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.apks-app-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.apks-app-name {
  font-size: 14.5px;
  color: var(--md-sys-color-on-surface);
}

.apks-app-pkg {
  font-size: 12.5px;
  color: var(--md-sys-color-primary);
  overflow-wrap: anywhere;
}

.apks-app-path {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-app-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* States */
.apks-state-box {
  flex: 1;
  min-height: 220px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  text-align: center;
  padding: 24px;
}

.apks-empty-card {
  width: min(560px, 100%);
  padding: 22px;
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.apks-state-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.apks-state-sub {
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  max-width: 520px;
  word-break: break-all;
}

.apks-muted-text {
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-muted-empty {
  font-size: 13px;
  color: var(--md-sys-color-on-surface-variant);
  padding: 6px 0;
}

.apks-error-banner {
  width: min(560px, 100%);
  padding: 14px 16px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  text-align: left;
}

.apks-spinner {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 3px solid var(--md-sys-color-outline-variant);
  border-top-color: var(--md-sys-color-primary);
  animation: apks-spin 0.8s linear infinite;
}

@keyframes apks-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 760px) {
  .apks-backdrop {
    padding: 0;
  }

  .apks-shell {
    width: 100%;
    height: 100dvh;
    border-radius: 0;
    border: none;
  }

  .apks-hero-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .apks-two-col {
    grid-template-columns: 1fr;
  }

  .apks-segmented {
    grid-template-columns: 1fr;
    border-radius: var(--md-sys-shape-corner-md);
  }

  .apks-seg-btn {
    border-right: none;
    border-bottom: 1px solid var(--md-sys-color-outline-variant);
  }

  .apks-seg-btn:last-child {
    border-bottom: none;
  }

  .apks-cert-row {
    grid-template-columns: 1fr;
    gap: 3px;
  }
}
`;
