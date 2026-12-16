import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import {
  ApiError,
  copyEntries,
  createDir,
  createFile,
  deleteEntries,
  getBookmarks,
  isTauriRuntime,
  listDir,
  moveEntries,
  readTextFile,
  renameEntry,
  writeTextFile,
} from "./api";
import { ActionModals, type ActiveModal } from "./components/ActionModals";
import { BookmarksDrawer } from "./components/BookmarksDrawer";
import { BottomToolbar } from "./components/BottomToolbar";
import { FileEditorModal } from "./components/FileEditorModal";
import { FilePane } from "./components/FilePane";
import {
  BookmarkIcon,
  BrandDualIcon,
  SplitViewIcon,
} from "./components/Icons";
import { ToastBanner } from "./components/ToastBanner";
import type {
  BookmarkPath,
  FileEntry,
  PaneId,
  PaneState,
  SortBy,
  TextDocument,
  ToastItem,
} from "./types";
import {
  formatApiError,
  formatOpStats,
  getPathBasename,
} from "./utils/format";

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

interface EditorState {
  open: boolean;
  loading: boolean;
  error: string | null;
  document: TextDocument | null;
  saving: boolean;
}

export default function App() {
  const [panes, setPanes] = useState<{ left: PaneState; right: PaneState }>({
    left: createInitialPane("left", "Левая"),
    right: createInitialPane("right", "Правая"),
  });
  const panesRef = useRef(panes);
  panesRef.current = panes;

  const [activePaneId, setActivePaneId] = useState<PaneId>("left");
  const [splitView, setSplitView] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : true,
  );
  const userToggledSplitRef = useRef(false);

  const [bookmarks, setBookmarks] = useState<BookmarkPath[]>([]);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);

  const [modal, setModal] = useState<ActiveModal | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const [editor, setEditor] = useState<EditorState>({
    open: false,
    loading: false,
    error: null,
    document: null,
    saving: false,
  });

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);
  const listSeqRef = useRef<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);

  const pushToast = useCallback(
    (kind: ToastItem["kind"], text: string) => {
      const id = toastIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, kind, text }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 4500);
    },
    [],
  );

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (!userToggledSplitRef.current) {
        setSplitView(window.innerWidth >= 768);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const loadPane = useCallback(
    async (
      paneId: PaneId,
      targetPath: string | null,
      overrides?: {
        showHidden?: boolean;
        sortBy?: SortBy;
        clearSelection?: boolean;
      },
    ) => {
      const current = panesRef.current[paneId];
      const showHidden = overrides?.showHidden ?? current.showHidden;
      const sortBy = overrides?.sortBy ?? current.sortBy;
      const clearSelection =
        overrides?.clearSelection ??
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
        const listing = await listDir({
          path: targetPath,
          show_hidden: showHidden,
          sort_by: sortBy,
        });

        if (listSeqRef.current[paneId] !== seq) return;

        const validPaths = new Set(listing.entries.map((e) => e.path));
        setPanes((prev) => ({
          ...prev,
          [paneId]: {
            ...prev[paneId],
            currentPath: listing.current_path,
            parentPath: listing.parent_path,
            entries: listing.entries,
            selectedPaths: clearSelection
              ? []
              : prev[paneId].selectedPaths.filter((p) => validPaths.has(p)),
            loading: false,
            error: null,
          },
        }));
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
      loadPane("left", leftPath, { clearSelection: false }),
      loadPane("right", rightPath, { clearSelection: false }),
    ]);
  }, [loadPane]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const list = await getBookmarks();
        if (mounted) setBookmarks(list);
      } catch (err) {
        if (mounted) pushToast("error", formatApiError(err));
      }
    })();
    void loadPane("left", null);
    void loadPane("right", null);
    return () => {
      mounted = false;
    };
  }, [loadPane, pushToast]);

  const activePane = panes[activePaneId];
  const oppositePaneId: PaneId = activePaneId === "left" ? "right" : "left";
  const oppositePane = panes[oppositePaneId];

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

  const handleSelectAllVisible = useCallback(
    (paneId: PaneId, paths: string[]) => {
      setPanes((prev) => ({
        ...prev,
        [paneId]: {
          ...prev[paneId],
          selectedPaths: paths,
        },
      }));
    },
    [],
  );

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
      void loadPane(paneId, currentPath, { sortBy, clearSelection: false });
    },
    [loadPane],
  );

  const handleToggleHidden = useCallback(
    (paneId: PaneId) => {
      const current = panesRef.current[paneId];
      void loadPane(paneId, current.currentPath || null, {
        showHidden: !current.showHidden,
        clearSelection: false,
      });
    },
    [loadPane],
  );

  const handleOpenFile = useCallback(async (entry: FileEntry) => {
    setEditor({
      open: true,
      loading: true,
      error: null,
      document: null,
      saving: false,
    });
    try {
      const doc = await readTextFile({ path: entry.path });
      setEditor({
        open: true,
        loading: false,
        error: null,
        document: doc,
        saving: false,
      });
    } catch (err) {
      setEditor({
        open: true,
        loading: false,
        error: formatApiError(err),
        document: null,
        saving: false,
      });
    }
  }, []);

  const handleSaveFile = useCallback(
    async (path: string, content: string) => {
      setEditor((prev) => ({ ...prev, saving: true }));
      try {
        const updatedEntry = await writeTextFile({ path, content });
        setEditor((prev) => ({
          ...prev,
          saving: false,
          document: prev.document
            ? {
                ...prev.document,
                content,
                size: updatedEntry.size,
                truncated: false,
              }
            : null,
        }));
        pushToast("success", `Файл «${updatedEntry.name}» сохранён`);
        await refreshBothPanes();
      } catch (err) {
        setEditor((prev) => ({ ...prev, saving: false }));
        pushToast("error", formatApiError(err));
      }
    },
    [pushToast, refreshBothPanes],
  );

  const handleTransfer = useCallback(
    async (
      operation: "copy" | "move",
      overwrite: boolean,
      overrideSources?: string[],
      overrideTargetDir?: string,
    ) => {
      const sourcePane = panesRef.current[activePaneId];
      const destPane = panesRef.current[activePaneId === "left" ? "right" : "left"];
      const sources = overrideSources ?? sourcePane.selectedPaths;
      const targetDir = overrideTargetDir ?? destPane.currentPath;

      if (sources.length === 0 || !targetDir) return;

      setActionBusy(true);
      try {
        const stats =
          operation === "copy"
            ? await copyEntries({ sources, target_dir: targetDir, overwrite })
            : await moveEntries({ sources, target_dir: targetDir, overwrite });

        setModal(null);
        handleClearSelection(activePaneId);
        await refreshBothPanes();
        pushToast(
          "success",
          formatOpStats(
            operation === "copy" ? "Скопировано" : "Перемещено",
            stats,
          ),
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === "already_exists" && !overwrite) {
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
        const created = await createDir({ parent_dir: parentDir, name });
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
        const created = await createFile({ parent_dir: parentDir, name });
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

  const handleRename = useCallback(
    async (path: string, newName: string) => {
      setActionBusy(true);
      try {
        const renamed = await renameEntry({ path, new_name: newName });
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
        const stats = await deleteEntries({ paths });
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

  const openRenameModal = () => {
    if (activePane.selectedPaths.length !== 1) return;
    const selectedPath = activePane.selectedPaths[0];
    const entry = activePane.entries.find((e) => e.path === selectedPath);
    if (!entry) return;
    setModal({ kind: "rename", entry });
  };

  const openDeleteModal = () => {
    if (activePane.selectedPaths.length === 0) return;
    const selectedSet = new Set(activePane.selectedPaths);
    const entries = activePane.entries.filter((e) => selectedSet.has(e.path));
    if (entries.length === 0) return;
    setModal({ kind: "delete", entries });
  };

  const handleContainerTouchStart = (e: TouchEvent<HTMLElement>) => {
    if (splitView) return;
    const target = e.target as HTMLElement | null;
    if (target && target.closest(".no-swipe, input, select, button, textarea")) {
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

  const runtimeLabel = isTauriRuntime() ? "Tauri" : "Web";

  return (
    <div className="app-shell">
      {/* Top App Bar */}
      <header className="app-header">
        <div className="brand-group">
          <span className="brand-mark">
            <BrandDualIcon size={20} />
          </span>
          <h1 className="brand-title">lool</h1>
          <span className="runtime-tag mono">{runtimeLabel}</span>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="header-btn"
            onClick={() => setBookmarksOpen(true)}
            title="Закладки"
          >
            <BookmarkIcon size={17} />
            <span>Закладки</span>
          </button>

          <button
            type="button"
            className={`header-btn ${splitView ? "is-active" : ""}`}
            onClick={() => {
              userToggledSplitRef.current = true;
              setSplitView((v) => !v);
            }}
            aria-pressed={splitView}
            title="Режим двух панелей"
          >
            <SplitViewIcon size={17} />
            <span>2 панели</span>
          </button>
        </div>
      </header>

      {/* Quick Bookmarks Strip */}
      {bookmarks.length > 0 && (
        <div className="bookmarks-strip" aria-label="Быстрые закладки">
          {bookmarks.map((bm) => {
            const isCurrent = activePane.currentPath === bm.path;
            return (
              <button
                key={bm.path}
                type="button"
                className={`bookmark-chip ${isCurrent ? "is-current" : ""}`}
                onClick={() => void loadPane(activePaneId, bm.path)}
                title={`${bm.label}: ${bm.path}`}
              >
                {bm.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Mobile Portrait Pane Switcher + Inactive Target Path Badge */}
      {!splitView && (
        <div className="mobile-switcher-bar">
          <div className="pane-tabs" role="tablist" aria-label="Переключение панелей">
            {(["left", "right"] as PaneId[]).map((id) => {
              const p = panes[id];
              const isSelected = activePaneId === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`pane-tab ${isSelected ? "is-active" : ""}`}
                  onClick={() => setActivePaneId(id)}
                >
                  <span className="pane-tab-name">{p.title}</span>
                  <span className="pane-tab-folder mono">
                    {getPathBasename(p.currentPath)}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="target-pane-badge"
            onClick={() => setActivePaneId(oppositePaneId)}
            title={`Переключиться на панель «${oppositePane.title}»`}
          >
            <span className="target-badge-label">
              Цель ({oppositePane.title}):
            </span>
            <span className="target-badge-path mono">
              {oppositePane.currentPath || "..."}
            </span>
          </button>
        </div>
      )}

      {/* Dual Pane Workspace */}
      <main
        className={`panes-workspace ${
          splitView ? "panes-workspace--split" : "panes-workspace--single"
        }`}
        onTouchStart={handleContainerTouchStart}
        onTouchEnd={handleContainerTouchEnd}
      >
        {(["left", "right"] as PaneId[]).map((id) => {
          const pane = panes[id];
          const isActive = activePaneId === id;
          const hiddenInSingle = !splitView && !isActive;

          return (
            <div
              key={id}
              className={`pane-slot ${hiddenInSingle ? "pane-slot--hidden" : ""}`}
            >
              <FilePane
                pane={pane}
                isActive={isActive}
                isSplitView={splitView}
                onActivate={() => setActivePaneId(id)}
                onNavigate={(path) => void loadPane(id, path)}
                onOpenFile={(entry) => void handleOpenFile(entry)}
                onToggleSelect={(path) => handleToggleSelect(id, path)}
                onSelectAllVisible={(paths) =>
                  handleSelectAllVisible(id, paths)
                }
                onClearSelection={() => handleClearSelection(id)}
                onFilterChange={(query) => handleFilterChange(id, query)}
                onSortChange={(sortBy) => handleSortChange(id, sortBy)}
                onToggleHidden={() => handleToggleHidden(id)}
                onRefresh={() =>
                  void loadPane(id, pane.currentPath || null, {
                    clearSelection: false,
                  })
                }
              />
            </div>
          );
        })}
      </main>

      {/* Toast Notifications */}
      <ToastBanner toasts={toasts} onDismiss={dismissToast} />

      {/* Bottom Action Toolbar */}
      <BottomToolbar
        activePaneId={activePaneId}
        activePath={activePane.currentPath}
        targetPath={oppositePane.currentPath}
        selectedCount={activePane.selectedPaths.length}
        busy={actionBusy}
        onCopy={() => void handleTransfer("copy", false)}
        onMove={() => void handleTransfer("move", false)}
        onCreateDir={() =>
          setModal({ kind: "create_dir", parentDir: activePane.currentPath })
        }
        onCreateFile={() =>
          setModal({ kind: "create_file", parentDir: activePane.currentPath })
        }
        onRename={openRenameModal}
        onDelete={openDeleteModal}
      />

      {/* Modals & Drawers */}
      <BookmarksDrawer
        open={bookmarksOpen}
        bookmarks={bookmarks}
        activePane={activePaneId}
        onClose={() => setBookmarksOpen(false)}
        onSelectBookmark={(path, targetPane) => {
          setActivePaneId(targetPane);
          void loadPane(targetPane, path);
        }}
      />

      <ActionModals
        modal={modal}
        submitting={actionBusy}
        onClose={() => setModal(null)}
        onCreateDir={handleCreateDir}
        onCreateFile={handleCreateFile}
        onRename={handleRename}
        onDelete={handleDelete}
        onConfirmOverwrite={(operation, sources, targetDir) =>
          handleTransfer(operation, true, sources, targetDir)
        }
      />

      <FileEditorModal
        open={editor.open}
        loading={editor.loading}
        loadError={editor.error}
        document={editor.document}
        saving={editor.saving}
        onClose={() =>
          setEditor({
            open: false,
            loading: false,
            error: null,
            document: null,
            saving: false,
          })
        }
        onSave={handleSaveFile}
      />
    </div>
  );
}
