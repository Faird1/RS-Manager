import { useEffect, useMemo } from "react";
import {
  Bug,
  Check,
  Monitor,
  Moon,
  Palette,
  Shield,
  ShieldAlert,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import {
  MD3_SEED_LIST,
  computeMd3Tokens,
} from "../theme/md3DynamicTheme";
import type { ThemeMode, ThemeSeed } from "../types";

export type SettingsPrivilegeMode = "normal" | "root" | "shizuku";

export interface SettingsShizukuStatus {
  available: boolean;
  binder_alive: boolean;
  permission_granted: boolean;
}

export interface SettingsModalProps {
  open: boolean;
  themeMode: ThemeMode;
  themeSeed: ThemeSeed;
  rootMode: boolean;
  debugToolsEnabled?: boolean;
  systemMaterialYouAvailable?: boolean;
  systemSeedHex?: string | null;
  privilegeMode?: SettingsPrivilegeMode;
  shizukuStatus?: SettingsShizukuStatus;
  onClose: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onChangeThemeSeed: (seed: ThemeSeed) => void;
  onToggleRootMode: (enabled: boolean) => void;
  onToggleDebugTools?: (enabled: boolean) => void;
  onSelectPrivilegeMode?: (mode: SettingsPrivilegeMode) => void;
  onRequestShizuku?: () => void;
}

const THEME_MODES: { id: ThemeMode; label: string }[] = [
  { id: "dark", label: "Тёмная" },
  { id: "light", label: "Светлая" },
  { id: "system", label: "Системная" },
];

const PRIVILEGE_MODES: { id: SettingsPrivilegeMode; label: string }[] = [
  { id: "normal", label: "Обычный" },
  { id: "shizuku", label: "Shizuku" },
  { id: "root", label: "Root" },
];

function ThemeModeSmallIcon({ mode }: { mode: ThemeMode }) {
  if (mode === "light") return <Sun size={14} strokeWidth={2} aria-hidden="true" />;
  if (mode === "dark") return <Moon size={14} strokeWidth={2} aria-hidden="true" />;
  return <Monitor size={14} strokeWidth={2} aria-hidden="true" />;
}

function resolveEffectiveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "light" || mode === "dark") return mode;
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
  ) {
    return "light";
  }
  return "dark";
}

export function SettingsModal({
  open,
  themeMode,
  themeSeed,
  rootMode,
  debugToolsEnabled = false,
  systemMaterialYouAvailable = false,
  systemSeedHex = null,
  privilegeMode,
  shizukuStatus,
  onClose,
  onChangeThemeMode,
  onChangeThemeSeed,
  onToggleRootMode,
  onToggleDebugTools,
  onSelectPrivilegeMode,
  onRequestShizuku,
}: SettingsModalProps) {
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

  const effectiveTheme = resolveEffectiveTheme(themeMode);

  const seedSwatches = useMemo(
    () =>
      MD3_SEED_LIST.filter((seed) => (seed.id as string) !== "system").map(
        (seed) => {
          const tokens = computeMd3Tokens(effectiveTheme, seed.id);
          return {
            ...seed,
            primary: tokens["--md-sys-color-primary"],
            tertiary: tokens["--md-sys-color-tertiary"],
          };
        },
      ),
    [effectiveTheme],
  );

  const systemSwatchTokens = useMemo(() => {
    const tokens = computeMd3Tokens(effectiveTheme, systemSeedHex || "ocean");
    return {
      primary: tokens["--md-sys-color-primary"],
      tertiary: tokens["--md-sys-color-tertiary"],
    };
  }, [effectiveTheme, systemSeedHex]);

  if (!open) return null;

  const isSystemSeedActive = (themeSeed as string) === "system";
  const effectivePrivilege: SettingsPrivilegeMode =
    privilegeMode ?? (rootMode ? "root" : "normal");

  const handleSelectPrivilege = (mode: SettingsPrivilegeMode) => {
    if (onSelectPrivilegeMode) {
      onSelectPrivilegeMode(mode);
      return;
    }
    onToggleRootMode(mode === "root");
  };

  const handleToggleRoot = (enabled: boolean) => {
    if (onSelectPrivilegeMode) {
      onSelectPrivilegeMode(enabled ? "root" : "normal");
    }
    onToggleRootMode(enabled);
  };

  const handleToggleSystemColors = () => {
    if (isSystemSeedActive) {
      onChangeThemeSeed("ocean" as ThemeSeed);
    } else {
      onChangeThemeSeed("system" as ThemeSeed);
    }
  };

  const shizukuState = shizukuStatus?.permission_granted
    ? { tone: "ok" as const, label: "Shizuku: разрешение выдано" }
    : shizukuStatus?.binder_alive
      ? { tone: "warn" as const, label: "Shizuku: служба активна, нет доступа" }
      : { tone: "muted" as const, label: "Shizuku: служба не обнаружена" };

  return (
    <div
      className="md3-sheet-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="md3-dialog"
        data-testid="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-settings-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="md3-dialog__header">
          <div className="md3-dialog__title-row">
            <span className="md3-dialog__icon" aria-hidden="true">
              <Palette size={19} strokeWidth={2} />
            </span>
            <div>
              <h2 id="rs-settings-dialog-title" className="md3-dialog__title">
                Настройки
              </h2>
              <p className="md3-dialog__subtitle">
                Material You, доступ и параметры
              </p>
            </div>
          </div>

          <button
            type="button"
            className="md3-icon-btn"
            onClick={onClose}
            aria-label="Закрыть настройки"
            title="Закрыть"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className="md3-dialog__body">
          {/* Theme Mode Segmented Control */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">Тема оформления</span>
            <div
              className="md3-segmented"
              role="radiogroup"
              aria-label="Выбор темы оформления"
            >
              {THEME_MODES.map((item) => {
                const selected = themeMode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`md3-segmented-btn ${selected ? "is-selected" : ""}`}
                    onClick={() => onChangeThemeMode(item.id)}
                  >
                    {selected ? (
                      <Check size={14} strokeWidth={2.4} aria-hidden="true" />
                    ) : (
                      <ThemeModeSmallIcon mode={item.id} />
                    )}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Material You: System Dynamic Colors + Manual HCT Swatches */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">
              Цветовая палитра Material You (HCT)
            </span>

            <div
              className={`md3-system-theme-card ${isSystemSeedActive ? "is-active" : ""}`}
            >
              <div className="md3-settings-switch-lead">
                <span
                  className="md3-system-theme-swatch"
                  style={{
                    background: `linear-gradient(135deg, ${systemSwatchTokens.primary} 0%, ${systemSwatchTokens.primary} 52%, ${systemSwatchTokens.tertiary} 52%, ${systemSwatchTokens.tertiary} 100%)`,
                  }}
                  aria-hidden="true"
                >
                  {isSystemSeedActive ? (
                    <span className="md3-seed-check">
                      <Check size={11} strokeWidth={2.8} />
                    </span>
                  ) : (
                    <Sparkles size={14} strokeWidth={2.1} color="#ffffff" />
                  )}
                </span>
                <div>
                  <div className="md3-settings-label">
                    Системные цвета (Material You)
                    {systemSeedHex && (
                      <span className="md3-system-theme-hex">
                        {systemSeedHex.toUpperCase()}
                      </span>
                    )}
                  </div>
                  <p className="md3-settings-hint">
                    {systemMaterialYouAvailable || systemSeedHex
                      ? "Динамическая палитра на основе акцента обоев Android 12+"
                      : "Доступно на Android 12+; на ПК и старых версиях используется палитра по умолчанию"}
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={isSystemSeedActive}
                aria-label="Системные цвета (Material You)"
                className={`md3-switch ${isSystemSeedActive ? "is-checked" : ""}`}
                onClick={handleToggleSystemColors}
              >
                <span className="md3-switch__thumb" />
              </button>
            </div>

            <div
              className="md3-seed-grid"
              role="radiogroup"
              aria-label="Выбор акцента Material You"
            >
              {seedSwatches.map((seed) => {
                const selected = (themeSeed as string) === seed.id;
                return (
                  <button
                    key={seed.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`md3-seed-item ${selected ? "is-selected" : ""}`}
                    onClick={() => onChangeThemeSeed(seed.id as ThemeSeed)}
                    title={`Палитра: ${seed.label} (${seed.hex})`}
                  >
                    <span
                      className="md3-seed-swatch"
                      style={{
                        background: `linear-gradient(135deg, ${seed.primary} 0%, ${seed.primary} 52%, ${seed.tertiary} 52%, ${seed.tertiary} 100%)`,
                      }}
                    >
                      {selected && (
                        <span className="md3-seed-check" aria-hidden="true">
                          <Check size={12} strokeWidth={2.8} />
                        </span>
                      )}
                    </span>
                    <span className="md3-seed-name">{seed.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Privileged Access (Shizuku / Root) */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">
              Привилегированный доступ (Shizuku / Root)
            </span>

            <div className="md3-priv-card">
              <div className="md3-settings-switch-lead">
                <span
                  className={`md3-settings-switch-icon ${
                    effectivePrivilege === "root"
                      ? "md3-settings-switch-icon--danger"
                      : effectivePrivilege === "shizuku"
                        ? "md3-settings-switch-icon--tertiary"
                        : ""
                  }`}
                  aria-hidden="true"
                >
                  {effectivePrivilege === "root" ? (
                    <ShieldAlert size={17} strokeWidth={2} />
                  ) : (
                    <Shield size={17} strokeWidth={2} />
                  )}
                </span>
                <div>
                  <div className="md3-settings-label">
                    Режим выполнения системных операций
                  </div>
                  <p className="md3-settings-hint">
                    Используется для терминала, установки APK и доступа к
                    системным каталогам
                  </p>
                </div>
              </div>

              <div
                className="md3-segmented"
                role="radiogroup"
                aria-label="Режим привилегированного доступа"
              >
                {PRIVILEGE_MODES.map((item) => {
                  const selected = effectivePrivilege === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`md3-segmented-btn ${selected ? "is-selected" : ""}`}
                      onClick={() => handleSelectPrivilege(item.id)}
                    >
                      {selected && (
                        <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                      )}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="md3-priv-card__shizuku">
                <span
                  className={`md3-status-pill md3-status-pill--${shizukuState.tone}`}
                >
                  <span className="md3-status-pill__dot" aria-hidden="true" />
                  <span>{shizukuState.label}</span>
                </span>

                <button
                  type="button"
                  className="md3-btn-tonal md3-priv-card__action"
                  disabled={!onRequestShizuku || Boolean(shizukuStatus?.permission_granted)}
                  onClick={() => onRequestShizuku?.()}
                >
                  Запросить разрешение Shizuku
                </button>
              </div>

              <div className="md3-priv-card__root-row">
                <div>
                  <div className="md3-settings-label">
                    Режим суперпользователя (Root / su)
                  </div>
                  <p className="md3-settings-hint">
                    Выполнять команды через бинарник su при наличии root-доступа
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={rootMode || effectivePrivilege === "root"}
                  aria-label="Режим суперпользователя Root"
                  className={`md3-switch ${rootMode || effectivePrivilege === "root" ? "is-checked" : ""}`}
                  onClick={() =>
                    handleToggleRoot(!(rootMode || effectivePrivilege === "root"))
                  }
                >
                  <span className="md3-switch__thumb" />
                </button>
              </div>
            </div>
          </section>

          {/* Developer Tools */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">Отладка</span>

            <div className="md3-settings-switch-card">
              <div className="md3-settings-switch-lead">
                <span className="md3-settings-switch-icon" aria-hidden="true">
                  <Bug size={17} strokeWidth={2} />
                </span>
                <div>
                  <div className="md3-settings-label">
                    Eruda DevTools (Отладка на телефоне)
                  </div>
                  <p className="md3-settings-hint">
                    Встроенная мобильная консоль, DOM-инспектор и лог ошибок
                    прямо в приложении
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={debugToolsEnabled}
                aria-label="Eruda DevTools (Отладка на телефоне)"
                disabled={!onToggleDebugTools}
                className={`md3-switch ${debugToolsEnabled ? "is-checked" : ""}`}
                onClick={() => onToggleDebugTools?.(!debugToolsEnabled)}
              >
                <span className="md3-switch__thumb" />
              </button>
            </div>
          </section>

          {/* Technical About Footer */}
          <footer className="md3-about-footer" aria-label="О приложении">
            <p className="md3-about-footer__title">О приложении</p>
            <p className="md3-about-footer__meta">
              RS Manager v0.2.0 · Rust / Tauri v2 / Material Design 3
            </p>
          </footer>
        </div>

        <div className="md3-dialog__actions">
          <button
            type="button"
            className="md3-btn-filled"
            onClick={onClose}
          >
            Готово
          </button>
        </div>
      </div>
    </div>
  );
}
