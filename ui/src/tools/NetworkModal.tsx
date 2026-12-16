import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowUp,
  CornerDownLeft,
  Download,
  Eye,
  EyeOff,
  File,
  Folder,
  FolderOpen,
  Globe,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Server,
  Trash2,
  Upload,
  X,
} from "lucide-react";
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
import "./NetworkModal.css";

export interface NetworkModalProps {
  activePane: PaneId;
  defaultLocalDir?: string;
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

function resolveDefaultLocalDir(candidate?: string): string {
  const trimmed = (candidate ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("\0")) return "";
  if (trimmed.includes("!/")) return "";
  if (/^(net|zip|apk):\/\//i.test(trimmed)) return "";
  return trimmed;
}

export function NetworkModal({
  activePane,
  defaultLocalDir,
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
  const [editingHasPassword, setEditingHasPassword] = useState(false);
  const [clearSavedPassword, setClearSavedPassword] = useState(false);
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
  const [localTargetDir, setLocalTargetDir] = useState(() =>
    resolveDefaultLocalDir(defaultLocalDir),
  );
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
    setEditingHasPassword(Boolean(conn.has_password));
    setClearSavedPassword(false);
    setShowPassword(false);
    setForm({
      id: conn.id,
      label: conn.label,
      protocol: normalizeProtocol(conn.protocol),
      host: conn.host,
      port: String(conn.port),
      username: conn.username ?? "",
      password: "",
      base_path: conn.base_path || "/",
    });
    setActiveTab("connections");
  };

  const handleResetForm = () => {
    setEditingId(null);
    setEditingHasPassword(false);
    setClearSavedPassword(false);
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

    let passwordPayload: string | undefined;
    if (editingId) {
      if (clearSavedPassword) {
        passwordPayload = "";
      } else if (form.password.length > 0) {
        passwordPayload = form.password;
      } else {
        passwordPayload = undefined;
      }
    } else if (form.password.length > 0) {
      passwordPayload = form.password;
    }

    const config: NetConnectionConfig = {
      id:
        editingId ||
        `net_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      protocol: form.protocol,
      host,
      port: portNum,
      username: form.username.trim() || null,
      ...(passwordPayload !== undefined ? { password: passwordPayload } : {}),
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

  return (
    <div
      className="md3-net-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Сетевые подключения"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="md3-net-shell">
        {/* MD3 Top App Bar */}
        <header className="md3-net-header">
          <div className="md3-net-header-start">
            <div className="md3-net-avatar" aria-hidden="true">
              <Globe size={20} strokeWidth={2} />
            </div>
            <div className="md3-net-title-wrap">
              <div className="md3-net-title-row">
                <h2 className="md3-net-title">Сетевые диски</h2>
                <span className="md3-net-badge">WebDAV / FTP</span>
              </div>
              <span className="md3-net-subtitle">
                Активная панель: {activePane === "left" ? "Левая" : "Правая"}
              </span>
            </div>
          </div>

          <div className="md3-net-header-actions">
            <button
              type="button"
              className="md3-net-icon-btn"
              onClick={() => void loadConnections()}
              disabled={loading}
              title="Обновить список"
              aria-label="Обновить список"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "md3-net-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="md3-net-icon-btn"
              onClick={onClose}
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* MD3 Secondary Tabs when Remote Browser is active */}
        {browseConn && (
          <nav className="md3-net-tabs" aria-label="Разделы сети">
            <button
              type="button"
              className={`md3-net-tab ${
                activeTab === "connections" ? "is-active" : ""
              }`}
              onClick={() => setActiveTab("connections")}
            >
              <Server size={15} strokeWidth={2} />
              <span>Подключения</span>
            </button>
            <button
              type="button"
              className={`md3-net-tab ${
                activeTab === "browser" ? "is-active" : ""
              }`}
              onClick={() => setActiveTab("browser")}
            >
              <FolderOpen size={15} strokeWidth={2} />
              <span className="md3-net-tab-label">Обзор: {browseConn.label}</span>
            </button>
          </nav>
        )}

        {/* Content */}
        {activeTab === "connections" ? (
          <div className="md3-net-connections-grid">
            {/* Saved Connections List */}
            <section className="md3-net-section">
              <div className="md3-net-section-head">
                <h3 className="md3-net-section-title">
                  Сохранённые ({connections.length})
                </h3>
              </div>

              {loading ? (
                <div className="md3-net-empty-card">
                  Загрузка списка подключений…
                </div>
              ) : error ? (
                <div className="md3-net-error-box">{error}</div>
              ) : connections.length === 0 ? (
                <div className="md3-net-empty-card is-dashed">
                  <Server size={24} strokeWidth={1.8} aria-hidden="true" />
                  <span>
                    Нет сохранённых серверов. Добавьте WebDAV или FTP-подключение
                    в форме ниже.
                  </span>
                </div>
              ) : (
                connections.map((conn) => {
                  const isEditing = editingId === conn.id;
                  return (
                    <article
                      key={conn.id}
                      className={`md3-net-conn-card ${
                        isEditing ? "is-editing" : ""
                      }`}
                    >
                      <div className="md3-net-conn-info">
                        <div className="md3-net-conn-title-row">
                          <span className="md3-net-proto-badge">
                            {protocolBadge(conn.protocol)}
                          </span>
                          <strong className="md3-net-conn-name">
                            {conn.label}
                          </strong>
                          {conn.has_password && (
                            <span
                              className="md3-net-pass-badge"
                              title="Пароль сохранён в защищённом хранилище"
                            >
                              <Lock size={11} strokeWidth={2.2} aria-hidden="true" />
                              <span>Пароль сохранён</span>
                            </span>
                          )}
                        </div>
                        <div className="md3-net-conn-uri md3-net-mono">
                          {conn.username ? `${conn.username}@` : ""}
                          {conn.host}:{conn.port}
                          {conn.base_path || "/"}
                        </div>
                      </div>

                      <div className="md3-net-conn-actions">
                        <button
                          type="button"
                          className="md3-net-filled-btn"
                          onClick={() => handleOpenInPane(conn)}
                        >
                          <FolderOpen size={15} strokeWidth={2} />
                          <span>В панель</span>
                        </button>
                        <button
                          type="button"
                          className="md3-net-tonal-btn"
                          onClick={() => handleStartBrowse(conn)}
                        >
                          <Globe size={15} strokeWidth={2} />
                          <span>Обзор</span>
                        </button>
                        <button
                          type="button"
                          className="md3-net-icon-btn md3-net-icon-btn--outlined"
                          onClick={() => handleEdit(conn)}
                          title="Редактировать"
                          aria-label={`Редактировать ${conn.label}`}
                        >
                          <Pencil size={16} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="md3-net-icon-btn md3-net-icon-btn--danger"
                          disabled={deletingId === conn.id}
                          onClick={() => void handleDelete(conn)}
                          title="Удалить"
                          aria-label={`Удалить ${conn.label}`}
                        >
                          <Trash2 size={16} strokeWidth={2} />
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </section>

            {/* Add / Edit Form */}
            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="md3-net-form-card"
            >
              <div className="md3-net-section-head">
                <h3 className="md3-net-section-title">
                  {editingId ? "Редактировать подключение" : "Новое подключение"}
                </h3>
                {editingId && (
                  <button
                    type="button"
                    onClick={handleResetForm}
                    className="md3-net-text-btn"
                  >
                    Сбросить
                  </button>
                )}
              </div>

              <div className="md3-net-field">
                <label htmlFor="net-label" className="md3-net-label">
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
                  className="md3-net-input"
                />
              </div>

              <div className="md3-net-field">
                <span className="md3-net-label">Протокол</span>
                <div className="md3-net-proto-grid">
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
                        className={`md3-net-proto-btn ${active ? "is-active" : ""}`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="md3-net-row-host">
                <div className="md3-net-field">
                  <label htmlFor="net-host" className="md3-net-label">
                    Хост
                  </label>
                  <input
                    id="net-host"
                    type="text"
                    required
                    placeholder="192.168.1.10"
                    value={form.host}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, host: e.target.value }))
                    }
                    className="md3-net-input md3-net-mono"
                  />
                </div>
                <div className="md3-net-field">
                  <label htmlFor="net-port" className="md3-net-label">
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
                    className="md3-net-input md3-net-mono"
                  />
                </div>
              </div>

              <div className="md3-net-row-auth">
                <div className="md3-net-field">
                  <label htmlFor="net-user" className="md3-net-label">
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
                    className="md3-net-input"
                  />
                </div>
                <div className="md3-net-field">
                  <label htmlFor="net-pass" className="md3-net-label">
                    Пароль
                  </label>
                  <div className="md3-net-pass-wrap">
                    <input
                      id="net-pass"
                      type={showPassword ? "text" : "password"}
                      autoComplete="off"
                      disabled={clearSavedPassword}
                      placeholder={
                        editingId && editingHasPassword
                          ? "Сохранён (введите новый для замены)"
                          : "Опционально"
                      }
                      value={form.password}
                      onChange={(e) => {
                        const nextPass = e.target.value;
                        if (nextPass.length > 0 && clearSavedPassword) {
                          setClearSavedPassword(false);
                        }
                        setForm((prev) => ({
                          ...prev,
                          password: nextPass,
                        }));
                      }}
                      className="md3-net-input md3-net-input--pass"
                    />
                    <button
                      type="button"
                      disabled={clearSavedPassword}
                      onClick={() => setShowPassword((v) => !v)}
                      className="md3-net-pass-toggle"
                      aria-label={showPassword ? "Скрыть пароль" : "Показать пароль"}
                    >
                      {showPassword ? (
                        <EyeOff size={16} strokeWidth={2} />
                      ) : (
                        <Eye size={16} strokeWidth={2} />
                      )}
                    </button>
                  </div>
                  {editingId && editingHasPassword && (
                    <div className="md3-net-pass-meta">
                      <span className="md3-net-pass-hint">
                        <Lock size={12} strokeWidth={2} aria-hidden="true" />
                        <span>
                          Пароль сохранён. Оставьте поле пустым, чтобы не менять его.
                        </span>
                      </span>
                      <label className="md3-net-clear-pass">
                        <input
                          type="checkbox"
                          checked={clearSavedPassword}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setClearSavedPassword(checked);
                            if (checked) {
                              setForm((prev) => ({ ...prev, password: "" }));
                              setShowPassword(false);
                            }
                          }}
                        />
                        <span>Очистить сохранённый пароль</span>
                      </label>
                    </div>
                  )}
                </div>
              </div>

              <div className="md3-net-field">
                <label htmlFor="net-base" className="md3-net-label">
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
                  className="md3-net-input md3-net-mono"
                />
              </div>

              <div className="md3-net-form-actions">
                {editingId && (
                  <button
                    type="button"
                    onClick={handleResetForm}
                    className="md3-net-outlined-btn"
                  >
                    Отмена
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  className="md3-net-filled-btn"
                >
                  {editingId ? (
                    <Save size={16} strokeWidth={2} />
                  ) : (
                    <Plus size={16} strokeWidth={2.2} />
                  )}
                  <span>
                    {saving
                      ? "Сохранение…"
                      : editingId
                        ? "Сохранить"
                        : "Добавить сервер"}
                  </span>
                </button>
              </div>
            </form>
          </div>
        ) : browseConn ? (
          /* Remote Browser & Transfer Panel */
          <div className="md3-net-browser">
            {/* Path & Actions Bar */}
            <div className="md3-net-pathbar">
              <button
                type="button"
                disabled={!listing?.parent_path || loadingDir}
                onClick={() => {
                  if (listing?.parent_path) {
                    void fetchRemoteDir(browseConn, listing.parent_path);
                  }
                }}
                className="md3-net-icon-btn md3-net-icon-btn--tonal"
                title="На уровень вверх"
                aria-label="Вверх"
              >
                <ArrowUp size={18} strokeWidth={2} />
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
                className="md3-net-input md3-net-mono md3-net-path-input"
              />
              <button
                type="button"
                disabled={loadingDir}
                onClick={() =>
                  void fetchRemoteDir(browseConn, remotePath || "/")
                }
                className="md3-net-tonal-btn"
                title="Перейти"
              >
                <CornerDownLeft size={15} strokeWidth={2} />
                <span className="md3-net-hide-xs">Перейти</span>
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
                className="md3-net-filled-btn"
              >
                <FolderOpen size={15} strokeWidth={2} />
                <span>В панель</span>
              </button>
            </div>

            {/* Remote Entries */}
            <div className="md3-net-entries">
              {loadingDir ? (
                <div className="md3-net-empty-card">
                  Чтение удалённого каталога…
                </div>
              ) : dirError ? (
                <div className="md3-net-error-box">{dirError}</div>
              ) : listing && listing.entries.length === 0 ? (
                <div className="md3-net-empty-card">Удалённая папка пуста</div>
              ) : listing ? (
                <div className="md3-net-entry-list">
                  {listing.entries.map((entry) => {
                    const entryRemotePath =
                      entry.path || joinRemotePath(remotePath, entry.name);
                    return (
                      <div key={entryRemotePath} className="md3-net-entry-row">
                        <button
                          type="button"
                          onClick={() => {
                            if (entry.is_dir) {
                              void fetchRemoteDir(browseConn, entryRemotePath);
                            }
                          }}
                          className={`md3-net-entry-main ${
                            entry.is_dir ? "is-dir" : ""
                          }`}
                        >
                          <span
                            className={`md3-net-entry-icon ${
                              entry.is_dir ? "is-dir" : ""
                            }`}
                            aria-hidden="true"
                          >
                            {entry.is_dir ? (
                              <Folder size={17} strokeWidth={2} />
                            ) : (
                              <File size={17} strokeWidth={2} />
                            )}
                          </span>
                          <span className="md3-net-entry-name md3-net-mono">
                            {entry.name}
                          </span>
                          {!entry.is_dir && (
                            <span className="md3-net-entry-size md3-net-mono">
                              {formatBytes(entry.size)}
                            </span>
                          )}
                        </button>

                        {!entry.is_dir && (
                          <button
                            type="button"
                            disabled={transferBusy}
                            onClick={() => void handleDownload(entryRemotePath)}
                            className="md3-net-dl-btn"
                            title="Скачать файл"
                          >
                            <Download size={14} strokeWidth={2} />
                            <span>Скачать</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* Transfer Bar (Download dir & Upload local file) */}
            <div className="md3-net-transfer-bar">
              <div className="md3-net-field">
                <label htmlFor="net-dl-dir" className="md3-net-label">
                  Локальная папка для скачивания
                </label>
                <input
                  id="net-dl-dir"
                  type="text"
                  placeholder="/path/to/local/dir"
                  value={localTargetDir}
                  onChange={(e) => setLocalTargetDir(e.target.value)}
                  className="md3-net-input md3-net-mono"
                />
              </div>
              <div className="md3-net-field">
                <label htmlFor="net-ul-src" className="md3-net-label">
                  Загрузить локальный файл сюда
                </label>
                <div className="md3-net-upload-row">
                  <input
                    id="net-ul-src"
                    type="text"
                    placeholder="/path/to/local/file"
                    value={localUploadPath}
                    onChange={(e) => setLocalUploadPath(e.target.value)}
                    className="md3-net-input md3-net-mono"
                  />
                  <button
                    type="button"
                    disabled={transferBusy}
                    onClick={() => void handleUpload()}
                    className="md3-net-filled-btn"
                  >
                    <Upload size={15} strokeWidth={2} />
                    <span>Загрузить</span>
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
