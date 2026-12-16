import { useCallback, useEffect, useMemo, useState } from "react";
import { inspect_apk } from "../api";
import type { ApkInfo, ApkStudioTab } from "../types";
import { formatApiError, formatBytes, getPathBasename } from "../utils/format";

export interface ApkOverviewTabProps {
  apkPath: string;
  reloadToken: number;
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
          ▾
        </span>
      </button>

      {expanded && (
        <div className="apks-accordion-body">
          {items.length === 0 ? (
            <div className="apks-muted-empty">{emptyText}</div>
          ) : (
            <>
              {items.length > 8 && (
                <input
                  type="text"
                  className="apks-input apks-input--compact"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={`Фильтр по «${title}»...`}
                />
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
                      <span className="apks-copy-hint">Копировать</span>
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
  onNavigatePane,
  onSwitchTab,
  onInfoLoaded,
  onNotify,
}: ApkOverviewTabProps) {
  const [info, setInfo] = useState<ApkInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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

  const handleCopy = useCallback(
    (value: string, label = "Скопировано в буфер обмена") => {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard
          .writeText(value)
          .then(() => onNotify("info", label))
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
          <strong>Не удалось прочитать APK</strong>
          <div>{error ?? "Нет данных"}</div>
        </div>
        <div className="apks-row-gap">
          <button
            type="button"
            className="apks-btn-filled"
            onClick={() => void loadInfo()}
          >
            Повторить анализ
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onNavigatePane(`${apkPath}!/`)}
          >
            Открыть как архив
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
      {/* MD3 Hero Card */}
      <section className="apks-hero-card">
        <div className="apks-hero-main">
          <div className="apks-hero-avatar" aria-hidden="true">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none">
              <path
                d="M7.5 8.5h9a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-6.5a2 2 0 0 1 2-2Z"
                fill="currentColor"
                fillOpacity="0.2"
                stroke="currentColor"
                strokeWidth="1.7"
              />
              <path
                d="M8.5 8.5a3.5 3.5 0 0 1 7 0M9.5 4.2 8.2 2.8M14.5 4.2l1.3-1.4M9.5 13h5M9.5 16h3.2"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            </svg>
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
                Обновить
              </button>
            </div>
            <button
              type="button"
              className="apks-pkg-copy mono"
              onClick={() =>
                handleCopy(info.package_name, "Имя пакета скопировано")
              }
              title="Нажмите, чтобы скопировать имя пакета"
            >
              {info.package_name || "Неизвестный пакет"}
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
              {info.has_resources_arsc ? "resources.arsc найден" : "Без ARSC"}
            </span>
          </div>
        </div>

        {/* Quick Actions */}
        <div className="apks-quick-actions">
          <button
            type="button"
            className="apks-btn-filled"
            onClick={() => onNavigatePane(`${apkPath}!/`)}
          >
            Открыть как архив
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("axml")}
          >
            Править Manifest
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("arsc")}
            disabled={!info.has_resources_arsc}
          >
            Переводчик ARSC
          </button>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onSwitchTab("dex")}
          >
            DEX / Smali
          </button>
          <button
            type="button"
            className="apks-btn-outlined"
            onClick={() => onSwitchTab("sign")}
          >
            Подписать APK
          </button>
        </div>
      </section>

      {/* Native ABIs & DEX Files */}
      <div className="apks-two-col">
        <section className="apks-card">
          <div className="apks-card-header">
            <h4 className="apks-card-title">Нативные архитектуры (ABI)</h4>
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
            <h4 className="apks-card-title">DEX-файлы</h4>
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
                  {dex}
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Signature Certificate Card */}
      <section className="apks-card">
        <div className="apks-card-header">
          <h4 className="apks-card-title">Сертификат подписи APK</h4>
          <div className="apks-row-gap">
            {info.signature ? (
              <>
                <span
                  className={`apks-badge ${
                    hasV1 ? "apks-badge--primary" : "apks-badge--muted"
                  }`}
                >
                  v1 {hasV1 ? "✓" : "—"}
                </span>
                <span
                  className={`apks-badge ${
                    hasV2 ? "apks-badge--primary" : "apks-badge--muted"
                  }`}
                >
                  v2 {hasV2 ? "✓" : "—"}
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
                  )
                }
                title="Скопировать SHA-256"
              >
                {info.signature.sha256_fingerprint || "—"}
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
                  )
                }
                title="Скопировать SHA-1"
              >
                {info.signature.sha1_fingerprint || "—"}
              </button>
            </div>
          </div>
        ) : (
          <div className="apks-unsigned-box">
            <span>
              Подпись не найдена. Вы можете быстро выполнить Zipalign и подписать
              пакет встроенным или собственным ключом.
            </span>
            <button
              type="button"
              className="apks-btn-tonal"
              onClick={() => onSwitchTab("sign")}
            >
              Перейти к подписи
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
