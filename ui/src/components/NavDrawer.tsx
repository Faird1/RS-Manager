import { useEffect } from "react";
import type { BookmarkPath } from "../types";
import { BrandDualIcon, CloseIcon } from "./Icons";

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
}

function StorageIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4.17a2 2 0 0 1 1.48.66L12.6 6.2c.38.42.92.66 1.48.66H18.5A2.5 2.5 0 0 1 21 9.36v8.14A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AppsIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" stroke="currentColor" strokeWidth="1.75" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" stroke="currentColor" strokeWidth="1.75" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" stroke="currentColor" strokeWidth="1.75" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" stroke="currentColor" strokeWidth="1.75" />
    </svg>
  );
}

function SignatureIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3 5 6v5.5c0 4.5 2.9 8.4 7 9.8 4.1-1.4 7-5.3 7-9.8V6l-7-3Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="m9 12.2 2.1 2.1 4.2-4.4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NetworkIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5Z"
        stroke="currentColor"
        strokeWidth="1.65"
      />
    </svg>
  );
}

function WifiIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3.5 9.5a12.5 12.5 0 0 1 17 0M6.8 13a8 8 0 0 1 10.4 0M10.2 16.4a3.2 3.2 0 0 1 3.6 0"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="12" cy="19.2" r="1.2" fill="currentColor" />
    </svg>
  );
}

function TerminalIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5H16.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DiffIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4.5" width="7.5" height="15" rx="1.8" stroke="currentColor" strokeWidth="1.7" />
      <rect x="13" y="4.5" width="7.5" height="15" rx="1.8" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M6 10h2.5M7.25 8.75v2.5M15.5 14H18"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PaletteIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.5a8.5 8.5 0 1 0 0 17h1.4a2.1 2.1 0 0 0 1.5-3.6 1.8 1.8 0 0 1 1.3-3.1h1.3A3.5 3.5 0 0 0 21 10.3C21 6.4 17 3.5 12 3.5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="10.5" r="1.1" fill="currentColor" />
      <circle cx="11.5" cy="7.8" r="1.1" fill="currentColor" />
      <circle cx="15.5" cy="9.5" r="1.1" fill="currentColor" />
    </svg>
  );
}

function RootIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M9 4.5 7 19.5M17 4.5l-2 15M4.5 9.5h15.5M4 14.5h15.5"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
      />
    </svg>
  );
}

function normalizePath(p: string): string {
  if (!p) return "";
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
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

  if (!open) return null;

  const normalizedCurrent = normalizePath(currentPath);

  const runAndClose = (fn: () => void) => {
    fn();
    onClose();
  };

  return (
    <div
      className="md3-drawer-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <aside
        className="md3-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Меню навигации RS Manager"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="md3-drawer__header">
          <div className="md3-drawer__brand">
            <span className="md3-top-bar__logo" aria-hidden="true">
              <BrandDualIcon size={19} />
            </span>
            <div className="md3-drawer__item-text">
              <h2 className="md3-drawer__brand-title">RS Manager</h2>
              <p className="md3-drawer__brand-sub">
                Активная панель: {activePaneTitle}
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
            <CloseIcon size={18} />
          </button>
        </div>

        <nav className="md3-drawer__scroll" aria-label="Разделы RS Manager">
          {/* Section 1: Хранилища и закладки */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">Хранилища и закладки</h3>
            {bookmarks.length === 0 ? (
              <div className="md3-drawer__empty">Нет доступных закладок</div>
            ) : (
              bookmarks.map((bm) => {
                const isActive =
                  normalizedCurrent !== "" &&
                  normalizedCurrent === normalizePath(bm.path);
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
                      <StorageIcon />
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
                <AppsIcon />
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
                <SignatureIcon />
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
          </section>

          <div className="md3-drawer__divider" />

          {/* Section 3: Сеть и передача */}
          <section className="md3-drawer__section">
            <h3 className="md3-drawer__section-title">Сеть и передача</h3>
            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenNetwork)}
            >
              <span className="md3-drawer__item-icon">
                <NetworkIcon />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Сетевые диски
                </span>
                <span className="md3-drawer__item-sub">
                  FTP, FTPS, WebDAV
                </span>
              </span>
            </button>

            <button
              type="button"
              className={`md3-drawer__item ${wifiRunning ? "is-active" : ""}`}
              onClick={() => runAndClose(onOpenWifiShare)}
            >
              <span className="md3-drawer__item-icon">
                <WifiIcon />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">
                  Wi-Fi обмен файлами
                </span>
                <span className="md3-drawer__item-sub">
                  Доступ к файлам через браузер ПК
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
              onClick={() => runAndClose(onOpenTerminal)}
            >
              <span className="md3-drawer__item-icon">
                <TerminalIcon />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">Терминал (Shell)</span>
                <span className="md3-drawer__item-sub">
                  Командная строка и su
                </span>
              </span>
            </button>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenDirDiff)}
            >
              <span className="md3-drawer__item-icon">
                <DiffIcon />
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
            <div className="md3-drawer__switch-row">
              <div className="md3-drawer__brand">
                <span className="md3-drawer__item-icon">
                  <RootIcon />
                </span>
                <div className="md3-drawer__item-text">
                  <span className="md3-drawer__item-label">Режим Root (su)</span>
                  <span className="md3-drawer__item-sub">
                    Привилегированный доступ
                  </span>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={rootMode}
                aria-label="Переключить режим Root"
                className={`md3-switch ${rootMode ? "is-checked" : ""}`}
                onClick={() => onToggleRootMode(!rootMode)}
              >
                <span className="md3-switch__thumb" />
              </button>
            </div>

            <button
              type="button"
              className="md3-drawer__item"
              onClick={() => runAndClose(onOpenSettings)}
            >
              <span className="md3-drawer__item-icon">
                <PaletteIcon />
              </span>
              <span className="md3-drawer__item-text">
                <span className="md3-drawer__item-label">Настройки темы</span>
                <span className="md3-drawer__item-sub">
                  Material You, светлая/тёмная палитра
                </span>
              </span>
            </button>
          </section>
        </nav>
      </aside>
    </div>
  );
}
