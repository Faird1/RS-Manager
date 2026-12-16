import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  AlertCircle,
  ArrowUpRight,
  ChevronRight,
  FileCode2,
  FileSearch,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  WrapText,
  X,
} from "lucide-react";
import { decompile_axml, list_dir, save_axml_in_apk } from "../api";
import { formatApiError } from "../utils/format";

export interface AxmlEditorTabProps {
  apkPath: string;
  onOpenInCodeEditor: (virtualOrLocalPath: string) => void;
  onRefreshPanes: () => void;
  onApkMutated: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

const DEFAULT_PRESET_ENTRIES = [
  "AndroidManifest.xml",
  "res/xml/network_security_config.xml",
  "res/xml/file_paths.xml",
  "res/layout/activity_main.xml",
];

export function AxmlEditorTab({
  apkPath,
  onOpenInCodeEditor,
  onRefreshPanes,
  onApkMutated,
  onNotify,
}: AxmlEditorTabProps) {
  const [entryName, setEntryName] = useState("AndroidManifest.xml");
  const [entryInput, setEntryInput] = useState("AndroidManifest.xml");
  const [discoveredXmls, setDiscoveredXmls] = useState<string[]>([]);
  const [scanningXmls, setScanningXmls] = useState(false);

  const [originalXml, setOriginalXml] = useState("");
  const [xmlText, setXmlText] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState(false);
  const [findQuery, setFindQuery] = useState("");

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const isDirty = xmlText !== originalXml;

  const loadEntry = useCallback(
    async (targetEntry: string) => {
      const normalized = targetEntry.trim().replace(/^\/+/, "");
      if (!normalized) return;

      setLoading(true);
      setError(null);
      setEntryName(normalized);
      setEntryInput(normalized);

      try {
        const vfsPath = `${apkPath}!/${normalized}`;
        const decompiled = await decompile_axml(vfsPath);
        setOriginalXml(decompiled);
        setXmlText(decompiled);
      } catch (err) {
        setError(formatApiError(err));
      } finally {
        setLoading(false);
      }
    },
    [apkPath],
  );

  useEffect(() => {
    setDiscoveredXmls([]);
    void loadEntry("AndroidManifest.xml");
  }, [apkPath, loadEntry]);

  // Discover res/**/*.xml entries inside the APK archive lazily
  const handleScanXmlEntries = useCallback(async () => {
    setScanningXmls(true);
    try {
      const found: string[] = [];
      const resRoot = await list_dir(`${apkPath}!/res`, true, "name");
      const subdirs = resRoot.entries.filter((e) => e.is_dir).slice(0, 24);

      for (const e of resRoot.entries) {
        if (!e.is_dir && e.name.toLowerCase().endsWith(".xml")) {
          found.push(`res/${e.name}`);
        }
      }

      for (const sub of subdirs) {
        if (found.length >= 60) break;
        try {
          const listing = await list_dir(sub.path, true, "name");
          for (const child of listing.entries) {
            if (!child.is_dir && child.name.toLowerCase().endsWith(".xml")) {
              found.push(`res/${sub.name}/${child.name}`);
              if (found.length >= 60) break;
            }
          }
        } catch {
          // Ignore individual unreadable directories
        }
      }

      setDiscoveredXmls(found);
      if (found.length === 0) {
        onNotify("info", "Файлы res/**/*.xml не найдены");
      } else {
        onNotify("info", `Найдено XML-ресурсов: ${found.length}`);
      }
    } catch (err) {
      onNotify("error", formatApiError(err));
    } finally {
      setScanningXmls(false);
    }
  }, [apkPath, onNotify]);

  const handleSave = useCallback(async () => {
    if (!entryName.trim()) return;
    setSaving(true);
    try {
      await save_axml_in_apk(apkPath, entryName, xmlText);
      setOriginalXml(xmlText);
      onNotify("success", `AXML скомпилирован и сохранён: ${entryName}`);
      onRefreshPanes();
      onApkMutated();
    } catch (err) {
      onNotify("error", `Ошибка компиляции AXML: ${formatApiError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [apkPath, entryName, xmlText, onNotify, onRefreshPanes, onApkMutated]);

  const quickEntries = useMemo(() => {
    const merged = new Set<string>(["AndroidManifest.xml"]);
    for (const item of discoveredXmls) {
      merged.add(item);
    }
    if (discoveredXmls.length === 0) {
      for (const item of DEFAULT_PRESET_ENTRIES) {
        merged.add(item);
      }
    }
    return Array.from(merged);
  }, [discoveredXmls]);

  const lineCount = useMemo(() => {
    if (!xmlText) return 1;
    return xmlText.split("\n").length;
  }, [xmlText]);

  const findMatchCount = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !xmlText) return 0;
    const hay = xmlText.toLowerCase();
    let count = 0;
    let pos = 0;
    while (pos <= hay.length) {
      const idx = hay.indexOf(q, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + q.length;
    }
    return count;
  }, [findQuery, xmlText]);

  const handleJumpNextMatch = useCallback(() => {
    const q = findQuery.trim().toLowerCase();
    const el = textareaRef.current;
    if (!q || !el || !xmlText) return;
    const hay = xmlText.toLowerCase();
    const start = el.selectionEnd ?? 0;
    let idx = hay.indexOf(q, start);
    if (idx === -1) {
      idx = hay.indexOf(q, 0);
    }
    if (idx >= 0) {
      el.focus();
      el.setSelectionRange(idx, idx + q.length);
      const lineIdx = xmlText.slice(0, idx).split("\n").length - 1;
      el.scrollTop = Math.max(0, lineIdx * 20 - 80);
    }
  }, [findQuery, xmlText]);

  const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (!saving && !loading) {
        void handleSave();
      }
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const updated = `${xmlText.slice(0, start)}  ${xmlText.slice(end)}`;
      setXmlText(updated);
      window.requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  const handleScrollSync = () => {
    if (textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  return (
    <div className="apks-tab-stack apks-tab-fill">
      {/* Entry Switcher Bar */}
      <section className="apks-card apks-card--compact">
        <div className="apks-axml-bar">
          <div className="apks-field-inline">
            <label className="apks-label-sm" htmlFor="apks-axml-entry-input">
              XML внутри APK
            </label>
            <input
              id="apks-axml-entry-input"
              type="text"
              className="apks-input mono"
              value={entryInput}
              onChange={(e) => setEntryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void loadEntry(entryInput);
                }
              }}
              placeholder="AndroidManifest.xml или res/xml/..."
            />
          </div>

          <div className="apks-row-gap">
            <button
              type="button"
              className="apks-btn-tonal apks-btn-xs"
              disabled={loading || !entryInput.trim()}
              onClick={() => void loadEntry(entryInput)}
            >
              <RefreshCw size={14} />
              <span>Загрузить</span>
            </button>
            <button
              type="button"
              className="apks-btn-outlined apks-btn-xs"
              disabled={scanningXmls}
              onClick={() => void handleScanXmlEntries()}
            >
              <FileSearch size={14} />
              <span>{scanningXmls ? "Поиск..." : "res/**/*.xml"}</span>
            </button>
            <button
              type="button"
              className="apks-btn-text apks-btn-xs"
              onClick={() => onOpenInCodeEditor(`${apkPath}!/${entryName}`)}
              title="Открыть этот файл в полнофункциональном редакторе кода"
            >
              <ArrowUpRight size={14} />
              <span>Редактор</span>
            </button>
          </div>
        </div>

        {/* Quick XML Entry Chips */}
        <div className="apks-chip-strip">
          {quickEntries.map((item) => {
            const active = item === entryName;
            return (
              <button
                key={item}
                type="button"
                className={`apks-chip mono ${active ? "is-selected" : ""}`}
                onClick={() => void loadEntry(item)}
              >
                <FileCode2 size={13} />
                <span>{item}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Editor Action & Find Toolbar */}
      <div className="apks-toolbar-strip">
        <div className="apks-find-group">
          <div className="apks-search-wrap">
            <span className="apks-search-icon" aria-hidden="true">
              <Search size={15} />
            </span>
            <input
              type="text"
              className="apks-input apks-input--compact mono"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  handleJumpNextMatch();
                }
              }}
              placeholder="Поиск в XML..."
            />
            {findQuery && (
              <button
                type="button"
                className="apks-search-clear"
                onClick={() => setFindQuery("")}
                aria-label="Очистить поиск"
              >
                <X size={14} />
              </button>
            )}
          </div>
          {findQuery.trim() && (
            <button
              type="button"
              className="apks-btn-tonal apks-btn-xs"
              onClick={handleJumpNextMatch}
              title="Перейти к следующему совпадению"
            >
              <span className="mono">{findMatchCount}</span>
              <ChevronRight size={14} />
            </button>
          )}
        </div>

        <div className="apks-row-gap">
          <button
            type="button"
            className={`apks-chip ${wordWrap ? "is-selected" : ""}`}
            aria-pressed={wordWrap}
            onClick={() => setWordWrap((v) => !v)}
            title="Перенос длинных строк"
          >
            <WrapText size={14} />
            <span>Перенос</span>
          </button>

          {isDirty && (
            <>
              <span className="apks-badge apks-badge--tertiary">Изменено</span>
              <button
                type="button"
                className="apks-btn-text apks-btn-xs"
                disabled={saving}
                onClick={() => setXmlText(originalXml)}
              >
                <RotateCcw size={14} />
                <span>Сбросить</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="apks-btn-filled apks-btn-xs"
            disabled={loading || saving || !!error}
            onClick={() => void handleSave()}
          >
            <Save size={15} />
            <span>{saving ? "Компиляция..." : "Сохранить AXML"}</span>
          </button>
        </div>
      </div>

      {/* XML Editor Area */}
      {loading ? (
        <div className="apks-state-box">
          <div className="apks-spinner" />
          <div className="apks-state-title">Декомпиляция {entryName}...</div>
        </div>
      ) : error ? (
        <div className="apks-state-box">
          <div className="apks-error-banner">
            <div className="apks-error-title">
              <AlertCircle size={16} />
              <span>Не удалось декомпилировать AXML</span>
            </div>
            <div>{error}</div>
          </div>
          <button
            type="button"
            className="apks-btn-tonal"
            onClick={() => void loadEntry(entryName)}
          >
            <RefreshCw size={15} />
            <span>Повторить</span>
          </button>
        </div>
      ) : (
        <div className="apks-code-shell">
          <div
            ref={gutterRef}
            className="apks-code-gutter mono"
            aria-hidden="true"
          >
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i} className="apks-gutter-line">
                {i + 1}
              </div>
            ))}
          </div>
          <textarea
            ref={textareaRef}
            className={`apks-code-editor mono ${wordWrap ? "is-wrap" : ""}`}
            value={xmlText}
            onChange={(e) => setXmlText(e.target.value)}
            onScroll={handleScrollSync}
            onKeyDown={handleEditorKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`XML-редактор: ${entryName}`}
          />
        </div>
      )}

      {/* Status Footer */}
      <div className="apks-status-bar mono">
        <span>{entryName}</span>
        <span>
          Строк: {lineCount} • Символов: {xmlText.length} • Ctrl+S
        </span>
      </div>
    </div>
  );
}
