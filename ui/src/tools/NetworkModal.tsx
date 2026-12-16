import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  delete_net_connection,
  list_net_connections,
  net_download_to_local,
  net_list_dir,
  net_upload_from_local,
  save_net_connection,
} from "../api";
import type { DirListing, NetConnectionConfig, PaneId } from "../types";
import { formatApiError, formatBytes, formatOpStats } from "../utils/format";

export interface NetworkModalProps {
  activePane: PaneId;
  onClose: () => void;
  onOpenVirtualPath: (pane: PaneId, vfsPath: string) => void;
  onRefreshPanes: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type ProtocolOption = "webdav" | "webdavs" | "ftp" | "ftps";

const DEFAULT_PORTS: Record<ProtocolOption, number> = {
  webdav: 80,
  webdavs: 443,
  ftp: 21,
  ftps: 990,
};

interface FormState {
  id: string;
  label: string;
  protocol: ProtocolOption;
  host: string;
  port: string;
  username: string;
  password: string;
  base_path: string;
}

function emptyForm(): FormState {
  return {
    id: "",
    label: "",
    protocol: "webdav",
    host: "",
    port: "80",
    username: "",
    password: "",
    base_path: "/",
  };
}

function normalizeProtocol(protocol: string): ProtocolOption {
  const low = protocol.toLowerCase();
  if (low === "webdavs" || low === "ftp" || low === "ftps") {
    return low;
  }
  return "webdav";
}

function protocolBadge(protocol: string): string {
  switch (protocol.toLowerCase()) {
    case "webdavs":
      return "WebDAVS";
    case "ftp":
      return "FTP";
    case "ftps":
      return "FTPS";
    default:
      return "WebDAV";
  }
}

function joinRemotePath(base: string, name: string): string {
  const cleanBase = base.endsWith("/") ? base : `${base}/`;
  return `${cleanBase}${name}`;
}

export function NetworkModal({
  activePane,
  onClose,
  onOpenVirtualPath,
  onRefreshPanes,
  onNotify,
}: NetworkModalProps) {
  const [connections, setConnections] = useState<NetConnectionConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [form, setForm] = useState<FormState>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Remote quick-browser state
  const [activeTab, setActiveTab] = useState<"connections" | "browser">(
    "connections",
  );
  const [browseConn, setBrowseConn] = useState<NetConnectionConfig | null>(
    null,
  );
  const [remotePath, setRemotePath] = useState("/");
  const [listing, setListing] = useState<DirListing | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [localTargetDir, setLocalTargetDir] = useState("/tmp");
  const [localUploadPath, setLocalUploadPath] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);

  const loadConnections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await list_net_connections();
      setConnections(list);
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      onNotify("error", `Не удалось загрузить сетевые подключения: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleProtocolChange = (nextProto: ProtocolOption) => {
    setForm((prev) => {
      const prevDefault = String(DEFAULT_PORTS[prev.protocol]);
      const nextPort =
        prev.port === prevDefault || !prev.port.trim()
          ? String(DEFAULT_PORTS[nextProto])
          : prev.port;
      return { ...prev, protocol: nextProto, port: nextPort };
    });
  };

  const handleEdit = (conn: NetConnectionConfig) => {
    setEditingId(conn.id);
    setForm({
      id: conn.id,
      label: conn.label,
      protocol: normalizeProtocol(conn.protocol),
      host: conn.host,
      port: String(conn.port),
      username: conn.username ?? "",
      password: conn.password ?? "",
      base_path: conn.base_path || "/",
    });
    setActiveTab("connections");
  };

  const handleResetForm = () => {
    setEditingId(null);
    setForm(emptyForm());
    setShowPassword(false);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const host = form.host.trim();
    const label = form.label.trim() || host;
    const portNum = Number.parseInt(form.port, 10);

    if (!host) {
      onNotify("error", "Укажите хост сервера");
      return;
    }
    if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
      onNotify("error", "Порт должен быть числом от 1 до 65535");
      return;
    }

    const normalizedBase = form.base_path.trim()
      ? form.base_path.trim().startsWith("/")
        ? form.base_path.trim()
        : `/${form.base_path.trim()}`
      : "/";

    const config: NetConnectionConfig = {
      id:
        editingId ||
        `net_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      protocol: form.protocol,
      host,
      port: portNum,
      username: form.username.trim() || null,
      password: form.password || null,
      base_path: normalizedBase,
    };

    setSaving(true);
    try {
      const saved = await save_net_connection(config);
      onNotify(
        "success",
        editingId
          ? `Подключение «${saved.label}» обновлено`
          : `Подключение «${saved.label}» добавлено`,
      );
      handleResetForm();
      await loadConnections();
    } catch (err) {
      onNotify("error", `Не удалось сохранить подключение: ${formatApiError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (conn: NetConnectionConfig) => {
    setDeletingId(conn.id);
    try {
      await delete_net_connection(conn.id);
      if (editingId === conn.id) {
        handleResetForm();
      }
      if (browseConn?.id === conn.id) {
        setBrowseConn(null);
        setListing(null);
        setActiveTab("connections");
      }
      onNotify("info", `Подключение «${conn.label}» удалено`);
      await loadConnections();
    } catch (err) {
      onNotify("error", `Ошибка удаления: ${formatApiError(err)}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleOpenInPane = (conn: NetConnectionConfig) => {
    const rawBase = (conn.base_path || "/").trim();
    const basePart = rawBase
      ? rawBase.startsWith("/")
        ? rawBase
        : `/${rawBase}`
      : "/";
    onOpenVirtualPath(activePane, `net://${conn.id}${basePart}`);
    onClose();
  };

  const fetchRemoteDir = useCallback(
    async (conn: NetConnectionConfig, targetPath: string) => {
      setLoadingDir(true);
      setDirError(null);
      try {
        const res = await net_list_dir(conn.id, targetPath);
        setListing(res);
        setRemotePath(res.current_path || targetPath);
      } catch (err) {
        const msg = formatApiError(err);
        setDirError(msg);
        onNotify("error", `Ошибка обзора ${conn.label}: ${msg}`);
      } finally {
        setLoadingDir(false);
      }
    },
    [onNotify],
  );

  const handleStartBrowse = (conn: NetConnectionConfig) => {
    setBrowseConn(conn);
    setActiveTab("browser");
    const initialPath = conn.base_path || "/";
    setRemotePath(initialPath);
    void fetchRemoteDir(conn, initialPath);
  };

  const handleDownload = async (remoteFilePath: string) => {
    if (!browseConn) return;
    const target = localTargetDir.trim();
    if (!target) {
      onNotify("error", "Укажите локальную папку назначения для скачивания");
      return;
    }
    setTransferBusy(true);
    try {
      const stats = await net_download_to_local(
        browseConn.id,
        remoteFilePath,
        target,
      );
      onNotify("success", formatOpStats("Скачано", stats));
      onRefreshPanes();
    } catch (err) {
      onNotify("error", `Ошибка скачивания: ${formatApiError(err)}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const handleUpload = async () => {
    if (!browseConn) return;
    const localSrc = localUploadPath.trim();
    if (!localSrc) {
      onNotify("error", "Укажите путь к локальному файлу для загрузки");
      return;
    }
    setTransferBusy(true);
    try {
      const stats = await net_upload_from_local(
        browseConn.id,
        localSrc,
        remotePath || "/",
      );
      onNotify("success", formatOpStats("Загружено на сервер", stats));
      setLocalUploadPath("");
      await fetchRemoteDir(browseConn, remotePath || "/");
    } catch (err) {
      onNotify("error", `Ошибка загрузки: ${formatApiError(err)}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const inputStyle = {
    width: "100%",
    height: "38px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    outline: "none",
  } as const;

  const labelStyle = {
    display: "block",
    fontSize: "12px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface-variant)",
    marginBottom: "4px",
  } as const;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Сетевые подключения"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        background: "color-mix(in srgb, var(--md-sys-color-scrim) 72%, transparent)",
      }}
    >
      <div
        style={{
          width: "min(980px, 100%)",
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
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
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
              WebDAV / FTP
            </span>
            <h2 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
              Сетевые диски
            </h2>
            <span
              style={{
                fontSize: "12px",
                padding: "2px 9px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                background: "var(--md-sys-color-surface-container-highest)",
                color: "var(--md-sys-color-on-surface-variant)",
              }}
            >
              Активная панель: {activePane === "left" ? "Левая" : "Правая"}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {browseConn && (
              <div
                style={{
                  display: "inline-flex",
                  padding: "3px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  background: "var(--md-sys-color-surface-container-highest)",
                  gap: "3px",
                }}
              >
                <button
                  type="button"
                  onClick={() => setActiveTab("connections")}
                  style={{
                    height: "28px",
                    padding: "0 12px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "none",
                    background:
                      activeTab === "connections"
                        ? "var(--md-sys-color-primary)"
                        : "transparent",
                    color:
                      activeTab === "connections"
                        ? "var(--md-sys-color-on-primary)"
                        : "var(--md-sys-color-on-surface-variant)",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Подключения
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("browser")}
                  style={{
                    height: "28px",
                    padding: "0 12px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "none",
                    background:
                      activeTab === "browser"
                        ? "var(--md-sys-color-primary)"
                        : "transparent",
                    color:
                      activeTab === "browser"
                        ? "var(--md-sys-color-on-primary)"
                        : "var(--md-sys-color-on-surface-variant)",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Обзор: {browseConn.label}
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={onClose}
              style={{
                height: "36px",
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

        {/* Content */}
        {activeTab === "connections" ? (
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "auto",
              padding: "18px 20px",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
              gap: "18px",
              alignItems: "start",
            }}
          >
            {/* Saved Connections List */}
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700 }}>
                  Сохранённые подключения ({connections.length})
                </h3>
                <button
                  type="button"
                  onClick={() => void loadConnections()}
                  disabled={loading}
                  style={{
                    height: "28px",
                    padding: "0 10px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "1px solid var(--md-sys-color-outline-variant)",
                    background: "var(--md-sys-color-surface-container-highest)",
                    color: "var(--md-sys-color-on-surface)",
                    fontSize: "11.5px",
                    cursor: "pointer",
                  }}
                >
                  Обновить
                </button>
              </div>

              {loading ? (
                <div
                  style={{
                    padding: "24px",
                    textAlign: "center",
                    borderRadius: "var(--md-sys-shape-corner-md)",
                    background: "var(--md-sys-color-surface-container)",
                    color: "var(--md-sys-color-on-surface-variant)",
                    fontSize: "13px",
                  }}
                >
                  Загрузка списка подключений…
                </div>
              ) : error ? (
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
              ) : connections.length === 0 ? (
                <div
                  style={{
                    padding: "28px 16px",
                    textAlign: "center",
                    borderRadius: "var(--md-sys-shape-corner-md)",
                    background: "var(--md-sys-color-surface-container)",
                    border: "1px dashed var(--md-sys-color-outline-variant)",
                    color: "var(--md-sys-color-on-surface-variant)",
                    fontSize: "13px",
                  }}
                >
                  Нет сохранённых серверов. Добавьте WebDAV или FTP-подключение в форме справа.
                </div>
              ) : (
                connections.map((conn) => {
                  const isEditing = editingId === conn.id;
                  return (
                    <div
                      key={conn.id}
                      style={{
                        padding: "14px",
                        borderRadius: "var(--md-sys-shape-corner-md)",
                        background: "var(--md-sys-color-surface-container)",
                        border: isEditing
                          ? "1.5px solid var(--md-sys-color-primary)"
                          : "1px solid var(--md-sys-color-outline-variant)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "10px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          justifyContent: "space-between",
                          gap: "8px",
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "8px",
                              flexWrap: "wrap",
                            }}
                          >
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 700,
                                textTransform: "uppercase",
                                padding: "2px 7px",
                                borderRadius: "var(--md-sys-shape-corner-xs)",
                                background:
                                  "var(--md-sys-color-tertiary-container)",
                                color:
                                  "var(--md-sys-color-on-tertiary-container)",
                              }}
                            >
                              {protocolBadge(conn.protocol)}
                            </span>
                            <strong
                              style={{
                                fontSize: "14px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {conn.label}
                            </strong>
                          </div>
                          <div
                            className="mono"
                            style={{
                              marginTop: "4px",
                              fontSize: "12px",
                              color: "var(--md-sys-color-on-surface-variant)",
                              wordBreak: "break-all",
                            }}
                          >
                            {conn.username ? `${conn.username}@` : ""}
                            {conn.host}:{conn.port}
                            {conn.base_path || "/"}
                          </div>
                        </div>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "6px",
                          flexWrap: "wrap",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenInPane(conn)}
                          style={{
                            height: "32px",
                            padding: "0 14px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            border: "none",
                            background: "var(--md-sys-color-primary)",
                            color: "var(--md-sys-color-on-primary)",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Открыть в панели
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStartBrowse(conn)}
                          style={{
                            height: "32px",
                            padding: "0 12px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            border: "1px solid var(--md-sys-color-outline-variant)",
                            background:
                              "var(--md-sys-color-secondary-container)",
                            color:
                              "var(--md-sys-color-on-secondary-container)",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Обзор
                        </button>
                        <button
                          type="button"
                          onClick={() => handleEdit(conn)}
                          style={{
                            height: "32px",
                            padding: "0 12px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            border: "1px solid var(--md-sys-color-outline-variant)",
                            background: "transparent",
                            color: "var(--md-sys-color-on-surface)",
                            fontSize: "12px",
                            fontWeight: 500,
                            cursor: "pointer",
                          }}
                        >
                          Изменить
                        </button>
                        <button
                          type="button"
                          disabled={deletingId === conn.id}
                          onClick={() => void handleDelete(conn)}
                          style={{
                            height: "32px",
                            padding: "0 12px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            border: "1px solid var(--md-sys-color-outline-variant)",
                            background: "var(--md-sys-color-error-container)",
                            color: "var(--md-sys-color-on-error-container)",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor:
                              deletingId === conn.id ? "wait" : "pointer",
                          }}
                        >
                          {deletingId === conn.id ? "…" : "Удалить"}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Add / Edit Form */}
            <form
              onSubmit={(e) => void handleSubmit(e)}
              style={{
                padding: "16px",
                borderRadius: "var(--md-sys-shape-corner-lg)",
                background: "var(--md-sys-color-surface-container)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700 }}>
                  {editingId ? "Редактировать подключение" : "Новое подключение"}
                </h3>
                {editingId && (
                  <button
                    type="button"
                    onClick={handleResetForm}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: "var(--md-sys-color-primary)",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Сбросить
                  </button>
                )}
              </div>

              <div>
                <label htmlFor="net-label" style={labelStyle}>
                  Название
                </label>
                <input
                  id="net-label"
                  type="text"
                  placeholder="Например, Домашний NAS"
                  value={form.label}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, label: e.target.value }))
                  }
                  style={inputStyle}
                />
              </div>

              <div>
                <span style={labelStyle}>Протокол: WebDAV / FTP</span>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(4, 1fr)",
                    gap: "6px",
                  }}
                >
                  {(
                    [
                      { value: "webdav", label: "WebDAV" },
                      { value: "webdavs", label: "WebDAVS" },
                      { value: "ftp", label: "FTP" },
                      { value: "ftps", label: "FTPS" },
                    ] as const
                  ).map((opt) => {
                    const active = form.protocol === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => handleProtocolChange(opt.value)}
                        style={{
                          height: "34px",
                          borderRadius: "var(--md-sys-shape-corner-sm)",
                          border: active
                            ? "1.5px solid var(--md-sys-color-primary)"
                            : "1px solid var(--md-sys-color-outline-variant)",
                          background: active
                            ? "var(--md-sys-color-primary-container)"
                            : "var(--md-sys-color-surface-container-lowest)",
                          color: active
                            ? "var(--md-sys-color-on-primary-container)"
                            : "var(--md-sys-color-on-surface)",
                          fontSize: "12px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 100px",
                  gap: "10px",
                }}
              >
                <div>
                  <label htmlFor="net-host" style={labelStyle}>
                    Хост
                  </label>
                  <input
                    id="net-host"
                    type="text"
                    required
                    placeholder="192.168.1.10 или files.example.com"
                    value={form.host}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, host: e.target.value }))
                    }
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="net-port" style={labelStyle}>
                    Порт
                  </label>
                  <input
                    id="net-port"
                    type="number"
                    min={1}
                    max={65535}
                    required
                    value={form.port}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, port: e.target.value }))
                    }
                    className="mono"
                    style={inputStyle}
                  />
                </div>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: "10px",
                }}
              >
                <div>
                  <label htmlFor="net-user" style={labelStyle}>
                    Логин
                  </label>
                  <input
                    id="net-user"
                    type="text"
                    autoComplete="username"
                    placeholder="Опционально"
                    value={form.username}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, username: e.target.value }))
                    }
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="net-pass" style={labelStyle}>
                    Пароль
                  </label>
                  <div style={{ position: "relative" }}>
                    <input
                      id="net-pass"
                      type={showPassword ? "text" : "password"}
                      autoComplete="current-password"
                      placeholder="Опционально"
                      value={form.password}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          password: e.target.value,
                        }))
                      }
                      style={{ ...inputStyle, paddingRight: "54px" }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      style={{
                        position: "absolute",
                        right: "6px",
                        top: "50%",
                        transform: "translateY(-50%)",
                        border: "none",
                        background: "transparent",
                        color: "var(--md-sys-color-primary)",
                        fontSize: "11px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {showPassword ? "Скрыть" : "Показ."}
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <label htmlFor="net-base" style={labelStyle}>
                  Базовый путь
                </label>
                <input
                  id="net-base"
                  type="text"
                  placeholder="/"
                  value={form.base_path}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, base_path: e.target.value }))
                  }
                  className="mono"
                  style={inputStyle}
                />
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: "8px",
                  marginTop: "4px",
                }}
              >
                {editingId && (
                  <button
                    type="button"
                    onClick={handleResetForm}
                    style={{
                      height: "38px",
                      padding: "0 16px",
                      borderRadius: "var(--md-sys-shape-corner-full)",
                      border: "1px solid var(--md-sys-color-outline)",
                      background: "transparent",
                      color: "var(--md-sys-color-on-surface)",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Отмена
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  style={{
                    height: "38px",
                    padding: "0 20px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "none",
                    background: "var(--md-sys-color-primary)",
                    color: "var(--md-sys-color-on-primary)",
                    fontSize: "13px",
                    fontWeight: 700,
                    cursor: saving ? "wait" : "pointer",
                  }}
                >
                  {saving
                    ? "Сохранение…"
                    : editingId
                      ? "Сохранить изменения"
                      : "Сохранить подключение"}
                </button>
              </div>
            </form>
          </div>
        ) : browseConn ? (
          /* Remote Browser & Transfer Panel */
          <div
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {/* Path & Actions Bar */}
            <div
              style={{
                padding: "12px 20px",
                background: "var(--md-sys-color-surface-container-low)",
                borderBottom: "1px solid var(--md-sys-color-outline-variant)",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <button
                type="button"
                disabled={!listing?.parent_path || loadingDir}
                onClick={() => {
                  if (listing?.parent_path) {
                    void fetchRemoteDir(browseConn, listing.parent_path);
                  }
                }}
                style={{
                  height: "34px",
                  padding: "0 12px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                  background: "var(--md-sys-color-surface-container-highest)",
                  color: "var(--md-sys-color-on-surface)",
                  opacity: listing?.parent_path ? 1 : 0.45,
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: listing?.parent_path ? "pointer" : "not-allowed",
                }}
              >
                ↑ Вверх
              </button>
              <input
                type="text"
                value={remotePath}
                onChange={(e) => setRemotePath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void fetchRemoteDir(browseConn, remotePath || "/");
                  }
                }}
                className="mono"
                style={{ ...inputStyle, flex: "1 1 220px", height: "34px" }}
              />
              <button
                type="button"
                disabled={loadingDir}
                onClick={() =>
                  void fetchRemoteDir(browseConn, remotePath || "/")
                }
                style={{
                  height: "34px",
                  padding: "0 14px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  border: "none",
                  background: "var(--md-sys-color-secondary-container)",
                  color: "var(--md-sys-color-on-secondary-container)",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: loadingDir ? "wait" : "pointer",
                }}
              >
                Перейти
              </button>
              <button
                type="button"
                onClick={() => {
                  const normalized = remotePath.startsWith("/")
                    ? remotePath
                    : `/${remotePath}`;
                  onOpenVirtualPath(
                    activePane,
                    `net://${browseConn.id}${normalized}`,
                  );
                  onClose();
                }}
                style={{
                  height: "34px",
                  padding: "0 14px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  border: "none",
                  background: "var(--md-sys-color-primary)",
                  color: "var(--md-sys-color-on-primary)",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Открыть в панели
              </button>
            </div>

            {/* Remote Entries */}
            <div
              style={{
                flex: 1,
                minHeight: "200px",
                overflow: "auto",
                background: "var(--md-sys-color-surface-container-lowest)",
                padding: "12px 20px",
              }}
            >
              {loadingDir ? (
                <div
                  style={{
                    padding: "32px",
                    textAlign: "center",
                    color: "var(--md-sys-color-on-surface-variant)",
                  }}
                >
                  Чтение удалённого каталога…
                </div>
              ) : dirError ? (
                <div
                  style={{
                    padding: "14px 16px",
                    borderRadius: "var(--md-sys-shape-corner-md)",
                    background: "var(--md-sys-color-error-container)",
                    color: "var(--md-sys-color-on-error-container)",
                    fontSize: "13px",
                  }}
                >
                  {dirError}
                </div>
              ) : listing && listing.entries.length === 0 ? (
                <div
                  style={{
                    padding: "32px",
                    textAlign: "center",
                    color: "var(--md-sys-color-on-surface-variant)",
                  }}
                >
                  Удалённая папка пуста
                </div>
              ) : listing ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {listing.entries.map((entry) => {
                    const entryRemotePath =
                      entry.path || joinRemotePath(remotePath, entry.name);
                    return (
                      <div
                        key={entryRemotePath}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "10px",
                          padding: "9px 12px",
                          borderRadius: "var(--md-sys-shape-corner-sm)",
                          background: "var(--md-sys-color-surface-container)",
                          border:
                            "1px solid var(--md-sys-color-outline-variant)",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (entry.is_dir) {
                              void fetchRemoteDir(browseConn, entryRemotePath);
                            }
                          }}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--md-sys-color-on-surface)",
                            textAlign: "left",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px",
                            minWidth: 0,
                            flex: 1,
                            cursor: entry.is_dir ? "pointer" : "default",
                            padding: 0,
                          }}
                        >
                          <span aria-hidden="true">
                            {entry.is_dir ? "📁" : "📄"}
                          </span>
                          <span
                            className="mono"
                            style={{
                              fontSize: "12.5px",
                              fontWeight: entry.is_dir ? 700 : 500,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {entry.name}
                          </span>
                          {!entry.is_dir && (
                            <span
                              className="mono"
                              style={{
                                fontSize: "11.5px",
                                color: "var(--md-sys-color-on-surface-variant)",
                                flexShrink: 0,
                              }}
                            >
                              {formatBytes(entry.size)}
                            </span>
                          )}
                        </button>

                        {!entry.is_dir && (
                          <button
                            type="button"
                            disabled={transferBusy}
                            onClick={() => void handleDownload(entryRemotePath)}
                            style={{
                              height: "28px",
                              padding: "0 12px",
                              borderRadius: "var(--md-sys-shape-corner-full)",
                              border:
                                "1px solid var(--md-sys-color-outline-variant)",
                              background:
                                "var(--md-sys-color-primary-container)",
                              color:
                                "var(--md-sys-color-on-primary-container)",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              cursor: transferBusy ? "wait" : "pointer",
                              flexShrink: 0,
                            }}
                          >
                            Скачать
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* Transfer Bar (Download dir & Upload local file) */}
            <div
              style={{
                padding: "12px 20px",
                background: "var(--md-sys-color-surface-container)",
                borderTop: "1px solid var(--md-sys-color-outline-variant)",
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                gap: "12px",
              }}
            >
              <div>
                <label htmlFor="net-dl-dir" style={labelStyle}>
                  Локальная папка для скачивания
                </label>
                <input
                  id="net-dl-dir"
                  type="text"
                  value={localTargetDir}
                  onChange={(e) => setLocalTargetDir(e.target.value)}
                  className="mono"
                  style={{ ...inputStyle, height: "34px" }}
                />
              </div>
              <div>
                <label htmlFor="net-ul-src" style={labelStyle}>
                  Загрузить локальный файл в текущую удалённую папку
                </label>
                <div style={{ display: "flex", gap: "8px" }}>
                  <input
                    id="net-ul-src"
                    type="text"
                    placeholder="/path/to/local/file"
                    value={localUploadPath}
                    onChange={(e) => setLocalUploadPath(e.target.value)}
                    className="mono"
                    style={{ ...inputStyle, height: "34px", flex: 1 }}
                  />
                  <button
                    type="button"
                    disabled={transferBusy}
                    onClick={() => void handleUpload()}
                    style={{
                      height: "34px",
                      padding: "0 14px",
                      borderRadius: "var(--md-sys-shape-corner-full)",
                      border: "none",
                      background: "var(--md-sys-color-primary)",
                      color: "var(--md-sys-color-on-primary)",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: transferBusy ? "wait" : "pointer",
                      flexShrink: 0,
                    }}
                  >
                    Загрузить
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default NetworkModal;
