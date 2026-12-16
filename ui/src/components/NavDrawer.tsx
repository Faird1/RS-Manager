import { useEffect } from "react";
import {
  Columns2,
  Download,
  FileDiff,
  FileText,
  Folder,
  Globe,
  HardDrive,
  Image,
  LayoutGrid,
  Palette,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Terminal,
  Wifi,
  X,
} from "lucide-react";
import type { BookmarkPath } from "../types";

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
              onClick={() => runAndClose(onOpenTerminal)}
            >
              <span className="md3-drawer__item-icon">
                <Terminal size={18} strokeWidth={1.9} aria-hidden="true" />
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
            <div className="md3-drawer__switch-row">
              <div className="md3-drawer__brand">
                <span className="md3-drawer__item-icon">
                  <ShieldAlert size={18} strokeWidth={1.9} aria-hidden="true" />
                </span>
                <div className="md3-drawer__item-text">
                  <span className="md3-drawer__item-label">
                    Режим Root (su)
                  </span>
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
                <Palette size={18} strokeWidth={1.9} aria-hidden="true" />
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
