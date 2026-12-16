import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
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
}

const QUICK_COMMANDS = ["ls -la", "pwd", "df -h", "uname -a"] as const;

function isVirtualPath(p: string): boolean {
  return /^(zip|apk|net):\/\//i.test(p);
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

      setRunning(true);
      try {
        if (requestedShizuku) {
          const fullCmd =
            effectiveCwd && effectiveCwd !== "/"
              ? `cd ${shellQuote(effectiveCwd)} && ${cmd}`
              : cmd;
          const shzRes = execShizukuCommand(fullCmd);
          if (shzRes !== null) {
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
      <style>{TERMINAL_STYLES}</style>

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
                setExecMode((prev) => (prev === "shizuku" ? "normal" : "shizuku"))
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
              onClick={() =>
                setExecMode((prev) => (prev === "root" ? "normal" : "root"))
              }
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

const TERMINAL_STYLES = `
.md3-term-overlay {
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

.md3-term-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-term-shell {
  width: min(980px, 100%);
  max-width: 100%;
  height: min(86dvh, 780px);
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}

.md3-term-header {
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

.md3-term-header-start {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-term-avatar {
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

.md3-term-title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.md3-term-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.md3-term-subtitle {
  font-size: 11.5px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-term-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.md3-term-root-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 11px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.md3-term-root-chip.is-root {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  border-color: var(--md-sys-color-error);
}

.md3-term-root-chip.is-shizuku {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  border-color: var(--md-sys-color-tertiary);
}

.md3-term-badge--shizuku {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-term-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.md3-term-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-term-icon-btn:disabled {
  opacity: 0.38;
  cursor: default;
}

.md3-term-controls {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-term-cwd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.md3-term-cwd-icon {
  color: var(--md-sys-color-primary);
  flex-shrink: 0;
}

.md3-term-cwd-input {
  flex: 1 1 0;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  outline: none;
}

.md3-term-cwd-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-term-quick-row {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  min-width: 0;
  padding-bottom: 2px;
}

.md3-term-quick-chip {
  flex-shrink: 0;
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.md3-term-quick-chip:hover:not(:disabled) {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-term-quick-chip:disabled {
  opacity: 0.45;
  cursor: wait;
}

.md3-term-transcript {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px;
  background: var(--md-sys-color-surface-container-lowest);
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 12.5px;
  line-height: 1.5;
}

.md3-term-empty {
  margin: auto;
  text-align: center;
  max-width: 420px;
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-sans);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px;
}

.md3-term-empty-icon {
  width: 56px;
  height: 56px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.md3-term-empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.md3-term-empty-desc {
  font-size: 12.5px;
  line-height: 1.5;
}

.md3-term-card {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.md3-term-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.md3-term-card-cmd {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 160px;
  flex-wrap: wrap;
}

.md3-term-prompt {
  font-weight: 700;
  color: var(--md-sys-color-primary);
}

.md3-term-prompt.is-root {
  color: var(--md-sys-color-error);
}

.md3-term-card-cwd {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  word-break: break-all;
}

.md3-term-card-cmd-text {
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  word-break: break-all;
}

.md3-term-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.md3-term-time {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-term-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-full);
}

.md3-term-badge--ok {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-term-badge--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.md3-term-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 9px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.md3-term-stdout {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
  color: var(--md-sys-color-on-surface);
}

.md3-term-stderr {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: color-mix(in srgb, var(--md-sys-color-error-container) 45%, transparent);
  border: 1px solid var(--md-sys-color-error);
  color: var(--md-sys-color-error);
  white-space: pre-wrap;
  word-break: break-word;
}

.md3-term-api-err {
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.md3-term-no-output {
  font-size: 11.5px;
  font-style: italic;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-term-running {
  padding: 8px 12px;
  color: var(--md-sys-color-primary);
  font-size: 12px;
}

.md3-term-input-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.md3-term-input-prompt {
  font-weight: 700;
  font-size: 15px;
  color: var(--md-sys-color-primary);
  flex-shrink: 0;
}

.md3-term-input-prompt.is-root {
  color: var(--md-sys-color-error);
}

.md3-term-input {
  flex: 1 1 0;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  outline: none;
}

.md3-term-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-term-run-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.md3-term-run-btn:disabled {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.6;
  cursor: not-allowed;
}

@media (max-width: 680px) {
  .md3-term-overlay {
    padding: 0;
  }

  .md3-term-shell {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }

  .md3-term-icon-btn {
    min-width: 48px;
    min-height: 48px;
  }

  .md3-term-root-chip {
    min-height: 44px;
  }

  .md3-term-quick-chip {
    min-height: 36px;
  }

  .md3-term-controls {
    padding: 8px 12px;
  }

  .md3-term-transcript {
    padding: 10px 12px;
  }

  .md3-term-input-bar {
    padding: 8px 10px;
  }

  .md3-term-run-btn {
    min-width: 48px;
    min-height: 48px;
  }
}

@media (max-width: 480px) {
  .md3-term-run-label {
    display: none;
  }

  .md3-term-run-btn {
    padding: 0;
  }
}
`;

export default TerminalModal;
