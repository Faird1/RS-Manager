import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { get_entry_properties, set_permissions } from "../api";
import type { EntryProperties } from "../types";
import {
  formatApiError,
  formatBytes,
  formatDate,
  getFileCategory,
  pluralizeRu,
} from "../utils/format";
import { CloseIcon, CopyIcon, EntryIcon, RefreshIcon } from "./Icons";

export interface PropertiesModalProps {
  open: boolean;
  path: string | null;
  onClose: () => void;
  onChanged: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const PERM_ROWS: {
  label: string;
  read: number;
  write: number;
  exec: number;
}[] = [
  { label: "Владелец", read: 0o400, write: 0o200, exec: 0o100 },
  { label: "Группа", read: 0o040, write: 0o020, exec: 0o010 },
  { label: "Остальные", read: 0o004, write: 0o002, exec: 0o001 },
];

const SPECIAL_BITS: { label: string; bit: number; hint: string }[] = [
  { label: "SUID", bit: 0o4000, hint: "Set User ID (4000)" },
  { label: "SGID", bit: 0o2000, hint: "Set Group ID (2000)" },
  { label: "Sticky", bit: 0o1000, hint: "Sticky Bit (1000)" },
];

const OCTAL_PRESETS = ["0644", "0755", "0600", "0777"];

function parseOctalMode(raw: string): number | null {
  const cleaned = raw.trim().replace(/^0[oO]/, "");
  if (!/^[0-7]{3,4}$/.test(cleaned)) {
    return null;
  }
  const value = Number.parseInt(cleaned, 8);
  if (Number.isNaN(value) || value < 0 || value > 0o7777) {
    return null;
  }
  return value;
}

function formatOctalMode(bits: number): string {
  return (bits & 0o7777).toString(8).padStart(4, "0");
}

function formatSymbolicMode(bits: number): string {
  const b = bits & 0o7777;
  const ur = b & 0o400 ? "r" : "-";
  const uw = b & 0o200 ? "w" : "-";
  const ux =
    b & 0o4000 ? (b & 0o100 ? "s" : "S") : b & 0o100 ? "x" : "-";

  const gr = b & 0o040 ? "r" : "-";
  const gw = b & 0o020 ? "w" : "-";
  const gx =
    b & 0o2000 ? (b & 0o010 ? "s" : "S") : b & 0o010 ? "x" : "-";

  const or = b & 0o004 ? "r" : "-";
  const ow = b & 0o002 ? "w" : "-";
  const ox =
    b & 0o1000 ? (b & 0o001 ? "t" : "T") : b & 0o001 ? "x" : "-";

  return `${ur}${uw}${ux}${gr}${gw}${gx}${or}${ow}${ox}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function PropertiesModal({
  open,
  path,
  onClose,
  onChanged,
  onNotify,
}: PropertiesModalProps) {
  const [data, setData] = useState<EntryProperties | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Visual chmod state
  const [modeBits, setModeBits] = useState<number>(0o644);
  const [octalInput, setOctalInput] = useState<string>("0644");
  const [recursive, setRecursive] = useState(false);
  const [savingPerms, setSavingPerms] = useState(false);

  // Checksums state
  const [computingHashes, setComputingHashes] = useState(false);
  const [verifyInput, setVerifyInput] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const reqSeqRef = useRef(0);

  const loadProperties = useCallback(
    async (targetPath: string, withHashes: boolean) => {
      const seq = ++reqSeqRef.current;
      if (withHashes) {
        setComputingHashes(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const res = await get_entry_properties(targetPath, withHashes);
        if (reqSeqRef.current !== seq) return;
        setData(res);
        const rawOctal = (res.mode_octal || "").trim().replace(/^0[oO]/, "");
        const parsed = parseOctalMode(
          rawOctal.length > 4 ? rawOctal.slice(-4) : rawOctal,
        );
        if (parsed !== null) {
          setModeBits(parsed);
          setOctalInput(formatOctalMode(parsed));
        } else {
          setOctalInput(res.mode_octal || "0644");
        }
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        const msg = formatApiError(err);
        if (withHashes) {
          onNotify("error", msg);
        } else {
          setError(msg);
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
          setComputingHashes(false);
        }
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (!open || !path) return;
    setData(null);
    setError(null);
    setRecursive(false);
    setVerifyInput("");
    setCopiedKey(null);
    void loadProperties(path, false);
  }, [open, path, loadProperties]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingPerms) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, savingPerms, onClose]);

  const parsedOctal = useMemo(() => parseOctalMode(octalInput), [octalInput]);
  const octalValid = parsedOctal !== null;

  const checksumRows = useMemo(() => {
    if (!data?.checksums) return [];
    return [
      { key: "crc32", label: "CRC32", value: data.checksums.crc32 },
      { key: "md5", label: "MD5", value: data.checksums.md5 },
      { key: "sha1", label: "SHA-1", value: data.checksums.sha1 },
      { key: "sha256", label: "SHA-256", value: data.checksums.sha256 },
    ];
  }, [data?.checksums]);

  const verificationResult = useMemo(() => {
    const normalized = verifyInput.trim().toLowerCase().replace(/\s+/g, "");
    if (!normalized || !data?.checksums) {
      return null;
    }
    const matched = checksumRows.find(
      (row) => row.value.trim().toLowerCase() === normalized,
    );
    if (matched) {
      return { matched: true as const, algorithm: matched.label };
    }
    return { matched: false as const, algorithm: null };
  }, [verifyInput, data?.checksums, checksumRows]);

  if (!open || !path) return null;

  const toggleBit = (bit: number) => {
    const next = (modeBits ^ bit) & 0o7777;
    setModeBits(next);
    setOctalInput(formatOctalMode(next));
  };

  const handleOctalChange = (raw: string) => {
    setOctalInput(raw);
    const parsed = parseOctalMode(raw);
    if (parsed !== null) {
      setModeBits(parsed);
    }
  };

  const applyPreset = (preset: string) => {
    const parsed = parseOctalMode(preset);
    if (parsed !== null) {
      setModeBits(parsed);
      setOctalInput(formatOctalMode(parsed));
    }
  };

  const handleApplyPermissions = async () => {
    if (!path || parsedOctal === null || savingPerms) return;
    const normalized = formatOctalMode(parsedOctal);
    const applyRecursive = Boolean(data?.entry.is_dir && recursive);

    setSavingPerms(true);
    try {
      await set_permissions(path, normalized, applyRecursive);
      onNotify(
        "success",
        `Права обновлены: ${normalized}${applyRecursive ? " (рекурсивно)" : ""}`,
      );
      onChanged();
      await loadProperties(path, Boolean(data?.checksums));
    } catch (err) {
      onNotify("error", formatApiError(err));
    } finally {
      setSavingPerms(false);
    }
  };

  const handleCopy = async (key: string, label: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      onNotify("info", `${label} скопирован в буфер обмена`);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } else {
      onNotify("error", "Не удалось скопировать в буфер обмена");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Свойства и права доступа"
      style={styles.backdrop}
      onClick={() => {
        if (!savingPerms) onClose();
      }}
    >
      <div style={styles.dialog} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={styles.header}>
          <div style={styles.titleRow}>
            {data ? (
              <EntryIcon
                category={getFileCategory(data.entry)}
                isSymlink={data.entry.is_symlink}
                size={24}
              />
            ) : (
              <span style={styles.placeholderIcon}>ℹ</span>
            )}
            <div style={styles.titleBlock}>
              <h2 style={styles.title}>
                {data ? data.entry.name : "Свойства"}
              </h2>
              <span style={styles.subtitle}>
                {data
                  ? data.entry.is_symlink
                    ? "Символическая ссылка"
                    : data.entry.is_dir
                      ? "Папка"
                      : "Файл"
                  : "Загрузка метаданных…"}
              </span>
            </div>
          </div>

          <div style={styles.headerActions}>
            <button
              type="button"
              aria-label="Обновить свойства"
              disabled={loading || computingHashes || savingPerms}
              onClick={() => void loadProperties(path, Boolean(data?.checksums))}
              style={styles.iconBtn}
            >
              <RefreshIcon size={16} className={loading ? "spin" : undefined} />
            </button>
            <button
              type="button"
              aria-label="Закрыть"
              disabled={savingPerms}
              onClick={onClose}
              style={styles.iconBtn}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={styles.body}>
          {loading && !data ? (
            <div style={styles.centerBox}>Загрузка свойств объекта…</div>
          ) : error && !data ? (
            <div role="alert" style={styles.errorBanner}>
              <div>{error}</div>
              <button
                type="button"
                onClick={() => void loadProperties(path, false)}
                style={styles.retryBtn}
              >
                Повторить
              </button>
            </div>
          ) : data ? (
            <>
              {/* Metadata Card */}
              <section style={styles.card}>
                <h3 style={styles.sectionTitle}>Основные сведения</h3>

                <div style={styles.pathBox}>
                  <span className="mono" style={styles.pathText}>
                    {data.entry.path}
                  </span>
                  <button
                    type="button"
                    title="Копировать путь"
                    onClick={() => void handleCopy("path", "Путь", data.entry.path)}
                    style={styles.smallIconBtn}
                  >
                    <CopyIcon size={14} />
                  </button>
                </div>

                {data.target_path && (
                  <div style={styles.symlinkRow}>
                    <span style={styles.metaLabel}>Цель ссылки</span>
                    <span className="mono" style={styles.symlinkTarget}>
                      → {data.target_path}
                    </span>
                  </div>
                )}

                <div style={styles.metaGrid}>
                  <div style={styles.metaTile}>
                    <span style={styles.metaLabel}>Общий размер</span>
                    <strong className="mono" style={styles.metaValue}>
                      {formatBytes(data.total_size)}
                    </strong>
                    <span className="mono" style={styles.metaSub}>
                      {data.total_size.toLocaleString("ru-RU")} Б
                    </span>
                  </div>

                  <div style={styles.metaTile}>
                    <span style={styles.metaLabel}>Содержимое</span>
                    <strong style={styles.metaValue}>
                      {pluralizeRu(data.total_files, "файл", "файла", "файлов")}
                    </strong>
                    <span style={styles.metaSub}>
                      {pluralizeRu(data.total_dirs, "папка", "папки", "папок")}
                    </span>
                  </div>

                  <div style={styles.metaTile}>
                    <span style={styles.metaLabel}>Изменён</span>
                    <strong className="mono" style={styles.metaValue}>
                      {formatDate(data.entry.modified_unix)}
                    </strong>
                    <span style={styles.metaSub}>
                      {data.entry.readonly ? "Только чтение" : "Доступна запись"}
                    </span>
                  </div>

                  <div style={styles.metaTile}>
                    <span style={styles.metaLabel}>Владелец / Права</span>
                    <strong className="mono" style={styles.metaValue}>
                      UID {data.uid ?? "—"} : GID {data.gid ?? "—"}
                    </strong>
                    <span className="mono" style={styles.metaSub}>
                      {data.entry.permissions} ({data.mode_octal})
                    </span>
                  </div>
                </div>
              </section>

              {/* Visual chmod Matrix */}
              <section style={styles.card}>
                <div style={styles.sectionHeaderRow}>
                  <h3 style={styles.sectionTitle}>Права доступа (chmod)</h3>
                  <span className="mono" style={styles.symbolicBadge}>
                    {formatSymbolicMode(modeBits)}
                  </span>
                </div>

                {/* 3x3 Matrix */}
                <div style={styles.matrixWrap}>
                  <table style={styles.matrixTable}>
                    <thead>
                      <tr>
                        <th style={styles.matrixThLeft}>Категория</th>
                        <th style={styles.matrixTh}>Чтение (4)</th>
                        <th style={styles.matrixTh}>Запись (2)</th>
                        <th style={styles.matrixTh}>Выполнение (1)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {PERM_ROWS.map((row) => (
                        <tr key={row.label} style={styles.matrixTr}>
                          <td style={styles.matrixRowLabel}>{row.label}</td>
                          {[row.read, row.write, row.exec].map((bit) => {
                            const checked = Boolean(modeBits & bit);
                            return (
                              <td key={bit} style={styles.matrixCell}>
                                <label style={styles.checkLabel}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={savingPerms}
                                    onChange={() => toggleBit(bit)}
                                    style={styles.checkbox}
                                  />
                                </label>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Special Bits: SUID / SGID / Sticky */}
                <div style={styles.specialBitsRow}>
                  {SPECIAL_BITS.map((sp) => {
                    const checked = Boolean(modeBits & sp.bit);
                    return (
                      <label
                        key={sp.label}
                        title={sp.hint}
                        style={{
                          ...styles.specialChip,
                          ...(checked ? styles.specialChipActive : {}),
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={savingPerms}
                          onChange={() => toggleBit(sp.bit)}
                          style={styles.checkboxSmall}
                        />
                        <span className="mono">{sp.label}</span>
                      </label>
                    );
                  })}
                </div>

                {/* Octal input + Presets + Recursive + Apply */}
                <div style={styles.chmodControlsRow}>
                  <div style={styles.octalFieldWrap}>
                    <label htmlFor="chmod-octal-input" style={styles.metaLabel}>
                      Восьмеричный код
                    </label>
                    <input
                      id="chmod-octal-input"
                      type="text"
                      className="mono"
                      maxLength={4}
                      value={octalInput}
                      disabled={savingPerms}
                      onChange={(e) => handleOctalChange(e.target.value)}
                      placeholder="0755"
                      style={{
                        ...styles.octalInput,
                        borderColor: octalValid
                          ? "var(--md-sys-color-outline-variant)"
                          : "var(--md-sys-color-error)",
                      }}
                    />
                  </div>

                  <div style={styles.presetsWrap}>
                    <span style={styles.metaLabel}>Шаблоны</span>
                    <div style={styles.presetChips}>
                      {OCTAL_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={savingPerms}
                          onClick={() => applyPreset(preset)}
                          style={{
                            ...styles.presetChip,
                            ...(formatOctalMode(modeBits) === preset
                              ? styles.presetChipActive
                              : {}),
                          }}
                          className="mono"
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {!octalValid && (
                  <p role="alert" style={styles.inlineError}>
                    Введите 3 или 4 восьмеричные цифры (0–7), например 0755.
                  </p>
                )}

                <div style={styles.chmodActionBar}>
                  <label
                    style={{
                      ...styles.recursiveLabel,
                      opacity: data.entry.is_dir ? 1 : 0.55,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={data.entry.is_dir ? recursive : false}
                      disabled={!data.entry.is_dir || savingPerms}
                      onChange={(e) => setRecursive(e.target.checked)}
                      style={styles.checkboxSmall}
                    />
                    <span>
                      Рекурсивно{!data.entry.is_dir ? " (только для папок)" : ""}
                    </span>
                  </label>

                  <button
                    type="button"
                    disabled={!octalValid || savingPerms}
                    onClick={() => void handleApplyPermissions()}
                    style={{
                      ...styles.tonalBtn,
                      opacity: !octalValid || savingPerms ? 0.45 : 1,
                      cursor: !octalValid || savingPerms ? "not-allowed" : "pointer",
                    }}
                  >
                    {savingPerms ? "Применение…" : "Применить права"}
                  </button>
                </div>
              </section>

              {/* Checksums Section */}
              <section style={styles.card}>
                <div style={styles.sectionHeaderRow}>
                  <h3 style={styles.sectionTitle}>Контрольные суммы</h3>
                  {!data.entry.is_dir && (
                    <button
                      type="button"
                      disabled={computingHashes}
                      onClick={() => void loadProperties(path, true)}
                      style={{
                        ...styles.filledSmBtn,
                        opacity: computingHashes ? 0.6 : 1,
                      }}
                    >
                      {computingHashes
                        ? "Вычисление…"
                        : data.checksums
                          ? "Пересчитать хеши"
                          : "Вычислить хеши (CRC32 / MD5 / SHA-1 / SHA-256)"}
                    </button>
                  )}
                </div>

                {data.entry.is_dir ? (
                  <p style={styles.mutedNote}>
                    Контрольные суммы вычисляются только для отдельных файлов.
                  </p>
                ) : (
                  <>
                    {data.checksums ? (
                      <div style={styles.hashList}>
                        {checksumRows.map((row) => {
                          const isMatch =
                            verificationResult?.matched &&
                            verificationResult.algorithm === row.label;
                          return (
                            <div
                              key={row.key}
                              style={{
                                ...styles.hashRow,
                                ...(isMatch ? styles.hashRowMatched : {}),
                              }}
                            >
                              <span className="mono" style={styles.hashAlgo}>
                                {row.label}
                              </span>
                              <span className="mono" style={styles.hashVal}>
                                {row.value}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopy(row.key, row.label, row.value)
                                }
                                style={styles.copyHashBtn}
                              >
                                <CopyIcon size={13} />
                                <span>
                                  {copiedKey === row.key ? "Скопировано" : "Копир."}
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p style={styles.mutedNote}>
                        Нажмите кнопку выше, чтобы рассчитать CRC32, MD5, SHA-1 и
                        SHA-256 для файла ({formatBytes(data.entry.size)}).
                      </p>
                    )}

                    {/* Verify Hash Input */}
                    <div style={styles.verifyBox}>
                      <div style={styles.verifyHeader}>
                        <label htmlFor="verify-hash-input" style={styles.metaLabel}>
                          Сверить с хешем
                        </label>
                        {verificationResult && (
                          <span
                            role="status"
                            style={
                              verificationResult.matched
                                ? styles.matchBadge
                                : styles.mismatchBadge
                            }
                          >
                            {verificationResult.matched
                              ? `✓ Совпадает (${verificationResult.algorithm})`
                              : "✕ Не совпадает"}
                          </span>
                        )}
                      </div>
                      <input
                        id="verify-hash-input"
                        type="text"
                        className="mono"
                        value={verifyInput}
                        onChange={(e) => setVerifyInput(e.target.value)}
                        placeholder="Вставьте ожидаемый CRC32, MD5, SHA-1 или SHA-256…"
                        style={styles.verifyInput}
                      />
                      {verifyInput.trim() && !data.checksums && (
                        <span style={styles.mutedNote}>
                          Для автоматической сверки сначала вычислите хеши файла.
                        </span>
                      )}
                    </div>
                  </>
                )}
              </section>
            </>
          ) : null}
        </div>

        {/* Footer */}
        <div style={styles.footer}>
          <button
            type="button"
            disabled={savingPerms}
            onClick={onClose}
            style={styles.outlinedBtn}
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 70,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "14px",
    background: "color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent)",
    backdropFilter: "blur(6px)",
  },
  dialog: {
    width: "100%",
    maxWidth: "720px",
    maxHeight: "90dvh",
    display: "flex",
    flexDirection: "column",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    borderRadius: "var(--md-sys-shape-corner-xl)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    boxShadow: "var(--md-sys-elevation-3)",
    overflow: "hidden",
  },
  header: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "16px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  titleRow: {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    minWidth: 0,
    flex: "1 1 0",
  },
  placeholderIcon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "32px",
    height: "32px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontWeight: 700,
  },
  titleBlock: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: "16px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  subtitle: {
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  headerActions: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexShrink: 0,
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "36px",
    height: "36px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    cursor: "pointer",
  },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    padding: "16px 20px",
    display: "flex",
    flexDirection: "column",
    gap: "14px",
  },
  centerBox: {
    padding: "40px 16px",
    textAlign: "center",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "13.5px",
  },
  errorBanner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "12px 14px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    fontSize: "13px",
  },
  retryBtn: {
    padding: "6px 14px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-on-error-container)",
    background: "transparent",
    color: "var(--md-sys-color-on-error-container)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    padding: "14px 16px",
    borderRadius: "var(--md-sys-shape-corner-lg)",
    background: "var(--md-sys-color-surface-container)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  sectionHeaderRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  sectionTitle: {
    margin: 0,
    fontSize: "14px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
  },
  pathBox: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    padding: "8px 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    background: "var(--md-sys-color-surface-container-lowest)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  pathText: {
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface)",
    wordBreak: "break-all",
  },
  smallIconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "28px",
    height: "28px",
    borderRadius: "var(--md-sys-shape-corner-xs)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface-variant)",
    cursor: "pointer",
    flexShrink: 0,
  },
  symlinkRow: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    padding: "8px 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    background: "var(--md-sys-color-tertiary-container)",
    color: "var(--md-sys-color-on-tertiary-container)",
  },
  symlinkTarget: {
    fontSize: "12px",
    wordBreak: "break-all",
  },
  metaGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
    gap: "8px",
  },
  metaTile: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    padding: "10px 12px",
    borderRadius: "var(--md-sys-shape-corner-md)",
    background: "var(--md-sys-color-surface-container-low)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  metaLabel: {
    fontSize: "11px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface-variant)",
  },
  metaValue: {
    fontSize: "13px",
    color: "var(--md-sys-color-on-surface)",
  },
  metaSub: {
    fontSize: "11px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  symbolicBadge: {
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "12px",
    fontWeight: 700,
  },
  matrixWrap: {
    overflowX: "auto",
    borderRadius: "var(--md-sys-shape-corner-md)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
  },
  matrixTable: {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "12.5px",
  },
  matrixThLeft: {
    padding: "8px 12px",
    textAlign: "left",
    fontSize: "11.5px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface-variant)",
    background: "var(--md-sys-color-surface-container-low)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  matrixTh: {
    padding: "8px 10px",
    textAlign: "center",
    fontSize: "11.5px",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface-variant)",
    background: "var(--md-sys-color-surface-container-low)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  matrixTr: {
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
  matrixRowLabel: {
    padding: "8px 12px",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface)",
  },
  matrixCell: {
    padding: "6px 10px",
    textAlign: "center",
  },
  checkLabel: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "32px",
    height: "32px",
    cursor: "pointer",
  },
  checkbox: {
    width: "17px",
    height: "17px",
    accentColor: "var(--md-sys-color-primary)",
    cursor: "pointer",
  },
  checkboxSmall: {
    width: "15px",
    height: "15px",
    accentColor: "var(--md-sys-color-primary)",
    cursor: "pointer",
  },
  specialBitsRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  },
  specialChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    padding: "5px 12px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  specialChipActive: {
    background: "var(--md-sys-color-tertiary-container)",
    borderColor: "var(--md-sys-color-tertiary)",
    color: "var(--md-sys-color-on-tertiary-container)",
  },
  chmodControlsRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: "12px",
  },
  octalFieldWrap: {
    display: "flex",
    flexDirection: "column",
    gap: "5px",
  },
  octalInput: {
    width: "112px",
    height: "38px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "14px",
    fontWeight: 700,
    letterSpacing: "0.08em",
    outline: "none",
  },
  presetsWrap: {
    display: "flex",
    flexDirection: "column",
    gap: "5px",
  },
  presetChips: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
  },
  presetChip: {
    height: "34px",
    padding: "0 11px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  presetChipActive: {
    background: "var(--md-sys-color-secondary-container)",
    borderColor: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
  inlineError: {
    margin: 0,
    fontSize: "12px",
    color: "var(--md-sys-color-error)",
  },
  chmodActionBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "10px",
    paddingTop: "4px",
  },
  recursiveLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: "7px",
    fontSize: "13px",
    color: "var(--md-sys-color-on-surface)",
    cursor: "pointer",
  },
  tonalBtn: {
    height: "38px",
    padding: "0 18px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-primary)",
    fontSize: "13px",
    fontWeight: 700,
    cursor: "pointer",
  },
  filledSmBtn: {
    minHeight: "34px",
    padding: "6px 14px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "none",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
    fontSize: "12px",
    fontWeight: 700,
    cursor: "pointer",
  },
  mutedNote: {
    margin: 0,
    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
  hashList: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  hashRow: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    padding: "8px 10px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    background: "var(--md-sys-color-surface-container-lowest)",
    border: "1px solid var(--md-sys-color-outline-variant)",
  },
  hashRowMatched: {
    borderColor: "#2ea043",
    background: "color-mix(in srgb, #2ea043 14%, var(--md-sys-color-surface-container-lowest))",
  },
  hashAlgo: {
    width: "64px",
    flexShrink: 0,
    fontSize: "11.5px",
    fontWeight: 700,
    color: "var(--md-sys-color-primary)",
  },
  hashVal: {
    flex: "1 1 0",
    minWidth: 0,
    fontSize: "11.5px",
    color: "var(--md-sys-color-on-surface)",
    wordBreak: "break-all",
  },
  copyHashBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    height: "28px",
    padding: "0 9px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "11px",
    fontWeight: 600,
    cursor: "pointer",
    flexShrink: 0,
  },
  verifyBox: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    paddingTop: "4px",
  },
  verifyHeader: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  verifyInput: {
    width: "100%",
    height: "38px",
    padding: "0 12px",
    borderRadius: "var(--md-sys-shape-corner-sm)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-lowest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "12.5px",
    outline: "none",
  },
  matchBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "color-mix(in srgb, #2ea043 20%, var(--md-sys-color-surface-container))",
    border: "1px solid #2ea043",
    color: "#3fb950",
    fontSize: "11.5px",
    fontWeight: 700,
  },
  mismatchBadge: {
    display: "inline-flex",
    alignItems: "center",
    padding: "3px 10px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    background: "var(--md-sys-color-error-container)",
    border: "1px solid var(--md-sys-color-error)",
    color: "var(--md-sys-color-on-error-container)",
    fontSize: "11.5px",
    fontWeight: 700,
  },
  footer: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "10px",
    padding: "14px 20px",
    background: "var(--md-sys-color-surface-container)",
    borderTop: "1px solid var(--md-sys-color-outline-variant)",
  },
  outlinedBtn: {
    height: "40px",
    padding: "0 20px",
    borderRadius: "var(--md-sys-shape-corner-full)",
    border: "1px solid var(--md-sys-color-outline)",
    background: "transparent",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
};

export default PropertiesModal;
