import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { run_shell_command } from "../api";
import type { ShellCommandResult } from "../types";
import { formatApiError } from "../utils/format";

export interface TerminalModalProps {
  currentDir: string;
  rootMode: boolean;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

interface TranscriptEntry {
  id: number;
  command: string;
  cwd: string;
  usedRoot: boolean;
  timestamp: string;
  result: ShellCommandResult | null;
  error: string | null;
}

const QUICK_COMMANDS = ["ls -la", "pwd", "df -h", "uname -a"] as const;

function isVirtualPath(p: string): boolean {
  return /^(zip|apk|net):\/\//i.test(p);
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
  onClose,
  onNotify,
}: TerminalModalProps) {
  const [cwd, setCwd] = useState<string>(() =>
    currentDir && !isVirtualPath(currentDir) ? currentDir : "/",
  );
  const [useRoot, setUseRoot] = useState<boolean>(rootMode);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);

  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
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
      const requestedRoot = useRoot;
      const entryId = entryIdRef.current++;
      const timestamp = nowTimeLabel();

      setRunning(true);
      try {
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
    [cwd, useRoot, running, onNotify],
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
      onNotify("success", "Вывод команды скопирован");
    } catch {
      onNotify("error", "Не удалось скопировать вывод");
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Терминал"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        background: "color-mix(in srgb, var(--md-sys-color-scrim) 72%, transparent)",
      }}
    >
      <div
        style={{
          width: "min(980px, 100%)",
          height: "min(86dvh, 780px)",
          display: "flex",
          flexDirection: "column",
          background: "var(--md-sys-color-surface-container-high)",
          color: "var(--md-sys-color-on-surface)",
          borderRadius: "var(--md-sys-shape-corner-xl)",
          border: "1px solid var(--md-sys-color-outline-variant)",
          boxShadow: "var(--md-sys-elevation-3)",
          overflow: "hidden",
        }}
      >
        {/* Header with Working Directory & Root Toggle */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "14px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderBottom: "1px solid var(--md-sys-color-outline-variant)",
            flexWrap: "wrap",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              minWidth: 0,
              flex: "1 1 280px",
              flexWrap: "wrap",
            }}
          >
            <span
              className="mono"
              style={{
                fontSize: "11px",
                fontWeight: 700,
                padding: "3px 9px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                background: "var(--md-sys-color-primary-container)",
                color: "var(--md-sys-color-on-primary-container)",
              }}
            >
              SHELL
            </span>
            <h2 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700 }}>
              Терминал
            </h2>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                flex: "1 1 200px",
                minWidth: "160px",
              }}
            >
              <span
                style={{
                  fontSize: "11.5px",
                  color: "var(--md-sys-color-on-surface-variant)",
                  flexShrink: 0,
                }}
              >
                Каталог:
              </span>
              <input
                type="text"
                aria-label="Рабочий каталог"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                className="mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: "30px",
                  padding: "0 10px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                  background: "var(--md-sys-color-surface-container-lowest)",
                  color: "var(--md-sys-color-on-surface)",
                  fontSize: "12px",
                  outline: "none",
                }}
              />
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            {/* Root (su) Toggle Chip */}
            <button
              type="button"
              role="switch"
              aria-checked={useRoot}
              onClick={() => setUseRoot((v) => !v)}
              style={{
                height: "34px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: useRoot
                  ? "1.5px solid var(--md-sys-color-error)"
                  : "1px solid var(--md-sys-color-outline-variant)",
                background: useRoot
                  ? "var(--md-sys-color-error-container)"
                  : "var(--md-sys-color-surface-container-highest)",
                color: useRoot
                  ? "var(--md-sys-color-on-error-container)"
                  : "var(--md-sys-color-on-surface)",
                fontSize: "12px",
                fontWeight: 700,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <span>{useRoot ? "●" : "○"}</span>
              <span>Root (su)</span>
            </button>

            <button
              type="button"
              onClick={() => setEntries([])}
              disabled={entries.length === 0}
              style={{
                height: "34px",
                padding: "0 12px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface-variant)",
                opacity: entries.length === 0 ? 0.45 : 1,
                fontSize: "12px",
                fontWeight: 500,
                cursor: entries.length === 0 ? "not-allowed" : "pointer",
              }}
            >
              Очистить
            </button>

            <button
              type="button"
              onClick={onClose}
              style={{
                height: "34px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Закрыть
            </button>
          </div>
        </div>

        {/* Quick Command Chips */}
        <div
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "9px 20px",
            background: "var(--md-sys-color-surface-container-low)",
            borderBottom: "1px solid var(--md-sys-color-outline-variant)",
            overflowX: "auto",
          }}
        >
          <span
            style={{
              fontSize: "11.5px",
              color: "var(--md-sys-color-on-surface-variant)",
              flexShrink: 0,
            }}
          >
            Быстрые команды:
          </span>
          {QUICK_COMMANDS.map((quick) => (
            <button
              key={quick}
              type="button"
              disabled={running}
              onClick={() => void executeCommand(quick)}
              className="mono"
              style={{
                flexShrink: 0,
                height: "28px",
                padding: "0 12px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "var(--md-sys-color-surface-container-high)",
                color: "var(--md-sys-color-primary)",
                fontSize: "12px",
                fontWeight: 600,
                cursor: running ? "wait" : "pointer",
              }}
            >
              {quick}
            </button>
          ))}
        </div>

        {/* Monospace Transcript */}
        <div
          ref={scrollRef}
          className="mono"
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "16px 20px",
            background: "var(--md-sys-color-surface-container-lowest)",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
            fontSize: "12.5px",
            lineHeight: 1.5,
          }}
        >
          {entries.length === 0 ? (
            <div
              style={{
                margin: "auto",
                textAlign: "center",
                maxWidth: "460px",
                color: "var(--md-sys-color-on-surface-variant)",
                fontFamily: "var(--font-sans)",
              }}
            >
              <div style={{ fontSize: "14px", fontWeight: 600, marginBottom: "6px" }}>
                Интерактивная консоль готова
              </div>
              <div style={{ fontSize: "12.5px" }}>
                Введите команду ниже или выберите быструю команду сверху. Используйте клавиши ↑ / ↓ для навигации по истории команд и Ctrl+L для очистки.
              </div>
            </div>
          ) : (
            entries.map((entry) => {
              const exitCode = entry.result?.exit_code;
              const isSuccess = exitCode === 0 && !entry.error;
              return (
                <div
                  key={entry.id}
                  style={{
                    padding: "12px 14px",
                    borderRadius: "var(--md-sys-shape-corner-md)",
                    background: "var(--md-sys-color-surface-container-low)",
                    border: "1px solid var(--md-sys-color-outline-variant)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  {/* Command Header Line */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        minWidth: 0,
                        flexWrap: "wrap",
                      }}
                    >
                      <span
                        style={{
                          fontWeight: 700,
                          color: entry.usedRoot
                            ? "var(--md-sys-color-error)"
                            : "var(--md-sys-color-primary)",
                        }}
                      >
                        {entry.usedRoot ? "root#" : "$"}
                      </span>
                      <span
                        style={{
                          fontSize: "11.5px",
                          color: "var(--md-sys-color-on-surface-variant)",
                        }}
                      >
                        {entry.cwd}
                      </span>
                      <span
                        style={{
                          fontWeight: 700,
                          color: "var(--md-sys-color-on-surface)",
                          wordBreak: "break-all",
                        }}
                      >
                        {entry.command}
                      </span>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        flexShrink: 0,
                      }}
                    >
                      <span
                        style={{
                          fontSize: "11px",
                          color: "var(--md-sys-color-on-surface-variant)",
                        }}
                      >
                        {entry.timestamp}
                      </span>
                      {entry.usedRoot && (
                        <span
                          style={{
                            fontSize: "10.5px",
                            fontWeight: 700,
                            padding: "1px 7px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            background: "var(--md-sys-color-error-container)",
                            color: "var(--md-sys-color-on-error-container)",
                          }}
                        >
                          su
                        </span>
                      )}
                      {exitCode !== undefined && (
                        <span
                          style={{
                            fontSize: "11px",
                            fontWeight: 700,
                            padding: "1px 8px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            background: isSuccess
                              ? "var(--md-sys-color-primary-container)"
                              : "var(--md-sys-color-error-container)",
                            color: isSuccess
                              ? "var(--md-sys-color-on-primary-container)"
                              : "var(--md-sys-color-on-error-container)",
                          }}
                        >
                          exit {exitCode}
                        </span>
                      )}
                      {(entry.result?.stdout ||
                        entry.result?.stderr ||
                        entry.error) && (
                        <button
                          type="button"
                          onClick={() => void handleCopyOutput(entry)}
                          style={{
                            height: "22px",
                            padding: "0 8px",
                            borderRadius: "var(--md-sys-shape-corner-full)",
                            border:
                              "1px solid var(--md-sys-color-outline-variant)",
                            background: "transparent",
                            color: "var(--md-sys-color-on-surface-variant)",
                            fontSize: "10.5px",
                            cursor: "pointer",
                          }}
                        >
                          Копир.
                        </button>
                      )}
                    </div>
                  </div>

                  {/* stdout */}
                  {entry.result?.stdout && (
                    <pre
                      style={{
                        margin: 0,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        color: "var(--md-sys-color-on-surface)",
                      }}
                    >
                      {entry.result.stdout}
                    </pre>
                  )}

                  {/* stderr */}
                  {entry.result?.stderr && (
                    <pre
                      style={{
                        margin: 0,
                        padding: "8px 10px",
                        borderRadius: "var(--md-sys-shape-corner-sm)",
                        background:
                          "color-mix(in srgb, var(--md-sys-color-error-container) 35%, transparent)",
                        border: "1px solid var(--md-sys-color-error)",
                        color: "var(--md-sys-color-error)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {entry.result.stderr}
                    </pre>
                  )}

                  {/* API Error */}
                  {entry.error && (
                    <div
                      style={{
                        padding: "8px 10px",
                        borderRadius: "var(--md-sys-shape-corner-sm)",
                        background: "var(--md-sys-color-error-container)",
                        color: "var(--md-sys-color-on-error-container)",
                      }}
                    >
                      {entry.error}
                    </div>
                  )}

                  {entry.result &&
                    !entry.result.stdout &&
                    !entry.result.stderr && (
                      <div
                        style={{
                          fontSize: "11.5px",
                          fontStyle: "italic",
                          color: "var(--md-sys-color-on-surface-variant)",
                        }}
                      >
                        (пустой вывод)
                      </div>
                    )}
                </div>
              );
            })
          )}

          {running && (
            <div
              style={{
                padding: "8px 12px",
                color: "var(--md-sys-color-primary)",
                fontSize: "12px",
              }}
            >
              Выполнение команды…
            </div>
          )}
        </div>

        {/* Command Input Bar */}
        <form
          onSubmit={handleSubmit}
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: "10px",
            padding: "12px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderTop: "1px solid var(--md-sys-color-outline-variant)",
          }}
        >
          <span
            className="mono"
            style={{
              fontWeight: 700,
              fontSize: "14px",
              color: useRoot
                ? "var(--md-sys-color-error)"
                : "var(--md-sys-color-primary)",
              flexShrink: 0,
            }}
          >
            {useRoot ? "root#" : "$"}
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
            placeholder="Введите shell-команду (↑/↓ — история)…"
            className="mono"
            style={{
              flex: 1,
              minWidth: 0,
              height: "40px",
              padding: "0 12px",
              borderRadius: "var(--md-sys-shape-corner-md)",
              border: "1px solid var(--md-sys-color-outline)",
              background: "var(--md-sys-color-surface-container-lowest)",
              color: "var(--md-sys-color-on-surface)",
              fontSize: "13px",
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={running || !command.trim()}
            style={{
              height: "40px",
              padding: "0 18px",
              borderRadius: "var(--md-sys-shape-corner-full)",
              border: "none",
              background:
                running || !command.trim()
                  ? "var(--md-sys-color-surface-container-highest)"
                  : "var(--md-sys-color-primary)",
              color:
                running || !command.trim()
                  ? "var(--md-sys-color-on-surface-variant)"
                  : "var(--md-sys-color-on-primary)",
              fontSize: "13px",
              fontWeight: 700,
              cursor: running || !command.trim() ? "not-allowed" : "pointer",
              flexShrink: 0,
            }}
          >
            {running ? "…" : "Выполнить"}
          </button>
        </form>
      </div>
    </div>
  );
}

export default TerminalModal;
