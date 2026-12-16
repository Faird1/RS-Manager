import {
  ArrowLeftRight,
  Menu,
  Monitor,
  Moon,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  Sun,
  X,
} from "lucide-react";
import type { ThemeMode } from "../types";

export type PrivilegeMode = "normal" | "root" | "shizuku";

export interface TopAppBarProps {
  activePane: "left" | "right";
  activePath: string;
  selectedCount: number;
  rootMode: boolean;
  privilegeMode?: PrivilegeMode;
  themeMode: ThemeMode;
  onOpenDrawer: () => void;
  onClearSelection: () => void;
  onOpenSearch: () => void;
  onSwapPanes: () => void;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

const THEME_LABELS: Record<ThemeMode, string> = {
  dark: "Тёмная",
  light: "Светлая",
  system: "Системная",
};

function ThemeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === "light") return <Sun size={18} strokeWidth={2} aria-hidden="true" />;
  if (mode === "dark") return <Moon size={18} strokeWidth={2} aria-hidden="true" />;
  return <Monitor size={18} strokeWidth={2} aria-hidden="true" />;
}

export function TopAppBar({
  activePane,
  activePath,
  selectedCount,
  rootMode,
  privilegeMode,
  themeMode,
  onOpenDrawer,
  onClearSelection,
  onOpenSearch,
  onSwapPanes,
  onCycleTheme,
  onOpenSettings,
}: TopAppBarProps) {
  const isContextual = selectedCount > 0;
  const paneShort = activePane === "left" ? "Л" : "П";
  const paneFull = activePane === "left" ? "Левая панель" : "Правая панель";
  const themeLabel = THEME_LABELS[themeMode];
  const effectivePrivilege: PrivilegeMode =
    privilegeMode ?? (rootMode ? "root" : "normal");

  return (
    <header
      className={`md3-top-bar ${isContextual ? "is-contextual" : ""}`}
      data-testid="top-app-bar"
    >
      <div className="md3-top-bar__start">
        {isContextual ? (
          <button
            type="button"
            className="md3-top-bar__btn"
            data-testid="clear-selection"
            onClick={onClearSelection}
            aria-label="Снять выделение"
            title="Снять выделение"
          >
            <X size={20} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="md3-top-bar__btn"
            data-testid="open-drawer"
            onClick={onOpenDrawer}
            aria-label="Открыть меню навигации"
            title="Меню навигации"
          >
            <Menu size={20} strokeWidth={2} aria-hidden="true" />
          </button>
        )}

        <div className="md3-top-bar__title-group" title={activePath || paneFull}>
          <h1 className="md3-top-bar__title">
            {isContextual ? `Выбрано: ${selectedCount}` : "RS Manager"}
          </h1>

          <span
            className="md3-top-bar__pane-tag"
            title={`Активная панель: ${paneFull}`}
            aria-label={`Активная панель: ${paneFull}`}
          >
            {paneShort}
          </span>

          {!isContextual && activePath && (
            <span className="md3-top-bar__path-preview" title={activePath}>
              {activePath}
            </span>
          )}

          {!isContextual && effectivePrivilege === "root" && (
            <button
              type="button"
              className="md3-top-bar__priv-chip md3-top-bar__root-chip"
              onClick={onOpenSettings}
              aria-label="Режим Root (su) активен"
              title="Режим Root (su) активен — открыть настройки"
            >
              <ShieldAlert size={11} strokeWidth={2.2} aria-hidden="true" />
              <span>SU</span>
            </button>
          )}

          {!isContextual && effectivePrivilege === "shizuku" && (
            <button
              type="button"
              className="md3-top-bar__priv-chip md3-top-bar__priv-chip--shizuku"
              onClick={onOpenSettings}
              aria-label="Режим Shizuku активен"
              title="Режим Shizuku активен — открыть настройки"
            >
              <Shield size={11} strokeWidth={2.2} aria-hidden="true" />
              <span>SHZ</span>
            </button>
          )}
        </div>
      </div>

      <div className="md3-top-bar__actions">
        <button
          type="button"
          className="md3-top-bar__btn"
          onClick={onOpenSearch}
          aria-label="Поиск файлов"
          title="Поиск файлов и содержимого"
        >
          <Search size={18} strokeWidth={2} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="md3-top-bar__btn"
          onClick={onSwapPanes}
          aria-label="Поменять панели местами"
          title="Поменять левую и правую панели местами"
        >
          <ArrowLeftRight size={18} strokeWidth={2} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="md3-top-bar__btn"
          onClick={onCycleTheme}
          aria-label={`Сменить тему (сейчас: ${themeLabel})`}
          title={`Тема: ${themeLabel} — нажмите для смены`}
        >
          <ThemeIcon mode={themeMode} />
        </button>

        <button
          type="button"
          className="md3-top-bar__btn"
          onClick={onOpenSettings}
          aria-label="Настройки RS Manager"
          title="Настройки и Material You"
        >
          <Settings size={18} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
