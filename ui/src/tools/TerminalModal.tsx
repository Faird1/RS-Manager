import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Folder,
  Play,
  Shield,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { execShizukuCommand, getShizukuStatus } from "../androidBridge";
import { run_shell_command } from "../api";
import type { PrivilegeMode, ShellCommandResult } from "../types";
import { formatApiError } from "../utils/format";
import "./TerminalModal.css";

export interface TerminalModalProps {
  currentDir: string;
  rootMode: boolean;
  privilegeMode?: PrivilegeMode;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

interface TranscriptEntry {
  id: number;
  command: string;
  cwd: string;
  usedRoot: boolean;
  usedShizuku: boolean;
  timestamp: string;
  result: ShellCommandResult | null;
  error: string | null;
  warning?: string | null;
}

const QUICK_COMMANDS = ["ls -la", "pwd", "df -h", "uname -a"] as const;

function isVirtualPath(p: string): boolean {
  return /^(zip|apk|net):\/\//i.test(p) || p.includes("!/");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function nowTimeLabel(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function TerminalModal({
  currentDir,
  rootMode,
  privilegeMode,
  onClose,
  onNotify,
}: TerminalModalProps) {
  const [cwd, setCwd] = useState<string>(() =>
    currentDir && !isVirtualPath(currentDir) ? currentDir : "/",
  );
  const [execMode, setExecMode] = useState<PrivilegeMode>(() => {
    if (privilegeMode) return privilegeMode;
    if (rootMode) return "root";
    return getShizukuStatus().permission_granted ? "shizuku" : "normal";
  });
  const useRoot = execMode === "root";
  const useShizuku = execMode === "shizuku";
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);

  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [shizukuWarning, setShizukuWarning] = useState<string | null>(null);
  const draftRef = useRef<string>("");

  const entryIdRef = useRef(1);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries, running]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const executeCommand = useCallback(
    async (rawCmd: string) => {
      const cmd = rawCmd.trim();
      if (!cmd || running) return;

      setCommand("");
      setHistoryIndex(-1);
      draftRef.current = "";
      setHistory((prev) =>
        prev[prev.length - 1] === cmd ? prev : [...prev.slice(-99), cmd],
      );

      const effectiveCwd = cwd.trim() || null;
      const requestedRoot = execMode === "root";
      const requestedShizuku = execMode === "shizuku";
      const entryId = entryIdRef.current++;
      const timestamp = nowTimeLabel();

      if (cwd.includes("\0") || rawCmd.includes("\0")) {
        const errMsg =
          "Недопустимый NUL-байт (\\0) в рабочем каталоге или команде";
        setEntries((prev) => [
          ...prev,
          {
            id: entryId,
            command: cmd.replace(/\0/g, "\\0"),
            cwd: (effectiveCwd || "/").replace(/\0/g, "\\0"),
            usedRoot: requestedRoot,
            usedShizuku: false,
            timestamp,
            result: null,
            error: errMsg,
          },
        ]);
        onNotify("error", errMsg);
        return;
      }

      setRunning(true);
      let fallbackWarning: string | null = null;
      try {
        if (requestedShizuku) {
          const fullCmd =
            effectiveCwd && effectiveCwd !== "/"
              ? `cd ${shellQuote(effectiveCwd)} && ${cmd}`
              : cmd;
          const shzRes = execShizukuCommand(fullCmd);
          if (shzRes !== null) {
            setShizukuWarning(null);
            const mapped: ShellCommandResult = {
              command: cmd,
              cwd: effectiveCwd || "/",
              exit_code: shzRes.exit_code,
              stdout: shzRes.stdout,
              stderr: shzRes.stderr,
              used_root: false,
            };
            setEntries((prev) => [
              ...prev,
              {
                id: entryId,
                command: cmd,
                cwd: effectiveCwd || "/",
                usedRoot: false,
                usedShizuku: true,
                timestamp,
                result: mapped,
                error: null,
              },
            ]);
            return;
          }

          fallbackWarning =
            "Режим Shizuku недоступен или вернул ошибку — команда выполнена через обычный локальный shell без прав Shizuku.";
          setShizukuWarning(fallbackWarning);
          onNotify("info", "Shizuku недоступен: выполнен откат на обычный shell");
        }

        const result = await run_shell_command(
          cmd,
          effectiveCwd,
          requestedRoot,
        );
        if (result.cwd) {
          setCwd(result.cwd);
        }
        setEntries((prev) => [
          ...prev,
          {
            id: entryId,
            command: cmd,
            cwd: result.cwd || effectiveCwd || "/",
            usedRoot: result.used_root,
            usedShizuku: false,
            timestamp,
            result,
            error: null,
            warning: fallbackWarning,
          },
        ]);
      } catch (err) {
        const msg = formatApiError(err);
        setEntries((prev) => [
          ...prev,
          {
            id: entryId,
            command: cmd,
            cwd: effectiveCwd || "/",
            usedRoot: requestedRoot,
            usedShizuku: false,
            timestamp,
            result: null,
            error: msg,
            warning: fallbackWarning,
          },
        ]);
        onNotify("error", `Ошибка выполнения команды: ${msg}`);
      } finally {
        setRunning(false);
        window.setTimeout(() => inputRef.current?.focus(), 0);
      }
    },
    [cwd, execMode, running, onNotify],
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void executeCommand(command);
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowUp") {
      if (history.length === 0) return;
      e.preventDefault();
      if (historyIndex === -1) {
        draftRef.current = command;
        const nextIdx = history.length - 1;
        setHistoryIndex(nextIdx);
        setCommand(history[nextIdx]);
      } else if (historyIndex > 0) {
        const nextIdx = historyIndex - 1;
        setHistoryIndex(nextIdx);
        setCommand(history[nextIdx]);
      }
    } else if (e.key === "ArrowDown") {
      if (historyIndex === -1) return;
      e.preventDefault();
      if (historyIndex < history.length - 1) {
        const nextIdx = historyIndex + 1;
        setHistoryIndex(nextIdx);
        setCommand(history[nextIdx]);
      } else {
        setHistoryIndex(-1);
        setCommand(draftRef.current);
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
      e.preventDefault();
      setEntries([]);
    }
  };

  const handleCopyOutput = async (entry: TranscriptEntry) => {
    const parts: string[] = [];
    if (entry.result?.stdout) parts.push(entry.result.stdout);
    if (entry.result?.stderr) parts.push(entry.result.stderr);
    if (entry.error) parts.push(entry.error);
    const text = parts.join("\n").trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(entry.id);
      onNotify("success", "Вывод команды скопирован");
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === entry.id ? null : prev));
      }, 1800);
    } catch {
      onNotify("error", "Не удалось скопировать вывод");
    }
  };

  return (
    <div
      className="md3-term-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Терминал"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="md3-term-shell">
        {/* MD3 Top App Bar */}
        <header className="md3-term-header">
          <div className="md3-term-header-start">
            <div className="md3-term-avatar" aria-hidden="true">
              <Terminal size={20} strokeWidth={2} />
            </div>
            <div className="md3-term-title-wrap">
              <h2 className="md3-term-title">Терминал</h2>
              <span className="md3-term-subtitle md3-term-mono">
                {useShizuku ? "shizuku (SHZ)" : useRoot ? "root (su)" : "shell"}
              </span>
            </div>
          </div>

          <div className="md3-term-header-actions">
            {/* Shizuku Toggle Chip */}
            <button
              type="button"
              role="switch"
              aria-checked={useShizuku}
              onClick={() =>
                setExecMode((prev) => {
                  const next = prev === "shizuku" ? "normal" : "shizuku";
                  if (next !== "shizuku") setShizukuWarning(null);
                  return next;
                })
              }
              className={`md3-term-root-chip ${useShizuku ? "is-shizuku" : ""}`}
              title="Выполнение команд через Shizuku"
            >
              <Shield size={15} strokeWidth={2} />
              <span>SHZ</span>
            </button>

            {/* Root (su) Toggle Chip */}
            <button
              type="button"
              role="switch"
              aria-checked={useRoot}
              onClick={() => {
                setShizukuWarning(null);
                setExecMode((prev) => (prev === "root" ? "normal" : "root"));
              }}
              className={`md3-term-root-chip ${useRoot ? "is-root" : ""}`}
            >
              {useRoot ? (
                <ShieldAlert size={15} strokeWidth={2} />
              ) : (
                <Shield size={15} strokeWidth={2} />
              )}
              <span>Root</span>
            </button>

            <button
              type="button"
              className="md3-term-icon-btn"
              onClick={() => setEntries([])}
              disabled={entries.length === 0}
              title="Очистить вывод (Ctrl+L)"
              aria-label="Очистить вывод"
            >
              <Trash2 size={18} strokeWidth={2} />
            </button>

            <button
              type="button"
              className="md3-term-icon-btn"
              onClick={onClose}
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Working Directory + Quick Commands Bar */}
        <section className="md3-term-controls">
          <div className="md3-term-cwd-row">
            <Folder
              size={15}
              strokeWidth={2}
              className="md3-term-cwd-icon"
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="Рабочий каталог"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              className="md3-term-cwd-input md3-term-mono"
            />
          </div>

          <div className="md3-term-quick-row">
            {QUICK_COMMANDS.map((quick) => (
              <button
                key={quick}
                type="button"
                disabled={running}
                onClick={() => void executeCommand(quick)}
                className="md3-term-quick-chip md3-term-mono"
              >
                {quick}
              </button>
            ))}
          </div>
        </section>

        {shizukuWarning && (
          <div className="md3-term-warn-banner" role="alert">
            <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />
            <span className="md3-term-warn-text">{shizukuWarning}</span>
            <button
              type="button"
              className="md3-term-warn-close"
              onClick={() => setShizukuWarning(null)}
              aria-label="Скрыть предупреждение"
            >
              <X size={15} strokeWidth={2} />
            </button>
          </div>
        )}

        {/* Monospace Transcript */}
        <div ref={scrollRef} className="md3-term-transcript md3-term-mono">
          {entries.length === 0 ? (
            <div className="md3-term-empty">
              <div className="md3-term-empty-icon" aria-hidden="true">
                <Terminal size={28} strokeWidth={1.8} />
              </div>
              <div className="md3-term-empty-title">
                Интерактивная консоль готова
              </div>
              <div className="md3-term-empty-desc">
                Введите команду ниже или выберите быструю команду сверху.
                Клавиши вверх/вниз — история команд, Ctrl+L — очистка.
              </div>
            </div>
          ) : (
            entries.map((entry) => {
              const exitCode = entry.result?.exit_code;
              const isSuccess = exitCode === 0 && !entry.error;
              const hasCopyable = Boolean(
                entry.result?.stdout || entry.result?.stderr || entry.error,
              );
              const isCopied = copiedId === entry.id;
              return (
                <article key={entry.id} className="md3-term-card">
                  {/* Command Header Line */}
                  <div className="md3-term-card-head">
                    <div className="md3-term-card-cmd">
                      <span
                        className={`md3-term-prompt ${
                          entry.usedRoot ? "is-root" : ""
                        }`}
                      >
                        {entry.usedRoot ? "root#" : entry.usedShizuku ? "shz$" : "$"}
                      </span>
                      <span className="md3-term-card-cwd">{entry.cwd}</span>
                      <span className="md3-term-card-cmd-text">
                        {entry.command}
                      </span>
                    </div>

                    <div className="md3-term-card-meta">
                      <span className="md3-term-time">{entry.timestamp}</span>
                      {entry.usedShizuku && (
                        <span className="md3-term-badge md3-term-badge--shizuku">
                          SHZ
                        </span>
                      )}
                      {entry.usedRoot && (
                        <span className="md3-term-badge md3-term-badge--error">
                          su
                        </span>
                      )}
                      {exitCode !== undefined && (
                        <span
                          className={`md3-term-badge ${
                            isSuccess
                              ? "md3-term-badge--ok"
                              : "md3-term-badge--error"
                          }`}
                        >
                          exit {exitCode}
                        </span>
                      )}
                      {hasCopyable && (
                        <button
                          type="button"
                          onClick={() => void handleCopyOutput(entry)}
                          className="md3-term-copy-btn"
                          aria-label="Копировать вывод"
                          title="Копировать вывод"
                        >
                          {isCopied ? (
                            <Check size={13} strokeWidth={2.2} />
                          ) : (
                            <Copy size={13} strokeWidth={2} />
                          )}
                          <span>{isCopied ? "Скоп." : "Копир."}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {entry.warning && (
                    <div className="md3-term-entry-warn" role="status">
                      <AlertTriangle size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{entry.warning}</span>
                    </div>
                  )}

                  {/* stdout */}
                  {entry.result?.stdout && (
                    <pre className="md3-term-stdout">{entry.result.stdout}</pre>
                  )}

                  {/* stderr */}
                  {entry.result?.stderr && (
                    <pre className="md3-term-stderr">{entry.result.stderr}</pre>
                  )}

                  {/* API Error */}
                  {entry.error && (
                    <div className="md3-term-api-err">{entry.error}</div>
                  )}

                  {entry.result &&
                    !entry.result.stdout &&
                    !entry.result.stderr && (
                      <div className="md3-term-no-output">(пустой вывод)</div>
                    )}
                </article>
              );
            })
          )}

          {running && (
            <div className="md3-term-running">Выполнение команды…</div>
          )}
        </div>

        {/* Command Input Bar */}
        <form onSubmit={handleSubmit} className="md3-term-input-bar">
          <span
            className={`md3-term-input-prompt md3-term-mono ${
              useRoot ? "is-root" : ""
            }`}
          >
            {useRoot ? "#" : useShizuku ? "S$" : "$"}
          </span>
          <input
            ref={inputRef}
            type="text"
            value={command}
            disabled={running}
            onChange={(e) => {
              setCommand(e.target.value);
              setHistoryIndex(-1);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Введите shell-команду…"
            className="md3-term-input md3-term-mono"
          />
          <button
            type="submit"
            disabled={running || !command.trim()}
            className="md3-term-run-btn"
            aria-label="Выполнить команду"
          >
            <Play size={16} strokeWidth={2.2} />
            <span className="md3-term-run-label">
              {running ? "…" : "Выполнить"}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
}

export default TerminalModal;
