import { useEffect, useMemo } from "react";
import {
  BadgeCheck,
  Bug,
  Check,
  Monitor,
  Moon,
  Palette,
  ShieldAlert,
  Sun,
  X,
} from "lucide-react";
import {
  MD3_SEED_LIST,
  computeMd3Tokens,
} from "../theme/md3DynamicTheme";
import type { ThemeMode, ThemeSeed } from "../types";

export interface SettingsModalProps {
  open: boolean;
  themeMode: ThemeMode;
  themeSeed: ThemeSeed;
  rootMode: boolean;
  debugToolsEnabled?: boolean;
  onClose: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onChangeThemeSeed: (seed: ThemeSeed) => void;
  onToggleRootMode: (enabled: boolean) => void;
  onToggleDebugTools?: (enabled: boolean) => void;
}

const THEME_MODES: { id: ThemeMode; label: string }[] = [
  { id: "dark", label: "Тёмная" },
  { id: "light", label: "Светлая" },
  { id: "system", label: "Системная" },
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
  onClose,
  onChangeThemeMode,
  onChangeThemeSeed,
  onToggleRootMode,
  onToggleDebugTools,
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
      MD3_SEED_LIST.map((seed) => {
        const tokens = computeMd3Tokens(effectiveTheme, seed.id);
        return {
          ...seed,
          primary: tokens["--md-sys-color-primary"],
          tertiary: tokens["--md-sys-color-tertiary"],
        };
      }),
    [effectiveTheme],
  );

  if (!open) return null;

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
                Material You и системные параметры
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

          {/* Material You HCT Seed Swatches */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">
              Цветовая палитра Material You (HCT)
            </span>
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

          {/* System & Developer Toggles */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">Система и отладка</span>

            <div className="md3-settings-switch-card">
              <div className="md3-settings-switch-lead">
                <span
                  className="md3-settings-switch-icon md3-settings-switch-icon--danger"
                  aria-hidden="true"
                >
                  <ShieldAlert size={17} strokeWidth={2} />
                </span>
                <div>
                  <div className="md3-settings-label">
                    Режим суперпользователя (Root / su)
                  </div>
                  <p className="md3-settings-hint">
                    Выполнять операции терминала и системные команды с правами
                    root при наличии su
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={rootMode}
                aria-label="Режим суперпользователя Root"
                className={`md3-switch ${rootMode ? "is-checked" : ""}`}
                onClick={() => onToggleRootMode(!rootMode)}
              >
                <span className="md3-switch__thumb" />
              </button>
            </div>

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

          {/* 100% Free / Open Source Badge */}
          <div className="md3-foss-badge">
            <span className="md3-foss-badge__icon" aria-hidden="true">
              <BadgeCheck size={19} strokeWidth={2} />
            </span>
            <div>
              <p className="md3-foss-badge__title">
                100% бесплатно / Open Source (все VIP-инструменты открыты)
              </p>
              <p className="md3-foss-badge__desc">
                APK Studio, AXML/ARSC-редактор, DEX/Smali, HEX-редактор, SQLite,
                Diff, сетевые диски и Wi-Fi обмен доступны без ограничений.
              </p>
            </div>
          </div>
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
