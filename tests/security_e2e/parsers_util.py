"""Shared pure-stdlib parsers for CSP, GitHub Actions YAML, Rust/Kotlin/TS code, and Android mock trees."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any


_CSP_HASH_NONCE_RE = re.compile(r"^'(nonce|sha256|sha384|sha512)-([^']+)'$", re.IGNORECASE)
_CSP_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:$")


def _normalize_csp_token(tok: str) -> str:
    """Lowercase CSP keywords, schemes, and hosts while preserving case-sensitive nonce/hash base64 and URL paths."""
    t = tok.strip()
    if not t:
        return ""
    m = _CSP_HASH_NONCE_RE.fullmatch(t)
    if m:
        return f"'{m.group(1).lower()}-{m.group(2)}'"
    if t.startswith("'") and t.endswith("'"):
        return t.lower()
    if _CSP_SCHEME_RE.fullmatch(t):
        return t.lower()
    if "://" in t:
        scheme, rest = t.split("://", 1)
        if "/" in rest:
            host_part, path_part = rest.split("/", 1)
            return f"{scheme.lower()}://{host_part.lower()}/{path_part}"
        return f"{scheme.lower()}://{rest.lower()}"
    return t.lower()


def parse_csp(csp_value: str | dict[str, Any] | None) -> dict[str, list[str]]:
    """Normalize either a CSP header string or Tauri v2 CSP object into {directive: [tokens]} (W3C CSP3 first-directive-wins)."""
    directives: dict[str, list[str]] = {}
    if not csp_value:
        return directives

    if isinstance(csp_value, dict):
        for key, val in csp_value.items():
            dkey = str(key).strip().lower()
            if not dkey or dkey in directives:
                continue
            if isinstance(val, list):
                raw_tokens = [str(item).strip() for item in val if str(item).strip()]
            elif isinstance(val, str):
                raw_tokens = [tok for tok in val.strip().split() if tok]
            else:
                raw_tokens = [str(val).strip()] if str(val).strip() else []
            directives[dkey] = [nt for t in raw_tokens if (nt := _normalize_csp_token(t))]
        return directives

    if isinstance(csp_value, str):
        for part in csp_value.split(";"):
            part = part.strip()
            if not part:
                continue
            pieces = part.split()
            dkey = pieces[0].lower()
            # W3C CSP3 §2.2.1: duplicate directives are ignored (first directive wins)
            if dkey not in directives:
                directives[dkey] = [nt for t in pieces[1:] if (nt := _normalize_csp_token(t))]
        return directives

    return directives


_JS_REGEX_PREFIX_KEYWORDS = frozenset(
    {
        "return",
        "case",
        "throw",
        "in",
        "of",
        "typeof",
        "void",
        "delete",
        "yield",
        "await",
        "else",
        "do",
        "new",
        "export",
        "default",
    }
)
# Exclude '<', '>', '}' to avoid misparsing JSX `</tag>`, `<span>/</span>`, or `{a}/{b}</span>`.
_JS_REGEX_PREFIX_PUNCT = frozenset("=([,{;:!&|?+-*%^~")


def _can_start_js_regex(out_chunks: list[str]) -> bool:
    """Return True if a '/' at the current position can lexically begin a JS/TS regex literal."""
    tail = "".join(out_chunks[-32:])
    k = len(tail) - 1
    while k >= 0 and tail[k].isspace():
        k -= 1
    if k < 0:
        return True
    prev = tail[k]
    if prev in _JS_REGEX_PREFIX_PUNCT:
        # Reject postfix `++ / 2` and `-- / 2`
        if prev in ("+", "-") and k > 0 and tail[k - 1] == prev:
            return False
        return True
    if prev == ">" and k > 0 and tail[k - 1] == "=":
        # Arrow function `() => /regex/`
        return True
    if prev.isalnum() or prev in ("_", "$"):
        end = k + 1
        while k >= 0 and (tail[k].isalnum() or tail[k] in ("_", "$")):
            k -= 1
        word = tail[k + 1 : end]
        if k >= 0 and tail[k] == ".":
            return False
        return word in _JS_REGEX_PREFIX_KEYWORDS
    return False


def strip_c_style_comments(
    source: str,
    *,
    rust_raw_strings: bool = False,
    nested_block_comments: bool = False,
) -> str:
    """Strip // and /* */ comments while preserving string literals and JS/TS regex literals.

    When `nested_block_comments=True` (Kotlin) or `rust_raw_strings=True` (Rust), nested
    `/* /* */ */` block comments are stripped accurately and JS regex scanning is disabled.
    """
    out: list[str] = []
    n = len(source)
    i = 0
    allow_nested = nested_block_comments or rust_raw_strings

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        # Rust raw string r#"..."# or r"..."
        if rust_raw_strings and ch == "r" and nxt in ('"', "#"):
            j = i + 1
            hashes = 0
            while j < n and source[j] == "#":
                hashes += 1
                j += 1
            if j < n and source[j] == '"':
                end_marker = '"' + ("#" * hashes)
                end_pos = source.find(end_marker, j + 1)
                if end_pos == -1:
                    out.append(source[i:])
                    break
                out.append(source[i : end_pos + len(end_marker)])
                i = end_pos + len(end_marker)
                continue

        # Triple-quoted string (Kotlin """...""")
        if ch == '"' and source[i : i + 3] == '"""':
            end_pos = source.find('"""', i + 3)
            if end_pos == -1:
                out.append(source[i:])
                break
            out.append(source[i : end_pos + 3])
            i = end_pos + 3
            continue

        # Double-quoted or backtick string
        if ch in ('"', "`"):
            quote = ch
            j = i + 1
            while j < n:
                if source[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if source[j] == quote:
                    j += 1
                    break
                j += 1
            out.append(source[i:j])
            i = j
            continue

        # Single-quoted string (TS/JS) or char literal (Rust/Kotlin; avoid Rust lifetimes like 'a)
        if ch == "'":
            if rust_raw_strings:
                if i + 2 < n and source[i + 1] == "\\":
                    j = i + 2
                    while j < n and source[j] != "'" and source[j] != "\n":
                        j += 1
                    if j < n and source[j] == "'":
                        out.append(source[i : j + 1])
                        i = j + 1
                        continue
                elif i + 2 < n and source[i + 2] == "'":
                    out.append(source[i : i + 3])
                    i += 3
                    continue
                out.append(ch)
                i += 1
                continue
            else:
                j = i + 1
                while j < n:
                    if source[j] == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if source[j] == "'":
                        j += 1
                        break
                    j += 1
                out.append(source[i:j])
                i = j
                continue

        # Line comment //
        if ch == "/" and nxt == "/":
            j = source.find("\n", i + 2)
            if j == -1:
                break
            out.append("\n")
            i = j + 1
            continue

        # Block comment /* ... */ (with optional nesting for Kotlin/Rust)
        if ch == "/" and nxt == "*":
            if allow_nested:
                depth = 1
                j = i + 2
                newlines = 0
                while j < n and depth > 0:
                    if source[j] == "/" and j + 1 < n and source[j + 1] == "*":
                        depth += 1
                        j += 2
                        continue
                    if source[j] == "*" and j + 1 < n and source[j + 1] == "/":
                        depth -= 1
                        j += 2
                        continue
                    if source[j] == "\n":
                        newlines += 1
                    j += 1
                out.append("\n" * newlines if newlines else " ")
                i = j
                continue
            end_pos = source.find("*/", i + 2)
            if end_pos == -1:
                break
            newlines = source[i : end_pos + 2].count("\n")
            out.append("\n" * newlines if newlines else " ")
            i = end_pos + 2
            continue

        # JS/TS regex literal /pattern/flags when scanning JS/TS
        if (
            not rust_raw_strings
            and not nested_block_comments
            and ch == "/"
            and nxt not in ("/", "*", "\n", "\r", "")
            and _can_start_js_regex(out)
        ):
            j = i + 1
            in_class = False
            found_end = False
            while j < n:
                rc = source[j]
                if rc in ("\n", "\r"):
                    break
                if rc == "\\":
                    if j + 1 < n and source[j + 1] not in ("\n", "\r"):
                        j += 2
                        continue
                    break
                if rc == "[" and not in_class:
                    in_class = True
                    j += 1
                    continue
                if rc == "]" and in_class:
                    in_class = False
                    j += 1
                    continue
                if rc == "/" and not in_class:
                    j += 1
                    while j < n and source[j] in "dgimsuvy":
                        j += 1
                    found_end = True
                    break
                j += 1
            if found_end:
                out.append(source[i:j])
                i = j
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def _skip_string_literal(source: str, idx: int) -> int:
    """Advance past a triple-quoted, double-quoted, single-quoted, or backtick string starting at idx."""
    n = len(source)
    ch = source[idx]
    if ch == '"' and source[idx : idx + 3] == '"""':
        end_pos = source.find('"""', idx + 3)
        return n if end_pos == -1 else end_pos + 3
    if ch in ('"', "'", "`"):
        j = idx + 1
        while j < n:
            if source[j] == "\\" and j + 1 < n:
                j += 2
                continue
            if source[j] == ch:
                return j + 1
            j += 1
        return n
    return idx


def _extract_brace_block(source: str, open_brace_idx: int) -> str:
    """Return substring starting at open_brace_idx through its matching '}'."""
    n = len(source)
    depth = 0
    i = open_brace_idx
    while i < n:
        ch = source[i]
        if ch in ('"', "'", "`"):
            i = _skip_string_literal(source, i)
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[open_brace_idx : i + 1]
        i += 1
    return source[open_brace_idx:]


def _skip_balanced_parens(source: str, open_paren_idx: int) -> int:
    """Skip a balanced (...) list while ignoring quoted strings inside default parameter values."""
    n = len(source)
    depth = 0
    i = open_paren_idx
    while i < n:
        ch = source[i]
        if ch in ('"', "'", "`"):
            i = _skip_string_literal(source, i)
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


_KOTLIN_MEMBER_START_RE = re.compile(
    r"^(?:@|\}|(?:fun|override|private|public|internal|protected|open|final|abstract|suspend|inline|val|var|class|inner|object|companion|interface|enum|sealed|data|init|constructor)\b)"
)

_KOTLIN_JS_IFACE_PAT = re.compile(
    r"@(?:[A-Za-z_][A-Za-z0-9_]*\.)*JavascriptInterface\b"
    r"(?:\s*@(?:[A-Za-z_][A-Za-z0-9_]*:)?[A-Za-z_][A-Za-z0-9_.]*(?:\((?:[^()\"\\]|\"(?:[^\"\\]|\\.)*\")*\))?"
    r"|\s+(?:public|private|internal|protected|override|open|final|suspend|inline|synchronized))*"
    r"\s+fun\s+(?:<[^>]+>\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(",
    re.MULTILINE,
)


def _extract_kotlin_body(clean: str, decl_start: int, after_params_idx: int) -> str:
    """Extract either a block body `{ ... }` or single-expression `= ...` body without bleeding into subsequent declarations."""
    n = len(clean)
    j = after_params_idx
    paren = 0
    angle = 0
    brace_pos = -1
    eq_pos = -1

    while j < n:
        ch = clean[j]
        if ch in ('"', "'", "`"):
            j = _skip_string_literal(clean, j)
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "<":
            angle += 1
        elif ch == ">":
            if not (j > 0 and clean[j - 1] == "-"):
                angle = max(0, angle - 1)
        elif paren == 0 and angle == 0:
            if ch == "{":
                brace_pos = j
                break
            if ch == "=":
                prev = clean[j - 1] if j > 0 else ""
                nxt = clean[j + 1] if j + 1 < n else ""
                if prev not in ("=", "!", "<", ">") and nxt not in ("=", ">"):
                    eq_pos = j
                    break
            if ch == "}":
                return clean[decl_start:j].rstrip()
        j += 1

    if brace_pos != -1:
        return clean[decl_start:brace_pos] + _extract_brace_block(clean, brace_pos)

    if eq_pos != -1:
        k = eq_pos + 1
        p_depth = 0
        b_depth = 0
        c_depth = 0
        seen_token = False
        while k < n:
            ch = clean[k]
            if ch in ('"', "'", "`"):
                seen_token = True
                k = _skip_string_literal(clean, k)
                continue
            if ch == "(":
                seen_token = True
                p_depth += 1
            elif ch == ")":
                p_depth = max(0, p_depth - 1)
            elif ch == "[":
                seen_token = True
                b_depth += 1
            elif ch == "]":
                b_depth = max(0, b_depth - 1)
            elif ch == "{":
                seen_token = True
                c_depth += 1
            elif ch == "}":
                if c_depth == 0:
                    return clean[decl_start:k].rstrip()
                c_depth -= 1
            elif ch == "\n" and p_depth == 0 and b_depth == 0 and c_depth == 0 and seen_token:
                peek = k + 1
                while peek < n and clean[peek] in " \t\r\n":
                    peek += 1
                if peek >= n or _KOTLIN_MEMBER_START_RE.match(clean[peek:]):
                    return clean[decl_start:k].rstrip()
            elif not ch.isspace():
                seen_token = True
            k += 1
        return clean[decl_start:n].rstrip()

    nl = clean.find("\n", after_params_idx)
    return clean[decl_start : (n if nl == -1 else nl)]


def extract_kotlin_function(source: str, func_name: str) -> str | None:
    """Extract a complete Kotlin function declaration + body (comment-stripped with nested /* */ support)."""
    clean = strip_c_style_comments(source, nested_block_comments=True)
    pat = re.compile(rf"\bfun\s+(?:<[^>]+>\s+)?{re.escape(func_name)}\s*\(")
    m = pat.search(clean)
    if not m:
        return None
    after_params = _skip_balanced_parens(clean, m.end() - 1)
    return _extract_kotlin_body(clean, m.start(), after_params)


def extract_kotlin_js_interface_methods(source: str) -> dict[str, str]:
    """Extract all @JavascriptInterface methods (block or expression-body) from Kotlin code."""
    clean = strip_c_style_comments(source, nested_block_comments=True)
    methods: dict[str, str] = {}
    for m in _KOTLIN_JS_IFACE_PAT.finditer(clean):
        name = m.group(1)
        after_params = _skip_balanced_parens(clean, m.end() - 1)
        methods[name] = _extract_kotlin_body(clean, m.start(), after_params)
    return methods


def extract_ts_function(source: str, func_name: str) -> str | None:
    """Extract a TypeScript/JS `function <name>(...) { ... }` declaration + brace-balanced body."""
    clean = strip_c_style_comments(source)
    pat = re.compile(rf"\bfunction\s+{re.escape(func_name)}\s*(?:<[^>]*>\s*)?\(")
    m = pat.search(clean)
    if not m:
        return None
    after_params = _skip_balanced_parens(clean, m.end() - 1)
    brace_pos = clean.find("{", after_params)
    if brace_pos == -1:
        return None
    return clean[m.start() : brace_pos] + _extract_brace_block(clean, brace_pos)


def _strip_yaml_comment(line: str) -> str:
    """Strip inline YAML # comment outside single/double quotes."""
    in_single = False
    in_double = False
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch == "\\" and in_double and i + 1 < n:
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if i == 0 or line[i - 1].isspace():
                return line[:i].rstrip()
        i += 1
    return line.rstrip()


_BLOCK_SCALAR_RE = re.compile(r"^[|>](?:[+-]?\d*|\d+[+-]?)$")


def _is_block_scalar_header(val: str) -> bool:
    return bool(_BLOCK_SCALAR_RE.fullmatch(val.strip()))


def _unquote_yaml_scalar(val: str) -> str:
    v = val.strip()
    if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
        return v[1:-1]
    return v


def _parse_flow_mapping(val: str) -> dict[str, str] | None:
    """Parse a single-line YAML flow mapping `{ k: v, ... }` into dict[str, str], or None if not a flow mapping."""
    s = val.strip()
    if not (s.startswith("{") and s.endswith("}")):
        return None
    inner = s[1:-1].strip()
    if not inner:
        return {}
    items: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if ch == "\\" and in_double and i + 1 < n:
            buf.append(ch)
            buf.append(inner[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
        elif ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
        elif ch == "," and not in_single and not in_double:
            items.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    if buf:
        items.append("".join(buf).strip())

    mapping: dict[str, str] = {}
    for item in items:
        if not item or ":" not in item:
            continue
        k_raw, v_raw = item.split(":", 1)
        k = _unquote_yaml_scalar(k_raw)
        v = _unquote_yaml_scalar(v_raw)
        if k:
            mapping[k] = v
    return mapping


def _collect_block_scalar(
    lines: list[str],
    start_idx: int,
    parent_indent: int,
    *,
    header: str = "|",
    key_indent: int | None = None,
) -> tuple[str, int]:
    """Collect a YAML literal/folded block scalar (| / > with optional chomp and indent digit)."""
    block_lines: list[str] = []
    digit_m = re.search(r"(\d+)", header)
    explicit_d = int(digit_m.group(1)) if digit_m else None
    base_for_explicit = key_indent if key_indent is not None else parent_indent
    block_indent: int | None = None
    folded = header.strip().startswith(">")
    idx = start_idx
    n = len(lines)
    while idx < n:
        raw = lines[idx]
        stripped = raw.strip()
        if not stripped:
            block_lines.append("")
            idx += 1
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        if indent <= parent_indent:
            break
        if block_indent is None:
            if explicit_d is not None and indent >= base_for_explicit + explicit_d:
                block_indent = base_for_explicit + explicit_d
            else:
                block_indent = indent
        elif indent < block_indent:
            break
        block_lines.append(raw[block_indent:])
        idx += 1
    while block_lines and block_lines[-1] == "":
        block_lines.pop()
    if folded:
        parts: list[str] = []
        for ln in block_lines:
            if not ln:
                parts.append("\n")
            elif parts and parts[-1] != "\n":
                parts.append(" " + ln.strip())
            else:
                parts.append(ln.strip())
        return "".join(parts).strip(), idx
    return "\n".join(block_lines).rstrip("\n"), idx


def _parse_simple_kv_block(lines: list[str], start_idx: int, parent_indent: int) -> tuple[dict[str, str], int]:
    """Parse indented YAML key: value mapping (supporting block scalars)."""
    mapping: dict[str, str] = {}
    idx = start_idx
    n = len(lines)
    while idx < n:
        cleaned = _strip_yaml_comment(lines[idx])
        if not cleaned.strip():
            idx += 1
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        if indent <= parent_indent:
            break
        text = cleaned.strip()
        if ":" not in text:
            idx += 1
            continue
        k, v = text.split(":", 1)
        k = _unquote_yaml_scalar(k)
        v = v.strip()
        if _is_block_scalar_header(v):
            scalar, idx = _collect_block_scalar(lines, idx + 1, indent, header=v, key_indent=indent)
            mapping[k] = scalar
        else:
            mapping[k] = _unquote_yaml_scalar(v)
            idx += 1
    return mapping, idx


def parse_gha_workflow(yaml_text: str) -> dict[str, Any]:
    """Pure-stdlib indentation-aware parser for GitHub Actions workflow YAML files."""
    lines = yaml_text.splitlines()
    raw_non_comment_lines: list[str] = []
    for raw in lines:
        c = _strip_yaml_comment(raw)
        if c.strip():
            raw_non_comment_lines.append(c)

    result: dict[str, Any] = {
        "name": None,
        "on": None,
        "permissions": None,
        "concurrency": None,
        "env": {},
        "jobs": {},
        "raw_non_comment_lines": raw_non_comment_lines,
    }

    idx = 0
    n = len(lines)
    while idx < n:
        cleaned = _strip_yaml_comment(lines[idx])
        if not cleaned.strip():
            idx += 1
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        if indent != 0:
            idx += 1
            continue
        text = cleaned.strip()
        if ":" not in text:
            idx += 1
            continue
        key, val = text.split(":", 1)
        key = key.strip().strip('"').strip("'")
        val = val.strip()

        if key == "name":
            result["name"] = _unquote_yaml_scalar(val)
            idx += 1
        elif key == "permissions":
            if val:
                flow = _parse_flow_mapping(val)
                result["permissions"] = flow if flow is not None else _unquote_yaml_scalar(val)
                idx += 1
            else:
                result["permissions"], idx = _parse_simple_kv_block(lines, idx + 1, 0)
        elif key == "concurrency":
            if val:
                flow = _parse_flow_mapping(val)
                result["concurrency"] = flow if flow is not None else _unquote_yaml_scalar(val)
                idx += 1
            else:
                result["concurrency"], idx = _parse_simple_kv_block(lines, idx + 1, 0)
        elif key == "env":
            if val:
                flow = _parse_flow_mapping(val)
                result["env"] = flow if flow is not None else {}
                idx += 1
            else:
                result["env"], idx = _parse_simple_kv_block(lines, idx + 1, 0)
        elif key == "on":
            if val:
                result["on"] = _unquote_yaml_scalar(val)
                idx += 1
            else:
                on_keys: dict[str, Any] = {}
                idx += 1
                while idx < n:
                    sub = _strip_yaml_comment(lines[idx])
                    if not sub.strip():
                        idx += 1
                        continue
                    sub_indent = len(sub) - len(sub.lstrip(" "))
                    if sub_indent == 0:
                        break
                    if sub_indent <= 2 and ":" in sub:
                        sk, sv = sub.strip().split(":", 1)
                        on_keys[sk.strip()] = sv.strip()
                    idx += 1
                result["on"] = on_keys
        elif key == "jobs":
            idx += 1
            while idx < n:
                jline = _strip_yaml_comment(lines[idx])
                if not jline.strip():
                    idx += 1
                    continue
                jindent = len(jline) - len(jline.lstrip(" "))
                if jindent == 0:
                    break
                if ":" not in jline:
                    idx += 1
                    continue
                job_id = jline.strip().split(":", 1)[0].strip()
                job_start = idx
                idx += 1
                job: dict[str, Any] = {
                    "id": job_id,
                    "name": None,
                    "if": None,
                    "permissions": None,
                    "timeout-minutes": None,
                    "needs": None,
                    "env": {},
                    "steps": [],
                    "raw_text": "",
                }
                while idx < n:
                    kline = _strip_yaml_comment(lines[idx])
                    if not kline.strip():
                        idx += 1
                        continue
                    kindent = len(kline) - len(kline.lstrip(" "))
                    if kindent <= jindent:
                        break
                    ktext = kline.strip()
                    if ":" not in ktext:
                        idx += 1
                        continue
                    jk, jv = ktext.split(":", 1)
                    jk = jk.strip()
                    jv = jv.strip()

                    if jk == "name":
                        job["name"] = _unquote_yaml_scalar(jv)
                        idx += 1
                    elif jk == "if":
                        if _is_block_scalar_header(jv):
                            job["if"], idx = _collect_block_scalar(lines, idx + 1, kindent, header=jv, key_indent=kindent)
                        else:
                            job["if"] = _unquote_yaml_scalar(jv)
                            idx += 1
                    elif jk == "needs":
                        job["needs"] = _unquote_yaml_scalar(jv)
                        idx += 1
                    elif jk == "timeout-minutes":
                        try:
                            job["timeout-minutes"] = int(_unquote_yaml_scalar(jv))
                        except ValueError:
                            job["timeout-minutes"] = _unquote_yaml_scalar(jv)
                        idx += 1
                    elif jk == "permissions":
                        if jv:
                            flow = _parse_flow_mapping(jv)
                            job["permissions"] = flow if flow is not None else _unquote_yaml_scalar(jv)
                            idx += 1
                        else:
                            job["permissions"], idx = _parse_simple_kv_block(lines, idx + 1, kindent)
                    elif jk == "env":
                        if jv:
                            flow = _parse_flow_mapping(jv)
                            job["env"] = flow if flow is not None else {}
                            idx += 1
                        else:
                            job["env"], idx = _parse_simple_kv_block(lines, idx + 1, kindent)
                    elif jk == "steps":
                        steps_indent = kindent
                        idx += 1
                        current_step: dict[str, Any] | None = None
                        while idx < n:
                            sraw = lines[idx]
                            sclean = _strip_yaml_comment(sraw)
                            if not sclean.strip():
                                idx += 1
                                continue
                            sindent = len(sclean) - len(sclean.lstrip(" "))
                            stext = sclean.strip()
                            # Allow zero-indented YAML sequence items (`- ` at same indent as `steps:`)
                            if sindent < steps_indent:
                                break
                            if sindent == steps_indent and not (stext.startswith("- ") or stext == "-"):
                                break
                            if stext.startswith("- ") or stext == "-":
                                if current_step is not None:
                                    job["steps"].append(current_step)
                                current_step = {
                                    "name": None,
                                    "if": None,
                                    "uses": None,
                                    "with": {},
                                    "env": {},
                                    "run": None,
                                }
                                rest = stext[2:].strip() if stext.startswith("- ") else ""
                                if rest and ":" in rest:
                                    sk, sv = rest.split(":", 1)
                                    sk = sk.strip()
                                    sv = sv.strip()
                                    key_col = sclean.find(rest, sindent)
                                    if _is_block_scalar_header(sv):
                                        scalar, idx = _collect_block_scalar(
                                            lines, idx + 1, sindent, header=sv, key_indent=key_col
                                        )
                                        current_step[sk] = scalar
                                        continue
                                    elif sk in ("with", "env"):
                                        flow = _parse_flow_mapping(sv) if sv else None
                                        if flow is not None:
                                            current_step[sk] = flow
                                        elif not sv:
                                            current_step[sk], idx = _parse_simple_kv_block(lines, idx + 1, key_col)
                                            continue
                                        else:
                                            current_step[sk] = _unquote_yaml_scalar(sv)
                                    else:
                                        current_step[sk] = _unquote_yaml_scalar(sv)
                                idx += 1
                                continue

                            if current_step is not None and ":" in stext:
                                sk, sv = stext.split(":", 1)
                                sk = sk.strip()
                                sv = sv.strip()
                                if _is_block_scalar_header(sv):
                                    scalar, idx = _collect_block_scalar(
                                        lines, idx + 1, sindent, header=sv, key_indent=sindent
                                    )
                                    current_step[sk] = scalar
                                    continue
                                elif sk in ("with", "env"):
                                    flow = _parse_flow_mapping(sv) if sv else None
                                    if flow is not None:
                                        current_step[sk] = flow
                                    elif not sv:
                                        current_step[sk], idx = _parse_simple_kv_block(lines, idx + 1, sindent)
                                        continue
                                    else:
                                        current_step[sk] = _unquote_yaml_scalar(sv)
                                else:
                                    current_step[sk] = _unquote_yaml_scalar(sv)
                            idx += 1

                        if current_step is not None:
                            job["steps"].append(current_step)
                    else:
                        idx += 1

                job["raw_text"] = "\n".join(
                    _strip_yaml_comment(ln) for ln in lines[job_start:idx] if _strip_yaml_comment(ln).strip()
                )
                result["jobs"][job_id] = job
        else:
            idx += 1

    return result


def create_mock_android_project(root_dir: Path, *, hostile_defaults: bool = False) -> Path:
    """Create a realistic isolated Tauri Android project layout for scripts/init-android.sh dry-runs."""
    gen_dir = root_dir / "gen" / "android"
    app_dir = gen_dir / "app"
    java_dir = app_dir / "src" / "main" / "java" / "dev" / "rsmanager" / "app"
    res_xml_dir = app_dir / "src" / "main" / "res" / "xml"

    java_dir.mkdir(parents=True, exist_ok=True)
    res_xml_dir.mkdir(parents=True, exist_ok=True)

    (app_dir / "build.gradle.kts").write_text(
        """plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.rsmanager.app"
    compileSdk = 36
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.13.1")
}
""",
        encoding="utf-8",
    )

    (app_dir / "proguard-rules.pro").write_text(
        "# Tauri default ProGuard rules\n-keep class dev.rsmanager.app.** { *; }\n",
        encoding="utf-8",
    )

    (java_dir / "MainActivity.kt").write_text(
        """package dev.rsmanager.app

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
""",
        encoding="utf-8",
    )

    if hostile_defaults:
        manifest_xml = """<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" />

    <application
        android:allowBackup="true"
        android:usesCleartextTraffic="true"
        android:label="RS Manager">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
"""
        (res_xml_dir / "file_paths.xml").write_text(
            """<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <root-path name="root" path="." />
    <files-path name="files" path="." />
    <external-path name="external" path="." />
</paths>
""",
            encoding="utf-8",
        )
    else:
        manifest_xml = """<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        android:label="RS Manager">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
"""

    (app_dir / "src" / "main" / "AndroidManifest.xml").write_text(manifest_xml, encoding="utf-8")
    return gen_dir


def extract_rs_preview_routes(main_rs_text: str) -> set[str]:
    """Extract all POST /api/<cmd> route names from crates/rs-preview/src/main.rs."""
    clean = strip_c_style_comments(main_rs_text, rust_raw_strings=True)
    # Match .route("/cmd_name", post(...)) even across multiple lines
    return set(re.findall(r'\.route\(\s*"(?:/api)?/([a-z0-9_]+)"\s*,\s*post\(', clean, re.MULTILINE))


def extract_rs_tauri_commands(lib_rs_text: str) -> tuple[set[str], set[str]]:
    """Return (tauri_fn_cmds, tauri_handler_cmds) from crates/rs-tauri/src/lib.rs."""
    clean = strip_c_style_comments(lib_rs_text, rust_raw_strings=True)
    fn_cmds = set(
        re.findall(
            r'#\[tauri::command[^\]]*\]\s*(?:pub\s+)?async\s+fn\s+([a-z0-9_]+)\s*\(',
            clean,
            re.MULTILINE,
        )
    )
    handler_cmds: set[str] = set()
    m = re.search(r"tauri::generate_handler!\s*\[([^\]]*)\]", clean, re.DOTALL)
    if m:
        for tok in m.group(1).split(","):
            name = tok.strip()
            if name:
                handler_cmds.add(name)
    return fn_cmds, handler_cmds


def extract_ui_api_commands(api_ts_text: str) -> set[str]:
    """Extract all callCommand<...>("cmd_name", ...) invocations from ui/src/api.ts."""
    clean = strip_c_style_comments(api_ts_text)
    return set(re.findall(r'callCommand\s*<[^>]*>\s*\(\s*"([a-z0-9_]+)"', clean, re.MULTILINE))
