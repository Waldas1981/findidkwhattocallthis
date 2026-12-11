/* ============================================================
   regions.js — see the whole picture, not just one box.

   The previous pass could measure a shape you had already drawn a box
   around. That is not seeing. Seeing is: look at the frame, find what is
   in it on its own, put a box round each thing, and say what each thing
   is and how big it is.

   The method is classical rather than a downloaded network, because this
   has to run in a browser tab and it has to be ours:

     1. QUANTISE  every pixel into a coarse colour bin in linear light.
                  Minecraft renders flat-shaded faces, so a wall is a few
                  near-distinct colours, not a gradient.
     2. MERGE     adjacent bins whose colours are perceptually close, so
                  anti-aliasing and faces at slightly different angles
                  join up instead of shattering into confetti.
     3. LABEL     connected components over the merged palette.
     4. REJECT    regions touching two or more frame edges (that is sky,
                  or the ground everything stands on) and regions too thin
                  to be a face.
     5. MEASURE   each survivor with measure.js.
     6. NAME      each survivor by the palette entry it is closest to in
                  LIGHTNESS-NORMALISED colour, because Minecraft's light
                  level is monochromatic and hue survives it.

   Deterministic, no training data, no network, and every number is
   traceable to the pixels that produced it.
   ============================================================ */

import { srgbToLinear } from './spectral.js';
import { measureBox } from './measure.js';

/**
 * Things that actually appear in a Minecraft frame, with the colour each
 * renders at under flat daylight.
 *
 * Deliberately broad. The point is "that is vegetation / stone / water",
 * not "that is the 14th variant of oak leaves" — hue is not texture, and
 * claiming the variant from colour alone would be a lie.
 */
export const PALETTE = [
  { key: 'sky',        label: 'Sky',                 hex: '#7FA8D8', family: 'background' },
  { key: 'sky_deep',   label: 'Sky (zenith)',        hex: '#3F6FB0', family: 'background' },
  { key: 'grass',      label: 'Grass',               hex: '#91BD59', family: 'vegetation' },
  { key: 'grass_dark', label: 'Dense grass',         hex: '#79C05A', family: 'vegetation' },
  { key: 'leaves',     label: 'Leaves',              hex: '#4E7A2E', family: 'vegetation' },
  { key: 'sand',       label: 'Sand / beach',        hex: '#DBCF95', family: 'ground' },
  { key: 'stone',      label: 'Stone',               hex: '#7F7F7F', family: 'stone' },
  { key: 'deepslate',  label: 'Deepslate',           hex: '#4F4F52', family: 'stone' },
  { key: 'cobble',     label: 'Cobblestone',         hex: '#6B6B6B', family: 'stone' },
  { key: 'dirt',       label: 'Dirt',                hex: '#866043', family: 'ground' },
  { key: 'planks',     label: 'Wooden planks',       hex: '#9C7B4E', family: 'wood' },
  { key: 'log',        label: 'Log',                 hex: '#66452A', family: 'wood' },
  { key: 'netherrack', label: 'Netherrack',          hex: '#6E3A3A', family: 'nether' },
  { key: 'water',      label: 'Water',               hex: '#3F5FCF', family: 'water' },
  { key: 'lava',       label: 'Lava',                hex: '#D45B12', family: 'hazard' },
  { key: 'snow',       label: 'Snow',                hex: '#F0F8FF', family: 'ground' },
  { key: 'badlands',   label: 'Red sand / terracotta', hex: '#9B5B32', family: 'ground' },
  { key: 'black',      label: 'Void / unlit',        hex: '#14161A', family: 'background' },
];

const toLin = (hex) => {
  const v = parseInt(hex.slice(1), 16);
  return [srgbToLinear((v >> 16) & 255), srgbToLinear((v >> 8) & 255), srgbToLinear(v & 255)];
};
const PALETTE_LIN = PALETTE.map((p) => ({ ...p, lin: toLin(p.hex) }));

const toByte = (lin) => {
  // Inverse sRGB transfer function; linear values here are 0..1.
  const v = lin <= 0.0031308 ? 12.92 * lin : 1.055 * (lin ** (1 / 2.4)) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
};

/**
 * Estimate a frame's illuminant and divide it out.
 *
 * A jungle at noon and an open field at midnight are the same materials
 * under different light. Minecraft's light level is monochromatic and the
 * sky cast is strongly blue at night, so a single global grey-world
 * correction recovers most of the material colour:
 *
 *     k = mean( R, G, B ) / channel mean        (von Kries, diagonal)
 *
 * Per-channel normalisation rather than luminance-only, because the blue
 * cast at night is exactly a channel imbalance — the thing we want to
 * remove. This is applied to the SAMPLED frame, not to the palette, so the
 * palette stays an honest statement of daylight colours.
 */
export function normaliseLight(sample, sw, sh) {
  let sr = 0, sg = 0, sb = 0;
  const n = sw * sh;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    sr += srgbToLinear(sample[o]);
    sg += srgbToLinear(sample[o + 1]);
    sb += srgbToLinear(sample[o + 2]);
  }
  sr /= n; sg /= n; sb /= n;
  const grey = (sr + sg + sb) / 3;
  if (!(grey > 1e-5)) return { ok: false, reason: 'the frame is black — nothing to correct', gains: [1, 1, 1] };
  const gains = [grey / Math.max(sr, 1e-6), grey / Math.max(sg, 1e-6), grey / Math.max(sb, 1e-6)];
  // Clamp: a strongly tinted scene (a lava field) must not be white-balanced
  // into nonsense. Beyond ~2.6x we stop believing the grey-world assumption.
  const capped = gains.map((g) => Math.max(1 / 2.6, Math.min(2.6, g)));
  return { ok: true, gains: capped, raw: gains, grey };
}

/**
 * Nearest palette entry in a lightness-normalised space.
 *
 * Raw RGB distance calls a shadowed grass block "leaves" and a sunlit
 * stone face "snow". Normalising by luminance first compares HUE, which is
 * what survives a change in light level — and Minecraft's light level is
 * monochromatic, so this is the physically right comparison here.
 */
export function nearestPalette(r, g, b) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const s = R + G + B || 1e-6;
  const nr = R / s, ng = G / s, nb = B / s;
  const lum = s / 3;

  let best = null, bestD = Infinity;
  for (const p of PALETTE_LIN) {
    const ps = p.lin[0] + p.lin[1] + p.lin[2] || 1e-6;
    const pr = p.lin[0] / ps, pg = p.lin[1] / ps, pb = p.lin[2] / ps;
    const chroma = Math.sqrt((nr - pr) ** 2 + (ng - pg) ** 2 + (nb - pb) ** 2);
    /*
      Lightness only breaks ties between entries of the SAME hue (stone vs
      deepslate, water vs sky). The weight has to stay small: normalising
      by luminance makes two entries' chromaticities identical at every
      light level, so a weight of 0.12 let the penalty dominate and flipped
      lit grass to "Leaves" at 30% light. At 0.05 the hue decides and
      lightness only nudges, which is the intended behaviour.
    */
    const pLum = ps / 3;
    const lumPenalty = Math.abs(Math.log((lum + 1e-6) / (pLum + 1e-6)));
    const d = chroma + 0.05 * lumPenalty;
    if (d < bestD) { bestD = d; best = p; }
  }
  return { ...best, distance: bestD };
}

/* ------------------------------------------------------------------
   Segmentation
   ------------------------------------------------------------------ */

/** Quantise to a coarse palette in linear light. */
function quantise(data, W, x0, y0, rw, rh, bits = 4) {
  const shift = 8 - bits;
  const binIndex = new Int32Array(rw * rh);
  const bins = new Map();

  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = ((y + y0) * W + (x + x0)) * 4;
      // Bin in LINEAR light: in sRGB the dark end is over-populated, so
      // shadow detail collapses into one bin and night frames shatter.
      const lr = Math.min(255, Math.round(srgbToLinear(data[i]) * 255));
      const lg = Math.min(255, Math.round(srgbToLinear(data[i + 1]) * 255));
      const lb = Math.min(255, Math.round(srgbToLinear(data[i + 2]) * 255));
      const key = ((lr >> shift) << (bits * 2)) | ((lg >> shift) << bits) | (lb >> shift);
      binIndex[y * rw + x] = key;
      let e = bins.get(key);
      if (!e) { e = { r: 0, g: 0, b: 0, n: 0 }; bins.set(key, e); }
      e.r += lr; e.g += lg; e.b += lb; e.n++;
    }
  }
  for (const e of bins.values()) { e.r /= e.n; e.g /= e.n; e.b /= e.n; }

  // Merge bins within a small distance: two faces of one wall, lit
  // slightly differently, must land in the same class.
  const keys = [...bins.keys()];
  const rep = new Map();
  const merged = new Map();
  const tol = 26;
  for (const k of keys) {
    const a = bins.get(k);
    let target = k;
    for (const m of merged.keys()) {
      const b2 = merged.get(m);
      if (Math.hypot(a.r - b2.r, a.g - b2.g, a.b - b2.b) < tol) { target = m; break; }
    }
    rep.set(k, target);
    const t = merged.get(target);
    if (!t) merged.set(target, { ...a });
    else {
      const n = t.n + a.n;
      t.r = (t.r * t.n + a.r * a.n) / n;
      t.g = (t.g * t.n + a.g * a.n) / n;
      t.b = (t.b * t.n + a.b * a.n) / n;
      t.n = n;
    }
  }

  const idOf = new Map();
  let next = 0;
  for (const k of keys) {
    const t = rep.get(k);
    if (!idOf.has(t)) idOf.set(t, next++);
  }

  const labels = new Int32Array(rw * rh);
  for (let p = 0; p < binIndex.length; p++) labels[p] = idOf.get(rep.get(binIndex[p]));

  const classColour = new Map();
  for (const [t, id] of idOf) classColour.set(id, merged.get(t));
  return { labels, classColour, classes: merged };
}

/** Connected components over the label field. */
function labelRegions(labels, rw, rh, minArea) {
  const seen = new Uint8Array(rw * rh);
  const out = [];
  const stack = [];

  for (let sy = 0; sy < rh; sy++) {
    for (let sx = 0; sx < rw; sx++) {
      const idx = sy * rw + sx;
      if (seen[idx]) continue;
      const lab = labels[idx];
      let area = 0;
      let minX = sx, maxX = sx, minY = sy, maxY = sy;
      stack.length = 0; stack.push(idx); seen[idx] = 1;

      while (stack.length) {
        const cur = stack.pop();
        const cy = (cur / rw) | 0;
        const cx = cur - cy * rw;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        // 4-connected. A 4-connected fill of a block silhouette gives the
        // same bounding box a viewer would draw by hand.
        if (cx > 0 && !seen[cur - 1] && labels[cur - 1] === lab) { seen[cur - 1] = 1; stack.push(cur - 1); }
        if (cx < rw - 1 && !seen[cur + 1] && labels[cur + 1] === lab) { seen[cur + 1] = 1; stack.push(cur + 1); }
        if (cy > 0 && !seen[cur - rw] && labels[cur - rw] === lab) { seen[cur - rw] = 1; stack.push(cur - rw); }
        if (cy < rh - 1 && !seen[cur + rw] && labels[cur + rw] === lab) { seen[cur + rw] = 1; stack.push(cur + rw); }
      }

      if (area < minArea) continue;
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      const sides = (minX === 0 ? 1 : 0) + (maxX === rw - 1 ? 1 : 0) +
                    (minY === 0 ? 1 : 0) + (maxY === rh - 1 ? 1 : 0);
      out.push({
        label: lab,
        x1: minX, y1: minY, x2: maxX, y2: maxY,
        widthPx: bw, heightPx: bh, areaPx: area,
        fill: area / (bw * bh),
        aspect: bw / bh,
        borderSides: sides,
        fillsRegion: area / (rw * rh),
      });
    }
  }
  return out;
}

/* ------------------------------------------------------------------
   The scan
   ------------------------------------------------------------------ */

/**
 * Look at a frame and return every object worth reporting.
 *
 * @param {ImageData} img
 * @param {{x1:number,y1:number,x2:number,y2:number}} [region] optional crop
 * @param {{maxObjects?:number, minAreaFrac?:number, camera?:object}} opts
 */
export function scanImage(img, region, opts = {}) {
  const W = img.width, H = img.height, data = img.data;
  const r = region || { x1: 0, y1: 0, x2: W - 1, y2: H - 1 };

  const isCorner = ('x2' in r) || ('y2' in r);
  const ax = isCorner ? r.x1 : r.x0;
  const ay = isCorner ? r.y1 : r.y0;
  const bx = isCorner ? r.x2 : r.x1;
  const by = isCorner ? r.y2 : r.y1;
  if (![ax, ay, bx, by].every(Number.isFinite)) {
    return { ok: false, reason: 'the region needs four finite coordinates', objects: [] };
  }

  const x0 = Math.max(0, Math.floor(Math.min(ax, bx)));
  const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx)));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by)));
  const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by)));
  const rw = x1 - x0 + 1, rh = y1 - y0 + 1;
  if (!(rw >= 8 && rh >= 8)) {
    return { ok: false, reason: 'the region is too small to scan', objects: [] };
  }

  /*
    Downsample. Scene structure does not live in individual pixels, and a
    1600x900 flood fill is 1.4M stack pops to answer a question that a
    400-px sampling resolves just as well. The stride is carried through to
    the output so every reported box is in FULL-image coordinates and stays
    directly comparable to what the user drew.
  */
  const target = 420;
  const stride = Math.max(1, Math.round(Math.max(rw, rh) / target));
  const sw = Math.floor(rw / stride), sh = Math.floor(rh / stride);
  if (!(sw >= 8 && sh >= 8)) {
    return { ok: false, reason: 'the region is too small after downsampling', objects: [] };
  }

  const sample = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const si = ((y * stride + y0) * W + (x * stride + x0)) * 4;
      const di = (y * sw + x) * 4;
      sample[di] = data[si];
      sample[di + 1] = data[si + 1];
      sample[di + 2] = data[si + 2];
      sample[di + 3] = 255;
    }
  }

  /*
    Correct the light, but ONLY when the frame is genuinely dark.

    Grey-world assumes the average of the scene is neutral. That holds for
    a nighttime frame, which is mostly a blue-lit darkness — and it FAILS
    for a normal daylight frame, where a blue sky over green grass is
    exactly the kind of coloured average the assumption cannot handle.
    Applying it unconditionally measured 1.48/0.83/0.89 gains on a
    perfectly lit scene and renamed wooden planks as terracotta.

    So it is gated on measured brightness. Above the threshold the frame
    is left alone, because it does not need help.
  */
  const light = normaliseLight(sample, sw, sh);
  const meanLum = light.ok ? light.grey : 1;
  const DARK = 0.16;
  const applyLight = light.ok && meanLum < DARK;
  if (applyLight) {
    const [gr, gg, gb] = light.gains;
    for (let i = 0; i < sw * sh; i++) {
      const o = i * 4;
      sample[o]     = toByte(Math.min(1, srgbToLinear(sample[o]) * gr));
      sample[o + 1] = toByte(Math.min(1, srgbToLinear(sample[o + 1]) * gg));
      sample[o + 2] = toByte(Math.min(1, srgbToLinear(sample[o + 2]) * gb));
    }

    /*
      A 72%-darkness frame compresses every material into a few percent of
      the available range, so stone and planks land within the merge
      tolerance of each other and become ONE region. Stretching the
      histogram back to full range restores the separations that the light
      level compressed.

      Linear stretch about the darkest and brightest sampled pixel, which
      is the right model here: the compression is a multiplication, so its
      inverse is an affine stretch, not a gamma curve.
    */
    let lo = 1, hi = 0;
    for (let i = 0; i < sw * sh; i++) {
      const o = i * 4;
      const v = Math.max(sample[o], sample[o + 1], sample[o + 2]) / 255;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const span = hi - lo;
    if (span > 0.02) {
      for (let i = 0; i < sw * sh; i++) {
        const o = i * 4;
        sample[o]     = Math.max(0, Math.min(255, ((sample[o] / 255 - lo) / span) * 255));
        sample[o + 1] = Math.max(0, Math.min(255, ((sample[o + 1] / 255 - lo) / span) * 255));
        sample[o + 2] = Math.max(0, Math.min(255, ((sample[o + 2] / 255 - lo) / span) * 255));
      }
    }
  }

  const { labels, classColour } = quantise(sample, sw, 0, 0, sw, sh);
  const minArea = Math.max(24, Math.round(sw * sh * (opts.minAreaFrac ?? 0.0016)));
  const found = labelRegions(labels, sw, sh, minArea);

  const focal = opts.camera?.focal;
  const camParams = focal ? { width: W, height: H, focal } : null;

  const objects = [];
  for (const f of found) {
    /*
      Background rejection — the rule that made measure.js work.
      Sky and the ground plane touch most edges and fill the frame. A thing
      you would draw a box around does neither. Without this, the largest
      region is always the field, and it gets reported as an "object".
    */
    if (f.borderSides >= 2) continue;
    if (f.fillsRegion > 0.55) continue;
    if (Math.max(f.aspect, 1 / f.aspect) > 8) continue;   // a band, not a face

    /*
      A sky band can touch only ONE edge and still be 80 blocks wide. The
      aspect test above misses it because a gradient splits sky into
      several near-square slices, not one long strip.

      Two physical facts separate sky from objects:
        - it is enormous, and
        - it sits ABOVE the horizon, where nothing has a ground distance.
      So: reject anything whose box spans most of the frame width, and
      reject background-family materials outright. Sky is never the answer
      to "what object is this".
    */
    if (f.widthPx > rw * 0.65) continue;

    // classColour holds LINEAR light scaled to 0..255 (see quantise);
    // toByte takes 0..1, so divide first. Skipping this clamps every
    // colour to white and names the whole world "Snow".
    const c = classColour.get(f.label) || { r: 51, g: 51, b: 51 };
    const rgb = {
      r: toByte(c.r / 255),
      g: toByte(c.g / 255),
      b: toByte(c.b / 255),
    };
    const named = nearestPalette(rgb.r, rgb.g, rgb.b);

    // Back to full-image coordinates.
    const box = {
      x1: x0 + f.x1 * stride,
      y1: y0 + f.y1 * stride,
      x2: x0 + (f.x2 + 1) * stride,
      y2: y0 + (f.y2 + 1) * stride,
    };

    const obj = {
      box,
      widthPx: (f.x2 - f.x1 + 1) * stride,
      heightPx: (f.y2 - f.y1 + 1) * stride,
      areaPx: f.areaPx * stride * stride,
      fill: f.fill,
      aspect: f.aspect,
      borderSides: f.borderSides,
      fillsRegion: f.fillsRegion,
      rgb,
      kind: named.label,
      kindKey: named.key,
      family: named.family,
      // Distance to the nearest palette entry, turned into a 0..1 score.
      confidence: Math.max(0, Math.min(1, 1 - named.distance / 0.35)),
    };

    /*
      Damp confidence on frames that needed light correction.

      At 72% darkness the palette lookup still returns a name, and that name
      is WRONG — stone came back as "Lava". The information to tell stone
      from lava is genuinely not in those pixels any more. Reporting the
      boundary box and the size is still correct and still useful; claiming
      the material is not. So the geometry survives and the label degrades.
    */
    if (applyLight) {
      const dab = Math.min(1, Math.log(1 / Math.max(0.05, meanLum)) / Math.log(1 / DARK));
      obj.confidence *= Math.max(0.15, 1 - 0.85 * dab);
    }
    // A name we do not trust is replaced by the honest one.
    if (obj.confidence < 0.35) {
      obj.kindUncertain = true;
      obj.kind = `Unidentified ${obj.family}`;
    }

    // Sky, zenith and void are scenery, not things you measure.
    if (obj.family === 'background' && obj.kindKey !== 'lava') continue;

    if (camParams) obj.measurement = measureBox(box, camParams);
    objects.push(obj);
  }

  /*
    Rank by how much each looks like a discrete built thing: a filled box,
    a near-whole aspect, and not an enormous slab. Score drives which ones
    get a default box drawn round them.
  */
  for (const o of objects) {
    const a = Math.max(o.aspect, 1 / o.aspect);
    let d = Infinity;
    for (const q of [1, 1.5, 2, 3, 4, 5]) d = Math.min(d, Math.abs(Math.log(a / q)));
    const ratioFit = Math.exp(-((d / 0.6) ** 2));
    o.score = o.fill * ratioFit;
  }
  objects.sort((p, q) => q.score - p.score);
  const kept = objects.slice(0, opts.maxObjects ?? 14);

  return {
    ok: true,
    objects: kept,
    count: kept.length,
    scannedPixels: sw * sh,
    stride,
    region: { x0, y0, x1, y1 },
    // What light correction was applied. All 1.0 means the frame was
    // already neutral; a strong blue gain means it was dusk or night.
    lightGains: light.gains,
    lightCorrected: applyLight,
    meanLuminance: meanLum,
    summary: summarise(kept),
  };
}

/** Group the found objects into families and describe the scene. */
function summarise(objects) {
  if (!objects.length) {
    return { headline: 'No discrete objects found', families: {}, dominant: null };
  }
  const families = {};
  for (const o of objects) families[o.family] = (families[o.family] || 0) + 1;
  const dominant = Object.entries(families).sort((a, b) => b[1] - a[1])[0][0];
  return {
    headline: `${objects.length} object${objects.length === 1 ? '' : 's'} found`,
    families,
    dominant,
  };
}

/**
 * What is this frame MADE of? Area-weighted mix of the object families.
 * This is the "describe the picture" answer, as opposed to "here are some
 * boxes".
 */
export function sceneComposition(img, region) {
  const s = scanImage(img, region, { maxObjects: 40 });
  if (!s.ok) return s;
  const counts = {};
  for (const o of s.objects) {
    const k = o.kindKey;
    if (!counts[k]) counts[k] = { kind: o.kind, family: o.family, n: 0, areaPx: 0 };
    counts[k].n++;
    counts[k].areaPx += o.areaPx;
  }
  const list = Object.values(counts).sort((a, b) => b.areaPx - a.areaPx);
  const total = list.reduce((a, b) => a + b.areaPx, 0) || 1;
  return {
    ok: true,
    kinds: list.map((k) => ({ ...k, fraction: k.areaPx / total })),
    totalObjects: s.objects.length,
  };
}
