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
      <style>{NETWORK_MODAL_STYLES}</style>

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
                      autoComplete="current-password"
                      placeholder="Опционально"
                      value={form.password}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          password: e.target.value,
                        }))
                      }
                      className="md3-net-input md3-net-input--pass"
                    />
                    <button
                      type="button"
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

const NETWORK_MODAL_STYLES = `
.md3-net-overlay {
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

.md3-net-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-net-shell {
  width: min(980px, 100%);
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

.md3-net-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 58px;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-net-header-start {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-net-avatar {
  width: 38px;
  height: 38px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-net-title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.md3-net-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.md3-net-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.md3-net-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-net-subtitle {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-net-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.md3-net-tabs {
  flex-shrink: 0;
  display: flex;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  padding: 0 12px;
  gap: 4px;
}

.md3-net-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 46px;
  padding: 0 14px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  min-width: 0;
}

.md3-net-tab.is-active {
  color: var(--md-sys-color-primary);
}

.md3-net-tab.is-active::after {
  content: "";
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 0;
  height: 3px;
  border-radius: 3px 3px 0 0;
  background: var(--md-sys-color-primary);
}

.md3-net-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-net-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 42px;
  min-height: 42px;
  border: 1px solid transparent;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
}

.md3-net-icon-btn--tonal {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.md3-net-icon-btn--outlined {
  border-color: var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface);
}

.md3-net-icon-btn--danger {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.md3-net-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-net-icon-btn--danger:hover:not(:disabled) {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.md3-net-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.md3-net-spin {
  animation: md3-net-rot 0.9s linear infinite;
}

@keyframes md3-net-rot {
  to {
    transform: rotate(360deg);
  }
}

.md3-net-filled-btn,
.md3-net-tonal-btn,
.md3-net-outlined-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid transparent;
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.md3-net-filled-btn {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-net-tonal-btn {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-net-outlined-btn {
  background: transparent;
  border-color: var(--md-sys-color-outline);
  color: var(--md-sys-color-on-surface);
}

.md3-net-text-btn {
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  padding: 6px 8px;
}

.md3-net-connections-grid {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: 16px;
  align-items: start;
}

.md3-net-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.md3-net-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.md3-net-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.md3-net-empty-card {
  padding: 24px 16px;
  text-align: center;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 13px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.md3-net-empty-card.is-dashed {
  border: 1px dashed var(--md-sys-color-outline-variant);
}

.md3-net-error-box {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 13px;
}

.md3-net-conn-card {
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.md3-net-conn-card.is-editing {
  border-color: var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-high);
}

.md3-net-conn-info {
  min-width: 0;
}

.md3-net-conn-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.md3-net-proto-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-xs);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-net-conn-name {
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-net-conn-uri {
  margin-top: 4px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  word-break: break-all;
}

.md3-net-conn-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.md3-net-form-card {
  padding: 16px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.md3-net-field {
  min-width: 0;
}

.md3-net-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
  margin-bottom: 5px;
}

.md3-net-input {
  width: 100%;
  min-width: 0;
  height: 42px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  outline: none;
}

.md3-net-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-net-input--pass {
  padding-right: 44px;
}

.md3-net-pass-wrap {
  position: relative;
}

.md3-net-pass-toggle {
  position: absolute;
  right: 2px;
  top: 50%;
  transform: translateY(-50%);
  width: 38px;
  height: 38px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.md3-net-proto-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}

.md3-net-proto-btn {
  min-height: 38px;
  padding: 0 6px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.md3-net-proto-btn.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: var(--md-sys-color-primary);
}

.md3-net-row-host {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 96px;
  gap: 10px;
}

.md3-net-row-auth {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.md3-net-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
  flex-wrap: wrap;
}

/* Browser Tab */
.md3-net-browser {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.md3-net-pathbar {
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.md3-net-path-input {
  flex: 1 1 140px;
  height: 40px;
}

.md3-net-entries {
  flex: 1 1 0;
  min-height: 180px;
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--md-sys-color-surface-container-lowest);
  padding: 12px 14px;
}

.md3-net-entry-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.md3-net-entry-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  min-width: 0;
}

.md3-net-entry-main {
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  text-align: left;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
  min-height: 36px;
  padding: 0;
  cursor: default;
}

.md3-net-entry-main.is-dir {
  cursor: pointer;
}

.md3-net-entry-icon {
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  flex-shrink: 0;
}

.md3-net-entry-icon.is-dir {
  color: var(--md-sys-color-primary);
}

.md3-net-entry-name {
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.md3-net-entry-main.is-dir .md3-net-entry-name {
  font-weight: 700;
}

.md3-net-entry-size {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  flex-shrink: 0;
}

.md3-net-dl-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.md3-net-transfer-bar {
  padding: 12px 14px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 10px;
}

.md3-net-upload-row {
  display: flex;
  gap: 6px;
  min-width: 0;
}

@media (max-width: 680px) {
  .md3-net-overlay {
    padding: 0;
  }

  .md3-net-shell {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }

  .md3-net-icon-btn {
    min-width: 48px;
    min-height: 48px;
  }

  .md3-net-filled-btn,
  .md3-net-tonal-btn,
  .md3-net-outlined-btn {
    min-height: 44px;
  }

  .md3-net-connections-grid {
    padding: 12px;
  }

  .md3-net-proto-btn {
    min-height: 42px;
  }

  .md3-net-dl-btn {
    min-height: 40px;
  }
}

@media (max-width: 460px) {
  .md3-net-proto-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .md3-net-row-auth {
    grid-template-columns: minmax(0, 1fr);
  }

  .md3-net-hide-xs {
    display: none;
  }
}
`;

export default NetworkModal;
