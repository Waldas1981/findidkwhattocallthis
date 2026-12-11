/* ============================================================
   spectral.js — colour science for Minecraft's biome tinting.

   The physics we are modelling, and why it makes learning possible:

   Minecraft does not store a colour per biome. It looks the biome up
   in a 256x256 colormap keyed by (temperature, downfall) and multiplies
   the greyscale texture of a block by that tint. The on-screen pixel is

       rendered = gamma( tint * texture_shade * light )

   `texture_shade` is a greyscale field (the grass texture's mottling),
   and `light` is a per-channel multiplier from the sky colour at that
   time of day plus block light.

   The useful consequence: in LINEAR light, scaling by a grey shade does
   not move the chromaticity at all,

       (sR, sG, sB) / (sR + sG + sB) = (R, G, B) / (R + G + B).

   So chromaticity is invariant to texture shading and to any neutral
   light-level change. That is exactly the invariance we need, and it is
   why a classifier built on linearised chromaticity can separate biomes
   at all. Gamma encoding destroys the invariance, so linearising first
   is not optional.

   Reference tints below are the verified grass-block tints from the
   Minecraft wiki (minecraft.wiki/w/Block_colors).
   ============================================================ */

/** sRGB byte -> linear light, the standard IEC 61966-2-1 transfer. */
export function srgbToLinear(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(v) {
  const c = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, c * 255));
}

/** '#91BD59' -> { r, g, b } bytes. */
export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }) {
  const p = (v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0');
  return `#${p(r)}${p(g)}${p(b)}`.toUpperCase();
}

/** Linearised chromaticity: r+g+b normalised to 1. Shading-invariant. */
export function chromaticity(r, g, b) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const s = R + G + B;
  if (!(s > 0)) return { r: 1 / 3, g: 1 / 3, b: 1 / 3, lum: 0 };
  return { r: R / s, g: G / s, b: B / s, lum: s / 3 };
}

/**
 * Hue angle in radians and HSV saturation, computed on the byte values
 * because that is what the eye (and the label) means by "hue".
 */
export function hueSat(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const d = mx - mn;
  const sat = mx === 0 ? 0 : d / mx;
  let hue = 0;
  if (d > 0) {
    if (mx === r) hue = ((g - b) / d) % 6;
    else if (mx === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue *= Math.PI / 3;
    if (hue < 0) hue += Math.PI * 2;
  }
  return { hue, sat };
}

/**
 * Verified grass-block tints. Grouped where two biomes are physically
 * indistinguishable on screen — taiga and old-growth pine taiga differ by
 * four levels in blue, which no amount of modelling can pull apart, so
 * they share a class rather than inflating the accuracy figure.
 */
export const BIOMES = [
  { key: 'plains',        label: 'Plains',            hex: '#91BD59', group: 'plains',
    members: ['plains', 'sunflower_plains', 'beach'] },
  { key: 'forest',        label: 'Forest',            hex: '#79C05A', group: 'forest',
    members: ['forest', 'flower_forest'] },
  { key: 'birch',         label: 'Birch forest',      hex: '#88BB67', group: 'birch',
    members: ['birch_forest', 'old_growth_birch_forest'] },
  { key: 'taiga',         label: 'Taiga',             hex: '#86B783', group: 'taiga',
    members: ['taiga', 'old_growth_spruce_taiga', 'old_growth_pine_taiga', 'meadow'] },
  { key: 'dark_forest',   label: 'Dark forest',       hex: '#507A32', group: 'dark_forest',
    members: ['dark_forest'] },
  { key: 'jungle',        label: 'Jungle',            hex: '#59C93C', group: 'jungle',
    members: ['jungle', 'bamboo_jungle', 'sparse_jungle'] },
  { key: 'savanna',       label: 'Savanna',           hex: '#BFB755', group: 'savanna',
    members: ['savanna', 'savanna_plateau', 'windswept_savanna', 'desert'] },
  { key: 'badlands',      label: 'Badlands',          hex: '#90814D', group: 'badlands',
    members: ['badlands', 'eroded_badlands', 'wooded_badlands'] },
  { key: 'swamp',         label: 'Swamp',             hex: '#6A7039', group: 'swamp',
    members: ['swamp', 'mangrove_swamp'] },
  { key: 'cherry',        label: 'Cherry grove',      hex: '#B6DB61', group: 'cherry',
    members: ['cherry_grove'] },
  { key: 'windswept',     label: 'Windswept hills',   hex: '#8AB689', group: 'windswept',
    members: ['windswept_hills', 'windswept_gravelly_hills', 'windswept_forest'] },
  { key: 'stony_peaks',   label: 'Stony peaks',       hex: '#9ABE4B', group: 'stony_peaks',
    members: ['stony_peaks'] },
];

/** Feature vector for a mean colour. Ten numbers, all invariant or near-invariant. */
export function colourFeatures(r, g, b) {
  const c = chromaticity(r, g, b);
  const { hue, sat } = hueSat(r, g, b);
  const lum = Math.max(1e-6, 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b));
  return [
    c.r, c.g, c.b,                 // shading-invariant chromaticity
    Math.log10(lum) / 2,           // luminous intensity, compressed
    sat,                           // chroma
    Math.cos(hue),                 // circular hue, so red and violet stay adjacent
    Math.sin(hue),
    (c.g - c.b) * 10,              // green-minus-blue, the axis biomes actually differ on
  ];
}

export const FEATURE_DIM = 8;

/* ------------------------------------------------------------------
   SHARED FEATURE CONSTRUCTION

   These two functions are the ONLY place features are built. The trainer
   (synth.js) and the runtime (ai.js) both call them.

   This is not tidiness. Twice during development the trainer and the
   runtime disagreed — once on whether adaptation had been applied, once
   on the scale of the illuminant — and both times the model scored well
   offline and failed on real frames, with no error anywhere. Routing
   through one function makes that class of bug impossible to reintroduce
   without editing this file.
   ------------------------------------------------------------------ */

/**
 * Normalise an illuminant so only its colour cast survives, never its
 * exposure. The runtime can only measure the sky's RATIO, and training
 * has to see exactly the same transform.
 */
export function normaliseIlluminant(illum) {
  const m = (illum.r + illum.g + illum.b) / 3;
  if (!(m > 1e-6)) return { r: 1, g: 1, b: 1 };
  return { r: illum.r / m, g: illum.g / m, b: illum.b / m };
}

/** The 6-vector the time-of-day head consumes. */
export function illuminantFeatures(illumRaw, meanLinearLum) {
  const i = normaliseIlluminant(illumRaw);
  return [
    i.r, i.g, i.b,
    (i.r + i.g + i.b) / 3,
    Math.log10(Math.max(1e-3, meanLinearLum)) / 3,
    i.r - i.b,
  ];
}

/** The 8-vector the trunk consumes, from an already-adapted colour. */
export function adaptedFeatures(adapted) {
  return colourFeatures(adapted.r, adapted.g, adapted.b);
}
