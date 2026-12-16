import type { ThemeMode } from "../types";
import { BrandDualIcon, SearchIcon, SplitViewIcon } from "./Icons";

export interface TopAppBarProps {
  activePane: "left" | "right";
  splitView: boolean;
  rootMode: boolean;
  themeMode: ThemeMode;
  onOpenDrawer: () => void;
  onToggleSplitView: () => void;
  onOpenSearch: () => void;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

const THEME_LABELS: Record<ThemeMode, string> = {
  dark: "Тёмная",
  light: "Светлая",
  system: "Системная",
};

function MenuIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 7h16M4 12h16M4 17h16"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ThemeModeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === "light") {
    return (
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="4.2" stroke="currentColor" strokeWidth="1.8" />
        <path
          d="M12 2.8v2.2M12 19v2.2M4.8 4.8l1.6 1.6M17.6 17.6l1.6 1.6M2.8 12H5M19 12h2.2M4.8 19.2l1.6-1.6M17.6 6.4l1.6-1.6"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (mode === "dark") {
    return (
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M19.5 14.4A7.6 7.6 0 0 1 9.6 4.5a7.8 7.8 0 1 0 9.9 9.9Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="1.8" />
      <path d="M12 4a8 8 0 0 1 0 16V4Z" fill="currentColor" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 .92-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 .92 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51.92H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51.92Z"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3 5 6v5.6c0 4.6 3 8.6 7 9.9 4-1.3 7-5.3 7-9.9V6l-7-3Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M12 8.5v4.5M12 16h.01"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function TopAppBar({
  activePane,
  splitView,
  rootMode,
  themeMode,
  onOpenDrawer,
  onToggleSplitView,
  onOpenSearch,
  onCycleTheme,
  onOpenSettings,
}: TopAppBarProps) {
  const paneLabel = activePane === "left" ? "Левая" : "Правая";
  const themeLabel = THEME_LABELS[themeMode];

  return (
    <header className="md3-top-bar">
      <div className="md3-top-bar__start">
        <button
          type="button"
          className="md3-icon-btn"
          onClick={onOpenDrawer}
          aria-label="Открыть меню навигации"
          title="Меню навигации"
        >
          <MenuIcon />
        </button>

        <div className="md3-top-bar__brand">
          <span className="md3-top-bar__logo" aria-hidden="true">
            <BrandDualIcon size={19} />
          </span>
          <div className="md3-top-bar__title-wrap">
            <h1 className="md3-top-bar__title">RS Manager</h1>
            <span
              className="md3-top-bar__pane-pill"
              title={`Активная панель: ${paneLabel}`}
            >
              {paneLabel}
            </span>
          </div>
        </div>

        {rootMode && (
          <button
            type="button"
            className="md3-top-bar__root-chip"
            onClick={onOpenSettings}
            title="Режим Root (su) активен — нажмите для настройки"
          >
            <ShieldIcon />
            <span>Root</span>
          </button>
        )}
      </div>

      <div className="md3-top-bar__actions">
        <button
          type="button"
          className="md3-icon-btn md3-icon-btn--labeled"
          onClick={onOpenSearch}
          aria-label="Поиск файлов"
          title="Поиск файлов и содержимого"
        >
          <SearchIcon size={18} />
          <span className="md3-top-bar__action-label">Поиск</span>
        </button>

        <button
          type="button"
          className={`md3-icon-btn md3-icon-btn--labeled ${splitView ? "is-active" : ""}`}
          onClick={onToggleSplitView}
          aria-pressed={splitView}
          aria-label="Переключить режим двух панелей"
          title={splitView ? "Отключить режим двух панелей" : "Включить режим двух панелей"}
        >
          <SplitViewIcon size={18} />
          <span className="md3-top-bar__action-label">2 панели</span>
        </button>

        <button
          type="button"
          className="md3-icon-btn"
          onClick={onCycleTheme}
          aria-label={`Переключить тему (текущая: ${themeLabel})`}
          title={`Тема: ${themeLabel} — нажмите для смены`}
        >
          <ThemeModeIcon mode={themeMode} />
        </button>

        <button
          type="button"
          className="md3-icon-btn"
          onClick={onOpenSettings}
          aria-label="Настройки RS Manager"
          title="Настройки и тема Material You"
        >
          <SettingsIcon />
        </button>
      </div>
    </header>
  );
}
