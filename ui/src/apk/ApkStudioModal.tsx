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

import "./ApkStudioModal.css";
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

