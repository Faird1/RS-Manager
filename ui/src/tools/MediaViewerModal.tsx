import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Binary,
  FileQuestion,
  Film,
  Image,
  Maximize2,
  Music,
  RefreshCw,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { read_media_preview } from "../api";
import type { FileEntry, MediaPreview } from "../types";
import { formatApiError, formatBytes } from "../utils/format";
import "./MediaViewerModal.css";

export interface MediaViewerModalProps {
  entry: FileEntry;
  onClose: () => void;
  onSwitchToHex: (path: string) => void;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
}

type MediaKind = "image" | "audio" | "video" | "font" | "unknown";
type ZoomLevel = "fit" | 50 | 100 | 200;

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "avif",
]);
const AUDIO_EXTS = new Set([
  "mp3",
  "wav",
  "ogg",
  "oga",
  "flac",
  "m4a",
  "aac",
  "opus",
  "weba",
]);
const VIDEO_EXTS = new Set(["mp4", "webm", "ogv", "mov", "m4v", "mkv"]);
const FONT_EXTS = new Set(["ttf", "otf", "woff", "woff2"]);

const FONT_PREVIEW_SIZES = [14, 18, 24, 34, 48] as const;
const ZOOM_STEPS: readonly ZoomLevel[] = ["fit", 50, 100, 200];
const DEFAULT_FONT_SAMPLE =
  "Съешь ещё этих мягких французских булок, да выпей чаю. The quick brown fox jumps over the lazy dog — 0123456789";

function getExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function classifyMedia(mimeType: string, name: string): MediaKind {
  const mime = mimeType.toLowerCase();
  const ext = getExtension(name);

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) {
    return "image";
  }
  if (mime.startsWith("audio/") || AUDIO_EXTS.has(ext)) {
    return "audio";
  }
  if (mime.startsWith("video/") || VIDEO_EXTS.has(ext)) {
    return "video";
  }
  if (
    mime.startsWith("font/") ||
    mime.includes("font") ||
    FONT_EXTS.has(ext)
  ) {
    return "font";
  }
  return "unknown";
}

const ALLOWED_MEDIA_MIME_RE =
  /^(image\/(png|jpeg|jpg|gif|webp|bmp|svg\+xml|x-icon|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|font\/[a-z0-9.+-]+|application\/(font-woff|font-woff2|vnd\.ms-fontobject))$/i;

const MAX_FONT_DECODED_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_BASE64_LENGTH = Math.ceil((MAX_FONT_DECODED_BYTES * 4) / 3) + 4096;

function isAllowedMediaMime(mime: string): boolean {
  return ALLOWED_MEDIA_MIME_RE.test(mime.trim());
}

function estimateBase64DecodedBytes(base64: string): number {
  const stripped = base64.replace(/\s+/g, "");
  if (stripped.length === 0) return 0;
  const padding = stripped.endsWith("==")
    ? 2
    : stripped.endsWith("=")
      ? 1
      : 0;
  return Math.max(0, Math.floor((stripped.length * 3) / 4) - padding);
}

function resolveMimeType(mimeType: string, name: string): string {
  const trimmed = mimeType.trim();
  if (trimmed && trimmed.toLowerCase() !== "application/octet-stream") {
    return isAllowedMediaMime(trimmed) ? trimmed.toLowerCase() : "";
  }
  const ext = getExtension(name);
  let inferred = "";
  switch (ext) {
    case "png":
      inferred = "image/png";
      break;
    case "jpg":
    case "jpeg":
      inferred = "image/jpeg";
      break;
    case "gif":
      inferred = "image/gif";
      break;
    case "webp":
      inferred = "image/webp";
      break;
    case "svg":
      inferred = "image/svg+xml";
      break;
    case "ico":
      inferred = "image/x-icon";
      break;
    case "bmp":
      inferred = "image/bmp";
      break;
    case "avif":
      inferred = "image/avif";
      break;
    case "mp3":
      inferred = "audio/mpeg";
      break;
    case "wav":
      inferred = "audio/wav";
      break;
    case "ogg":
    case "oga":
      inferred = "audio/ogg";
      break;
    case "flac":
      inferred = "audio/flac";
      break;
    case "m4a":
      inferred = "audio/mp4";
      break;
    case "aac":
      inferred = "audio/aac";
      break;
    case "opus":
      inferred = "audio/opus";
      break;
    case "mp4":
    case "m4v":
      inferred = "video/mp4";
      break;
    case "webm":
      inferred = "video/webm";
      break;
    case "ogv":
      inferred = "video/ogg";
      break;
    case "mov":
      inferred = "video/quicktime";
      break;
    case "ttf":
      inferred = "font/ttf";
      break;
    case "otf":
      inferred = "font/otf";
      break;
    case "woff":
      inferred = "font/woff";
      break;
    case "woff2":
      inferred = "font/woff2";
      break;
    default:
      inferred = "";
      break;
  }
  return inferred && isAllowedMediaMime(inferred) ? inferred : "";
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  if (base64.length > MAX_BASE64_LENGTH) {
    throw new Error(
      "Файл превышает допустимый клиентский лимит предпросмотра (16 МиБ).",
    );
  }
  const stripped = base64.replace(/\s+/g, "");
  const estimatedBytes = estimateBase64DecodedBytes(stripped);
  if (estimatedBytes > MAX_FONT_DECODED_BYTES) {
    throw new Error(
      "Файл превышает допустимый клиентский лимит предпросмотра (16 МиБ).",
    );
  }
  const binary = window.atob(stripped);
  if (binary.length > MAX_FONT_DECODED_BYTES) {
    throw new Error(
      "Файл превышает допустимый клиентский лимит предпросмотра (16 МиБ).",
    );
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function MediaKindIcon({ kind, size = 20 }: { kind: MediaKind; size?: number }) {
  switch (kind) {
    case "image":
      return <Image size={size} strokeWidth={2} />;
    case "audio":
      return <Music size={size} strokeWidth={2} />;
    case "video":
      return <Film size={size} strokeWidth={2} />;
    case "font":
      return <Type size={size} strokeWidth={2} />;
    default:
      return <FileQuestion size={size} strokeWidth={2} />;
  }
}

export function MediaViewerModal({
  entry,
  onClose,
  onSwitchToHex,
  onNotify,
}: MediaViewerModalProps) {
  const [preview, setPreview] = useState<MediaPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Image state
  const [zoom, setZoom] = useState<ZoomLevel>("fit");
  const [naturalSize, setNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  // Font state
  const [fontSample, setFontSample] = useState(DEFAULT_FONT_SAMPLE);
  const [fontFamily, setFontFamily] = useState<string | null>(null);
  const [fontStatus, setFontStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [fontError, setFontError] = useState<string | null>(null);
  const fontSeqRef = useRef(0);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNaturalSize(null);
    setZoom("fit");
    try {
      const data = await read_media_preview(entry.path);
      setPreview(data);
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      onNotify("error", `Не удалось загрузить предпросмотр: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [entry.path, onNotify]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const effectiveMime = useMemo(
    () =>
      preview
        ? resolveMimeType(preview.mime_type, preview.name || entry.name)
        : "",
    [preview, entry.name],
  );

  const mediaSizeExceeded = useMemo(
    () =>
      Boolean(
        preview?.data_base64 &&
          (preview.data_base64.length > MAX_BASE64_LENGTH ||
            estimateBase64DecodedBytes(preview.data_base64) >
              MAX_FONT_DECODED_BYTES),
      ),
    [preview],
  );

  const mediaKind = useMemo<MediaKind>(() => {
    if (!preview) {
      return classifyMedia("", entry.name);
    }
    if (!effectiveMime || !isAllowedMediaMime(effectiveMime)) {
      return "unknown";
    }
    return classifyMedia(effectiveMime, preview.name || entry.name);
  }, [preview, effectiveMime, entry.name]);

  const dataUri = useMemo(() => {
    if (
      !preview ||
      !preview.data_base64 ||
      !effectiveMime ||
      !isAllowedMediaMime(effectiveMime) ||
      mediaSizeExceeded
    ) {
      return "";
    }
    return `data:${effectiveMime};base64,${preview.data_base64}`;
  }, [preview, effectiveMime, mediaSizeExceeded]);

  // Load font via FontFace API when viewing a font file
  useEffect(() => {
    if (mediaKind !== "font" || !preview?.data_base64) {
      setFontFamily(null);
      setFontStatus("idle");
      setFontError(null);
      return;
    }

    if (mediaSizeExceeded) {
      setFontFamily(null);
      setFontStatus("error");
      setFontError(
        "Файл шрифта превышает допустимый клиентский лимит предпросмотра (16 МиБ).",
      );
      return;
    }

    if (typeof FontFace === "undefined" || !("fonts" in document)) {
      setFontStatus("error");
      setFontError("Браузер не поддерживает API FontFace для предпросмотра шрифтов.");
      return;
    }

    let cancelled = false;
    let loadedFace: FontFace | null = null;
    const familyName = `RsManagerPreviewFont_${Date.now()}_${++fontSeqRef.current}`;

    setFontStatus("loading");
    setFontError(null);

    const loadFont = async () => {
      try {
        const buffer = base64ToArrayBuffer(preview.data_base64);
        const face = new FontFace(familyName, buffer);
        const readyFace = await face.load();
        if (cancelled) return;
        document.fonts.add(readyFace);
        loadedFace = readyFace;
        setFontFamily(familyName);
        setFontStatus("ready");
      } catch (err) {
        if (cancelled) return;
        setFontStatus("error");
        setFontError(
          err instanceof Error
            ? err.message
            : "Не удалось декодировать файл шрифта.",
        );
      }
    };

    void loadFont();

    return () => {
      cancelled = true;
      if (loadedFace) {
        try {
          document.fonts.delete(loadedFace);
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }, [mediaKind, mediaSizeExceeded, preview]);

  const handleStepZoom = (dir: -1 | 1) => {
    const idx = ZOOM_STEPS.indexOf(zoom);
    const nextIdx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + dir));
    setZoom(ZOOM_STEPS[nextIdx]);
  };

  const kindLabel: Record<MediaKind, string> = {
    image: "Изображение",
    audio: "Аудио",
    video: "Видео",
    font: "Шрифт",
    unknown: "Файл",
  };

  return (
    <div
      className="md3-media-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр медиафайла"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="md3-media-shell">
        {/* MD3 Top App Bar */}
        <header className="md3-media-header">
          <div className="md3-media-header-start">
            <div className="md3-media-avatar" aria-hidden="true">
              <MediaKindIcon kind={mediaKind} size={20} />
            </div>
            <div className="md3-media-title-wrap">
              <div className="md3-media-title-row">
                <h2 className="md3-media-title" title={entry.name}>
                  {entry.name}
                </h2>
                <span className="md3-media-badge">{kindLabel[mediaKind]}</span>
              </div>
              <div className="md3-media-subtitle md3-media-mono" title={entry.path}>
                {entry.path}
              </div>
            </div>
          </div>

          <div className="md3-media-header-actions">
            <button
              type="button"
              className="md3-media-tonal-btn md3-media-mono"
              onClick={() => onSwitchToHex(entry.path)}
              title="Открыть в HEX-редакторе"
            >
              <Binary size={16} strokeWidth={2} />
              <span className="md3-media-hide-xs">HEX</span>
            </button>
            <button
              type="button"
              className="md3-media-icon-btn"
              onClick={() => void loadPreview()}
              disabled={loading}
              title="Обновить"
              aria-label="Обновить"
            >
              <RefreshCw
                size={18}
                strokeWidth={2}
                className={loading ? "md3-media-spin" : undefined}
              />
            </button>
            <button
              type="button"
              className="md3-media-icon-btn"
              onClick={onClose}
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Info & Zoom Bar */}
        {preview && !loading && !error && (
          <div className="md3-media-infobar">
            <div className="md3-media-meta-chips">
              <span className="md3-media-meta-chip md3-media-mono">
                {effectiveMime || preview.mime_type || "application/octet-stream"}
              </span>
              <span className="md3-media-meta-chip md3-media-mono">
                {formatBytes(preview.size)}
              </span>
              {naturalSize && (
                <span className="md3-media-meta-chip md3-media-meta-chip--accent md3-media-mono">
                  {naturalSize.width} × {naturalSize.height} px
                </span>
              )}
              {preview.truncated && (
                <span className="md3-media-meta-chip md3-media-meta-chip--error">
                  Усечён (большой файл)
                </span>
              )}
            </div>

            {mediaKind === "image" && (
              <div
                className="md3-media-zoom-bar"
                role="group"
                aria-label="Масштаб изображения"
              >
                <button
                  type="button"
                  className="md3-media-zoom-icon-btn"
                  disabled={zoom === "fit"}
                  onClick={() => handleStepZoom(-1)}
                  title="Уменьшить"
                  aria-label="Уменьшить"
                >
                  <ZoomOut size={16} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className={`md3-media-zoom-btn ${zoom === "fit" ? "is-active" : ""}`}
                  onClick={() => setZoom("fit")}
                  title="По размеру экрана"
                >
                  <Maximize2 size={13} strokeWidth={2} />
                  <span>Авто</span>
                </button>
                {([50, 100, 200] as const).map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    className={`md3-media-zoom-btn md3-media-mono ${
                      zoom === pct ? "is-active" : ""
                    }`}
                    onClick={() => setZoom(pct)}
                  >
                    {pct}%
                  </button>
                ))}
                <button
                  type="button"
                  className="md3-media-zoom-icon-btn"
                  disabled={zoom === 200}
                  onClick={() => handleStepZoom(1)}
                  title="Увеличить"
                  aria-label="Увеличить"
                >
                  <ZoomIn size={16} strokeWidth={2} />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Main Content */}
        <div className="md3-media-body">
          {loading ? (
            <div className="md3-media-state">Загрузка медиафайла…</div>
          ) : error ? (
            <div className="md3-media-state">
              <div className="md3-media-error-box">{error}</div>
              <div className="md3-media-state-actions">
                <button
                  type="button"
                  className="md3-media-filled-btn"
                  onClick={() => void loadPreview()}
                >
                  Повторить
                </button>
                <button
                  type="button"
                  className="md3-media-outlined-btn"
                  onClick={() => onSwitchToHex(entry.path)}
                >
                  <Binary size={16} strokeWidth={2} />
                  <span>Открыть в HEX</span>
                </button>
              </div>
            </div>
          ) : mediaSizeExceeded ? (
            <div className="md3-media-state">
              <div className="md3-media-error-box">
                Файл превышает клиентский лимит предпросмотра (16 МиБ).
                Используйте HEX-редактор для безопасного просмотра.
              </div>
              <div className="md3-media-state-actions">
                <button
                  type="button"
                  className="md3-media-filled-btn"
                  onClick={() => onSwitchToHex(entry.path)}
                >
                  <Binary size={16} strokeWidth={2} />
                  <span>Открыть в HEX-редакторе</span>
                </button>
              </div>
            </div>
          ) : preview && mediaKind === "image" && dataUri ? (
            <div
              className={`md3-media-image-stage ${
                zoom === "fit" ? "is-fit" : "is-zoomed"
              }`}
            >
              <img
                src={dataUri}
                alt={entry.name}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  setNaturalSize({
                    width: img.naturalWidth,
                    height: img.naturalHeight,
                  });
                }}
                style={
                  zoom === "fit"
                    ? {
                        maxWidth: "100%",
                        maxHeight: "65dvh",
                        width: "auto",
                        height: "auto",
                        objectFit: "contain",
                        borderRadius: "var(--md-sys-shape-corner-sm)",
                        boxShadow: "var(--md-sys-elevation-2)",
                      }
                    : naturalSize
                      ? {
                          width: `${Math.max(
                            1,
                            Math.round((naturalSize.width * zoom) / 100),
                          )}px`,
                          height: `${Math.max(
                            1,
                            Math.round((naturalSize.height * zoom) / 100),
                          )}px`,
                          maxWidth: "none",
                          borderRadius: "var(--md-sys-shape-corner-xs)",
                          boxShadow: "var(--md-sys-elevation-2)",
                        }
                      : {
                          transform: `scale(${zoom / 100})`,
                          transformOrigin: "top center",
                        }
                }
              />
            </div>
          ) : preview && mediaKind === "audio" && dataUri ? (
            <div className="md3-media-center-pad">
              <div className="md3-media-audio-card">
                <div className="md3-media-audio-head">
                  <div className="md3-media-audio-icon" aria-hidden="true">
                    <Music size={24} strokeWidth={2} />
                  </div>
                  <div className="md3-media-audio-meta">
                    <div className="md3-media-audio-name">
                      {preview.name || entry.name}
                    </div>
                    <div className="md3-media-audio-sub md3-media-mono">
                      {effectiveMime} · {formatBytes(preview.size)}
                    </div>
                  </div>
                </div>
                <audio controls src={dataUri} className="md3-media-audio-el">
                  Ваш браузер не поддерживает воспроизведение аудио.
                </audio>
              </div>
            </div>
          ) : preview && mediaKind === "video" && dataUri ? (
            <div className="md3-media-center-pad">
              <video controls src={dataUri} className="md3-media-video-el">
                Ваш браузер не поддерживает воспроизведение видео.
              </video>
            </div>
          ) : preview && mediaKind === "font" ? (
            <div className="md3-media-font-wrap">
              <div className="md3-media-font-card">
                <div className="md3-media-font-head">
                  <label htmlFor="font-preview-sample" className="md3-media-font-label">
                    Текст предпросмотра шрифта
                  </label>
                  <div className="md3-media-font-presets">
                    <button
                      type="button"
                      className="md3-media-preset-chip"
                      onClick={() => setFontSample(DEFAULT_FONT_SAMPLE)}
                    >
                      Панграмма
                    </button>
                    <button
                      type="button"
                      className="md3-media-preset-chip"
                      onClick={() =>
                        setFontSample(
                          "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ абвгдеёжзийклмнопрстуфхцчшщъыьэюя ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz",
                        )
                      }
                    >
                      Алфавит
                    </button>
                    <button
                      type="button"
                      className="md3-media-preset-chip"
                      onClick={() =>
                        setFontSample(
                          "0123456789 +-=*/()[]{}<> «Кавычки» № % ₽ $ € @ # &",
                        )
                      }
                    >
                      Знаки
                    </button>
                  </div>
                </div>
                <textarea
                  id="font-preview-sample"
                  value={fontSample}
                  onChange={(e) => setFontSample(e.target.value)}
                  rows={2}
                  className="md3-media-textarea"
                />
              </div>

              {fontStatus === "loading" && (
                <div className="md3-media-font-status">
                  Загрузка шрифта через FontFace API…
                </div>
              )}

              {fontStatus === "error" && (
                <div className="md3-media-error-box">
                  Ошибка загрузки шрифта: {fontError || "неизвестный формат"}
                </div>
              )}

              {fontStatus === "ready" && fontFamily && (
                <div className="md3-media-font-samples">
                  {FONT_PREVIEW_SIZES.map((px) => (
                    <div key={px} className="md3-media-font-card">
                      <div className="md3-media-font-size md3-media-mono">
                        {px}px
                      </div>
                      <div
                        style={{
                          fontFamily: `"${fontFamily}", var(--font-sans)`,
                          fontSize: `${px}px`,
                          lineHeight: 1.3,
                          wordBreak: "break-word",
                          color: "var(--md-sys-color-on-surface)",
                        }}
                      >
                        {fontSample || " "}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="md3-media-state">
              <div className="md3-media-empty-icon" aria-hidden="true">
                <FileQuestion size={28} strokeWidth={1.8} />
              </div>
              <div className="md3-media-empty-title">
                Предпросмотр для «{effectiveMime || preview?.mime_type || "неизвестно"}» недоступен
              </div>
              <p className="md3-media-empty-desc">
                Вы можете изучить или отредактировать содержимое файла в
                HEX-редакторе.
              </p>
              <button
                type="button"
                className="md3-media-filled-btn"
                onClick={() => onSwitchToHex(entry.path)}
              >
                <Binary size={16} strokeWidth={2} />
                <span>Открыть в HEX-редакторе</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default MediaViewerModal;
