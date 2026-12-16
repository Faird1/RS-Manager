import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

  const zoomOptions: { value: ZoomLevel; label: string }[] = [
    { value: "fit", label: "По размеру" },
    { value: 50, label: "50%" },
    { value: 100, label: "100%" },
    { value: 200, label: "200%" },
  ];

  const kindLabel: Record<MediaKind, string> = {
    image: "Изображение",
    audio: "Аудио",
    video: "Видео",
    font: "Шрифт",
    unknown: "Медиа / Файл",
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр медиафайла"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        background: "color-mix(in srgb, var(--md-sys-color-scrim) 72%, transparent)",
      }}
    >
      <div
        style={{
          width: "min(960px, 100%)",
          maxHeight: "90dvh",
          display: "flex",
          flexDirection: "column",
          background: "var(--md-sys-color-surface-container-high)",
          color: "var(--md-sys-color-on-surface)",
          borderRadius: "var(--md-sys-shape-corner-xl)",
          border: "1px solid var(--md-sys-color-outline-variant)",
          boxShadow: "var(--md-sys-elevation-3)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "16px 20px",
            background: "var(--md-sys-color-surface-container)",
            borderBottom: "1px solid var(--md-sys-color-outline-variant)",
            flexWrap: "wrap",
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 240px" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                  padding: "3px 9px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  background: "var(--md-sys-color-primary-container)",
                  color: "var(--md-sys-color-on-primary-container)",
                }}
              >
                {kindLabel[mediaKind]}
              </span>
              <h2
                style={{
                  margin: 0,
                  fontSize: "16px",
                  fontWeight: 700,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: "var(--md-sys-color-on-surface)",
                }}
                title={entry.name}
              >
                {entry.name}
              </h2>
            </div>
            <div
              className="mono"
              style={{
                marginTop: "4px",
                fontSize: "11.5px",
                color: "var(--md-sys-color-on-surface-variant)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={entry.path}
            >
              {entry.path}
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={() => onSwitchToHex(entry.path)}
              style={{
                height: "36px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "var(--md-sys-color-secondary-container)",
                color: "var(--md-sys-color-on-secondary-container)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Открыть в HEX
            </button>
            <button
              type="button"
              onClick={() => void loadPreview()}
              disabled={loading}
              style={{
                height: "36px",
                padding: "0 12px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "var(--md-sys-color-surface-container-highest)",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 500,
                cursor: loading ? "wait" : "pointer",
              }}
            >
              Обновить
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Закрыть"
              style={{
                height: "36px",
                padding: "0 14px",
                borderRadius: "var(--md-sys-shape-corner-full)",
                border: "1px solid var(--md-sys-color-outline-variant)",
                background: "transparent",
                color: "var(--md-sys-color-on-surface)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Закрыть
            </button>
          </div>
        </div>

        {/* Info & Zoom Bar */}
        {preview && !loading && !error && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              padding: "10px 20px",
              background: "var(--md-sys-color-surface-container-low)",
              borderBottom: "1px solid var(--md-sys-color-outline-variant)",
              flexWrap: "wrap",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
                fontSize: "12px",
                color: "var(--md-sys-color-on-surface-variant)",
              }}
            >
              <span
                className="mono"
                style={{
                  padding: "3px 9px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  background: "var(--md-sys-color-surface-container-highest)",
                  color: "var(--md-sys-color-on-surface)",
                }}
              >
                {effectiveMime}
              </span>
              <span
                className="mono"
                style={{
                  padding: "3px 9px",
                  borderRadius: "var(--md-sys-shape-corner-sm)",
                  background: "var(--md-sys-color-surface-container-highest)",
                  color: "var(--md-sys-color-on-surface)",
                }}
              >
                {formatBytes(preview.size)}
              </span>
              {naturalSize && (
                <span
                  className="mono"
                  style={{
                    padding: "3px 9px",
                    borderRadius: "var(--md-sys-shape-corner-sm)",
                    background: "var(--md-sys-color-tertiary-container)",
                    color: "var(--md-sys-color-on-tertiary-container)",
                    fontWeight: 600,
                  }}
                >
                  {naturalSize.width} × {naturalSize.height} px
                </span>
              )}
              {preview.truncated && (
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "var(--md-sys-shape-corner-sm)",
                    background: "var(--md-sys-color-error-container)",
                    color: "var(--md-sys-color-on-error-container)",
                    fontWeight: 600,
                  }}
                >
                  Предпросмотр усечён (файл слишком большой)
                </span>
              )}
            </div>

            {mediaKind === "image" && (
              <div
                role="group"
                aria-label="Масштаб изображения"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "3px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  background: "var(--md-sys-color-surface-container-highest)",
                }}
              >
                {zoomOptions.map((opt) => {
                  const active = zoom === opt.value;
                  return (
                    <button
                      key={String(opt.value)}
                      type="button"
                      onClick={() => setZoom(opt.value)}
                      style={{
                        height: "28px",
                        padding: "0 12px",
                        borderRadius: "var(--md-sys-shape-corner-full)",
                        border: "none",
                        background: active
                          ? "var(--md-sys-color-primary)"
                          : "transparent",
                        color: active
                          ? "var(--md-sys-color-on-primary)"
                          : "var(--md-sys-color-on-surface-variant)",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Main Content */}
        <div
          style={{
            flex: 1,
            minHeight: "320px",
            overflow: "auto",
            display: "flex",
            flexDirection: "column",
            background: "var(--md-sys-color-surface-container-lowest)",
          }}
        >
          {loading ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "40px",
                color: "var(--md-sys-color-on-surface-variant)",
                fontSize: "14px",
              }}
            >
              Загрузка медиафайла…
            </div>
          ) : error ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "14px",
                padding: "32px",
                textAlign: "center",
              }}
            >
              <div
                style={{
                  padding: "14px 18px",
                  borderRadius: "var(--md-sys-shape-corner-md)",
                  background: "var(--md-sys-color-error-container)",
                  color: "var(--md-sys-color-on-error-container)",
                  maxWidth: "520px",
                  fontSize: "13.5px",
                }}
              >
                {error}
              </div>
              <div style={{ display: "flex", gap: "10px" }}>
                <button
                  type="button"
                  onClick={() => void loadPreview()}
                  style={{
                    height: "38px",
                    padding: "0 18px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "none",
                    background: "var(--md-sys-color-primary)",
                    color: "var(--md-sys-color-on-primary)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Повторить
                </button>
                <button
                  type="button"
                  onClick={() => onSwitchToHex(entry.path)}
                  style={{
                    height: "38px",
                    padding: "0 18px",
                    borderRadius: "var(--md-sys-shape-corner-full)",
                    border: "1px solid var(--md-sys-color-outline)",
                    background: "transparent",
                    color: "var(--md-sys-color-on-surface)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Открыть в HEX
                </button>
              </div>
            </div>
          ) : preview && mediaKind === "image" ? (
            <div
              style={{
                flex: 1,
                minHeight: "360px",
                overflow: "auto",
                display: "flex",
                alignItems: zoom === "fit" ? "center" : "flex-start",
                justifyContent: zoom === "fit" ? "center" : "safe center",
                padding: "20px",
                backgroundColor: "var(--md-sys-color-surface-container-lowest)",
                backgroundImage:
                  "linear-gradient(45deg, rgba(128,128,128,0.16) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.16) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.16) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.16) 75%)",
                backgroundSize: "20px 20px",
                backgroundPosition: "0 0, 0 10px, 10px -10px, -10px 0px",
              }}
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
                        maxHeight: "62dvh",
                        width: "auto",
                        height: "auto",
                        objectFit: "contain",
                        borderRadius: "var(--md-sys-shape-corner-sm)",
                        boxShadow: "var(--md-sys-elevation-2)",
                      }
                    : naturalSize
                      ? {
                          width: `${Math.max(1, Math.round((naturalSize.width * zoom) / 100))}px`,
                          height: `${Math.max(1, Math.round((naturalSize.height * zoom) / 100))}px`,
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
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "32px 20px",
              }}
            >
              <div
                style={{
                  width: "min(560px, 100%)",
                  padding: "24px",
                  borderRadius: "var(--md-sys-shape-corner-lg)",
                  background: "var(--md-sys-color-surface-container)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                  boxShadow: "var(--md-sys-elevation-1)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "16px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "14px",
                  }}
                >
                  <div
                    style={{
                      width: "52px",
                      height: "52px",
                      borderRadius: "var(--md-sys-shape-corner-md)",
                      background: "var(--md-sys-color-primary-container)",
                      color: "var(--md-sys-color-on-primary-container)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "24px",
                      flexShrink: 0,
                    }}
                    aria-hidden="true"
                  >
                    ♫
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: "15px",
                        fontWeight: 700,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {preview.name || entry.name}
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: "12px",
                        color: "var(--md-sys-color-on-surface-variant)",
                        marginTop: "2px",
                      }}
                    >
                      {effectiveMime} • {formatBytes(preview.size)}
                    </div>
                  </div>
                </div>
                <audio
                  controls
                  src={dataUri}
                  style={{ width: "100%", outline: "none" }}
                >
                  Ваш браузер не поддерживает воспроизведение аудио.
                </audio>
              </div>
            </div>
          ) : preview && mediaKind === "video" ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "20px",
              }}
            >
              <video
                controls
                src={dataUri}
                style={{
                  maxWidth: "100%",
                  maxHeight: "64dvh",
                  borderRadius: "var(--md-sys-shape-corner-md)",
                  background: "#000",
                  boxShadow: "var(--md-sys-elevation-2)",
                }}
              >
                Ваш браузер не поддерживает воспроизведение видео.
              </video>
            </div>
          ) : preview && mediaKind === "font" ? (
            <div
              style={{
                padding: "20px",
                display: "flex",
                flexDirection: "column",
                gap: "16px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  padding: "14px 16px",
                  borderRadius: "var(--md-sys-shape-corner-md)",
                  background: "var(--md-sys-color-surface-container)",
                  border: "1px solid var(--md-sys-color-outline-variant)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <label
                    htmlFor="font-preview-sample"
                    style={{
                      fontSize: "12.5px",
                      fontWeight: 600,
                      color: "var(--md-sys-color-on-surface-variant)",
                    }}
                  >
                    Текст для предпросмотра шрифта (Кириллица / Латиница)
                  </label>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={() => setFontSample(DEFAULT_FONT_SAMPLE)}
                      style={{
                        height: "26px",
                        padding: "0 10px",
                        borderRadius: "var(--md-sys-shape-corner-full)",
                        border: "1px solid var(--md-sys-color-outline-variant)",
                        background: "var(--md-sys-color-surface-container-high)",
                        color: "var(--md-sys-color-on-surface)",
                        fontSize: "11.5px",
                        cursor: "pointer",
                      }}
                    >
                      Панграмма
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setFontSample(
                          "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ абвгдеёжзийклмнопрстуфхцчшщъыьэюя ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz",
                        )
                      }
                      style={{
                        height: "26px",
                        padding: "0 10px",
                        borderRadius: "var(--md-sys-shape-corner-full)",
                        border: "1px solid var(--md-sys-color-outline-variant)",
                        background: "var(--md-sys-color-surface-container-high)",
                        color: "var(--md-sys-color-on-surface)",
                        fontSize: "11.5px",
                        cursor: "pointer",
                      }}
                    >
                      Алфавит
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setFontSample(
                          "0123456789 +-=*/()[]{}<> «Кавычки» № % ₽ $ € @ # &",
                        )
                      }
                      style={{
                        height: "26px",
                        padding: "0 10px",
                        borderRadius: "var(--md-sys-shape-corner-full)",
                        border: "1px solid var(--md-sys-color-outline-variant)",
                        background: "var(--md-sys-color-surface-container-high)",
                        color: "var(--md-sys-color-on-surface)",
                        fontSize: "11.5px",
                        cursor: "pointer",
                      }}
                    >
                      Цифры и знаки
                    </button>
                  </div>
                </div>
                <textarea
                  id="font-preview-sample"
                  value={fontSample}
                  onChange={(e) => setFontSample(e.target.value)}
                  rows={2}
                  style={{
                    width: "100%",
                    resize: "vertical",
                    padding: "10px 12px",
                    borderRadius: "var(--md-sys-shape-corner-sm)",
                    border: "1px solid var(--md-sys-color-outline)",
                    background: "var(--md-sys-color-surface-container-lowest)",
                    color: "var(--md-sys-color-on-surface)",
                    fontSize: "13.5px",
                    outline: "none",
                  }}
                />
              </div>

              {fontStatus === "loading" && (
                <div
                  style={{
                    padding: "20px",
                    textAlign: "center",
                    color: "var(--md-sys-color-on-surface-variant)",
                  }}
                >
                  Загрузка шрифта через FontFace API…
                </div>
              )}

              {fontStatus === "error" && (
                <div
                  style={{
                    padding: "14px 16px",
                    borderRadius: "var(--md-sys-shape-corner-md)",
                    background: "var(--md-sys-color-error-container)",
                    color: "var(--md-sys-color-on-error-container)",
                    fontSize: "13px",
                  }}
                >
                  Ошибка загрузки шрифта: {fontError || "неизвестный формат"}
                </div>
              )}

              {fontStatus === "ready" && fontFamily && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "12px",
                  }}
                >
                  {FONT_PREVIEW_SIZES.map((px) => (
                    <div
                      key={px}
                      style={{
                        padding: "14px 16px",
                        borderRadius: "var(--md-sys-shape-corner-md)",
                        background: "var(--md-sys-color-surface-container)",
                        border: "1px solid var(--md-sys-color-outline-variant)",
                      }}
                    >
                      <div
                        className="mono"
                        style={{
                          fontSize: "11px",
                          fontWeight: 600,
                          color: "var(--md-sys-color-primary)",
                          marginBottom: "6px",
                        }}
                      >
                        {px}px
                      </div>
                      <div
                        style={{
                          fontFamily: `"${fontFamily}", sans-serif`,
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
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "14px",
                padding: "36px 20px",
                textAlign: "center",
              }}
            >
              <div
                style={{
                  fontSize: "15px",
                  fontWeight: 600,
                  color: "var(--md-sys-color-on-surface)",
                }}
              >
                Встроенный предпросмотр для типа «{effectiveMime || "неизвестно"}» недоступен
              </div>
              <p
                style={{
                  margin: 0,
                  maxWidth: "460px",
                  fontSize: "13px",
                  color: "var(--md-sys-color-on-surface-variant)",
                }}
              >
                Вы можете изучить или отредактировать содержимое файла в HEX-редакторе.
              </p>
              <button
                type="button"
                onClick={() => onSwitchToHex(entry.path)}
                style={{
                  height: "40px",
                  padding: "0 20px",
                  borderRadius: "var(--md-sys-shape-corner-full)",
                  border: "none",
                  background: "var(--md-sys-color-primary)",
                  color: "var(--md-sys-color-on-primary)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Открыть в HEX-редакторе
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default MediaViewerModal;
