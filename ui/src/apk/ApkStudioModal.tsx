import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import {
  Cpu,
  FileCode2,
  FolderArchive,
  KeyRound,
  Languages,
  Package,
  Smartphone,
  X,
} from "lucide-react";
import type { ApkInfo, ApkStudioModalProps, ApkStudioTab } from "../types";
import { getPathBasename } from "../utils/format";
import { ApkOverviewTab } from "./ApkOverviewTab";
import { ApkSignCloneTab, type SignCloneSection } from "./ApkSignCloneTab";
import { ArscTranslatorTab } from "./ArscTranslatorTab";
import { AxmlEditorTab } from "./AxmlEditorTab";
import { DexExplorerTab } from "./DexExplorerTab";
import { InstalledAppsTab } from "./InstalledAppsTab";

type ModalTabId =
  | "overview"
  | "axml"
  | "arsc"
  | "dex"
  | "sign_clone"
  | "installed";

interface TabDef {
  id: ModalTabId;
  label: string;
  Icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
}

const TABS: TabDef[] = [
  { id: "overview", label: "Обзор", Icon: Package },
  { id: "axml", label: "Manifest/AXML", Icon: FileCode2 },
  { id: "arsc", label: "ARSC", Icon: Languages },
  { id: "dex", label: "DEX/Smali", Icon: Cpu },
  { id: "sign_clone", label: "Клон/Подпись", Icon: KeyRound },
  { id: "installed", label: "Приложения", Icon: Smartphone },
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
    privilegeMode,
    selectedSigningKeyId,
    keystoreRefreshToken,
    onInstallApk,
    onOpenKeystoreManager,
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

  const tabButtonRefs = useRef<Partial<Record<ModalTabId, HTMLButtonElement | null>>>({});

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

  // Keep active secondary tab visible on horizontal scrollable tab strip
  useEffect(() => {
    if (!open) return;
    const btn = tabButtonRefs.current[activeTab];
    btn?.scrollIntoView({
      behavior: "smooth",
      inline: "nearest",
      block: "nearest",
    });
  }, [open, activeTab]);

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
              <Package size={20} strokeWidth={2} />
            </div>
            <div className="apks-brand-text">
              <h2 className="apks-title">APK Студия</h2>
              <div className="apks-subtitle mono" title={currentApkPath ?? ""}>
                {currentApkPath
                  ? getPathBasename(currentApkPath)
                  : "Выберите APK или приложение"}
              </div>
            </div>
          </div>

          <div className="apks-topbar-actions">
            {currentApkPath && (
              <button
                type="button"
                className="apks-btn-tonal apks-topbar-archive"
                onClick={() => handleNavigateArchive(`${currentApkPath}!/`)}
                title="Открыть содержимое APK как архив в файловой панели"
                aria-label="Открыть содержимое APK как архив"
              >
                <FolderArchive size={16} strokeWidth={2} />
                <span className="apks-topbar-archive-label">Архив</span>
              </button>
            )}
            <button
              type="button"
              className="apks-icon-action"
              onClick={onClose}
              aria-label="Закрыть APK Студию"
              title="Закрыть (Esc)"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Scrollable MD3 Secondary Tabs */}
        <nav className="apks-tabs" role="tablist" aria-label="Разделы APK Студии">
          {TABS.map(({ id, label, Icon }) => {
            const isSelected = activeTab === id;
            return (
              <button
                key={id}
                ref={(el) => {
                  tabButtonRefs.current[id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`apks-tab-btn ${isSelected ? "is-active" : ""}`}
                onClick={() => setActiveTab(id)}
              >
                <Icon size={16} strokeWidth={isSelected ? 2.2 : 1.9} />
                <span>{label}</span>
                {isSelected && <span className="apks-tab-indicator" aria-hidden="true" />}
              </button>
            );
          })}
        </nav>

        {/* Active Tab Viewport */}
        <div className="apks-body">
          {requiresApk && !currentApkPath ? (
            <div className="apks-state-box">
              <div className="apks-empty-card">
                <div className="apks-empty-icon" aria-hidden="true">
                  <Package size={28} strokeWidth={1.8} />
                </div>
                <h3 className="apks-card-title">APK-файл не выбран</h3>
                <p className="apks-card-desc">
                  Укажите путь к файлу <code className="mono">.apk</code>,{" "}
                  <code className="mono">.xapk</code> или{" "}
                  <code className="mono">.apks</code>, либо выберите установленное
                  приложение.
                </p>
                <div className="apks-empty-input-row">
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
                    <Package size={16} />
                    <span>Открыть</span>
                  </button>
                </div>
                <div className="apks-empty-actions">
                  <button
                    type="button"
                    className="apks-btn-tonal"
                    onClick={() => setActiveTab("installed")}
                  >
                    <Smartphone size={16} />
                    <span>Установленные приложения</span>
                  </button>
                  <button
                    type="button"
                    className="apks-btn-outlined"
                    onClick={() => {
                      setActiveTab("sign_clone");
                      setSignSection("merge");
                    }}
                  >
                    <FolderArchive size={16} />
                    <span>Объединить .xapk / .apks</span>
                  </button>
                </div>
              </div>
            </div>
          ) : activeTab === "overview" && currentApkPath ? (
            <ApkOverviewTab
              apkPath={currentApkPath}
              reloadToken={reloadToken}
              privilegeMode={privilegeMode}
              onInstallApk={onInstallApk}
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
              selectedSigningKeyId={selectedSigningKeyId}
              keystoreRefreshToken={keystoreRefreshToken}
              onOpenKeystoreManager={onOpenKeystoreManager}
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
/* ==========================================================================
   RS Manager APK Studio — Native Android Material Design 3
   Supports Light & Dark Material You, 390px+ mobile with zero overflow
   ========================================================================== */
.apks-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--md-scrim-backdrop, color-mix(in srgb, var(--md-sys-color-scrim) 54%, transparent));
  font-family: var(--font-sans, "Roboto", system-ui, sans-serif);
}

.apks-shell {
  width: min(1160px, 100%);
  max-width: 100%;
  height: min(860px, 92dvh);
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-xl);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
  font-family: var(--font-sans, "Roboto", system-ui, sans-serif);
}

.apks-shell .mono {
  font-family: var(--font-mono, "JetBrains Mono", ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
}

/* MD3 Top App Bar */
.apks-topbar {
  flex-shrink: 0;
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px 8px 16px;
  background: var(--md-sys-color-surface-container);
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
  width: 38px;
  height: 38px;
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
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.apks-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: 0.01em;
  color: var(--md-sys-color-on-surface);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-subtitle {
  font-size: 11.5px;
  line-height: 1.3;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-topbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.apks-topbar-archive {
  height: 36px;
  padding: 0 12px;
  font-size: 12.5px;
}

.apks-icon-action {
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}

.apks-icon-action:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}

.apks-icon-action:active {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 14%, transparent);
}

/* Scrollable MD3 Secondary Tabs (clean 3px bottom indicator, zero pill clutter) */
.apks-tabs {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  gap: 0;
  padding: 0 8px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  scroll-snap-type: x proximity;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
}

.apks-tabs::-webkit-scrollbar {
  display: none;
}

.apks-tab-btn {
  position: relative;
  flex-shrink: 0;
  height: 46px;
  padding: 0 14px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
  font-weight: 500;
  letter-spacing: 0.01em;
  cursor: pointer;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  scroll-snap-align: start;
  transition: color 150ms ease, background-color 150ms ease;
}

.apks-tab-btn:hover {
  color: var(--md-sys-color-on-surface);
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent);
}

.apks-tab-btn.is-active {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}

.apks-tab-indicator {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 0;
  height: 3px;
  border-radius: 3px 3px 0 0;
  background: var(--md-sys-color-primary);
}

/* Body & Layout */
.apks-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px 18px;
  background: var(--md-sys-color-surface);
  display: flex;
  flex-direction: column;
}

.apks-tab-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
}

.apks-tab-fill {
  flex: 1;
  min-height: 0;
}

.apks-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  min-width: 0;
}

.apks-row-gap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

/* MD3 Tonal Surface Cards (zero glowing borders) */
.apks-card {
  background: var(--md-sys-color-surface-container-low);
  border: none;
  border-radius: var(--md-sys-shape-corner-lg);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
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
  min-width: 0;
}

.apks-card-title-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--md-sys-color-on-surface);
}

.apks-card-title-icon {
  color: var(--md-sys-color-primary);
  flex-shrink: 0;
}

.apks-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-card-desc {
  margin: 3px 0 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-section-heading {
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--md-sys-color-on-surface-variant);
  padding: 4px 4px 0;
}

/* Hero Tonal Card */
.apks-hero-card {
  background: var(--md-sys-color-surface-container-high);
  border: none;
  border-radius: var(--md-sys-shape-corner-lg);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.apks-hero-main {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  min-width: 0;
}

.apks-hero-avatar {
  flex-shrink: 0;
  width: 52px;
  height: 52px;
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
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.apks-hero-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.apks-hero-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
  min-width: 0;
}

.apks-pkg-copy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  max-width: 100%;
  padding: 4px 9px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-primary);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  transition: background-color 140ms ease;
}

.apks-pkg-copy span {
  overflow-wrap: anywhere;
  word-break: break-all;
}

.apks-pkg-copy svg {
  flex-shrink: 0;
  opacity: 0.85;
}

.apks-pkg-copy:hover {
  background: var(--md-sys-color-surface-container);
}

.apks-hero-path {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.apks-hero-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  min-width: 0;
}

.apks-stat-tile {
  background: var(--md-sys-color-surface-container-low);
  border: none;
  border-radius: var(--md-sys-shape-corner-md);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.apks-stat-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-stat-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

/* MD3 Buttons */
.apks-btn-filled,
.apks-btn-tonal,
.apks-btn-outlined,
.apks-btn-text {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 38px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.01em;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, filter 140ms ease, opacity 140ms ease;
  white-space: nowrap;
  max-width: 100%;
}

.apks-btn-xs {
  min-height: 32px;
  padding: 0 12px;
  font-size: 12px;
  gap: 5px;
}

.apks-btn-filled {
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.apks-btn-filled:hover:not(:disabled) {
  filter: brightness(1.06);
}

.apks-btn-tonal {
  border: none;
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.apks-btn-tonal:hover:not(:disabled) {
  filter: brightness(1.06);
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
  padding: 0 10px;
}

.apks-btn-text:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
}

.apks-btn-filled:disabled,
.apks-btn-tonal:disabled,
.apks-btn-outlined:disabled,
.apks-btn-text:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

/* Badges & Chips */
.apks-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.apks-chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.apks-chip-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  max-width: 100%;
  padding-bottom: 2px;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.apks-chip-strip::-webkit-scrollbar {
  display: none;
}

.apks-chip {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
}

.apks-chip:hover {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.apks-chip.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
  font-weight: 600;
}

/* Certificate Grid */
.apks-cert-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.apks-cert-row {
  display: grid;
  grid-template-columns: 104px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  font-size: 12.5px;
  min-width: 0;
}

.apks-cert-label {
  color: var(--md-sys-color-on-surface-variant);
  font-weight: 500;
  font-size: 12px;
}

.apks-cert-value {
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.apks-cert-copy {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 7px 10px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  text-align: left;
  cursor: pointer;
  font-size: 11.5px;
  line-height: 1.45;
  transition: background-color 140ms ease;
}

.apks-cert-copy span {
  min-width: 0;
  flex: 1;
  word-break: break-all;
  overflow-wrap: anywhere;
}

.apks-cert-copy svg {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--md-sys-color-primary);
}

.apks-cert-copy:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.apks-unsigned-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
  line-height: 1.45;
}

.apks-unsigned-text {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex: 1 1 200px;
  min-width: 0;
}

.apks-unsigned-text svg {
  flex-shrink: 0;
  margin-top: 2px;
}

/* Accordions */
.apks-accordions-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.apks-accordion {
  padding: 0;
  gap: 0;
  overflow: hidden;
}

.apks-accordion-header {
  width: 100%;
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
  font-size: 13.5px;
  font-weight: 600;
  text-align: left;
  transition: background-color 140ms ease;
}

.apks-accordion-header:hover {
  background: var(--md-sys-color-surface-container);
}

.apks-accordion-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.apks-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: transform 160ms ease;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-chevron.is-open {
  transform: rotate(180deg);
}

.apks-accordion-body {
  padding: 10px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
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
  min-height: 36px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease;
}

.apks-list-row:hover {
  background: var(--md-sys-color-surface-container-high);
}

.apks-list-row-text {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.apks-copy-icon {
  flex-shrink: 0;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.7;
  transition: color 120ms ease, opacity 120ms ease;
}

.apks-list-row:hover .apks-copy-icon {
  color: var(--md-sys-color-primary);
  opacity: 1;
}

/* Search & Input Controls (zero glowing focus rings) */
.apks-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 200px;
  min-width: 0;
  width: 100%;
}

.apks-search-icon {
  position: absolute;
  left: 12px;
  display: inline-flex;
  color: var(--md-sys-color-on-surface-variant);
  pointer-events: none;
}

.apks-search-wrap .apks-input {
  padding-left: 36px;
  padding-right: 34px;
}

.apks-search-clear {
  position: absolute;
  right: 6px;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.apks-search-clear:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.apks-input,
.apks-select {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  min-height: 38px;
  padding: 8px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  outline: none;
  transition: border-color 140ms ease;
}

.apks-input--compact {
  min-height: 34px;
  padding: 6px 10px;
  font-size: 12.5px;
}

.apks-input:focus,
.apks-select:focus {
  border-color: var(--md-sys-color-primary);
  outline: none;
}

.apks-select {
  width: auto;
  cursor: pointer;
}

.apks-label {
  font-size: 12px;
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
  min-width: 0;
}

.apks-field-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 220px;
  min-width: 0;
}

.apks-input-action-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  width: 100%;
}

.apks-input-action-row .apks-input {
  flex: 1 1 auto;
}

/* MD3 Switch */
.apks-switch-row {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface);
  user-select: none;
  min-width: 0;
}

.apks-switch-row input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
}

.apks-switch-track {
  position: relative;
  flex-shrink: 0;
  width: 46px;
  height: 26px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  border: 2px solid var(--md-sys-color-outline);
  transition: background-color 150ms ease, border-color 150ms ease;
}

.apks-switch-thumb {
  position: absolute;
  top: 50%;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--md-sys-color-outline);
  transform: translateY(-50%);
  transition: transform 150ms ease, width 150ms ease, height 150ms ease, background-color 150ms ease;
}

.apks-switch-row input:checked + .apks-switch-track {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}

.apks-switch-row input:checked + .apks-switch-track .apks-switch-thumb {
  width: 18px;
  height: 18px;
  transform: translate(19px, -50%);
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

.apks-inline-check input {
  accent-color: var(--md-sys-color-primary);
}

/* AXML Editor */
.apks-axml-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-toolbar-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-find-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 200px;
  max-width: 420px;
}

.apks-code-shell {
  flex: 1;
  min-height: 320px;
  min-width: 0;
  max-width: 100%;
  display: flex;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  overflow: hidden;
}

.apks-code-gutter {
  flex-shrink: 0;
  width: 44px;
  padding: 12px 6px;
  background: var(--md-sys-color-surface-container-low);
  border-right: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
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
  min-width: 0;
  width: 100%;
  min-height: 320px;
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
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  min-width: 0;
}

/* ARSC Translator */
.apks-arsc-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-arsc-filter-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-arsc-savebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  min-width: 0;
}

.apks-arsc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.apks-arsc-item {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  border: none;
  background: var(--md-sys-color-surface-container-low);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.apks-arsc-item.is-dirty {
  background: color-mix(
    in srgb,
    var(--md-sys-color-primary-container) 28%,
    var(--md-sys-color-surface-container-low)
  );
}

.apks-arsc-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-arsc-key-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-arsc-key {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-arsc-meta {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow-wrap: anywhere;
}

.apks-arsc-textarea {
  resize: vertical;
}

.apks-load-more {
  display: flex;
  justify-content: center;
  padding: 8px 0;
}

/* MD3 Segmented Button & Forms */
.apks-segmented {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-corner-full);
  overflow: hidden;
  background: var(--md-sys-color-surface-container-low);
  min-width: 0;
  width: 100%;
}

.apks-seg-btn {
  min-height: 40px;
  padding: 6px 10px;
  border: none;
  border-right: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  transition: background-color 140ms ease, color 140ms ease;
}

.apks-seg-btn span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apks-seg-btn svg {
  flex-shrink: 0;
}

.apks-seg-btn:last-child {
  border-right: none;
}

.apks-seg-btn:hover:not(.is-active) {
  background: var(--md-sys-color-surface-container-high);
}

.apks-seg-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  font-weight: 600;
}

.apks-form-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.apks-form-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  min-width: 0;
}

.apks-source-hint {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  min-width: 0;
  flex: 1 1 200px;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.apks-info-note {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  line-height: 1.45;
}

.apks-info-note svg {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--md-sys-color-primary);
}

.apks-pem-area {
  font-size: 11.5px;
  resize: vertical;
  line-height: 1.45;
}

.apks-result-card {
  margin-top: 4px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-md);
  border: none;
  background: var(--md-sys-color-surface-container-high);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.apks-result-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--md-sys-color-primary);
  font-size: 13.5px;
  font-weight: 600;
}

/* Installed Apps */
.apks-installed-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-installed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-target-hint {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.apks-apps-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.apks-app-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  border: none;
  background: var(--md-sys-color-surface-container-low);
  min-width: 0;
  transition: background-color 140ms ease;
}

.apks-app-card:hover {
  background: var(--md-sys-color-surface-container);
}

.apks-app-leading {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  flex: 1 1 240px;
}

.apks-app-avatar {
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.apks-app-avatar--system {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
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
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.apks-app-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.apks-app-pkg {
  font-size: 12px;
  color: var(--md-sys-color-primary);
  overflow-wrap: anywhere;
  word-break: break-all;
}

.apks-app-path {
  font-size: 11px;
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
  flex-shrink: 0;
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
  padding: 24px 16px;
  min-width: 0;
}

.apks-empty-card {
  width: min(520px, 100%);
  padding: 22px 18px;
  border-radius: var(--md-sys-shape-corner-xl);
  border: none;
  background: var(--md-sys-color-surface-container-low);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.apks-empty-icon {
  width: 52px;
  height: 52px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.apks-empty-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}

.apks-empty-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
}

.apks-state-title {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.apks-state-sub {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  max-width: 480px;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.apks-muted-text {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.apks-muted-empty {
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  padding: 4px 0;
}

.apks-error-banner {
  width: min(520px, 100%);
  padding: 14px 16px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  text-align: left;
  overflow-wrap: anywhere;
}

.apks-error-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}

.apks-spinner {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 3px solid var(--md-sys-color-surface-container-highest);
  border-top-color: var(--md-sys-color-primary);
  animation: apks-spin 0.8s linear infinite;
}

@keyframes apks-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ==========================================================================
   Mobile Full-Screen MD3 Layout (<= 680px, tuned for 390px Android screens)
   ========================================================================== */
@media (max-width: 680px) {
  .apks-backdrop {
    padding: 0;
  }

  .apks-shell {
    width: 100vw;
    max-width: 100%;
    height: 100dvh;
    border-radius: 0;
    box-shadow: none;
  }

  /* Crisp 52px MD3 Top App Bar */
  .apks-topbar {
    height: 52px;
    min-height: 52px;
    padding: 0 6px 0 12px;
    gap: 8px;
  }

  .apks-brand {
    gap: 10px;
  }

  .apks-brand-icon {
    width: 34px;
    height: 34px;
    border-radius: var(--md-sys-shape-corner-sm);
  }

  .apks-title {
    font-size: 15px;
  }

  .apks-subtitle {
    font-size: 11px;
  }

  .apks-topbar-archive {
    width: 36px;
    height: 36px;
    min-height: 36px;
    padding: 0;
  }

  .apks-topbar-archive-label {
    display: none;
  }

  .apks-tabs {
    padding: 0 4px;
  }

  .apks-tab-btn {
    height: 44px;
    padding: 0 12px;
    font-size: 12.5px;
    gap: 6px;
  }

  .apks-body {
    padding: 12px;
  }

  .apks-card {
    padding: 12px;
    border-radius: var(--md-sys-shape-corner-md);
  }

  .apks-hero-card {
    padding: 14px 12px;
    border-radius: var(--md-sys-shape-corner-md);
  }

  .apks-hero-avatar {
    width: 44px;
    height: 44px;
    border-radius: var(--md-sys-shape-corner-md);
  }

  .apks-hero-title {
    font-size: 16px;
  }

  .apks-hero-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .apks-two-col {
    grid-template-columns: minmax(0, 1fr);
  }

  .apks-cert-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }

  .apks-field-inline {
    flex-direction: column;
    align-items: stretch;
    flex-basis: 100%;
    gap: 5px;
  }

  .apks-find-group {
    max-width: 100%;
    flex-basis: 100%;
  }

  .apks-code-gutter {
    width: 38px;
    padding: 10px 4px;
    font-size: 11px;
  }

  .apks-code-editor {
    padding: 10px;
    font-size: 12px;
  }

  .apks-empty-input-row {
    flex-direction: column;
    align-items: stretch;
  }

  .apks-empty-actions .apks-btn-tonal,
  .apks-empty-actions .apks-btn-outlined {
    width: 100%;
  }

  .apks-seg-btn {
    padding: 6px 6px;
    font-size: 12px;
    gap: 4px;
  }

  .apks-form-footer {
    flex-direction: column;
    align-items: stretch;
  }

  .apks-form-footer .apks-btn-filled {
    width: 100%;
  }

  .apks-arsc-savebar {
    flex-direction: column;
    align-items: stretch;
  }

  .apks-arsc-savebar .apks-btn-filled {
    width: 100%;
  }

  .apks-app-actions {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .apks-app-actions .apks-btn-filled,
  .apks-app-actions .apks-btn-tonal {
    padding: 0 10px;
    font-size: 12px;
  }
}

@media (max-width: 420px) {
  .apks-quick-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .apks-quick-actions > :first-child {
    grid-column: 1 / -1;
  }

  .apks-quick-actions button {
    padding: 0 10px;
    font-size: 12px;
  }
}
`;
