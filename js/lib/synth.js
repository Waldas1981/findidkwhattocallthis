/* ============================================================
   synth.js — the training data generator.

   There is no public dataset of "Minecraft screenshot regions labelled
   by biome", so we generate one. The generator is a forward model of the
   rendering equation:

       pixel = gamma( tint(biome) * shade * skyLight * weather * gammaNoise )

   Every factor is sampled from a range we can defend, and each one is a
   real thing that happens in-game:

     shade     the block texture's own mottling, 0.45..1.0
     skyLight  per-channel illuminant from time of day and weather, which
               is WHY we can train lighting-invariance: the network sees
               dusk and night as often as noon
     noise     sensor-ish noise, because screenshots are re-encoded JPEGs
     fog       distance haze pulls colour toward the sky colour
     torch     warm block light on some samples

   The generator never looks at the label when it is generating pixels —
   the label is drawn first, then the pixel is produced from it. That
   ordering matters: it means the accuracy we measure is honest for the
   generative process, which is the only claim we can defend.
   ============================================================ */

import { rng } from './nn.js';
import {
  BIOMES, hexToRgb, srgbToLinear, linearToSrgb,
  adaptedFeatures, illuminantFeatures,
} from './spectral.js';

export const DIMENSIONS = [
  { key: 'overworld', label: 'Overworld' },
  { key: 'nether', label: 'Nether' },
  { key: 'end', label: 'End' },
];

export const TIMES = [
  { key: 'dusk', label: 'Dawn or dusk' },
  { key: 'day', label: 'Day' },
  { key: 'night', label: 'Night' },
];

/**
 * Illuminants, corrected against the Minecraft wiki.
 *
 * The important physical fact, and one I had wrong at first:
 *
 *   "Light is completely monochromatic and cannot be truly colored."
 *   "sky light in the Overworld daytime is white"
 *   "at night brightness is reduced to about 17% and is shaded blue"
 *     -- minecraft.wiki/w/Light
 *
 * So in Java Edition a sunset turns the SKY orange but leaves the GROUND
 * neutral. Only night tints the ground, and it tints it blue. Modelling a
 * warm ground at dusk — the obvious guess — is wrong, and it was wrong
 * here until this comment existed.
 *
 * That decoupling is useful: the sky is a clean clock and the ground is a
 * clean surface, so the two heads do not fight over the same evidence.
 */
const SKY = {
  day: [
    { r: 0.62, g: 0.75, b: 1.00 },
    { r: 0.58, g: 0.72, b: 1.00 },
    { r: 0.66, g: 0.78, b: 1.00 },
  ],
  dusk: [
    { r: 1.00, g: 0.55, b: 0.30 },
    { r: 1.00, g: 0.48, b: 0.26 },
    { r: 0.95, g: 0.62, b: 0.38 },
  ],
  night: [
    { r: 0.10, g: 0.12, b: 0.22 },
    { r: 0.08, g: 0.10, b: 0.20 },
    { r: 0.12, g: 0.14, b: 0.26 },
  ],
};

/** Per-channel ground brightness. Neutral except at night, where it blues. */
const GROUND_LIGHT = {
  day: [
    { r: 1.00, g: 1.00, b: 1.00 },
    { r: 0.98, g: 0.99, b: 1.02 },
    { r: 1.02, g: 1.00, b: 0.98 },
  ],
  // Sunset: the sky burns, the ground does not. That is the wiki's claim.
  dusk: [
    { r: 0.92, g: 0.92, b: 0.94 },
    { r: 0.88, g: 0.89, b: 0.93 },
  ],
  // Night: ~17% brightness, shaded blue.
  night: [
    { r: 0.17, g: 0.19, b: 0.30 },
    { r: 0.15, g: 0.17, b: 0.27 },
    { r: 0.20, g: 0.22, b: 0.34 },
  ],
};

/**
 * Dimension palettes. The Nether and the End do not use the grass
 * colormap at all, so their "biome" colour is not meaningful. We label
 * the dimension and let the biome head abstain.
 */
const DIMENSION_TINTS = {
  nether: ['#7a2f26', '#a83a2c', '#5e2b2b', '#c2532f', '#8c3f22'],
  end: ['#dbd8a8', '#cfcfa0', '#e2dfb4', '#b9b58a', '#cdc99b'],
};

/**
 * Divide out an illuminant in linear light and rescale to preserve mean
 * luminance. This is the exact operation ai.js performs at runtime; it
 * lives here too so the trainer and the runtime can never drift apart.
 */
export function adaptLinear(rgb, illum) {
  const R = srgbToLinear(rgb.r) / Math.max(1e-4, illum.r);
  const G = srgbToLinear(rgb.g) / Math.max(1e-4, illum.g);
  const B = srgbToLinear(rgb.b) / Math.max(1e-4, illum.b);
  const mean = (R + G + B) / 3;
  const target = (srgbToLinear(rgb.r) + srgbToLinear(rgb.g) + srgbToLinear(rgb.b)) / 3;
  const k = mean > 1e-6 ? target / mean : 1;
  return {
    r: linearToSrgb(R * k),
    g: linearToSrgb(G * k),
    b: linearToSrgb(B * k),
  };
}

export function sampleConfig(seed = 20241211) {
  return {
    seed,
    // Anything smaller than this and the network memorises.
    train: 4000,
    val: 1000,
  };
}

/**
 * Generate one labelled example.
 *
 * @param {() => number} rand seeded generator
 * @param {'overworld'|'nether'|'end'} [forceDim] pin the dimension, used by the demo
 */
export function sampleExample(rand, forceDim) {
  const dimRoll = forceDim ?? (rand() < 0.78 ? 'overworld' : rand() < 0.55 ? 'nether' : 'end');

  let tintHex;
  let biomeIdx = -1;
  if (dimRoll === 'overworld') {
    biomeIdx = Math.floor(rand() * BIOMES.length);
    tintHex = BIOMES[biomeIdx].hex;
  } else {
    const pool = DIMENSION_TINTS[dimRoll];
    tintHex = pool[Math.floor(rand() * pool.length)];
  }

  const timeIdx = Math.floor(rand() * 3);
  const timeKey = TIMES[timeIdx].key;
  // Two different physical quantities: what the SKY looks like, and how
  // the GROUND is lit. In Java Edition they diverge at sunset.
  const skyPool = SKY[timeKey];
  const skyCast = skyPool[Math.floor(rand() * skyPool.length)];
  const groundPool = GROUND_LIGHT[timeKey];
  const illum = groundPool[Math.floor(rand() * groundPool.length)];

  // Weather: rain/snow desaturates and cools. 25% of the time.
  const weather = rand() < 0.25 ? { r: 0.88, g: 0.92, b: 1.02 } : { r: 1, g: 1, b: 1 };

  // Texture shading across the observed patch.
  const shade = 0.45 + rand() * 0.55;

  // Optional warm torch light adding to the low end.
  const torch = rand() < 0.15 ? 0.10 + rand() * 0.22 : 0;

  const base = hexToRgb(tintHex);
  const lin = {
    r: srgbToLinear(base.r), g: srgbToLinear(base.g), b: srgbToLinear(base.b),
  };

  const lit = {
    r: lin.r * shade * illum.r * weather.r + torch * 1.0,
    g: lin.g * shade * illum.g * weather.g + torch * 0.62,
    b: lin.b * shade * illum.b * weather.b + torch * 0.28,
  };

  // Compression noise, applied in gamma space where it actually happens.
  const noise = () => (rand() * 2 - 1) * 3.2;
  const rgb = {
    r: linearToSrgb(lit.r) + noise(),
    g: linearToSrgb(lit.g) + noise(),
    b: linearToSrgb(lit.b) + noise(),
  };

  /*
    CRITICAL: mirror the runtime pipeline exactly.

    At runtime the illuminant is estimated from the sky and divided out
    of every pixel before features are extracted (von Kries adaptation).
    The trainer must do the same with the true illuminant, or it learns
    the distribution of UNADAPTED colours and then gets fed adapted ones.
    That mismatch is invisible in validation metrics and destroys real
    predictions, so it is done here, in one shared function.
  */
  // Adapt using the GROUND illuminant, not the sky colour: the sky is what
  // we measure the cast FROM, but the ground is what it was applied TO.
  const adapted = adaptLinear(rgb, illum);
  const meanLum = (srgbToLinear(rgb.r) + srgbToLinear(rgb.g) + srgbToLinear(rgb.b)) / 3;
  // Shared constructors: see the note in spectral.js.
  const features = adaptedFeatures(adapted);
  // The time head reads the SKY, which is where the time signal lives.
  const timeFeatures = illuminantFeatures(skyCast, meanLum);
  const dimIdx = dimRoll === 'overworld' ? 0 : dimRoll === 'nether' ? 1 : 2;

  return {
    x: features,
    xTime: timeFeatures,
    y: {
      biome: biomeIdx,           // -1 for non-overworld: the head abstains
      dimension: dimIdx,
      time: timeIdx,
    },
    truth: { dimension: dimRoll, biome: biomeIdx, time: TIMES[timeIdx].key },
    rgb: { r: rgb.r, g: rgb.g, b: rgb.b },
    illuminant: illum,
    skyCast,
  };
}

/**
 * Turn the raw illuminant into the "sky colour" a screenshot would show,
 * so the runtime can hand the network a reference white. At night the
 * sky is genuinely dark blue; the ratio between channels is what the
 * adaptation needs, not the absolute level.
 */
export function skyReference(illum, ambient = 1) {
  return {
    r: illum.r * ambient,
    g: illum.g * ambient,
    b: illum.b * ambient,
  };
}

export function dataset(seed, n, opts = {}) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) out.push(sampleExample(rand, opts.forceDim));
  return out;
}
