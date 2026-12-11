/* ============================================================
   measure.js — how big is that thing, really?

   A screenshot is a perspective projection, so the size of a shape in
   pixels is not its size in blocks. Two different quantities have to be
   kept apart, and conflating them is the classic mistake:

     ANGULAR SIZE  the angle a thing subtends at the camera. This IS
                   measurable from one frame, exactly, with no assumptions:
                       theta = 2·atan(h_px / 2f)
                   for something centred on the principal axis.

     PHYSICAL SIZE needs a distance. Distance needs a second observation
                   unless you already know where the camera is — and if
                   you did, you would already have your coordinates.

   So this module does three things in order of confidence:

     1. Always report angular size, and the implied size AT A GIVEN
        DISTANCE as a curve rather than one fake number.
     2. When the camera position IS known (from a resection fix, or a
        drawn horizon plus a known landmark), report true block size.
     3. Never guess a distance. If there is no distance, say what
        distance would be needed to make the measured size consistent
        with a block-aligned object, as a range.

   Eye height is 1.62 blocks standing (wiki-verified); the ground plane
   at distance d projects to row H/2 + f·1.62/d, which is what lets a
   drawn horizon plus a marked ground point give a distance.
   ============================================================ */

import { srgbToLinear, chromaticity, BIOMES } from './spectral.js';

/** Player eye height, standing, in blocks. */
export const EYE_HEIGHT = 1.62;

/** Minecraft block edge, in blocks. The unit everything is measured in. */
export const BLOCK = 1;

const toDeg = (r) => (r * 180) / Math.PI;

/**
 * Angular size of a rectangle drawn on the image.
 *
 * Uses the small-angle-exact form for a centred object:
 *     theta_h = 2·atan(w / 2f)
 * and reports the vertical the same way. For an object off the principal
 * axis the true angular size is slightly larger; the correction is
 * reported as `offAxisDeg` so the user knows it applies.
 */
export function angularSize(rect, focal, p) {
  const w = Math.abs(rect.x2 - rect.x1);
  const h = Math.abs(rect.y2 - rect.y1);
  if (!(w > 0) || !(h > 0)) return { ok: false, reason: 'the box has zero area' };

  const cx = p.width / 2;
  const cy = p.height / 2;
  const mx = (rect.x1 + rect.x2) / 2;
  const my = (rect.y1 + rect.y2) / 2;

  const thetaH = 2 * Math.atan(w / (2 * focal));
  const thetaV = 2 * Math.atan(h / (2 * focal));

  // How far the box centre sits off the optical axis. Size is exact only
  // at zero; elsewhere it is a lower bound.
  const offX = Math.atan((mx - cx) / focal);
  const offY = Math.atan((my - cy) / focal);
  const offAxis = Math.hypot(toDeg(offX), toDeg(offY));

  return {
    ok: true,
    widthPx: w,
    heightPx: h,
    aspect: w / h,
    thetaH: toDeg(thetaH),
    thetaV: toDeg(thetaV),
    offAxisDeg: offAxis,
    // true when the box is close enough to the axis that the centred
    // formula holds to within a percent
    centred: offAxis < 8,
  };
}

/**
 * Size in blocks as a function of distance.
 * Returned as a curve so the user sees the dependence instead of a single
 * number that hides an assumption.
 */
export function sizeVsDistance(thetaDeg, distances = [1, 2, 4, 8, 16, 32, 64, 128]) {
  const half = (thetaDeg * Math.PI) / 360;
  return distances.map((d) => ({
    distance: d,
    blocks: 2 * d * Math.tan(half),
  }));
}

/**
 * Distance to a ground point, from the horizon and the focal length.
 *
 * A point on the ground plane at distance d appears at
 *     y = cy + f · h_eye / d
 * so inverting gives d. This is exact for a flat world, which Minecraft's
 * ground plane is wherever it has not been terraformed.
 */
export function distanceToGroundPoint(y, p, eyeHeight = EYE_HEIGHT) {
  const cy = p.height / 2;
  const below = y - cy;
  if (below <= 1e-6) return { ok: false, reason: 'that point is on or above the horizon — it has no finite distance' };
  const d = (p.focal * eyeHeight) / below;
  // Sensitivity: one pixel of click error becomes this many blocks.
  const perPx = (p.focal * eyeHeight) / (below * below);
  return { ok: true, distance: d, perPx, below };
}

/**
 * True size in blocks of a marked rectangle, given the distance to it.
 */
export function trueSize(rect, focal, p, distance) {
  if (!(distance > 0)) return { ok: false, reason: 'no distance available' };
  const a = angularSize(rect, focal, p);
  if (!a.ok) return a;
  const halfH = (a.thetaH * Math.PI) / 360;
  const halfV = (a.thetaV * Math.PI) / 360;
  return {
    ok: true,
    ...a,
    distance,
    blocksWide: 2 * distance * Math.tan(halfH),
    blocksTall: 2 * distance * Math.tan(halfV),
    // Distance error propagates linearly into size error.
    blocksPerMetreError: 2 * Math.tan(halfH),
  };
}

/**
 * What distance WOULD make a measured angular size equal a plausible
 * number of blocks? This is the honest answer when distance is unknown:
 * invert the relation and show the range of block counts that fit.
 */
export function impliedBlockCounts(thetaDeg, candidates = [1, 2, 3, 4, 8, 16, 32]) {
  const half = (thetaDeg * Math.PI) / 360;
  return candidates.map((n) => ({
    blocks: n,
    distance: n / (2 * Math.tan(half)),
  }));
}

/* ------------------------------------------------------------------
   SHAPE DETECTION

   A blob is a connected region of pixels that differ from their
   surroundings. We find them with a scanline flood fill on a luminance
   mask, then measure each one's bounding box, filled area and
   rectangularity. Rectangularity is the useful discriminator: built
   structures are blocky, terrain is not.
   ------------------------------------------------------------------ */

/**
 * Detect compact blobs in a region of the image.
 *
 * @param {ImageData} img
 * @param {{x0:number,y0:number,x1:number,y1:number}} region
 * @param {{minArea?:number, threshold?:number, maxBlobs?:number}} opts
 */
/**
 * Segment a region by distance from its dominant COLOUR, not its
 * brightness.
 *
 * A green field with a brown tower in it has almost no luminance
 * contrast — grass #91BD59 sits at L 0.431 and dark oak at 0.082, and
 * global Otsu happily puts the horizon at the grass value and hands back
 * the whole field as one blob. What separates them is hue.
 *
 * So: find the dominant colour with a coarse 3-D histogram, build a
 * per-pixel distance map from it, and Otsu THAT. Background collapses to
 * one connected mass at distance ~0; objects stand out by how far their
 * colour is from the field they sit on.
 */
function colourDistanceMask(data, W, x0, y0, rw, rh) {
  // Coarse 8×8×8 histogram of sRGB, which is enough to find the mode of
  // a terrain palette without allocating anything large.
  const hist = new Uint32Array(512);
  const key = (r, g, b) => ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
  for (let y = 0; y < rh; y += 2) {
    for (let x = 0; x < rw; x += 2) {
      const i = ((y + y0) * W + (x + x0)) * 4;
      hist[key(data[i], data[i + 1], data[i + 2])]++;
    }
  }
  let modeBin = 0, modeCount = 0;
  for (let i = 0; i < 512; i++) if (hist[i] > modeCount) { modeCount = hist[i]; modeBin = i; }

  // Mean colour of the dominant bin, used as the reference.
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let y = 0; y < rh; y += 2) {
    for (let x = 0; x < rw; x += 2) {
      const i = ((y + y0) * W + (x + x0)) * 4;
      if (key(data[i], data[i + 1], data[i + 2]) === modeBin) {
        sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++;
      }
    }
  }
  const ref = n ? { r: sr / n, g: sg / n, b: sb / n } : { r: 128, g: 128, b: 128 };

  // Distance map, normalised to 0..1 by the largest distance present.
  const dist = new Float32Array(rw * rh);
  let maxD = 1;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = ((y + y0) * W + (x + x0)) * 4;
      const dr = data[i] - ref.r, dg = data[i + 1] - ref.g, db = data[i + 2] - ref.b;
      const d = Math.sqrt(dr * dr + dg * dg + db * db);
      dist[y * rw + x] = d;
      if (d > maxD) maxD = d;
    }
  }
  for (let i = 0; i < dist.length; i++) dist[i] /= maxD;

  return { dist, ref, maxD };
}

/** Otsu threshold for a normalised 0..1 signal. */
function otsu01(values) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < values.length; i++) {
    hist[Math.min(255, Math.max(0, Math.round(values[i] * 255)))]++;
  }
  let total = values.length, sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, thr = 0.5;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t / 255; }
  }
  return { thr, separable: best };
}

export function findShapes(img, region, opts = {}) {
  const { width: W, height: H, data } = img;

  /*
    Accept either corner form: {x1,y1,x2,y2} or {x0,y0,x1,y1}.
    Both circulate in the UI code, and silently reading a missing key
    gives NaN bounds, an empty pixel array, and a bogus "no shapes"
    answer that looks like a real result. Normalise once, here.
  */
  // Identify the FORM first. Per-key fallbacks are wrong here: in the
  // {x0,y0,x1,y1} spelling x1 is the far corner, and treating a missing
  // x2 as x1 collapses the region to a single column.
  const corner = ('x2' in region || 'y2' in region);
  const ax = corner ? region.x1 : region.x0;
  const ay = corner ? region.y1 : region.y0;
  const bx = corner ? region.x2 : region.x1;
  const by = corner ? region.y2 : region.y1;
  if (![ax, ay, bx, by].every(Number.isFinite)) {
    return { ok: false, reason: 'the region needs four finite coordinates', blobs: [] };
  }

  const x0 = Math.max(0, Math.floor(Math.min(ax, bx)));
  const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx)));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by)));
  const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by)));

  const rw = x1 - x0 + 1;
  const rh = y1 - y0 + 1;
  if (!(rw >= 4 && rh >= 4)) {
    return { ok: false, reason: 'the box is too small to analyse', blobs: [] };
  }

  // Luminance, and a threshold that separates edges from flat fill.
  const lum = new Float32Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = ((y + y0) * W + (x + x0)) * 4;
      lum[y * rw + x] = 0.2126 * srgbToLinear(data[i]) +
        0.7152 * srgbToLinear(data[i + 1]) +
        0.0722 * srgbToLinear(data[i + 2]);
    }
  }

  // Otsu inside the box only: the region is what the user asked about,
  // so the split should be tuned to its own histogram.
  const hist = new Uint32Array(256);
  for (let i = 0; i < lum.length; i++) hist[Math.min(255, Math.max(0, Math.round(lum[i] * 255)))]++;
  let total = lum.length, sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, thr = 0.5;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t / 255; }
  }

  const minArea = opts.minArea ?? Math.max(12, Math.round(rw * rh * 0.0015));
  const maxBlobs = opts.maxBlobs ?? 40;
  const stack = [];

  /*
    Otsu splits the histogram, but it does not tell us WHICH side is the
    object. On a frame with a big sky and a small dark building it can
    land exactly on the ground's value, so "above threshold" becomes the
    sky and both the ground and the building vanish into "below".

    So we run the extraction both ways and keep whichever polarity
    produces compact, well-formed components. That choice is made from
    the data rather than from an assumption about which is brighter.
  */
  const extract = (polarity) => {
    const mask = new Uint8Array(rw * rh);
    for (let i = 0; i < lum.length; i++) {
      mask[i] = polarity > 0 ? (lum[i] > thr ? 1 : 0) : (lum[i] <= thr ? 1 : 0);
    }
    return components(mask, rw, rh, { minArea, maxBlobs, x0, y0, W, data });
  };

  const bright = extract(+1);
  const dark = extract(-1);

  /*
    Luminance alone is not enough. Build a second mask from colour
    distance to the dominant colour and extract that too, so a brown
    building on green grass is separable even when the two have almost
    identical brightness.
  */
  const seg = colourDistanceMask(data, W, x0, y0, rw, rh);
  const colourThr = otsu01(seg.dist).thr;
  const colourMask = new Uint8Array(rw * rh);
  for (let i = 0; i < seg.dist.length; i++) colourMask[i] = seg.dist[i] > colourThr ? 1 : 0;
  const colourful = components(colourMask, rw, rh, { minArea, maxBlobs, x0, y0, W, data });

  /*
    Pick the polarity that found better-shaped things.

    "Better" means larger filled fraction of its bounding box, averaged,
    weighted by area: a Minecraft face fills its box, so the polarity
    that yields blocky components is the one that isolated objects
    rather than the background. If neither finds anything we return the
    one with more blobs so the caller still gets an honest empty result
    with a reason.
  */
  const score = (set) => {
    if (!set.length) return -1;
    let num = 0, den = 0;
    for (const b of set) {
      const w = Math.sqrt(b.areaPx);
      num += blockLikeness(b) * w;
      den += w;
    }
    return num / den;
  };

  /*
    A horizontal sky band fills its bounding box perfectly, so raw
    rectangularity alone prefers exactly the wrong thing. What a built
    object has instead is a block-like proportion: an aspect ratio near
    a small whole number, and a size large enough to be a real face
    rather than an antialiased seam.
  */
  const blockLikeness = (b) => {
    if (b.areaPx < 80) return 0;
    const a = Math.max(b.aspect, 1 / b.aspect);
    const ratios = [1, 2, 3, 4, 5, 0.5, 1 / 3, 0.25];
    let d = Infinity;
    for (const r of ratios) d = Math.min(d, Math.abs(Math.log(a / r)));
    const ratioFit = Math.exp(-((d / 0.45) ** 2));
    return b.rectangularity * ratioFit;
  };

  /*
    Strip the background before scoring.

    Without this, the largest component is always the field the object is
    standing on, and since the score is area-weighted that field wins
    every time — producing a confident measurement of the entire
    landscape. A background is: touching two or more edges, OR covering
    most of the region. An object is neither.
  */
  const foreground = (set) => set.filter((b) => b.borderSides < 2 && b.fillsRegion < 0.55);

  const candidates = [
    { name: 'bright', set: foreground(bright), score: score(foreground(bright)) },
    { name: 'dark', set: foreground(dark), score: score(foreground(dark)) },
    { name: 'colour', set: foreground(colourful), score: score(foreground(colourful)) },
  ];
  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0].set;
  const brightScore = candidates[0].score;

  /*
    Drop the bands. Anything whose aspect is beyond 6:1 is not a face or
    a wall; it is sky, a horizon smear, or a HUD rule. Keeping them
    would let a scan "succeed" with nothing but background.
  */
  const shapes = chosen.filter((b) => {
    const a = Math.max(b.aspect, 1 / b.aspect);
    return a <= 6 && b.areaPx >= minArea;
  });
  const kept = shapes.length ? shapes : chosen;

  kept.sort((a, b) => blockLikeness(b) * Math.sqrt(b.areaPx) - blockLikeness(a) * Math.sqrt(a.areaPx));
  return {
    ok: true,
    blobs: kept.slice(0, maxBlobs),
    threshold: chosen === colourful ? colourThr : thr,
    polarity: candidates[0].name,
    polarityScore: candidates[0].score,
    counts: { bright: bright.length, dark: dark.length, colour: colourful.length },
    referenceColour: seg.ref,
    region: { x0, y0, x1, y1 },
  };
}

/**
 * Connected-component scan over a binary mask.
 * Iterative, because recursion would blow the stack on a large region.
 */
function components(mask, rw, rh, o) {
  const { minArea, x0, y0, W, data } = o;
  const seen = new Uint8Array(rw * rh);
  const out = [];
  const stack = [];

  for (let sy = 0; sy < rh; sy++) {
    for (let sx = 0; sx < rw; sx++) {
      const idx = sy * rw + sx;
      if (seen[idx] || !mask[idx]) continue;

      let area = 0;
      let bMinX = sx, bMaxX = sx, bMinY = sy, bMaxY = sy;
      let sumR = 0, sumG = 0, sumB = 0;
      stack.length = 0;
      stack.push(idx);
      seen[idx] = 1;

      while (stack.length) {
        const cur = stack.pop();
        const cy = (cur / rw) | 0;
        const cx = cur - cy * rw;
        area++;
        if (cx < bMinX) bMinX = cx;
        if (cx > bMaxX) bMaxX = cx;
        if (cy < bMinY) bMinY = cy;
        if (cy > bMaxY) bMaxY = cy;

        const pi = ((cy + y0) * W + (cx + x0)) * 4;
        sumR += data[pi]; sumG += data[pi + 1]; sumB += data[pi + 2];

        // 4-connected: correct for a block silhouette.
        if (cx > 0 && !seen[cur - 1] && mask[cur - 1]) { seen[cur - 1] = 1; stack.push(cur - 1); }
        if (cx < rw - 1 && !seen[cur + 1] && mask[cur + 1]) { seen[cur + 1] = 1; stack.push(cur + 1); }
        if (cy > 0 && !seen[cur - rw] && mask[cur - rw]) { seen[cur - rw] = 1; stack.push(cur - rw); }
        if (cy < rh - 1 && !seen[cur + rw] && mask[cur + rw]) { seen[cur + rw] = 1; stack.push(cur + rw); }
      }

      if (area < minArea) continue;

      const bw = bMaxX - bMinX + 1;
      const bh = bMaxY - bMinY + 1;
      const mean = { r: sumR / area, g: sumG / area, b: sumB / area };

      /*
        How many sides of the region does this component touch?
        A background field runs off every edge of the frame; a discrete
        object sits inside it. This is the cheapest reliable way to tell
        them apart without knowing what the object looks like.
      */
      const sides = (bMinX === 0 ? 1 : 0) + (bMaxX === rw - 1 ? 1 : 0) +
                    (bMinY === 0 ? 1 : 0) + (bMaxY === rh - 1 ? 1 : 0);

      out.push({
        x1: bMinX + x0, y1: bMinY + y0,
        x2: bMaxX + x0, y2: bMaxY + y0,
        borderSides: sides,
        fillsRegion: area / (rw * rh),
        widthPx: bw,
        heightPx: bh,
        areaPx: area,
        // Filled fraction of the bounding box. A Minecraft block face is
        // near 1.0; a tree or a hill is much lower.
        rectangularity: area / (bw * bh),
        aspect: bw / bh,
        mean: { r: Math.round(mean.r), g: Math.round(mean.g), b: Math.round(mean.b) },
        chroma: chromaticity(mean.r, mean.g, mean.b),
      });
    }
  }
  return out;
}

/**
 * Which biome does a blob's colour match best? A crude nearest-tint test,
 * used only to describe a shape ("this looks like oak planks"), never to
 * claim a position.
 */
export function describeColour(mean) {
  const ch = chromaticity(mean.r, mean.g, mean.b);
  let best = null;
  let bestD = Infinity;
  for (const b of BIOMES) {
    const t = parseInt(b.hex.slice(1), 16);
    const c = chromaticity((t >> 16) & 255, (t >> 8) & 255, t & 255);
    const d = Math.hypot(ch.r - c.r, ch.g - c.g, ch.b - c.b);
    if (d < bestD) { bestD = d; best = b; }
  }
  return {
    nearestTint: best ? { key: best.key, label: best.label, hex: best.hex } : null,
    distance: bestD,
    confident: bestD < 0.03,
  };
}

/**
 * The full measurement read-out for one marked box.
 *
 * This is the function the UI calls, and the one the tests pin.
 */
export function measureBox(rect, p, opts = {}) {
  const ang = angularSize(rect, p.focal, p);
  if (!ang.ok) return ang;

  const out = {
    ok: true,
    angular: ang,
    focal: p.focal,
    fovH: (2 * Math.atan(p.width / (2 * p.focal)) * 180) / Math.PI,
    fovV: (2 * Math.atan(p.height / (2 * p.focal)) * 180) / Math.PI,
  };

  // If the box sits on the ground and we know the eye height, we can get
  // a distance without any landmark at all.
  const bottomY = Math.max(rect.y1, rect.y2);
  const gy = distanceToGroundPoint(bottomY, p, opts.eyeHeight ?? EYE_HEIGHT);
  out.groundDistance = gy;

  if (gy.ok) {
    out.atGround = true;
    const t = trueSize(rect, p.focal, p, gy.distance);
    if (t.ok) {
      out.atGroundSize = {
        distance: t.distance,
        blocksWide: t.blocksWide,
        blocksTall: t.blocksTall,
        // one pixel of slop in where you clicked the base becomes this
        blocksPerPx: t.blocksPerMetreError * gy.perPx,
      };
      // Snap to the nearest sensible block count and say how close it is.
      const candidate = Math.round(t.blocksTall);
      if (candidate >= 1) {
        out.snap = {
          blocks: candidate,
          residual: Math.abs(t.blocksTall - candidate),
          // within 12% of a whole number of blocks is a real match
          plausible: Math.abs(t.blocksTall - candidate) / candidate < 0.12,
        };
      }
    }
  } else {
    out.atGround = false;
    out.groundReason = gy.reason;
  }

  // Always give the curve, so a number is never presented without its
  // dependence on the unknown.
  out.scaling = sizeVsDistance(ang.thetaV);
  out.implied = impliedBlockCounts(ang.thetaV);

  return out;
}
