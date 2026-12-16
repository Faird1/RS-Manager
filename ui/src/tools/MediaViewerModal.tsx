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

function resolveMimeType(mimeType: string, name: string): string {
  if (mimeType && mimeType !== "application/octet-stream") {
    return mimeType;
  }
  const ext = getExtension(name);
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "ico":
      return "image/x-icon";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "ogg":
    case "oga":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    case "m4a":
      return "audio/mp4";
    case "aac":
      return "audio/aac";
    case "opus":
      return "audio/opus";
    case "mp4":
    case "m4v":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "ogv":
      return "video/ogg";
    case "mov":
      return "video/quicktime";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
    case "woff":
      return "font/woff";
    case "woff2":
      return "font/woff2";
    default:
      return mimeType || "application/octet-stream";
  }
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = window.atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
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

  const mediaKind = useMemo<MediaKind>(() => {
    if (!preview) {
      return classifyMedia("", entry.name);
    }
    return classifyMedia(effectiveMime, preview.name || entry.name);
  }, [preview, effectiveMime, entry.name]);

  const dataUri = useMemo(() => {
    if (!preview || !preview.data_base64) return "";
    return `data:${effectiveMime};base64,${preview.data_base64}`;
  }, [preview, effectiveMime]);

  // Load font via FontFace API when viewing a font file
  useEffect(() => {
    if (mediaKind !== "font" || !preview?.data_base64) {
      setFontFamily(null);
      setFontStatus("idle");
      setFontError(null);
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
  }, [mediaKind, preview]);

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
      <style>{MEDIA_VIEWER_STYLES}</style>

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
                {effectiveMime}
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
          ) : preview && mediaKind === "image" ? (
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
          ) : preview && mediaKind === "audio" ? (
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
          ) : preview && mediaKind === "video" ? (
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
                Предпросмотр для «{effectiveMime || "неизвестно"}» недоступен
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

const MEDIA_VIEWER_STYLES = `
.md3-media-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 58%, transparent);
  backdrop-filter: blur(4px);
  font-family: var(--font-sans);
}

.md3-media-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.md3-media-shell {
  width: min(960px, 100%);
  max-width: 100%;
  max-height: 90dvh;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-corner-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-3);
  overflow: hidden;
}

.md3-media-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 58px;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-media-header-start {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 0;
}

.md3-media-avatar {
  width: 38px;
  height: 38px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-media-title-wrap {
  min-width: 0;
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md3-media-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.md3-media-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-media-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.md3-media-subtitle {
  font-size: 11px;
  color: var(--md-sys-color-on-surface-variant);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-media-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.md3-media-tonal-btn,
.md3-media-filled-btn,
.md3-media-outlined-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  flex-shrink: 0;
}

.md3-media-tonal-btn {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.md3-media-filled-btn {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-media-outlined-btn {
  background: transparent;
  border-color: var(--md-sys-color-outline);
  color: var(--md-sys-color-on-surface);
}

.md3-media-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  flex-shrink: 0;
}

.md3-media-icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-media-icon-btn:disabled {
  opacity: 0.45;
  cursor: wait;
}

.md3-media-spin {
  animation: md3-media-rot 0.9s linear infinite;
}

@keyframes md3-media-rot {
  to {
    transform: rotate(360deg);
  }
}

.md3-media-infobar {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  background: var(--md-sys-color-surface-container-low);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.md3-media-meta-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.md3-media-meta-chip {
  font-size: 11.5px;
  padding: 3px 8px;
  border-radius: var(--md-sys-shape-corner-sm);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.md3-media-meta-chip--accent {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  font-weight: 600;
}

.md3-media-meta-chip--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  font-weight: 600;
}

.md3-media-zoom-bar {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  max-width: 100%;
}

.md3-media-zoom-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  min-height: 34px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.md3-media-zoom-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.md3-media-zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 34px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.md3-media-zoom-btn.is-active {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.md3-media-body {
  flex: 1 1 0;
  min-height: 260px;
  min-width: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-lowest);
}

.md3-media-state {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 28px 16px;
  color: var(--md-sys-color-on-surface-variant);
  text-align: center;
}

.md3-media-state-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
}

.md3-media-error-box {
  padding: 12px 16px;
  border-radius: var(--md-sys-shape-corner-md);
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  max-width: 520px;
  font-size: 13px;
}

.md3-media-image-stage {
  flex: 1 1 0;
  min-height: 280px;
  overflow: auto;
  display: flex;
  padding: 16px;
  background-color: var(--md-checker-a, var(--md-sys-color-surface-container-low));
  background-image:
    linear-gradient(45deg, var(--md-checker-b, var(--md-sys-color-surface-container-high)) 25%, transparent 25%),
    linear-gradient(-45deg, var(--md-checker-b, var(--md-sys-color-surface-container-high)) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, var(--md-checker-b, var(--md-sys-color-surface-container-high)) 75%),
    linear-gradient(-45deg, transparent 75%, var(--md-checker-b, var(--md-sys-color-surface-container-high)) 75%);
  background-size: 20px 20px;
  background-position: 0 0, 0 10px, 10px -10px, -10px 0;
}

.md3-media-image-stage.is-fit {
  align-items: center;
  justify-content: center;
}

.md3-media-image-stage.is-zoomed {
  align-items: flex-start;
  justify-content: safe center;
}

.md3-media-center-pad {
  flex: 1 1 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
}

.md3-media-audio-card {
  width: min(520px, 100%);
  padding: 20px;
  border-radius: var(--md-sys-shape-corner-xl);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-1);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.md3-media-audio-head {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.md3-media-audio-icon {
  width: 52px;
  height: 52px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.md3-media-audio-meta {
  min-width: 0;
  flex: 1 1 0;
}

.md3-media-audio-name {
  font-size: 15px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md3-media-audio-sub {
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
  margin-top: 2px;
}

.md3-media-audio-el {
  width: 100%;
  outline: none;
}

.md3-media-video-el {
  max-width: 100%;
  max-height: 66dvh;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-scrim);
  box-shadow: var(--md-sys-elevation-2);
}

.md3-media-font-wrap {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.md3-media-font-card {
  padding: 14px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.md3-media-font-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.md3-media-font-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-media-font-presets {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.md3-media-preset-chip {
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-corner-full);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.md3-media-textarea {
  width: 100%;
  min-width: 0;
  resize: vertical;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-family: var(--font-sans);
  font-size: 13.5px;
  outline: none;
}

.md3-media-textarea:focus {
  border-color: var(--md-sys-color-primary);
}

.md3-media-font-status {
  padding: 20px;
  text-align: center;
  color: var(--md-sys-color-on-surface-variant);
}

.md3-media-font-samples {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.md3-media-font-size {
  font-size: 11px;
  font-weight: 600;
  color: var(--md-sys-color-primary);
}

.md3-media-empty-icon {
  width: 56px;
  height: 56px;
  border-radius: var(--md-sys-shape-corner-lg);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.md3-media-empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.md3-media-empty-desc {
  margin: 0;
  max-width: 420px;
  font-size: 13px;
  color: var(--md-sys-color-on-surface-variant);
}

@media (max-width: 680px) {
  .md3-media-overlay {
    padding: 0;
  }

  .md3-media-shell {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }

  .md3-media-icon-btn {
    min-width: 48px;
    min-height: 48px;
  }

  .md3-media-tonal-btn {
    min-width: 44px;
    min-height: 44px;
    padding: 0 12px;
  }

  .md3-media-infobar {
    padding: 8px 10px;
  }

  .md3-media-zoom-bar {
    width: 100%;
    justify-content: space-between;
  }

  .md3-media-zoom-icon-btn,
  .md3-media-zoom-btn {
    min-height: 40px;
  }
}

@media (max-width: 440px) {
  .md3-media-hide-xs {
    display: none;
  }
}
`;

export default MediaViewerModal;
