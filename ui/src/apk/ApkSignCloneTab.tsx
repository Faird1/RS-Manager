import { useCallback, useEffect, useState } from "react";
import {
  edit_apk_metadata,
  inspect_apk,
  merge_split_apk,
  sign_and_align_apk,
} from "../api";
import type { ApkInfo, ApkSignResult } from "../types";
import { formatApiError } from "../utils/format";

export type SignCloneSection = "clone" | "sign" | "merge";

export interface ApkSignCloneTabProps {
  apkPath: string | null;
  apkInfo: ApkInfo | null;
  targetPaneDir: string;
  initialSection?: SignCloneSection;
  onOpenApk: (apkPath: string) => void;
  onRefreshPanes: () => void;
  onApkMutated: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type DebuggableChoice = "unchanged" | "true" | "false";

function deriveSuffixedApkPath(sourcePath: string, suffix: string): string {
  if (!sourcePath) return "";
  const lower = sourcePath.toLowerCase();
  for (const ext of [".apk", ".xapk", ".apks", ".apkm"]) {
    if (lower.endsWith(ext)) {
      return `${sourcePath.slice(0, -ext.length)}_${suffix}.apk`;
    }
  }
  return `${sourcePath}_${suffix}.apk`;
}

function isSplitBundlePath(path: string | null): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".xapk") ||
    lower.endsWith(".apks") ||
    lower.endsWith(".apkm")
  );
}

function SignResultCard({
  title,
  result,
  currentApkPath,
  onOpenApk,
  onCopy,
}: {
  title: string;
  result: ApkSignResult;
  currentApkPath: string | null;
  onOpenApk: (path: string) => void;
  onCopy: (val: string, label: string) => void;
}) {
  return (
    <div className="apks-result-card">
      <div className="apks-card-header">
        <strong className="apks-result-title">{title}</strong>
        <div className="apks-row-gap">
          <span
            className={`apks-badge ${
              result.aligned ? "apks-badge--primary" : "apks-badge--muted"
            }`}
          >
            Zipalign {result.aligned ? "✓" : "—"}
          </span>
          <span
            className={`apks-badge ${
              result.v1_signed ? "apks-badge--primary" : "apks-badge--muted"
            }`}
          >
            v1 {result.v1_signed ? "✓" : "—"}
          </span>
          <span
            className={`apks-badge ${
              result.v2_signed ? "apks-badge--primary" : "apks-badge--muted"
            }`}
          >
            v2 {result.v2_signed ? "✓" : "—"}
          </span>
        </div>
      </div>

      <div className="apks-cert-grid">
        <div className="apks-cert-row">
          <span className="apks-cert-label">Файл</span>
          <button
            type="button"
            className="apks-cert-copy mono"
            onClick={() => onCopy(result.output_path, "Путь файла скопирован")}
          >
            {result.output_path}
          </button>
        </div>
        <div className="apks-cert-row">
          <span className="apks-cert-label">SHA-256</span>
          <button
            type="button"
            className="apks-cert-copy mono"
            onClick={() =>
              onCopy(result.cert_sha256, "SHA-256 сертификата скопирован")
            }
          >
            {result.cert_sha256 || "—"}
          </button>
        </div>
      </div>

      {result.output_path && result.output_path !== currentApkPath && (
        <div className="apks-row-gap" style={{ marginTop: "10px" }}>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => onOpenApk(result.output_path)}
          >
            Открыть результат в APK Студии
          </button>
        </div>
      )}
    </div>
  );
}

export function ApkSignCloneTab({
  apkPath,
  apkInfo,
  targetPaneDir,
  initialSection = "clone",
  onOpenApk,
  onRefreshPanes,
  onApkMutated,
  onNotify,
}: ApkSignCloneTabProps) {
  const [section, setSection] = useState<SignCloneSection>(initialSection);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  // --- Clone & Metadata State ---
  const [newPackageName, setNewPackageName] = useState("");
  const [newAppLabel, setNewAppLabel] = useState("");
  const [newVersionName, setNewVersionName] = useState("");
  const [newVersionCode, setNewVersionCode] = useState("");
  const [debuggableChoice, setDebuggableChoice] =
    useState<DebuggableChoice>("unchanged");
  const [cloneOutputPath, setCloneOutputPath] = useState("");
  const [cloneAutoSign, setCloneAutoSign] = useState(true);
  const [cloneBusy, setCloneBusy] = useState(false);
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [cloneResult, setCloneResult] = useState<ApkSignResult | null>(null);

  // --- Sign & Zipalign State ---
  const [signMode, setSignMode] = useState<"builtin" | "custom">("builtin");
  const [signOutputPath, setSignOutputPath] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [certPem, setCertPem] = useState("");
  const [signBusy, setSignBusy] = useState(false);
  const [signResult, setSignResult] = useState<ApkSignResult | null>(null);

  // --- Merge Split APK (.xapk / .apks) State ---
  const [bundlePath, setBundlePath] = useState(() =>
    isSplitBundlePath(apkPath) ? apkPath ?? "" : "",
  );
  const [mergeOutputPath, setMergeOutputPath] = useState(() =>
    isSplitBundlePath(apkPath) && apkPath
      ? deriveSuffixedApkPath(apkPath, "merged")
      : targetPaneDir
        ? `${targetPaneDir.replace(/\/+$/, "")}/merged_app.apk`
        : "",
  );
  const [mergeAutoSign, setMergeAutoSign] = useState(true);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeResult, setMergeResult] = useState<ApkSignResult | null>(null);

  const applyInfoToCloneForm = useCallback((info: ApkInfo) => {
    setNewPackageName(info.package_name || "");
    setNewAppLabel(info.app_label || "");
    setNewVersionName(info.version_name || "");
    setNewVersionCode(
      info.version_code !== null ? String(info.version_code) : "",
    );
  }, []);

  useEffect(() => {
    if (apkPath) {
      setCloneOutputPath(deriveSuffixedApkPath(apkPath, "cloned"));
      setSignOutputPath(deriveSuffixedApkPath(apkPath, "signed"));
      if (isSplitBundlePath(apkPath)) {
        setBundlePath(apkPath);
        setMergeOutputPath(deriveSuffixedApkPath(apkPath, "merged"));
      }
    }
    setCloneResult(null);
    setSignResult(null);
  }, [apkPath]);

  useEffect(() => {
    if (apkInfo && apkPath && apkInfo.path === apkPath) {
      applyInfoToCloneForm(apkInfo);
    }
  }, [apkInfo, apkPath, applyInfoToCloneForm]);

  const handleLoadCurrentMetadata = useCallback(async () => {
    if (!apkPath) return;
    setLoadingMeta(true);
    try {
      const info = await inspect_apk(apkPath);
      applyInfoToCloneForm(info);
      onNotify("info", "Метаданные загружены из текущего APK");
    } catch (err) {
      onNotify("error", formatApiError(err));
    } finally {
      setLoadingMeta(false);
    }
  }, [apkPath, applyInfoToCloneForm, onNotify]);

  const handleCopy = useCallback(
    (value: string, label: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard
          .writeText(value)
          .then(() => onNotify("info", label))
          .catch(() => onNotify("error", "Не удалось скопировать"));
      }
    },
    [onNotify],
  );

  const handleCloneSubmit = async () => {
    if (!apkPath) {
      onNotify("error", "Сначала выберите APK-файл");
      return;
    }

    let parsedVersionCode: number | null = null;
    if (newVersionCode.trim()) {
      const num = Number(newVersionCode.trim());
      if (!Number.isInteger(num) || num < 0) {
        onNotify("error", "versionCode должен быть неотрицательным целым числом");
        return;
      }
      parsedVersionCode = num;
    }

    setCloneBusy(true);
    setCloneResult(null);
    try {
      const result = await edit_apk_metadata({
        apk_path: apkPath,
        output_path: cloneOutputPath.trim() || null,
        new_package_name: newPackageName.trim() || null,
        new_app_label: newAppLabel.trim() || null,
        new_version_name: newVersionName.trim() || null,
        new_version_code: parsedVersionCode,
        debuggable:
          debuggableChoice === "unchanged"
            ? null
            : debuggableChoice === "true",
        auto_sign: cloneAutoSign,
      });
      setCloneResult(result);
      onNotify("success", `APK успешно обновлён: ${result.output_path}`);
      onRefreshPanes();
      if (result.output_path === apkPath) {
        onApkMutated();
      }
    } catch (err) {
      onNotify("error", `Ошибка клонирования APK: ${formatApiError(err)}`);
    } finally {
      setCloneBusy(false);
    }
  };

  const handleSignSubmit = async () => {
    if (!apkPath) {
      onNotify("error", "Сначала выберите APK-файл");
      return;
    }
    if (signMode === "custom" && (!keyPem.trim() || !certPem.trim())) {
      onNotify(
        "error",
        "Вставьте оба PEM-блока: приватный ключ (Private Key) и сертификат (Certificate)",
      );
      return;
    }

    setSignBusy(true);
    setSignResult(null);
    try {
      const result = await sign_and_align_apk(
        apkPath,
        signOutputPath.trim() || null,
        signMode === "custom" ? keyPem.trim() : null,
        signMode === "custom" ? certPem.trim() : null,
      );
      setSignResult(result);
      onNotify("success", `APK выровнен и подписан: ${result.output_path}`);
      onRefreshPanes();
      if (result.output_path === apkPath) {
        onApkMutated();
      }
    } catch (err) {
      onNotify("error", `Ошибка подписи APK: ${formatApiError(err)}`);
    } finally {
      setSignBusy(false);
    }
  };

  const handleMergeSubmit = async () => {
    const src = bundlePath.trim();
    const out = mergeOutputPath.trim();
    if (!src) {
      onNotify("error", "Укажите путь к файлу .xapk или .apks");
      return;
    }
    if (!out) {
      onNotify("error", "Укажите путь для сохранения объединённого .apk");
      return;
    }

    setMergeBusy(true);
    setMergeResult(null);
    try {
      const result = await merge_split_apk(src, out, mergeAutoSign);
      setMergeResult(result);
      onNotify("success", `Split APK объединён: ${result.output_path}`);
      onRefreshPanes();
    } catch (err) {
      onNotify("error", `Ошибка объединения: ${formatApiError(err)}`);
    } finally {
      setMergeBusy(false);
    }
  };

  return (
    <div className="apks-tab-stack">
      {/* MD3 Segmented Control */}
      <div
        className="apks-segmented"
        role="tablist"
        aria-label="Инструменты клонирования и подписи"
      >
        <button
          type="button"
          role="tab"
          aria-selected={section === "clone"}
          className={`apks-seg-btn ${section === "clone" ? "is-active" : ""}`}
          onClick={() => setSection("clone")}
        >
          Клонирование и метаданные
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "sign"}
          className={`apks-seg-btn ${section === "sign" ? "is-active" : ""}`}
          onClick={() => setSection("sign")}
        >
          Zipalign и Подпись (v1 + v2)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "merge"}
          className={`apks-seg-btn ${section === "merge" ? "is-active" : ""}`}
          onClick={() => setSection("merge")}
        >
          Объединить .xapk / .apks
        </button>
      </div>

      {/* Section 1: Clone & Metadata */}
      {section === "clone" && (
        <section className="apks-card">
          <div className="apks-card-header">
            <div>
              <h4 className="apks-card-title">Клонирование и метаданные APK</h4>
              <p className="apks-card-desc">
                Измените имя пакета (для установки копии рядом с оригиналом),
                название приложения, версию и флаг отладки.
              </p>
            </div>
            {apkPath && (
              <button
                type="button"
                className="apks-btn-outlined apks-btn-xs"
                disabled={loadingMeta}
                onClick={() => void handleLoadCurrentMetadata()}
              >
                {loadingMeta ? "Загрузка..." : "Заполнить из APK"}
              </button>
            )}
          </div>

          {!apkPath ? (
            <div className="apks-muted-empty">
              Выберите APK-файл в верхней панели или во вкладке «Приложения».
            </div>
          ) : (
            <div className="apks-form-grid">
              <div className="apks-field">
                <label className="apks-label" htmlFor="apks-clone-pkg">
                  Имя пакета (package name)
                </label>
                <div className="apks-row-gap">
                  <input
                    id="apks-clone-pkg"
                    type="text"
                    className="apks-input mono"
                    value={newPackageName}
                    onChange={(e) => setNewPackageName(e.target.value)}
                    placeholder="com.example.app.clone"
                  />
                  <button
                    type="button"
                    className="apks-btn-tonal"
                    onClick={() =>
                      setNewPackageName((prev) =>
                        prev.endsWith(".clone")
                          ? prev
                          : `${prev || "com.app"}.clone`,
                      )
                    }
                    title="Добавить суффикс .clone для параллельной установки"
                  >
                    + .clone
                  </button>
                </div>
              </div>

              <div className="apks-field">
                <label className="apks-label" htmlFor="apks-clone-label">
                  Название приложения (app label)
                </label>
                <input
                  id="apks-clone-label"
                  type="text"
                  className="apks-input"
                  value={newAppLabel}
                  onChange={(e) => setNewAppLabel(e.target.value)}
                  placeholder="Моё приложение (Клон)"
                />
              </div>

              <div className="apks-two-col">
                <div className="apks-field">
                  <label className="apks-label" htmlFor="apks-clone-vname">
                    versionName
                  </label>
                  <input
                    id="apks-clone-vname"
                    type="text"
                    className="apks-input mono"
                    value={newVersionName}
                    onChange={(e) => setNewVersionName(e.target.value)}
                    placeholder="1.0.0"
                  />
                </div>
                <div className="apks-field">
                  <label className="apks-label" htmlFor="apks-clone-vcode">
                    versionCode
                  </label>
                  <input
                    id="apks-clone-vcode"
                    type="number"
                    min={0}
                    step={1}
                    className="apks-input mono"
                    value={newVersionCode}
                    onChange={(e) => setNewVersionCode(e.target.value)}
                    placeholder="100"
                  />
                </div>
              </div>

              <div className="apks-field">
                <span className="apks-label">Флаг android:debuggable</span>
                <div className="apks-chip-wrap">
                  {(
                    [
                      { id: "unchanged", label: "Не менять" },
                      { id: "true", label: "Включить (debuggable=true)" },
                      { id: "false", label: "Выключить (debuggable=false)" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`apks-chip ${
                        debuggableChoice === opt.id ? "is-selected" : ""
                      }`}
                      onClick={() => setDebuggableChoice(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="apks-field">
                <label className="apks-label" htmlFor="apks-clone-out">
                  Путь сохранения (оставьте пустым для перезаписи исходного APK)
                </label>
                <input
                  id="apks-clone-out"
                  type="text"
                  className="apks-input mono"
                  value={cloneOutputPath}
                  onChange={(e) => setCloneOutputPath(e.target.value)}
                  placeholder="/path/to/app_cloned.apk"
                />
              </div>

              <div className="apks-form-footer">
                <label className="apks-switch-row">
                  <input
                    type="checkbox"
                    checked={cloneAutoSign}
                    onChange={(e) => setCloneAutoSign(e.target.checked)}
                  />
                  <span className="apks-switch-track" aria-hidden="true">
                    <span className="apks-switch-thumb" />
                  </span>
                  <span>Автоподпись APK (v1 + v2) + Zipalign</span>
                </label>

                <button
                  type="button"
                  className="apks-btn-filled"
                  disabled={cloneBusy}
                  onClick={() => void handleCloneSubmit()}
                >
                  {cloneBusy ? "Сборка APK..." : "Применить изменения и собрать APK"}
                </button>
              </div>
            </div>
          )}

          {cloneResult && (
            <SignResultCard
              title="Клонированный APK готов"
              result={cloneResult}
              currentApkPath={apkPath}
              onOpenApk={onOpenApk}
              onCopy={handleCopy}
            />
          )}
        </section>
      )}

      {/* Section 2: Zipalign & APK Signing (v1 + v2) */}
      {section === "sign" && (
        <section className="apks-card">
          <div className="apks-card-header">
            <div>
              <h4 className="apks-card-title">Zipalign и Подпись APK (v1 + v2)</h4>
              <p className="apks-card-desc">
                Выравнивание ресурсов на 4 байта и подпись по схемам JAR (v1) и
                APK Signature Scheme v2 одним нажатием.
              </p>
            </div>
          </div>

          {!apkPath ? (
            <div className="apks-muted-empty">
              Выберите APK-файл в верхней панели или во вкладке «Приложения».
            </div>
          ) : (
            <div className="apks-form-grid">
              <div className="apks-field">
                <span className="apks-label">Ключ подписи</span>
                <div className="apks-chip-wrap">
                  <button
                    type="button"
                    className={`apks-chip ${
                      signMode === "builtin" ? "is-selected" : ""
                    }`}
                    onClick={() => setSignMode("builtin")}
                  >
                    Встроенный тестовый ключ RS Manager (1 нажатие)
                  </button>
                  <button
                    type="button"
                    className={`apks-chip ${
                      signMode === "custom" ? "is-selected" : ""
                    }`}
                    onClick={() => setSignMode("custom")}
                  >
                    Свой PEM-ключ и сертификат
                  </button>
                </div>
              </div>

              {signMode === "builtin" ? (
                <div className="apks-info-note">
                  Используется встроенный тестовый ключ RS Manager (RSA + SHA-256).
                  Подходит для моментальной установки модифицированных APK на
                  устройство без настройки keystore.
                </div>
              ) : (
                <div className="apks-two-col">
                  <div className="apks-field">
                    <label className="apks-label" htmlFor="apks-key-pem">
                      Приватный ключ (PEM)
                    </label>
                    <textarea
                      id="apks-key-pem"
                      className="apks-input apks-pem-area mono"
                      rows={6}
                      value={keyPem}
                      onChange={(e) => setKeyPem(e.target.value)}
                      placeholder={"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
                    />
                  </div>
                  <div className="apks-field">
                    <label className="apks-label" htmlFor="apks-cert-pem">
                      X.509 Сертификат (PEM)
                    </label>
                    <textarea
                      id="apks-cert-pem"
                      className="apks-input apks-pem-area mono"
                      rows={6}
                      value={certPem}
                      onChange={(e) => setCertPem(e.target.value)}
                      placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
                    />
                  </div>
                </div>
              )}

              <div className="apks-field">
                <label className="apks-label" htmlFor="apks-sign-out">
                  Итоговый APK (оставьте пустым для перезаписи / автоимени)
                </label>
                <input
                  id="apks-sign-out"
                  type="text"
                  className="apks-input mono"
                  value={signOutputPath}
                  onChange={(e) => setSignOutputPath(e.target.value)}
                  placeholder="/path/to/app_signed.apk"
                />
              </div>

              <div className="apks-form-footer">
                <span className="apks-muted-text mono">
                  Источник: {apkPath}
                </span>
                <button
                  type="button"
                  className="apks-btn-filled"
                  disabled={signBusy}
                  onClick={() => void handleSignSubmit()}
                >
                  {signBusy
                    ? "Выравнивание и подпись..."
                    : "Выполнить Zipalign и Подписать APK"}
                </button>
              </div>
            </div>
          )}

          {signResult && (
            <SignResultCard
              title="APK успешно подписан"
              result={signResult}
              currentApkPath={apkPath}
              onOpenApk={onOpenApk}
              onCopy={handleCopy}
            />
          )}
        </section>
      )}

      {/* Section 3: Merge Split APK (.xapk / .apks) */}
      {section === "merge" && (
        <section className="apks-card">
          <div className="apks-card-header">
            <div>
              <h4 className="apks-card-title">Объединить .xapk / .apks в единый APK</h4>
              <p className="apks-card-desc">
                Конвертирует многотомный Split APK пакет (.xapk, .apks, .apkm) в
                один автономный и подписанный установочный файл .apk.
              </p>
            </div>
          </div>

          <div className="apks-form-grid">
            <div className="apks-field">
              <label className="apks-label" htmlFor="apks-merge-src">
                Путь к пакету (.xapk / .apks)
              </label>
              <input
                id="apks-merge-src"
                type="text"
                className="apks-input mono"
                value={bundlePath}
                onChange={(e) => {
                  const next = e.target.value;
                  setBundlePath(next);
                  if (!mergeOutputPath.trim() && next.trim()) {
                    setMergeOutputPath(deriveSuffixedApkPath(next.trim(), "merged"));
                  }
                }}
                placeholder={`${targetPaneDir ? `${targetPaneDir.replace(/\/+$/, "")}/` : "/"}bundle.xapk`}
              />
            </div>

            <div className="apks-field">
              <label className="apks-label" htmlFor="apks-merge-out">
                Путь сохранения итогового .apk
              </label>
              <input
                id="apks-merge-out"
                type="text"
                className="apks-input mono"
                value={mergeOutputPath}
                onChange={(e) => setMergeOutputPath(e.target.value)}
                placeholder={`${targetPaneDir ? `${targetPaneDir.replace(/\/+$/, "")}/` : "/"}merged.apk`}
              />
            </div>

            <div className="apks-form-footer">
              <label className="apks-switch-row">
                <input
                  type="checkbox"
                  checked={mergeAutoSign}
                  onChange={(e) => setMergeAutoSign(e.target.checked)}
                />
                <span className="apks-switch-track" aria-hidden="true">
                  <span className="apks-switch-thumb" />
                </span>
                <span>Автоподпись объединённого APK</span>
              </label>

              <button
                type="button"
                className="apks-btn-filled"
                disabled={mergeBusy || !bundlePath.trim() || !mergeOutputPath.trim()}
                onClick={() => void handleMergeSubmit()}
              >
                {mergeBusy ? "Объединение..." : "Объединить в один .apk"}
              </button>
            </div>
          </div>

          {mergeResult && (
            <SignResultCard
              title="Split APK объединён"
              result={mergeResult}
              currentApkPath={apkPath}
              onOpenApk={onOpenApk}
              onCopy={handleCopy}
            />
          )}
        </section>
      )}
    </div>
  );
}
