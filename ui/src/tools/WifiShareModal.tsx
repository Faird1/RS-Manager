import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Folder,
  Info,
  KeyRound,
  Play,
  RefreshCw,
  Square,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  isTauriRuntime,
  start_wifi_share,
  stop_wifi_share,
  wifi_share_status,
} from "../api";
import type { WifiShareStatus } from "../types";
import { formatApiError } from "../utils/format";
import "./WifiShareModal.css";

export interface WifiShareModalProps {
  currentDir: string;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

function isVirtualPath(p: string): boolean {
  return /^(zip|apk|net):\/\//i.test(p) || p.includes("!/");
}

function isSafeHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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

  const handleCopyText = async (
    value: string,
    key: string,
    successMessage: string,
  ) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      onNotify("success", successMessage);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } catch {
      onNotify("error", "Не удалось скопировать в буфер обмена");
    }
  };

  const isRunning = Boolean(status?.running);
  const tauriRuntime = isTauriRuntime();
  const safeUrls = (status?.urls ?? []).filter(isSafeHttpUrl);
  const authToken = status?.auth_token?.trim() || null;
  const authUsername =
    status?.auth_username?.trim() || (authToken ? "rsmanager" : null);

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
          {isRunning && safeUrls.length > 0 && (
            <section className="md3-wifi-card">
              <div className="md3-wifi-section-title">
                Адреса в локальной сети (LAN)
              </div>
              <div className="md3-wifi-url-list">
                {safeUrls.map((url) => {
                  const key = `url:${url}`;
                  const isCopied = copiedKey === key;
                  return (
                    <div key={url} className="md3-wifi-url-row">
                      {tauriRuntime ? (
                        <span className="md3-wifi-url-text md3-wifi-mono">
                          {url}
                        </span>
                      ) : (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="md3-wifi-url-link md3-wifi-mono"
                        >
                          <span>{url}</span>
                          <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(url, key, `Адрес скопирован: ${url}`)
                        }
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

          {/* Per-Session Authentication Credentials */}
          {isRunning && authToken && (
            <section className="md3-wifi-card">
              <div className="md3-wifi-section-title md3-wifi-auth-title">
                <KeyRound size={15} strokeWidth={2} aria-hidden="true" />
                <span>Авторизация сессии (HTTP Basic Auth / Токен)</span>
              </div>
              <div className="md3-wifi-url-list">
                {authUsername && (
                  <div className="md3-wifi-url-row">
                    <div className="md3-wifi-auth-kv">
                      <span className="md3-wifi-auth-label">Логин</span>
                      <span className="md3-wifi-auth-val md3-wifi-mono">
                        {authUsername}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText(
                          authUsername,
                          "auth_username",
                          "Логин сессии скопирован",
                        )
                      }
                      className={`md3-wifi-copy-btn ${copiedKey === "auth_username" ? "is-copied" : ""}`}
                    >
                      {copiedKey === "auth_username" ? (
                        <Check size={15} strokeWidth={2.2} />
                      ) : (
                        <Copy size={15} strokeWidth={2} />
                      )}
                      <span>
                        {copiedKey === "auth_username"
                          ? "Скопировано"
                          : "Копировать"}
                      </span>
                    </button>
                  </div>
                )}

                <div className="md3-wifi-url-row">
                  <div className="md3-wifi-auth-kv">
                    <span className="md3-wifi-auth-label">Токен / Пароль</span>
                    <span className="md3-wifi-auth-val md3-wifi-mono">
                      {authToken}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(
                        authToken,
                        "auth_token",
                        "Токен сессии скопирован",
                      )
                    }
                    className={`md3-wifi-copy-btn ${copiedKey === "auth_token" ? "is-copied" : ""}`}
                  >
                    {copiedKey === "auth_token" ? (
                      <Check size={15} strokeWidth={2.2} />
                    ) : (
                      <Copy size={15} strokeWidth={2} />
                    )}
                    <span>
                      {copiedKey === "auth_token" ? "Скопировано" : "Копировать"}
                    </span>
                  </button>
                </div>
              </div>
              <div className="md3-wifi-hint">
                Введите логин и токен в окне входа браузера (HTTP Basic Auth)
                либо передайте токен в заголовке{" "}
                <span className="md3-wifi-mono">X-RS-Wifi-Token</span>. При
                каждом запуске сервера генерируется новый токен.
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
                Откройте любой браузер на ПК, введите показанный адрес{" "}
                <span className="md3-wifi-mono">http://…</span> и авторизуйтесь с
                логином и токеном сессии.
              </li>
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}

export default WifiShareModal;
