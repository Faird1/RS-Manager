import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Download,
  FileCode2,
  FolderArchive,
  KeyRound,
  Languages,
  Layers,
  Package,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { installApkNative } from "../androidBridge";
import { inspect_apk } from "../api";
import type { ApkInfo, ApkStudioTab, PrivilegeMode } from "../types";
import { formatApiError, formatBytes, getPathBasename } from "../utils/format";

export interface ApkOverviewTabProps {
  apkPath: string;
  reloadToken: number;
  privilegeMode?: PrivilegeMode;
  onInstallApk?: (apkPath: string) => void;
  onNavigatePane: (virtualOrLocalPath: string) => void;
  onSwitchTab: (tab: ApkStudioTab) => void;
  onInfoLoaded?: (info: ApkInfo) => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

interface CollapsibleListProps {
  title: string;
  items: string[];
  emptyText: string;
  defaultOpen?: boolean;
  onCopy: (value: string) => void;
}

function CollapsibleComponentList({
  title,
  items,
  emptyText,
  defaultOpen = false,
  onCopy,
}: CollapsibleListProps) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const [filter, setFilter] = useState("");

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.toLowerCase().includes(q));
  }, [items, filter]);

  return (
    <div className="apks-card apks-accordion">
      <button
        type="button"
        className="apks-accordion-header"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span className="apks-accordion-title">
          <span>{title}</span>
          <span className="apks-count-pill">{items.length}</span>
        </span>
        <span
          className={`apks-chevron ${expanded ? "is-open" : ""}`}
          aria-hidden="true"
        >
          <ChevronDown size={18} strokeWidth={2} />
        </span>
      </button>

      {expanded && (
        <div className="apks-accordion-body">
          {items.length === 0 ? (
            <div className="apks-muted-empty">{emptyText}</div>
          ) : (
            <>
              {items.length > 8 && (
                <div className="apks-search-wrap">
                  <span className="apks-search-icon" aria-hidden="true">
                    <Search size={15} />
                  </span>
                  <input
                    type="text"
                    className="apks-input apks-input--compact"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder={`Фильтр по «${title}»...`}
                  />
                  {filter && (
                    <button
                      type="button"
                      className="apks-search-clear"
                      onClick={() => setFilter("")}
                      aria-label="Очистить фильтр"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              )}
              <div className="apks-list-scroll">
                {filtered.length === 0 ? (
                  <div className="apks-muted-empty">Совпадений не найдено</div>
                ) : (
                  filtered.map((item, idx) => (
                    <button
                      key={`${item}-${idx}`}
                      type="button"
                      className="apks-list-row mono"
                      onClick={() => onCopy(item)}
                      title="Нажмите, чтобы скопировать"
                    >
                      <span className="apks-list-row-text">{item}</span>
                      <Copy size={14} className="apks-copy-icon" aria-hidden="true" />
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ApkOverviewTab({
  apkPath,
  reloadToken,
  privilegeMode,
  onInstallApk,
  onNavigatePane,
  onSwitchTab,
  onInfoLoaded,
  onNotify,
}: ApkOverviewTabProps) {
  const [info, setInfo] = useState<ApkInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await inspect_apk(apkPath);
      setInfo(data);
      onInfoLoaded?.(data);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [apkPath, onInfoLoaded]);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo, reloadToken]);

  const handleInstallClick = useCallback(() => {
    if (onInstallApk) {
      onInstallApk(apkPath);
      return;
    }
    const res = installApkNative(apkPath, privilegeMode === "shizuku");
    if (res.ok) {
      onNotify(
        "success",
        res.method === "shizuku"
          ? "APK установлен через Shizuku"
          : "Открыт системный установщик APK",
      );
    } else {
      onNotify(
        "info",
        res.error || "Установка APK доступна на устройстве Android",
      );
    }
  }, [apkPath, onInstallApk, onNotify, privilegeMode]);

  const handleCopy = useCallback(
    (value: string, label = "Скопировано в буфер обмена", feedbackKey?: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard
          .writeText(value)
          .then(() => {
            onNotify("info", label);
            if (feedbackKey) {
              setCopiedKey(feedbackKey);
              window.setTimeout(() => {
                setCopiedKey((prev) => (prev === feedbackKey ? null : prev));
              }, 1600);
            }
          })
          .catch(() => onNotify("error", "Не удалось скопировать"));
      } else {
        onNotify("info", value);
      }
    },
    [onNotify],
  );

  if (loading) {
    return (
      <div className="apks-state-box">
        <div className="apks-spinner" />
        <div className="apks-state-title">Анализ APK-пакета...</div>
        <div className="apks-state-sub mono">{apkPath}</div>
      </div>
    );
  }

  if (error || !info) {
    return (
      <div className="apks-state-box">
        <div className="apks-error-banner">
          <div className="apks-error-title">
            <AlertCircle size={16} />
            <span>Не удалось прочитать APK</span>
          </div>
          <div>{error ?? "Нет данных"}</div>
        </div>
        <div className="apks-row-gap">
          <button
            type="button"
            className="apks-btn-filled"
            onClick={() => void loadInfo()}
          >
            <RefreshCw size={15} />
            <span>Повторить анализ</span>
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onNavigatePane(`${apkPath}!/`)}
          >
            <FolderArchive size={15} />
            <span>Открыть архив</span>
          </button>
        </div>
      </div>
    );
  }

  const schemes = info.signature?.signature_schemes ?? [];
  const hasV1 = schemes.some((s) => s.toLowerCase().includes("v1"));
  const hasV2 = schemes.some((s) => s.toLowerCase().includes("v2"));
  const extraSchemes = schemes.filter(
    (s) => !s.toLowerCase().includes("v1") && !s.toLowerCase().includes("v2"),
  );

  return (
    <div className="apks-tab-stack">
      {/* MD3 Tonal Hero Card */}
      <section className="apks-hero-card">
        <div className="apks-hero-main">
          <div className="apks-hero-avatar" aria-hidden="true">
            <Package size={26} strokeWidth={1.9} />
          </div>
          <div className="apks-hero-meta">
            <div className="apks-hero-title-row">
              <h3 className="apks-hero-title">
                {info.app_label || getPathBasename(info.path)}
              </h3>
              <button
                type="button"
                className="apks-btn-text apks-btn-xs"
                onClick={() => void loadInfo()}
                title="Обновить метаданные APK"
              >
                <RefreshCw size={14} />
                <span>Обновить</span>
              </button>
            </div>
            <button
              type="button"
              className="apks-pkg-copy mono"
              onClick={() =>
                handleCopy(info.package_name, "Имя пакета скопировано", "pkg")
              }
              title="Нажмите, чтобы скопировать имя пакета"
            >
              <span>{info.package_name || "Неизвестный пакет"}</span>
              {copiedKey === "pkg" ? <Check size={13} /> : <Copy size={13} />}
            </button>
            <div className="apks-hero-path mono" title={info.path}>
              {info.path}
            </div>
          </div>
        </div>

        <div className="apks-hero-stats">
          <div className="apks-stat-tile">
            <span className="apks-stat-label">Версия</span>
            <span className="apks-stat-value mono">
              {info.version_name ?? "—"}
              {info.version_code !== null ? ` (${info.version_code})` : ""}
            </span>
          </div>
          <div className="apks-stat-tile">
            <span className="apks-stat-label">Android SDK</span>
            <span className="apks-stat-value mono">
              min {info.min_sdk ?? "—"} / target {info.target_sdk ?? "—"}
            </span>
          </div>
          <div className="apks-stat-tile">
            <span className="apks-stat-label">Размер APK</span>
            <span className="apks-stat-value mono">{formatBytes(info.size)}</span>
          </div>
          <div className="apks-stat-tile">
            <span className="apks-stat-label">Ресурсы</span>
            <span className="apks-stat-value">
              {info.has_resources_arsc ? "ARSC найден" : "Без ARSC"}
            </span>
          </div>
        </div>

        {/* Quick Actions */}
        <div className="apks-quick-actions">
          <button
            type="button"
            className="apks-btn-filled"
            onClick={handleInstallClick}
          >
            <Download size={16} />
            <span>Установить APK</span>
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onNavigatePane(`${apkPath}!/`)}
          >
            <FolderArchive size={16} />
            <span>Открыть архив</span>
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("axml")}
          >
            <FileCode2 size={16} />
            <span>Manifest</span>
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("arsc")}
            disabled={!info.has_resources_arsc}
          >
            <Languages size={16} />
            <span>ARSC</span>
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("dex")}
          >
            <Cpu size={16} />
            <span>DEX / Smali</span>
          </button>
          <button
            type="button"
            className="apks-btn-outlined"
            onClick={() => onSwitchTab("sign")}
          >
            <KeyRound size={16} />
            <span>Подписать</span>
          </button>
        </div>
      </section>

      {/* Native ABIs & DEX Files */}
      <div className="apks-two-col">
        <section className="apks-card">
          <div className="apks-card-header">
            <div className="apks-card-title-row">
              <Cpu size={16} className="apks-card-title-icon" />
              <h4 className="apks-card-title">Нативные архитектуры (ABI)</h4>
            </div>
            <span className="apks-count-pill">{info.native_abis.length}</span>
          </div>
          {info.native_abis.length === 0 ? (
            <div className="apks-muted-empty">
              Нативные .so библиотеки отсутствуют (универсальный байткод)
            </div>
          ) : (
            <div className="apks-chip-wrap">
              {info.native_abis.map((abi) => (
                <span key={abi} className="apks-badge apks-badge--secondary mono">
                  {abi}
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="apks-card">
          <div className="apks-card-header">
            <div className="apks-card-title-row">
              <Layers size={16} className="apks-card-title-icon" />
              <h4 className="apks-card-title">DEX-файлы</h4>
            </div>
            <span className="apks-count-pill">{info.dex_files.length}</span>
          </div>
          {info.dex_files.length === 0 ? (
            <div className="apks-muted-empty">DEX-файлы не найдены</div>
          ) : (
            <div className="apks-chip-wrap">
              {info.dex_files.map((dex) => (
                <button
                  key={dex}
                  type="button"
                  className="apks-chip mono"
                  onClick={() => onSwitchTab("dex")}
                  title="Открыть в обозревателе DEX / Smali"
                >
                  <FileCode2 size={13} />
                  <span>{dex}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Signature Certificate Card */}
      <section className="apks-card">
        <div className="apks-card-header">
          <div className="apks-card-title-row">
            <ShieldCheck size={17} className="apks-card-title-icon" />
            <h4 className="apks-card-title">Сертификат подписи APK</h4>
          </div>
          <div className="apks-row-gap">
            {info.signature ? (
              <>
                <span
                  className={`apks-badge ${
                    hasV1 ? "apks-badge--primary" : "apks-badge--muted"
                  }`}
                >
                  {hasV1 && <Check size={12} strokeWidth={2.5} />}
                  <span>v1</span>
                </span>
                <span
                  className={`apks-badge ${
                    hasV2 ? "apks-badge--primary" : "apks-badge--muted"
                  }`}
                >
                  {hasV2 && <Check size={12} strokeWidth={2.5} />}
                  <span>v2</span>
                </span>
                {extraSchemes.map((scheme) => (
                  <span key={scheme} className="apks-badge apks-badge--tertiary">
                    {scheme}
                  </span>
                ))}
              </>
            ) : (
              <span className="apks-badge apks-badge--error">Не подписан</span>
            )}
          </div>
        </div>

        {info.signature ? (
          <div className="apks-cert-grid">
            <div className="apks-cert-row">
              <span className="apks-cert-label">Субъект</span>
              <span className="apks-cert-value mono">
                {info.signature.subject || "—"}
              </span>
            </div>
            <div className="apks-cert-row">
              <span className="apks-cert-label">Издатель</span>
              <span className="apks-cert-value mono">
                {info.signature.issuer || "—"}
              </span>
            </div>
            <div className="apks-cert-row">
              <span className="apks-cert-label">Серийный №</span>
              <span className="apks-cert-value mono">
                {info.signature.serial || "—"}
              </span>
            </div>
            <div className="apks-cert-row">
              <span className="apks-cert-label">SHA-256</span>
              <button
                type="button"
                className="apks-cert-copy mono"
                onClick={() =>
                  handleCopy(
                    info.signature?.sha256_fingerprint ?? "",
                    "SHA-256 скопирован",
                    "sha256",
                  )
                }
                title="Скопировать SHA-256"
              >
                <span>{info.signature.sha256_fingerprint || "—"}</span>
                {copiedKey === "sha256" ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
            <div className="apks-cert-row">
              <span className="apks-cert-label">SHA-1</span>
              <button
                type="button"
                className="apks-cert-copy mono"
                onClick={() =>
                  handleCopy(
                    info.signature?.sha1_fingerprint ?? "",
                    "SHA-1 скопирован",
                    "sha1",
                  )
                }
                title="Скопировать SHA-1"
              >
                <span>{info.signature.sha1_fingerprint || "—"}</span>
                {copiedKey === "sha1" ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
          </div>
        ) : (
          <div className="apks-unsigned-box">
            <div className="apks-unsigned-text">
              <AlertCircle size={17} />
              <span>
                Подпись не найдена. Вы можете быстро выполнить Zipalign и
                подписать пакет встроенным или собственным ключом.
              </span>
            </div>
            <button
              type="button"
              className="apks-btn-tonal"
              onClick={() => onSwitchTab("sign")}
            >
              <KeyRound size={15} />
              <span>Перейти к подписи</span>
            </button>
          </div>
        )}
      </section>

      {/* Collapsible Components */}
      <div className="apks-section-heading">Компоненты манифеста</div>
      <div className="apks-accordions-stack">
        <CollapsibleComponentList
          title="Разрешения (Permissions)"
          items={info.permissions}
          emptyText="Разрешения не объявлены"
          defaultOpen={info.permissions.length > 0 && info.permissions.length <= 12}
          onCopy={(v) => handleCopy(v, "Разрешение скопировано")}
        />
        <CollapsibleComponentList
          title="Активности (Activities)"
          items={info.activities}
          emptyText="Активности не объявлены"
          onCopy={(v) => handleCopy(v, "Имя Activity скопировано")}
        />
        <CollapsibleComponentList
          title="Сервисы (Services)"
          items={info.services}
          emptyText="Сервисы не объявлены"
          onCopy={(v) => handleCopy(v, "Имя Service скопировано")}
        />
        <CollapsibleComponentList
          title="Приёмники (Receivers)"
          items={info.receivers}
          emptyText="Приёмники широковещательных событий не объявлены"
          onCopy={(v) => handleCopy(v, "Имя Receiver скопировано")}
        />
        <CollapsibleComponentList
          title="Провайдеры (Providers)"
          items={info.providers}
          emptyText="Контент-провайдеры не объявлены"
          onCopy={(v) => handleCopy(v, "Имя Provider скопировано")}
        />
      </div>
    </div>
  );
}
