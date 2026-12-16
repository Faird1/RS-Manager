import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { read_encoded_text, write_encoded_text } from "../api";
import { CloseIcon, SearchIcon } from "../components/Icons";
import type { EncodedTextDocument } from "../types";
import {
  describeBinaryType,
  formatApiError,
  formatBytes,
  getPathBasename,
} from "../utils/format";

export interface CodeEditorModalProps {
  path: string;
  onClose: () => void;
  onSwitchToHex: (path: string) => void;
  onSaved: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type LineEnding = "LF" | "CRLF";

type SyntaxKind =
  | "xml"
  | "smali"
  | "json"
  | "rust"
  | "js"
  | "shell"
  | "plain";

interface TextMatch {
  start: number;
  end: number;
}

const SUPPORTED_ENCODINGS: readonly { value: string; label: string }[] = [
  { value: "utf-8", label: "UTF-8" },
  { value: "utf-16le", label: "UTF-16 LE" },
  { value: "utf-16be", label: "UTF-16 BE" },
  { value: "windows-1251", label: "Windows-1251" },
  { value: "iso-8859-1", label: "ISO-8859-1" },
];

const MAX_HISTORY = 160;
const LINE_HEIGHT_PX = 20;

function normalizeEncoding(raw: string | null | undefined): string {
  const lower = (raw ?? "utf-8").trim().toLowerCase();
  if (lower === "utf8") return "utf-8";
  if (lower === "cp1251" || lower === "win1251") return "windows-1251";
  if (lower === "latin1" || lower === "latin-1") return "iso-8859-1";
  if (SUPPORTED_ENCODINGS.some((e) => e.value === lower)) {
    return lower;
  }
  return "utf-8";
}

function normalizeLineEnding(raw: string | null | undefined): LineEnding {
  const v = (raw ?? "LF").trim().toUpperCase();
  if (v === "CRLF" || raw === "\r\n") return "CRLF";
  return "LF";
}

function resolveSyntax(
  backendSyntax: string | null | undefined,
  fileName: string,
): { kind: SyntaxKind; label: string } {
  const s = (backendSyntax ?? "").trim().toLowerCase();
  const extIdx = fileName.lastIndexOf(".");
  const ext = extIdx >= 0 ? fileName.slice(extIdx + 1).toLowerCase() : "";
  const hint = s && s !== "plain" && s !== "text" && s !== "unknown" ? s : ext;

  if (
    hint === "xml" ||
    hint === "axml" ||
    hint === "html" ||
    hint === "htm" ||
    hint === "svg" ||
    hint === "plist" ||
    hint === "manifest"
  ) {
    return { kind: "xml", label: hint === "axml" ? "AXML" : hint.toUpperCase() };
  }
  if (hint === "smali") {
    return { kind: "smali", label: "SMALI" };
  }
  if (hint === "json" || hint === "jsonc" || hint === "arb") {
    return { kind: "json", label: "JSON" };
  }
  if (hint === "rust" || hint === "rs") {
    return { kind: "rust", label: "RUST" };
  }
  if (
    hint === "js" ||
    hint === "jsx" ||
    hint === "mjs" ||
    hint === "cjs" ||
    hint === "javascript"
  ) {
    return { kind: "js", label: "JS" };
  }
  if (hint === "ts" || hint === "tsx" || hint === "typescript") {
    return { kind: "js", label: "TS" };
  }
  if (
    hint === "sh" ||
    hint === "bash" ||
    hint === "zsh" ||
    hint === "shell" ||
    hint === "shellscript"
  ) {
    return { kind: "shell", label: "SHELL" };
  }
  if (hint) {
    return { kind: "plain", label: hint.toUpperCase() };
  }
  return { kind: "plain", label: "TEXT" };
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchRegex(
  query: string,
  useRegex: boolean,
  matchCase: boolean,
): { regex: RegExp | null; error: string | null } {
  if (!query) return { regex: null, error: null };
  const flags = matchCase ? "g" : "gi";
  try {
    const source = useRegex ? query : escapeRegExp(query);
    return { regex: new RegExp(source, flags), error: null };
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : "Некорректное регулярное выражение",
    };
  }
}

function findAllMatches(content: string, regex: RegExp | null): TextMatch[] {
  if (!regex || !content) return [];
  const matches: TextMatch[] = [];
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  const maxMatches = 5000;
  while ((m = regex.exec(content)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    matches.push({ start, end });
    if (m[0].length === 0) {
      regex.lastIndex += 1;
    }
    if (matches.length >= maxMatches) {
      break;
    }
  }
  return matches;
}

type TokenClass =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "tag"
  | "attr"
  | "directive"
  | "opcode"
  | "type";

interface Token {
  text: string;
  kind: TokenClass;
}

const RUST_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "const",
  "continue",
  "crate",
  "dyn",
  "else",
  "enum",
  "extern",
  "false",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "pub",
  "ref",
  "return",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "trait",
  "true",
  "type",
  "unsafe",
  "use",
  "where",
  "while",
]);

const JS_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
]);

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "function",
  "select",
  "local",
  "export",
  "readonly",
  "return",
  "exit",
  "set",
  "unset",
  "shift",
  "true",
  "false",
  "echo",
  "printf",
]);

const SMALI_OPCODES = new Set([
  "nop",
  "move",
  "move-wide",
  "move-object",
  "move-result",
  "move-result-wide",
  "move-result-object",
  "move-exception",
  "return-void",
  "return",
  "return-wide",
  "return-object",
  "const",
  "const/4",
  "const/16",
  "const/high16",
  "const-wide",
  "const-wide/16",
  "const-wide/32",
  "const-string",
  "const-string/jumbo",
  "const-class",
  "monitor-enter",
  "monitor-exit",
  "check-cast",
  "instance-of",
  "array-length",
  "new-instance",
  "new-array",
  "filled-new-array",
  "throw",
  "goto",
  "goto/16",
  "goto/32",
  "packed-switch",
  "sparse-switch",
  "if-eq",
  "if-ne",
  "if-lt",
  "if-ge",
  "if-gt",
  "if-le",
  "if-eqz",
  "if-nez",
  "if-ltz",
  "if-gez",
  "if-gtz",
  "if-lez",
  "aget",
  "aget-object",
  "aput",
  "aput-object",
  "iget",
  "iget-object",
  "iget-boolean",
  "iput",
  "iput-object",
  "iput-boolean",
  "sget",
  "sget-object",
  "sget-boolean",
  "sput",
  "sput-object",
  "sput-boolean",
  "invoke-virtual",
  "invoke-super",
  "invoke-direct",
  "invoke-static",
  "invoke-interface",
  "invoke-virtual/range",
  "invoke-direct/range",
  "invoke-static/range",
  "invoke-interface/range",
  "add-int",
  "sub-int",
  "mul-int",
  "div-int",
]);

function tokenizeLine(line: string, syntax: SyntaxKind): Token[] {
  if (!line || syntax === "plain") {
    return [{ text: line, kind: "plain" }];
  }

  if (syntax === "xml") {
    const tokens: Token[] = [];
    const xmlRe =
      /(<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[\w:.-]+|\/?>|[\w:.-]+(?=\s*=)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|&[a-zA-Z0-9#]+;)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = xmlRe.exec(line)) !== null) {
      if (m.index > last) {
        tokens.push({ text: line.slice(last, m.index), kind: "plain" });
      }
      const val = m[0];
      let kind: TokenClass = "plain";
      if (val.startsWith("<!--") || val.startsWith("<?")) kind = "comment";
      else if (val.startsWith("<") || val === ">" || val === "/>") kind = "tag";
      else if (val.startsWith('"') || val.startsWith("'")) kind = "string";
      else if (val.startsWith("&")) kind = "number";
      else kind = "attr";
      tokens.push({ text: val, kind });
      last = m.index + val.length;
    }
    if (last < line.length) {
      tokens.push({ text: line.slice(last), kind: "plain" });
    }
    return tokens;
  }

  if (syntax === "smali") {
    const tokens: Token[] = [];
    const smaliRe =
      /(#.*$|"(?:[^"\\]|\\.)*"|\.[a-z-]+|L[\w/$]+;|:[a-zA-Z0-9_]+|\b[vp]\d+\b|-?0x[0-9a-fA-F]+\b|\b-?\d+\b|[a-z][a-z0-9/-]+)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = smaliRe.exec(line)) !== null) {
      if (m.index > last) {
        tokens.push({ text: line.slice(last, m.index), kind: "plain" });
      }
      const val = m[0];
      let kind: TokenClass = "plain";
      if (val.startsWith("#")) kind = "comment";
      else if (val.startsWith('"')) kind = "string";
      else if (val.startsWith(".")) kind = "directive";
      else if (val.startsWith("L") && val.endsWith(";")) kind = "type";
      else if (val.startsWith(":")) kind = "attr";
      else if (/^[vp]\d+$/.test(val)) kind = "keyword";
      else if (/^-?(0x[0-9a-fA-F]+|\d+)$/.test(val)) kind = "number";
      else if (SMALI_OPCODES.has(val)) kind = "opcode";
      tokens.push({ text: val, kind });
      last = m.index + val.length;
    }
    if (last < line.length) {
      tokens.push({ text: line.slice(last), kind: "plain" });
    }
    return tokens;
  }

  if (syntax === "json") {
    const tokens: Token[] = [];
    const jsonRe =
      /("(?:[^"\\]|\\.)*"\s*(?=:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = jsonRe.exec(line)) !== null) {
      if (m.index > last) {
        tokens.push({ text: line.slice(last, m.index), kind: "plain" });
      }
      const val = m[0];
      let kind: TokenClass = "plain";
      if (val.startsWith('"')) {
        const after = line.slice(m.index + val.length);
        kind = after.startsWith(":") ? "attr" : "string";
      } else if (val === "true" || val === "false" || val === "null") {
        kind = "keyword";
      } else {
        kind = "number";
      }
      tokens.push({ text: val, kind });
      last = m.index + val.length;
    }
    if (last < line.length) {
      tokens.push({ text: line.slice(last), kind: "plain" });
    }
    return tokens;
  }

  if (syntax === "shell") {
    const tokens: Token[] = [];
    const shRe =
      /(#.*$|"(?:[^"\\]|\\.)*"|'[^']*'|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9?@#*$!-]|\s--?[a-zA-Z0-9_-]+|\b\d+\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = shRe.exec(line)) !== null) {
      if (m.index > last) {
        tokens.push({ text: line.slice(last, m.index), kind: "plain" });
      }
      const val = m[0];
      let kind: TokenClass = "plain";
      if (val.startsWith("#")) kind = "comment";
      else if (val.startsWith('"') || val.startsWith("'")) kind = "string";
      else if (val.startsWith("$")) kind = "attr";
      else if (val.trimStart().startsWith("-")) kind = "opcode";
      else if (/^\d+$/.test(val)) kind = "number";
      else if (SHELL_KEYWORDS.has(val)) kind = "keyword";
      tokens.push({ text: val, kind });
      last = m.index + val.length;
    }
    if (last < line.length) {
      tokens.push({ text: line.slice(last), kind: "plain" });
    }
    return tokens;
  }

  // Rust / JS / TS
  const isRust = syntax === "rust";
  const keywords = isRust ? RUST_KEYWORDS : JS_KEYWORDS;
  const codeRe = isRust
    ? /(\/\/.*$|\/\*[\s\S]*?\*\/|#\[[^\]]*\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)'|\b[a-z_][a-z0-9_]*!|\b0x[0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.[\d_]+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_][A-Za-z0-9_]*\b)/g
    : /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b0x[0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.[\d_]+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_$][A-Za-z0-9_$]*\b)/g;

  const tokens: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ text: line.slice(last, m.index), kind: "plain" });
    }
    const val = m[0];
    let kind: TokenClass = "plain";
    if (val.startsWith("//") || val.startsWith("/*")) kind = "comment";
    else if (isRust && val.startsWith("#[")) kind = "directive";
    else if (val.startsWith('"') || val.startsWith("'") || val.startsWith("`")) {
      kind = "string";
    } else if (isRust && val.endsWith("!")) kind = "opcode";
    else if (/^(0x[0-9a-fA-F_]+|\d)/.test(val)) kind = "number";
    else if (keywords.has(val)) kind = "keyword";
    else if (/^[A-Z]/.test(val)) kind = "type";
    tokens.push({ text: val, kind });
    last = m.index + val.length;
  }
  if (last < line.length) {
    tokens.push({ text: line.slice(last), kind: "plain" });
  }
  return tokens;
}

function renderLineWithOptionalHighlights(
  line: string,
  syntax: SyntaxKind,
  lineStartOffset: number,
  matches: TextMatch[],
  activeMatchIndex: number,
): ReactNode {
  if (!line) return "\u00A0";

  const lineEndOffset = lineStartOffset + line.length;
  const lineMatches: { start: number; end: number; isActive: boolean }[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (m.end <= lineStartOffset) continue;
    if (m.start >= lineEndOffset) break;
    lineMatches.push({
      start: Math.max(0, m.start - lineStartOffset),
      end: Math.min(line.length, m.end - lineStartOffset),
      isActive: i === activeMatchIndex,
    });
  }

  const tokens = tokenizeLine(line, syntax);

  if (lineMatches.length === 0) {
    return tokens.map((t, idx) =>
      t.kind === "plain" ? (
        <span key={idx}>{t.text}</span>
      ) : (
        <span key={idx} className={`md3-code-tok--${t.kind}`}>
          {t.text}
        </span>
      ),
    );
  }

  // Split tokens across search match boundaries
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let keyCounter = 0;
  for (const tok of tokens) {
    const tokStart = cursor;
    const tokEnd = cursor + tok.text.length;
    cursor = tokEnd;

    let pos = tokStart;
    for (const lm of lineMatches) {
      if (lm.end <= pos) continue;
      if (lm.start >= tokEnd) break;

      if (lm.start > pos) {
        const chunk = tok.text.slice(pos - tokStart, lm.start - tokStart);
        nodes.push(
          <span key={keyCounter++} className={tok.kind === "plain" ? undefined : `md3-code-tok--${tok.kind}`}>
            {chunk}
          </span>,
        );
      }

      const hiStart = Math.max(pos, lm.start);
      const hiEnd = Math.min(tokEnd, lm.end);
      const hiChunk = tok.text.slice(hiStart - tokStart, hiEnd - tokStart);
      nodes.push(
        <mark
          key={keyCounter++}
          className={lm.isActive ? "md3-code-mark md3-code-mark--active" : "md3-code-mark"}
        >
          {hiChunk}
        </mark>,
      );
      pos = hiEnd;
    }

    if (pos < tokEnd) {
      const rest = tok.text.slice(pos - tokStart);
      nodes.push(
        <span key={keyCounter++} className={tok.kind === "plain" ? undefined : `md3-code-tok--${tok.kind}`}>
          {rest}
        </span>,
      );
    }
  }
  return nodes;
}

export function CodeEditorModal({
  path,
  onClose,
  onSwitchToHex,
  onSaved,
  onNotify,
}: CodeEditorModalProps) {
  const [doc, setDoc] = useState<EncodedTextDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [encoding, setEncoding] = useState<string>("utf-8");
  const [savedEncoding, setSavedEncoding] = useState<string>("utf-8");
  const [lineEnding, setLineEnding] = useState<LineEnding>("LF");
  const [savedLineEnding, setSavedLineEnding] = useState<LineEnding>("LF");

  const [content, setContent] = useState<string>("");
  const [savedContent, setSavedContent] = useState<string>("");

  // Undo / Redo stack (atomic state to avoid nested setState)
  const [historyState, setHistoryState] = useState<{
    stack: string[];
    index: number;
  }>({ stack: [""], index: 0 });
  const lastTypingCommitRef = useRef<number>(0);

  // View & Find/Replace state
  const [previewMode, setPreviewMode] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);

  // Guard states
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmTruncatedSave, setConfirmTruncatedSave] = useState(false);
  const [pendingReloadEncoding, setPendingReloadEncoding] = useState<string | null>(null);

  // Cursor info
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
    line: 1,
    col: 1,
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const loadFile = useCallback(
    async (targetEncoding: string | null) => {
      setLoading(true);
      setLoadError(null);
      setConfirmDiscard(false);
      setConfirmTruncatedSave(false);
      setPendingReloadEncoding(null);
      try {
        const loaded = await read_encoded_text(path, targetEncoding);
        const normEnc = normalizeEncoding(targetEncoding ?? loaded.encoding);
        const normLe = normalizeLineEnding(loaded.line_ending);
        setDoc(loaded);
        setEncoding(normEnc);
        setSavedEncoding(normEnc);
        setLineEnding(normLe);
        setSavedLineEnding(normLe);
        setContent(loaded.content);
        setSavedContent(loaded.content);
        setHistoryState({ stack: [loaded.content], index: 0 });
        setCursorPos({ line: 1, col: 1 });
        lastTypingCommitRef.current = 0;
      } catch (err) {
        const msg = formatApiError(err);
        setLoadError(msg);
        onNotify("error", `Не удалось открыть файл: ${msg}`);
      } finally {
        setLoading(false);
      }
    },
    [path, onNotify],
  );

  useEffect(() => {
    void loadFile(null);
  }, [loadFile]);

  const fileName = doc?.name || getPathBasename(path);
  const syntaxInfo = useMemo(
    () => resolveSyntax(doc?.syntax, fileName),
    [doc?.syntax, fileName],
  );

  const isDirty = useMemo(() => {
    if (!doc || doc.is_binary) return false;
    return (
      content !== savedContent ||
      encoding !== savedEncoding ||
      lineEnding !== savedLineEnding
    );
  }, [doc, content, savedContent, encoding, savedEncoding, lineEnding, savedLineEnding]);

  const lines = useMemo(() => content.split("\n"), [content]);
  const lineOffsets = useMemo(() => {
    const offsets: number[] = new Array(lines.length);
    let acc = 0;
    for (let i = 0; i < lines.length; i += 1) {
      offsets[i] = acc;
      acc += lines[i].length + 1;
    }
    return offsets;
  }, [lines]);

  const { regex: searchRegex, error: regexError } = useMemo(
    () => buildSearchRegex(findQuery, useRegex, matchCase),
    [findQuery, useRegex, matchCase],
  );

  const matches = useMemo(
    () => findAllMatches(content, searchRegex),
    [content, searchRegex],
  );

  useEffect(() => {
    if (matches.length === 0) {
      setActiveMatchIndex(0);
    } else if (activeMatchIndex >= matches.length) {
      setActiveMatchIndex(0);
    }
  }, [matches.length, activeMatchIndex]);

  const pushHistoryValue = useCallback(
    (nextValue: string, coalesceTyping: boolean) => {
      const now = Date.now();
      setContent(nextValue);
      setHistoryState((prev) => {
        const head = prev.stack.slice(0, prev.index + 1);
        const last = head[head.length - 1];
        if (last === nextValue) return prev;

        const isBurst =
          coalesceTyping &&
          head.length > 1 &&
          now - lastTypingCommitRef.current < 450 &&
          Math.abs(nextValue.length - last.length) <= 2 &&
          !nextValue.endsWith("\n");

        lastTypingCommitRef.current = now;

        if (isBurst) {
          const updated = [...head];
          updated[updated.length - 1] = nextValue;
          return { stack: updated, index: updated.length - 1 };
        }

        const next = [...head, nextValue];
        if (next.length > MAX_HISTORY) {
          const trimmed = next.slice(next.length - MAX_HISTORY);
          return { stack: trimmed, index: trimmed.length - 1 };
        }
        return { stack: next, index: next.length - 1 };
      });
    },
    [],
  );

  const canUndo = historyState.index > 0;
  const canRedo = historyState.index < historyState.stack.length - 1;

  const handleUndo = useCallback(() => {
    if (historyState.index <= 0) return;
    const nextIdx = historyState.index - 1;
    const nextText = historyState.stack[nextIdx];
    setHistoryState((prev) => ({
      stack: prev.stack,
      index: Math.max(0, prev.index - 1),
    }));
    setContent(nextText);
    lastTypingCommitRef.current = 0;
  }, [historyState]);

  const handleRedo = useCallback(() => {
    if (historyState.index >= historyState.stack.length - 1) return;
    const nextIdx = historyState.index + 1;
    const nextText = historyState.stack[nextIdx];
    setHistoryState((prev) => ({
      stack: prev.stack,
      index: Math.min(prev.stack.length - 1, prev.index + 1),
    }));
    setContent(nextText);
    lastTypingCommitRef.current = 0;
  }, [historyState]);

  const handleEncodingChange = (nextEnc: string) => {
    if (nextEnc === encoding) return;
    if (isDirty) {
      setPendingReloadEncoding(nextEnc);
      return;
    }
    void loadFile(nextEnc);
  };

  const scrollToMatch = useCallback(
    (index: number) => {
      if (matches.length === 0) return;
      const clamped = ((index % matches.length) + matches.length) % matches.length;
      setActiveMatchIndex(clamped);
      const target = matches[clamped];

      if (previewMode) {
        requestAnimationFrame(() => {
          const activeMark = previewScrollRef.current?.querySelector(
            ".md3-code-mark--active",
          );
          if (activeMark instanceof HTMLElement) {
            activeMark.scrollIntoView({ block: "center", behavior: "smooth" });
          }
        });
        return;
      }

      const ta = textareaRef.current;
      if (!ta) return;

      ta.focus();
      ta.setSelectionRange(target.start, target.end);
      const precedingLines = content.slice(0, target.start).split("\n").length - 1;
      const targetScroll = Math.max(0, precedingLines * LINE_HEIGHT_PX - ta.clientHeight / 3);
      ta.scrollTop = targetScroll;
      if (gutterRef.current) {
        gutterRef.current.scrollTop = targetScroll;
      }
    },
    [matches, content, previewMode],
  );

  const handleReplaceCurrent = () => {
    if (!searchRegex || matches.length === 0) return;
    const idx = Math.min(activeMatchIndex, matches.length - 1);
    const target = matches[idx];
    const matchedSlice = content.slice(target.start, target.end);
    let replacement = replaceQuery;
    if (useRegex) {
      try {
        const singleRe = new RegExp(
          searchRegex.source,
          matchCase ? "" : "i",
        );
        replacement = matchedSlice.replace(singleRe, replaceQuery);
      } catch {
        replacement = replaceQuery;
      }
    }
    const nextContent =
      content.slice(0, target.start) + replacement + content.slice(target.end);
    pushHistoryValue(nextContent, false);
    if (textareaRef.current && !previewMode) {
      const caret = target.start + replacement.length;
      requestAnimationFrame(() => {
        textareaRef.current?.setSelectionRange(caret, caret);
      });
    }
  };

  const handleReplaceAll = () => {
    if (!searchRegex || matches.length === 0) return;
    const count = matches.length;
    const nextContent = useRegex
      ? content.replace(searchRegex, replaceQuery)
      : content.replace(searchRegex, () => replaceQuery);
    pushHistoryValue(nextContent, false);
    onNotify("info", `Выполнено замен: ${count}`);
  };

  const triggerSave = useCallback(async () => {
    if (!doc || doc.is_binary || saving) return;
    if (doc.truncated && !confirmTruncatedSave) {
      setConfirmTruncatedSave(true);
      return;
    }
    setConfirmTruncatedSave(false);
    setSaving(true);
    try {
      const updatedEntry = await write_encoded_text(
        path,
        content,
        encoding,
        lineEnding,
      );
      setSavedContent(content);
      setSavedEncoding(encoding);
      setSavedLineEnding(lineEnding);
      setDoc((prev) =>
        prev
          ? {
              ...prev,
              content,
              encoding,
              line_ending: lineEnding,
              size: updatedEntry.size,
              truncated: false,
            }
          : prev,
      );
      onSaved();
      onNotify("success", `Файл «${fileName}» сохранён (${encoding.toUpperCase()}, ${lineEnding})`);
    } catch (err) {
      onNotify("error", `Ошибка сохранения: ${formatApiError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [
    doc,
    saving,
    confirmTruncatedSave,
    path,
    content,
    encoding,
    lineEnding,
    onSaved,
    onNotify,
    fileName,
  ]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [saving, isDirty, onClose]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmDiscard) {
          setConfirmDiscard(false);
        } else if (confirmTruncatedSave) {
          setConfirmTruncatedSave(false);
        } else if (pendingReloadEncoding) {
          setPendingReloadEncoding(null);
        } else if (findOpen) {
          setFindOpen(false);
        } else {
          requestClose();
        }
      } else if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void triggerSave();
      } else if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      } else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (document.activeElement === textareaRef.current) {
          e.preventDefault();
          handleUndo();
        }
      } else if (
        mod &&
        (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))
      ) {
        if (document.activeElement === textareaRef.current) {
          e.preventDefault();
          handleRedo();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    confirmDiscard,
    confirmTruncatedSave,
    pendingReloadEncoding,
    findOpen,
    requestClose,
    triggerSave,
    handleUndo,
    handleRedo,
  ]);

  const updateCursorStats = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    const pos = ta.selectionStart ?? 0;
    const before = content.slice(0, pos);
    const lastNl = before.lastIndexOf("\n");
    const line = before.split("\n").length;
    const col = lastNl === -1 ? pos + 1 : pos - lastNl;
    setCursorPos({ line, col });
  };

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const ta = e.currentTarget;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const indent = "  ";
      const next = content.slice(0, start) + indent + content.slice(end);
      pushHistoryValue(next, false);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = start + indent.length;
        updateCursorStats();
      });
    }
  };

  const handleTextareaScroll = () => {
    if (textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  const toggleFindBar = () => {
    setFindOpen((prev) => {
      const next = !prev;
      if (next) {
        requestAnimationFrame(() => findInputRef.current?.focus());
      }
      return next;
    });
  };

  return (
    <div
      className="md3-code-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Редактор кода: ${fileName}`}
    >
      <style>{CODE_EDITOR_STYLES}</style>

      <div className="md3-code-shell">
        {/* Top App Bar */}
        <header className="md3-code-header">
          <div className="md3-code-title-area">
            <div className="md3-code-title-row">
              <h2 className="md3-code-title" title={fileName}>
                {fileName}
              </h2>
              {doc && !doc.is_binary && (
                <span
                  className={`md3-code-pill ${
                    isDirty ? "md3-code-pill--dirty" : "md3-code-pill--clean"
                  }`}
                >
                  {isDirty ? "● Изменён" : "✓ Сохранён"}
                </span>
              )}
              {doc && (
                <span className="md3-code-pill md3-code-pill--syntax">
                  {doc.is_binary ? "BINARY" : syntaxInfo.label}
                </span>
              )}
            </div>
            <div className="md3-code-subtitle mono" title={path}>
              <span>{path}</span>
              {doc && (
                <span className="md3-code-size">
                  {formatBytes(doc.size)}
                </span>
              )}
            </div>
          </div>

          <div className="md3-code-controls">
            {doc && !doc.is_binary && (
              <>
                <select
                  className="md3-code-select mono"
                  aria-label="Кодировка файла"
                  value={encoding}
                  disabled={loading || saving}
                  onChange={(e) => handleEncodingChange(e.target.value)}
                >
                  {SUPPORTED_ENCODINGS.map((enc) => (
                    <option key={enc.value} value={enc.value}>
                      {enc.label}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  className="md3-code-tonal-btn mono"
                  title="Переключить перенос строк (LF / CRLF)"
                  disabled={loading || saving}
                  onClick={() =>
                    setLineEnding((prev) => (prev === "LF" ? "CRLF" : "LF"))
                  }
                >
                  {lineEnding}
                </button>

                <div className="md3-code-btn-group" role="group" aria-label="История правок">
                  <button
                    type="button"
                    className="md3-code-icon-btn"
                    title="Отменить (Ctrl+Z)"
                    aria-label="Отменить"
                    disabled={!canUndo || saving}
                    onClick={handleUndo}
                  >
                    <UndoSvg />
                  </button>
                  <button
                    type="button"
                    className="md3-code-icon-btn"
                    title="Повторить (Ctrl+Y)"
                    aria-label="Повторить"
                    disabled={!canRedo || saving}
                    onClick={handleRedo}
                  >
                    <RedoSvg />
                  </button>
                </div>

                <button
                  type="button"
                  className={`md3-code-tonal-btn ${findOpen ? "is-active" : ""}`}
                  title="Найти и заменить (Ctrl+F)"
                  onClick={toggleFindBar}
                >
                  <SearchIcon size={14} />
                  <span>Поиск</span>
                </button>

                <button
                  type="button"
                  className={`md3-code-tonal-btn ${previewMode ? "is-active" : ""}`}
                  title="Переключить режим подсветки синтаксиса (только чтение)"
                  onClick={() => setPreviewMode((prev) => !prev)}
                >
                  {previewMode ? "Редактор" : "Подсветка"}
                </button>
              </>
            )}

            <button
              type="button"
              className="md3-code-outlined-btn mono"
              title="Открыть файл в HEX-редакторе"
              disabled={saving}
              onClick={() => onSwitchToHex(path)}
            >
              HEX
            </button>

            {doc && !doc.is_binary && (
              <button
                type="button"
                className="md3-code-filled-btn"
                disabled={saving || loading || !isDirty}
                onClick={() => void triggerSave()}
              >
                {saving ? "Сохранение…" : "Сохранить"}
              </button>
            )}

            <button
              type="button"
              className="md3-code-icon-btn"
              aria-label="Закрыть редактор"
              title="Закрыть (Esc)"
              disabled={saving}
              onClick={requestClose}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </header>

        {/* Collapsible Find & Replace Bar */}
        {findOpen && doc && !doc.is_binary && (
          <div className="md3-code-findbar" role="region" aria-label="Поиск и замена">
            <div className="md3-code-find-row">
              <div className="md3-code-find-field">
                <input
                  ref={findInputRef}
                  type="text"
                  className="md3-code-input mono"
                  placeholder="Найти…"
                  value={findQuery}
                  onChange={(e) => {
                    setFindQuery(e.target.value);
                    setActiveMatchIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      scrollToMatch(
                        e.shiftKey ? activeMatchIndex - 1 : activeMatchIndex + 1,
                      );
                    }
                  }}
                />
                <button
                  type="button"
                  className={`md3-code-chip ${useRegex ? "is-active" : ""}`}
                  title="Регулярное выражение (Regex)"
                  onClick={() => setUseRegex((v) => !v)}
                >
                  .*
                </button>
                <button
                  type="button"
                  className={`md3-code-chip ${matchCase ? "is-active" : ""}`}
                  title="Учитывать регистр"
                  onClick={() => setMatchCase((v) => !v)}
                >
                  Aa
                </button>
              </div>

              <div className="md3-code-find-nav">
                <span
                  className={`md3-code-match-count mono ${
                    regexError ? "is-error" : ""
                  }`}
                  title={regexError ?? undefined}
                >
                  {regexError
                    ? "Ошибка Regex"
                    : findQuery
                      ? matches.length > 0
                        ? `${activeMatchIndex + 1} / ${matches.length}`
                        : "0 совп."
                      : "—"}
                </span>
                <button
                  type="button"
                  className="md3-code-icon-btn"
                  title="Предыдущее совпадение"
                  aria-label="Предыдущее совпадение"
                  disabled={matches.length === 0}
                  onClick={() => scrollToMatch(activeMatchIndex - 1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="md3-code-icon-btn"
                  title="Следующее совпадение"
                  aria-label="Следующее совпадение"
                  disabled={matches.length === 0}
                  onClick={() => scrollToMatch(activeMatchIndex + 1)}
                >
                  ↓
                </button>
              </div>
            </div>

            <div className="md3-code-find-row">
              <div className="md3-code-find-field">
                <input
                  type="text"
                  className="md3-code-input mono"
                  placeholder="Заменить на…"
                  value={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.value)}
                />
              </div>
              <div className="md3-code-find-actions">
                <button
                  type="button"
                  className="md3-code-tonal-btn"
                  disabled={matches.length === 0 || saving}
                  onClick={handleReplaceCurrent}
                >
                  Заменить
                </button>
                <button
                  type="button"
                  className="md3-code-tonal-btn"
                  disabled={matches.length === 0 || saving}
                  onClick={handleReplaceAll}
                >
                  Заменить все
                </button>
                <button
                  type="button"
                  className="md3-code-icon-btn"
                  aria-label="Скрыть панель поиска"
                  onClick={() => setFindOpen(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Warning & Confirmation Banners */}
        {doc?.truncated && !doc.is_binary && (
          <div className="md3-code-banner md3-code-banner--warn" role="alert">
            <span>
              Файл был обрезан из-за большого размера. Показана начальная часть файла.
            </span>
          </div>
        )}

        {confirmDiscard && (
          <div className="md3-code-banner md3-code-banner--error" role="alert">
            <span>Есть несохранённые изменения. Закрыть редактор без сохранения?</span>
            <div className="md3-code-banner-actions">
              <button
                type="button"
                className="md3-code-tonal-btn"
                onClick={() => setConfirmDiscard(false)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-code-danger-btn"
                onClick={onClose}
              >
                Закрыть без сохранения
              </button>
            </div>
          </div>
        )}

        {confirmTruncatedSave && (
          <div className="md3-code-banner md3-code-banner--error" role="alert">
            <span>
              Файл был обрезан при загрузке. Сохранение перезапишет его только
              текущим текстом. Продолжить?
            </span>
            <div className="md3-code-banner-actions">
              <button
                type="button"
                className="md3-code-tonal-btn"
                onClick={() => setConfirmTruncatedSave(false)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-code-danger-btn"
                onClick={() => void triggerSave()}
              >
                Перезаписать
              </button>
            </div>
          </div>
        )}

        {pendingReloadEncoding && (
          <div className="md3-code-banner md3-code-banner--warn" role="alert">
            <span>
              Есть несохранённые правки. Переоткрыть файл в кодировке{" "}
              <strong>{pendingReloadEncoding.toUpperCase()}</strong> (текущие
              изменения будут потеряны) или просто сменить кодировку для сохранения?
            </span>
            <div className="md3-code-banner-actions">
              <button
                type="button"
                className="md3-code-tonal-btn"
                onClick={() => setPendingReloadEncoding(null)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="md3-code-tonal-btn"
                onClick={() => {
                  setEncoding(pendingReloadEncoding);
                  setPendingReloadEncoding(null);
                }}
              >
                Только для сохранения
              </button>
              <button
                type="button"
                className="md3-code-danger-btn"
                onClick={() => {
                  const target = pendingReloadEncoding;
                  setPendingReloadEncoding(null);
                  void loadFile(target);
                }}
              >
                Переоткрыть с диска
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace */}
        <main className="md3-code-body">
          {loading && (
            <div className="md3-code-state">
              <div className="md3-code-spinner" aria-hidden="true" />
              <span>Чтение файла…</span>
            </div>
          )}

          {!loading && loadError && (
            <div className="md3-code-state md3-code-state--error">
              <p>{loadError}</p>
              <div className="md3-code-banner-actions">
                <button
                  type="button"
                  className="md3-code-tonal-btn"
                  onClick={() => void loadFile(encoding)}
                >
                  Повторить
                </button>
                <button
                  type="button"
                  className="md3-code-outlined-btn"
                  onClick={() => onSwitchToHex(path)}
                >
                  Открыть в HEX-редакторе
                </button>
              </div>
            </div>
          )}

          {/* Binary File Graceful Fallback */}
          {!loading && !loadError && doc && doc.is_binary && (
            <div className="md3-code-binary-wrap">
              <div className="md3-code-binary-card">
                <div className="md3-code-binary-badge">Бинарный файл</div>
                <h3 className="md3-code-binary-heading">
                  Текстовое редактирование недоступно для «{doc.name}»
                </h3>
                <p className="md3-code-binary-desc">
                  Обнаружены бинарные данные ({describeBinaryType(doc.name)},{" "}
                  {formatBytes(doc.size)}). Для безопасного просмотра и побайтового
                  патчинга откройте файл в встроенном HEX-редакторе.
                </p>
                <div className="md3-code-binary-meta mono">
                  <div>
                    <span>Путь:</span> <strong>{doc.path}</strong>
                  </div>
                  <div>
                    <span>Размер:</span>{" "}
                    <strong>{doc.size.toLocaleString("ru-RU")} Б</strong>
                  </div>
                </div>
                <div className="md3-code-binary-actions">
                  <button
                    type="button"
                    className="md3-code-filled-btn"
                    onClick={() => onSwitchToHex(path)}
                  >
                    Открыть в HEX-редакторе
                  </button>
                  <button
                    type="button"
                    className="md3-code-outlined-btn"
                    onClick={onClose}
                  >
                    Закрыть
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Synchronized Code Editor */}
          {!loading && !loadError && doc && !doc.is_binary && !previewMode && (
            <div className="md3-code-editor-surface">
              <div
                ref={gutterRef}
                className="md3-code-gutter mono"
                aria-hidden="true"
              >
                {lines.map((_, idx) => (
                  <div
                    key={idx}
                    className={`md3-code-gutter-line ${
                      cursorPos.line === idx + 1 ? "is-current" : ""
                    }`}
                  >
                    {idx + 1}
                  </div>
                ))}
              </div>
              <textarea
                ref={textareaRef}
                className="md3-code-textarea mono"
                value={content}
                onChange={(e) => {
                  pushHistoryValue(e.target.value, true);
                  requestAnimationFrame(updateCursorStats);
                }}
                onScroll={handleTextareaScroll}
                onKeyDown={handleTextareaKeyDown}
                onClick={updateCursorStats}
                onKeyUp={updateCursorStats}
                onSelect={updateCursorStats}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                wrap="off"
                disabled={saving}
                aria-label="Текстовый редактор кода"
              />
            </div>
          )}

          {/* Read-Only Syntax-Highlighted Preview */}
          {!loading && !loadError && doc && !doc.is_binary && previewMode && (
            <div className="md3-code-preview-surface mono">
              <div className="md3-code-preview-banner">
                <span>
                  Режим подсветки синтаксиса ({syntaxInfo.label}) — только чтение
                </span>
                <button
                  type="button"
                  className="md3-code-chip is-active"
                  onClick={() => setPreviewMode(false)}
                >
                  Вернуться к редактированию
                </button>
              </div>
              <div ref={previewScrollRef} className="md3-code-preview-scroll">
                <table className="md3-code-preview-table">
                  <tbody>
                    {lines.map((line, idx) => (
                      <tr key={idx}>
                        <td className="md3-code-preview-ln">{idx + 1}</td>
                        <td className="md3-code-preview-code">
                          {renderLineWithOptionalHighlights(
                            line,
                            syntaxInfo.kind,
                            lineOffsets[idx],
                            matches,
                            activeMatchIndex,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </main>

        {/* Bottom Status Bar */}
        {doc && !doc.is_binary && (
          <footer className="md3-code-statusbar mono">
            <div className="md3-code-status-group">
              <span>
                Стр {cursorPos.line}, Кол {cursorPos.col}
              </span>
              <span>Строк: {lines.length.toLocaleString("ru-RU")}</span>
              <span>Символов: {content.length.toLocaleString("ru-RU")}</span>
            </div>
            <div className="md3-code-status-group">
              <span>{encoding.toUpperCase()}</span>
              <span>{lineEnding}</span>
              <span>{syntaxInfo.label}</span>
            </div>
          </footer>
        )}
      </div>
    </div>
  );
}

function UndoSvg() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M9 7H4v5M4 12a8 8 0 1 1 2.3 5.7"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RedoSvg() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M15 7h5v5M20 12a8 8 0 1 0-2.3 5.7"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const CODE_EDITOR_STYLES = `
.md3-code-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 68%, transparent);
  display: flex;
  align-items: stretch;
  justify-content: center;
  padding: 0;
}

.md3-code-shell {
  width: 100%;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface);
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
}

.md3-code-header {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container-high);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-code-title-area {
  min-width: 0;
  flex: 1 1 200px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md3-code-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.md3-code-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-code-subtitle {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
}

.md3-code-subtitle > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-code-size {
  flex-shrink: 0;
  opacity: 0.85;
}

.md3-code-pill {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-corner-full);
  letter-spacing: 0.02em;
}

.md3-code-pill--clean {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-code-pill--dirty {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-code-pill--syntax {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-code-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.md3-code-btn-group {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-sm);
  overflow: hidden;
  background: var(--md-sys-color-surface-container);
}

.md3-code-select {
  height: 32px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  cursor: pointer;
}

.md3-code-tonal-btn,
.md3-code-outlined-btn,
.md3-code-filled-btn,
.md3-code-danger-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  transition: filter 0.14s ease, background-color 0.14s ease, border-color 0.14s ease;
}

.md3-code-tonal-btn {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-code-tonal-btn.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: var(--md-sys-color-primary);
}

.md3-code-outlined-btn {
  background: transparent;
  border-color: var(--md-sys-color-outline);
  color: var(--md-sys-color-primary);
}

.md3-code-filled-btn {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-code-danger-btn {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.md3-code-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: var(--md-sys-shape-corner-sm);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  font-size: 14px;
  font-weight: 700;
}

.md3-code-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-code-tonal-btn:hover:not(:disabled),
.md3-code-outlined-btn:hover:not(:disabled),
.md3-code-filled-btn:hover:not(:disabled),
.md3-code-danger-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.md3-code-tonal-btn:disabled,
.md3-code-outlined-btn:disabled,
.md3-code-filled-btn:disabled,
.md3-code-danger-btn:disabled,
.md3-code-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

/* Find & Replace Bar */
.md3-code-findbar {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-code-find-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.md3-code-find-field {
  flex: 1 1 220px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.md3-code-input {
  flex: 1 1 0;
  min-width: 120px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  outline: none;
}

.md3-code-input:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-code-chip {
  height: 28px;
  padding: 0 9px;
  border-radius: var(--md-sys-shape-corner-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
}

.md3-code-chip.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: var(--md-sys-color-primary);
}

.md3-code-find-nav,
.md3-code-find-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.md3-code-match-count {
  min-width: 68px;
  text-align: center;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-code-match-count.is-error {
  color: var(--md-sys-color-error);
}

/* Banners */
.md3-code-banner {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  font-size: 12.5px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-code-banner--warn {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.md3-code-banner--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.md3-code-banner-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* Body */
.md3-code-body {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-lowest);
}

.md3-code-state {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--md-sys-color-on-surface-variant);
  text-align: center;
}

.md3-code-state--error {
  color: var(--md-sys-color-error);
}

.md3-code-spinner {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2.5px solid var(--md-sys-color-outline-variant);
  border-top-color: var(--md-sys-color-primary);
  animation: md3-code-spin 0.8s linear infinite;
}

@keyframes md3-code-spin {
  to {
    transform: rotate(360deg);
  }
}

/* Binary fallback */
.md3-code-binary-wrap {
  flex: 1 1 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  overflow-y: auto;
}

.md3-code-binary-card {
  width: 100%;
  max-width: 520px;
  padding: 24px;
  border-radius: var(--md-sys-shape-corner-xl);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-2);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.md3-code-binary-badge {
  align-self: flex-start;
  padding: 4px 10px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-size: 11.5px;
  font-weight: 700;
}

.md3-code-binary-heading {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
  word-break: break-word;
}

.md3-code-binary-desc {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-code-binary-meta {
  padding: 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  word-break: break-all;
}

.md3-code-binary-meta strong {
  color: var(--md-sys-color-on-surface);
}

.md3-code-binary-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
}

/* Editor Surface (Synced Gutter + Textarea) */
.md3-code-editor-surface {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.md3-code-gutter {
  flex-shrink: 0;
  min-width: 50px;
  padding: 12px 10px 12px 8px;
  background: var(--md-sys-color-surface-container-low);
  border-right: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  line-height: 20px;
  text-align: right;
  user-select: none;
  overflow: hidden;
}

.md3-code-gutter-line {
  height: 20px;
  opacity: 0.65;
}

.md3-code-gutter-line.is-current {
  opacity: 1;
  font-weight: 700;
  color: var(--md-sys-color-primary);
}

.md3-code-textarea {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  padding: 12px 14px;
  margin: 0;
  border: none;
  outline: none;
  resize: none;
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 13px;
  line-height: 20px;
  white-space: pre;
  overflow: auto;
  tab-size: 2;
}

/* Syntax-Highlighted Read-Only Preview */
.md3-code-preview-surface {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.md3-code-preview-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 14px;
  font-size: 11.5px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
}

.md3-code-preview-scroll {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  padding: 8px 0;
}

.md3-code-preview-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  line-height: 20px;
}

.md3-code-preview-ln {
  width: 50px;
  padding: 0 10px 0 8px;
  text-align: right;
  vertical-align: top;
  user-select: none;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.65;
  border-right: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
}

.md3-code-preview-code {
  padding: 0 14px;
  white-space: pre;
  color: var(--md-sys-color-on-surface);
}

.md3-code-tok--keyword {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}

.md3-code-tok--directive {
  color: var(--md-sys-color-primary);
  font-weight: 700;
}

.md3-code-tok--opcode {
  color: var(--md-sys-color-tertiary);
  font-weight: 600;
}

.md3-code-tok--tag {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}

.md3-code-tok--attr {
  color: var(--md-sys-color-tertiary);
}

.md3-code-tok--type {
  color: var(--md-sys-color-secondary);
  font-weight: 600;
}

.md3-code-tok--string {
  color: #7fdaa3;
}

[data-theme="light"] .md3-code-tok--string {
  color: #0a6c43;
}

.md3-code-tok--number {
  color: #f7bc48;
}

[data-theme="light"] .md3-code-tok--number {
  color: #8f5600;
}

.md3-code-tok--comment {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.65;
  font-style: italic;
}

.md3-code-mark {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  border-radius: 3px;
  padding: 0 1px;
}

.md3-code-mark--active {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

/* Status Bar */
.md3-code-statusbar {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 6px 14px;
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
}

.md3-code-status-group {
  display: flex;
  align-items: center;
  gap: 14px;
}
`;

export default CodeEditorModal;
