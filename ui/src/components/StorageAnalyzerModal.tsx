import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Binary,
  CheckCircle2,
  ChevronRight,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileText,
  Folder,
  FolderOpen,
  FolderX,
  HardDrive,
  Image as ImageIcon,
  Package,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { callCommand } from "../api";
import {
  formatApiError,
  formatBytes,
  getPathBasename,
  pluralizeRu,
} from "../utils/format";

import "./StorageAnalyzerModal.css";
export interface StorageEntryStat {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  file_count: number;
  percent: number;
}

export interface StorageAnalysisResult {
  root_path: string;
  total_size: number;
  total_files: number;
  total_dirs: number;
  empty_dirs: string[];
  children: StorageEntryStat[];
  largest_files: StorageEntryStat[];
}

export interface StorageAnalyzerModalProps {
  open: boolean;
  rootPath: string;
  onClose: () => void;
  onNavigateToPath: (path: string) => void;
  onChanged: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type AnalyzerTab = "children" | "largest" | "empty";




function resolveParentDir(entryPath: string): string {
  if (!entryPath || entryPath === "/") return "/";
  const trimmed = entryPath.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function getRelativeDisplayPath(fullPath: string, basePath: string): string {
  const cleanBase = basePath.replace(/\/+$/, "");
  if (cleanBase && fullPath.startsWith(`${cleanBase}/`)) {
    return fullPath.slice(cleanBase.length + 1);
  }
  return fullPath;
}

function getEntryIconKind(
  name: string,
  isDir: boolean,
): "folder" | "apk" | "archive" | "code" | "media" | "binary" | "config" | "text" | "file" {
  if (isDir) return "folder";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext === "apk" || ext === "aab" || ext === "xapk" || ext === "apks") return "apk";
  if (["zip", "tar", "gz", "7z", "rar", "xz", "bz2", "jar"].includes(ext)) return "archive";
  if (["rs", "ts", "tsx", "js", "jsx", "py", "java", "kt", "c", "cpp", "go", "sh", "html", "css", "smali"].includes(ext)) return "code";
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "mp4", "mkv", "mp3", "ogg", "wav", "flac"].includes(ext)) return "media";
  if (["so", "dex", "bin", "o", "wasm", "db", "sqlite", "pdf", "exe", "dll"].includes(ext)) return "binary";
  if (["json", "xml", "toml", "yaml", "yml", "ini", "conf", "properties", "gradle"].includes(ext)) return "config";
  if (["txt", "md", "log", "csv"].includes(ext)) return "text";
  return "file";
}

function renderEntryIcon(name: string, isDir: boolean) {
  const kind = getEntryIconKind(name, isDir);
  switch (kind) {
    case "folder":
      return (
        <span className="stga-entry-icon stga-entry-icon--folder" aria-hidden="true">
          <Folder size={17} strokeWidth={2} />
        </span>
      );
    case "apk":
      return (
        <span className="stga-entry-icon stga-entry-icon--apk" aria-hidden="true">
          <Package size={17} strokeWidth={2} />
        </span>
      );
    case "archive":
      return (
        <span className="stga-entry-icon stga-entry-icon--archive" aria-hidden="true">
          <FileArchive size={17} strokeWidth={2} />
        </span>
      );
    case "code":
      return (
        <span className="stga-entry-icon stga-entry-icon--code" aria-hidden="true">
          <FileCode2 size={17} strokeWidth={2} />
        </span>
      );
    case "media":
      return (
        <span className="stga-entry-icon stga-entry-icon--media" aria-hidden="true">
          <ImageIcon size={17} strokeWidth={2} />
        </span>
      );
    case "binary":
      return (
        <span className="stga-entry-icon stga-entry-icon--binary" aria-hidden="true">
          <Binary size={17} strokeWidth={2} />
        </span>
      );
    case "config":
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <FileCog size={17} strokeWidth={2} />
        </span>
      );
    case "text":
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <FileText size={17} strokeWidth={2} />
        </span>
      );
    default:
      return (
        <span className="stga-entry-icon" aria-hidden="true">
          <File size={17} strokeWidth={2} />
        </span>
      );
  }
}

function clampBarPercent(percent: number, size: number): number {
  if (!Number.isFinite(percent) || size <= 0) return 0;
  return Math.max(1.5, Math.min(100, percent));
}

export function StorageAnalyzerModal({
  open,
  rootPath,
  onClose,
  onNavigateToPath,
  onChanged,
  onNotify,
}: StorageAnalyzerModalProps) {
  const [activeTab, setActiveTab] = useState<AnalyzerTab>("children");
  const [history, setHistory] = useState<string[]>([rootPath || "/"]);
  const [result, setResult] = useState<StorageAnalysisResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const currentPath = history[history.length - 1] || rootPath || "/";


  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const runAnalysis = useCallback(
    async (targetPath: string) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const data = await callCommand<StorageAnalysisResult>("analyze_storage", {
          path: targetPath,
          top_n: 30,
        });
        if (seq !== requestSeqRef.current) return;
        setResult(data);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        const msg = formatApiError(err);
        setErrorMsg(msg);
        onNotify("error", `Ошибка анализа: ${msg}`);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [onNotify],
  );

  // Reset navigation stack when opened or rootPath changes
  useEffect(() => {
    if (!open) return;
    const initialPath = rootPath || "/";
    setHistory([initialPath]);
    setActiveTab("children");
    setResult(null);
    void runAnalysis(initialPath);
  }, [open, rootPath, runAnalysis]);

  const handleDrillDown = useCallback(
    (dirPath: string) => {
      if (dirPath === currentPath) return;
      setHistory((prev) => [...prev, dirPath]);
      setActiveTab("children");
      void runAnalysis(dirPath);
    },
    [currentPath, runAnalysis],
  );

  const handleJumpHistory = useCallback(
    (index: number) => {
      const target = history[index];
      if (!target || index === history.length - 1) return;
      setHistory((prev) => prev.slice(0, index + 1));
      void runAnalysis(target);
    },
    [history, runAnalysis],
  );

  const handleStepBack = useCallback(() => {
    if (history.length <= 1) return;
    const nextHistory = history.slice(0, -1);
    const target = nextHistory[nextHistory.length - 1];
    setHistory(nextHistory);
    void runAnalysis(target);
  }, [history, runAnalysis]);

  const handleOpenInPane = useCallback(
    (targetPath: string) => {
      onNavigateToPath(targetPath);
      onClose();
    },
    [onNavigateToPath, onClose],
  );

  const handleCleanEmptyDirs = useCallback(async () => {
    if (cleaning) return;
    setCleaning(true);
    try {
      const removed = await callCommand<string[]>("clean_empty_dirs", {
        path: currentPath,
        dry_run: false,
      });
      const count = Array.isArray(removed) ? removed.length : 0;
      if (count > 0) {
        onNotify(
          "success",
          `Удалено ${pluralizeRu(count, "пустая папка", "пустые папки", "пустых папок")}`,
        );
        onChanged();
      } else {
        onNotify("info", "Пустые папки не обнаружены");
      }
      await runAnalysis(currentPath);
    } catch (err) {
      onNotify("error", `Не удалось очистить пустые папки: ${formatApiError(err)}`);
    } finally {
      setCleaning(false);
    }
  }, [cleaning, currentPath, onChanged, onNotify, runAnalysis]);

  const sortedChildren = useMemo(() => {
    if (!result?.children) return [];
    return [...result.children].sort((a, b) => b.size - a.size);
  }, [result]);

  const sortedLargest = useMemo(() => {
    if (!result?.largest_files) return [];
    return [...result.largest_files].sort((a, b) => b.size - a.size);
  }, [result]);

  const emptyDirs = result?.empty_dirs ?? [];

  if (!open) return null;

  return (
    <div
      className="stga-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="stga-dialog"
        data-testid="storage-analyzer-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-stga-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="stga-topbar">
          <div className="stga-topbar-left">
            {history.length > 1 ? (
              <button
                type="button"
                className="stga-icon-btn"
                onClick={handleStepBack}
                aria-label="Назад к родительской папке"
                title="Назад"
              >
                <ArrowLeft size={19} strokeWidth={2} />
              </button>
            ) : (
              <span className="stga-title-badge" aria-hidden="true">
                <HardDrive size={18} strokeWidth={2} />
              </span>
            )}
            <div className="stga-title-block">
              <h2 id="rs-stga-dialog-title" className="stga-title">
                Анализ хранилища
              </h2>
              <span className="stga-subtitle" title={currentPath}>
                {currentPath}
              </span>
            </div>
          </div>

          <div className="stga-topbar-actions">
            <button
              type="button"
              className="stga-icon-btn"
              onClick={() => handleOpenInPane(currentPath)}
              aria-label="Открыть эту папку в панели"
              title="Открыть папку в панели"
            >
              <FolderOpen size={18} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="stga-icon-btn"
              onClick={() => void runAnalysis(currentPath)}
              disabled={loading}
              aria-label="Обновить анализ"
              title="Обновить"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "stga-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="stga-icon-btn"
              onClick={onClose}
              aria-label="Закрыть анализ хранилища"
              title="Закрыть"
            >
              <X size={19} strokeWidth={2} />
            </button>
          </div>
        </header>

        {loading && (
          <div className="stga-progress-track" role="progressbar" aria-label="Сканирование">
            <div className="stga-progress-bar" />
          </div>
        )}

        {history.length > 1 && (
          <nav className="stga-path-bar" aria-label="История переходов">
            {history.map((crumbPath, idx) => {
              const isCurrent = idx === history.length - 1;
              return (
                <button
                  key={`${crumbPath}-${idx}`}
                  type="button"
                  className={`stga-crumb-btn ${isCurrent ? "is-current" : ""}`}
                  onClick={() => handleJumpHistory(idx)}
                  title={crumbPath}
                >
                  <span>{idx === 0 ? `Корень (${getPathBasename(crumbPath)})` : getPathBasename(crumbPath)}</span>
                  {!isCurrent && <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />}
                </button>
              );
            })}
          </nav>
        )}

        <div className="stga-body">
          {/* Summary Card */}
          <section className="stga-summary-card" aria-label="Сводка по хранилищу">
            <div className="stga-summary-top">
              <span className="stga-summary-total-label">Занятый объём в каталоге</span>
              <span className="stga-summary-total-value">
                {result ? formatBytes(result.total_size) : loading ? "…" : "0 Б"}
              </span>
            </div>

            <div className="stga-stat-grid">
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Объектов в корне</span>
                <span className="stga-stat-value">
                  {result ? sortedChildren.length.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Файлов</span>
                <span className="stga-stat-value">
                  {result ? result.total_files.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div className="stga-stat-tile">
                <span className="stga-stat-label">Папок</span>
                <span className="stga-stat-value">
                  {result ? result.total_dirs.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
              <div
                className={`stga-stat-tile ${
                  emptyDirs.length > 0 ? "stga-stat-tile--highlight" : ""
                }`}
              >
                <span className="stga-stat-label">Пустых папок</span>
                <span className="stga-stat-value">
                  {result ? emptyDirs.length.toLocaleString("ru-RU") : "—"}
                </span>
              </div>
            </div>
          </section>

          {/* MD3 Segmented Tabs */}
          <div className="stga-tabs" role="tablist" aria-label="Разделы анализа">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "children"}
              className={`stga-tab-btn ${activeTab === "children" ? "is-active" : ""}`}
              onClick={() => setActiveTab("children")}
            >
              <span className="stga-tab-label">Папки и файлы</span>
              {result && <span className="stga-tab-count">{sortedChildren.length}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "largest"}
              className={`stga-tab-btn ${activeTab === "largest" ? "is-active" : ""}`}
              onClick={() => setActiveTab("largest")}
            >
              <span className="stga-tab-label">Крупнейшие</span>
              {result && <span className="stga-tab-count">{sortedLargest.length}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "empty"}
              className={`stga-tab-btn ${activeTab === "empty" ? "is-active" : ""}`}
              onClick={() => setActiveTab("empty")}
            >
              <span className="stga-tab-label">Пустые папки</span>
              {result && <span className="stga-tab-count">{emptyDirs.length}</span>}
            </button>
          </div>

          {/* Error State */}
          {errorMsg && !loading && (
            <div className="stga-state-box" role="alert">
              <span className="stga-state-icon stga-state-icon--error" aria-hidden="true">
                <AlertTriangle size={22} strokeWidth={2} />
              </span>
              <h3 className="stga-state-title">Не удалось проанализировать каталог</h3>
              <p className="stga-state-desc">{errorMsg}</p>
              <button
                type="button"
                className="stga-btn-filled"
                onClick={() => void runAnalysis(currentPath)}
              >
                <RefreshCw size={15} strokeWidth={2} />
                <span>Повторить</span>
              </button>
            </div>
          )}

          {/* Initial Loading State */}
          {loading && !result && (
            <div className="stga-state-box">
              <span className="stga-state-icon" aria-hidden="true">
                <RefreshCw size={22} strokeWidth={2} className="stga-spin" />
              </span>
              <h3 className="stga-state-title">Сканирование хранилища…</h3>
              <p className="stga-state-desc">
                Подсчитываем размер папок, крупнейшие файлы и пустые каталоги.
              </p>
            </div>
          )}

          {/* Tab 1: Children Breakdown */}
          {result && activeTab === "children" && (
            <section className="stga-list" aria-label="Папки и файлы">
              {sortedChildren.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <FolderOpen size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Каталог пуст</h3>
                  <p className="stga-state-desc">
                    В выбранной папке нет вложенных файлов или подпапок.
                  </p>
                </div>
              ) : (
                sortedChildren.map((entry) => {
                  const pct = clampBarPercent(entry.percent, entry.size);
                  const pctLabel =
                    entry.percent >= 10
                      ? `${entry.percent.toFixed(1)}%`
                      : entry.percent > 0 && entry.percent < 0.1
                        ? "<0.1%"
                        : `${entry.percent.toFixed(1)}%`;

                  return (
                    <div key={entry.path} className="stga-entry-card">
                      <div className="stga-entry-row">
                        <button
                          type="button"
                          className="stga-entry-main"
                          onClick={() => {
                            if (entry.is_dir) {
                              handleDrillDown(entry.path);
                            } else {
                              handleOpenInPane(resolveParentDir(entry.path));
                            }
                          }}
                          title={
                            entry.is_dir
                              ? `Открыть анализ папки ${entry.name}`
                              : `Перейти к файлу ${entry.name}`
                          }
                        >
                          {renderEntryIcon(entry.name, entry.is_dir)}
                          <div className="stga-entry-text">
                            <span className="stga-entry-name">{entry.name}</span>
                            <span className="stga-entry-meta">
                              {entry.is_dir
                                ? pluralizeRu(entry.file_count, "файл", "файла", "файлов")
                                : "Файл · нажмите, чтобы перейти"}
                            </span>
                          </div>
                        </button>

                        <div className="stga-entry-right">
                          <div className="stga-entry-nums">
                            <span className="stga-entry-size">
                              {formatBytes(entry.size)}
                            </span>
                            <span className="stga-entry-pct">{pctLabel}</span>
                          </div>
                          <button
                            type="button"
                            className="stga-nav-btn"
                            onClick={() =>
                              handleOpenInPane(
                                entry.is_dir ? entry.path : resolveParentDir(entry.path),
                              )
                            }
                            aria-label={`Перейти в панели: ${entry.name}`}
                            title="Открыть в панели"
                          >
                            <ArrowUpRight size={15} strokeWidth={2} />
                          </button>
                        </div>
                      </div>

                      <div className="stga-bar-track" aria-hidden="true">
                        <div
                          className={`stga-bar-fill ${
                            entry.is_dir ? "" : "stga-bar-fill--file"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* Tab 2: Largest Files */}
          {result && activeTab === "largest" && (
            <section className="stga-list" aria-label="Крупнейшие файлы">
              {sortedLargest.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <File size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Файлы не найдены</h3>
                  <p className="stga-state-desc">
                    В этом каталоге и его подпапках нет файлов для отображения.
                  </p>
                </div>
              ) : (
                sortedLargest.map((file, index) => {
                  const pct = clampBarPercent(file.percent, file.size);
                  const relPath = getRelativeDisplayPath(file.path, currentPath);

                  return (
                    <div key={file.path} className="stga-entry-card">
                      <div className="stga-entry-row">
                        <button
                          type="button"
                          className="stga-entry-main"
                          onClick={() => handleOpenInPane(resolveParentDir(file.path))}
                          title={file.path}
                        >
                          <span
                            className={`stga-rank-pill ${
                              index < 3 ? "stga-rank-pill--top" : ""
                            }`}
                          >
                            #{index + 1}
                          </span>
                          {renderEntryIcon(file.name, false)}
                          <div className="stga-entry-text">
                            <span className="stga-entry-name">{file.name}</span>
                            <span className="stga-entry-meta" title={file.path}>
                              {relPath}
                            </span>
                          </div>
                        </button>

                        <div className="stga-entry-right">
                          <div className="stga-entry-nums">
                            <span className="stga-entry-size">
                              {formatBytes(file.size)}
                            </span>
                            <span className="stga-entry-pct">
                              {file.percent.toFixed(1)}%
                            </span>
                          </div>
                          <button
                            type="button"
                            className="stga-nav-btn"
                            onClick={() => handleOpenInPane(resolveParentDir(file.path))}
                            aria-label={`Показать папку файла ${file.name}`}
                            title="Открыть папку файла"
                          >
                            <ArrowUpRight size={15} strokeWidth={2} />
                          </button>
                        </div>
                      </div>

                      <div className="stga-bar-track" aria-hidden="true">
                        <div
                          className="stga-bar-fill stga-bar-fill--file"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* Tab 3: Empty Directories */}
          {result && activeTab === "empty" && (
            <section className="stga-list" aria-label="Пустые папки">
              {emptyDirs.length === 0 ? (
                <div className="stga-state-box">
                  <span className="stga-state-icon" aria-hidden="true">
                    <CheckCircle2 size={22} strokeWidth={2} />
                  </span>
                  <h3 className="stga-state-title">Пустых папок не найдено</h3>
                  <p className="stga-state-desc">
                    Каталог {getPathBasename(currentPath)} уже чист от пустых подпапок.
                  </p>
                </div>
              ) : (
                <>
                  <div className="stga-empty-banner">
                    <div className="stga-empty-banner-info">
                      <span className="stga-empty-banner-title">
                        Обнаружено{" "}
                        {pluralizeRu(
                          emptyDirs.length,
                          "пустая папка",
                          "пустые папки",
                          "пустых папок",
                        )}
                      </span>
                      <span className="stga-empty-banner-desc">
                        Безопасная очистка удалит только каталоги без файлов внутри.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="stga-btn-danger"
                      disabled={cleaning || loading}
                      onClick={() => void handleCleanEmptyDirs()}
                    >
                      {cleaning ? (
                        <RefreshCw size={15} strokeWidth={2} className="stga-spin" />
                      ) : (
                        <Trash2 size={15} strokeWidth={2} />
                      )}
                      <span>
                        {cleaning ? "Очистка…" : "Очистить пустые папки"}
                      </span>
                    </button>
                  </div>

                  {emptyDirs.map((dirPath) => (
                    <button
                      key={dirPath}
                      type="button"
                      className="stga-empty-dir-row"
                      onClick={() => handleOpenInPane(dirPath)}
                      title={`Перейти к ${dirPath}`}
                    >
                      <span
                        className="stga-entry-icon stga-entry-icon--folder"
                        aria-hidden="true"
                      >
                        <FolderX size={17} strokeWidth={2} />
                      </span>
                      <span className="stga-empty-dir-path">
                        {getRelativeDisplayPath(dirPath, currentPath)}
                      </span>
                      <ArrowUpRight size={15} strokeWidth={2} aria-hidden="true" />
                    </button>
                  ))}
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
