"""Pure-stdlib threaded loopback mock servers (WebDAV, canary HTTP, FTP, TCP tarpit)."""

from __future__ import annotations

import http.server
import socket
import socketserver
import threading
from typing import Any


def _parse_content_length(headers: Any) -> int:
    """Safely parse Content-Length header, defaulting to 0 on missing/invalid/negative values."""
    raw = headers.get("Content-Length")
    if raw is None:
        return 0
    try:
        return max(0, int(str(raw).strip()))
    except (TypeError, ValueError):
        return 0


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


class MockCanaryHttpServer:
    """Loopback HTTP server that counts and records any unexpected redirect/SSRF hits."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.requests: list[dict[str, Any]] = []
        self._server: _ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    @property
    def hits(self) -> int:
        with self._lock:
            return len(self.requests)

    def reset(self) -> None:
        with self._lock:
            self.requests.clear()

    def start(self) -> MockCanaryHttpServer:
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def _handle_any(self) -> None:
                length = _parse_content_length(self.headers)
                body = self.rfile.read(min(length, 65536)) if length > 0 else b""
                with parent._lock:
                    parent.requests.append(
                        {
                            "method": self.command,
                            "path": self.path,
                            "headers": dict(self.headers.items()),
                            "body": body,
                        }
                    )
                payload = b"INTERNAL_CANARY_DATA"
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(payload)

            do_GET = _handle_any
            do_POST = _handle_any
            do_PUT = _handle_any
            do_HEAD = _handle_any
            do_DELETE = _handle_any
            do_PROPFIND = _handle_any
            do_OPTIONS = _handle_any

        self._server = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> MockCanaryHttpServer:
        return self.start()

    def __exit__(self, _t: Any, _v: Any, _tb: Any) -> None:
        self.stop()


class MockWebDavServer:
    """Configurable pure-stdlib loopback WebDAV server for auth, redirect, and XML tests."""

    def __init__(
        self,
        *,
        mode: str = "normal",
        redirect_status: int = 302,
        redirect_target: str = "",
        files: dict[str, bytes] | None = None,
        oversized_mb: int = 18,
    ) -> None:
        self._lock = threading.Lock()
        self.mode = mode
        self.redirect_status = redirect_status
        self.redirect_target = redirect_target
        self.files: dict[str, bytes] = dict(files or {"/payload.txt": b"WEBDAV_PAYLOAD_DATA"})
        self.oversized_mb = oversized_mb
        self.uploaded: dict[str, bytes] = {}
        self.requests: list[dict[str, Any]] = []
        self._server: _ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    def reset_requests(self) -> None:
        with self._lock:
            self.requests.clear()

    def start(self) -> MockWebDavServer:
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def _record(self) -> None:
                with parent._lock:
                    parent.requests.append(
                        {
                            "method": self.command,
                            "path": self.path,
                            "requestline": self.requestline,
                            "authorization": self.headers.get("Authorization"),
                            "headers": list(self.headers.items()),
                        }
                    )

            def _send_redirect(self) -> None:
                body = b"Redirecting"
                self.send_response(parent.redirect_status)
                self.send_header("Location", parent.redirect_target)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def do_PROPFIND(self) -> None:
                self._record()
                length = _parse_content_length(self.headers)
                if length > 0:
                    self.rfile.read(min(length, 65536))

                if parent.mode == "redirect":
                    self._send_redirect()
                    return

                if parent.mode == "xxe":
                    xml = (
                        '<?xml version="1.0" encoding="utf-8"?>'
                        '<!DOCTYPE d [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
                        '<D:multistatus xmlns:D="DAV:">'
                        "<D:response><D:href>/&xxe;</D:href>"
                        "<D:propstat><D:prop><D:getcontentlength>12</D:getcontentlength></D:prop>"
                        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                        "</D:multistatus>"
                    ).encode("utf-8")
                    self.send_response(207, "Multi-Status")
                    self.send_header("Content-Type", "application/xml; charset=utf-8")
                    self.send_header("Content-Length", str(len(xml)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(xml)
                    return

                if parent.mode == "traversal_207":
                    xml = (
                        '<?xml version="1.0" encoding="utf-8"?>'
                        '<D:multistatus xmlns:D="DAV:">'
                        "<D:response><D:href>/../../../etc/passwd</D:href>"
                        "<D:propstat><D:prop><D:getcontentlength>123</D:getcontentlength></D:prop>"
                        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                        "</D:multistatus>"
                    ).encode("utf-8")
                    self.send_response(207, "Multi-Status")
                    self.send_header("Content-Type", "application/xml; charset=utf-8")
                    self.send_header("Content-Length", str(len(xml)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(xml)
                    return

                if parent.mode == "oversized_207":
                    prefix = b'<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
                    suffix = b"</D:multistatus>"
                    chunk = b"<!-- " + (b"X" * (65536 - 10)) + b" -->\n"
                    total_chunks = max(1, (parent.oversized_mb * 1024 * 1024) // len(chunk))
                    total_len = len(prefix) + total_chunks * len(chunk) + len(suffix)
                    self.send_response(207, "Multi-Status")
                    self.send_header("Content-Type", "application/xml; charset=utf-8")
                    self.send_header("Content-Length", str(total_len))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    try:
                        self.wfile.write(prefix)
                        for _ in range(total_chunks):
                            self.wfile.write(chunk)
                        self.wfile.write(suffix)
                    except OSError:
                        pass
                    return

                # Normal mode: return valid minimal 207 listing
                items = [
                    "<D:response><D:href>/</D:href>"
                    "<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>"
                    "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                ]
                for fname, fdata in parent.files.items():
                    href = fname if fname.startswith("/") else f"/{fname}"
                    items.append(
                        f"<D:response><D:href>{href}</D:href>"
                        f"<D:propstat><D:prop><D:getcontentlength>{len(fdata)}</D:getcontentlength></D:prop>"
                        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                    )
                xml = (
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<D:multistatus xmlns:D="DAV:">'
                    + "".join(items)
                    + "</D:multistatus>"
                ).encode("utf-8")
                self.send_response(207, "Multi-Status")
                self.send_header("Content-Type", "application/xml; charset=utf-8")
                self.send_header("Content-Length", str(len(xml)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(xml)

            def do_GET(self) -> None:
                self._record()
                if parent.mode == "redirect":
                    self._send_redirect()
                    return
                key = self.path.split("?", 1)[0]
                data = parent.files.get(key)
                if data is None:
                    data = parent.files.get(key.lstrip("/"))
                if data is None:
                    body = b"Not Found"
                    self.send_response(404)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(data)

            def do_PUT(self) -> None:
                self._record()
                length = _parse_content_length(self.headers)
                data = self.rfile.read(min(length, 4 * 1024 * 1024)) if length > 0 else b""
                if parent.mode == "redirect":
                    self._send_redirect()
                    return
                with parent._lock:
                    parent.uploaded[self.path] = data
                self.send_response(201)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()

            def do_OPTIONS(self) -> None:
                self._record()
                self.send_response(200)
                self.send_header("DAV", "1, 2")
                self.send_header("Allow", "OPTIONS, GET, PUT, PROPFIND")
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()

        self._server = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> MockWebDavServer:
        return self.start()

    def __exit__(self, _t: Any, _v: Any, _tb: Any) -> None:
        self.stop()


class MockFtpServer:
    """Minimal RFC 959 loopback FTP server with raw command recording and PASV data transfers."""

    def __init__(
        self,
        *,
        files: dict[str, bytes] | None = None,
        stream_zero_mb: int | None = None,
        stream_zero_name: str = "huge.bin",
    ) -> None:
        self._lock = threading.Lock()
        self.files: dict[str, bytes] = dict(files or {"payload.txt": b"FTP_PAYLOAD_DATA"})
        self.stream_zero_mb = stream_zero_mb
        self.stream_zero_name = stream_zero_name
        self.recorded_commands: list[str] = []
        self._server: _ThreadingTCPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    def reset_commands(self) -> None:
        with self._lock:
            self.recorded_commands.clear()

    def get_commands(self) -> list[str]:
        with self._lock:
            return list(self.recorded_commands)

    def start(self) -> MockFtpServer:
        parent = self

        class FtpHandler(socketserver.StreamRequestHandler):
            def handle(self) -> None:
                self.request.settimeout(10.0)
                pasv_sock: socket.socket | None = None
                cwd = "/"

                def send_line(msg: str) -> None:
                    self.wfile.write((msg + "\r\n").encode("ascii", errors="replace"))
                    self.wfile.flush()

                def accept_data() -> socket.socket | None:
                    nonlocal pasv_sock
                    if pasv_sock is None:
                        return None
                    try:
                        pasv_sock.settimeout(5.0)
                        conn, _ = pasv_sock.accept()
                        conn.settimeout(10.0)
                        return conn
                    except OSError:
                        return None
                    finally:
                        try:
                            pasv_sock.close()
                        except OSError:
                            pass
                        pasv_sock = None

                try:
                    send_line("220 RS-E2E Mock FTP Ready")
                    while True:
                        raw_line = self.rfile.readline(8192)
                        if not raw_line:
                            break
                        line = raw_line.decode("latin-1", errors="replace").rstrip("\r\n")
                        if not line:
                            continue
                        with parent._lock:
                            parent.recorded_commands.append(line)

                        parts = line.split(" ", 1)
                        cmd = parts[0].upper()
                        arg = parts[1] if len(parts) > 1 else ""

                        if cmd == "USER":
                            send_line("331 Username ok, need password")
                        elif cmd == "PASS":
                            send_line("230 Login successful")
                        elif cmd == "SYST":
                            send_line("215 UNIX Type: L8")
                        elif cmd == "FEAT":
                            send_line("211-Features:")
                            send_line(" PASV")
                            send_line(" UTF8")
                            send_line("211 End")
                        elif cmd in ("OPTS", "TYPE", "NOOP"):
                            send_line("200 Command okay")
                        elif cmd == "PWD":
                            send_line(f'257 "{cwd}" is current directory')
                        elif cmd == "CWD":
                            cwd = arg or "/"
                            send_line("250 Directory changed")
                        elif cmd == "PASV":
                            if pasv_sock is not None:
                                try:
                                    pasv_sock.close()
                                except OSError:
                                    pass
                            pasv_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                            pasv_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                            pasv_sock.bind(("127.0.0.1", 0))
                            pasv_sock.listen(1)
                            dport = int(pasv_sock.getsockname()[1])
                            p1, p2 = dport >> 8, dport & 0xFF
                            send_line(f"227 Entering Passive Mode (127,0,0,1,{p1},{p2}).")
                        elif cmd in ("LIST", "NLST", "MLSD"):
                            send_line("150 Opening data connection")
                            dconn = accept_data()
                            if dconn is not None:
                                try:
                                    listing_lines = []
                                    for fname, fdata in parent.files.items():
                                        base = fname.lstrip("/")
                                        listing_lines.append(
                                            f"-rw-r--r-- 1 user group {len(fdata)} Jan 01 00:00 {base}\r\n"
                                        )
                                    if parent.stream_zero_mb:
                                        sz = parent.stream_zero_mb * 1024 * 1024
                                        listing_lines.append(
                                            f"-rw-r--r-- 1 user group {sz} Jan 01 00:00 {parent.stream_zero_name}\r\n"
                                        )
                                    dconn.sendall("".join(listing_lines).encode("utf-8"))
                                except OSError:
                                    pass
                                finally:
                                    dconn.close()
                            send_line("226 Transfer complete")
                        elif cmd == "SIZE":
                            base = arg.rsplit("/", 1)[-1]
                            if parent.stream_zero_mb and base == parent.stream_zero_name:
                                send_line(f"213 {parent.stream_zero_mb * 1024 * 1024}")
                            elif base in parent.files:
                                send_line(f"213 {len(parent.files[base])}")
                            else:
                                send_line("550 File not found")
                        elif cmd == "RETR":
                            base = arg.rsplit("/", 1)[-1]
                            if parent.stream_zero_mb and base == parent.stream_zero_name:
                                send_line("150 Opening binary mode data connection")
                                dconn = accept_data()
                                if dconn is not None:
                                    try:
                                        chunk = b"\x00" * 65536
                                        total_chunks = (parent.stream_zero_mb * 1024 * 1024) // len(chunk)
                                        for _ in range(total_chunks):
                                            dconn.sendall(chunk)
                                    except OSError:
                                        pass
                                    finally:
                                        dconn.close()
                                send_line("226 Transfer complete")
                            else:
                                data = parent.files.get(base, parent.files.get(arg.lstrip("/")))
                                if data is None:
                                    send_line("550 File not found")
                                else:
                                    send_line("150 Opening binary mode data connection")
                                    dconn = accept_data()
                                    if dconn is not None:
                                        try:
                                            dconn.sendall(data)
                                        except OSError:
                                            pass
                                        finally:
                                            dconn.close()
                                    send_line("226 Transfer complete")
                        elif cmd == "STOR":
                            send_line("150 Ready to receive data")
                            dconn = accept_data()
                            if dconn is not None:
                                try:
                                    while dconn.recv(65536):
                                        pass
                                except OSError:
                                    pass
                                finally:
                                    dconn.close()
                            send_line("226 Transfer complete")
                        elif cmd == "QUIT":
                            send_line("221 Goodbye")
                            break
                        else:
                            # Acknowledge unknown/injected commands so client doesn't stall while we log them
                            send_line("250 OK")
                except OSError:
                    pass
                finally:
                    if pasv_sock is not None:
                        try:
                            pasv_sock.close()
                        except OSError:
                            pass

        self._server = _ThreadingTCPServer(("127.0.0.1", 0), FtpHandler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> MockFtpServer:
        return self.start()

    def __exit__(self, _t: Any, _v: Any, _tb: Any) -> None:
        self.stop()


class MockTcpTarpitServer:
    """Loopback TCP listener that accepts sockets and sends no bytes (timeout enforcement test)."""

    def __init__(self) -> None:
        self._stop_event = threading.Event()
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self._clients: list[socket.socket] = []
        self._lock = threading.Lock()
        self.port: int = 0

    def start(self) -> MockTcpTarpitServer:
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(16)
        self._sock.settimeout(0.25)
        self.port = int(self._sock.getsockname()[1])

        def _accept_loop() -> None:
            assert self._sock is not None
            while not self._stop_event.is_set():
                try:
                    conn, _ = self._sock.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                with self._lock:
                    self._clients.append(conn)

        self._thread = threading.Thread(target=_accept_loop, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop_event.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
        with self._lock:
            for c in self._clients:
                try:
                    c.close()
                except OSError:
                    pass
            self._clients.clear()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> MockTcpTarpitServer:
        return self.start()

    def __exit__(self, _t: Any, _v: Any, _tb: Any) -> None:
        self.stop()
