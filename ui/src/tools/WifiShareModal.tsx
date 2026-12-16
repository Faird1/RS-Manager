import { useCallback, useEffect, useState } from "react";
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
        onNotify("success", `Wi-Fi доступ запущен на порту ${next.port ?? parsedPort}`);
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
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Передача файлов по Wi-Fi"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        background: "color-mix(in srgb, var(--md-sys-color-scrim) 72%, transparent)",
      }}
    >
      <div
        style={{
          width: "min(620px, 100%)",
          maxHeight: "90dvh",
          display: "flex",
          flexDirection: "column",
          background: "var(--md-sys-color-surface-container-high)",
          color: "var(--md-sys-color-on-surface)",
          borderRadius: "var(--md-sys-shape-corner-xl)",
          border: "1px solid var(--md-sys-color-outline-variant)",
          boxShadow: "var(--md-sys-elevation-3)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "16px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderBottom: "1px solid var(--md-sys-color-outline-variant)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 700,
                letterSpacing: "0.04em",
                textTransform: "uppercase",
                padding: "3px 9px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                background: "var(--md-sys-color-primary-container)",
                color: "var(--md-sys-color-on-primary-container)",
              }}
            >
              Wi-Fi Share
            </span>
            <h2 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
              Передача файлов по Wi-Fi
            </h2>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              onClick={() => void fetchStatus()}
              disabled={loading || busy}
              style={{
                height: "34px",
                padding: "0 12px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "var(--md-sys-color-surface-container-highest)",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12px",
                cursor: loading ? "wait" : "pointer",
              }}
            >
              Статус
            </button>
            <button
              type="button"
              onClick={onClose}
              style={{
                height: "34px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Закрыть
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
            overflow: "auto",
            padding: "20px",
            display: "flex",
            flexDirection: "column",
            gap: "16px",
          }}
        >
          {/* Large MD3 Status Card */}
          <div
            style={{
              padding: "20px",
              borderRadius: "var(--md-sys-shape-corner-lg)",
              background: isRunning
                ? "var(--md-sys-color-primary-container)"
                : "var(--md-sys-color-surface-container)",
              color: isRunning
                ? "var(--md-sys-color-on-primary-container)"
                : "var(--md-sys-color-on-surface)",
              border: isRunning
                ? "1.5px solid var(--md-sys-color-primary)"
                : "1px solid var(--md-sys-color-outline-variant)",
              boxShadow: "var(--md-sys-elevation-1)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "16px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "14px", minWidth: 0, flex: "1 1 240px" }}>
              <div
                style={{
                  width: "48px",
                  height: "48px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  background: isRunning
                    ? "var(--md-sys-color-primary)"
                    : "var(--md-sys-color-surface-container-highest)",
                  color: isRunning
                    ? "var(--md-sys-color-on-primary)"
                    : "var(--md-sys-color-on-surface-variant)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: "20px",
                  fontWeight: 700,
                  flexShrink: 0,
                }}
                aria-hidden="true"
              >
                {isRunning ? "●" : "○"}
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "16px", fontWeight: 700 }}>
                  {loading
                    ? "Проверка состояния…"
                    : isRunning
                      ? "Сервер активен"
                      : "Сервер остановлен"}
                </div>
                <div
                  className="mono"
                  style={{
                    marginTop: "3px",
                    fontSize: "12px",
                    opacity: 0.85,
                    wordBreak: "break-all",
                  }}
                >
                  {isRunning
                    ? `Порт ${status?.port ?? portInput} • ${status?.shared_dir ?? sharedDir}`
                    : "Настройте папку и порт ниже, затем запустите HTTP-сервер"}
                </div>
              </div>
            </div>

            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void handleToggleServer()}
              style={{
                height: "42px",
                padding: "0 22px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "none",
                background: isRunning
                  ? "var(--md-sys-color-error)"
                  : "var(--md-sys-color-primary)",
                color: isRunning
                  ? "var(--md-sys-color-on-error)"
                  : "var(--md-sys-color-on-primary)",
                fontSize: "13.5px",
                fontWeight: 700,
                cursor: busy || loading ? "wait" : "pointer",
                boxShadow: "var(--md-sys-elevation-1)",
                flexShrink: 0,
              }}
            >
              {busy
                ? isRunning
                  ? "Остановка…"
                  : "Запуск…"
                : isRunning
                  ? "Остановить"
                  : "Запустить сервер"}
            </button>
          </div>

          {error && (
            <div
              style={{
                padding: "12px 14px",
                borderRadius: "var(--md-sys-shape-corner-md)",
                background: "var(--md-sys-color-error-container)",
                color: "var(--md-sys-color-on-error-container)",
                fontSize: "13px",
              }}
            >
              {error}
            </div>
          )}

          {/* Editable Settings */}
          <div
            style={{
              padding: "16px",
              borderRadius: "var(--md-sys-shape-corner-md)",
              background: "var(--md-sys-color-surface-container)",
              border: "1px solid var(--md-sys-color-outline-variant)",
              display: "grid",
              gridTemplateColumns: "1fr 120px",
              gap: "12px",
            }}
          >
            <div>
              <label
                htmlFor="wifi-shared-dir"
                style={{
                  display: "block",
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--md-sys-color-on-surface-variant)",
                  marginBottom: "5px",
                }}
              >
                Общая папка
              </label>
              <input
                id="wifi-shared-dir"
                type="text"
                value={sharedDir}
                disabled={isRunning || busy}
                onChange={(e) => setSharedDir(e.target.value)}
                className="mono"
                style={{
                  width: "100%",
                  height: "38px",
                  padding: "0 12px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  border: "1px solid var(--md-sys-color-outline)",
                  background: "var(--md-sys-color-surface-container-lowest)",
                  color: "var(--md-sys-color-on-surface)",
                  opacity: isRunning ? 0.65 : 1,
                  fontSize: "12.5px",
                  outline: "none",
                }}
              />
            </div>

            <div>
              <label
                htmlFor="wifi-port"
                style={{
                  display: "block",
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--md-sys-color-on-surface-variant)",
                  marginBottom: "5px",
                }}
              >
                Порт
              </label>
              <input
                id="wifi-port"
                type="number"
                min={1}
                max={65535}
                value={portInput}
                disabled={isRunning || busy}
                onChange={(e) => setPortInput(e.target.value)}
                className="mono"
                style={{
                  width: "100%",
                  height: "38px",
                  padding: "0 12px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  border: "1px solid var(--md-sys-color-outline)",
                  background: "var(--md-sys-color-surface-container-lowest)",
                  color: "var(--md-sys-color-on-surface)",
                  opacity: isRunning ? 0.65 : 1,
                  fontSize: "13px",
                  outline: "none",
                }}
              />
            </div>

            {isRunning && (
              <div
                style={{
                  gridColumn: "1 / -1",
                  fontSize: "11.5px",
                  color: "var(--md-sys-color-on-surface-variant)",
                }}
              >
                Чтобы изменить папку или порт, сначала остановите сервер.
              </div>
            )}
          </div>

          {/* Clickable / Copyable LAN URLs */}
          {isRunning && status && status.urls.length > 0 && (
            <div
              style={{
                padding: "16px",
                borderRadius: "var(--md-sys-shape-corner-md)",
                background: "var(--md-sys-color-surface-container)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              <div
                style={{
                  fontSize: "13px",
                  fontWeight: 700,
                  color: "var(--md-sys-color-on-surface)",
                }}
              >
                Адреса в локальной сети (LAN)
              </div>
              {status.urls.map((url) => (
                <div
                  key={url}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    padding: "10px 12px",
                    borderRadius: "var(--md-sys-shape-corner-sm)",
                    background: "var(--md-sys-color-surface-container-lowest)",
                    border: "1px solid var(--md-sys-color-outline-variant)",
                  }}
                >
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                    style={{
                      color: "var(--md-sys-color-primary)",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      textDecoration: "none",
                      wordBreak: "break-all",
                    }}
                  >
                    {url}
                  </a>
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl(url)}
                    style={{
                      height: "30px",
                      padding: "0 12px",
                      borderRadius: "var(--md-sys-shape-corner-full)",
                      border: "none",
                      background:
                        copiedUrl === url
                          ? "var(--md-sys-color-tertiary-container)"
                          : "var(--md-sys-color-secondary-container)",
                      color:
                        copiedUrl === url
                          ? "var(--md-sys-color-on-tertiary-container)"
                          : "var(--md-sys-color-on-secondary-container)",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    {copiedUrl === url ? "Скопировано" : "Копировать"}
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Instructions Card */}
          <div
            style={{
              padding: "14px 16px",
              borderRadius: "var(--md-sys-shape-corner-md)",
              background: "var(--md-sys-color-surface-container-low)",
              border: "1px solid var(--md-sys-color-outline-variant)",
              fontSize: "12.5px",
              color: "var(--md-sys-color-on-surface-variant)",
              lineHeight: 1.55,
            }}
          >
            <div
              style={{
                fontWeight: 700,
                color: "var(--md-sys-color-on-surface)",
                marginBottom: "6px",
              }}
            >
              Как открыть файлы в браузере на ПК:
            </div>
            <ol style={{ margin: 0, paddingLeft: "18px" }}>
              <li>
                Убедитесь, что устройство и компьютер подключены к одной Wi-Fi сети.
              </li>
              <li>
                Нажмите «Запустить сервер», чтобы открыть доступ к выбранной папке.
              </li>
              <li>
                Откройте любой браузер на ПК (Chrome, Firefox, Edge, Safari) и введите один из показанных адресов <span className="mono">http://…</span> в адресную строку.
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}

export default WifiShareModal;
