import { useEffect } from "react";
import type { ThemeMode, ThemeSeed } from "../types";
import { CloseIcon } from "./Icons";

export interface SettingsModalProps {
  open: boolean;
  themeMode: ThemeMode;
  themeSeed: ThemeSeed;
  rootMode: boolean;
  onClose: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onChangeThemeSeed: (seed: ThemeSeed) => void;
  onToggleRootMode: (enabled: boolean) => void;
}

const THEME_MODES: { id: ThemeMode; label: string }[] = [
  { id: "dark", label: "Тёмная" },
  { id: "light", label: "Светлая" },
  { id: "system", label: "Системная" },
];

const THEME_SEEDS: { id: ThemeSeed; label: string }[] = [
  { id: "indigo", label: "Индиго" },
  { id: "emerald", label: "Изумруд" },
  { id: "violet", label: "Фиолет" },
  { id: "amber", label: "Янтарь" },
  { id: "ocean", label: "Океан" },
];

function CheckIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="m5.5 12.5 4.2 4.2 8.8-9.2"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PaletteHeaderIcon() {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.5a8.5 8.5 0 1 0 0 17h1.4a2.1 2.1 0 0 0 1.5-3.6 1.8 1.8 0 0 1 1.3-3.1h1.3A3.5 3.5 0 0 0 21 10.3C21 6.4 17 3.5 12 3.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="10.5" r="1.2" fill="currentColor" />
      <circle cx="11.5" cy="7.8" r="1.2" fill="currentColor" />
      <circle cx="15.5" cy="9.5" r="1.2" fill="currentColor" />
    </svg>
  );
}

function VerifiedOpenSourceIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="m12 2.8 2.2 2.1 3-.2 1.1 2.8 2.6 1.6-.6 3 .6 3-2.6 1.6-1.1 2.8-3-.2L12 21.2l-2.2-2.1-3 .2-1.1-2.8-2.6-1.6.6-3-.6-3 2.6-1.6 1.1-2.8 3 .2L12 2.8Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="m8.8 12.2 2.2 2.2 4.4-4.6"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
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
  onClose,
  onChangeThemeMode,
  onChangeThemeSeed,
  onToggleRootMode,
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

  if (!open) return null;

  const effectiveTheme = resolveEffectiveTheme(themeMode);

  return (
    <div
      className="md3-sheet-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="md3-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-settings-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="md3-dialog__header">
          <div className="md3-dialog__title-row">
            <span className="md3-dialog__icon" aria-hidden="true">
              <PaletteHeaderIcon />
            </span>
            <div>
              <h2 id="rs-settings-dialog-title" className="md3-dialog__title">
                Настройки
              </h2>
              <p className="md3-dialog__subtitle">
                Оформление Material You и системные параметры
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
            <CloseIcon size={18} />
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
                    {selected && <CheckIcon size={15} />}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Material You 5-Seed Palette Picker */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">
              Цветовая палитра Material You
            </span>
            <div
              className="md3-seed-grid"
              role="radiogroup"
              aria-label="Выбор акцента Material You"
            >
              {THEME_SEEDS.map((seed) => {
                const selected = themeSeed === seed.id;
                return (
                  <button
                    key={seed.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`md3-seed-item ${selected ? "is-selected" : ""}`}
                    onClick={() => onChangeThemeSeed(seed.id)}
                    title={`Палитра: ${seed.label}`}
                  >
                    <span
                      className="md3-seed-swatch"
                      data-theme={effectiveTheme}
                      data-seed={seed.id}
                    >
                      {selected && (
                        <span className="md3-seed-check" aria-hidden="true">
                          <CheckIcon size={13} />
                        </span>
                      )}
                    </span>
                    <span className="md3-seed-name">{seed.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Root Mode Toggle */}
          <section className="md3-settings-section">
            <span className="md3-settings-label">Система и права</span>
            <div className="md3-settings-switch-card">
              <div>
                <div className="md3-settings-label">
                  Режим суперпользователя (Root / su)
                </div>
                <p className="md3-settings-hint">
                  Запускать команды терминала и системные операции с правами
                  root при наличии su
                </p>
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
          </section>

          {/* 100% Free / Open Source Badge */}
          <div className="md3-foss-badge">
            <span className="md3-foss-badge__icon" aria-hidden="true">
              <VerifiedOpenSourceIcon />
            </span>
            <div>
              <p className="md3-foss-badge__title">
                100% бесплатно / Open Source (все VIP-инструменты открыты)
              </p>
              <p className="md3-foss-badge__desc">
                APK Studio, AXML/ARSC-редактор, DEX/Smali, HEX-редактор, SQLite,
                Diff, сетевые диски и Wi-Fi обмен доступны без подписок и
                ограничений.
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
