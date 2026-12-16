import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type TouchEvent,
} from "react";
import {
  ApiError,
  copy_entries,
  create_archive,
  create_dir,
  create_file,
  create_symlink,
  delete_entries,
  extract_archive,
  get_bookmarks,
  get_root_mode,
  list_dir,
  move_entries,
  net_download_to_local,
  net_list_dir,
  net_upload_from_local,
  rename_entry,
  set_root_mode,
  wifi_share_status,
} from "./api";
import { ApkStudioModal } from "./apk/ApkStudioModal";
import {
  ActionModals,
  type ActionModalState,
  type ArchiveCreateFormat,
} from "./components/ActionModals";
import { BatchRenameModal } from "./components/BatchRenameModal";
import { BottomToolbar } from "./components/BottomToolbar";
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
import { ToastBanner } from "./components/ToastBanner";
import { TopAppBar } from "./components/TopAppBar";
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

const VALID_THEME_MODES: readonly ThemeMode[] = ["dark", "light", "system"];
const VALID_THEME_SEEDS: readonly ThemeSeed[] = [
  "indigo",
  "emerald",
  "violet",
  "amber",
  "ocean",
];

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
  if (typeof window === "undefined") return "indigo";
  try {
    const raw = window.localStorage.getItem(THEME_SEED_STORAGE_KEY);
    if (raw && (VALID_THEME_SEEDS as readonly string[]).includes(raw)) {
      return raw as ThemeSeed;
    }
  } catch {
    // Ignore storage access errors
  }
  return "indigo";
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
  // --- Material You Theme & Seed ---
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredThemeMode);
  const [themeSeed, setThemeSeed] = useState<ThemeSeed>(readStoredThemeSeed);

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
      const root = document.documentElement;
      root.setAttribute("data-theme", resolved);
      root.setAttribute("data-seed", themeSeed);

      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) {
        const surface = getComputedStyle(root)
          .getPropertyValue("--md-sys-color-surface-container")
          .trim();
        metaTheme.setAttribute(
          "content",
          surface || (resolved === "light" ? "#efedf4" : "#1e1f25"),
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

  const handleCycleTheme = useCallback(() => {
    setThemeMode((prev) =>
      prev === "dark" ? "light" : prev === "light" ? "system" : "dark",
    );
  }, []);

  // --- Panes & Navigation History ---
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
  const [splitView, setSplitView] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 860 : true,
  );
  const userToggledSplitRef = useRef(false);

  // --- Shell & Navigation State ---
  const [bookmarks, setBookmarks] = useState<BookmarkPath[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rootMode, setRootMode] = useState(false);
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
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);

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

  // Responsive split-view auto-adjust until user explicitly toggles
  useEffect(() => {
    const onResize = () => {
      if (!userToggledSplitRef.current) {
        setSplitView(window.innerWidth >= 860);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const refreshWifiStatus = useCallback(async () => {
    try {
      const status = await wifi_share_status();
      setWifiStatus(status);
    } catch {
      // Wi-Fi share may be unavailable in some environments; keep previous/null
    }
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

  // Initial mount: bookmarks, root mode, Wi-Fi Share status, and both panes
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const list = await get_bookmarks();
        if (mounted) setBookmarks(list);
      } catch (err) {
        if (mounted) pushToast("error", formatApiError(err));
      }
    })();

    void (async () => {
      try {
        const enabled = await get_root_mode();
        if (mounted) setRootMode(enabled);
      } catch {
        // Ignore if backend does not report root mode yet
      }
    })();

    void refreshWifiStatus();
    void loadPane("left", null);
    void loadPane("right", null);

    return () => {
      mounted = false;
    };
  }, [loadPane, pushToast, refreshWifiStatus]);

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

  const handleSelectAll = useCallback((paneId: PaneId) => {
    setPanes((prev) => {
      const target = prev[paneId];
      const q = target.filterQuery.trim().toLowerCase();
      const visible = q
        ? target.entries.filter((e) => e.name.toLowerCase().includes(q))
        : target.entries;
      return {
        ...prev,
        [paneId]: {
          ...target,
          selectedPaths: visible.map((e) => e.path),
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

  // --- Root Mode ---
  const handleToggleRootMode = useCallback(
    async (enabled: boolean) => {
      try {
        await set_root_mode(enabled);
        setRootMode(enabled);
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

  // --- FileContextSheet Action Dispatcher (all 17 actions) ---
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

  // --- Horizontal Swipe Gesture for Single-Pane Mobile Portrait Mode ---
  const handleContainerTouchStart = (e: TouchEvent<HTMLElement>) => {
    if (splitView) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      target.closest(".no-swipe, input, select, button, textarea")
    ) {
      swipeStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleContainerTouchEnd = (e: TouchEvent<HTMLElement>) => {
    if (splitView || !swipeStartRef.current) return;
    const touch = e.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - swipeStartRef.current.x;
    const dy = touch.clientY - swipeStartRef.current.y;
    swipeStartRef.current = null;

    if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      if (dx < 0 && activePaneId === "left") {
        setActivePaneId("right");
      } else if (dx > 0 && activePaneId === "right") {
        setActivePaneId("left");
      }
    }
  };

  const contextOppositePath = contextSheet
    ? panes[contextSheet.paneId === "left" ? "right" : "left"].currentPath
    : oppositePane.currentPath;

  return (
    <div className="rs-app">
      {/* Material Design 3 Top App Bar */}
      <TopAppBar
        activePane={activePaneId}
        splitView={splitView}
        rootMode={rootMode}
        themeMode={themeMode}
        onOpenDrawer={() => setDrawerOpen(true)}
        onToggleSplitView={() => {
          userToggledSplitRef.current = true;
          setSplitView((v) => !v);
        }}
        onOpenSearch={() => setSearchOpen(true)}
        onCycleTheme={handleCycleTheme}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Quick Bookmarks Chip Strip */}
      {bookmarks.length > 0 && (
        <div className="md3-bookmarks-strip" aria-label="Быстрые закладки">
          {bookmarks.map((bm) => {
            const isCurrent = activePane.currentPath === bm.path;
            return (
              <button
                key={bm.path}
                type="button"
                className={`md3-chip ${isCurrent ? "is-selected" : ""}`}
                onClick={() => void loadPane(activePaneId, bm.path)}
                title={`${bm.label}: ${bm.path}`}
              >
                {bm.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Mobile Portrait MD3 Segmented Pane Switcher + Opposite Target Badge */}
      {!splitView && (
        <div className="md3-mobile-switcher">
          <div
            className="md3-segmented"
            role="tablist"
            aria-label="Переключение панелей"
          >
            {(["left", "right"] as PaneId[]).map((id) => {
              const p = panes[id];
              const isSelected = activePaneId === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`md3-segmented-btn md3-mobile-switcher__btn ${
                    isSelected ? "is-selected" : ""
                  }`}
                  onClick={() => setActivePaneId(id)}
                >
                  <span>{p.title}</span>
                  <span className="md3-mobile-switcher__folder mono">
                    {getPathBasename(p.currentPath)}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="md3-target-badge"
            onClick={() => setActivePaneId(oppositePaneId)}
            title={`Переключиться на панель «${oppositePane.title}»`}
          >
            <span className="md3-target-badge__label">
              Цель ({oppositePane.title}):
            </span>
            <span className="md3-target-badge__path mono">
              {oppositePane.currentPath || "..."}
            </span>
          </button>
        </div>
      )}

      {/* Dual-Pane MD3 Workspace */}
      <main
        className={`md3-panes-grid ${splitView ? "is-split" : ""}`}
        onTouchStart={handleContainerTouchStart}
        onTouchEnd={handleContainerTouchEnd}
      >
        {(["left", "right"] as PaneId[]).map((id) => {
          const pane = panes[id];
          const otherId: PaneId = id === "left" ? "right" : "left";
          const otherPath = panes[otherId].currentPath;
          const paneHistory = history[id];
          const isActive = activePaneId === id;
          const hiddenInSingle = !splitView && !isActive;

          return (
            <div
              key={id}
              className={`md3-pane-slot ${hiddenInSingle ? "is-hidden" : ""}`}
            >
              <FilePane
                pane={pane}
                isActive={isActive}
                canGoBack={paneHistory.index > 0}
                canGoForward={
                  paneHistory.index >= 0 &&
                  paneHistory.index < paneHistory.stack.length - 1
                }
                oppositePath={otherPath}
                onActivate={() => setActivePaneId(id)}
                onNavigate={(path) => void loadPane(id, path)}
                onGoBack={() => handleGoBack(id)}
                onGoForward={() => handleGoForward(id)}
                onSwapPanes={handleSwapPanes}
                onSyncToOpposite={() => handleSyncToOpposite(id)}
                onRefresh={() =>
                  void loadPane(id, pane.currentPath || null, {
                    clearSelection: false,
                    recordHistory: false,
                  })
                }
                onOpenEntry={(entry) => handleOpenEntry(id, entry)}
                onOpenContextMenu={(entry) =>
                  setContextSheet({ paneId: id, entry })
                }
                onToggleSelect={(path) => handleToggleSelect(id, path)}
                onSelectAll={() => handleSelectAll(id)}
                onClearSelection={() => handleClearSelection(id)}
                onFilterChange={(query) => handleFilterChange(id, query)}
                onSortChange={(sortBy) => handleSortChange(id, sortBy)}
                onToggleHidden={() => handleToggleHidden(id)}
              />
            </div>
          );
        })}
      </main>

      {/* MD3 Snackbar Notifications */}
      <ToastBanner toasts={toasts} onDismiss={dismissToast} />

      {/* MD3 Bottom Action Bar */}
      <BottomToolbar
        selectedCount={activePane.selectedPaths.length}
        activePaneLabel={activePane.title}
        targetPanePath={oppositePane.currentPath}
        busy={actionBusy}
        onCopy={() => void handleTransfer("copy", false)}
        onMove={() => void handleTransfer("move", false)}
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
        onRename={openRenameModal}
        onBatchRename={openBatchRenameModal}
        onCreateArchive={openCreateArchiveModal}
        onProperties={openPropertiesModal}
        onDelete={openDeleteModal}
      />

      {/* MT Manager-style MD3 Navigation Drawer */}
      <NavDrawer
        open={drawerOpen}
        bookmarks={bookmarks}
        activePaneTitle={activePane.title}
        currentPath={activePane.currentPath}
        rootMode={rootMode}
        wifiRunning={wifiStatus?.running ?? false}
        onClose={() => setDrawerOpen(false)}
        onSelectBookmark={(path) => {
          setDrawerOpen(false);
          void loadPane(activePaneId, path);
        }}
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
        onToggleRootMode={(enabled) => void handleToggleRootMode(enabled)}
        onOpenSettings={() => {
          setDrawerOpen(false);
          setSettingsOpen(true);
        }}
      />

      {/* Material You Settings Dialog */}
      <SettingsModal
        open={settingsOpen}
        themeMode={themeMode}
        themeSeed={themeSeed}
        rootMode={rootMode}
        onClose={() => setSettingsOpen(false)}
        onChangeThemeMode={setThemeMode}
        onChangeThemeSeed={setThemeSeed}
        onToggleRootMode={(enabled) => void handleToggleRootMode(enabled)}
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

      {/* APK Studio Modal */}
      <ApkStudioModal
        open={apkStudio.open}
        apkPath={apkStudio.apkPath}
        initialTab={apkStudio.initialTab}
        targetPaneDir={oppositePane.currentPath || activePane.currentPath || "/"}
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

      {/* Code Editor, HEX Editor, Media/Font Viewer, SQLite, Network, Wi-Fi Share & Terminal */}
      <ToolsModalHost
        activeTool={activeTool}
        rootMode={rootMode}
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
