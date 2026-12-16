"""Isolated rs-preview subprocess lifecycle manager for opaque-box E2E security tests."""

from __future__ import annotations

import atexit
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from .http_raw import RawHttpResponse, send_http_request

DEFAULT_MINIMAL_INDEX_HTML = (
    "<!doctype html><html><head><meta charset='utf-8'><title>RS E2E</title></head>"
    "<body>RS Manager E2E Fixture</body></html>\n"
)

_META_TOKEN_RE_1 = re.compile(
    r"""<meta\b[^>]*\bname\s*=\s*["']rs-preview-token["'][^>]*\bcontent\s*=\s*["']([^"']+)["']""",
    re.IGNORECASE,
)
_META_TOKEN_RE_2 = re.compile(
    r"""<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']rs-preview-token["']""",
    re.IGNORECASE,
)

_UNSET_BY_DEFAULT = (
    "RS_PREVIEW_ALLOW_REMOTE",
    "RS_PREVIEW_TOKEN",
    "RS_PREVIEW_ENABLE_SHELL",
    "LOOL_APP_DATA_DIR",
    "LOOL_UI_DIST",
)


class PreviewError(AssertionError):
    """Base failure raised when rs-preview behaves unexpectedly during a security test."""

    def __init__(self, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.details: dict[str, Any] = details or {}


class ServerCrashError(PreviewError):
    """Raised when rs-preview crashes, exits, or resets a connection unexpectedly."""


class ServerTimeoutError(PreviewError):
    """Raised when rs-preview fails to respond within the bounded deadline."""


def rmtree_force(path: Path) -> None:
    """Remove a directory tree, restoring permissions if files/dirs are read-only."""
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink() or path.is_file():
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return

    def _fix_and_retry(func: Any, target: str, _exc: Any) -> None:
        try:
            parent = os.path.dirname(target)
            if parent and os.path.exists(parent):
                os.chmod(parent, 0o700)
            if os.path.exists(target) and not os.path.islink(target):
                st = os.lstat(target)
                if stat.S_ISDIR(st.st_mode):
                    os.chmod(target, 0o700)
                else:
                    os.chmod(target, 0o600)
            func(target)
        except OSError:
            pass

    try:
        shutil.rmtree(path, onexc=_fix_and_retry)
    except TypeError:
        shutil.rmtree(path, onerror=_fix_and_retry)
    except OSError:
        pass


def allocate_free_port(host: str = "127.0.0.1") -> int:
    """Allocate an ephemeral free TCP port on loopback, never returning port 3000."""
    for _ in range(16):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((host, 0))
            port = int(s.getsockname()[1])
        if port != 3000:
            return port
    raise RuntimeError("Unable to allocate an ephemeral free port distinct from 3000")


def extract_preview_token_from_html(html: str) -> str | None:
    """Extract `<meta name="rs-preview-token" content="...">` regardless of attribute order."""
    m = _META_TOKEN_RE_1.search(html) or _META_TOKEN_RE_2.search(html)
    if not m:
        return None
    val = m.group(1).strip()
    return val if val else None


def _decode_proc_ipv4(hex_ip: str) -> str:
    raw = bytes.fromhex(hex_ip)
    return ".".join(str(b) for b in reversed(raw))


def _decode_proc_ipv6(hex_ip: str) -> str:
    # /proc/net/tcp6 stores 4 x 32-bit little-endian words
    raw = bytes.fromhex(hex_ip)
    reordered = bytearray()
    for off in range(0, 16, 4):
        reordered.extend(reversed(raw[off : off + 4]))
    try:
        return socket.inet_ntop(socket.AF_INET6, bytes(reordered))
    except OSError:
        return hex_ip


def read_proc_status(pid: int) -> dict[str, int]:
    """Read VmRSS (bytes) and Threads count for a Linux PID from /proc/<pid>/status."""
    out: dict[str, int] = {}
    status_path = Path(f"/proc/{pid}/status")
    if not status_path.is_file():
        return out
    try:
        text = status_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        if line.startswith("VmRSS:"):
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                out["vm_rss_bytes"] = int(parts[1]) * 1024
        elif line.startswith("Threads:"):
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                out["threads"] = int(parts[1])
    return out


def inspect_listening_sockets(pid: int) -> list[tuple[str, int]]:
    """Inspect /proc/<pid>/fd and /proc/net/tcp{,6} to find exact bound LISTEN endpoints."""
    fd_dir = Path(f"/proc/{pid}/fd")
    inodes: set[str] = set()
    try:
        for entry in fd_dir.iterdir():
            try:
                target = os.readlink(entry)
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                inodes.add(target[8:-1])
    except OSError:
        return []

    if not inodes:
        return []

    endpoints: list[tuple[str, int]] = []
    for proc_file, is_v6 in ((Path("/proc/net/tcp"), False), (Path("/proc/net/tcp6"), True)):
        if not proc_file.is_file():
            continue
        try:
            lines = proc_file.read_text(encoding="utf-8", errors="replace").splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            cols = line.split()
            if len(cols) < 10:
                continue
            state = cols[3]
            inode = cols[9]
            if state != "0A" or inode not in inodes:
                continue
            local_hex = cols[1]
            if ":" not in local_hex:
                continue
            ip_hex, port_hex = local_hex.split(":", 1)
            port = int(port_hex, 16)
            ip_str = _decode_proc_ipv6(ip_hex) if is_v6 else _decode_proc_ipv4(ip_hex)
            endpoints.append((ip_str, port))
    return endpoints


class PreviewFixture:
    """Manages an isolated rs-preview subprocess on an ephemeral loopback port."""

    def __init__(
        self,
        preview_bin: Path,
        *,
        ui_dist: Path | None = None,
        env_overrides: dict[str, str | None] | None = None,
        unset_env: list[str] | None = None,
        umask: int | None = None,
        cwd_override: Path | None = None,
        expect_startup_failure: bool = False,
        startup_timeout: float = 5.0,
        set_default_host: bool = True,
    ) -> None:
        self.preview_bin = Path(preview_bin).resolve()
        self.ui_dist_override = Path(ui_dist).resolve() if ui_dist is not None else None
        self.env_overrides = dict(env_overrides or {})
        self.unset_env = list(unset_env or [])
        self.umask = umask
        self.cwd_override = Path(cwd_override).resolve() if cwd_override is not None else None
        self.expect_startup_failure = expect_startup_failure
        self.startup_timeout = startup_timeout
        self.set_default_host = set_default_host

        self.base_dir: Path | None = None
        self.data_dir: Path | None = None
        self.home_dir: Path | None = None
        self.work_dir: Path | None = None
        self.dist_dir: Path | None = None
        self.stdout_path: Path | None = None
        self.stderr_path: Path | None = None
        self._stdout_fp: Any = None
        self._stderr_fp: Any = None

        self.host: str = "127.0.0.1"
        self.port: int = 0
        self.proc: subprocess.Popen[bytes] | None = None
        self.preview_token: str | None = None
        self.token_present: bool = False
        self.bootstrap_response: RawHttpResponse | None = None
        self.exit_code: int | None = None
        self._atexit_registered = False

    @property
    def pid(self) -> int | None:
        return self.proc.pid if self.proc is not None else None

    def _prepare_dirs(self) -> None:
        if self.base_dir is not None and self.base_dir.exists():
            return
        self.base_dir = Path(tempfile.mkdtemp(prefix="rs_e2e_preview_"))
        os.chmod(self.base_dir, 0o700)
        self.data_dir = self.base_dir / "data"
        self.home_dir = self.base_dir / "home"
        self.work_dir = self.base_dir / "work"
        for d in (self.data_dir, self.home_dir, self.work_dir):
            d.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(d, 0o700)

        if self.ui_dist_override is not None:
            self.dist_dir = self.ui_dist_override
        else:
            minimal = self.base_dir / "dist"
            minimal.mkdir(mode=0o700, parents=True, exist_ok=True)
            (minimal / "index.html").write_text(DEFAULT_MINIMAL_INDEX_HTML, encoding="utf-8")
            self.dist_dir = minimal

        self.stdout_path = self.base_dir / "stdout.log"
        self.stderr_path = self.base_dir / "stderr.log"

    def _build_env(self) -> dict[str, str]:
        assert self.data_dir is not None and self.home_dir is not None and self.dist_dir is not None
        env = os.environ.copy()
        for key in _UNSET_BY_DEFAULT:
            env.pop(key, None)

        env["PORT"] = str(self.port)
        if self.set_default_host:
            env["RS_PREVIEW_HOST"] = "127.0.0.1"
        else:
            env.pop("RS_PREVIEW_HOST", None)

        env["RS_MANAGER_DATA_DIR"] = str(self.data_dir)
        env["HOME"] = str(self.home_dir)
        env["RS_MANAGER_UI_DIST"] = str(self.dist_dir)

        for key in self.unset_env:
            env.pop(key, None)

        for key, val in self.env_overrides.items():
            if val is None:
                env.pop(key, None)
            else:
                env[key] = val
        return env

    def start(self) -> PreviewFixture:
        """Spawn isolated rs-preview, wait for readiness, and bootstrap token if present."""
        if not self.preview_bin.is_file():
            raise FileNotFoundError(f"rs-preview binary not found at {self.preview_bin}")

        self._prepare_dirs()
        assert self.stdout_path is not None and self.stderr_path is not None and self.work_dir is not None

        self.port = allocate_free_port("127.0.0.1")
        assert self.port != 3000, "Refusing to bind live port 3000"

        env = self._build_env()
        self._stdout_fp = open(self.stdout_path, "wb")
        self._stderr_fp = open(self.stderr_path, "wb")

        popen_kwargs: dict[str, Any] = {
            "env": env,
            "cwd": str(self.cwd_override or self.work_dir),
            "stdout": self._stdout_fp,
            "stderr": self._stderr_fp,
            "start_new_session": True,
        }
        if self.umask is not None:
            popen_kwargs["umask"] = self.umask

        self.proc = subprocess.Popen([str(self.preview_bin)], **popen_kwargs)
        self.exit_code = None
        self.preview_token = None
        self.token_present = False
        self.bootstrap_response = None

        if not self._atexit_registered:
            atexit.register(self.stop)
            self._atexit_registered = True

        deadline = time.monotonic() + self.startup_timeout

        if self.expect_startup_failure:
            while time.monotonic() < deadline:
                rc = self.proc.poll()
                if rc is not None:
                    self.exit_code = rc
                    return self
                # Also check if it unexpectedly opened the TCP port
                try:
                    with socket.create_connection(("127.0.0.1", self.port), timeout=0.15):
                        # Process started listening when failure was expected
                        return self
                except OSError:
                    time.sleep(0.08)
            self.exit_code = self.proc.poll()
            return self

        # Wait for TCP socket to accept connections
        ready = False
        while time.monotonic() < deadline:
            rc = self.proc.poll()
            if rc is not None:
                self.exit_code = rc
                raise ServerCrashError(
                    f"rs-preview exited during startup with code {rc}",
                    details={
                        "exit_code": rc,
                        "stderr_tail": self.stderr_tail(),
                        "stdout_tail": self.stdout_tail(),
                    },
                )
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.25):
                    ready = True
                    break
            except OSError:
                time.sleep(0.05)

        if not ready:
            stderr = self.stderr_tail()
            self.stop(remove_dirs=False)
            raise ServerTimeoutError(
                f"rs-preview did not bind 127.0.0.1:{self.port} within {self.startup_timeout}s",
                details={"stderr_tail": stderr, "stdout_tail": self.stdout_tail()},
            )

        # Bootstrap per-boot token from GET / (pre-fix compatible: absent token does NOT crash)
        explicit_tok = env.get("RS_PREVIEW_TOKEN")
        try:
            resp = send_http_request(
                "127.0.0.1",
                self.port,
                "GET",
                "/",
                headers=[("Host", f"127.0.0.1:{self.port}"), ("Connection", "close")],
                timeout=3.0,
            )
            self.bootstrap_response = resp
            extracted = extract_preview_token_from_html(resp.text())
            if extracted:
                self.preview_token = extracted
                self.token_present = True
            elif explicit_tok:
                self.preview_token = explicit_tok
                self.token_present = False
        except OSError:
            if explicit_tok:
                self.preview_token = explicit_tok

        return self

    def stdout_tail(self, lines: int = 30) -> str:
        if self.stdout_path is None or not self.stdout_path.is_file():
            return ""
        try:
            text = self.stdout_path.read_text(encoding="utf-8", errors="replace")
            return "\n".join(text.splitlines()[-lines:])
        except OSError:
            return ""

    def stderr_tail(self, lines: int = 30) -> str:
        if self.stderr_path is None or not self.stderr_path.is_file():
            return ""
        try:
            text = self.stderr_path.read_text(encoding="utf-8", errors="replace")
            return "\n".join(text.splitlines()[-lines:])
        except OSError:
            return ""

    def default_api_headers(
        self,
        *,
        include_token: bool = True,
        extra_headers: list[tuple[str, str]] | dict[str, str] | None = None,
    ) -> list[tuple[str, str]]:
        base: list[tuple[str, str]] = [
            ("Host", f"127.0.0.1:{self.port}"),
            ("Origin", f"http://127.0.0.1:{self.port}"),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("Connection", "close"),
        ]
        if include_token and self.preview_token:
            base.append(("X-RS-Preview-Token", self.preview_token))

        if extra_headers is None:
            return base

        overrides = list(extra_headers.items()) if isinstance(extra_headers, dict) else list(extra_headers)
        override_keys = {k.lower() for k, _ in overrides}
        merged = [(k, v) for k, v in base if k.lower() not in override_keys]
        merged.extend(overrides)
        return merged

    def api_post(
        self,
        cmd: str,
        payload: Any = None,
        *,
        headers: list[tuple[str, str]] | dict[str, str] | None = None,
        raw_headers: list[tuple[str, str]] | None = None,
        include_token: bool = True,
        timeout: float = 5.0,
        raw_body: bytes | str | None = None,
    ) -> RawHttpResponse:
        """Issue POST /api/<cmd> to this isolated rs-preview instance with crash/timeout detection."""
        if self.proc is None:
            raise ServerCrashError("rs-preview process is not started")
        rc = self.proc.poll()
        if rc is not None:
            self.exit_code = rc
            raise ServerCrashError(
                f"rs-preview already exited before /api/{cmd} (exit_code={rc})",
                details={"exit_code": rc, "stderr_tail": self.stderr_tail()},
            )

        if raw_body is not None:
            body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
        else:
            body_obj = {} if payload is None else payload
            body_bytes = json.dumps(body_obj).encode("utf-8")

        req_headers = (
            list(raw_headers)
            if raw_headers is not None
            else self.default_api_headers(include_token=include_token, extra_headers=headers)
        )

        path = f"/api/{cmd.lstrip('/')}"
        try:
            return send_http_request(
                "127.0.0.1",
                self.port,
                "POST",
                path,
                headers=req_headers,
                body=body_bytes,
                timeout=timeout,
            )
        except (socket.timeout, TimeoutError) as exc:
            raise ServerTimeoutError(
                f"Timeout ({timeout}s) calling POST {path}",
                details={
                    "endpoint": path,
                    "timeout": timeout,
                    "pid": self.pid,
                    "stderr_tail": self.stderr_tail(),
                },
            ) from exc
        except (ConnectionResetError, BrokenPipeError, EOFError, ConnectionRefusedError, OSError) as exc:
            time.sleep(0.05)
            rc_after = self.proc.poll() if self.proc is not None else None
            self.exit_code = rc_after
            raise ServerCrashError(
                f"Connection failed during POST {path}: {exc} (exit_code={rc_after})",
                details={
                    "endpoint": path,
                    "error": str(exc),
                    "exit_code": rc_after,
                    "pid": self.pid,
                    "stderr_tail": self.stderr_tail(),
                },
            ) from exc

    def raw_get(
        self,
        path: str,
        *,
        headers: list[tuple[str, str]] | None = None,
        timeout: float = 5.0,
    ) -> RawHttpResponse:
        hdrs = headers if headers is not None else [("Host", f"127.0.0.1:{self.port}"), ("Connection", "close")]
        return send_http_request("127.0.0.1", self.port, "GET", path, headers=hdrs, timeout=timeout)

    def read_proc_status(self) -> dict[str, int]:
        if self.proc is None or self.proc.poll() is not None:
            return {}
        return read_proc_status(self.proc.pid)

    def get_bound_tcp_endpoints(self) -> list[tuple[str, int]]:
        if self.proc is None or self.proc.poll() is not None:
            return []
        return inspect_listening_sockets(self.proc.pid)

    def is_healthy(self, timeout: float = 2.0) -> bool:
        if self.proc is None or self.proc.poll() is not None:
            return False
        try:
            resp = self.api_post("get_bookmarks", {}, timeout=timeout)
            return resp.status_code == 200
        except Exception:
            return False

    def stop(self, *, remove_dirs: bool = True) -> None:
        proc = self.proc
        self.proc = None
        if proc is not None:
            try:
                was_alive = proc.poll() is None
                pg_signaled = False
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                    pg_signaled = True
                except (ProcessLookupError, PermissionError):
                    pass
                except OSError:
                    if was_alive:
                        proc.terminate()

                if was_alive:
                    try:
                        proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass
                        except OSError:
                            proc.kill()
                        try:
                            proc.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
                elif pg_signaled:
                    time.sleep(0.05)

                # Always attempt final SIGKILL on the process group so no grandchildren survive
                # even when `rs-preview` itself already crashed or exited before `stop()`.
                if pg_signaled:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass

                self.exit_code = proc.returncode
            except OSError:
                pass

        for fp_attr in ("_stdout_fp", "_stderr_fp"):
            fp = getattr(self, fp_attr, None)
            if fp is not None:
                try:
                    fp.close()
                except OSError:
                    pass
                setattr(self, fp_attr, None)

        if remove_dirs and self.base_dir is not None:
            rmtree_force(self.base_dir)
            self.base_dir = None
            self.data_dir = None
            self.home_dir = None
            self.work_dir = None
            self.dist_dir = None

        if remove_dirs and self._atexit_registered:
            try:
                atexit.unregister(self.stop)
            except Exception:
                pass
            self._atexit_registered = False

    def restart(self) -> PreviewFixture:
        """Stop the current process group and launch a fresh isolated rs-preview."""
        self.stop(remove_dirs=True)
        return self.start()

    def __enter__(self) -> PreviewFixture:
        return self.start()

    def __exit__(self, _exc_type: Any, _exc_val: Any, _exc_tb: Any) -> None:
        self.stop(remove_dirs=True)
