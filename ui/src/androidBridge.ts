/**
 * Typed wrapper around the native Android WebView `@JavascriptInterface`
 * exposed as `window.AndroidBridge` by `MainActivity.kt`.
 *
 * Every function degrades gracefully on desktop browsers and non-Android
 * runtimes without throwing.
 */

export interface SystemMaterialYouColors {
  available: boolean;
  seed?: string;
  accent1_200?: string;
  accent1_600?: string;
  accent2_500?: string;
  accent3_500?: string;
  neutral1_900?: string;
  neutral1_50?: string;
}

export interface NativeInstallResult {
  ok: boolean;
  method?: string;
  output?: string;
  error?: string;
}

export interface NativeActionResult {
  ok: boolean;
  error?: string;
}

export interface NativeInstalledApp {
  package_name: string;
  label: string;
  apk_path: string;
  size: number;
  is_system: boolean;
}

export interface ShizukuStatus {
  available: boolean;
  binder_alive: boolean;
  permission_granted: boolean;
  uid: number;
}

export interface ShizukuExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

interface RawAndroidBridge {
  getSystemMaterialYouColors?: () => string;
  setSystemBarStyle?: (
    topBgHex: string,
    navBgHex: string,
    isLight: boolean,
  ) => void;
  installApk?: (apkPath: string, useShizuku: boolean) => string;
  openWithSystem?: (filePath: string, mimeType: string) => string;
  shareFiles?: (pathsJson: string) => string;
  listInstalledAppsNative?: () => string;
  getShizukuStatus?: () => string;
  requestShizukuPermission?: () => boolean;
  execShizukuCommand?: (command: string) => string;
}

declare global {
  interface Window {
    AndroidBridge?: RawAndroidBridge;
  }
}

const HEX_COLOR_RE = /^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const STRICT_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const VIRTUAL_SCHEME_RE = /^(net|zip|apk):\/\//i;

function isValidLocalNativePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (value.includes("\0")) return false;
  if (value.includes("!/")) return false;
  if (VIRTUAL_SCHEME_RE.test(trimmed)) return false;
  return true;
}

function getBridge(): RawAndroidBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.AndroidBridge;
  if (!bridge || typeof bridge !== "object") return null;
  return bridge;
}

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeOptionalHex(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return undefined;
  const raw = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  const rgb = raw.length === 8 ? raw.slice(2) : raw;
  return `#${rgb.toUpperCase()}`;
}

export function isAndroidBridgeAvailable(): boolean {
  return getBridge() !== null;
}

export function getSystemMaterialYouColors(): SystemMaterialYouColors {
  const bridge = getBridge();
  if (!bridge || typeof bridge.getSystemMaterialYouColors !== "function") {
    return { available: false };
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.getSystemMaterialYouColors(),
    );
    if (!parsed || parsed.available !== true) {
      return { available: false };
    }
    const seed = normalizeOptionalHex(parsed.seed);
    return {
      available: Boolean(seed),
      seed,
      accent1_200: normalizeOptionalHex(parsed.accent1_200),
      accent1_600: normalizeOptionalHex(parsed.accent1_600),
      accent2_500: normalizeOptionalHex(parsed.accent2_500),
      accent3_500: normalizeOptionalHex(parsed.accent3_500),
      neutral1_900: normalizeOptionalHex(parsed.neutral1_900),
      neutral1_50: normalizeOptionalHex(parsed.neutral1_50),
    };
  } catch {
    return { available: false };
  }
}

export function setSystemBarStyle(
  topBgHex: string,
  navBgHex: string,
  isLight: boolean,
): void {
  if (
    typeof topBgHex !== "string" ||
    typeof navBgHex !== "string" ||
    !STRICT_HEX_COLOR_RE.test(topBgHex) ||
    !STRICT_HEX_COLOR_RE.test(navBgHex)
  ) {
    return;
  }
  const bridge = getBridge();
  if (!bridge || typeof bridge.setSystemBarStyle !== "function") return;
  try {
    bridge.setSystemBarStyle(topBgHex, navBgHex, Boolean(isLight));
  } catch {
    // Ignore native styling failures on unsupported Android builds
  }
}

export function installApkNative(
  apkPath: string,
  useShizuku = false,
): NativeInstallResult {
  if (!isValidLocalNativePath(apkPath)) {
    return {
      ok: false,
      error: "Недопустимый локальный путь к APK (виртуальные и пустые пути запрещены)",
    };
  }
  const bridge = getBridge();
  if (!bridge || typeof bridge.installApk !== "function") {
    return { ok: false, error: "Android bridge is unavailable" };
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.installApk(apkPath, Boolean(useShizuku)),
    );
    if (!parsed) {
      return { ok: false, error: "Invalid response from Android bridge" };
    }
    return {
      ok: Boolean(parsed.ok),
      method: typeof parsed.method === "string" ? parsed.method : undefined,
      output: typeof parsed.output === "string" ? parsed.output : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function openWithSystem(
  filePath: string,
  mimeType = "*/*",
): NativeActionResult {
  if (!isValidLocalNativePath(filePath)) {
    return {
      ok: false,
      error: "Недопустимый локальный путь к файлу (виртуальные и пустые пути запрещены)",
    };
  }
  const safeMime =
    typeof mimeType === "string" &&
    mimeType.trim().length > 0 &&
    !/[\0\r\n]/.test(mimeType)
      ? mimeType.trim()
      : "*/*";
  const bridge = getBridge();
  if (!bridge || typeof bridge.openWithSystem !== "function") {
    return { ok: false, error: "Android bridge is unavailable" };
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.openWithSystem(filePath, safeMime),
    );
    if (!parsed) {
      return { ok: false, error: "Invalid response from Android bridge" };
    }
    return {
      ok: Boolean(parsed.ok),
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function shareFilesNative(paths: string[]): NativeActionResult {
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.some((p) => !isValidLocalNativePath(p))
  ) {
    return {
      ok: false,
      error: "Недопустимые локальные пути для отправки (виртуальные и пустые пути запрещены)",
    };
  }
  const bridge = getBridge();
  if (!bridge || typeof bridge.shareFiles !== "function") {
    return { ok: false, error: "Android bridge is unavailable" };
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.shareFiles(JSON.stringify(paths)),
    );
    if (!parsed) {
      return { ok: false, error: "Invalid response from Android bridge" };
    }
    return {
      ok: Boolean(parsed.ok),
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function listInstalledAppsNative(): NativeInstalledApp[] | null {
  const bridge = getBridge();
  if (!bridge || typeof bridge.listInstalledAppsNative !== "function") {
    return null;
  }
  try {
    const parsed = parseJsonSafe<unknown>(bridge.listInstalledAppsNative());
    if (!Array.isArray(parsed)) return null;
    const apps: NativeInstalledApp[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.package_name !== "string" ||
        typeof rec.apk_path !== "string"
      ) {
        continue;
      }
      apps.push({
        package_name: rec.package_name,
        label:
          typeof rec.label === "string" && rec.label.length > 0
            ? rec.label
            : rec.package_name,
        apk_path: rec.apk_path,
        size:
          typeof rec.size === "number" && Number.isFinite(rec.size)
            ? rec.size
            : 0,
        is_system: Boolean(rec.is_system),
      });
    }
    return apps;
  } catch {
    return null;
  }
}

export function getShizukuStatus(): ShizukuStatus {
  const fallback: ShizukuStatus = {
    available: false,
    binder_alive: false,
    permission_granted: false,
    uid: -1,
  };
  const bridge = getBridge();
  if (!bridge || typeof bridge.getShizukuStatus !== "function") {
    return fallback;
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.getShizukuStatus(),
    );
    if (!parsed) return fallback;
    return {
      available: Boolean(parsed.available),
      binder_alive: Boolean(parsed.binder_alive),
      permission_granted: Boolean(parsed.permission_granted),
      uid:
        typeof parsed.uid === "number" && Number.isFinite(parsed.uid)
          ? parsed.uid
          : -1,
    };
  } catch {
    return fallback;
  }
}

export function requestShizukuPermission(): boolean {
  const bridge = getBridge();
  if (!bridge || typeof bridge.requestShizukuPermission !== "function") {
    return false;
  }
  try {
    return Boolean(bridge.requestShizukuPermission());
  } catch {
    return false;
  }
}

export function execShizukuCommand(command: string): ShizukuExecResult | null {
  if (typeof command !== "string" || command.length === 0 || command.includes("\0")) {
    return null;
  }
  const bridge = getBridge();
  if (!bridge || typeof bridge.execShizukuCommand !== "function") {
    return null;
  }
  try {
    const parsed = parseJsonSafe<Record<string, unknown>>(
      bridge.execShizukuCommand(command),
    );
    if (!parsed) return null;
    return {
      exit_code:
        typeof parsed.exit_code === "number" &&
        Number.isFinite(parsed.exit_code)
          ? parsed.exit_code
          : -1,
      stdout: typeof parsed.stdout === "string" ? parsed.stdout : "",
      stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
    };
  } catch {
    return null;
  }
}
