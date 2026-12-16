import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Download,
  Package,
  RefreshCw,
  Search,
  Smartphone,
  X,
} from "lucide-react";
import { listInstalledAppsNative } from "../androidBridge";
import { copy_entries, list_installed_apks } from "../api";
import type { InstalledAppEntry } from "../types";
import { formatApiError, formatBytes, formatOpStats } from "../utils/format";

export interface InstalledAppsTabProps {
  targetPaneDir: string;
  onOpenInStudio: (apkPath: string) => void;
  onRefreshPanes: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type AppFilterKind = "all" | "user" | "system";
type AppSortKey = "name" | "size";

export function InstalledAppsTab({
  targetPaneDir,
  onOpenInStudio,
  onRefreshPanes,
  onNotify,
}: InstalledAppsTabProps) {
  const [apps, setApps] = useState<InstalledAppEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [filterKind, setFilterKind] = useState<AppFilterKind>("all");
  const [sortBy, setSortBy] = useState<AppSortKey>("name");
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [extractingPkg, setExtractingPkg] = useState<string | null>(null);

  const loadApps = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nativeApps = listInstalledAppsNative();
      if (nativeApps !== null) {
        setApps(nativeApps);
        return;
      }
      const list = await list_installed_apks();
      setApps(list);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  const counts = useMemo(() => {
    let user = 0;
    let system = 0;
    for (const app of apps) {
      if (app.is_system) system += 1;
      else user += 1;
    }
    return { all: apps.length, user, system };
  }, [apps]);

  const filteredApps = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = apps.filter((app) => {
      if (filterKind === "user" && app.is_system) return false;
      if (filterKind === "system" && !app.is_system) return false;
      if (!q) return true;
      return (
        (app.label ?? "").toLowerCase().includes(q) ||
        app.package_name.toLowerCase().includes(q) ||
        app.apk_path.toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      if (sortBy === "size") {
        return b.size - a.size;
      }
      const labelA = (a.label || a.package_name).toLowerCase();
      const labelB = (b.label || b.package_name).toLowerCase();
      return labelA.localeCompare(labelB, "ru");
    });
  }, [apps, filterKind, query, sortBy]);

  const handleExtractApk = async (app: InstalledAppEntry) => {
    if (!targetPaneDir) {
      onNotify("error", "Целевая папка панели не определена");
      return;
    }
    setExtractingPkg(app.package_name);
    try {
      const stats = await copy_entries(
        [app.apk_path],
        targetPaneDir,
        overwriteExisting,
      );
      onNotify(
        "success",
        `${app.label || app.package_name}: ${formatOpStats("Извлечено", stats)} → ${targetPaneDir}`,
      );
      onRefreshPanes();
    } catch (err) {
      onNotify("error", `Не удалось извлечь APK: ${formatApiError(err)}`);
    } finally {
      setExtractingPkg(null);
    }
  };

  return (
    <div className="apks-tab-stack apks-tab-fill">
      {/* Search & Filter Controls */}
      <section className="apks-card apks-card--compact">
        <div className="apks-installed-controls">
          <div className="apks-search-wrap">
            <span className="apks-search-icon" aria-hidden="true">
              <Search size={15} />
            </span>
            <input
              type="text"
              className="apks-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск по названию, пакету или пути..."
            />
            {query && (
              <button
                type="button"
                className="apks-search-clear"
                onClick={() => setQuery("")}
                aria-label="Очистить поиск"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="apks-row-gap">
            <select
              className="apks-select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as AppSortKey)}
              aria-label="Сортировка приложений"
            >
              <option value="name">По имени</option>
              <option value="size">По размеру</option>
            </select>

            <button
              type="button"
              className="apks-btn-outlined apks-btn-xs"
              disabled={loading}
              onClick={() => void loadApps()}
            >
              <RefreshCw size={14} />
              <span>Обновить</span>
            </button>
          </div>
        </div>

        <div className="apks-installed-bar">
          <div className="apks-chip-strip">
            <button
              type="button"
              className={`apks-chip ${filterKind === "all" ? "is-selected" : ""}`}
              onClick={() => setFilterKind("all")}
            >
              {filterKind === "all" && <Check size={13} />}
              <span>Все ({counts.all})</span>
            </button>
            <button
              type="button"
              className={`apks-chip ${filterKind === "user" ? "is-selected" : ""}`}
              onClick={() => setFilterKind("user")}
            >
              {filterKind === "user" && <Check size={13} />}
              <span>Пользовательские ({counts.user})</span>
            </button>
            <button
              type="button"
              className={`apks-chip ${filterKind === "system" ? "is-selected" : ""}`}
              onClick={() => setFilterKind("system")}
            >
              {filterKind === "system" && <Check size={13} />}
              <span>Системные ({counts.system})</span>
            </button>
          </div>

          <label className="apks-inline-check">
            <input
              type="checkbox"
              checked={overwriteExisting}
              onChange={(e) => setOverwriteExisting(e.target.checked)}
            />
            <span>Перезаписывать при извлечении</span>
          </label>
        </div>

        <div className="apks-target-hint mono" title={targetPaneDir || ""}>
          Папка извлечения: {targetPaneDir || "—"}
        </div>
      </section>

      {/* App List */}
      {loading ? (
        <div className="apks-state-box">
          <div className="apks-spinner" />
          <div className="apks-state-title">Сканирование установленных APK...</div>
        </div>
      ) : error ? (
        <div className="apks-state-box">
          <div className="apks-error-banner">
            <div className="apks-error-title">
              <AlertCircle size={16} />
              <span>Не удалось получить список приложений</span>
            </div>
            <div>{error}</div>
          </div>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => void loadApps()}
          >
            <RefreshCw size={15} />
            <span>Повторить</span>
          </button>
        </div>
      ) : filteredApps.length === 0 ? (
        <div className="apks-state-box">
          <Smartphone size={28} className="apks-card-title-icon" />
          <div className="apks-state-title">Установленные APK не найдены</div>
          <div className="apks-state-sub">
            {apps.length === 0
              ? "На этом устройстве не обнаружено доступных APK-пакетов в стандартных каталогах."
              : "Попробуйте изменить фильтр или строку поиска."}
          </div>
        </div>
      ) : (
        <div className="apks-apps-list">
          {filteredApps.map((app) => {
            const busy = extractingPkg === app.package_name;
            return (
              <article
                key={`${app.package_name}-${app.apk_path}`}
                className="apks-app-card"
              >
                <div className="apks-app-leading">
                  <div
                    className={`apks-app-avatar ${
                      app.is_system ? "apks-app-avatar--system" : ""
                    }`}
                    aria-hidden="true"
                  >
                    {app.is_system ? (
                      <Smartphone size={19} strokeWidth={1.9} />
                    ) : (
                      <Package size={19} strokeWidth={1.9} />
                    )}
                  </div>
                  <div className="apks-app-main">
                    <div className="apks-app-title-row">
                      <strong className="apks-app-name">
                        {app.label || app.package_name}
                      </strong>
                      <span
                        className={`apks-badge ${
                          app.is_system
                            ? "apks-badge--secondary"
                            : "apks-badge--primary"
                        }`}
                      >
                        {app.is_system ? "Системное" : "Пользовательское"}
                      </span>
                      <span className="apks-badge apks-badge--muted mono">
                        {formatBytes(app.size)}
                      </span>
                    </div>

                    <div className="apks-app-pkg mono">{app.package_name}</div>
                    <div className="apks-app-path mono" title={app.apk_path}>
                      {app.apk_path}
                    </div>
                  </div>
                </div>

                <div className="apks-app-actions">
                  <button
                    type="button"
                    className="apks-btn-filled apks-btn-xs"
                    onClick={() => onOpenInStudio(app.apk_path)}
                  >
                    <ArrowUpRight size={15} />
                    <span>В Студию</span>
                  </button>
                  <button
                    type="button"
                    className="apks-btn-tonal apks-btn-xs"
                    disabled={busy || !targetPaneDir}
                    onClick={() => void handleExtractApk(app)}
                  >
                    <Download size={15} />
                    <span>{busy ? "Извлечение..." : "Извлечь APK"}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
