import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  Binary,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Eye,
  FileCode2,
  Redo2,
  Save,
  Search,
  Undo2,
  X,
} from "lucide-react";
import { read_encoded_text, write_encoded_text } from "../api";
import type { EncodedTextDocument } from "../types";
import {
  describeBinaryType,
  formatApiError,
  formatBytes,
  getPathBasename,
} from "../utils/format";
import "./CodeEditorModal.css";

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
const FIND_DEBOUNCE_MS = 200;
const MAX_REGEX_PATTERN_LENGTH = 500;
const MAX_SEARCH_MATCHES = 5000;
const REGEX_TIME_BUDGET_MS = 50;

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

interface SearchRegexResult {
  regex: RegExp | null;
  error: string | null;
}

function buildSearchRegex(
  query: string,
  useRegex: boolean,
  matchCase: boolean,
): SearchRegexResult {
  if (!query) return { regex: null, error: null };
  if (useRegex && query.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      regex: null,
      error: `Слишком длинное регулярное выражение (макс. ${MAX_REGEX_PATTERN_LENGTH} символов)`,
    };
  }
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

interface MatchSearchResult {
  matches: TextMatch[];
  truncated: boolean;
  timedOut: boolean;
}

function findAllMatches(content: string, regex: RegExp | null): MatchSearchResult {
  if (!regex || !content) {
    return { matches: [], truncated: false, timedOut: false };
  }
  const matches: TextMatch[] = [];
  const re = new RegExp(regex.source, regex.flags);
  re.lastIndex = 0;
  const deadline = performance.now() + REGEX_TIME_BUDGET_MS;
  let truncated = false;
  let timedOut = false;
  let m: RegExpExecArray | null;

  while ((m = re.exec(content)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    matches.push({ start, end });

    if (m[0].length === 0) {
      re.lastIndex += 1;
      if (re.lastIndex > content.length) {
        break;
      }
    }

    if (matches.length >= MAX_SEARCH_MATCHES) {
      truncated = true;
      break;
    }

    if (performance.now() >= deadline) {
      timedOut = true;
      break;
    }
  }

  return { matches, truncated, timedOut };
}

function expandRegexReplacement(
  template: string,
  match: RegExpExecArray,
  input: string,
): string {
  const matchStr = match[0];
  const matchIndex = match.index;
  let out = "";
  for (let i = 0; i < template.length; i += 1) {
    if (template[i] !== "$" || i + 1 >= template.length) {
      out += template[i];
      continue;
    }
    const next = template[i + 1];
    if (next === "$") {
      out += "$";
      i += 1;
    } else if (next === "&") {
      out += matchStr;
      i += 1;
    } else if (next === "`") {
      out += input.slice(0, matchIndex);
      i += 1;
    } else if (next === "'") {
      out += input.slice(matchIndex + matchStr.length);
      i += 1;
    } else if (next === "<" && match.groups) {
      const closeIdx = template.indexOf(">", i + 2);
      if (closeIdx > i + 2) {
        const groupName = template.slice(i + 2, closeIdx);
        if (Object.prototype.hasOwnProperty.call(match.groups, groupName)) {
          out += match.groups[groupName] ?? "";
          i = closeIdx;
          continue;
        }
      }
      out += "$";
    } else if (next >= "0" && next <= "9") {
      const twoDigit =
        i + 2 < template.length &&
        template[i + 2] >= "0" &&
        template[i + 2] <= "9"
          ? Number.parseInt(template.slice(i + 1, i + 3), 10)
          : -1;
      if (twoDigit >= 1 && twoDigit < match.length) {
        out += match[twoDigit] ?? "";
        i += 2;
      } else {
        const oneDigit = Number.parseInt(next, 10);
        if (oneDigit >= 1 && oneDigit < match.length) {
          out += match[oneDigit] ?? "";
          i += 1;
        } else {
          out += "$";
        }
      }
    } else {
      out += "$";
    }
  }
  return out;
}

interface ReplaceAllResult {
  nextContent: string;
  replacedCount: number;
  truncated: boolean;
  timedOut: boolean;
}

function replaceAllBounded(
  content: string,
  regex: RegExp,
  replaceQuery: string,
  useRegex: boolean,
): ReplaceAllResult {
  const re = new RegExp(regex.source, regex.flags);
  re.lastIndex = 0;
  const deadline = performance.now() + REGEX_TIME_BUDGET_MS;
  const parts: string[] = [];
  let lastCopyIndex = 0;
  let replacedCount = 0;
  let truncated = false;
  let timedOut = false;
  let m: RegExpExecArray | null;

  while ((m = re.exec(content)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    parts.push(content.slice(lastCopyIndex, start));
    parts.push(
      useRegex ? expandRegexReplacement(replaceQuery, m, content) : replaceQuery,
    );
    lastCopyIndex = end;
    replacedCount += 1;

    if (m[0].length === 0) {
      re.lastIndex += 1;
      if (re.lastIndex > content.length) {
        break;
      }
    }

    if (replacedCount >= MAX_SEARCH_MATCHES) {
      truncated = true;
      break;
    }

    if (performance.now() >= deadline) {
      timedOut = true;
      break;
    }
  }

  parts.push(content.slice(lastCopyIndex));
  return {
    nextContent: parts.join(""),
    replacedCount,
    truncated,
    timedOut,
  };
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
  const [debouncedFindQuery, setDebouncedFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [replaceWarning, setReplaceWarning] = useState<string | null>(null);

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

  useEffect(() => {
    setReplaceWarning(null);
    if (!findQuery) {
      setDebouncedFindQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedFindQuery(findQuery);
    }, FIND_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [findQuery]);

  const isSearchPending = findQuery !== debouncedFindQuery;

  const { regex: searchRegex, error: regexError } = useMemo(
    () => buildSearchRegex(debouncedFindQuery, useRegex, matchCase),
    [debouncedFindQuery, useRegex, matchCase],
  );

  const {
    matches,
    truncated: searchTruncated,
    timedOut: searchTimedOut,
  } = useMemo(
    () => findAllMatches(content, searchRegex),
    [content, searchRegex],
  );

  const searchStatusWarning =
    regexError ??
    (searchTimedOut
      ? `Поиск остановлен по лимиту времени (${REGEX_TIME_BUDGET_MS} мс) — показаны частичные совпадения`
      : searchTruncated
        ? `Достигнут лимит совпадений (${MAX_SEARCH_MATCHES}) — показана часть результатов`
        : replaceWarning);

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
    if (isSearchPending || !searchRegex || matches.length === 0) return;
    const idx = Math.min(activeMatchIndex, matches.length - 1);
    const target = matches[idx];
    let replacement = replaceQuery;
    if (useRegex) {
      const startedAt = performance.now();
      const singleRe = new RegExp(searchRegex.source, searchRegex.flags);
      singleRe.lastIndex = target.start;
      const m = singleRe.exec(content);
      if (performance.now() - startedAt >= REGEX_TIME_BUDGET_MS) {
        setReplaceWarning(
          `Замена заняла более ${REGEX_TIME_BUDGET_MS} мс — упростите регулярное выражение`,
        );
      } else {
        setReplaceWarning(null);
      }
      if (m && m.index === target.start) {
        replacement = expandRegexReplacement(replaceQuery, m, content);
      }
    } else {
      setReplaceWarning(null);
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
    if (isSearchPending || !searchRegex || matches.length === 0) return;
    const { nextContent, replacedCount, truncated, timedOut } = replaceAllBounded(
      content,
      searchRegex,
      replaceQuery,
      useRegex,
    );
    if (replacedCount > 0) {
      pushHistoryValue(nextContent, false);
    }
    if (timedOut) {
      const warn = `Массовая замена остановлена по лимиту времени (${REGEX_TIME_BUDGET_MS} мс). Выполнено замен: ${replacedCount}`;
      setReplaceWarning(warn);
      onNotify("info", warn);
    } else if (truncated) {
      const warn = `Достигнут лимит массовой замены (${MAX_SEARCH_MATCHES}). Выполнено замен: ${replacedCount}`;
      setReplaceWarning(warn);
      onNotify("info", warn);
    } else {
      setReplaceWarning(null);
      onNotify("info", `Выполнено замен: ${replacedCount}`);
    }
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
      <div className="md3-code-shell">
        {/* MD3 Top App Bar */}
        <header className="md3-code-header">
          <div className="md3-code-header-start">
            <div className="md3-code-avatar" aria-hidden="true">
              <FileCode2 size={20} strokeWidth={2} />
            </div>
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
                    {isDirty ? (
                      <>
                        <span className="md3-code-dirty-dot" aria-hidden="true" />
                        <span>Изменён</span>
                      </>
                    ) : (
                      <>
                        <Check size={11} strokeWidth={2.5} aria-hidden="true" />
                        <span>Сохранён</span>
                      </>
                    )}
                  </span>
                )}
                {doc && (
                  <span className="md3-code-pill md3-code-pill--syntax md3-code-mono">
                    {doc.is_binary ? "BIN" : syntaxInfo.label}
                  </span>
                )}
              </div>
              <div className="md3-code-subtitle md3-code-mono" title={path}>
                <span className="md3-code-path">{path}</span>
                {doc && (
                  <span className="md3-code-size">
                    {formatBytes(doc.size)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="md3-code-header-actions">
            {doc && !doc.is_binary && (
              <button
                type="button"
                className="md3-code-filled-btn"
                disabled={saving || loading || !isDirty}
                onClick={() => void triggerSave()}
                title="Сохранить (Ctrl+S)"
              >
                <Save size={16} strokeWidth={2} />
                <span>{saving ? "Сохр…" : "Сохранить"}</span>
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
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Compact Responsive Editor Toolbar (wraps cleanly on 390px without clipping) */}
        <section className="md3-code-toolbar" aria-label="Панель инструментов редактора">
          {doc && !doc.is_binary && (
            <>
              <select
                className="md3-code-select md3-code-mono"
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
                className="md3-code-tonal-btn md3-code-mono"
                title="Переключить перенос строк (LF / CRLF)"
                disabled={loading || saving}
                onClick={() =>
                  setLineEnding((prev) => (prev === "LF" ? "CRLF" : "LF"))
                }
              >
                {lineEnding}
              </button>

              <div
                className="md3-code-btn-group"
                role="group"
                aria-label="История правок"
              >
                <button
                  type="button"
                  className="md3-code-group-icon-btn"
                  title="Отменить (Ctrl+Z)"
                  aria-label="Отменить"
                  disabled={!canUndo || saving}
                  onClick={handleUndo}
                >
                  <Undo2 size={16} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="md3-code-group-icon-btn"
                  title="Повторить (Ctrl+Y)"
                  aria-label="Повторить"
                  disabled={!canRedo || saving}
                  onClick={handleRedo}
                >
                  <Redo2 size={16} strokeWidth={2} />
                </button>
              </div>

              <button
                type="button"
                className={`md3-code-tonal-btn ${findOpen ? "is-active" : ""}`}
                title="Найти и заменить (Ctrl+F)"
                onClick={toggleFindBar}
              >
                <Search size={15} strokeWidth={2} />
                <span>Поиск</span>
              </button>

              <button
                type="button"
                className={`md3-code-tonal-btn ${previewMode ? "is-active" : ""}`}
                title="Переключить режим подсветки синтаксиса (только чтение)"
                onClick={() => setPreviewMode((prev) => !prev)}
              >
                {previewMode ? (
                  <Code2 size={15} strokeWidth={2} />
                ) : (
                  <Eye size={15} strokeWidth={2} />
                )}
                <span>{previewMode ? "Код" : "Подсветка"}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="md3-code-outlined-btn md3-code-mono"
            title="Открыть файл в HEX-редакторе"
            disabled={saving}
            onClick={() => onSwitchToHex(path)}
          >
            <Binary size={15} strokeWidth={2} />
            <span>HEX</span>
          </button>
        </section>

        {/* Collapsible Find & Replace Bar */}
        {findOpen && doc && !doc.is_binary && (
          <div className="md3-code-findbar" role="region" aria-label="Поиск и замена">
            <div className="md3-code-find-row">
              <div className="md3-code-find-field">
                <input
                  ref={findInputRef}
                  type="text"
                  className="md3-code-input md3-code-mono"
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
                  className={`md3-code-chip md3-code-mono ${useRegex ? "is-active" : ""}`}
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
                  className={`md3-code-match-count md3-code-mono ${
                    regexError ? "is-error" : ""
                  }`}
                  title={searchStatusWarning ?? undefined}
                >
                  {regexError
                    ? "Ошибка Regex"
                    : isSearchPending
                      ? "…"
                      : debouncedFindQuery
                        ? matches.length > 0
                          ? `${activeMatchIndex + 1}/${matches.length}${
                              searchTruncated || searchTimedOut ? "+" : ""
                            }`
                          : "0 совп."
                        : "—"}
                </span>
                <button
                  type="button"
                  className="md3-code-icon-btn md3-code-icon-btn--sm"
                  title="Предыдущее совпадение"
                  aria-label="Предыдущее совпадение"
                  disabled={isSearchPending || matches.length === 0}
                  onClick={() => scrollToMatch(activeMatchIndex - 1)}
                >
                  <ChevronUp size={18} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="md3-code-icon-btn md3-code-icon-btn--sm"
                  title="Следующее совпадение"
                  aria-label="Следующее совпадение"
                  disabled={isSearchPending || matches.length === 0}
                  onClick={() => scrollToMatch(activeMatchIndex + 1)}
                >
                  <ChevronDown size={18} strokeWidth={2} />
                </button>
              </div>
            </div>

            {searchStatusWarning && (
              <div
                className={`md3-code-find-warn ${regexError ? "is-error" : ""}`}
                role="status"
              >
                {searchStatusWarning}
              </div>
            )}

            <div className="md3-code-find-row">
              <div className="md3-code-find-field">
                <input
                  type="text"
                  className="md3-code-input md3-code-mono"
                  placeholder="Заменить на…"
                  value={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.value)}
                />
              </div>
              <div className="md3-code-find-actions">
                <button
                  type="button"
                  className="md3-code-tonal-btn"
                  disabled={isSearchPending || matches.length === 0 || saving}
                  onClick={handleReplaceCurrent}
                >
                  Заменить
                </button>
                <button
                  type="button"
                  className="md3-code-tonal-btn"
                  disabled={isSearchPending || matches.length === 0 || saving}
                  onClick={handleReplaceAll}
                >
                  Все
                </button>
                <button
                  type="button"
                  className="md3-code-icon-btn md3-code-icon-btn--sm"
                  aria-label="Скрыть панель поиска"
                  onClick={() => setFindOpen(false)}
                >
                  <X size={16} strokeWidth={2} />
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
                  <Binary size={15} strokeWidth={2} />
                  <span>Открыть в HEX</span>
                </button>
              </div>
            </div>
          )}

          {/* Binary File Graceful Fallback */}
          {!loading && !loadError && doc && doc.is_binary && (
            <div className="md3-code-binary-wrap">
              <div className="md3-code-binary-card">
                <div className="md3-code-binary-badge">
                  <Binary size={14} strokeWidth={2} />
                  <span>Бинарный файл</span>
                </div>
                <h3 className="md3-code-binary-heading">
                  Текстовое редактирование недоступно для «{doc.name}»
                </h3>
                <p className="md3-code-binary-desc">
                  Обнаружены бинарные данные ({describeBinaryType(doc.name)},{" "}
                  {formatBytes(doc.size)}). Для безопасного просмотра и побайтового
                  патчинга откройте файл во встроенном HEX-редакторе.
                </p>
                <div className="md3-code-binary-meta md3-code-mono">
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
                    <Binary size={16} strokeWidth={2} />
                    <span>Открыть в HEX-редакторе</span>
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
                className="md3-code-gutter md3-code-mono"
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
                className="md3-code-textarea md3-code-mono"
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
            <div className="md3-code-preview-surface md3-code-mono">
              <div className="md3-code-preview-banner">
                <span>
                  Подсветка ({syntaxInfo.label}) — только чтение
                </span>
                <button
                  type="button"
                  className="md3-code-chip is-active"
                  onClick={() => setPreviewMode(false)}
                >
                  Редактировать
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
          <footer className="md3-code-statusbar md3-code-mono">
            <div className="md3-code-status-group">
              <span>
                Стр {cursorPos.line}, Кол {cursorPos.col}
              </span>
              <span>Строк: {lines.length.toLocaleString("ru-RU")}</span>
              <span className="md3-code-hide-xs">
                Симв.: {content.length.toLocaleString("ru-RU")}
              </span>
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


export default CodeEditorModal;
