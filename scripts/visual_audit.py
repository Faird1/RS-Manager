#!/usr/bin/env python3
"""
RS Manager — Automated Mobile Visual & Layout Auditor (Playwright)

Captures 2x DPR screenshots across phone portrait, landscape, drawer,
context sheet, multi-select, light theme, and desktop viewports, and runs
DOM/geometry assertions (console/page errors, horizontal overflow, 50/50
side-by-side dual pane, >=68% file-list chrome ratio, zero bottom-bar overlaps).
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import stat
import sys
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from playwright.sync_api import Browser, BrowserContext, Page, sync_playwright

DEFAULT_URL = "http://localhost:3000"
DEFAULT_OUT_DIR: str | None = None
DEFAULT_OUT_DIR_PREFIX = "rs-visual-audit-"
EXPECTED_OUTPUT_FILES: tuple[str, ...] = (
    "01_phone_390_dark.png",
    "02_phone_412_dark.png",
    "03_phone_412_light.png",
    "04_phone_drawer.png",
    "05_phone_context_sheet.png",
    "06_phone_selection_bar.png",
    "07_phone_landscape_844.png",
    "08_desktop_1280.png",
    "report.json",
)


def validate_url(url: str) -> str:
    if not isinstance(url, str) or not url or url != url.strip():
        raise ValueError(
            f"Invalid --url: must be a non-empty http:// or https:// URL (got {url!r})"
        )
    if any(
        ord(ch) < 0x20 or ord(ch) == 0x7F or 0x80 <= ord(ch) <= 0x9F
        for ch in url
    ):
        raise ValueError("Invalid --url: control characters are not permitted")
    if "\\" in url or any(ch.isspace() for ch in url):
        raise ValueError(
            "Invalid --url: backslashes and whitespace characters are not permitted"
        )
    parsed = urlparse(url)
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError(
            f"Invalid --url scheme {parsed.scheme!r}: only http:// and https:// are allowed"
        )
    if not parsed.netloc or not parsed.hostname:
        raise ValueError(f"Invalid --url: missing host in {url!r}")
    if (
        "\\" in parsed.netloc
        or any(ch.isspace() for ch in parsed.netloc)
        or "@" in parsed.netloc
    ):
        raise ValueError(
            f"Invalid --url authority {parsed.netloc!r}: userinfo, backslashes, and whitespace are not permitted"
        )
    hostname = parsed.hostname
    if (
        not hostname
        or "\\" in hostname
        or any(ch.isspace() for ch in hostname)
        or any(ch in hostname for ch in ("/", "?", "#", "@", "%"))
    ):
        raise ValueError(f"Invalid --url hostname: {hostname!r}")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"Invalid --url port in {url!r}: {exc}") from exc
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"Invalid --url port out of range: {port}")
    host_part = f"[{hostname}]" if ":" in hostname else hostname
    expected_netloc = f"{host_part}:{port}" if port is not None else host_part
    if parsed.netloc.lower() != expected_netloc.lower():
        raise ValueError(f"Invalid --url authority: {parsed.netloc!r}")
    return url


def _validate_timeout_ms(timeout_ms: int) -> int:
    if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or timeout_ms <= 0:
        raise ValueError(f"timeout_ms must be a positive integer, got {timeout_ms!r}")
    return timeout_ms


def _is_trusted_os_ancestor_symlink(path: Path, st: os.stat_result) -> bool:
    """Permit root-owned OS top-level symlinks (e.g. macOS /tmp -> /private/tmp)
    only when both the symlink and its parent directory are root-owned and not
    group- or world-writable."""
    if not hasattr(os, "getuid"):
        return False
    if st.st_uid != 0:
        return False
    parent = path.parent
    if parent == path:
        return False
    try:
        parent_st = os.lstat(parent)
    except OSError:
        return False
    if parent_st.st_uid != 0:
        return False
    return not (parent_st.st_mode & (stat.S_IWGRP | stat.S_IWOTH))


def _walk_and_check_path_symlinks(
    raw_path: Path,
    *,
    allow_trusted_os_leaf: bool,
    label: str,
) -> Path:
    if raw_path.is_absolute():
        cur = Path(raw_path.anchor)
        parts = raw_path.parts[1:]
    else:
        cwd = Path.cwd()
        cur = Path(cwd.anchor)
        parts = cwd.parts[1:] + raw_path.parts

    # Walk path components BEFORE normalizing ".." so a symlink hidden inside
    # "<symlink>/subdir" or "<symlink>/sub/.." is caught immediately.
    for idx, part in enumerate(parts):
        is_last = idx == len(parts) - 1
        if part in ("", "."):
            continue
        if part == "..":
            try:
                cur_st = os.lstat(cur)
            except FileNotFoundError:
                pass
            else:
                if stat.S_ISLNK(cur_st.st_mode) and not _is_trusted_os_ancestor_symlink(
                    cur, cur_st
                ):
                    raise ValueError(f"Refusing symlink in {label} path: {cur}")
            cur = cur.parent
            continue

        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(st.st_mode):
            if (is_last and not allow_trusted_os_leaf) or not _is_trusted_os_ancestor_symlink(
                cur, st
            ):
                raise ValueError(f"Refusing symlink in {label} path: {cur}")
        elif not stat.S_ISDIR(st.st_mode):
            raise ValueError(f"{label.capitalize()} path component is not a directory: {cur}")

    # Explicit leaf check catches broken/dangling symlinks and trailing ".." landing on a symlink.
    try:
        leaf_st = os.lstat(cur)
    except FileNotFoundError:
        pass
    else:
        if stat.S_ISLNK(leaf_st.st_mode):
            if not allow_trusted_os_leaf or not _is_trusted_os_ancestor_symlink(cur, leaf_st):
                raise ValueError(f"Refusing symlink in {label} path: {cur}")
        elif not stat.S_ISDIR(leaf_st.st_mode):
            raise ValueError(f"{label.capitalize()} path exists and is not a directory: {cur}")

    return cur


def _resolve_validated_temp_base() -> Path:
    if tempfile.tempdir is None:
        for env_name in ("TMPDIR", "TEMP", "TMP"):
            env_val = os.environ.get(env_name)
            if not env_val:
                continue
            if "\x00" in env_val:
                raise ValueError(f"Invalid temporary directory path in {env_name}")
            candidate = _walk_and_check_path_symlinks(
                Path(env_val),
                allow_trusted_os_leaf=True,
                label="temporary directory",
            )
            try:
                cand_st = os.stat(candidate)
            except OSError:
                continue
            if stat.S_ISDIR(cand_st.st_mode) and os.access(candidate, os.W_OK | os.X_OK):
                break

    was_tempdir_unset = tempfile.tempdir is None
    base_str = tempfile.gettempdir()
    try:
        if not base_str or "\x00" in base_str:
            raise ValueError("Resolved temporary directory path is invalid")
        base = _walk_and_check_path_symlinks(
            Path(base_str),
            allow_trusted_os_leaf=True,
            label="temporary directory",
        )
        try:
            base_st = os.stat(base)
        except OSError as exc:
            raise ValueError(
                f"Temporary directory does not exist or is inaccessible: {base}"
            ) from exc
        if not stat.S_ISDIR(base_st.st_mode):
            raise ValueError(f"Temporary path is not a directory: {base}")
    except BaseException:
        if was_tempdir_unset:
            tempfile.tempdir = None
        raise
    return base


def _validate_output_targets_fd(out_dir: Path, dir_fd: int) -> None:
    for filename in EXPECTED_OUTPUT_FILES:
        candidate = out_dir / filename
        try:
            st = os.lstat(filename, dir_fd=dir_fd)
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(st.st_mode):
            raise ValueError(f"Refusing to overwrite symlink output file: {candidate}")
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"Existing output path is not a regular file: {candidate}")
        if hasattr(os, "getuid") and st.st_uid != os.getuid():
            raise PermissionError(
                f"Existing output file is not owned by current user: {candidate}"
            )


def _prepare_explicit_output_dir_path(raw_out_dir: str | Path) -> Path:
    raw_str = os.fspath(raw_out_dir)
    if not raw_str or not raw_str.strip() or "\x00" in raw_str:
        raise ValueError("Output directory path must be a non-empty valid path")

    target = _walk_and_check_path_symlinks(
        Path(raw_str),
        allow_trusted_os_leaf=False,
        label="output directory",
    )
    if target == Path(target.anchor):
        raise ValueError(f"Refusing to use filesystem root as output directory: {target}")

    try:
        leaf_st = os.lstat(target)
    except FileNotFoundError:
        # Create missing components top-down with mode 0o700 (avoids silent 0755 creation)
        missing: list[Path] = []
        probe = target
        while probe != probe.parent:
            try:
                os.lstat(probe)
                break
            except FileNotFoundError:
                missing.append(probe)
                probe = probe.parent
        for directory in reversed(missing):
            try:
                os.mkdir(directory, 0o700)
            except FileExistsError:
                existing_st = os.lstat(directory)
                if stat.S_ISLNK(existing_st.st_mode):
                    raise ValueError(
                        f"Refusing symlink in output directory path: {directory}"
                    ) from None
                if not stat.S_ISDIR(existing_st.st_mode):
                    raise ValueError(
                        f"Output path component is not a directory: {directory}"
                    ) from None
                if hasattr(os, "getuid") and existing_st.st_uid != os.getuid():
                    raise PermissionError(
                        f"Output directory component is not owned by current user: {directory}"
                    ) from None
            else:
                os.chmod(directory, 0o700)
    else:
        if stat.S_ISLNK(leaf_st.st_mode):
            raise ValueError(f"Refusing symlink output directory: {target}")
        if not stat.S_ISDIR(leaf_st.st_mode):
            raise ValueError(f"Output path exists and is not a directory: {target}")

    return target


def _open_verified_dir_fd(
    out_dir: Path,
    *,
    allow_existing_targets_check: bool = True,
) -> int:
    raw_str = os.fspath(out_dir)
    if not raw_str or not raw_str.strip() or "\x00" in raw_str:
        raise ValueError("Output directory path must be a non-empty valid path")

    target = _walk_and_check_path_symlinks(
        Path(raw_str),
        allow_trusted_os_leaf=False,
        label="output directory",
    )
    if target == Path(target.anchor):
        raise ValueError(f"Refusing to use filesystem root as output directory: {target}")

    try:
        leaf_st = os.lstat(target)
    except FileNotFoundError as exc:
        raise ValueError(f"Output directory does not exist: {target}") from exc
    if stat.S_ISLNK(leaf_st.st_mode):
        raise ValueError(f"Refusing symlink output directory: {target}")
    if not stat.S_ISDIR(leaf_st.st_mode):
        raise ValueError(f"Output path exists and is not a directory: {target}")

    # Pin leaf directory via O_NOFOLLOW | O_DIRECTORY to prevent TOCTOU swaps
    dir_flags = os.O_RDONLY
    if hasattr(os, "O_DIRECTORY"):
        dir_flags |= os.O_DIRECTORY
    if hasattr(os, "O_NOFOLLOW"):
        dir_flags |= os.O_NOFOLLOW
    try:
        dir_fd = os.open(target, dir_flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError(f"Refusing symlink output directory: {target}") from exc
        if exc.errno == errno.ENOTDIR:
            raise ValueError(f"Output path is not a directory: {target}") from exc
        raise

    try:
        fst = os.fstat(dir_fd)
        if not stat.S_ISDIR(fst.st_mode):
            raise ValueError(f"Output path is not a directory: {target}")
        if hasattr(os, "getuid") and fst.st_uid != os.getuid():
            raise PermissionError(
                f"Output directory is not owned by current user: {target}"
            )
        if fst.st_mode & stat.S_ISVTX:
            raise PermissionError(
                f"Refusing shared sticky directory as output directory: {target}"
            )
        if hasattr(os, "fchmod"):
            os.fchmod(dir_fd, 0o700)
        else:
            os.chmod(target, 0o700)
        if allow_existing_targets_check:
            _validate_output_targets_fd(target, dir_fd)
    except BaseException:
        os.close(dir_fd)
        raise

    return dir_fd


def _prepare_output_dir_with_fd(raw_out_dir: str | Path | None) -> tuple[Path, int]:
    if raw_out_dir is None:
        base_dir = _resolve_validated_temp_base()
        created = Path(tempfile.mkdtemp(prefix=DEFAULT_OUT_DIR_PREFIX, dir=str(base_dir)))
        dir_fd = _open_verified_dir_fd(created, allow_existing_targets_check=True)
        return created, dir_fd

    target = _prepare_explicit_output_dir_path(raw_out_dir)
    dir_fd = _open_verified_dir_fd(target, allow_existing_targets_check=True)
    return target, dir_fd


def prepare_output_dir(raw_out_dir: str | Path | None) -> Path:
    target, dir_fd = _prepare_output_dir_with_fd(raw_out_dir)
    os.close(dir_fd)
    return target


def write_output_file(
    out_dir: Path,
    filename: str,
    data: bytes,
    *,
    dir_fd: int | None = None,
) -> Path:
    if (
        not filename
        or "\x00" in filename
        or "/" in filename
        or "\\" in filename
        or filename in (".", "..")
    ):
        raise ValueError(f"Invalid output filename: {filename!r}")

    target = out_dir / filename
    owned_dir_fd: int | None = None
    if dir_fd is None:
        owned_dir_fd = _open_verified_dir_fd(out_dir, allow_existing_targets_check=False)
        active_dir_fd = owned_dir_fd
    else:
        active_dir_fd = dir_fd

    try:
        try:
            st = os.lstat(filename, dir_fd=active_dir_fd)
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISLNK(st.st_mode):
                raise ValueError(f"Refusing to overwrite symlink output file: {target}")
            if not stat.S_ISREG(st.st_mode):
                raise ValueError(f"Output path is not a regular file: {target}")
            if hasattr(os, "getuid") and st.st_uid != os.getuid():
                raise PermissionError(
                    f"Output file is not owned by current user: {target}"
                )

        # Open WITHOUT O_TRUNC so ownership & regular-file checks complete before truncation.
        flags = os.O_WRONLY | os.O_CREAT
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        if hasattr(os, "O_NONBLOCK"):
            flags |= os.O_NONBLOCK
        try:
            fd = os.open(filename, flags, 0o600, dir_fd=active_dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(
                    f"Refusing to overwrite symlink output file: {target}"
                ) from exc
            if exc.errno == errno.ENXIO:
                raise ValueError(f"Output path is not a regular file: {target}") from exc
            if exc.errno == errno.EISDIR:
                raise ValueError(
                    f"Output path is a directory, not a regular file: {target}"
                ) from exc
            raise

        fh = None
        try:
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode):
                raise ValueError(f"Output path is not a regular file: {target}")
            if hasattr(os, "getuid") and fst.st_uid != os.getuid():
                raise PermissionError(
                    f"Output file is not owned by current user: {target}"
                )
            if hasattr(os, "fchmod"):
                os.fchmod(fd, 0o600)
            os.ftruncate(fd, 0)
            fh = os.fdopen(fd, "wb")
            fd = -1
            fh.write(data)
        finally:
            if fh is not None:
                fh.close()
            elif fd >= 0:
                os.close(fd)
        return target
    finally:
        if owned_dir_fd is not None:
            os.close(owned_dir_fd)


def new_context(
    browser: Browser,
    width: int,
    height: int,
    theme: str = "dark",
    seed: str = "ocean",
    is_mobile: bool = True,
) -> BrowserContext:
    ctx = browser.new_context(
        viewport={"width": width, "height": height},
        device_scale_factor=2,
        is_mobile=is_mobile,
        has_touch=is_mobile,
        color_scheme=theme,
    )
    ctx.add_init_script(
        f"""
        try {{
          window.localStorage.setItem("rs_manager_theme_mode", {json.dumps(theme)});
          window.localStorage.setItem("rs_manager_theme_seed", {json.dumps(seed)});
        }} catch (_e) {{}}
        """
    )
    return ctx


def attach_error_listeners(
    page: Page,
    console_errors: list[dict[str, Any]],
    page_errors: list[dict[str, Any]],
    label: str,
) -> None:
    def on_console(msg: Any) -> None:
        if msg.type == "error":
            console_errors.append(
                {
                    "scenario": label,
                    "text": msg.text,
                    "location": msg.location,
                }
            )

    def on_page_error(exc: Exception) -> None:
        page_errors.append(
            {
                "scenario": label,
                "message": str(exc),
            }
        )

    page.on("console", on_console)
    page.on("pageerror", on_page_error)


def wait_app_ready(page: Page, timeout_ms: int) -> None:
    page.wait_for_load_state("domcontentloaded", timeout=timeout_ms)
    try:
        page.wait_for_load_state("networkidle", timeout=min(timeout_ms, 5000))
    except Exception:
        pass
    page.evaluate(
        """
        async () => {
          if (document.fonts && document.fonts.ready) {
            try { await document.fonts.ready; } catch (_e) {}
          }
        }
        """
    )
    page.wait_for_timeout(350)


def check_horizontal_overflow(page: Page) -> dict[str, Any]:
    res = page.evaluate(
        """
        () => {
          const doc = document.documentElement;
          const scrollWidth = Math.ceil(doc.scrollWidth);
          const innerWidth = Math.ceil(window.innerWidth);
          return {
            scrollWidth,
            innerWidth,
            overflowPx: Math.max(0, scrollWidth - innerWidth),
            pass: scrollWidth <= innerWidth,
          };
        }
        """
    )
    return res


def check_dual_pane_side_by_side(page: Page) -> dict[str, Any]:
    res = page.evaluate(
        """
        () => {
          const leftEl = document.querySelector('[data-pane="left"]');
          const rightEl = document.querySelector('[data-pane="right"]');

          const rectObj = (el) => {
            if (!el) return null;
            const style = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const visible =
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              parseFloat(style.opacity || "1") > 0 &&
              r.width > 0 &&
              r.height > 0;
            return {
              visible,
              x: Number(r.x.toFixed(2)),
              y: Number(r.y.toFixed(2)),
              width: Number(r.width.toFixed(2)),
              height: Number(r.height.toFixed(2)),
              left: Number(r.left.toFixed(2)),
              right: Number(r.right.toFixed(2)),
              top: Number(r.top.toFixed(2)),
              bottom: Number(r.bottom.toFixed(2)),
            };
          };

          const left = rectObj(leftEl);
          const right = rectObj(rightEl);
          const reasons = [];

          if (!left) reasons.push('Missing [data-pane="left"]');
          if (!right) reasons.push('Missing [data-pane="right"]');

          if (left && right) {
            if (!left.visible) reasons.push('Left pane is not visible');
            if (!right.visible) reasons.push('Right pane is not visible');
            if (left.width < 150) reasons.push(`left.width (${left.width}) < 150`);
            if (right.width < 150) reasons.push(`right.width (${right.width}) < 150`);
            if (Math.abs(left.y - right.y) >= 10) {
              reasons.push(`|left.y (${left.y}) - right.y (${right.y})| >= 10`);
            }
            if (left.right > right.left + 12) {
              reasons.push(`left.right (${left.right}) > right.left + 12 (${right.left + 12})`);
            }
          }

          return {
            pass: Boolean(left && right && reasons.length === 0),
            left,
            right,
            reasons,
          };
        }
        """
    )
    return res


def check_header_chrome_ratio(page: Page, min_ratio: float = 0.68) -> dict[str, Any]:
    res = page.evaluate(
        """
        (minRatio) => {
          const selectors = [
            '[data-pane="left"] [role="list"]',
            '[data-pane] [role="list"]',
            '[data-testid="pane-list"]',
            '.md3-pane-list',
            '.rs-pane-list',
            '[role="list"]',
          ];
          let chosen = null;
          let matchedSelector = null;
          let maxHeight = 0;

          for (const sel of selectors) {
            const nodes = Array.from(document.querySelectorAll(sel));
            for (const node of nodes) {
              const style = window.getComputedStyle(node);
              const r = node.getBoundingClientRect();
              if (
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                r.width > 50 &&
                r.height > maxHeight
              ) {
                maxHeight = r.height;
                chosen = r;
                matchedSelector = sel;
              }
            }
            if (chosen) break;
          }

          const viewportHeight = window.innerHeight;
          const listHeight = chosen ? Number(chosen.height.toFixed(2)) : 0;
          const ratio = viewportHeight > 0 ? Number((listHeight / viewportHeight).toFixed(4)) : 0;

          return {
            pass: Boolean(chosen && ratio >= minRatio),
            selector: matchedSelector,
            listHeight,
            viewportHeight,
            ratio,
            percent: Number((ratio * 100).toFixed(2)),
            minPercent: Number((minRatio * 100).toFixed(2)),
          };
        }
        """,
        min_ratio,
    )
    return res


def check_bottom_bar_overlaps(page: Page) -> dict[str, Any]:
    res = page.evaluate(
        """
        () => {
          const selectors = [
            '[data-testid="bottom-bar"]',
            '.md3-bottom-bar',
            '.rs-bottom-bar',
            'footer',
            '[aria-label*="Нижняя панель" i]',
            '[role="toolbar"]',
          ];

          let bar = null;
          let matchedSelector = null;
          for (const sel of selectors) {
            const nodes = Array.from(document.querySelectorAll(sel));
            for (const n of nodes) {
              const st = window.getComputedStyle(n);
              const r = n.getBoundingClientRect();
              if (
                st.display !== "none" &&
                st.visibility !== "hidden" &&
                r.width > 0 &&
                r.height > 0
              ) {
                bar = n;
                matchedSelector = sel;
                break;
              }
            }
            if (bar) break;
          }

          if (!bar) {
            return {
              pass: false,
              selector: null,
              buttonCount: 0,
              overlaps: [],
              reason: "No visible bottom bar found",
            };
          }

          const buttons = Array.from(bar.querySelectorAll("button"))
            .map((btn, idx) => {
              const st = window.getComputedStyle(btn);
              const r = btn.getBoundingClientRect();
              const visible =
                st.display !== "none" &&
                st.visibility !== "hidden" &&
                parseFloat(st.opacity || "1") > 0 &&
                r.width > 0 &&
                r.height > 0;
              return {
                idx,
                visible,
                label: (
                  btn.getAttribute("aria-label") ||
                  btn.getAttribute("title") ||
                  btn.textContent ||
                  `button#${idx}`
                ).trim(),
                left: Number(r.left.toFixed(2)),
                right: Number(r.right.toFixed(2)),
                top: Number(r.top.toFixed(2)),
                bottom: Number(r.bottom.toFixed(2)),
                width: Number(r.width.toFixed(2)),
                height: Number(r.height.toFixed(2)),
              };
            })
            .filter((b) => b.visible);

          const overlaps = [];
          const EPS = 1.0; // 1px subpixel rounding tolerance
          for (let i = 0; i < buttons.length; i++) {
            for (let j = i + 1; j < buttons.length; j++) {
              const a = buttons[i];
              const b = buttons[j];
              const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (overlapW > EPS && overlapH > EPS) {
                overlaps.push({
                  a: a.label,
                  b: b.label,
                  overlapWidth: Number(overlapW.toFixed(2)),
                  overlapHeight: Number(overlapH.toFixed(2)),
                });
              }
            }
          }

          return {
            pass: overlaps.length === 0,
            selector: matchedSelector,
            buttonCount: buttons.length,
            overlaps,
          };
        }
        """
    )
    return res


def try_open_drawer(page: Page) -> bool:
    selectors = [
        '[data-testid="open-drawer"]',
        'button[aria-label*="меню навигации" i]',
        'button[aria-label*="меню" i]',
        'button[aria-label*="menu" i]',
        'button[aria-label*="drawer" i]',
        'header button',
    ]
    for sel in selectors:
        loc = page.locator(sel).first
        if loc.count() > 0 and loc.is_visible():
            try:
                loc.click(timeout=2500)
                page.wait_for_timeout(300)
                return True
            except Exception:
                continue
    return False


def try_open_context_sheet(page: Page) -> bool:
    # First try clicking a row's overflow / context menu button if present
    more_selectors = [
        '[data-testid="row-more"]',
        '.md3-row-more',
        '.rs-row-more',
        '[role="listitem"] button[aria-label*="действ" i]',
        '[role="listitem"] button[aria-label*="меню" i]',
    ]
    for sel in more_selectors:
        loc = page.locator(sel).first
        if loc.count() > 0 and loc.is_visible():
            try:
                loc.click(timeout=2500)
                page.wait_for_timeout(300)
                if is_context_sheet_visible(page):
                    return True
            except Exception:
                pass

    # Fallback: trigger contextmenu (right-click) on the first visible file row
    row_selectors = [
        '[data-testid="file-row"]',
        '[data-pane="left"] [role="listitem"]',
        '[role="listitem"]',
        '.md3-row',
        '.rs-row',
    ]
    for sel in row_selectors:
        loc = page.locator(sel).first
        if loc.count() > 0 and loc.is_visible():
            try:
                loc.click(button="right", timeout=2500)
                page.wait_for_timeout(300)
                if is_context_sheet_visible(page):
                    return True
            except Exception:
                try:
                    loc.dispatch_event("contextmenu")
                    page.wait_for_timeout(300)
                    if is_context_sheet_visible(page):
                        return True
                except Exception:
                    pass
    return False


def is_context_sheet_visible(page: Page) -> bool:
    return bool(
        page.evaluate(
            """
            () => {
              const sels = [
                '[data-testid="context-sheet"]',
                '.md3-sheet-surface',
                '.rs-sheet-surface',
                '[role="dialog"]',
              ];
              return sels.some((s) => {
                const el = document.querySelector(s);
                if (!el) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
            }
            """
        )
    )


def try_select_multiple_rows(page: Page, target_count: int = 2) -> int:
    # Try checkbox / selection-icon targets inside file rows first
    check_selectors = [
        '[data-pane="left"] [data-testid="row-select"]',
        '[data-pane="left"] .md3-row-check',
        '[data-pane="left"] .rs-row-check',
        '[data-pane="left"] .rs-row-icon',
        '[data-testid="row-select"]',
        '.md3-row-check',
        '.rs-row-check',
        '.rs-row-icon',
        '[role="listitem"] [role="checkbox"]',
        '[role="listitem"] input[type="checkbox"]',
    ]
    selected = 0
    for sel in check_selectors:
        loc = page.locator(sel)
        count = loc.count()
        if count == 0:
            continue
        limit = min(count, target_count)
        for i in range(limit):
            item = loc.nth(i)
            if item.is_visible():
                try:
                    item.click(timeout=2000)
                    selected += 1
                    page.wait_for_timeout(120)
                except Exception:
                    continue
        if selected > 0:
            page.wait_for_timeout(250)
            return selected

    # Fallback: Ctrl+click rows
    row_selectors = [
        '[data-pane="left"] [role="listitem"]',
        '[role="listitem"]',
        '.md3-row',
        '.rs-row',
    ]
    for sel in row_selectors:
        loc = page.locator(sel)
        count = loc.count()
        if count == 0:
            continue
        for i in range(min(count, target_count)):
            item = loc.nth(i)
            if item.is_visible():
                try:
                    item.click(modifiers=["Control"], timeout=2000)
                    selected += 1
                    page.wait_for_timeout(120)
                except Exception:
                    continue
        if selected > 0:
            page.wait_for_timeout(250)
            return selected

    return 0


def run_audit(
    url: str,
    out_dir: Path | None,
    timeout_ms: int,
    *,
    _dir_fd: int | None = None,
) -> dict[str, Any]:
    url = validate_url(url)
    timeout_ms = _validate_timeout_ms(timeout_ms)

    owned_dir_fd: int | None = None
    if _dir_fd is None:
        resolved_out_dir, owned_dir_fd = _prepare_output_dir_with_fd(out_dir)
        active_dir_fd = owned_dir_fd
    else:
        if out_dir is None:
            raise ValueError("out_dir must be provided when _dir_fd is supplied")
        resolved_out_dir = out_dir
        active_dir_fd = _dir_fd

    console_errors: list[dict[str, Any]] = []
    page_errors: list[dict[str, Any]] = []
    screenshots: dict[str, str] = {}
    scenarios: dict[str, Any] = {}

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                # 1. 390x844 dark — main 50/50 dual pane
                ctx = new_context(browser, 390, 844, theme="dark", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(page, console_errors, page_errors, "01_phone_390_dark")
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                shot1 = write_output_file(
                    resolved_out_dir,
                    "01_phone_390_dark.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["01_phone_390_dark"] = str(shot1)
                scenarios["01_phone_390_dark"] = {
                    "viewport": "390x844",
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }
                ctx.close()

                # 2. 412x915 dark — Pixel 7 portrait
                ctx = new_context(browser, 412, 915, theme="dark", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(page, console_errors, page_errors, "02_phone_412_dark")
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                shot2 = write_output_file(
                    resolved_out_dir,
                    "02_phone_412_dark.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["02_phone_412_dark"] = str(shot2)
                scenarios["02_phone_412_dark"] = {
                    "viewport": "412x915",
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                    "header_chrome_ratio": check_header_chrome_ratio(page, min_ratio=0.68),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }

                # 4. 412x915 Navigation Drawer open (reusing 412x915 dark session)
                drawer_opened = try_open_drawer(page)
                shot4 = write_output_file(
                    resolved_out_dir,
                    "04_phone_drawer.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["04_phone_drawer"] = str(shot4)
                scenarios["04_phone_drawer"] = {
                    "viewport": "412x915",
                    "drawer_opened": drawer_opened,
                    "horizontal_overflow": check_horizontal_overflow(page),
                }
                ctx.close()

                # 3. 412x915 light theme
                ctx = new_context(browser, 412, 915, theme="light", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(page, console_errors, page_errors, "03_phone_412_light")
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                shot3 = write_output_file(
                    resolved_out_dir,
                    "03_phone_412_light.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["03_phone_412_light"] = str(shot3)
                scenarios["03_phone_412_light"] = {
                    "viewport": "412x915",
                    "theme": page.evaluate(
                        "() => document.documentElement.getAttribute('data-theme')"
                    ),
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }
                ctx.close()

                # 5. 412x915 file context bottom sheet open
                ctx = new_context(browser, 412, 915, theme="dark", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(
                    page, console_errors, page_errors, "05_phone_context_sheet"
                )
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                sheet_opened = try_open_context_sheet(page)
                shot5 = write_output_file(
                    resolved_out_dir,
                    "05_phone_context_sheet.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["05_phone_context_sheet"] = str(shot5)
                scenarios["05_phone_context_sheet"] = {
                    "viewport": "412x915",
                    "context_sheet_opened": sheet_opened,
                    "horizontal_overflow": check_horizontal_overflow(page),
                }
                ctx.close()

                # 6. 412x915 multi-select contextual bottom bar
                ctx = new_context(browser, 412, 915, theme="dark", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(
                    page, console_errors, page_errors, "06_phone_selection_bar"
                )
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                selected_count = try_select_multiple_rows(page, target_count=2)
                shot6 = write_output_file(
                    resolved_out_dir,
                    "06_phone_selection_bar.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["06_phone_selection_bar"] = str(shot6)
                scenarios["06_phone_selection_bar"] = {
                    "viewport": "412x915",
                    "selected_count": selected_count,
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }
                ctx.close()

                # 7. 844x390 Android landscape
                ctx = new_context(browser, 844, 390, theme="dark", is_mobile=True)
                page = ctx.new_page()
                attach_error_listeners(
                    page, console_errors, page_errors, "07_phone_landscape_844"
                )
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                shot7 = write_output_file(
                    resolved_out_dir,
                    "07_phone_landscape_844.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["07_phone_landscape_844"] = str(shot7)
                scenarios["07_phone_landscape_844"] = {
                    "viewport": "844x390",
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }
                ctx.close()

                # 8. 1280x800 tablet/desktop
                ctx = new_context(browser, 1280, 800, theme="dark", is_mobile=False)
                page = ctx.new_page()
                attach_error_listeners(page, console_errors, page_errors, "08_desktop_1280")
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                wait_app_ready(page, timeout_ms)
                shot8 = write_output_file(
                    resolved_out_dir,
                    "08_desktop_1280.png",
                    page.screenshot(full_page=False, type="png"),
                    dir_fd=active_dir_fd,
                )
                screenshots["08_desktop_1280"] = str(shot8)
                scenarios["08_desktop_1280"] = {
                    "viewport": "1280x800",
                    "horizontal_overflow": check_horizontal_overflow(page),
                    "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                    "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
                }
                ctx.close()
            finally:
                browser.close()

        # Aggregate assertion summary
        overflow_pass = all(
            s["horizontal_overflow"]["pass"]
            for s in scenarios.values()
            if "horizontal_overflow" in s
        )
        dual_pane_pass = (
            scenarios["01_phone_390_dark"]["dual_pane_side_by_side"]["pass"]
            and scenarios["02_phone_412_dark"]["dual_pane_side_by_side"]["pass"]
        )
        chrome_ratio_pass = scenarios["02_phone_412_dark"]["header_chrome_ratio"]["pass"]
        bottom_bar_pass = all(
            s["bottom_bar_overlaps"]["pass"]
            for s in scenarios.values()
            if "bottom_bar_overlaps" in s
        )

        assertions = {
            "console_errors": {
                "count": len(console_errors),
                "pass": len(console_errors) == 0,
                "items": console_errors,
            },
            "page_errors": {
                "count": len(page_errors),
                "pass": len(page_errors) == 0,
                "items": page_errors,
            },
            "horizontal_overflow": {
                "pass": overflow_pass,
            },
            "dual_pane_side_by_side": {
                "pass": dual_pane_pass,
                "phone_390": scenarios["01_phone_390_dark"]["dual_pane_side_by_side"],
                "phone_412": scenarios["02_phone_412_dark"]["dual_pane_side_by_side"],
            },
            "header_chrome_ratio": scenarios["02_phone_412_dark"]["header_chrome_ratio"],
            "bottom_bar_overlaps": {
                "pass": bottom_bar_pass,
                "phone_390": scenarios["01_phone_390_dark"]["bottom_bar_overlaps"],
                "phone_412": scenarios["02_phone_412_dark"]["bottom_bar_overlaps"],
                "selection_bar": scenarios["06_phone_selection_bar"]["bottom_bar_overlaps"],
            },
        }

        overall_pass = all(
            assertions[k]["pass"]
            for k in (
                "console_errors",
                "page_errors",
                "horizontal_overflow",
                "dual_pane_side_by_side",
                "header_chrome_ratio",
                "bottom_bar_overlaps",
            )
        )

        report = {
            "url": url,
            "out_dir": str(resolved_out_dir),
            "overall_pass": overall_pass,
            "assertions": assertions,
            "screenshots": screenshots,
            "scenarios": scenarios,
        }

        write_output_file(
            resolved_out_dir,
            "report.json",
            (json.dumps(report, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
            dir_fd=active_dir_fd,
        )
        return report
    finally:
        if owned_dir_fd is not None:
            os.close(owned_dir_fd)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Automated Playwright mobile visual & layout auditor for RS Manager"
    )
    parser.add_argument(
        "--url",
        default=DEFAULT_URL,
        help=f"Target dev/preview URL (default: {DEFAULT_URL})",
    )
    parser.add_argument(
        "--out-dir",
        default=DEFAULT_OUT_DIR,
        help=(
            "Directory to write PNG screenshots and report.json "
            "(default: newly created private temporary directory with mode 0700)"
        ),
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=15000,
        help="Navigation timeout in milliseconds (default: 15000)",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Exit with code 1 if any DOM/layout assertion fails",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    try:
        url = validate_url(args.url)
        _validate_timeout_ms(args.timeout)
        out_dir, dir_fd = _prepare_output_dir_with_fd(args.out_dir)
    except (ValueError, PermissionError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    try:
        if args.out_dir is None:
            print(f"[visual_audit] Output directory: {out_dir}", file=sys.stderr)
        report = run_audit(url, out_dir, args.timeout, _dir_fd=dir_fd)
    except (ValueError, PermissionError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    finally:
        os.close(dir_fd)

    print(json.dumps(report, indent=2, ensure_ascii=False))
    if args.strict and not report["overall_pass"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
