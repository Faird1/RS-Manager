import { useEffect, useMemo } from "react";
import {
  Binary,
  Columns2,
  Download,
  FileDiff,
  FileText,
  Folder,
  Globe,
  HardDrive,
  Image,
  KeyRound,
  LayoutGrid,
  PieChart,
  Pin,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Terminal,
  Wifi,
  X,
} from "lucide-react";
import type { BookmarkPath } from "../types";

export type DrawerPrivilegeMode = "normal" | "root" | "shizuku";

export interface ShizukuStatusSnapshot {
  available: boolean;
  binder_alive: boolean;
  permission_granted: boolean;
}

export interface NavDrawerProps {
  open: boolean;
  bookmarks: BookmarkPath[];
  activePaneTitle: string;
  currentPath: string;
  rootMode: boolean;
  wifiRunning: boolean;
  onClose: () => void;
  onSelectBookmark: (path: string) => void;
  onOpenInstalledApps: () => void;
  onOpenNetwork: () => void;
  onOpenWifiShare: () => void;
  onOpenTerminal: () => void;
  onOpenDirDiff: () => void;
  onOpenApkSigner: () => void;
  onToggleRootMode: (enabled: boolean) => void;
  onOpenSettings: () => void;
  privilegeMode?: DrawerPrivilegeMode;
  shizukuStatus?: ShizukuStatusSnapshot;
  onSelectPrivilegeMode?: (mode: DrawerPrivilegeMode) => void;
  onRequestShizuku?: () => void;
  onOpenStorageAnalyzer?: () => void;
  onOpenDevToolbox?: () => void;
  onOpenKeystoreManager?: () => void;
  onPinCurrentFolder?: () => void;
  onRemoveUserBookmark?: (path: string) => void;
  userBookmarkPaths?: string[];
}

const PRIVILEGE_OPTIONS: { id: DrawerPrivilegeMode; label: string }[] = [
  { id: "normal", label: "Обычный" },
  { id: "shizuku", label: "Shizuku" },
  { id: "root", label: "Root" },
];

function normalizePath(p: string): string {
  if (!p) return "";
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function BookmarkIcon({ path, label }: { path: string; label: string }) {
  const lowerPath = path.toLowerCase();
  const lowerLabel = label.toLowerCase();

  if (lowerPath === "/" || lowerLabel.includes("корень") || lowerLabel.includes("root")) {
    return <HardDrive size={18} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (
    lowerPath.includes("emulated") ||
    lowerPath.includes("sdcard") ||
    lowerLabel.includes("память") ||
    lowerLabel.includes("внутренн")
  ) {
    return <Smartphone size={18} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (lowerPath.includes("download") || lowerLabel.includes("загрузк")) {
    return <Download size={18} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (
    lowerPath.includes("dcim") ||
    lowerPath.includes("pictures") ||
    lowerLabel.includes("фото") ||
    lowerLabel.includes("изображ")
  ) {
    return <Image size={18} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (lowerPath.includes("document") || lowerLabel.includes("документ")) {
    return <FileText size={18} strokeWidth={1.9} aria-hidden="true" />;
  }
  return <Folder size={18} strokeWidth={1.9} aria-hidden="true" />;
}

export function NavDrawer({
  open,
  bookmarks,
  activePaneTitle,
  currentPath,
  rootMode,
  wifiRunning,
  onClose,
  onSelectBookmark,
  onOpenInstalledApps,
  onOpenNetwork,
  onOpenWifiShare,
  onOpenTerminal,
  onOpenDirDiff,
  onOpenApkSigner,
  onToggleRootMode,
  onOpenSettings,
  privilegeMode,
  shizukuStatus,
  onSelectPrivilegeMode,
  onRequestShizuku,
  onOpenStorageAnalyzer,
  onOpenDevToolbox,
  onOpenKeystoreManager,
  onPinCurrentFolder,
  onRemoveUserBookmark,
  userBookmarkPaths,
}: NavDrawerProps) {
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

  const normalizedCurrent = normalizePath(currentPath);

  const userBookmarkSet = useMemo(() => {
    const set = new Set<string>();
    if (userBookmarkPaths) {
      for (const p of userBookmarkPaths) {
        set.add(normalizePath(p));
      }
    }
    return set;
  }, [userBookmarkPaths]);

  const isCurrentBookmarked = useMemo(() => {
    if (!normalizedCurrent) return false;
    return bookmarks.some((bm) => normalizePath(bm.path) === normalizedCurrent);
  }, [bookmarks, normalizedCurrent]);

  if (!open) return null;

  const effectivePrivilege: DrawerPrivilegeMode =
    privilegeMode ?? (rootMode ? "root" : "normal");

  const runAndClose = (fn: () => void) => {
    fn();
    onClose();
  };

  const handleSelectPrivilege = (mode: DrawerPrivilegeMode) => {
    if (onSelectPrivilegeMode) {
      onSelectPrivilegeMode(mode);
      return;
    }
    onToggleRootMode(mode === "root");
  };

  const shizukuBadgeState = shizukuStatus?.permission_granted
    ? { tone: "ok" as const, label: "Shizuku: доступ выдан" }
    : shizukuStatus?.binder_alive
      ? { tone: "warn" as const, label: "Shizuku: нет разрешения" }
      : { tone: "muted" as const, label: "Shizuku: не запущен" };

  return (
    <div
      className="md3-drawer-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <aside
        className="md3-drawer"
        data-testid="nav-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Меню навигации RS Manager"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="md3-drawer__header">
          <div className="md3-drawer__brand">
            <span className="md3-drawer__logo" aria-hidden="true">
              <Columns2 size={18} strokeWidth={2} />
            </span>
            <div className="md3-drawer__item-text">
              <h2 className="md3-drawer__brand-title">RS Manager</h2>
              <p className="md3-drawer__brand-sub">
                Активная: {activePaneTitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            className="md3-icon-btn"
            onClick={onClose}
            aria-label="Закрыть меню"
            title="Закрыть"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <nav className="md3-drawer__scroll" aria-label="Разделы RS Manager">
          {/* Section 1: Хранилища и закладки */}
          <section className="md3-drawer__section">
            <div className="md3-drawer__section-head">
              <h3 className="md3-drawer__section-title">Хранилища и закладки</h3>
              <button
                type="button"
                className="md3-drawer__pin-btn"
                disabled={!onPinCurrentFolder || !normalizedCurrent || isCurrentBookmarked}
                onClick={() => onPinCurrentFolder?.()}
                aria-label="Закрепить текущую папку"
                title={
                  isCurrentBookmarked
                    ? "Текущая папка уже в закладках"
                    : "Закрепить текущую папку"
                }
              >
                <Pin size={12} strokeWidth={2.2} aria-hidden="true" />
                <span>Закрепить</span>
              </button>
            </div>

            {bookmarks.length === 0 ? (
              <div className="md3-drawer__empty">Нет доступных закладок</div>
            ) : (
              bookmarks.map((bm) => {
                const normalizedBm = normalizePath(bm.path);
                const isActive =
                  normalizedCurrent !== "" && normalizedCurrent === normalizedBm;
                const isUserBookmark =
                  Boolean(onRemoveUserBookmark) && userBookmarkSet.has(normalizedBm);

                if (isUserBookmark) {
                  return (
                    <div key={bm.path} className="md3-drawer__bookmark-row">
                      <button
                        type="button"
                        className={`md3-drawer__item ${isActive ? "is-active" : ""}`}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => runAndClose(() => onSelectBookmark(bm.path))}
                        title={bm.path}
                      >
                        <span className="md3-drawer__item-icon">
                          <BookmarkIcon path={bm.path} label={bm.label} />
                        </span>
                        <span className="md3-drawer__item-text">
                          <span className="md3-drawer__item-label">{bm.label}</span>
                          <span className="md3-drawer__item-sub md3-mono">
                            {bm.path}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        className="md3-drawer__unpin-btn"
                        onClick={() => onRemoveUserBookmark?.(bm.path)}
                        aria-label={`Открепить закладку ${bm.label}`}
                        title="Открепить закладку"
                      >
                        <X size={14} strokeWidth={2.2} aria-hidden="true" />
                      </button>
                    </div>
                  );
                }

                return (
                  <button
                    key={bm.path}
                    type="button"
                    className={`md3-drawer__item ${isActive ? "is-active" : ""}`}
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => runAndClose(() => onSelectBookmark(bm.path))}
                    title={bm.path}
                  >
                    <span className="md3-drawer__item-icon">
                      <BookmarkIcon path={bm.path} label={bm.label} />
                    </span>
                    <span className="md3-drawer__item-text">
                      <span className="md3-drawer__item-label">{bm.label}</span>
                      <span className="md3-drawer__item-sub md3-mono">
                        {bm.path}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </section>

          <div className="md3-drawer__divider" />

          {/* Section 2: APK и приложения */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">APK и приложения</h3>
            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenInstalledApps)}
            >
              <span className="md3-drawer__item-icon">
                <LayoutGrid size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Установленные приложения
                </span>
                <span className="md3-drawer__item-sub">
                  Извлечение APK и анализ
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenApkSigner)}
            >
              <span className="md3-drawer__item-icon">
                <ShieldCheck size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Подпись и клонирование APK
                </span>
                <span className="md3-drawer__item-sub">
                  Zipalign, v1/v2, объединение XAPK
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              disabled={!onOpenKeystoreManager}
              onClick={() =>
                onOpenKeystoreManager && runAndClose(onOpenKeystoreManager)
              }
            >
              <span className="md3-drawer__item-icon">
                <KeyRound size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Менеджер ключей (Keystore)
                </span>
                <span className="md3-drawer__item-sub">
                  RSA-2048, X.509 и импорт PEM
                </span>
              </span>
            </button>
          </section>

          <div className="md3-drawer__divider" />

          {/* Section 3: Сеть и Wi-Fi */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">Сеть и Wi-Fi</h3>
            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenNetwork)}
            >
              <span className="md3-drawer__item-icon">
                <Globe size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">Сетевые диски</span>
                <span className="md3-drawer__item-sub">FTP, FTPS, WebDAV</span>
              </span>
            </button>

            <button
              type="button"
              className={`md3-drawer__item ${wifiRunning ? "is-active" : ""}`}
              onClick={() => runAndClose(onOpenWifiShare)}
            >
              <span className="md3-drawer__item-icon">
                <Wifi size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Wi-Fi обмен файлами
                </span>
                <span className="md3-drawer__item-sub">
                  Доступ через браузер ПК
                </span>
              </span>
              {wifiRunning && (
                <span className="md3-drawer__badge">
                  <span className="md3-drawer__badge-dot" aria-hidden="true" />
                  Активен
                </span>
              )}
            </button>
          </section>

          <div className="md3-drawer__divider" />

          {/* Section 4: Инструменты */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">Инструменты</h3>

            <button
              type="button"
              className="md3-drawer__item"
              disabled={!onOpenStorageAnalyzer}
              onClick={() =>
                onOpenStorageAnalyzer && runAndClose(onOpenStorageAnalyzer)
              }
            >
              <span className="md3-drawer__item-icon">
                <PieChart size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Анализ хранилища и очистка
                </span>
                <span className="md3-drawer__item-sub">
                  Крупные файлы и пустые папки
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              disabled={!onOpenDevToolbox}
              onClick={() => onOpenDevToolbox && runAndClose(onOpenDevToolbox)}
            >
              <span className="md3-drawer__item-icon">
                <Binary size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Конвертер / Хеши / Base64
                </span>
                <span className="md3-drawer__item-sub">
                  Base64, HEX, MD5, SHA-256, JSON
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenTerminal)}
            >
              <span className="md3-drawer__item-icon">
                <Terminal size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">Терминал (Shell)</span>
                <span className="md3-drawer__item-sub">
                  Командная строка, Shizuku и su
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenDirDiff)}
            >
              <span className="md3-drawer__item-icon">
                <FileDiff size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Сравнение папок (Diff)
                </span>
                <span className="md3-drawer__item-sub">
                  Левая панель ↔ Правая панель
                </span>
              </span>
            </button>
          </section>

          <div className="md3-drawer__divider" />

          {/* Section 5: Система */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">Система</h3>

            <div className="md3-drawer__priv-card">
              <div className="md3-drawer__priv-header">
                <span className="md3-drawer__priv-title">
                  {effectivePrivilege === "root" ? (
                    <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Shield size={15} strokeWidth={2} aria-hidden="true" />
                  )}
                  <span>Режим доступа</span>
                </span>
              </div>

              <div
                className="md3-segmented md3-drawer__priv-segmented"
                role="radiogroup"
                aria-label="Выбор режима привилегий"
              >
                {PRIVILEGE_OPTIONS.map((opt) => {
                  const selected = effectivePrivilege === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`md3-segmented-btn ${selected ? "is-selected" : ""}`}
                      onClick={() => handleSelectPrivilege(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div className="md3-drawer__shizuku-row">
                <span
                  className={`md3-status-pill md3-status-pill--${shizukuBadgeState.tone}`}
                >
                  <span className="md3-status-pill__dot" aria-hidden="true" />
                  <span>{shizukuBadgeState.label}</span>
                </span>

                {onRequestShizuku && !shizukuStatus?.permission_granted && (
                  <button
                    type="button"
                    className="md3-drawer__shizuku-btn"
                    onClick={onRequestShizuku}
                  >
                    Запросить
                  </button>
                )}
              </div>
            </div>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenSettings)}
            >
              <span className="md3-drawer__item-icon">
                <Settings size={18} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">Настройки</span>
                <span className="md3-drawer__item-sub">
                  Material You, тема и параметры
                </span>
              </span>
            </button>
          </section>
        </nav>
      </aside>
    </div>
  );
}
