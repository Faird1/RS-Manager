import type { ToastItem } from "../types";
import { CloseIcon } from "./Icons";

export interface ToastBannerProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

function ToastStatusIcon({ kind }: { kind: ToastItem["kind"] }) {
  if (kind === "success") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.85" />
        <path
          d="m8.4 12.3 2.4 2.4 4.8-5.1"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (kind === "error") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.85" />
        <path
          d="M12 8v5M12 16.2h.01"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.85" />
      <path
        d="M12 11v5M12 8h.01"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ToastBanner({ toasts, onDismiss }: ToastBannerProps) {
  if (toasts.length === 0) return null;

  return (
    <div className="md3-snackbar-stack" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`md3-snackbar md3-snackbar--${toast.kind}`}
          role={toast.kind === "error" ? "alert" : "status"}
        >
          <span className="md3-snackbar__icon">
            <ToastStatusIcon kind={toast.kind} />
          </span>
          <span className="md3-snackbar__text">{toast.text}</span>
          <button
            type="button"
            className="md3-snackbar__close"
            aria-label="Скрыть уведомление"
            title="Скрыть"
            onClick={() => onDismiss(toast.id)}
          >
            <CloseIcon size={15} />
          </button>
        </div>
      ))}
    </div>
  );
}
