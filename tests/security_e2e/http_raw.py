"""Pure-stdlib raw TCP/HTTP/1.1 client for exact header, framing, and smuggling tests."""

from __future__ import annotations

import base64
import json
import socket
import time
from dataclasses import dataclass
from typing import Any

DEFAULT_MAX_HEADER_BYTES = 256 * 1024
DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024


@dataclass
class RawHttpResponse:
    """Raw HTTP/1.1 response preserving exact header order, casing, and duplicates."""

    status_code: int
    reason: str
    version: str
    headers: list[tuple[str, str]]
    body: bytes
    raw_head: bytes
    elapsed_ms: float

    def header(self, name: str) -> str | None:
        target = name.lower()
        for k, v in self.headers:
            if k.lower() == target:
                return v
        return None

    def headers_for(self, name: str) -> list[str]:
        target = name.lower()
        return [v for k, v in self.headers if k.lower() == target]

    def has_header(self, name: str) -> bool:
        return self.header(name) is not None

    def text(self, encoding: str = "utf-8") -> str:
        return self.body.decode(encoding, errors="replace")

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))

    def json_or_none(self) -> Any:
        if not self.body:
            return None
        try:
            return json.loads(self.body.decode("utf-8"))
        except Exception:
            return None


def encode_basic_auth(username: str, password: str) -> str:
    token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def build_multipart_form(
    fields: list[tuple[str, str]] | None = None,
    files: list[tuple[str, str, bytes, str]] | None = None,
    boundary: str = "----RSE2EBoundary7MA4YWxkTrZu0gW",
) -> tuple[str, bytes]:
    """Build multipart/form-data payload preserving exact filenames (even hostile ones).

    files items: (field_name, filename, content_bytes, content_type)
    """
    parts: list[bytes] = []
    b_boundary = boundary.encode("ascii")

    for name, value in fields or []:
        parts.append(
            b"--"
            + b_boundary
            + b"\r\n"
            + f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8")
            + value.encode("utf-8")
            + b"\r\n"
        )

    for field_name, filename, content, ctype in files or []:
        parts.append(
            b"--"
            + b_boundary
            + b"\r\n"
            + f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode(
                "utf-8", errors="surrogateescape"
            )
            + f"Content-Type: {ctype}\r\n\r\n".encode("utf-8")
            + content
            + b"\r\n"
        )

    parts.append(b"--" + b_boundary + b"--\r\n")
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


def _read_exact(
    sock: socket.socket,
    buf: bytearray,
    needed: int,
) -> bytes:
    """Read up to `needed` bytes using `buf` first, stopping early on EOF."""
    if needed <= 0:
        return b""
    while len(buf) < needed:
        chunk = sock.recv(min(65536, needed - len(buf)))
        if not chunk:
            break
        buf.extend(chunk)
    out = bytes(buf[:needed])
    del buf[: len(out)]
    return out


def _read_line(sock: socket.socket, buf: bytearray, max_len: int = 65536) -> bytes:
    while True:
        idx = buf.find(b"\r\n")
        if idx != -1:
            line = bytes(buf[: idx + 2])
            del buf[: idx + 2]
            return line
        if len(buf) >= max_len:
            line = bytes(buf)
            buf.clear()
            return line
        chunk = sock.recv(4096)
        if not chunk:
            line = bytes(buf)
            buf.clear()
            return line
        buf.extend(chunk)


def _read_chunked(
    sock: socket.socket,
    buf: bytearray,
    max_response_bytes: int,
) -> bytes:
    out = bytearray()
    while True:
        size_line = _read_line(sock, buf)
        if not size_line:
            break
        size_str = size_line.split(b";", 1)[0].strip()
        if not size_str:
            break
        try:
            chunk_size = int(size_str, 16)
        except ValueError:
            break
        if chunk_size < 0:
            break
        if chunk_size == 0:
            # Consume trailing headers / final CRLF (best-effort)
            for _ in range(32):
                trailer = _read_line(sock, buf)
                if trailer in (b"", b"\r\n", b"\n"):
                    break
            break
        remaining = max(0, max_response_bytes - len(out))
        if remaining == 0:
            break
        to_read = min(chunk_size, remaining)
        data = _read_exact(sock, buf, to_read)
        out.extend(data)
        if chunk_size > to_read:
            # Reached max_response_bytes mid-chunk; do not allocate/read remainder of oversized chunk
            break
        # Consume trailing CRLF after complete chunk payload
        _read_exact(sock, buf, 2)
        if len(out) >= max_response_bytes:
            break
    return bytes(out)


def _parse_head(raw_head: bytes) -> tuple[str, int, str, list[tuple[str, str]]]:
    text = raw_head.decode("latin-1", errors="replace")
    lines = text.split("\r\n")
    if not lines or not lines[0]:
        raise ValueError(f"Empty HTTP response status line: {raw_head!r}")
    parts = lines[0].split(" ", 2)
    if len(parts) < 2 or not parts[0].upper().startswith("HTTP/"):
        raise ValueError(f"Malformed HTTP status line: {lines[0]!r}")
    version = parts[0]
    status_code = int(parts[1])
    reason = parts[2] if len(parts) > 2 else ""
    headers: list[tuple[str, str]] = []
    for line in lines[1:]:
        if not line:
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            headers.append((k.strip(), v.strip()))
        else:
            headers.append((line.strip(), ""))
    return version, status_code, reason, headers


def send_raw_bytes(
    host: str,
    port: int,
    raw: bytes,
    *,
    timeout: float = 5.0,
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    expect_body: bool = True,
) -> RawHttpResponse:
    """Send raw wire bytes over TCP and parse the HTTP/1.1 response."""
    t0 = time.monotonic()
    sock = socket.create_connection((host, port), timeout=timeout)
    try:
        sock.settimeout(timeout)
        sock.sendall(raw)

        buf = bytearray()
        sep_idx = -1
        while True:
            sep_idx = buf.find(b"\r\n\r\n")
            if sep_idx != -1:
                break
            if len(buf) > DEFAULT_MAX_HEADER_BYTES:
                raise ValueError("HTTP response headers exceeded 256 KiB")
            chunk = sock.recv(8192)
            if not chunk:
                break
            buf.extend(chunk)

        if sep_idx == -1:
            if not buf:
                raise EOFError("Connection closed by server before HTTP response headers")
            raw_head = bytes(buf)
            buf.clear()
            version, status_code, reason, headers = _parse_head(raw_head)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            return RawHttpResponse(
                status_code=status_code,
                reason=reason,
                version=version,
                headers=headers,
                body=b"",
                raw_head=raw_head,
                elapsed_ms=elapsed_ms,
            )

        raw_head = bytes(buf[:sep_idx])
        del buf[: sep_idx + 4]
        version, status_code, reason, headers = _parse_head(raw_head)

        if not expect_body or status_code in (204, 304) or (100 <= status_code < 200):
            body = b""
        else:
            te_vals = [v.lower() for k, v in headers if k.lower() == "transfer-encoding"]
            cl_vals = [v for k, v in headers if k.lower() == "content-length"]

            if any("chunked" in v for v in te_vals):
                body = _read_chunked(sock, buf, max_response_bytes)
            elif cl_vals:
                try:
                    cl = max(0, int(cl_vals[0]))
                except ValueError:
                    cl = 0
                body = _read_exact(sock, buf, min(cl, max_response_bytes))
            else:
                out = bytearray(buf[:max_response_bytes])
                buf.clear()
                while len(out) < max_response_bytes:
                    try:
                        chunk = sock.recv(min(65536, max_response_bytes - len(out)))
                    except socket.timeout:
                        break
                    if not chunk:
                        break
                    out.extend(chunk)
                body = bytes(out)

        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return RawHttpResponse(
            status_code=status_code,
            reason=reason,
            version=version,
            headers=headers,
            body=body,
            raw_head=raw_head,
            elapsed_ms=elapsed_ms,
        )
    finally:
        try:
            sock.close()
        except OSError:
            pass


def send_http_request(
    host: str,
    port: int,
    method: str,
    path: str,
    headers: list[tuple[str, str]] | None = None,
    body: bytes | str = b"",
    *,
    http_version: str = "HTTP/1.1",
    timeout: float = 5.0,
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    auto_content_length: bool = True,
) -> RawHttpResponse:
    """Send an exact HTTP/1.1 request without stdlib header normalization."""
    body_bytes = body.encode("utf-8") if isinstance(body, str) else body
    hdrs = list(headers or [])
    lower_names = {k.lower() for k, _ in hdrs}

    if "connection" not in lower_names:
        hdrs.append(("Connection", "close"))

    if auto_content_length and "content-length" not in lower_names and "transfer-encoding" not in lower_names:
        if body_bytes or method.upper() in ("POST", "PUT", "PATCH"):
            hdrs.append(("Content-Length", str(len(body_bytes))))

    head_lines = [f"{method} {path} {http_version}"]
    for k, v in hdrs:
        head_lines.append(f"{k}: {v}")
    raw = ("\r\n".join(head_lines) + "\r\n\r\n").encode("latin-1", errors="surrogateescape") + body_bytes

    return send_raw_bytes(
        host,
        port,
        raw,
        timeout=timeout,
        max_response_bytes=max_response_bytes,
        expect_body=(method.upper() != "HEAD"),
    )
