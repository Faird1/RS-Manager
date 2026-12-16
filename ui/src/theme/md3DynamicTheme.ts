import {
  Blend,
  Hct,
  TonalPalette,
  argbFromHex,
  hexFromArgb,
  themeFromSourceColor,
} from "@material/material-color-utilities";

export type Md3Mode = "dark" | "light";

export type Md3SeedId =
  | "ocean"
  | "emerald"
  | "indigo"
  | "amber"
  | "crimson"
  | "violet";

export interface Md3SeedDefinition {
  id: Md3SeedId;
  hex: string;
  label: string;
}

/**
 * Curated Material Design 3 seed palette.
 * Default is "ocean" (#1A73E8) — crisp Android / MT Manager blue.
 */
export const MD3_SEEDS: Record<Md3SeedId, Md3SeedDefinition> = {
  ocean: {
    id: "ocean",
    hex: "#1A73E8",
    label: "Океан",
  },
  emerald: {
    id: "emerald",
    hex: "#0F8A5F",
    label: "Изумруд",
  },
  indigo: {
    id: "indigo",
    hex: "#3F51B5",
    label: "Индиго",
  },
  amber: {
    id: "amber",
    hex: "#B86E00",
    label: "Янтарь",
  },
  crimson: {
    id: "crimson",
    hex: "#C62828",
    label: "Рубин",
  },
  violet: {
    id: "violet",
    hex: "#6750A4",
    label: "Фиолет",
  },
};

export const MD3_SEED_LIST: readonly Md3SeedDefinition[] = [
  MD3_SEEDS.ocean,
  MD3_SEEDS.emerald,
  MD3_SEEDS.indigo,
  MD3_SEEDS.amber,
  MD3_SEEDS.crimson,
  MD3_SEEDS.violet,
];

export const DEFAULT_MD3_SEED: Md3SeedId = "ocean";

export type Md3TokenMap = Record<string, string>;

const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * Resolves either a named seed id (e.g. "ocean") or a raw hex string (e.g. "#1A73E8")
 * into a canonical "#RRGGBB" hex color, falling back to the default "ocean" seed.
 */
export function resolveSeedHex(seed: string): {
  seedId: Md3SeedId | null;
  hex: string;
} {
  const trimmed = seed.trim();
  const lower = trimmed.toLowerCase();
  if (lower in MD3_SEEDS) {
    const def = MD3_SEEDS[lower as Md3SeedId];
    return { seedId: def.id, hex: def.hex };
  }
  const match = HEX_COLOR_RE.exec(trimmed);
  if (match) {
    const raw = match[1];
    const rgb = raw.length === 8 ? raw.slice(2) : raw;
    return { seedId: null, hex: `#${rgb.toUpperCase()}` };
  }
  return { seedId: DEFAULT_MD3_SEED, hex: MD3_SEEDS[DEFAULT_MD3_SEED].hex };
}

/**
 * Produces a contrast-calibrated semantic accent color using HCT + subtle
 * Material You hue harmonization toward the active theme seed.
 */
function computeSemanticColor(
  baseHex: string,
  sourceArgb: number,
  isDark: boolean,
  darkTone: number,
  lightTone: number,
  maxChroma?: number,
): string {
  const harmonized = Blend.harmonize(argbFromHex(baseHex), sourceArgb);
  const hct = Hct.fromInt(harmonized);
  const chroma = maxChroma !== undefined ? Math.min(hct.chroma, maxChroma) : hct.chroma;
  const palette = TonalPalette.fromHueAndChroma(hct.hue, chroma);
  return hexFromArgb(palette.tone(isDark ? darkTone : lightTone));
}

/**
 * Computes the complete Material Design 3 CSS custom property map for a given
 * mode ("dark" | "light") and seed (named seed id or arbitrary hex color),
 * including the official MD3 Surface Container tonal ladder (N-4..N-22 dark,
 * N-90..N-100 light) and harmonized file-type semantic tokens.
 */
export function computeMd3Tokens(mode: Md3Mode, seed: string): Md3TokenMap {
  const isDark = mode === "dark";
  const { hex } = resolveSeedHex(seed);
  const sourceArgb = argbFromHex(hex);
  const theme = themeFromSourceColor(sourceArgb);

  const scheme = isDark ? theme.schemes.dark : theme.schemes.light;
  const neutral = theme.palettes.neutral;

  // Official Material Design 3 Surface Container Tonal Ladder
  const surface = isDark ? neutral.tone(6) : neutral.tone(98);
  const surfaceDim = isDark ? neutral.tone(6) : neutral.tone(87);
  const surfaceBright = isDark ? neutral.tone(24) : neutral.tone(98);
  const surfaceContainerLowest = isDark ? neutral.tone(4) : neutral.tone(100);
  const surfaceContainerLow = isDark ? neutral.tone(10) : neutral.tone(96);
  const surfaceContainer = isDark ? neutral.tone(12) : neutral.tone(94);
  const surfaceContainerHigh = isDark ? neutral.tone(17) : neutral.tone(92);
  const surfaceContainerHighest = isDark ? neutral.tone(22) : neutral.tone(90);

  return {
    // Primary
    "--md-sys-color-primary": hexFromArgb(scheme.primary),
    "--md-sys-color-on-primary": hexFromArgb(scheme.onPrimary),
    "--md-sys-color-primary-container": hexFromArgb(scheme.primaryContainer),
    "--md-sys-color-on-primary-container": hexFromArgb(scheme.onPrimaryContainer),

    // Secondary
    "--md-sys-color-secondary": hexFromArgb(scheme.secondary),
    "--md-sys-color-on-secondary": hexFromArgb(scheme.onSecondary),
    "--md-sys-color-secondary-container": hexFromArgb(scheme.secondaryContainer),
    "--md-sys-color-on-secondary-container": hexFromArgb(scheme.onSecondaryContainer),

    // Tertiary
    "--md-sys-color-tertiary": hexFromArgb(scheme.tertiary),
    "--md-sys-color-on-tertiary": hexFromArgb(scheme.onTertiary),
    "--md-sys-color-tertiary-container": hexFromArgb(scheme.tertiaryContainer),
    "--md-sys-color-on-tertiary-container": hexFromArgb(scheme.onTertiaryContainer),

    // Error
    "--md-sys-color-error": hexFromArgb(scheme.error),
    "--md-sys-color-on-error": hexFromArgb(scheme.onError),
    "--md-sys-color-error-container": hexFromArgb(scheme.errorContainer),
    "--md-sys-color-on-error-container": hexFromArgb(scheme.onErrorContainer),

    // Background & Surfaces (MD3 Tonal Surface Ladder)
    "--md-sys-color-background": hexFromArgb(surface),
    "--md-sys-color-on-background": hexFromArgb(scheme.onSurface),
    "--md-sys-color-surface": hexFromArgb(surface),
    "--md-sys-color-on-surface": hexFromArgb(scheme.onSurface),
    "--md-sys-color-surface-variant": hexFromArgb(scheme.surfaceVariant),
    "--md-sys-color-on-surface-variant": hexFromArgb(scheme.onSurfaceVariant),
    "--md-sys-color-surface-dim": hexFromArgb(surfaceDim),
    "--md-sys-color-surface-bright": hexFromArgb(surfaceBright),
    "--md-sys-color-surface-container-lowest": hexFromArgb(surfaceContainerLowest),
    "--md-sys-color-surface-container-low": hexFromArgb(surfaceContainerLow),
    "--md-sys-color-surface-container": hexFromArgb(surfaceContainer),
    "--md-sys-color-surface-container-high": hexFromArgb(surfaceContainerHigh),
    "--md-sys-color-surface-container-highest": hexFromArgb(surfaceContainerHighest),

    // Outlines, Inverse & Scrim
    "--md-sys-color-outline": hexFromArgb(scheme.outline),
    "--md-sys-color-outline-variant": hexFromArgb(scheme.outlineVariant),
    "--md-sys-color-inverse-surface": hexFromArgb(scheme.inverseSurface),
    "--md-sys-color-inverse-on-surface": hexFromArgb(scheme.inverseOnSurface),
    "--md-sys-color-inverse-primary": hexFromArgb(scheme.inversePrimary),
    "--md-sys-color-scrim": hexFromArgb(scheme.scrim),
    "--md-sys-color-shadow": hexFromArgb(scheme.shadow),

    // File-type semantic accents (HCT contrast-calibrated & seed-harmonized)
    "--rs-folder": computeSemanticColor("#FFC107", sourceArgb, isDark, 82, 50, 72),
    "--rs-apk": computeSemanticColor("#22C55E", sourceArgb, isDark, 78, 44, 62),
    "--rs-archive": computeSemanticColor("#F97316", sourceArgb, isDark, 76, 48, 64),
    "--rs-code": computeSemanticColor("#38BDF8", sourceArgb, isDark, 78, 46, 56),
    "--rs-media": computeSemanticColor("#EC4899", sourceArgb, isDark, 76, 48, 58),
    "--rs-binary": computeSemanticColor("#94A3B8", sourceArgb, isDark, 72, 46, 18),
  };
}

/**
 * Computes and applies all Material Design 3 CSS variables to document.documentElement
 * (or a custom target element) and synchronizes color-scheme + data-theme/data-seed.
 */
export function applyMd3Theme(
  mode: Md3Mode,
  seed: string = DEFAULT_MD3_SEED,
  target?: HTMLElement,
): Md3TokenMap {
  const tokens = computeMd3Tokens(mode, seed);
  const el =
    target ?? (typeof document !== "undefined" ? document.documentElement : null);

  if (el) {
    for (const [cssVar, value] of Object.entries(tokens)) {
      el.style.setProperty(cssVar, value);
    }
    el.style.colorScheme = mode;
    el.setAttribute("data-theme", mode);
    const { seedId } = resolveSeedHex(seed);
    if (seedId) {
      el.setAttribute("data-seed", seedId);
    }
  }

  return tokens;
}
