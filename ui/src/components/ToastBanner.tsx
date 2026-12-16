import type { ToastItem } from "../types";
import { CloseIcon } from "./Icons";

interface ToastBannerProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

export function ToastBanner({ toasts, onDismiss }: ToastBannerProps) {
  if (toasts.length === 0) return null;

  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast-item toast-item--${toast.kind}`}
          role="status"
        >
          <span className="toast-text">{toast.text}</span>
          <button
            type="button"
            className="toast-close-btn"
            aria-label="Скрыть уведомление"
            onClick={() => onDismiss(toast.id)}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
