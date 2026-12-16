import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  getShizukuStatus,
  installApkNative,
  openWithSystem,
  requestShizukuPermission,
  shareFilesNative,
  type ShizukuStatus,
} from "./androidBridge";
import {
  ApiError,
  add_user_bookmark,
  copy_entries,
  create_archive,
  create_dir,
  create_file,
  create_symlink,
  delete_entries,
  extract_archive,
  get_bookmarks,
  get_privilege_mode,
  get_root_mode,
  list_dir,
  list_user_bookmarks,
  move_entries,
  net_download_to_local,
  net_list_dir,
  net_upload_from_local,
  remove_user_bookmark,
  rename_entry,
  set_privilege_mode,
  set_root_mode,
  wifi_share_status,
} from "./api";
import { ApkStudioModal } from "./apk/ApkStudioModal";
import { KeystoreManagerModal } from "./apk/KeystoreManagerModal";
import {
  ActionModals,
  SortFilterModal,
  type ActionModalState,
  type ArchiveCreateFormat,
} from "./components/ActionModals";
import { BatchRenameModal } from "./components/BatchRenameModal";
import { BottomToolbar } from "./components/BottomToolbar";
import { DevToolboxModal } from "./components/DevToolboxModal";
import { DiffModal } from "./components/DiffModal";
import {
  FileContextSheet,
  type FileContextAction,
} from "./components/FileContextSheet";
import { FilePane } from "./components/FilePane";
import { NavDrawer } from "./components/NavDrawer";
import { PropertiesModal } from "./components/PropertiesModal";
import { SearchModal } from "./components/SearchModal";
import { SettingsModal } from "./components/SettingsModal";
import { StorageAnalyzerModal } from "./components/StorageAnalyzerModal";
import { ToastBanner } from "./components/ToastBanner";
import { TopAppBar } from "./components/TopAppBar";
import {
  DEFAULT_MD3_SEED,
  applyMd3Theme,
  getSystemSeedHex,
  hasSystemMaterialYou,
} from "./theme/md3DynamicTheme";
import { ToolsModalHost } from "./tools/ToolsModalHost";
import type {
  ActiveToolModal,
  ApkStudioTab,
  BookmarkPath,
  DirListing,
  FileEntry,
  OpStats,
  PaneId,
  PaneState,
  PrivilegeMode,
  SortBy,
  ThemeMode,
  ThemeSeed,
  ToastItem,
  WifiShareStatus,
} from "./types";
import {
  formatApiError,
  formatOpStats,
  getPathBasename,
} from "./utils/format";

const THEME_MODE_STORAGE_KEY = "rs_manager_theme_mode";
const THEME_SEED_STORAGE_KEY = "rs_manager_theme_seed";
const DEBUG_TOOLS_STORAGE_KEY = "rs-manager-devtools";

const VALID_THEME_MODES: readonly ThemeMode[] = ["dark", "light", "system"];
const VALID_THEME_SEEDS: readonly ThemeSeed[] = [
  "system",
  "ocean",
  "emerald",
  "indigo",
  "amber",
  "crimson",
  "violet",
];

const SPLIT_MIN_PERCENT = 25;
const SPLIT_MAX_PERCENT = 75;
const SPLIT_SNAP_TARGETS = [35, 50, 65] as const;
const SPLIT_SNAP_THRESHOLD = 2.2;

const ARCHIVE_EXTENSIONS = new Set([
  "zip",
  "apks",
  "xapk",
  "jar",
  "tar",
  "tgz",
  "gz",
  "xz",
  "txz",
  "7z",
]);

const SQLITE_EXTENSIONS = new Set(["db", "sqlite", "sqlite3"]);

const MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "mp3",
  "ogg",
  "wav",
  "mp4",
  "webm",
  "ttf",
  "otf",
  "woff2",
]);

interface PaneHistory {
  stack: string[];
  index: number;
}

interface ApkStudioState {
  open: boolean;
  apkPath: string | null;
  initialTab?: ApkStudioTab;
}

interface DiffModalState {
  open: boolean;
  mode: "files" | "dirs";
  leftPath: string;
  rightPath: string;
}

interface ContextSheetState {
  paneId: PaneId;
  entry: FileEntry;
}

function readStoredThemeMode(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  try {
    const raw = window.localStorage.getItem(THEME_MODE_STORAGE_KEY);
    if (raw && (VALID_THEME_MODES as readonly string[]).includes(raw)) {
      return raw as ThemeMode;
    }
  } catch {
    // Ignore storage access errors
  }
  return "dark";
}

function readStoredThemeSeed(): ThemeSeed {
  const defaultSeed: ThemeSeed = hasSystemMaterialYou()
    ? "system"
    : DEFAULT_MD3_SEED;
  if (typeof window === "undefined") return defaultSeed;
  try {
    const raw = window.localStorage.getItem(THEME_SEED_STORAGE_KEY);
    if (raw && (VALID_THEME_SEEDS as readonly string[]).includes(raw)) {
      return raw as ThemeSeed;
    }
  } catch {
    // Ignore storage access errors
  }
  return defaultSeed;
}

function readStoredDebugTools(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(DEBUG_TOOLS_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    // Ignore storage access errors
  }
  return false;
}

function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return "dark";
}

function getEntryExtension(entry: FileEntry): string {
  if (entry.extension) {
    return entry.extension.toLowerCase().replace(/^\./, "");
  }
  const idx = entry.name.lastIndexOf(".");
  if (idx <= 0 || idx === entry.name.length - 1) return "";
  return entry.name.slice(idx + 1).toLowerCase();
}

function inferMimeType(entry: FileEntry): string {
  const ext = getEntryExtension(entry);
  switch (ext) {
    case "apk":
      return "application/vnd.android.package-archive";
    case "pdf":
      return "application/pdf";
    case "zip":
    case "jar":
    case "xapk":
    case "apks":
      return "application/zip";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "mp3":
      return "audio/mpeg";
    case "ogg":
      return "audio/ogg";
    case "wav":
      return "audio/wav";
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mkv":
      return "video/x-matroska";
    case "json":
      return "application/json";
    case "xml":
      return "application/xml";
    case "html":
    case "htm":
      return "text/html";
    case "txt":
    case "md":
    case "log":
    case "csv":
    case "rs":
    case "ts":
    case "tsx":
    case "js":
    case "py":
    case "kt":
    case "java":
    case "sh":
      return "text/plain";
    default:
      return "*/*";
  }
}

function parseNetPath(
  path: string,
): { connId: string; remotePath: string } | null {
  if (!path.startsWith("net://")) return null;
  const rest = path.slice("net://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx < 0) {
    return { connId: rest, remotePath: "/" };
  }
  const connId = rest.slice(0, slashIdx);
  const remotePath = rest.slice(slashIdx) || "/";
  return { connId, remotePath };
}

function sortEntriesClient(entries: FileEntry[], sortBy: SortBy): FileEntry[] {
  const copy = [...entries];
  copy.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    switch (sortBy) {
      case "size":
        return b.size - a.size || a.name.localeCompare(b.name, "ru");
      case "modified":
        return (
          b.modified_unix - a.modified_unix || a.name.localeCompare(b.name, "ru")
        );
      case "kind": {
        const extA = getEntryExtension(a);
        const extB = getEntryExtension(b);
        return extA.localeCompare(extB) || a.name.localeCompare(b.name, "ru");
      }
      case "name":
      default:
        return a.name.localeCompare(b.name, "ru", { sensitivity: "base" });
    }
  });
  return copy;
}

function createInitialPane(id: PaneId, title: string): PaneState {
  return {
    id,
    title,
    currentPath: "",
    parentPath: null,
    entries: [],
    selectedPaths: [],
    filterQuery: "",
    sortBy: "name",
    showHidden: false,
    loading: true,
    error: null,
  };
}

export default function App() {
  // --- Material You Dynamic Theme & Seed ---
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredThemeMode);
  const [themeSeed, setThemeSeed] = useState<ThemeSeed>(readStoredThemeSeed);
  const [debugToolsEnabled, setDebugToolsEnabled] = useState<boolean>(
    readStoredDebugTools,
  );
  const erudaLoadedRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_MODE_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage failures
    }
    try {
      window.localStorage.setItem(THEME_SEED_STORAGE_KEY, themeSeed);
    } catch {
      // Ignore storage failures
    }

    const applyThemeAttrs = () => {
      const resolved = resolveTheme(themeMode);
      const tokens = applyMd3Theme(resolved, themeSeed);

      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) {
        const surface = tokens["--md-sys-color-surface-container"];
        metaTheme.setAttribute(
          "content",
          surface || (resolved === "light" ? "#efedf4" : "#1f1f23"),
        );
      }
    };

    applyThemeAttrs();

    if (
      themeMode === "system" &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      const listener = () => applyThemeAttrs();
      mql.addEventListener("change", listener);
      return () => mql.removeEventListener("change", listener);
    }
    return undefined;
  }, [themeMode, themeSeed]);

  // --- Optional Eruda On-Device DevTools ---
  useEffect(() => {
    try {
      window.localStorage.setItem(
        DEBUG_TOOLS_STORAGE_KEY,
        debugToolsEnabled ? "1" : "0",
      );
    } catch {
      // Ignore storage failures
    }

    let cancelled = false;
    if (debugToolsEnabled) {
      void import("eruda")
        .then((mod) => {
          if (cancelled) return;
          mod.default.init();
          erudaLoadedRef.current = true;
        })
        .catch(() => {
          // Ignore devtools load errors in constrained environments
        });
    } else if (erudaLoadedRef.current) {
      void import("eruda")
        .then((mod) => {
          try {
            mod.default.destroy();
          } catch {
            // Ignore destroy errors if already torn down
          }
          erudaLoadedRef.current = false;
        })
        .catch(() => {
          erudaLoadedRef.current = false;
        });
    }

    return () => {
      cancelled = true;
    };
  }, [debugToolsEnabled]);

  const handleCycleTheme = useCallback(() => {
    setThemeMode((prev) =>
      prev === "dark" ? "light" : prev === "light" ? "system" : "dark",
    );
  }, []);

  // --- Panes, Navigation History & 50/50 Draggable Split ---
  const [panes, setPanes] = useState<{ left: PaneState; right: PaneState }>({
    left: createInitialPane("left", "Левая"),
    right: createInitialPane("right", "Правая"),
  });
  const panesRef = useRef(panes);
  panesRef.current = panes;

  const [history, setHistory] = useState<{
    left: PaneHistory;
    right: PaneHistory;
  }>({
    left: { stack: [], index: -1 },
    right: { stack: [], index: -1 },
  });
  const historyRef = useRef(history);
  historyRef.current = history;

  const [activePaneId, setActivePaneId] = useState<PaneId>("left");
  const [splitRatio, setSplitRatio] = useState<number>(50);
  const [isDraggingDivider, setIsDraggingDivider] = useState<boolean>(false);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const dividerDraggedRef = useRef(false);
  const dividerLastTapRef = useRef(0);

  // --- Shell, Dynamic Theme Bridge, Shizuku & Navigation State ---
  const [systemMaterialYouAvailable, setSystemMaterialYouAvailable] =
    useState<boolean>(() => hasSystemMaterialYou());
  const [systemSeedHex, setSystemSeedHex] = useState<string | null>(() =>
    getSystemSeedHex(),
  );
  const [shizukuStatus, setShizukuStatus] = useState<ShizukuStatus>(() =>
    getShizukuStatus(),
  );
  const [privilegeMode, setPrivilegeMode] = useState<PrivilegeMode>("normal");
  const rootMode = privilegeMode === "root";
  const [bookmarks, setBookmarks] = useState<BookmarkPath[]>([]);
  const [userBookmarks, setUserBookmarks] = useState<BookmarkPath[]>([]);
  const userBookmarkPaths = useMemo(
    () => userBookmarks.map((b) => b.path),
    [userBookmarks],
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sortFilterOpen, setSortFilterOpen] = useState(false);
  const [wifiStatus, setWifiStatus] = useState<WifiShareStatus | null>(null);

  // --- Modals, Sheets & Power Tools ---
  const [modal, setModal] = useState<ActionModalState>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [contextSheet, setContextSheet] = useState<ContextSheetState | null>(
    null,
  );
  const [batchRenameEntries, setBatchRenameEntries] = useState<
    FileEntry[] | null
  >(null);
  const [propertiesPath, setPropertiesPath] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [storageAnalyzerOpen, setStorageAnalyzerOpen] = useState(false);
  const [devToolboxOpen, setDevToolboxOpen] = useState(false);
  const [keystoreManagerOpen, setKeystoreManagerOpen] = useState(false);
  const [selectedSigningKeyId, setSelectedSigningKeyId] =
    useState<string>("builtin-rs-manager");
  const [keystoreRefreshToken, setKeystoreRefreshToken] = useState(0);
  const [diffState, setDiffState] = useState<DiffModalState>({
    open: false,
    mode: "dirs",
    leftPath: "",
    rightPath: "",
  });
  const [apkStudio, setApkStudio] = useState<ApkStudioState>({
    open: false,
    apkPath: null,
    initialTab: "overview",
  });
  const [activeTool, setActiveTool] = useState<ActiveToolModal>(null);
  const activeToolRef = useRef<ActiveToolModal>(activeTool);
  activeToolRef.current = activeTool;

  // --- Toasts & Refs ---
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);
  const listSeqRef = useRef<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  const pushToast = useCallback((kind: ToastItem["kind"], text: string) => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-3), { id, kind, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const refreshWifiStatus = useCallback(async () => {
    try {
      const status = await wifi_share_status();
      setWifiStatus(status);
    } catch {
      // Wi-Fi share may be unavailable in some environments; keep previous/null
    }
  }, []);

  const refreshNativeBridgeState = useCallback(() => {
    setShizukuStatus(getShizukuStatus());
    const nextSysAvail = hasSystemMaterialYou();
    const nextSysHex = getSystemSeedHex();
    setSystemMaterialYouAvailable(nextSysAvail);
    setSystemSeedHex(nextSysHex);
    if (themeSeed === "system") {
      applyMd3Theme(resolveTheme(themeMode), "system");
    }
  }, [themeMode, themeSeed]);

  useEffect(() => {
    refreshNativeBridgeState();
    const onFocus = () => refreshNativeBridgeState();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshNativeBridgeState();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshNativeBridgeState]);

  const reloadBookmarks = useCallback(async () => {
    const [allRes, userRes] = await Promise.allSettled([
      get_bookmarks(),
      list_user_bookmarks(),
    ]);
    if (allRes.status === "fulfilled") {
      setBookmarks(allRes.value);
    }
    if (userRes.status === "fulfilled") {
      setUserBookmarks(userRes.value);
    }
    return allRes.status === "fulfilled" ? allRes.value : null;
  }, []);

  // --- Core Directory Loading (Local, Archive VFS `!/`, Network `net://`) ---
  const loadPane = useCallback(
    async (
      paneId: PaneId,
      targetPath: string | null,
      options?: {
        showHidden?: boolean;
        sortBy?: SortBy;
        clearSelection?: boolean;
        recordHistory?: boolean;
        selectPath?: string;
      },
    ) => {
      const current = panesRef.current[paneId];
      const showHidden = options?.showHidden ?? current.showHidden;
      const sortBy = options?.sortBy ?? current.sortBy;
      const recordHistory = options?.recordHistory ?? true;
      const clearSelection =
        options?.clearSelection ??
        (targetPath !== null && targetPath !== current.currentPath);

      const seq = ++listSeqRef.current[paneId];

      setPanes((prev) => ({
        ...prev,
        [paneId]: {
          ...prev[paneId],
          showHidden,
          sortBy,
          loading: true,
          error: null,
          selectedPaths: clearSelection ? [] : prev[paneId].selectedPaths,
        },
      }));

      try {
        let listing: DirListing;
        const netParsed = targetPath ? parseNetPath(targetPath) : null;
        if (netParsed) {
          const raw = await net_list_dir(netParsed.connId, netParsed.remotePath);
          const filtered = showHidden
            ? raw.entries
            : raw.entries.filter((e) => !e.name.startsWith("."));
          listing = {
            ...raw,
            entries: sortEntriesClient(filtered, sortBy),
          };
        } else {
          listing = await list_dir(targetPath, showHidden, sortBy);
        }

        if (listSeqRef.current[paneId] !== seq) return;

        const validPaths = new Set(listing.entries.map((e) => e.path));
        setPanes((prev) => {
          let nextSelected: string[];
          if (options?.selectPath && validPaths.has(options.selectPath)) {
            nextSelected = [options.selectPath];
          } else if (clearSelection) {
            nextSelected = [];
          } else {
            nextSelected = prev[paneId].selectedPaths.filter((p) =>
              validPaths.has(p),
            );
          }
          return {
            ...prev,
            [paneId]: {
              ...prev[paneId],
              currentPath: listing.current_path,
              parentPath: listing.parent_path,
              entries: listing.entries,
              selectedPaths: nextSelected,
              loading: false,
              error: null,
            },
          };
        });

        if (recordHistory && listing.current_path) {
          setHistory((prev) => {
            const h = prev[paneId];
            if (h.index >= 0 && h.stack[h.index] === listing.current_path) {
              return prev;
            }
            const nextStack = [
              ...h.stack.slice(0, h.index + 1),
              listing.current_path,
            ].slice(-60);
            return {
              ...prev,
              [paneId]: {
                stack: nextStack,
                index: nextStack.length - 1,
              },
            };
          });
        }
      } catch (err) {
        if (listSeqRef.current[paneId] !== seq) return;
        const msg = formatApiError(err);
        setPanes((prev) => ({
          ...prev,
          [paneId]: {
            ...prev[paneId],
            loading: false,
            error: msg,
          },
        }));
      }
    },
    [],
  );

  const refreshBothPanes = useCallback(async () => {
    const leftPath = panesRef.current.left.currentPath || null;
    const rightPath = panesRef.current.right.currentPath || null;
    await Promise.allSettled([
      loadPane("left", leftPath, {
        clearSelection: false,
        recordHistory: false,
      }),
      loadPane("right", rightPath, {
        clearSelection: false,
        recordHistory: false,
      }),
    ]);
  }, [loadPane]);

  // Initial mount: bookmarks, privilege mode, Wi-Fi Share status, and both panes
  useEffect(() => {
    let mounted = true;

    void (async () => {
      try {
        const mode = await get_privilege_mode();
        if (
          mounted &&
          (mode === "normal" || mode === "root" || mode === "shizuku")
        ) {
          setPrivilegeMode(mode);
          return;
        }
      } catch {
        // Fall back to legacy get_root_mode if needed
      }
      try {
        const enabled = await get_root_mode();
        if (mounted) setPrivilegeMode(enabled ? "root" : "normal");
      } catch {
        // Ignore if backend does not report privilege mode yet
      }
    })();

    void refreshWifiStatus();
    void loadPane("left", null);

    void (async () => {
      let secondaryPath: string | null = null;
      try {
        const list = await reloadBookmarks();
        if (!mounted || !list) return;
        const primaryPath = list[0]?.path;
        const preferred =
          list.find(
            (bm, idx) =>
              idx > 0 &&
              bm.path &&
              bm.path !== primaryPath &&
              bm.path !== "/" &&
              bm.path !== "/tmp",
          ) ??
          list.find((bm) => bm.path && bm.path !== primaryPath) ??
          null;
        secondaryPath = preferred?.path ?? null;
      } catch (err) {
        if (mounted) pushToast("error", formatApiError(err));
      }

      if (!mounted) return;
      if (secondaryPath) {
        await loadPane("right", secondaryPath);
        if (mounted && panesRef.current.right.error) {
          await loadPane("right", null);
        }
      } else {
        await loadPane("right", null);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [loadPane, pushToast, refreshWifiStatus, reloadBookmarks]);

  const activePane = panes[activePaneId];
  const oppositePaneId: PaneId = activePaneId === "left" ? "right" : "left";
  const oppositePane = panes[oppositePaneId];

  // --- History & Dual-Pane Controls ---
  const handleGoBack = useCallback(
    (paneId: PaneId) => {
      const h = historyRef.current[paneId];
      if (h.index <= 0) return;
      const nextIndex = h.index - 1;
      const target = h.stack[nextIndex];
      if (!target) return;
      setHistory((prev) => ({
        ...prev,
        [paneId]: { ...prev[paneId], index: nextIndex },
      }));
      void loadPane(paneId, target, { recordHistory: false });
    },
    [loadPane],
  );

  const handleGoForward = useCallback(
    (paneId: PaneId) => {
      const h = historyRef.current[paneId];
      if (h.index >= h.stack.length - 1) return;
      const nextIndex = h.index + 1;
      const target = h.stack[nextIndex];
      if (!target) return;
      setHistory((prev) => ({
        ...prev,
        [paneId]: { ...prev[paneId], index: nextIndex },
      }));
      void loadPane(paneId, target, { recordHistory: false });
    },
    [loadPane],
  );

  const handleSwapPanes = useCallback(() => {
    setPanes((prev) => ({
      left: { ...prev.right, id: "left", title: "Левая" },
      right: { ...prev.left, id: "right", title: "Правая" },
    }));
    setHistory((prev) => ({
      left: prev.right,
      right: prev.left,
    }));
  }, []);

  const handleSyncToOpposite = useCallback(
    (paneId: PaneId) => {
      const otherId: PaneId = paneId === "left" ? "right" : "left";
      const targetPath = panesRef.current[otherId].currentPath;
      if (!targetPath) return;
      void loadPane(paneId, targetPath);
    },
    [loadPane],
  );

  // --- Selection, Filter, Sort & Hidden ---
  const handleToggleSelect = useCallback((paneId: PaneId, path: string) => {
    setPanes((prev) => {
      const target = prev[paneId];
      const exists = target.selectedPaths.includes(path);
      const nextSelected = exists
        ? target.selectedPaths.filter((p) => p !== path)
        : [...target.selectedPaths, path];
      return {
        ...prev,
        [paneId]: {
          ...target,
          selectedPaths: nextSelected,
        },
      };
    });
  }, []);

  const handleToggleSelectAll = useCallback((paneId: PaneId) => {
    setPanes((prev) => {
      const target = prev[paneId];
      const q = target.filterQuery.trim().toLowerCase();
      const visible = q
        ? target.entries.filter((e) => e.name.toLowerCase().includes(q))
        : target.entries;
      const selectedSet = new Set(target.selectedPaths);
      const allSelected =
        visible.length > 0 && visible.every((e) => selectedSet.has(e.path));
      return {
        ...prev,
        [paneId]: {
          ...target,
          selectedPaths: allSelected ? [] : visible.map((e) => e.path),
        },
      };
    });
  }, []);

  const handleClearSelection = useCallback((paneId: PaneId) => {
    setPanes((prev) => ({
      ...prev,
      [paneId]: {
        ...prev[paneId],
        selectedPaths: [],
      },
    }));
  }, []);

  const handleFilterChange = useCallback((paneId: PaneId, query: string) => {
    setPanes((prev) => ({
      ...prev,
      [paneId]: {
        ...prev[paneId],
        filterQuery: query,
      },
    }));
  }, []);

  const handleSortChange = useCallback(
    (paneId: PaneId, sortBy: SortBy) => {
      const currentPath = panesRef.current[paneId].currentPath || null;
      void loadPane(paneId, currentPath, {
        sortBy,
        clearSelection: false,
        recordHistory: false,
      });
    },
    [loadPane],
  );

  const handleToggleHidden = useCallback(
    (paneId: PaneId) => {
      const current = panesRef.current[paneId];
      void loadPane(paneId, current.currentPath || null, {
        showHidden: !current.showHidden,
        clearSelection: false,
        recordHistory: false,
      });
    },
    [loadPane],
  );

  // --- Privilege Mode (Normal / Shizuku / Root) & Shizuku Permission ---
  const handleSelectPrivilegeMode = useCallback(
    async (mode: PrivilegeMode) => {
      try {
        const applied = await set_privilege_mode(mode);
        const nextMode: PrivilegeMode =
          applied === "root" || applied === "shizuku" ? applied : "normal";
        setPrivilegeMode(nextMode);
        const label =
          nextMode === "root"
            ? "Режим Root (su) включён"
            : nextMode === "shizuku"
              ? "Режим Shizuku включён"
              : "Обычный режим доступа";
        pushToast("info", label);

        if (nextMode === "shizuku") {
          const st = getShizukuStatus();
          setShizukuStatus(st);
          if (st.binder_alive && !st.permission_granted) {
            requestShizukuPermission();
          }
        }
      } catch (err) {
        pushToast("error", formatApiError(err));
      }
    },
    [pushToast],
  );

  const handleToggleRootMode = useCallback(
    async (enabled: boolean) => {
      try {
        await set_root_mode(enabled);
        setPrivilegeMode(enabled ? "root" : "normal");
        pushToast(
          "info",
          enabled ? "Режим Root (su) включён" : "Режим Root (su) отключён",
        );
      } catch (err) {
        pushToast("error", formatApiError(err));
      }
    },
    [pushToast],
  );

  const handleRequestShizuku = useCallback(() => {
    const requested = requestShizukuPermission();
    const st = getShizukuStatus();
    setShizukuStatus(st);
    if (st.permission_granted) {
      pushToast("success", "Доступ Shizuku уже предоставлен");
    } else if (requested) {
      pushToast("info", "Запрос разрешения Shizuku отправлен");
    } else {
      pushToast(
        "info",
        "Служба Shizuku недоступна (запустите Shizuku на устройстве Android)",
      );
    }
  }, [pushToast]);

  // --- Custom User Bookmarks (Pin / Unpin Current Folder) ---
  const handlePinCurrentFolder = useCallback(async () => {
    const path = panesRef.current[activePaneId].currentPath;
    if (!path) return;
    const label = path === "/" ? "Корень /" : getPathBasename(path);
    try {
      await add_user_bookmark(label, path);
      await reloadBookmarks();
      pushToast("success", `Папка «${label}» закреплена в закладках`);
    } catch (err) {
      pushToast("error", formatApiError(err));
    }
  }, [activePaneId, pushToast, reloadBookmarks]);

  const handleRemoveUserBookmark = useCallback(
    async (path: string) => {
      try {
        await remove_user_bookmark(path);
        await reloadBookmarks();
        pushToast("info", "Закладка удалена");
      } catch (err) {
        pushToast("error", formatApiError(err));
      }
    },
    [pushToast, reloadBookmarks],
  );

  // --- Native Android Bridge Actions (APK Install, Open With, Share) ---
  const handleInstallApk = useCallback(
    (apkPath: string) => {
      const res = installApkNative(apkPath, privilegeMode === "shizuku");
      if (res.ok) {
        pushToast(
          "success",
          res.method === "shizuku"
            ? "APK установлен через Shizuku"
            : "Открыт системный установщик APK",
        );
      } else {
        pushToast(
          "info",
          res.error || "Установка APK доступна в приложении Android",
        );
      }
    },
    [privilegeMode, pushToast],
  );

  // --- Smart File / Folder / Archive / APK / Media / SQLite / DEX Opener ---
  const handleOpenEntry = useCallback(
    (paneId: PaneId, entry: FileEntry) => {
      if (entry.is_dir) {
        void loadPane(paneId, entry.path);
        return;
      }

      const ext = getEntryExtension(entry);

      if (ext === "apk") {
        setApkStudio({
          open: true,
          apkPath: entry.path,
          initialTab: "overview",
        });
        return;
      }

      if (ARCHIVE_EXTENSIONS.has(ext)) {
        void loadPane(paneId, `${entry.path}!/`);
        return;
      }

      if (SQLITE_EXTENSIONS.has(ext)) {
        setActiveTool({ kind: "sqlite", path: entry.path });
        return;
      }

      if (MEDIA_EXTENSIONS.has(ext)) {
        setActiveTool({ kind: "viewer", entry });
        return;
      }

      if (ext === "dex") {
        setApkStudio({
          open: true,
          apkPath: entry.path,
          initialTab: "dex",
        });
        return;
      }

      setActiveTool({ kind: "editor", path: entry.path });
    },
    [loadPane],
  );

  // --- File Operations (Copy, Move, Network Transfer, Create, Rename, Delete, Archive) ---
  const handleTransfer = useCallback(
    async (
      operation: "copy" | "move",
      overwrite: boolean,
      overrideSources?: string[],
      overrideTargetDir?: string,
      sourcePaneOverride?: PaneId,
    ) => {
      const srcPaneId = sourcePaneOverride ?? activePaneId;
      const dstPaneId: PaneId = srcPaneId === "left" ? "right" : "left";
      const sourcePane = panesRef.current[srcPaneId];
      const destPane = panesRef.current[dstPaneId];
      const sources = overrideSources ?? sourcePane.selectedPaths;
      const targetDir = overrideTargetDir ?? destPane.currentPath;

      if (sources.length === 0 || !targetDir) return;

      setActionBusy(true);
      try {
        const targetNet = parseNetPath(targetDir);
        const firstSourceNet = parseNetPath(sources[0]);
        let stats: OpStats;

        if (firstSourceNet && !targetNet) {
          // Download from remote net:// to local directory
          const total: OpStats = {
            processed_files: 0,
            processed_dirs: 0,
            total_bytes: 0,
          };
          for (const src of sources) {
            const parsed = parseNetPath(src);
            if (!parsed) continue;
            const part = await net_download_to_local(
              parsed.connId,
              parsed.remotePath,
              targetDir,
            );
            total.processed_files += part.processed_files;
            total.processed_dirs += part.processed_dirs;
            total.total_bytes += part.total_bytes;
          }
          stats = total;
        } else if (!firstSourceNet && targetNet) {
          // Upload from local to remote net:// directory
          const total: OpStats = {
            processed_files: 0,
            processed_dirs: 0,
            total_bytes: 0,
          };
          for (const src of sources) {
            const part = await net_upload_from_local(
              targetNet.connId,
              src,
              targetNet.remotePath,
            );
            total.processed_files += part.processed_files;
            total.processed_dirs += part.processed_dirs;
            total.total_bytes += part.total_bytes;
          }
          stats = total;
        } else {
          stats =
            operation === "copy"
              ? await copy_entries(sources, targetDir, overwrite)
              : await move_entries(sources, targetDir, overwrite);
        }

        setModal(null);
        handleClearSelection(srcPaneId);
        await refreshBothPanes();
        pushToast(
          "success",
          formatOpStats(
            operation === "copy" ? "Скопировано" : "Перемещено",
            stats,
          ),
        );
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.code === "already_exists" &&
          !overwrite
        ) {
          setModal({
            kind: "overwrite",
            operation,
            sources,
            targetDir,
            errorMessage: err.message,
          });
        } else {
          setModal(null);
          pushToast("error", formatApiError(err));
        }
      } finally {
        setActionBusy(false);
      }
    },
    [activePaneId, handleClearSelection, pushToast, refreshBothPanes],
  );

  const handleCreateDir = useCallback(
    async (parentDir: string, name: string) => {
      setActionBusy(true);
      try {
        const created = await create_dir(parentDir, name);
        setModal(null);
        await refreshBothPanes();
        pushToast("success", `Папка «${created.name}» создана`);
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [pushToast, refreshBothPanes],
  );

  const handleCreateFile = useCallback(
    async (parentDir: string, name: string) => {
      setActionBusy(true);
      try {
        const created = await create_file(parentDir, name);
        setModal(null);
        await refreshBothPanes();
        pushToast("success", `Файл «${created.name}» создан`);
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [pushToast, refreshBothPanes],
  );

  const handleCreateSymlink = useCallback(
    async (targetPath: string, linkPath: string) => {
      setActionBusy(true);
      try {
        const created = await create_symlink(targetPath, linkPath);
        setModal(null);
        await refreshBothPanes();
        pushToast("success", `Симлинк «${created.name}» создан`);
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [pushToast, refreshBothPanes],
  );

  const handleRename = useCallback(
    async (path: string, newName: string) => {
      setActionBusy(true);
      try {
        const renamed = await rename_entry(path, newName);
        setModal(null);
        handleClearSelection(activePaneId);
        await refreshBothPanes();
        pushToast("success", `Переименовано в «${renamed.name}»`);
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [activePaneId, handleClearSelection, pushToast, refreshBothPanes],
  );

  const handleDelete = useCallback(
    async (paths: string[]) => {
      setActionBusy(true);
      try {
        const stats = await delete_entries(paths);
        setModal(null);
        handleClearSelection(activePaneId);
        await refreshBothPanes();
        pushToast("success", formatOpStats("Удалено", stats));
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [activePaneId, handleClearSelection, pushToast, refreshBothPanes],
  );

  const handleCreateArchive = useCallback(
    async (
      sources: string[],
      archivePath: string,
      format: ArchiveCreateFormat,
    ) => {
      setActionBusy(true);
      try {
        const created = await create_archive(sources, archivePath, format);
        setModal(null);
        handleClearSelection(activePaneId);
        await refreshBothPanes();
        pushToast("success", `Архив «${created.name}» создан`);
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [activePaneId, handleClearSelection, pushToast, refreshBothPanes],
  );

  const handleExtractArchive = useCallback(
    async (archivePath: string, targetDir: string) => {
      if (!targetDir) {
        pushToast("error", "Не указана целевая папка для распаковки");
        return;
      }
      setActionBusy(true);
      try {
        const stats = await extract_archive(archivePath, targetDir, false);
        await refreshBothPanes();
        pushToast("success", formatOpStats("Распаковано", stats));
      } catch (err) {
        pushToast("error", formatApiError(err));
      } finally {
        setActionBusy(false);
      }
    },
    [pushToast, refreshBothPanes],
  );

  // --- Toolbar Modal Openers ---
  const openRenameModal = useCallback(() => {
    const pane = panesRef.current[activePaneId];
    if (pane.selectedPaths.length !== 1) return;
    const entry = pane.entries.find((e) => e.path === pane.selectedPaths[0]);
    if (!entry) return;
    setModal({ kind: "rename", entry });
  }, [activePaneId]);

  const openBatchRenameModal = useCallback(() => {
    const pane = panesRef.current[activePaneId];
    if (pane.selectedPaths.length === 0) return;
    const selSet = new Set(pane.selectedPaths);
    const entries = pane.entries.filter((e) => selSet.has(e.path));
    if (entries.length === 0) return;
    setBatchRenameEntries(entries);
  }, [activePaneId]);

  const openCreateArchiveModal = useCallback(() => {
    const pane = panesRef.current[activePaneId];
    if (pane.selectedPaths.length === 0) return;
    setModal({
      kind: "create_archive",
      sources: pane.selectedPaths,
      defaultDir: pane.currentPath,
    });
  }, [activePaneId]);

  const openPropertiesModal = useCallback(() => {
    const pane = panesRef.current[activePaneId];
    const targetPath =
      pane.selectedPaths.length >= 1 ? pane.selectedPaths[0] : pane.currentPath;
    if (!targetPath) return;
    setPropertiesPath(targetPath);
  }, [activePaneId]);

  const openDeleteModal = useCallback(() => {
    const pane = panesRef.current[activePaneId];
    if (pane.selectedPaths.length === 0) return;
    const selSet = new Set(pane.selectedPaths);
    const entries = pane.entries.filter((e) => selSet.has(e.path));
    if (entries.length === 0) return;
    setModal({ kind: "delete", entries });
  }, [activePaneId]);

  const openDirDiff = useCallback(() => {
    const leftDir = panesRef.current.left.currentPath;
    const rightDir = panesRef.current.right.currentPath;
    if (!leftDir || !rightDir) {
      pushToast("info", "Откройте папки в обеих панелях для сравнения");
      return;
    }
    setDiffState({
      open: true,
      mode: "dirs",
      leftPath: leftDir,
      rightPath: rightDir,
    });
  }, [pushToast]);

  const findSelectedApkPath = useCallback((): string | null => {
    const pane = panesRef.current[activePaneId];
    const selSet = new Set(pane.selectedPaths);
    const selectedApk = pane.entries.find(
      (e) =>
        selSet.has(e.path) &&
        ["apk", "xapk", "apks"].includes(getEntryExtension(e)),
    );
    return selectedApk?.path ?? null;
  }, [activePaneId]);

  // --- FileContextSheet Action Dispatcher (all 20 actions) ---
  const handleContextAction = useCallback(
    (action: FileContextAction, entry: FileEntry) => {
      const sheetPaneId = contextSheet?.paneId ?? activePaneId;
      const sheetPane = panesRef.current[sheetPaneId];
      const otherPaneId: PaneId = sheetPaneId === "left" ? "right" : "left";
      const otherPane = panesRef.current[otherPaneId];
      setContextSheet(null);

      switch (action) {
        case "open":
          handleOpenEntry(sheetPaneId, entry);
          break;
        case "install_apk":
          handleInstallApk(entry.path);
          break;
        case "open_with": {
          const mime = inferMimeType(entry);
          const res = openWithSystem(entry.path, mime);
          if (!res.ok) {
            pushToast(
              "info",
              res.error || "Открытие внешним приложением доступно на Android",
            );
          }
          break;
        }
        case "share": {
          const res = shareFilesNative([entry.path]);
          if (!res.ok) {
            pushToast(
              "info",
              res.error || "Системное меню «Поделиться» доступно на Android",
            );
          }
          break;
        }
        case "browse_archive":
          void loadPane(sheetPaneId, `${entry.path}!/`);
          break;
        case "extract_here":
          void handleExtractArchive(entry.path, sheetPane.currentPath);
          break;
        case "extract_to_other":
          void handleExtractArchive(entry.path, otherPane.currentPath);
          break;
        case "apk_studio":
          setApkStudio({
            open: true,
            apkPath: entry.path,
            initialTab:
              getEntryExtension(entry) === "dex" ? "dex" : "overview",
          });
          break;
        case "code_editor":
          setActiveTool({ kind: "editor", path: entry.path });
          break;
        case "hex_editor":
          setActiveTool({ kind: "hex", path: entry.path });
          break;
        case "media_viewer":
          setActiveTool({ kind: "viewer", entry });
          break;
        case "sqlite_viewer":
          setActiveTool({ kind: "sqlite", path: entry.path });
          break;
        case "copy":
          void handleTransfer(
            "copy",
            false,
            [entry.path],
            otherPane.currentPath,
            sheetPaneId,
          );
          break;
        case "move":
          void handleTransfer(
            "move",
            false,
            [entry.path],
            otherPane.currentPath,
            sheetPaneId,
          );
          break;
        case "rename":
          setModal({ kind: "rename", entry });
          break;
        case "batch_rename": {
          const isInSelection = sheetPane.selectedPaths.includes(entry.path);
          if (isInSelection && sheetPane.selectedPaths.length > 1) {
            const selSet = new Set(sheetPane.selectedPaths);
            setBatchRenameEntries(
              sheetPane.entries.filter((e) => selSet.has(e.path)),
            );
          } else {
            setBatchRenameEntries([entry]);
          }
          break;
        }
        case "create_archive": {
          const isInSelection = sheetPane.selectedPaths.includes(entry.path);
          const sources =
            isInSelection && sheetPane.selectedPaths.length > 1
              ? sheetPane.selectedPaths
              : [entry.path];
          setModal({
            kind: "create_archive",
            sources,
            defaultDir: sheetPane.currentPath,
          });
          break;
        }
        case "properties":
          setPropertiesPath(entry.path);
          break;
        case "diff_with_other": {
          if (entry.is_dir) {
            const otherSelectedDir =
              otherPane.selectedPaths.length === 1
                ? otherPane.entries.find(
                    (e) =>
                      e.path === otherPane.selectedPaths[0] && e.is_dir,
                  )
                : undefined;
            const rightDir = otherSelectedDir?.path || otherPane.currentPath;
            if (!rightDir) {
              pushToast("info", "Откройте папку во второй панели для сравнения");
              return;
            }
            setDiffState({
              open: true,
              mode: "dirs",
              leftPath: entry.path,
              rightPath: rightDir,
            });
          } else {
            const otherSelectedFile =
              otherPane.selectedPaths.length === 1
                ? otherPane.entries.find(
                    (e) =>
                      e.path === otherPane.selectedPaths[0] && !e.is_dir,
                  )
                : undefined;
            const matchingSameName = otherPane.entries.find(
              (e) => !e.is_dir && e.name === entry.name,
            );
            const rightFile =
              otherSelectedFile?.path ?? matchingSameName?.path ?? null;

            if (!rightFile) {
              pushToast(
                "info",
                `Выберите файл во второй панели или откройте папку с файлом «${entry.name}»`,
              );
              return;
            }
            setDiffState({
              open: true,
              mode: "files",
              leftPath: entry.path,
              rightPath: rightFile,
            });
          }
          break;
        }
        case "delete":
          setModal({ kind: "delete", entries: [entry] });
          break;
      }
    },
    [
      activePaneId,
      contextSheet,
      handleExtractArchive,
      handleInstallApk,
      handleOpenEntry,
      handleTransfer,
      loadPane,
      pushToast,
    ],
  );

  // --- ToolsModalHost Close Handler (refreshes Wi-Fi badge when closing WifiShareModal) ---
  const handleCloseTool = useCallback(() => {
    const wasWifi = activeToolRef.current?.kind === "wifi";
    setActiveTool(null);
    if (wasWifi) {
      void refreshWifiStatus();
    }
  }, [refreshWifiStatus]);

  // --- Smart Diff Action from Bottom Selection Bar ---
  const handleDiffSelected = useCallback(() => {
    const srcPane = panesRef.current[activePaneId];
    const dstPaneId: PaneId = activePaneId === "left" ? "right" : "left";
    const dstPane = panesRef.current[dstPaneId];
    const selSet = new Set(srcPane.selectedPaths);
    const selectedEntries = srcPane.entries.filter((e) => selSet.has(e.path));
    const selectedFiles = selectedEntries.filter((e) => !e.is_dir);

    if (selectedFiles.length === 2) {
      setDiffState({
        open: true,
        mode: "files",
        leftPath: selectedFiles[0].path,
        rightPath: selectedFiles[1].path,
      });
      return;
    }

    if (selectedFiles.length === 1) {
      const target = selectedFiles[0];
      const otherSelectedFile =
        dstPane.selectedPaths.length === 1
          ? dstPane.entries.find(
              (e) => e.path === dstPane.selectedPaths[0] && !e.is_dir,
            )
          : undefined;
      const matchingSameName = dstPane.entries.find(
        (e) => !e.is_dir && e.name === target.name,
      );
      const rightFile =
        otherSelectedFile?.path ?? matchingSameName?.path ?? null;

      if (rightFile) {
        setDiffState({
          open: true,
          mode: "files",
          leftPath: target.path,
          rightPath: rightFile,
        });
        return;
      }
      pushToast(
        "info",
        `Выберите второй файл или откройте папку с «${target.name}» в соседней панели`,
      );
      return;
    }

    openDirDiff();
  }, [activePaneId, openDirDiff, pushToast]);

  // --- Interactive Draggable Split Divider (clamped 25..75, gentle snap near 35/50/65) ---
  const computeSnappedSplitRatio = useCallback((clientX: number): number | null => {
    const el = workspaceRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const rawPct = ((clientX - rect.left) / rect.width) * 100;
    const clamped = Math.min(
      SPLIT_MAX_PERCENT,
      Math.max(SPLIT_MIN_PERCENT, rawPct),
    );
    for (const snap of SPLIT_SNAP_TARGETS) {
      if (Math.abs(clamped - snap) <= SPLIT_SNAP_THRESHOLD) {
        return snap;
      }
    }
    return Math.round(clamped * 10) / 10;
  }, []);

  const handleDividerPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failures on synthetic events
      }
      dividerDraggedRef.current = false;
      setIsDraggingDivider(true);
    },
    [],
  );

  const handleDividerPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDraggingDivider) return;
      const next = computeSnappedSplitRatio(e.clientX);
      if (next !== null) {
        dividerDraggedRef.current = true;
        setSplitRatio(next);
      }
    },
    [computeSnappedSplitRatio, isDraggingDivider],
  );

  const handleDividerPointerEnd = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore release failures
        }
      }
      setIsDraggingDivider(false);

      if (!dividerDraggedRef.current) {
        const now = Date.now();
        if (now - dividerLastTapRef.current <= 320) {
          setSplitRatio(50);
          dividerLastTapRef.current = 0;
        } else {
          dividerLastTapRef.current = now;
        }
      }
    },
    [],
  );

  const handleDividerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setSplitRatio((prev) => Math.max(SPLIT_MIN_PERCENT, prev - 5));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setSplitRatio((prev) => Math.min(SPLIT_MAX_PERCENT, prev + 5));
      } else if (e.key === "Enter" || e.key === "Home" || e.key === "0") {
        e.preventDefault();
        setSplitRatio(50);
      }
    },
    [],
  );

  const contextOppositePath = contextSheet
    ? panes[contextSheet.paneId === "left" ? "right" : "left"].currentPath
    : oppositePane.currentPath;

  const renderPane = (id: PaneId, widthPercent: number) => {
    const pane = panes[id];
    const paneHistory = history[id];
    const isActive = activePaneId === id;

    return (
      <FilePane
        key={id}
        pane={pane}
        isActive={isActive}
        canGoBack={paneHistory.index > 0}
        canGoForward={
          paneHistory.index >= 0 &&
          paneHistory.index < paneHistory.stack.length - 1
        }
        widthPercent={widthPercent}
        onActivate={() => setActivePaneId(id)}
        onNavigate={(path) => void loadPane(id, path)}
        onGoBack={() => handleGoBack(id)}
        onGoForward={() => handleGoForward(id)}
        onRefresh={() =>
          void loadPane(id, pane.currentPath || null, {
            clearSelection: false,
            recordHistory: false,
          })
        }
        onOpenEntry={(entry) => handleOpenEntry(id, entry)}
        onOpenContextMenu={(entry) => setContextSheet({ paneId: id, entry })}
        onToggleSelect={(path) => handleToggleSelect(id, path)}
        onFilterChange={(query) => handleFilterChange(id, query)}
        onSortChange={(sortBy) => handleSortChange(id, sortBy)}
        onToggleHidden={() => handleToggleHidden(id)}
      />
    );
  };

  return (
    <div className="rs-app">
      {/* Slim 48px Android MD3 Top App Bar (Contextual when items selected) */}
      <TopAppBar
        activePane={activePaneId}
        activePath={activePane.currentPath}
        selectedCount={activePane.selectedPaths.length}
        rootMode={rootMode}
        privilegeMode={privilegeMode}
        themeMode={themeMode}
        onOpenDrawer={() => setDrawerOpen(true)}
        onClearSelection={() => handleClearSelection(activePaneId)}
        onOpenSearch={() => setSearchOpen(true)}
        onSwapPanes={handleSwapPanes}
        onCycleTheme={handleCycleTheme}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Side-by-Side 50% | 50% Dual-Pane Workspace */}
      <main ref={workspaceRef} className="rs-workspace">
        {renderPane("left", splitRatio)}

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Разделитель панелей (двойное нажатие сбрасывает 50/50)"
          aria-valuenow={Math.round(splitRatio)}
          aria-valuemin={SPLIT_MIN_PERCENT}
          aria-valuemax={SPLIT_MAX_PERCENT}
          tabIndex={0}
          className={`rs-split-divider ${isDraggingDivider ? "is-dragging" : ""}`}
          title="Потяните для изменения ширины • Двойной клик для 50/50"
          onPointerDown={handleDividerPointerDown}
          onPointerMove={handleDividerPointerMove}
          onPointerUp={handleDividerPointerEnd}
          onPointerCancel={handleDividerPointerEnd}
          onDoubleClick={() => setSplitRatio(50)}
          onKeyDown={handleDividerKeyDown}
        />

        {renderPane("right", 100 - splitRatio)}
      </main>

      {/* MD3 Snackbar Notifications */}
      <ToastBanner toasts={toasts} onDismiss={dismissToast} />

      {/* Strict 5-Column 54px MD3 Bottom Action Bar */}
      <BottomToolbar
        selectedCount={activePane.selectedPaths.length}
        activePaneLabel={activePane.title}
        targetPanePath={oppositePane.currentPath}
        canGoUp={Boolean(activePane.parentPath)}
        busy={actionBusy}
        onGoUp={() => {
          if (activePane.parentPath) {
            void loadPane(activePaneId, activePane.parentPath);
          }
        }}
        onSyncToOpposite={() => handleSyncToOpposite(activePaneId)}
        onCreateDir={() =>
          setModal({ kind: "create_dir", parentDir: activePane.currentPath })
        }
        onCreateFile={() =>
          setModal({ kind: "create_file", parentDir: activePane.currentPath })
        }
        onCreateSymlink={() =>
          setModal({
            kind: "create_symlink",
            parentDir: activePane.currentPath,
          })
        }
        onOpenSortFilter={() => setSortFilterOpen(true)}
        onToggleSelectAll={() => handleToggleSelectAll(activePaneId)}
        onCopy={() => void handleTransfer("copy", false)}
        onMove={() => void handleTransfer("move", false)}
        onDelete={openDeleteModal}
        onCreateArchive={openCreateArchiveModal}
        onRename={openRenameModal}
        onBatchRename={openBatchRenameModal}
        onProperties={openPropertiesModal}
        onDiffSelected={handleDiffSelected}
        onClearSelection={() => handleClearSelection(activePaneId)}
      />

      {/* MD3 Navigation Drawer (Bookmarks & Tools) */}
      <NavDrawer
        open={drawerOpen}
        bookmarks={bookmarks}
        userBookmarkPaths={userBookmarkPaths}
        activePaneTitle={activePane.title}
        currentPath={activePane.currentPath}
        rootMode={rootMode}
        privilegeMode={privilegeMode}
        shizukuStatus={shizukuStatus}
        wifiRunning={wifiStatus?.running ?? false}
        onClose={() => setDrawerOpen(false)}
        onSelectBookmark={(path) => {
          setDrawerOpen(false);
          void loadPane(activePaneId, path);
        }}
        onPinCurrentFolder={() => void handlePinCurrentFolder()}
        onRemoveUserBookmark={(path) => void handleRemoveUserBookmark(path)}
        onOpenInstalledApps={() => {
          setDrawerOpen(false);
          setApkStudio({
            open: true,
            apkPath: null,
            initialTab: "installed",
          });
        }}
        onOpenNetwork={() => {
          setDrawerOpen(false);
          setActiveTool({ kind: "network", activePane: activePaneId });
        }}
        onOpenWifiShare={() => {
          setDrawerOpen(false);
          setActiveTool({
            kind: "wifi",
            currentDir: activePane.currentPath || "/",
          });
        }}
        onOpenTerminal={() => {
          setDrawerOpen(false);
          setActiveTool({
            kind: "terminal",
            currentDir: activePane.currentPath || "/",
          });
        }}
        onOpenDirDiff={() => {
          setDrawerOpen(false);
          openDirDiff();
        }}
        onOpenApkSigner={() => {
          setDrawerOpen(false);
          setApkStudio({
            open: true,
            apkPath: findSelectedApkPath(),
            initialTab: "sign",
          });
        }}
        onOpenKeystoreManager={() => {
          setDrawerOpen(false);
          setKeystoreManagerOpen(true);
        }}
        onOpenStorageAnalyzer={() => {
          setDrawerOpen(false);
          setStorageAnalyzerOpen(true);
        }}
        onOpenDevToolbox={() => {
          setDrawerOpen(false);
          setDevToolboxOpen(true);
        }}
        onSelectPrivilegeMode={(mode) => void handleSelectPrivilegeMode(mode)}
        onRequestShizuku={handleRequestShizuku}
        onToggleRootMode={(enabled) => void handleToggleRootMode(enabled)}
        onOpenSettings={() => {
          setDrawerOpen(false);
          setSettingsOpen(true);
        }}
      />

      {/* Material You Settings Dialog + Optional Eruda DevTools */}
      <SettingsModal
        open={settingsOpen}
        themeMode={themeMode}
        themeSeed={themeSeed}
        rootMode={rootMode}
        privilegeMode={privilegeMode}
        shizukuStatus={shizukuStatus}
        systemMaterialYouAvailable={systemMaterialYouAvailable}
        systemSeedHex={systemSeedHex}
        debugToolsEnabled={debugToolsEnabled}
        onClose={() => setSettingsOpen(false)}
        onChangeThemeMode={setThemeMode}
        onChangeThemeSeed={setThemeSeed}
        onSelectPrivilegeMode={(mode) => void handleSelectPrivilegeMode(mode)}
        onRequestShizuku={handleRequestShizuku}
        onToggleRootMode={(enabled) => void handleToggleRootMode(enabled)}
        onToggleDebugTools={setDebugToolsEnabled}
      />

      {/* File Context Bottom Sheet */}
      <FileContextSheet
        entry={contextSheet?.entry ?? null}
        oppositePath={contextOppositePath}
        onClose={() => setContextSheet(null)}
        onAction={handleContextAction}
      />

      {/* File Action Dialogs (Create Dir/File/Symlink, Rename, Delete, Overwrite, Create Archive) */}
      <ActionModals
        modal={modal}
        submitting={actionBusy}
        onClose={() => setModal(null)}
        onCreateDir={handleCreateDir}
        onCreateFile={handleCreateFile}
        onCreateSymlink={handleCreateSymlink}
        onRename={handleRename}
        onDelete={handleDelete}
        onConfirmOverwrite={(operation, sources, targetDir) =>
          handleTransfer(operation, true, sources, targetDir)
        }
        onCreateArchive={handleCreateArchive}
      />

      {/* Active Pane Sort & Filter Bottom Sheet */}
      <SortFilterModal
        open={sortFilterOpen}
        sortBy={activePane.sortBy}
        showHidden={activePane.showHidden}
        filterQuery={activePane.filterQuery}
        onSortChange={(sortBy) => handleSortChange(activePaneId, sortBy)}
        onToggleHidden={() => handleToggleHidden(activePaneId)}
        onFilterChange={(query) => handleFilterChange(activePaneId, query)}
        onClose={() => setSortFilterOpen(false)}
      />

      {/* Power Tool Modals */}
      <BatchRenameModal
        open={batchRenameEntries !== null}
        entries={batchRenameEntries ?? []}
        onClose={() => setBatchRenameEntries(null)}
        onApplied={() => {
          handleClearSelection(activePaneId);
          void refreshBothPanes();
        }}
        onNotify={pushToast}
      />

      <PropertiesModal
        open={propertiesPath !== null}
        path={propertiesPath}
        onClose={() => setPropertiesPath(null)}
        onChanged={() => void refreshBothPanes()}
        onNotify={pushToast}
      />

      <SearchModal
        open={searchOpen}
        rootPath={activePane.currentPath || "/"}
        onClose={() => setSearchOpen(false)}
        onNavigateToPath={(dirPath, filePath) => {
          setSearchOpen(false);
          void loadPane(activePaneId, dirPath, { selectPath: filePath });
        }}
        onNotify={pushToast}
      />

      <DiffModal
        open={diffState.open}
        mode={diffState.mode}
        leftPath={diffState.leftPath}
        rightPath={diffState.rightPath}
        onClose={() => setDiffState((prev) => ({ ...prev, open: false }))}
        onNotify={pushToast}
      />

      <StorageAnalyzerModal
        open={storageAnalyzerOpen}
        rootPath={activePane.currentPath || "/"}
        onClose={() => setStorageAnalyzerOpen(false)}
        onNavigateToPath={(path) => {
          setStorageAnalyzerOpen(false);
          void loadPane(activePaneId, path);
        }}
        onChanged={() => void refreshBothPanes()}
        onNotify={pushToast}
      />

      <DevToolboxModal
        open={devToolboxOpen}
        onClose={() => setDevToolboxOpen(false)}
        onNotify={pushToast}
      />

      {/* APK Studio Modal */}
      <ApkStudioModal
        open={apkStudio.open}
        apkPath={apkStudio.apkPath}
        initialTab={apkStudio.initialTab}
        targetPaneDir={oppositePane.currentPath || activePane.currentPath || "/"}
        privilegeMode={privilegeMode}
        selectedSigningKeyId={selectedSigningKeyId}
        keystoreRefreshToken={keystoreRefreshToken}
        onInstallApk={handleInstallApk}
        onOpenKeystoreManager={() => setKeystoreManagerOpen(true)}
        onClose={() => setApkStudio((prev) => ({ ...prev, open: false }))}
        onOpenInCodeEditor={(virtualOrLocalPath) => {
          setApkStudio((prev) => ({ ...prev, open: false }));
          setActiveTool({ kind: "editor", path: virtualOrLocalPath });
        }}
        onNavigatePane={(virtualOrLocalPath) => {
          setApkStudio((prev) => ({ ...prev, open: false }));
          void loadPane(activePaneId, virtualOrLocalPath);
        }}
        onRefreshPanes={() => void refreshBothPanes()}
        onNotify={pushToast}
      />

      {/* Keystore Manager Modal (z-index 90 — layers cleanly above APK Studio) */}
      <KeystoreManagerModal
        open={keystoreManagerOpen}
        selectedKeyId={selectedSigningKeyId}
        onSelectKey={(keyId) => {
          setSelectedSigningKeyId(keyId);
          setKeystoreRefreshToken((n) => n + 1);
          setKeystoreManagerOpen(false);
        }}
        onClose={() => {
          setKeystoreManagerOpen(false);
          setKeystoreRefreshToken((n) => n + 1);
        }}
        onNotify={pushToast}
      />

      {/* Code Editor, HEX Editor, Media/Font Viewer, SQLite, Network, Wi-Fi Share & Terminal */}
      <ToolsModalHost
        activeTool={activeTool}
        rootMode={rootMode}
        privilegeMode={privilegeMode}
        onClose={handleCloseTool}
        onOpenVirtualPath={(pane, vfsPath) => {
          setActiveTool(null);
          setActivePaneId(pane);
          void loadPane(pane, vfsPath);
        }}
        onSwitchToHex={(path) => setActiveTool({ kind: "hex", path })}
        onRefreshPanes={() => void refreshBothPanes()}
        onNotify={pushToast}
      />
    </div>
  );
}
