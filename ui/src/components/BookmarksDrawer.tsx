import type { BookmarkPath, PaneId } from "../types";
import { BookmarkIcon, CloseIcon } from "./Icons";

interface BookmarksDrawerProps {
  open: boolean;
  bookmarks: BookmarkPath[];
  activePane: PaneId;
  onClose: () => void;
  onSelectBookmark: (path: string, targetPane: PaneId) => void;
}

export function BookmarksDrawer({
  open,
  bookmarks,
  activePane,
  onClose,
  onSelectBookmark,
}: BookmarksDrawerProps) {
  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Закладки"
      onClick={onClose}
    >
      <div
        className="modal-card bookmarks-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <BookmarkIcon size={18} />
            <h2 className="modal-title">Закладки</h2>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            aria-label="Закрыть закладки"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <p className="modal-subtitle">
          Нажмите на закладку, чтобы открыть в{" "}
          <strong>{activePane === "left" ? "левой" : "правой"}</strong> панели,
          или выберите панель справа.
        </p>

        <div className="bookmarks-list">
          {bookmarks.length === 0 ? (
            <div className="pane-empty">Закладки не найдены</div>
          ) : (
            bookmarks.map((bm) => (
              <div key={bm.path} className="bookmark-row">
                <button
                  type="button"
                  className="bookmark-main-btn"
                  onClick={() => {
                    onSelectBookmark(bm.path, activePane);
                    onClose();
                  }}
                >
                  <span className="bookmark-label">{bm.label}</span>
                  <span className="bookmark-path mono">{bm.path}</span>
                </button>
                <div className="bookmark-pane-actions">
                  <button
                    type="button"
                    className="bookmark-pane-pill"
                    title="Открыть в левой панели"
                    onClick={() => {
                      onSelectBookmark(bm.path, "left");
                      onClose();
                    }}
                  >
                    Л
                  </button>
                  <button
                    type="button"
                    className="bookmark-pane-pill"
                    title="Открыть в правой панели"
                    onClick={() => {
                      onSelectBookmark(bm.path, "right");
                      onClose();
                    }}
                  >
                    П
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
