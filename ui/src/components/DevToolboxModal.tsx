import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpLeft,
  Binary,
  Braces,
  Check,
  ClipboardPaste,
  Copy,
  Hash,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { callCommand } from "../api";
import { formatApiError, formatBytes } from "../utils/format";

import "./DevToolboxModal.css";
export type DevToolboxOperation =
  | "base64_encode"
  | "base64_decode"
  | "hex_encode"
  | "hex_decode"
  | "url_encode"
  | "url_decode"
  | "md5"
  | "sha1"
  | "sha256"
  | "crc32"
  | "json_pretty"
  | "json_minify"
  | "unicode_escape"
  | "unicode_unescape"
  | "unix_timestamp_decode";

export interface TransformTextResult {
  operation: string;
  output: string;
  byte_length: number;
}

export interface DevToolboxModalProps {
  open: boolean;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type CategoryId = "encoding" | "hashes" | "formats";

interface OperationDef {
  id: DevToolboxOperation;
  category: CategoryId;
  label: string;
  hint: string;
  sample: () => string;
}

const CATEGORIES: { id: CategoryId; label: string }[] = [
  { id: "encoding", label: "Кодирование" },
  { id: "hashes", label: "Хеши" },
  { id: "formats", label: "Форматы" },
];

const OPERATIONS: OperationDef[] = [
  // Кодирование
  {
    id: "base64_encode",
    category: "encoding",
    label: "Base64 Enc",
    hint: "Кодирование UTF-8 текста в Base64",
    sample: () => "RS Manager — Android Dev Toolbox",
  },
  {
    id: "base64_decode",
    category: "encoding",
    label: "Base64 Dec",
    hint: "Декодирование строки Base64 в текст",
    sample: () => "UlMgTWFuYWdlciDigJQgQW5kcm9pZCBEZXYgVG9vbGJveA==",
  },
  {
    id: "hex_encode",
    category: "encoding",
    label: "HEX Enc",
    hint: "Преобразование байтов UTF-8 в шестнадцатеричную строку",
    sample: () => "Hello, Android!",
  },
  {
    id: "hex_decode",
    category: "encoding",
    label: "HEX Dec",
    hint: "Преобразование HEX-байтов обратно в текст",
    sample: () => "48656c6c6f2c20416e64726f696421",
  },
  {
    id: "url_encode",
    category: "encoding",
    label: "URL Enc",
    hint: "Percent-кодирование символов для URI / query-параметров",
    sample: () => "https://example.com/search?q=привет мир&tag=apk+tool",
  },
  {
    id: "url_decode",
    category: "encoding",
    label: "URL Dec",
    hint: "Декодирование percent-encoded URL-строки",
    sample: () =>
      "https%3A%2F%2Fexample.com%2Fsearch%3Fq%3D%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82%20%D0%BC%D0%B8%D1%80",
  },

  // Хеши
  {
    id: "md5",
    category: "hashes",
    label: "MD5",
    hint: "128-битная контрольная сумма MD5 (HEX)",
    sample: () => "com.example.android.app",
  },
  {
    id: "sha1",
    category: "hashes",
    label: "SHA-1",
    hint: "160-битный хеш SHA-1 (HEX)",
    sample: () => "com.example.android.app",
  },
  {
    id: "sha256",
    category: "hashes",
    label: "SHA-256",
    hint: "256-битный криптографический хеш SHA-256 (HEX)",
    sample: () => "com.example.android.app",
  },
  {
    id: "crc32",
    category: "hashes",
    label: "CRC32",
    hint: "32-битная контрольная сумма CRC32 (IEEE)",
    sample: () => "classes.dex",
  },

  // Форматы
  {
    id: "json_pretty",
    category: "formats",
    label: "JSON Pretty",
    hint: "Форматирование JSON с отступами для удобного чтения",
    sample: () =>
      '{"app":"RS Manager","version":2,"features":["APK","DEX","Hex","Storage"]}',
  },
  {
    id: "json_minify",
    category: "formats",
    label: "JSON Minify",
    hint: "Удаление пробелов и переносов строк из JSON",
    sample: () =>
      '{\n  "app": "RS Manager",\n  "version": 2,\n  "openSource": true\n}',
  },
  {
    id: "unicode_escape",
    category: "formats",
    label: "Unicode Esc",
    hint: "Экранирование не-ASCII символов в \\uXXXX",
    sample: () => "Привет, мир! 🚀",
  },
  {
    id: "unicode_unescape",
    category: "formats",
    label: "Unicode Unesc",
    hint: "Преобразование \\uXXXX-последовательностей в текст",
    sample: () => "\\u041f\\u0440\\u0438\\u0432\\u0435\\u0442, Android!",
  },
  {
    id: "unix_timestamp_decode",
    category: "formats",
    label: "Unix Timestamp",
    hint: "Расшифровка Unix-метки (секунды или миллисекунды) в дату UTC/ISO",
    sample: () => String(Math.floor(Date.now() / 1000)),
  },
];




function getUtf8ByteLength(text: string): number {
  if (!text) return 0;
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

function CategoryIcon({ id }: { id: CategoryId }) {
  if (id === "encoding") return <Binary size={15} strokeWidth={2} aria-hidden="true" />;
  if (id === "hashes") return <Hash size={15} strokeWidth={2} aria-hidden="true" />;
  return <Braces size={15} strokeWidth={2} aria-hidden="true" />;
}

export function DevToolboxModal({
  open,
  onClose,
  onNotify,
}: DevToolboxModalProps) {
  const [category, setCategory] = useState<CategoryId>("encoding");
  const [operation, setOperation] = useState<DevToolboxOperation>("base64_encode");
  const [lastOpByCategory, setLastOpByCategory] = useState<
    Record<CategoryId, DevToolboxOperation>
  >({
    encoding: "base64_encode",
    hashes: "sha256",
    formats: "json_pretty",
  });
  const [input, setInput] = useState("");
  const [result, setResult] = useState<TransformTextResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const reqSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);


  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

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

  const categoryOps = useMemo(
    () => OPERATIONS.filter((op) => op.category === category),
    [category],
  );

  const activeOpDef = useMemo(
    () => OPERATIONS.find((op) => op.id === operation) ?? OPERATIONS[0],
    [operation],
  );

  const inputBytes = useMemo(() => getUtf8ByteLength(input), [input]);

  const executeTransform = useCallback(
    async (text: string, op: DevToolboxOperation) => {
      const seq = ++reqSeqRef.current;
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await callCommand<TransformTextResult>("transform_text", {
          input: text,
          operation: op,
        });
        if (seq !== reqSeqRef.current) return;
        setResult(res);
        setErrorMsg(null);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setResult(null);
        setErrorMsg(formatApiError(err));
      } finally {
        if (seq === reqSeqRef.current) {
          setBusy(false);
        }
      }
    },
    [],
  );

  // Live debounced transform whenever input or operation changes
  useEffect(() => {
    if (!open) return;
    if (input.length === 0) {
      reqSeqRef.current += 1;
      setBusy(false);
      setResult(null);
      setErrorMsg(null);
      return;
    }

    const timer = window.setTimeout(() => {
      void executeTransform(input, operation);
    }, 140);

    return () => window.clearTimeout(timer);
  }, [open, input, operation, executeTransform]);

  const handleSelectCategory = useCallback(
    (nextCat: CategoryId) => {
      setCategory(nextCat);
      const nextOp = lastOpByCategory[nextCat];
      setOperation(nextOp);
    },
    [lastOpByCategory],
  );

  const handleSelectOperation = useCallback((op: DevToolboxOperation, cat: CategoryId) => {
    setOperation(op);
    setLastOpByCategory((prev) => ({ ...prev, [cat]: op }));
  }, []);

  const handlePaste = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
      onNotify("info", "Вставьте текст вручную через системное меню");
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        setInput(clip);
        onNotify("info", "Текст вставлен из буфера обмена");
      } else {
        onNotify("info", "Буфер обмена пуст");
      }
    } catch {
      onNotify("error", "Нет доступа к буферу обмена");
    }
  }, [onNotify]);

  const handleFillSample = useCallback(() => {
    setInput(activeOpDef.sample());
  }, [activeOpDef]);

  const handleCopyOutput = useCallback(() => {
    if (!result?.output) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(result.output)
        .then(() => {
          setCopied(true);
          if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
          }
          copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
          onNotify("success", "Результат скопирован");
        })
        .catch(() => onNotify("error", "Не удалось скопировать результат"));
    } else {
      onNotify("error", "Буфер обмена недоступен");
    }
  }, [result, onNotify]);

  const handleUseOutputAsInput = useCallback(() => {
    if (!result) return;
    setInput(result.output);
    onNotify("info", "Результат подставлен во вход");
  }, [result, onNotify]);

  if (!open) return null;

  return (
    <div
      className="devtb-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="devtb-dialog"
        data-testid="dev-toolbox-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-devtb-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="devtb-topbar">
          <div className="devtb-topbar-left">
            <span className="devtb-title-badge" aria-hidden="true">
              <Wrench size={18} strokeWidth={2} />
            </span>
            <div className="devtb-title-block">
              <h2 id="rs-devtb-dialog-title" className="devtb-title">
                Инструменты разработчика
              </h2>
              <span className="devtb-subtitle">
                Конвертер кодировок, хеши и форматы данных
              </span>
            </div>
          </div>

          <button
            type="button"
            className="devtb-icon-btn"
            onClick={onClose}
            aria-label="Закрыть инструменты разработчика"
            title="Закрыть"
          >
            <X size={19} strokeWidth={2} />
          </button>
        </header>

        <div className="devtb-body">
          {/* Input Card */}
          <section className="devtb-card" aria-label="Входные данные">
            <div className="devtb-card-header">
              <div className="devtb-card-title-row">
                <span className="devtb-section-label">Вход</span>
                <span className="devtb-meta-pill">
                  {input.length} симв. · {formatBytes(inputBytes)}
                </span>
              </div>
              <div className="devtb-mini-actions">
                <button
                  type="button"
                  className="devtb-text-btn"
                  onClick={() => void handlePaste()}
                  title="Вставить из буфера обмена"
                >
                  <ClipboardPaste size={13} strokeWidth={2} />
                  <span>Вставить</span>
                </button>
                <button
                  type="button"
                  className="devtb-text-btn"
                  onClick={handleFillSample}
                  title="Подставить пример для выбранной операции"
                >
                  <Sparkles size={13} strokeWidth={2} />
                  <span>Пример</span>
                </button>
                <button
                  type="button"
                  className="devtb-text-btn"
                  disabled={input.length === 0}
                  onClick={() => setInput("")}
                  title="Очистить поле ввода"
                >
                  <RotateCcw size={13} strokeWidth={2} />
                  <span>Очистить</span>
                </button>
              </div>
            </div>

            <textarea
              className="devtb-textarea"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Введите текст, Base64, HEX, JSON или Unix-метку…"
              spellCheck={false}
              aria-label="Входной текст для преобразования"
            />
          </section>

          {/* Category Chips & Operation Pills */}
          <section className="devtb-card" aria-label="Выбор операции">
            <div
              className="devtb-cat-row"
              role="tablist"
              aria-label="Категории инструментов"
            >
              {CATEGORIES.map((cat) => {
                const selected = category === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`devtb-cat-chip ${selected ? "is-selected" : ""}`}
                    onClick={() => handleSelectCategory(cat.id)}
                  >
                    <CategoryIcon id={cat.id} />
                    <span>{cat.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="devtb-ops-grid" role="radiogroup" aria-label="Операция">
              {categoryOps.map((op) => {
                const active = operation === op.id;
                return (
                  <button
                    key={op.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`devtb-op-pill ${active ? "is-active" : ""}`}
                    onClick={() => handleSelectOperation(op.id, op.category)}
                    title={op.hint}
                  >
                    {active && <Check size={13} strokeWidth={2.6} aria-hidden="true" />}
                    <span>{op.label}</span>
                  </button>
                );
              })}
            </div>

            <p className="devtb-op-hint">{activeOpDef.hint}</p>
          </section>

          {/* Live Output Card */}
          <section className="devtb-card" aria-label="Результат преобразования">
            <div className="devtb-card-header">
              <div className="devtb-card-title-row">
                <span className="devtb-section-label">Результат</span>
                <span className="devtb-meta-pill devtb-meta-pill--primary">
                  {activeOpDef.label}
                </span>
                {result && (
                  <span className="devtb-meta-pill">
                    {formatBytes(result.byte_length)}
                  </span>
                )}
              </div>

              <div className="devtb-mini-actions">
                {busy && (
                  <span className="devtb-meta-pill">
                    <RefreshCw size={11} strokeWidth={2.2} className="devtb-spin" />
                    <span>Расчёт…</span>
                  </span>
                )}
                {category === "hashes" && input.length === 0 && (
                  <button
                    type="button"
                    className="devtb-text-btn"
                    onClick={() => void executeTransform("", operation)}
                  >
                    <Play size={12} strokeWidth={2.2} />
                    <span>Хеш пустой строки</span>
                  </button>
                )}
              </div>
            </div>

            {errorMsg ? (
              <div className="devtb-error-box" role="alert">
                <AlertTriangle size={16} strokeWidth={2} />
                <span>{errorMsg}</span>
              </div>
            ) : (
              <div className="devtb-output-box">
                {result ? (
                  <pre className="devtb-output-pre">{result.output}</pre>
                ) : (
                  <span className="devtb-output-placeholder">
                    Результат появится автоматически при вводе текста.
                  </span>
                )}
              </div>
            )}

            <div className="devtb-output-actions">
              <button
                type="button"
                className="devtb-btn-filled"
                disabled={!result || result.output.length === 0}
                onClick={handleCopyOutput}
              >
                {copied ? (
                  <Check size={16} strokeWidth={2.4} />
                ) : (
                  <Copy size={15} strokeWidth={2} />
                )}
                <span>{copied ? "Скопировано" : "Копировать"}</span>
              </button>

              <button
                type="button"
                className="devtb-btn-tonal"
                disabled={!result}
                onClick={handleUseOutputAsInput}
              >
                <ArrowUpLeft size={16} strokeWidth={2} />
                <span>Подставить во вход</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
