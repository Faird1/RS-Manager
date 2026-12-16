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
import json
import sys
from pathlib import Path
from typing import Any

from playwright.sync_api import Browser, BrowserContext, Page, sync_playwright


DEFAULT_URL = "http://localhost:3000"
DEFAULT_OUT_DIR = "/tmp/rs-visual-audit"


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


def run_audit(url: str, out_dir: Path, timeout_ms: int) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)

    console_errors: list[dict[str, Any]] = []
    page_errors: list[dict[str, Any]] = []
    screenshots: dict[str, str] = {}
    scenarios: dict[str, Any] = {}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            # 1. 390x844 dark — main 50/50 dual pane
            ctx = new_context(browser, 390, 844, theme="dark", is_mobile=True)
            page = ctx.new_page()
            attach_error_listeners(page, console_errors, page_errors, "01_phone_390_dark")
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            wait_app_ready(page, timeout_ms)
            shot1 = out_dir / "01_phone_390_dark.png"
            page.screenshot(path=str(shot1), full_page=False)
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
            shot2 = out_dir / "02_phone_412_dark.png"
            page.screenshot(path=str(shot2), full_page=False)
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
            shot4 = out_dir / "04_phone_drawer.png"
            page.screenshot(path=str(shot4), full_page=False)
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
            shot3 = out_dir / "03_phone_412_light.png"
            page.screenshot(path=str(shot3), full_page=False)
            screenshots["03_phone_412_light"] = str(shot3)
            scenarios["03_phone_412_light"] = {
                "viewport": "412x915",
                "theme": page.evaluate("() => document.documentElement.getAttribute('data-theme')"),
                "horizontal_overflow": check_horizontal_overflow(page),
                "dual_pane_side_by_side": check_dual_pane_side_by_side(page),
                "bottom_bar_overlaps": check_bottom_bar_overlaps(page),
            }
            ctx.close()

            # 5. 412x915 file context bottom sheet open
            ctx = new_context(browser, 412, 915, theme="dark", is_mobile=True)
            page = ctx.new_page()
            attach_error_listeners(page, console_errors, page_errors, "05_phone_context_sheet")
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            wait_app_ready(page, timeout_ms)
            sheet_opened = try_open_context_sheet(page)
            shot5 = out_dir / "05_phone_context_sheet.png"
            page.screenshot(path=str(shot5), full_page=False)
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
            attach_error_listeners(page, console_errors, page_errors, "06_phone_selection_bar")
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            wait_app_ready(page, timeout_ms)
            selected_count = try_select_multiple_rows(page, target_count=2)
            shot6 = out_dir / "06_phone_selection_bar.png"
            page.screenshot(path=str(shot6), full_page=False)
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
            attach_error_listeners(page, console_errors, page_errors, "07_phone_landscape_844")
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            wait_app_ready(page, timeout_ms)
            shot7 = out_dir / "07_phone_landscape_844.png"
            page.screenshot(path=str(shot7), full_page=False)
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
            shot8 = out_dir / "08_desktop_1280.png"
            page.screenshot(path=str(shot8), full_page=False)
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
        "out_dir": str(out_dir),
        "overall_pass": overall_pass,
        "assertions": assertions,
        "screenshots": screenshots,
        "scenarios": scenarios,
    }

    (out_dir / "report.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return report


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
        help=f"Directory to write PNG screenshots and report.json (default: {DEFAULT_OUT_DIR})",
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
    report = run_audit(args.url, Path(args.out_dir), args.timeout)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    if args.strict and not report["overall_pass"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
