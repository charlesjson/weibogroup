import { computed, ref, watch } from 'vue';
import { useTheme, type ResolvedTheme } from './useTheme';

export type BubblePresetId = 'default' | 'wechat' | 'telegram' | 'warm' | 'minimal' | 'glass';
export type BubbleTailStyle = 'corner' | 'round' | 'sharp';
export type BubbleBorderStyle = 'subtle' | 'none' | 'strong';
export type BubbleShadowStyle = 'none' | 'soft' | 'elevated';
export type BubbleAlignment = 'split' | 'left';
export type BubbleDensity = 'compact' | 'comfortable' | 'spacious';

export interface BubbleThemeColors {
  inBg: string;
  outBg: string;
}

export interface BubbleStyleConfig {
  preset: BubblePresetId;
  tail: BubbleTailStyle;
  radius: number;
  borderStyle: BubbleBorderStyle;
  shadow: BubbleShadowStyle;
  alignment: BubbleAlignment;
  density: BubbleDensity;
  fontSize: number;
  maxWidth: number;
  useCustomColors: boolean;
  customColors: {
    light: BubbleThemeColors;
    dark: BubbleThemeColors;
  };
}

export interface BubblePresetThemeTokens {
  inBg: string;
  inBorderSubtle: string;
  inBorderStrong: string;
  inText: string;
  inLink: string;
  outBg: string;
  outBorderSubtle: string;
  outBorderStrong: string;
  outText: string;
  outLink: string;
  swatchIn: string;
  swatchOut: string;
}

export interface BubblePresetDefinition {
  id: BubblePresetId;
  defaults: {
    tail: BubbleTailStyle;
    radius: number;
    borderStyle: BubbleBorderStyle;
    shadow: BubbleShadowStyle;
  };
  light: BubblePresetThemeTokens;
  dark: BubblePresetThemeTokens;
}

const STORAGE_KEY = 'wg-bubble-style' satisfies string;

const DARK_INK = '#111827' satisfies string;
const LIGHT_INK = '#f8fafc' satisfies string;
const LIGHT_BG_LINK = '#1d4ed8' satisfies string;
const DARK_BG_LINK = '#93c5fd' satisfies string;

export const BUBBLE_RADIUS_MIN = 4 satisfies number;
export const BUBBLE_RADIUS_MAX = 22 satisfies number;
export const BUBBLE_FONT_SIZE_MIN = 12 satisfies number;
export const BUBBLE_FONT_SIZE_MAX = 17 satisfies number;
export const BUBBLE_MAX_WIDTH_MIN = 56 satisfies number;
export const BUBBLE_MAX_WIDTH_MAX = 92 satisfies number;

export const DEFAULT_BUBBLE_STYLE: BubbleStyleConfig = {
  preset: 'default',
  tail: 'corner',
  radius: 14,
  borderStyle: 'subtle',
  shadow: 'soft',
  alignment: 'split',
  density: 'comfortable',
  fontSize: 13.5,
  maxWidth: 82,
  useCustomColors: false,
  customColors: {
    light: { inBg: '#f3f5f9', outBg: '#eef2ff' },
    dark: { inBg: '#1e2432', outBg: '#263152' },
  },
};

export const BUBBLE_PRESETS: readonly BubblePresetDefinition[] = [
  {
    id: 'default',
    defaults: { tail: 'corner', radius: 14, borderStyle: 'subtle', shadow: 'soft' },
    light: {
      inBg: '#f3f5f9',
      inBorderSubtle: 'rgb(15 23 42 / 8%)',
      inBorderStrong: 'rgb(15 23 42 / 22%)',
      inText: '#111827',
      inLink: 'var(--color-accent)',
      outBg: '#eef2ff',
      outBorderSubtle: 'rgb(79 70 229 / 18%)',
      outBorderStrong: 'rgb(79 70 229 / 42%)',
      outText: '#111827',
      outLink: 'var(--color-accent)',
      swatchIn: '#f3f5f9',
      swatchOut: '#eef2ff',
    },
    dark: {
      inBg: '#1e2432',
      inBorderSubtle: 'rgb(255 255 255 / 9%)',
      inBorderStrong: 'rgb(255 255 255 / 24%)',
      inText: '#eef2f7',
      inLink: 'var(--color-accent-h)',
      outBg: '#263152',
      outBorderSubtle: 'rgb(129 140 248 / 28%)',
      outBorderStrong: 'rgb(129 140 248 / 55%)',
      outText: '#eef2f7',
      outLink: '#a5b4fc',
      swatchIn: '#1e2432',
      swatchOut: '#263152',
    },
  },
  {
    id: 'wechat',
    defaults: { tail: 'corner', radius: 8, borderStyle: 'subtle', shadow: 'soft' },
    light: {
      inBg: '#ffffff',
      inBorderSubtle: 'rgb(15 23 42 / 9%)',
      inBorderStrong: 'rgb(15 23 42 / 22%)',
      inText: '#111827',
      inLink: '#1d4ed8',
      outBg: '#95ec69',
      outBorderSubtle: 'rgb(22 101 52 / 14%)',
      outBorderStrong: 'rgb(22 101 52 / 34%)',
      outText: '#0b2e13',
      outLink: '#0f4c81',
      swatchIn: '#ffffff',
      swatchOut: '#95ec69',
    },
    dark: {
      inBg: '#242934',
      inBorderSubtle: 'rgb(255 255 255 / 8%)',
      inBorderStrong: 'rgb(255 255 255 / 22%)',
      inText: '#eef2f7',
      inLink: '#93c5fd',
      outBg: '#2b7a3d',
      outBorderSubtle: 'rgb(134 239 172 / 22%)',
      outBorderStrong: 'rgb(134 239 172 / 46%)',
      outText: '#f0fdf4',
      outLink: '#d9f99d',
      swatchIn: '#242934',
      swatchOut: '#2b7a3d',
    },
  },
  {
    id: 'telegram',
    defaults: { tail: 'corner', radius: 16, borderStyle: 'subtle', shadow: 'soft' },
    light: {
      inBg: '#ffffff',
      inBorderSubtle: 'rgb(15 23 42 / 8%)',
      inBorderStrong: 'rgb(15 23 42 / 20%)',
      inText: '#0f172a',
      inLink: '#1d4ed8',
      outBg: '#dbeafe',
      outBorderSubtle: 'rgb(37 99 235 / 18%)',
      outBorderStrong: 'rgb(37 99 235 / 40%)',
      outText: '#0f172a',
      outLink: '#1d4ed8',
      swatchIn: '#ffffff',
      swatchOut: '#dbeafe',
    },
    dark: {
      inBg: '#1d2733',
      inBorderSubtle: 'rgb(255 255 255 / 8%)',
      inBorderStrong: 'rgb(255 255 255 / 22%)',
      inText: '#eef2f7',
      inLink: '#93c5fd',
      outBg: '#1d4d7a',
      outBorderSubtle: 'rgb(96 165 250 / 28%)',
      outBorderStrong: 'rgb(96 165 250 / 52%)',
      outText: '#eff6ff',
      outLink: '#bae6fd',
      swatchIn: '#1d2733',
      swatchOut: '#1d4d7a',
    },
  },
  {
    id: 'warm',
    defaults: { tail: 'corner', radius: 14, borderStyle: 'subtle', shadow: 'soft' },
    light: {
      inBg: '#faf6ee',
      inBorderSubtle: 'rgb(120 82 40 / 13%)',
      inBorderStrong: 'rgb(120 82 40 / 30%)',
      inText: '#2c2218',
      inLink: '#9a3412',
      outBg: '#f6e2c8',
      outBorderSubtle: 'rgb(180 83 9 / 18%)',
      outBorderStrong: 'rgb(180 83 9 / 38%)',
      outText: '#3b1f0b',
      outLink: '#9a3412',
      swatchIn: '#faf6ee',
      swatchOut: '#f6e2c8',
    },
    dark: {
      inBg: '#27211b',
      inBorderSubtle: 'rgb(245 215 175 / 11%)',
      inBorderStrong: 'rgb(245 215 175 / 28%)',
      inText: '#f4ece1',
      inLink: '#fdba74',
      outBg: '#4c3221',
      outBorderSubtle: 'rgb(251 191 36 / 22%)',
      outBorderStrong: 'rgb(251 191 36 / 44%)',
      outText: '#fef3e2',
      outLink: '#fde68a',
      swatchIn: '#27211b',
      swatchOut: '#4c3221',
    },
  },
  {
    id: 'minimal',
    defaults: { tail: 'round', radius: 10, borderStyle: 'none', shadow: 'none' },
    light: {
      inBg: 'rgb(15 23 42 / 3.5%)',
      inBorderSubtle: 'rgb(15 23 42 / 7%)',
      inBorderStrong: 'rgb(15 23 42 / 18%)',
      inText: '#111827',
      inLink: 'var(--color-accent)',
      outBg: 'rgb(79 70 229 / 8%)',
      outBorderSubtle: 'rgb(79 70 229 / 14%)',
      outBorderStrong: 'rgb(79 70 229 / 32%)',
      outText: '#111827',
      outLink: 'var(--color-accent)',
      swatchIn: '#f4f5f7',
      swatchOut: '#eceefe',
    },
    dark: {
      inBg: 'rgb(255 255 255 / 4.5%)',
      inBorderSubtle: 'rgb(255 255 255 / 9%)',
      inBorderStrong: 'rgb(255 255 255 / 22%)',
      inText: '#eef2f7',
      inLink: '#a5b4fc',
      outBg: 'rgb(99 102 241 / 16%)',
      outBorderSubtle: 'rgb(129 140 248 / 24%)',
      outBorderStrong: 'rgb(129 140 248 / 46%)',
      outText: '#eef2f7',
      outLink: '#c7d2fe',
      swatchIn: '#222630',
      swatchOut: '#272b47',
    },
  },
  {
    id: 'glass',
    defaults: { tail: 'round', radius: 16, borderStyle: 'subtle', shadow: 'elevated' },
    light: {
      inBg: 'linear-gradient(135deg, rgb(255 255 255 / 94%), rgb(241 245 249 / 76%))',
      inBorderSubtle: 'rgb(148 163 184 / 30%)',
      inBorderStrong: 'rgb(100 116 139 / 46%)',
      inText: '#0f172a',
      inLink: '#2563eb',
      outBg: 'linear-gradient(135deg, rgb(238 242 255 / 94%), rgb(219 234 254 / 78%))',
      outBorderSubtle: 'rgb(99 102 241 / 28%)',
      outBorderStrong: 'rgb(79 70 229 / 48%)',
      outText: '#1e1b4b',
      outLink: '#4338ca',
      swatchIn: 'linear-gradient(135deg, #ffffff, #e2e8f0)',
      swatchOut: 'linear-gradient(135deg, #e0e7ff, #bfdbfe)',
    },
    dark: {
      inBg: 'linear-gradient(135deg, rgb(36 44 62 / 86%), rgb(24 30 44 / 72%))',
      inBorderSubtle: 'rgb(255 255 255 / 14%)',
      inBorderStrong: 'rgb(255 255 255 / 30%)',
      inText: '#f1f5f9',
      inLink: '#93c5fd',
      outBg: 'linear-gradient(135deg, rgb(58 72 118 / 88%), rgb(37 49 86 / 74%))',
      outBorderSubtle: 'rgb(165 180 252 / 32%)',
      outBorderStrong: 'rgb(165 180 252 / 56%)',
      outText: '#eef2ff',
      outLink: '#c7d2fe',
      swatchIn: 'linear-gradient(135deg, #2a3347, #1a2130)',
      swatchOut: 'linear-gradient(135deg, #3c4b7a, #243054)',
    },
  },
];

export const CUSTOM_COLOR_SWATCHES: Record<
  ResolvedTheme,
  { incoming: readonly string[]; outgoing: readonly string[] }
> = {
  light: {
    incoming: ['#ffffff', '#f3f5f9', '#faf6ee', '#f0fdf4', '#fdf2f8', '#f1f5f9'],
    outgoing: ['#eef2ff', '#95ec69', '#dbeafe', '#fef3c7', '#fce7f3', '#4f46e5'],
  },
  dark: {
    incoming: ['#1e2432', '#242934', '#27211b', '#1b2b27', '#2b2030', '#181d27'],
    outgoing: ['#263152', '#2b7a3d', '#1d4d7a', '#5b3921', '#5b2847', '#4338ca'],
  },
};

const PRESET_IDS = new Set<BubblePresetId>(BUBBLE_PRESETS.map((p) => p.id));
const TAIL_STYLES = new Set<BubbleTailStyle>(['corner', 'round', 'sharp']);
const BORDER_STYLES = new Set<BubbleBorderStyle>(['subtle', 'none', 'strong']);
const SHADOW_STYLES = new Set<BubbleShadowStyle>(['none', 'soft', 'elevated']);
const ALIGNMENTS = new Set<BubbleAlignment>(['split', 'left']);
const DENSITIES = new Set<BubbleDensity>(['compact', 'comfortable', 'spacious']);

export function sanitizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed: string = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) {
    return `#${trimmed.toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(trimmed)) {
    const expanded: string = trimmed
      .split('')
      .map((ch) => ch + ch)
      .join('');
    return `#${expanded.toLowerCase()}`;
  }
  return fallback;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean: string = sanitizeHexColor(hex, '#ffffff').slice(1);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function srgbChannelToLinear(channel255: number): number {
  const srgb: number = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return 0.2126 * srgbChannelToLinear(r) + 0.7152 * srgbChannelToLinear(g) + 0.0722 * srgbChannelToLinear(b);
}

function contrastRatio(lumA: number, lumB: number): number {
  const lighter: number = Math.max(lumA, lumB);
  const darker: number = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

const DARK_INK_LUM: number = relativeLuminance(DARK_INK);
const LIGHT_INK_LUM: number = relativeLuminance(LIGHT_INK);
const LIGHT_BG_LINK_LUM: number = relativeLuminance(LIGHT_BG_LINK);
const DARK_BG_LINK_LUM: number = relativeLuminance(DARK_BG_LINK);

/**
 * WCAG relative-luminance contrast helper.
 * Guarantees crisp, readable foreground text on any arbitrary hex bubble background.
 */
export function computeReadableTextColor(hex: string): string {
  const lum: number = relativeLuminance(hex);
  const darkContrast: number = contrastRatio(lum, DARK_INK_LUM);
  const lightContrast: number = contrastRatio(lum, LIGHT_INK_LUM);
  return darkContrast >= lightContrast ? DARK_INK : LIGHT_INK;
}

export function computeReadableLinkColor(hex: string): string {
  const lum: number = relativeLuminance(hex);
  const textColor: string = computeReadableTextColor(hex);
  if (textColor === DARK_INK) {
    return contrastRatio(lum, LIGHT_BG_LINK_LUM) >= 4.5 ? LIGHT_BG_LINK : DARK_INK;
  }
  return contrastRatio(lum, DARK_BG_LINK_LUM) >= 4.5 ? DARK_BG_LINK : LIGHT_INK;
}

export function computeCustomBorderColor(hex: string, borderStyle: BubbleBorderStyle): string {
  if (borderStyle === 'none') return 'transparent';
  const lum: number = relativeLuminance(hex);
  if (lum > 0.35) {
    return borderStyle === 'strong' ? 'rgb(15 23 42 / 26%)' : 'rgb(15 23 42 / 11%)';
  }
  return borderStyle === 'strong' ? 'rgb(255 255 255 / 30%)' : 'rgb(255 255 255 / 14%)';
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function cloneDefaultConfig(): BubbleStyleConfig {
  return {
    ...DEFAULT_BUBBLE_STYLE,
    customColors: {
      light: { ...DEFAULT_BUBBLE_STYLE.customColors.light },
      dark: { ...DEFAULT_BUBBLE_STYLE.customColors.dark },
    },
  };
}

function normalizeConfig(raw: unknown): BubbleStyleConfig {
  const base: BubbleStyleConfig = cloneDefaultConfig();
  if (!raw || typeof raw !== 'object') return base;
  const src = raw as Record<string, unknown>;

  if (typeof src.preset === 'string' && PRESET_IDS.has(src.preset as BubblePresetId)) {
    base.preset = src.preset as BubblePresetId;
  }
  if (typeof src.tail === 'string' && TAIL_STYLES.has(src.tail as BubbleTailStyle)) {
    base.tail = src.tail as BubbleTailStyle;
  }
  if (typeof src.radius === 'number' && Number.isFinite(src.radius)) {
    base.radius = Math.round(clamp(src.radius, BUBBLE_RADIUS_MIN, BUBBLE_RADIUS_MAX));
  }
  if (typeof src.borderStyle === 'string' && BORDER_STYLES.has(src.borderStyle as BubbleBorderStyle)) {
    base.borderStyle = src.borderStyle as BubbleBorderStyle;
  }
  if (typeof src.shadow === 'string' && SHADOW_STYLES.has(src.shadow as BubbleShadowStyle)) {
    base.shadow = src.shadow as BubbleShadowStyle;
  }
  if (typeof src.alignment === 'string' && ALIGNMENTS.has(src.alignment as BubbleAlignment)) {
    base.alignment = src.alignment as BubbleAlignment;
  }
  if (typeof src.density === 'string' && DENSITIES.has(src.density as BubbleDensity)) {
    base.density = src.density as BubbleDensity;
  }
  if (typeof src.fontSize === 'number' && Number.isFinite(src.fontSize)) {
    base.fontSize = Math.round(clamp(src.fontSize, BUBBLE_FONT_SIZE_MIN, BUBBLE_FONT_SIZE_MAX) * 2) / 2;
  }
  if (typeof src.maxWidth === 'number' && Number.isFinite(src.maxWidth)) {
    base.maxWidth = Math.round(clamp(src.maxWidth, BUBBLE_MAX_WIDTH_MIN, BUBBLE_MAX_WIDTH_MAX));
  }
  if (typeof src.useCustomColors === 'boolean') {
    base.useCustomColors = src.useCustomColors;
  }
  if (src.customColors && typeof src.customColors === 'object') {
    const cc = src.customColors as Record<string, unknown>;
    if (cc.light && typeof cc.light === 'object') {
      const light = cc.light as Record<string, unknown>;
      base.customColors.light.inBg = sanitizeHexColor(light.inBg, base.customColors.light.inBg);
      base.customColors.light.outBg = sanitizeHexColor(light.outBg, base.customColors.light.outBg);
    }
    if (cc.dark && typeof cc.dark === 'object') {
      const dark = cc.dark as Record<string, unknown>;
      base.customColors.dark.inBg = sanitizeHexColor(dark.inBg, base.customColors.dark.inBg);
      base.customColors.dark.outBg = sanitizeHexColor(dark.outBg, base.customColors.dark.outBg);
    }
  }
  return base;
}

function readStoredConfig(): BubbleStyleConfig {
  if (typeof window === 'undefined') return cloneDefaultConfig();
  try {
    const raw: string | null = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return cloneDefaultConfig();
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return cloneDefaultConfig();
  }
}

function persistConfig(cfg: BubbleStyleConfig): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* localStorage disabled */
  }
}

function getPresetDefinition(id: BubblePresetId): BubblePresetDefinition {
  return BUBBLE_PRESETS.find((p) => p.id === id) ?? BUBBLE_PRESETS[0];
}

function resolveShadowToken(shadow: BubbleShadowStyle, theme: ResolvedTheme): string {
  if (shadow === 'none') return 'none';
  if (shadow === 'elevated') {
    return theme === 'dark'
      ? '0 6px 18px -2px rgb(0 0 0 / 42%), 0 2px 6px -1px rgb(0 0 0 / 28%)'
      : '0 4px 14px -2px rgb(15 23 42 / 10%), 0 2px 5px -1px rgb(15 23 42 / 6%)';
  }
  return theme === 'dark' ? '0 1px 2px rgb(0 0 0 / 24%)' : '0 1px 2px rgb(15 23 42 / 4%)';
}

function resolveDensityTokens(density: BubbleDensity): { padY: string; padX: string; lineHeight: string } {
  if (density === 'compact') {
    return { padY: '5px', padX: '10px', lineHeight: '1.5' };
  }
  if (density === 'spacious') {
    return { padY: '11px', padX: '16px', lineHeight: '1.78' };
  }
  return { padY: '8px', padX: '13px', lineHeight: '1.68' };
}

function resolveCornerTokens(
  tail: BubbleTailStyle,
  radius: number,
): { radiusPx: string; cornerPx: string; groupedCornerPx: string } {
  const r: number = Math.round(clamp(radius, BUBBLE_RADIUS_MIN, BUBBLE_RADIUS_MAX));
  if (tail === 'round') {
    return { radiusPx: `${r}px`, cornerPx: `${r}px`, groupedCornerPx: `${r}px` };
  }
  if (tail === 'sharp') {
    return {
      radiusPx: `${r}px`,
      cornerPx: '2px',
      groupedCornerPx: `${Math.min(4, r)}px`,
    };
  }
  return {
    radiusPx: `${r}px`,
    cornerPx: `${Math.min(4, r)}px`,
    groupedCornerPx: `${Math.min(8, Math.max(4, Math.round(r * 0.57)))}px`,
  };
}

const config = ref<BubbleStyleConfig>(readStoredConfig());
let initialized = false;

function applyBubbleStyleToDocument(cfg: BubbleStyleConfig, theme: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const root: HTMLElement = document.documentElement;
  const style: CSSStyleDeclaration = root.style;

  let inBg: string;
  let inBorder: string;
  let inText: string;
  let inLink: string;
  let outBg: string;
  let outBorder: string;
  let outText: string;
  let outLink: string;

  if (cfg.useCustomColors) {
    const modeColors: BubbleThemeColors = cfg.customColors[theme];
    const safeIn: string = sanitizeHexColor(modeColors.inBg, DEFAULT_BUBBLE_STYLE.customColors[theme].inBg);
    const safeOut: string = sanitizeHexColor(modeColors.outBg, DEFAULT_BUBBLE_STYLE.customColors[theme].outBg);
    inBg = safeIn;
    outBg = safeOut;
    inText = computeReadableTextColor(safeIn);
    outText = computeReadableTextColor(safeOut);
    inLink = computeReadableLinkColor(safeIn);
    outLink = computeReadableLinkColor(safeOut);
    inBorder = computeCustomBorderColor(safeIn, cfg.borderStyle);
    outBorder = computeCustomBorderColor(safeOut, cfg.borderStyle);
  } else {
    const preset: BubblePresetDefinition = getPresetDefinition(cfg.preset);
    const tokens: BubblePresetThemeTokens = preset[theme];
    inBg = tokens.inBg;
    outBg = tokens.outBg;
    inText = tokens.inText;
    outText = tokens.outText;
    inLink = tokens.inLink;
    outLink = tokens.outLink;
    if (cfg.borderStyle === 'none') {
      inBorder = 'transparent';
      outBorder = 'transparent';
    } else if (cfg.borderStyle === 'strong') {
      inBorder = tokens.inBorderStrong;
      outBorder = tokens.outBorderStrong;
    } else {
      inBorder = tokens.inBorderSubtle;
      outBorder = tokens.outBorderSubtle;
    }
  }

  const corners = resolveCornerTokens(cfg.tail, cfg.radius);
  const density = resolveDensityTokens(cfg.density);
  const shadowValue: string = resolveShadowToken(cfg.shadow, theme);

  style.setProperty('--bubble-in-bg', inBg);
  style.setProperty('--bubble-in-border', inBorder);
  style.setProperty('--bubble-in-text', inText);
  style.setProperty('--bubble-in-link', inLink);
  style.setProperty('--bubble-out-bg', outBg);
  style.setProperty('--bubble-out-border', outBorder);
  style.setProperty('--bubble-out-text', outText);
  style.setProperty('--bubble-out-link', outLink);
  style.setProperty('--bubble-shadow', shadowValue);
  style.setProperty('--bubble-radius', corners.radiusPx);
  style.setProperty('--bubble-corner-radius', corners.cornerPx);
  style.setProperty('--bubble-grouped-corner-radius', corners.groupedCornerPx);
  style.setProperty('--bubble-pad-y', density.padY);
  style.setProperty('--bubble-pad-x', density.padX);
  style.setProperty('--bubble-font-size', `${cfg.fontSize}px`);
  style.setProperty('--bubble-line-height', density.lineHeight);
  style.setProperty('--bubble-max-w-pct', `${cfg.maxWidth}%`);

  root.dataset.bubblePreset = cfg.preset;
  root.dataset.bubbleAlign = cfg.alignment;
  root.dataset.bubbleBorder = cfg.borderStyle;
  root.dataset.bubbleTail = cfg.tail;
}

export function initBubbleStyle(): void {
  const { resolvedTheme } = useTheme();
  if (!initialized) {
    initialized = true;
    watch(
      resolvedTheme,
      (nextTheme) => {
        applyBubbleStyleToDocument(config.value, nextTheme);
      },
      { flush: 'sync' },
    );
  }
  applyBubbleStyleToDocument(config.value, resolvedTheme.value);
}

const isCustomized = computed<boolean>(() => {
  const c: BubbleStyleConfig = config.value;
  return (
    c.preset !== DEFAULT_BUBBLE_STYLE.preset ||
    c.tail !== DEFAULT_BUBBLE_STYLE.tail ||
    c.radius !== DEFAULT_BUBBLE_STYLE.radius ||
    c.borderStyle !== DEFAULT_BUBBLE_STYLE.borderStyle ||
    c.shadow !== DEFAULT_BUBBLE_STYLE.shadow ||
    c.alignment !== DEFAULT_BUBBLE_STYLE.alignment ||
    c.density !== DEFAULT_BUBBLE_STYLE.density ||
    c.fontSize !== DEFAULT_BUBBLE_STYLE.fontSize ||
    c.maxWidth !== DEFAULT_BUBBLE_STYLE.maxWidth ||
    c.useCustomColors !== DEFAULT_BUBBLE_STYLE.useCustomColors
  );
});

export function resetBubbleStyle(): void {
  const { resolvedTheme } = useTheme();
  config.value = cloneDefaultConfig();
  persistConfig(config.value);
  applyBubbleStyleToDocument(config.value, resolvedTheme.value);
}

export function useBubbleStyle() {
  initBubbleStyle();
  const { resolvedTheme } = useTheme();

  function commit(next: BubbleStyleConfig): void {
    const normalized: BubbleStyleConfig = normalizeConfig(next);
    config.value = normalized;
    persistConfig(normalized);
    applyBubbleStyleToDocument(normalized, resolvedTheme.value);
  }

  function applyPreset(presetId: BubblePresetId): void {
    const def: BubblePresetDefinition = getPresetDefinition(presetId);
    commit({
      ...config.value,
      preset: def.id,
      useCustomColors: false,
      tail: def.defaults.tail,
      radius: def.defaults.radius,
      borderStyle: def.defaults.borderStyle,
      shadow: def.defaults.shadow,
    });
  }

  function setTail(tail: BubbleTailStyle): void {
    const prevTail: BubbleTailStyle = config.value.tail;
    let nextRadius: number = config.value.radius;
    if (tail === 'sharp' && nextRadius > 8) {
      nextRadius = 6;
    } else if (tail !== 'sharp' && prevTail === 'sharp' && nextRadius === 6) {
      nextRadius = DEFAULT_BUBBLE_STYLE.radius;
    }
    commit({ ...config.value, tail, radius: nextRadius });
  }

  function setRadius(radius: number): void {
    commit({ ...config.value, radius });
  }

  function setBorderStyle(borderStyle: BubbleBorderStyle): void {
    commit({ ...config.value, borderStyle });
  }

  function setShadow(shadow: BubbleShadowStyle): void {
    commit({ ...config.value, shadow });
  }

  function setAlignment(alignment: BubbleAlignment): void {
    commit({ ...config.value, alignment });
  }

  function setDensity(density: BubbleDensity): void {
    commit({ ...config.value, density });
  }

  function setFontSize(fontSize: number): void {
    commit({ ...config.value, fontSize });
  }

  function setMaxWidth(maxWidth: number): void {
    commit({ ...config.value, maxWidth });
  }

  function setUseCustomColors(enabled: boolean): void {
    commit({ ...config.value, useCustomColors: enabled });
  }

  function setCustomColor(side: 'inBg' | 'outBg', hex: string, mode?: ResolvedTheme): void {
    const targetMode: ResolvedTheme = mode ?? resolvedTheme.value;
    const fallback: string = config.value.customColors[targetMode][side];
    const safeHex: string = sanitizeHexColor(hex, fallback);
    commit({
      ...config.value,
      useCustomColors: true,
      customColors: {
        light: { ...config.value.customColors.light },
        dark: { ...config.value.customColors.dark },
        [targetMode]: {
          ...config.value.customColors[targetMode],
          [side]: safeHex,
        },
      },
    });
  }

  return {
    config,
    resolvedTheme,
    isCustomized,
    presets: BUBBLE_PRESETS,
    swatches: CUSTOM_COLOR_SWATCHES,
    applyPreset,
    setTail,
    setRadius,
    setBorderStyle,
    setShadow,
    setAlignment,
    setDensity,
    setFontSize,
    setMaxWidth,
    setUseCustomColors,
    setCustomColor,
    resetBubbleStyle,
  };
}
