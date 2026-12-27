export interface CustomizationSettings {
  theme: string;
  primaryColor: string;
  secondaryColor: string;
  textColor: string;
  fontFamily: string;
  announcementText: string;
  welcomeMessage: string;
  layout: string;
  qsTheme?: string;
  qsPrimaryColor?: string;
  qsBgColor?: string;
  qsTextColor?: string;
  qsCardBgColor?: string;
}

export const defaultCustomization: CustomizationSettings = {
  theme: "default",
  primaryColor: "#ea580c",
  secondaryColor: "#ffedd5",
  textColor: "#ffffff",
  fontFamily: "Inter",
  announcementText: "",
  welcomeMessage: "Welcome to our Restaurant",
  layout: "default"
};

export const themePresets = [
  {
    id: "default",
    name: "Sunset Orange (Default)",
    primaryColor: "#ea580c",
    secondaryColor: "#ffedd5",
    textColor: "#ffffff"
  },
  {
    id: "midnight_gold",
    name: "Midnight Gold",
    primaryColor: "#0f172a",
    secondaryColor: "#fef08a",
    textColor: "#ffffff"
  },
  {
    id: "forest_luxury",
    name: "Forest Luxury",
    primaryColor: "#064e3b",
    secondaryColor: "#fef3c7",
    textColor: "#ffffff"
  },
  {
    id: "minimalist_dark",
    name: "Minimalist Dark",
    primaryColor: "#111827",
    secondaryColor: "#e5e7eb",
    textColor: "#ffffff"
  }
];

export const qsThemePresets = [
  { id: "bento", name: "Bento Box Grid", desc: "Clean, Apple-inspired grid with soft corners." },
  { id: "neo_brutalism", name: "Neo-Brutalism", desc: "High contrast, harsh shadows, retro-web aesthetic." },
  { id: "y2k", name: "Y2K / Holographic", desc: "Vibrant pastel colors with bubbly floating elements." },
  { id: "streetwear", name: "Streetwear Minimalist", desc: "Monochromatic with bold typography and electric accents." },
  { id: "playful", name: "Playful & Soft", desc: "Warm, rounded corners, soft shadows, cute doodles." }
];

export function hexToHsl(hex: string) {
  hex = hex.replace(/^#/, "");
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  if (hex.length !== 6) {
    return { h: 24, s: 96, l: 53 }; // default orange HSL
  }

  const r = parseInt(hex.substring(0, 2), 16) / 255;
  const g = parseInt(hex.substring(2, 4), 16) / 255;
  const b = parseInt(hex.substring(4, 6), 16) / 255;

  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }

  return {
    h: Math.round(h * 360),
    s: Math.round(s * 100),
    l: Math.round(l * 100)
  };
}

export function hexToRgb(hex: string) {
  hex = hex.replace(/^#/, "");
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  if (hex.length !== 6) {
    return { r: 234, g: 88, b: 12 }; // default orange
  }
  const r = parseInt(hex.substring(0, 2), 16);
  const g = parseInt(hex.substring(2, 4), 16);
  const b = parseInt(hex.substring(4, 6), 16);
  return { r, g, b };
}

export function hexToRgbString(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  return `${r}, ${g}, ${b}`;
}

function normalizeHex(hex: string, fallback = "#ea580c"): string {
  const clean = (hex || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `#${clean}`;
  }
  return fallback;
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(normalizeHex(hex));
  const [rs, gs, bs] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

export function contrastRatio(hex1: string, hex2: string): number {
  const l1 = relativeLuminance(hex1);
  const l2 = relativeLuminance(hex2);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

/**
 * Picks whichever ink (#0f172a vs #ffffff) achieves higher WCAG contrast on bgHex.
 */
export function getContrastTextColor(
  bgHex: string,
  darkInk = "#0f172a",
  lightInk = "#ffffff"
): string {
  const safeBg = normalizeHex(bgHex);
  return contrastRatio(safeBg, darkInk) >= contrastRatio(safeBg, lightInk)
    ? darkInk
    : lightInk;
}

function hslToHex(h: number, s: number, l: number): string {
  const sNorm = Math.max(0, Math.min(100, s)) / 100;
  const lNorm = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * lNorm - 1)) * sNorm;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lNorm - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const toHex = (n: number) => Math.round((n + m) * 255).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Adjusts only the lightness of fgHex along its own hue so it reaches minRatio against bgHex.
 */
export function ensureAccessibleForeground(
  fgHex: string,
  bgHex: string,
  minRatio = 4.5
): string {
  const safeFg = normalizeHex(fgHex);
  const safeBg = normalizeHex(bgHex, "#ffffff");
  if (contrastRatio(safeFg, safeBg) >= minRatio) return safeFg;

  const { h, s, l } = hexToHsl(safeFg);
  const bgIsDark = relativeLuminance(safeBg) < 0.25;
  const step = bgIsDark ? 4 : -4;
  let candidateL = l;
  for (let i = 0; i < 25; i++) {
    candidateL = Math.max(8, Math.min(94, candidateL + step));
    const candidateHex = hslToHex(h, Math.max(s, bgIsDark ? 60 : s), candidateL);
    if (contrastRatio(candidateHex, safeBg) >= minRatio) {
      return candidateHex;
    }
    if (candidateL <= 8 || candidateL >= 94) break;
  }
  return bgIsDark ? "#f8fafc" : "#0f172a";
}

export function generateBrandColors(primaryHex: string): Record<string, string> {
  const safePrimary = normalizeHex(primaryHex);
  const { h, s } = hexToHsl(safePrimary);
  const { r, g, b } = hexToRgb(safePrimary);
  const onPrimary = getContrastTextColor(safePrimary);
  const textOnLight = ensureAccessibleForeground(safePrimary, "#ffffff", 4.5);
  const textOnDark = ensureAccessibleForeground(safePrimary, "#050505", 4.5);

  return {
    "--brand-50": `hsl(${h}, ${s}%, 97%)`,
    "--brand-100": `hsl(${h}, ${s}%, 93%)`,
    "--brand-200": `hsl(${h}, ${s}%, 85%)`,
    "--brand-300": `hsl(${h}, ${s}%, 75%)`,
    "--brand-400": `hsl(${h}, ${s}%, 65%)`,
    "--brand-500": `hsl(${h}, ${s}%, 55%)`,
    "--brand-600": `hsl(${h}, ${s}%, 45%)`,
    "--brand-700": `hsl(${h}, ${s}%, 35%)`,
    "--brand-800": `hsl(${h}, ${s}%, 25%)`,
    "--brand-900": `hsl(${h}, ${s}%, 15%)`,
    "--brand-rgb": `${r}, ${g}, ${b}`,
    "--brand-on-primary": onPrimary,
    "--brand-text-light": textOnLight,
    "--brand-text-dark": textOnDark,
  };
}
