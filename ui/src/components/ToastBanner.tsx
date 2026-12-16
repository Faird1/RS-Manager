import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import type { ToastItem } from "../types";

export interface ToastBannerProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

function ToastStatusIcon({ kind }: { kind: ToastItem["kind"] }) {
  if (kind === "success") {
    return <CheckCircle2 size={17} strokeWidth={2.1} aria-hidden="true" />;
  }
  if (kind === "error") {
    return <AlertCircle size={17} strokeWidth={2.1} aria-hidden="true" />;
  }
  return <Info size={17} strokeWidth={2.1} aria-hidden="true" />;
}

export function ToastBanner({ toasts, onDismiss }: ToastBannerProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      className="md3-snackbar-stack"
      data-testid="toast-banner"
      aria-live="polite"
      aria-atomic="false"
    >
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
            <X size={16} strokeWidth={2.1} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
