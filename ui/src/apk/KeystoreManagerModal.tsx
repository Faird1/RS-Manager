import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FileKey2,
  FileUp,
  Info,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { callCommand } from "../api";
import { formatApiError, formatDate } from "../utils/format";

export interface SigningKeyInfo {
  id: string;
  name: string;
  subject: string;
  sha256_fingerprint: string;
  created_unix: number;
  is_builtin: boolean;
}

export interface KeystoreManagerModalProps {
  open: boolean;
  selectedKeyId?: string;
  onSelectKey?: (keyId: string) => void;
  onClose: () => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type KeystoreTab = "keys" | "generate" | "import";

const STYLE_ID = "rs-keystore-manager-modal-md3";

const MODAL_CSS = `
.ksm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
}
.ksm-dialog {
  width: 100%;
  max-width: 780px;
  max-height: 92dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}
.ksm-topbar {
  flex-shrink: 0;
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: calc(6px + env(safe-area-inset-top)) 10px 6px 12px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}
.ksm-topbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}
.ksm-topbar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.ksm-title-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  flex-shrink: 0;
}
.ksm-title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.ksm-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ksm-subtitle {
  font-size: 11.5px;
  line-height: 1.25;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ksm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}
.ksm-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.ksm-icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.ksm-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px calc(18px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ksm-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  padding: 4px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.ksm-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.ksm-tab-btn:hover:not(.is-active) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent);
  color: var(--md-sys-color-on-surface);
}
.ksm-tab-btn.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.ksm-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ksm-tab-count {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--md-sys-shape-corner-full);
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  font-weight: 700;
}
.ksm-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ksm-key-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  transition: border-color 140ms ease, background-color 140ms ease;
}
.ksm-key-card.is-selected {
  border-color: var(--md-sys-color-primary);
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 22%, var(--md-sys-color-surface-container));
}
.ksm-key-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.ksm-key-lead {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}
.ksm-key-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  flex-shrink: 0;
}
.ksm-key-icon--builtin {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.ksm-key-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 0;
}
.ksm-key-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ksm-key-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}
.ksm-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 8px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}
.ksm-badge--builtin {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}
.ksm-badge--selected {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}
.ksm-key-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}
.ksm-key-meta-item {
  overflow-wrap: anywhere;
}
.ksm-fp-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  width: 100%;
  box-sizing: border-box;
  text-align: left;
  cursor: pointer;
  color: var(--md-sys-color-on-surface);
  transition: border-color 140ms ease;
}
.ksm-fp-box:hover {
  border-color: var(--md-sys-color-outline);
}
.ksm-fp-content {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 0;
}
.ksm-fp-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--md-sys-color-on-surface-variant);
}
.ksm-fp-value {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}
.ksm-fp-copy-icon {
  color: var(--md-sys-color-on-surface-variant);
  flex-shrink: 0;
}
.ksm-key-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.ksm-btn-filled {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 140ms ease, opacity 140ms ease;
}
.ksm-btn-filled:hover:not(:disabled) {
  filter: brightness(1.06);
}
.ksm-btn-filled:disabled {
  opacity: 0.48;
  cursor: default;
}
.ksm-btn-tonal {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 140ms ease, opacity 140ms ease;
}
.ksm-btn-tonal:hover:not(:disabled) {
  filter: brightness(1.06);
}
.ksm-btn-tonal:disabled {
  opacity: 0.48;
  cursor: default;
}
.ksm-btn-outlined {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, color 140ms ease;
}
.ksm-btn-outlined:hover:not(:disabled) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent);
  color: var(--md-sys-color-on-surface);
}
.ksm-btn-danger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 140ms ease, opacity 140ms ease;
}
.ksm-btn-danger:hover:not(:disabled) {
  filter: brightness(1.08);
}
.ksm-btn-danger:disabled {
  opacity: 0.48;
  cursor: default;
}
.ksm-form-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.ksm-form-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.ksm-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ksm-field-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ksm-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}
.ksm-input {
  width: 100%;
  height: 40px;
  box-sizing: border-box;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 13.5px;
  outline: none;
  transition: border-color 140ms ease;
}
.ksm-input:focus {
  border-color: var(--md-sys-color-primary);
}
.ksm-textarea {
  width: 100%;
  min-height: 112px;
  max-height: 220px;
  resize: vertical;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.45;
  outline: none;
  transition: border-color 140ms ease;
}
.ksm-textarea:focus {
  border-color: var(--md-sys-color-primary);
}
.ksm-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ksm-file-chip:hover {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}
.ksm-info-banner {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
  font-size: 12px;
  line-height: 1.45;
}
.ksm-info-banner svg {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--md-sys-color-primary);
}
.ksm-form-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.ksm-state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 34px 16px;
  text-align: center;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}
.ksm-state-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}
.ksm-state-icon--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
.ksm-state-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}
.ksm-state-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--md-sys-color-on-surface-variant);
  max-width: 400px;
  overflow-wrap: anywhere;
}
.ksm-spin {
  animation: ksm-rotate 900ms linear infinite;
}
@keyframes ksm-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@media (max-width: 639px) {
  .ksm-backdrop {
    padding: 0;
  }
  .ksm-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background: var(--md-sys-color-surface);
  }
  .ksm-title-badge {
    display: none;
  }
  .ksm-body {
    padding: 12px 12px calc(18px + env(safe-area-inset-bottom));
    gap: 10px;
  }
  .ksm-tab-btn {
    padding: 0 6px;
    font-size: 11.5px;
  }
  .ksm-key-card,
  .ksm-form-card {
    padding: 12px;
  }
  .ksm-key-actions {
    justify-content: stretch;
  }
  .ksm-key-actions > button {
    flex: 1 1 auto;
  }
  .ksm-form-footer > button {
    width: 100%;
  }
}
`;

function ensureStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = MODAL_CSS;
  document.head.appendChild(style);
}

export function KeystoreManagerModal({
  open,
  selectedKeyId,
  onSelectKey,
  onClose,
  onNotify,
}: KeystoreManagerModalProps) {
  const [activeTab, setActiveTab] = useState<KeystoreTab>("keys");
  const [keys, setKeys] = useState<SigningKeyInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Generate RSA-2048 form state
  const [genName, setGenName] = useState("");
  const [genCommonName, setGenCommonName] = useState("RS Manager Developer");
  const [genOrg, setGenOrg] = useState("RS Manager");
  const [genBusy, setGenBusy] = useState(false);

  // Import PEM form state
  const [impName, setImpName] = useState("");
  const [impKeyPem, setImpKeyPem] = useState("");
  const [impCertPem, setImpCertPem] = useState("");
  const [impBusy, setImpBusy] = useState(false);

  const keyFileInputRef = useRef<HTMLInputElement | null>(null);
  const certFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      ensureStyles();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await callCommand<SigningKeyInfo[]>("list_signing_keys", {});
      setKeys(Array.isArray(list) ? list : []);
    } catch (err) {
      const msg = formatApiError(err);
      setErrorMsg(msg);
      onNotify("error", `Не удалось загрузить ключи: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (!open) return;
    setConfirmDeleteId(null);
    void loadKeys();
  }, [open, loadKeys]);

  const handleCopyFingerprint = useCallback(
    (fp: string) => {
      if (!fp) return;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(fp)
          .then(() => onNotify("info", "SHA-256 отпечаток скопирован"))
          .catch(() => onNotify("error", "Не удалось скопировать отпечаток"));
      }
    },
    [onNotify],
  );

  const handleDeleteKey = useCallback(
    async (key: SigningKeyInfo) => {
      if (key.is_builtin || deletingId) return;
      setDeletingId(key.id);
      try {
        await callCommand<null>("delete_signing_key", { id: key.id });
        setConfirmDeleteId(null);
        onNotify("success", `Ключ «${key.name}» удалён`);
        await loadKeys();
      } catch (err) {
        onNotify("error", `Ошибка удаления ключа: ${formatApiError(err)}`);
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, loadKeys, onNotify],
  );

  const handleGenerateKey = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const name = genName.trim();
      const commonName = genCommonName.trim();
      const organization = genOrg.trim();
      if (!name) {
        onNotify("error", "Укажите название ключа");
        return;
      }
      if (!commonName) {
        onNotify("error", "Укажите Common Name (CN)");
        return;
      }

      setGenBusy(true);
      try {
        const created = await callCommand<SigningKeyInfo>("generate_signing_key", {
          name,
          common_name: commonName,
          organization: organization || "RS Manager",
        });
        setGenName("");
        onNotify("success", `Ключ «${created.name}» (RSA-2048) создан`);
        await loadKeys();
        setActiveTab("keys");
      } catch (err) {
        onNotify("error", `Не удалось создать ключ: ${formatApiError(err)}`);
      } finally {
        setGenBusy(false);
      }
    },
    [genCommonName, genName, genOrg, loadKeys, onNotify],
  );

  const handleImportPem = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const name = impName.trim();
      const keyPem = impKeyPem.trim();
      const certPem = impCertPem.trim();
      if (!name) {
        onNotify("error", "Укажите название импортируемого ключа");
        return;
      }
      if (!keyPem || !certPem) {
        onNotify("error", "Заполните приватный ключ PEM и сертификат PEM");
        return;
      }

      setImpBusy(true);
      try {
        const imported = await callCommand<SigningKeyInfo>("import_signing_key", {
          name,
          key_pem: keyPem,
          cert_pem: certPem,
        });
        setImpName("");
        setImpKeyPem("");
        setImpCertPem("");
        onNotify("success", `Ключ «${imported.name}» импортирован`);
        await loadKeys();
        setActiveTab("keys");
      } catch (err) {
        onNotify("error", `Ошибка импорта PEM: ${formatApiError(err)}`);
      } finally {
        setImpBusy(false);
      }
    },
    [impCertPem, impKeyPem, impName, loadKeys, onNotify],
  );

  const handleReadPemFile = useCallback(
    (setter: (content: string) => void) =>
      async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        try {
          const text = await file.text();
          setter(text.trim());
          onNotify("info", `Файл «${file.name}» загружен`);
        } catch {
          onNotify("error", `Не удалось прочитать файл «${file.name}»`);
        }
      },
    [onNotify],
  );

  if (!open) return null;

  return (
    <div
      className="ksm-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="ksm-dialog"
        data-testid="keystore-manager-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-ksm-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ksm-topbar">
          <div className="ksm-topbar-left">
            <span className="ksm-title-badge" aria-hidden="true">
              <KeyRound size={18} strokeWidth={2} />
            </span>
            <div className="ksm-title-block">
              <h2 id="rs-ksm-dialog-title" className="ksm-title">
                Менеджер ключей подписи
              </h2>
              <span className="ksm-subtitle">
                Хранилище APK Keystore · RSA-2048 и PEM
              </span>
            </div>
          </div>

          <div className="ksm-topbar-actions">
            <button
              type="button"
              className="ksm-icon-btn"
              onClick={() => void loadKeys()}
              disabled={loading}
              aria-label="Обновить список ключей"
              title="Обновить"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "ksm-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="ksm-icon-btn"
              onClick={onClose}
              aria-label="Закрыть менеджер ключей"
              title="Закрыть"
            >
              <X size={19} strokeWidth={2} />
            </button>
          </div>
        </header>

        <div className="ksm-body">
          {/* MD3 Segmented Tabs */}
          <div className="ksm-tabs" role="tablist" aria-label="Разделы хранилища ключей">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "keys"}
              className={`ksm-tab-btn ${activeTab === "keys" ? "is-active" : ""}`}
              onClick={() => setActiveTab("keys")}
            >
              <span className="ksm-tab-label">Ключи</span>
              <span className="ksm-tab-count">{keys.length}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "generate"}
              className={`ksm-tab-btn ${activeTab === "generate" ? "is-active" : ""}`}
              onClick={() => setActiveTab("generate")}
            >
              <span className="ksm-tab-label">Создать (RSA-2048)</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "import"}
              className={`ksm-tab-btn ${activeTab === "import" ? "is-active" : ""}`}
              onClick={() => setActiveTab("import")}
            >
              <span className="ksm-tab-label">Импорт PEM</span>
            </button>
          </div>

          {/* Tab 1: Saved Keys List */}
          {activeTab === "keys" && (
            <section className="ksm-list" aria-label="Сохранённые ключи подписи">
              {errorMsg && !loading && (
                <div className="ksm-state-box" role="alert">
                  <span className="ksm-state-icon ksm-state-icon--error" aria-hidden="true">
                    <AlertTriangle size={22} strokeWidth={2} />
                  </span>
                  <h3 className="ksm-state-title">Не удалось загрузить хранилище</h3>
                  <p className="ksm-state-desc">{errorMsg}</p>
                  <button
                    type="button"
                    className="ksm-btn-filled"
                    onClick={() => void loadKeys()}
                  >
                    <RefreshCw size={15} strokeWidth={2} />
                    <span>Повторить</span>
                  </button>
                </div>
              )}

              {loading && keys.length === 0 && (
                <div className="ksm-state-box">
                  <span className="ksm-state-icon" aria-hidden="true">
                    <RefreshCw size={22} strokeWidth={2} className="ksm-spin" />
                  </span>
                  <h3 className="ksm-state-title">Загрузка ключей…</h3>
                </div>
              )}

              {!loading && !errorMsg && keys.length === 0 && (
                <div className="ksm-state-box">
                  <span className="ksm-state-icon" aria-hidden="true">
                    <FileKey2 size={22} strokeWidth={2} />
                  </span>
                  <h3 className="ksm-state-title">Ключи не найдены</h3>
                  <p className="ksm-state-desc">
                    Создайте новый ключ RSA-2048 или импортируйте существующую пару PEM.
                  </p>
                  <button
                    type="button"
                    className="ksm-btn-filled"
                    onClick={() => setActiveTab("generate")}
                  >
                    <Plus size={16} strokeWidth={2} />
                    <span>Создать ключ (RSA-2048)</span>
                  </button>
                </div>
              )}

              {keys.map((key) => {
                const isSelected = Boolean(selectedKeyId && selectedKeyId === key.id);
                const isConfirmingDelete = confirmDeleteId === key.id;
                const isDeleting = deletingId === key.id;

                return (
                  <article
                    key={key.id}
                    className={`ksm-key-card ${isSelected ? "is-selected" : ""}`}
                  >
                    <div className="ksm-key-header">
                      <div className="ksm-key-lead">
                        <span
                          className={`ksm-key-icon ${
                            key.is_builtin ? "ksm-key-icon--builtin" : ""
                          }`}
                          aria-hidden="true"
                        >
                          {key.is_builtin ? (
                            <ShieldCheck size={18} strokeWidth={2} />
                          ) : (
                            <KeyRound size={18} strokeWidth={2} />
                          )}
                        </span>

                        <div className="ksm-key-title-wrap">
                          <div className="ksm-key-name-row">
                            <span className="ksm-key-name">{key.name}</span>
                            {key.is_builtin && (
                              <span className="ksm-badge ksm-badge--builtin">
                                Встроенный
                              </span>
                            )}
                            {isSelected && (
                              <span className="ksm-badge ksm-badge--selected">
                                <Check size={11} strokeWidth={2.8} />
                                <span>Выбран</span>
                              </span>
                            )}
                          </div>

                          <div className="ksm-key-meta">
                            <span className="ksm-key-meta-item">
                              Владелец: {key.subject || "—"}
                            </span>
                            {key.created_unix > 0 && (
                              <span className="ksm-key-meta-item">
                                Создан: {formatDate(key.created_unix)}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      className="ksm-fp-box"
                      onClick={() => handleCopyFingerprint(key.sha256_fingerprint)}
                      title="Нажмите, чтобы скопировать SHA-256 отпечаток"
                    >
                      <span className="ksm-fp-content">
                        <span className="ksm-fp-label">SHA-256 отпечаток сертификата</span>
                        <span className="ksm-fp-value">
                          {key.sha256_fingerprint || "—"}
                        </span>
                      </span>
                      <Copy size={15} strokeWidth={2} className="ksm-fp-copy-icon" />
                    </button>

                    <div className="ksm-key-actions">
                      {!key.is_builtin &&
                        (isConfirmingDelete ? (
                          <>
                            <button
                              type="button"
                              className="ksm-btn-outlined"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Отмена
                            </button>
                            <button
                              type="button"
                              className="ksm-btn-danger"
                              disabled={isDeleting}
                              onClick={() => void handleDeleteKey(key)}
                            >
                              {isDeleting ? (
                                <RefreshCw size={14} strokeWidth={2} className="ksm-spin" />
                              ) : (
                                <Trash2 size={14} strokeWidth={2} />
                              )}
                              <span>{isDeleting ? "Удаление…" : "Удалить навсегда"}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ksm-btn-outlined"
                            disabled={Boolean(deletingId)}
                            onClick={() => setConfirmDeleteId(key.id)}
                          >
                            <Trash2 size={14} strokeWidth={2} />
                            <span>Удалить</span>
                          </button>
                        ))}

                      {onSelectKey && (
                        <button
                          type="button"
                          className={isSelected ? "ksm-btn-tonal" : "ksm-btn-filled"}
                          onClick={() => {
                            onSelectKey(key.id);
                            onNotify("info", `Выбран ключ «${key.name}»`);
                          }}
                        >
                          <Check size={15} strokeWidth={2.4} />
                          <span>{isSelected ? "Выбран" : "Выбрать для подписи"}</span>
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </section>
          )}

          {/* Tab 2: Generate RSA-2048 Key */}
          {activeTab === "generate" && (
            <form className="ksm-form-card" onSubmit={(e) => void handleGenerateKey(e)}>
              <h3 className="ksm-form-title">Создать ключ (RSA-2048)</h3>

              <div className="ksm-info-banner">
                <Info size={16} strokeWidth={2} />
                <span>
                  Будет сгенерирована новая пара RSA-2048 и самоподписанный сертификат X.509
                  для подписи APK (схемы v1/v2). Ключ сохраняется локально в хранилище
                  приложения.
                </span>
              </div>

              <div className="ksm-field">
                <label className="ksm-label" htmlFor="rs-ksm-gen-name">
                  Название ключа
                </label>
                <input
                  id="rs-ksm-gen-name"
                  className="ksm-input"
                  type="text"
                  value={genName}
                  onChange={(e) => setGenName(e.target.value)}
                  placeholder="Например: Мой релизный ключ"
                  required
                />
              </div>

              <div className="ksm-field">
                <label className="ksm-label" htmlFor="rs-ksm-gen-cn">
                  Common Name (CN)
                </label>
                <input
                  id="rs-ksm-gen-cn"
                  className="ksm-input"
                  type="text"
                  value={genCommonName}
                  onChange={(e) => setGenCommonName(e.target.value)}
                  placeholder="Например: Android Developer"
                  required
                />
              </div>

              <div className="ksm-field">
                <label className="ksm-label" htmlFor="rs-ksm-gen-org">
                  Организация (O)
                </label>
                <input
                  id="rs-ksm-gen-org"
                  className="ksm-input"
                  type="text"
                  value={genOrg}
                  onChange={(e) => setGenOrg(e.target.value)}
                  placeholder="Например: My Studio"
                />
              </div>

              <div className="ksm-form-footer">
                <button
                  type="submit"
                  className="ksm-btn-filled"
                  disabled={genBusy || !genName.trim() || !genCommonName.trim()}
                >
                  {genBusy ? (
                    <RefreshCw size={15} strokeWidth={2} className="ksm-spin" />
                  ) : (
                    <Plus size={16} strokeWidth={2} />
                  )}
                  <span>
                    {genBusy ? "Генерация RSA-2048…" : "Создать ключ (RSA-2048)"}
                  </span>
                </button>
              </div>
            </form>
          )}

          {/* Tab 3: Import PEM */}
          {activeTab === "import" && (
            <form className="ksm-form-card" onSubmit={(e) => void handleImportPem(e)}>
              <h3 className="ksm-form-title">Импорт PEM</h3>

              <div className="ksm-info-banner">
                <Info size={16} strokeWidth={2} />
                <span>
                  Вставьте содержимое файлов приватного ключа (PKCS#8 / RSA) и X.509
                  сертификата в формате PEM либо загрузите их с устройства.
                </span>
              </div>

              <div className="ksm-field">
                <label className="ksm-label" htmlFor="rs-ksm-imp-name">
                  Название ключа
                </label>
                <input
                  id="rs-ksm-imp-name"
                  className="ksm-input"
                  type="text"
                  value={impName}
                  onChange={(e) => setImpName(e.target.value)}
                  placeholder="Например: Корпоративный сертификат"
                  required
                />
              </div>

              <div className="ksm-field">
                <div className="ksm-field-header">
                  <label className="ksm-label" htmlFor="rs-ksm-imp-key">
                    Приватный ключ (PEM)
                  </label>
                  <button
                    type="button"
                    className="ksm-file-chip"
                    onClick={() => keyFileInputRef.current?.click()}
                  >
                    <FileUp size={13} strokeWidth={2} />
                    <span>Загрузить .pem / .key</span>
                  </button>
                  <input
                    ref={keyFileInputRef}
                    type="file"
                    accept=".pem,.key,.pk8,text/plain"
                    style={{ display: "none" }}
                    onChange={(e) => void handleReadPemFile(setImpKeyPem)(e)}
                  />
                </div>
                <textarea
                  id="rs-ksm-imp-key"
                  className="ksm-textarea"
                  value={impKeyPem}
                  onChange={(e) => setImpKeyPem(e.target.value)}
                  placeholder={"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
                  spellCheck={false}
                  required
                />
              </div>

              <div className="ksm-field">
                <div className="ksm-field-header">
                  <label className="ksm-label" htmlFor="rs-ksm-imp-cert">
                    Сертификат X.509 (PEM)
                  </label>
                  <button
                    type="button"
                    className="ksm-file-chip"
                    onClick={() => certFileInputRef.current?.click()}
                  >
                    <FileUp size={13} strokeWidth={2} />
                    <span>Загрузить .pem / .crt</span>
                  </button>
                  <input
                    ref={certFileInputRef}
                    type="file"
                    accept=".pem,.crt,.cer,text/plain"
                    style={{ display: "none" }}
                    onChange={(e) => void handleReadPemFile(setImpCertPem)(e)}
                  />
                </div>
                <textarea
                  id="rs-ksm-imp-cert"
                  className="ksm-textarea"
                  value={impCertPem}
                  onChange={(e) => setImpCertPem(e.target.value)}
                  placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
                  spellCheck={false}
                  required
                />
              </div>

              <div className="ksm-form-footer">
                <button
                  type="submit"
                  className="ksm-btn-filled"
                  disabled={
                    impBusy ||
                    !impName.trim() ||
                    !impKeyPem.trim() ||
                    !impCertPem.trim()
                  }
                >
                  {impBusy ? (
                    <RefreshCw size={15} strokeWidth={2} className="ksm-spin" />
                  ) : (
                    <Upload size={15} strokeWidth={2} />
                  )}
                  <span>{impBusy ? "Импорт…" : "Импортировать PEM"}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
