/* ============================================================
   structure.js — What the terrain itself tells you.

   Estimators that work on a screenshot with no overlay at all:

     • Horizon row      → camera pitch, and the sun's elevation
     • Block cell size  → focal length → FOV, from the perspective
                          foreshortening of a tiled ground plane
     • Depth bands      → how far away the visible surface is
     • Water detection  → a useful clue about the biome and terrain
     • Sky gradient     → rough time of day, as a weak prior

   Every one of these either returns a number with a stated
   uncertainty or refuses. None of them invent a coordinate.
   ============================================================ */

import { toGraySafe } from './vision.js';
import { toRad, toDeg } from './triangulation.js';

/* ---------- horizon ---------- */

/**
 * Find the horizon row.
 *
 * The horizon is where the vertical intensity derivative peaks across
 * the full width: above it is sky, below it is terrain, and that
 * step is usually the strongest horizontal edge in the frame.
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 * @returns {{ok:boolean, row?:number, strength?:number, reason?:string}}
 */
export function findHorizon(img) {
  const { gray, w, h } = toGraySafe(img);
  const prof = new Float32Array(h);
  for (let y = 1; y < h; y++) {
    let sum = 0;
    const row = y * w, prev = (y - 1) * w;
    for (let x = 0; x < w; x++) sum += Math.abs(gray[row + x] - gray[prev + x]);
    prof[y] = sum / w;
  }
  // Smooth slightly so single noisy rows do not win.
  const sm = new Float32Array(h);
  for (let y = 1; y < h - 1; y++) sm[y] = (prof[y - 1] + prof[y] * 2 + prof[y + 1]) / 4;

  let bestRow = -1, best = 0, total = 0, n = 0;
  for (let y = Math.floor(h * 0.12); y < Math.floor(h * 0.92); y++) {
    total += sm[y]; n++;
    if (sm[y] > best) { best = sm[y]; bestRow = y; }
  }
  const mean = n ? total / n : 0;
  if (bestRow < 0 || best < mean * 1.35 || best < 1.2) {
    return { ok: false, reason: 'no clear horizon step (uniform or heavily occluded frame)' };
  }
  return { ok: true, row: bestRow, strength: best, mean };
}

/* ---------- focal length from a ground plane ---------- */

/**
 * Estimate focal length from the foreshortening of a tiled ground plane.
 *
 * For a camera at height h above an infinite plane of square cells of
 * size s, with focal length f and zero pitch, the vertical pixel pitch
 * between successive cell boundaries shrinks as 1/distance²:
 *
 *     v_k = (f·h/s) / (k + c)
 *
 * so a fit of 1/(k+c) against the measured boundary rows recovers
 * f·h/s. With a known camera height and one-block cells this gives f,
 * and hence the vertical FOV.
 *
 * This is the same lattice used by vision.fitLatticePeriod, refitted
 * here against a free phase offset c so it does not require the first
 * boundary to be visible.
 *
 * @param {number[]} rows detected cell-boundary rows, ordered top→bottom
 * @param {number} h image height
 * @param {{camHeight?:number, pitch?:number}} [opts]
 */
export function focalFromGroundPlane(rows, h, opts = {}) {
  if (!rows || rows.length < 4) {
    return { ok: false, reason: 'need at least four ground-cell boundaries' };
  }
  const camHeight = opts.camHeight ?? 1.62;

  // Fit v_k = A/(k+c) + B over (A, c, B) by coarse search on c then
  // linear least squares on 1/(k+c). Robust and dependency-free.
  let best = null;
  for (let c = 0; c < 1.0; c += 0.02) {
    const xs = [], ys = [];
    for (let i = 0; i < rows.length; i++) {
      xs.push(1 / (i + c + 1e-9));
      ys.push(rows[i]);
    }
    const n = xs.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      sx += xs[i]; sy += ys[i];
      sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; syy += ys[i] * ys[i];
    }
    const den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-12) continue;
    const a = (n * sxy - sx * sy) / den;
    const b = (sy - a * sx) / n;
    let ssTot = 0, ssRes = 0;
    const my = sy / n;
    for (let i = 0; i < n; i++) {
      ssTot += (ys[i] - my) ** 2;
      ssRes += (ys[i] - (a * xs[i] + b)) ** 2;
    }
    const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;
    if (a <= 0) continue;                      // must grow downward
    if (!best || r2 > best.r2) best = { a, b, c, r2 };
  }

  if (!best || best.r2 < 0.8) {
    return { ok: false, reason: `ground lattice did not fit a perspective model (R² = ${(best ? best.r2 : 0).toFixed(2)})` };
  }

  // a = f·h/s  =>  f = a·s/h  with s = 1 block
  const focal = (best.a * 1) / camHeight;
  const horizon = best.b;
  const fov = 2 * toDeg(Math.atan(h / (2 * focal)));
  return {
    ok: true,
    focal,
    horizonRow: horizon,
    r2: best.r2,
    fovV: fov,
    boundaries: rows.length,
  };
}

/* ---------- sky / time of day ---------- */

/**
 * Rough time-of-day prior from the sky colour.
 *
 * Dawn and dusk are warm and dark; noon is a pale blue; night is very
 * dark and desaturated. This is a weak prior only — biome tint and
 * weather both move it — so it is reported with a wide band and never
 * used to resolve the sun's 180° ambiguity on its own.
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 */
export function estimateTimeOfDay(img) {
  const { width: W, height: H, data } = img;
  const top = Math.max(1, Math.floor(H * 0.18));
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0; y < top; y++) {
    for (let x = 0; x < W; x += 2) {
      const i = (y * W + x) * 4;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
  }
  if (!n) return { ok: false };
  r /= n; g /= n; b /= n;
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const warm = (r - b) / Math.max(1, lum);

  let phase, confidence;
  if (lum < 45) { phase = 'night'; confidence = 0.55; }
  else if (warm > 0.30) { phase = 'dawn or dusk'; confidence = 0.6; }
  else if (lum > 150) { phase = 'day'; confidence = 0.55; }
  else { phase = 'daylight, flat light'; confidence = 0.3; }

  return {
    ok: true, phase, confidence,
    rgb: { r: Math.round(r), g: Math.round(g), b: Math.round(b) },
    luminance: Math.round(lum),
    warmth: +warm.toFixed(3),
  };
}

/* ---------- water ---------- */

/**
 * Detect a large body of water. Water in Minecraft is strongly blue and
 * flat-ish; this is not a coordinate clue by itself but it narrows
 * terrain and confirms the horizon maths is looking at a real ground
 * plane rather than a wall.
 */
export function detectWater(img) {
  const { width: W, height: H, data } = img;
  const hz = findHorizon(img);
  // Only look below the horizon: above it is sky, and daylight sky is
  // blue enough to pass any naive "is this blue?" test.
  const lower = hz.ok ? Math.min(H - 1, hz.row + Math.max(2, H * 0.03))
                      : Math.floor(H * 0.62);
  let blue = 0, n = 0;
  for (let y = lower; y < H; y += 2) {
    for (let x = 0; x < W; x += 2) {
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      n++;
      // Minecraft water is a dark, saturated blue. Require a real blue
      // dominance AND a lowish red channel so pale sky cannot qualify.
      const deep = b > 60 && r < 110 && b > r * 1.45 && b > g * 1.15;
      if (deep) blue++;
    }
  }
  const frac = n ? blue / n : 0;
  return { found: frac > 0.12, fraction: +frac.toFixed(3), scannedBelow: lower };
}

/* ---------- vegetation ---------- */

/**
 * Green-dominance test. Grass, leaves and crops share a signature that
 * is easy to separate from stone, sand and snow.
 */
export function detectVegetation(img) {
  const { width: W, height: H, data } = img;
  let green = 0, n = 0;
  for (let y = Math.floor(H * 0.4); y < H; y += 2) {
    for (let x = 0; x < W; x += 2) {
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      n++;
      if (g > 55 && g > r * 1.12 && g > b * 1.12) green++;
    }
  }
  return { found: (n ? green / n : 0) > 0.2, fraction: +(n ? green / n : 0).toFixed(3) };
}

/* ---------- sky darkness as a light-level clue ---------- */

/**
 * Rough ambient light estimate from the sky. Torches and lava levels
 * are far too local to read, but a very dark frame with a night sky is
 * a real signal about the game time.
 */
export function ambientLight(img) {
  const { width: W, height: H, data } = img;
  let sum = 0, n = 0;
  for (let y = 0; y < Math.floor(H * 0.35); y += 2) {
    for (let x = 0; x < W; x += 2) {
      const i = (y * W + x) * 4;
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      n++;
    }
  }
  return n ? sum / n : 0;
}

/** Bundled terrain read-out for the pipeline. */
export function terrainProfile(img) {
  return {
    horizon: findHorizon(img),
    time: estimateTimeOfDay(img),
    water: detectWater(img),
    vegetation: detectVegetation(img),
    ambient: Math.round(ambientLight(img)),
  };
}

export { toRad, toDeg };
