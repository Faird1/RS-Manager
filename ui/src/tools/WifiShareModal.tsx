import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Folder,
  Info,
  Play,
  RefreshCw,
  Square,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  start_wifi_share,
  stop_wifi_share,
  wifi_share_status,
} from "../api";
import type { WifiShareStatus } from "../types";
import { formatApiError } from "../utils/format";

export interface WifiShareModalProps {
  currentDir: string;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

function isVirtualPath(p: string): boolean {
  return /^(zip|apk|net):\/\//i.test(p);
}

export function WifiShareModal({
  currentDir,
  onClose,
  onNotify,
}: WifiShareModalProps) {
  const [status, setStatus] = useState<WifiShareStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sharedDir, setSharedDir] = useState<string>(() =>
    currentDir && !isVirtualPath(currentDir) ? currentDir : "/",
  );
  const [portInput, setPortInput] = useState<string>("8088");
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const st = await wifi_share_status();
      setStatus(st);
      if (st.running) {
        if (st.shared_dir) {
          setSharedDir(st.shared_dir);
        }
        if (st.port) {
          setPortInput(String(st.port));
        }
      }
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleToggleServer = async () => {
    setBusy(true);
    setError(null);
    try {
      if (status?.running) {
        const next = await stop_wifi_share();
        setStatus(next);
        onNotify("info", "Wi-Fi сервер остановлен");
      } else {
        const dir = sharedDir.trim();
        if (!dir) {
          setError("Укажите путь к общей папке");
          setBusy(false);
          return;
        }
        const parsedPort = portInput.trim()
          ? Number.parseInt(portInput.trim(), 10)
          : 8088;
        if (
          !Number.isFinite(parsedPort) ||
          parsedPort < 1 ||
          parsedPort > 65535
        ) {
          setError("Порт должен быть числом от 1 до 65535");
          setBusy(false);
          return;
        }
        const next = await start_wifi_share(dir, parsedPort);
        setStatus(next);
        if (next.port) {
          setPortInput(String(next.port));
        }
        onNotify(
          "success",
          `Wi-Fi доступ запущен на порту ${next.port ?? parsedPort}`,
        );
      }
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      onNotify("error", `Ошибка Wi-Fi сервера: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      onNotify("success", `Адрес скопирован: ${url}`);
      window.setTimeout(() => {
        setCopiedUrl((prev) => (prev === url ? null : prev));
      }, 2200);
    } catch {
      onNotify("error", "Не удалось скопировать адрес");
    }
  };

  const isRunning = Boolean(status?.running);

  return (
    <div
      className="md3-wifi-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Передача файлов по Wi-Fi"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>{WIFI_SHARE_STYLES}</style>

      <div className="md3-wifi-shell">
        {/* Top App Bar */}
        <header className="md3-wifi-header">
          <div className="md3-wifi-header-start">
            <div
              className={`md3-wifi-avatar ${isRunning ? "is-active" : ""}`}
              aria-hidden="true"
            >
              {isRunning ? (
                <Wifi size={20} strokeWidth={2} />
              ) : (
                <WifiOff size={20} strokeWidth={2} />
              )}
            </div>
            <div className="md3-wifi-title-wrap">
              <h2 className="md3-wifi-title">Передача по Wi-Fi</h2>
              <span className="md3-wifi-subtitle">
                Встроенный локальный HTTP-сервер
              </span>
            </div>
          </div>

          <div className="md3-wifi-header-actions">
            <button
              type="button"
              className="md3-wifi-icon-btn"
              onClick={() => void fetchStatus()}
              disabled={loading || busy}
              title="Обновить статус"
              aria-label="Обновить статус"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "md3-wifi-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="md3-wifi-icon-btn"
              onClick={onClose}
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Body */}
        <div className="md3-wifi-body">
          {/* Hero MD3 Status Card */}
          <section
            className={`md3-wifi-hero ${isRunning ? "is-running" : ""}`}
            aria-live="polite"
          >
            <div className="md3-wifi-hero-info">
              <div
                className={`md3-wifi-hero-icon ${isRunning ? "is-running" : ""}`}
                aria-hidden="true"
              >
                {isRunning ? (
                  <Wifi size={24} strokeWidth={2} />
                ) : (
                  <WifiOff size={24} strokeWidth={2} />
                )}
              </div>
              <div className="md3-wifi-hero-text">
                <div className="md3-wifi-hero-title">
                  {loading
                    ? "Проверка состояния…"
                    : isRunning
                      ? "Сервер активен"
                      : "Сервер остановлен"}
                </div>
                <div className="md3-wifi-hero-sub md3-wifi-mono">
                  {isRunning
                    ? `Порт ${status?.port ?? portInput} · ${status?.shared_dir ?? sharedDir}`
                    : "Настройте папку и порт ниже, затем запустите сервер"}
                </div>
              </div>
            </div>

            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void handleToggleServer()}
              className={`md3-wifi-toggle-btn ${isRunning ? "is-stop" : "is-start"}`}
            >
              {isRunning ? (
                <Square size={16} strokeWidth={2.2} />
              ) : (
                <Play size={16} strokeWidth={2.2} />
              )}
              <span>
                {busy
                  ? isRunning
                    ? "Остановка…"
                    : "Запуск…"
                  : isRunning
                    ? "Остановить"
                    : "Запустить сервер"}
              </span>
            </button>
          </section>

          {error && (
            <div className="md3-wifi-error" role="alert">
              {error}
            </div>
          )}

          {/* Editable Settings Card */}
          <section className="md3-wifi-card">
            <div className="md3-wifi-settings-grid">
              <div className="md3-wifi-field">
                <label htmlFor="wifi-shared-dir" className="md3-wifi-label">
                  <Folder size={13} strokeWidth={2} aria-hidden="true" />
                  <span>Общая папка</span>
                </label>
                <input
                  id="wifi-shared-dir"
                  type="text"
                  value={sharedDir}
                  disabled={isRunning || busy}
                  onChange={(e) => setSharedDir(e.target.value)}
                  className="md3-wifi-input md3-wifi-mono"
                />
              </div>

              <div className="md3-wifi-field">
                <label htmlFor="wifi-port" className="md3-wifi-label">
                  <span>Порт</span>
                </label>
                <input
                  id="wifi-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={portInput}
                  disabled={isRunning || busy}
                  onChange={(e) => setPortInput(e.target.value)}
                  className="md3-wifi-input md3-wifi-mono"
                />
              </div>
            </div>

            {isRunning && (
              <div className="md3-wifi-hint">
                Чтобы изменить папку или порт, сначала остановите сервер.
              </div>
            )}
          </section>

          {/* Clickable / Copyable LAN URLs */}
          {isRunning && status && status.urls.length > 0 && (
            <section className="md3-wifi-card">
              <div className="md3-wifi-section-title">
                Адреса в локальной сети (LAN)
              </div>
              <div className="md3-wifi-url-list">
                {status.urls.map((url) => {
                  const isCopied = copiedUrl === url;
                  return (
                    <div key={url} className="md3-wifi-url-row">
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="md3-wifi-url-link md3-wifi-mono"
                      >
                        <span>{url}</span>
                        <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
                      </a>
                      <button
                        type="button"
                        onClick={() => void handleCopyUrl(url)}
                        className={`md3-wifi-copy-btn ${isCopied ? "is-copied" : ""}`}
                      >
                        {isCopied ? (
                          <Check size={15} strokeWidth={2.2} />
                        ) : (
                          <Copy size={15} strokeWidth={2} />
                        )}
                        <span>{isCopied ? "Скопировано" : "Копировать"}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Instructions Tonal Card */}
          <section className="md3-wifi-guide">
            <div className="md3-wifi-guide-head">
              <Info size={16} strokeWidth={2} aria-hidden="true" />
              <span>Как открыть файлы в браузере на ПК</span>
            </div>
            <ol className="md3-wifi-guide-list">
              <li>
                Убедитесь, что устройство и компьютер подключены к одной Wi-Fi сети.
              </li>
              <li>
                Нажмите «Запустить сервер», чтобы открыть доступ к выбранной папке.
              </li>
              <li>
                Откройте любой браузер на ПК и введите показанный адрес{" "}
                <span className="md3-wifi-mono">http://…</span> в адресную строку.
              </li>
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}

const WIFI_SHARE_STYLES = `
.md3-wifi-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
  font-family: var(--font-sans);
}

.md3-wifi-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-wifi-shell {
  width: min(620px, 100%);
  max-width: 100%;
  max-height: 90dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}

.md3-wifi-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 60px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-wifi-header-start {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-wifi-avatar {
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-wifi-avatar.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-wifi-title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.md3-wifi-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-wifi-subtitle {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-wifi-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.md3-wifi-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.md3-wifi-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-wifi-icon-btn:disabled {
  opacity: 0.45;
  cursor: wait;
}

.md3-wifi-spin {
  animation: md3-wifi-rot 0.9s linear infinite;
}

@keyframes md3-wifi-rot {
  to {
    transform: rotate(360deg);
  }
}

.md3-wifi-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.md3-wifi-hero {
  padding: 18px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.md3-wifi-hero.is-running {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: transparent;
}

.md3-wifi-hero-info {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  flex: 1 1 200px;
}

.md3-wifi-hero-icon {
  width: 48px;
  height: 48px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-wifi-hero-icon.is-running {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-wifi-hero-text {
  min-width: 0;
  flex: 1 1 0;
}

.md3-wifi-hero-title {
  font-size: 16px;
  font-weight: 700;
}

.md3-wifi-hero-sub {
  margin-top: 3px;
  font-size: 12px;
  opacity: 0.86;
  word-break: break-all;
}

.md3-wifi-toggle-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 20px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  font-family: var(--font-sans);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  transition: filter 0.14s ease;
}

.md3-wifi-toggle-btn.is-start {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-wifi-toggle-btn.is-stop {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.md3-wifi-toggle-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.md3-wifi-toggle-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}

.md3-wifi-error {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 13px;
}

.md3-wifi-card {
  padding: 16px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.md3-wifi-settings-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 112px;
  gap: 12px;
}

.md3-wifi-field {
  min-width: 0;
}

.md3-wifi-label {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
  margin-bottom: 6px;
}

.md3-wifi-input {
  width: 100%;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  outline: none;
}

.md3-wifi-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-wifi-input:disabled {
  opacity: 0.62;
}

.md3-wifi-hint {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-wifi-section-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.md3-wifi-url-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.md3-wifi-url-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  flex-wrap: wrap;
}

.md3-wifi-url-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--md-sys-color-primary);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  word-break: break-all;
  min-width: 0;
  flex: 1 1 180px;
}

.md3-wifi-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.md3-wifi-copy-btn.is-copied {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-wifi-guide {
  padding: 14px 16px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  line-height: 1.55;
}

.md3-wifi-guide-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  margin-bottom: 6px;
}

.md3-wifi-guide-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

@media (max-width: 680px) {
  .md3-wifi-overlay {
    padding: 0;
  }

  .md3-wifi-shell {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }

  .md3-wifi-icon-btn {
    min-width: 48px;
    min-height: 48px;
  }

  .md3-wifi-toggle-btn {
    width: 100%;
    min-height: 48px;
  }

  .md3-wifi-copy-btn {
    min-height: 44px;
  }

  .md3-wifi-body {
    padding: 12px;
  }
}

@media (max-width: 480px) {
  .md3-wifi-settings-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;

export default WifiShareModal;
