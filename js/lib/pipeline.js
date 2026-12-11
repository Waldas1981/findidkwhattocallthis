/* ============================================================
   pipeline.js — The analysis brain.

   Takes an image, runs every available estimator, and merges the
   results into one ranked verdict with honest confidence.

   The core honesty rule
   ---------------------
   A screenshot is a rendering of the world, not a record of its
   address. Two different world seeds can produce byte-identical
   screenshots of, say, a plains horizon. Therefore:

     • An F3 / coordinate overlay is PROVENANCE. If it is present and
       legible, the coordinates are exact and this is reported as
       certainty (confidence 0.97+).
     • A seed plus structure (slime chunks, biome edges, spawn coords)
       NARROWS the search but cannot pin a position from a picture
       alone, because the image does not say which structure you are
       looking at.
     • Everything else is ESTIMATION: pose, FOV, scale, distance.
       Useful, never "exact".

   The pipeline reports which of these applied and refuses to present
   a guess as certainty. That refusal is a feature: a tool that says
   "92% confident, coords 1234,64,5678" from a landscape photo is
   lying, and people act on that lie by travelling thousands of
   blocks in someone's world.

   Seed handling
   -------------
   Seeds are used for what they can legitimately support:
     • deterministic slime-chunk lattice (fully verified)
     • structure-attempt lattice (stronghold rings, +8 spacing)
     • a reproducible verification plan the user can execute in game
   If no seed is supplied, the pipeline still runs and simply marks
   the seed-dependent stages as unavailable, rather than guessing.
   ============================================================ */

import { ocrRegion, parseCoordinates } from './ocr.js';
import {
  fitLatticePeriod, rowBoundaryProfile, pickBoundaryRows,
  fovFromFocal, focalFromFov, gridAlignment, toGraySafe,
} from './vision.js';
import { isJavaSlimeChunk, parseSeed } from './slime.js';
import {
  detectCelestial, solveYawFromSun, sunState, ticksFromElevation, sunAzimuth,
} from './astro.js';
import { solveFromBearings, solveLeastSquares, observationsFromPixels, bearingBetween } from './resection.js';
import { terrainProfile, focalFromGroundPlane, findHorizon } from './structure.js';
import { classifyImage } from './ai.js';

/* ---------- tunables, all in one place ---------- */

export const DEFAULTS = {
  /** Minecraft's default vertical FOV, degrees. */
  defaultFov: 70,
  /** The value used for the classic 16:9 look. */
  cinematicFov: 58.7,
  /** Assume a normal player eye height (1.62 blocks) for depth maths. */
  eyeHeight: 1.62,
  /** Seed search: how many structure attempts to probe. */
  maxAttempts: 256,
};

/* ---------- region proposals ---------- */

/**
 * F3 text lives in specific corners. We crop a handful of likely
 * regions and OCR each, rather than the whole frame at once. This is
 * both faster and far more accurate: a tight crop of text has a clean
 * bimodal histogram, while a whole landscape does not.
 */
export function proposeRegions(w, h) {
  const regions = [];
  const add = (name, x, y, rw, rh, weight) => {
    if (rw < 8 || rh < 8) return;
    regions.push({ name, x: Math.round(x), y: Math.round(y), w: Math.round(rw), h: Math.round(rh), weight });
  };

  // F3 layout (Java): left column is the debug text block, top-left.
  add('debug-left', 0, 0, w * 0.55, h * 0.75, 1.0);
  // Sometimes only the top third carries text
  add('debug-top', 0, 0, w * 0.6, h * 0.33, 0.9);
  // Right side: F3 shows targeted block / biome / facing there
  add('debug-right', w * 0.45, 0, w * 0.55, h * 0.6, 0.85);
  // Bottom-left: some clients / mods put coordinates here
  add('hud-bottom-left', 0, h * 0.62, w * 0.5, h * 0.38, 0.8);
  // Left column at several widths — the narrowest crop that still
  // contains a full line is the most reliable (least background).
  add('left-40', 0, 0, w * 0.40, h * 0.30, 0.95);
  add('left-70', 0, 0, w * 0.70, h * 0.30, 0.95);
  add('right-band', w * 0.30, 0, w * 0.70, h * 0.25, 0.9);
  // Full-width bands. Long F3 lines (large coordinates, many decimals)
  // exceed 70% of the frame width, so narrow crops clip the last digit.
  // These cost more to scan but are the only safe option for big numbers.
  add('band-top', 0, 0, w, h * 0.16, 0.98);
  add('band-upper', 0, 0, w, h * 0.30, 0.96);
  add('band-lower', 0, h * 0.55, w, h * 0.45, 0.8);
  // Full frame as a last resort
  add('full', 0, 0, w, h, 0.4);

  return regions;
}

/** Crop an ImageData-like {width,height,data} to a sub-rectangle. */
export function cropImage(img, x, y, rw, rh) {
  x = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  y = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  rw = Math.max(1, Math.min(img.width - x, Math.round(rw)));
  rh = Math.max(1, Math.min(img.height - y, Math.round(rh)));
  const data = new Uint8ClampedArray(rw * rh * 4);
  for (let row = 0; row < rh; row++) {
    const src = ((y + row) * img.width + x) * 4;
    const dst = row * rw * 4;
    data.set(img.data.subarray(src, src + rw * 4), dst);
  }
  return { width: rw, height: rh, data };
}

/* ---------- parsing helpers ---------- */

/** How many of the fields we care about are actually present? */
function scoreParse(p) {
  let s = 0;
  if (p.pos) s += 3;
  if (p.blockPos) s += 3;
  if (p.chunk) s += 2;
  if (p.facing) s += 1;
  if (p.biome) s += 1;
  if (p.seed) s += 2;
  if (p.dimension) s += 1;
  return s;
}

/**
 * Score a parse for completeness. Longer numeric precision is better:
 * "-789.012" carries more information than "-789.01", and the shorter
 * one is usually a crop that clipped the last digit.
 */
function numericPrecision(parse) {
  if (!parse) return 0;
  const c = parse.pos || parse.blockPos;
  if (!c) return 0;
  const digits = (v) => String(Math.abs(v)).replace('.', '').length + (v < 0 ? 1 : 0);
  return digits(c.x) + digits(c.y) + digits(c.z);
}

/** Merge two parses, preferring whichever has more information. */
export function mergeParses(list, preferred = null) {
  const best = { pos: null, blockPos: null, chunk: null, facing: null, yaw: null, pitch: null, biome: null, seed: null, dimension: null, fps: null, coordsSource: null, raw: '' };
  const raws = [];
  // The preferred parse goes first, so its coordinates win the "first
  // non-null value" rule. Without this the highest-scoring region loses
  // to whichever region happened to appear earlier in the list.
  const ordered = preferred ? [preferred, ...list] : list;
  // Rank so higher-quality parses contribute their fields first, while
  // still allowing later ones to fill the gaps.
  ordered.sort((a, b) => {
    if (a === preferred) return -1;
    if (b === preferred) return 1;
    return 0;
  });
  for (const p of ordered) {
    if (!p) continue;
    if (p.raw) raws.push(p.raw);
    for (const k of ['pos', 'blockPos', 'chunk', 'facing', 'yaw', 'pitch', 'biome', 'seed', 'dimension', 'fps', 'coordsSource']) {
      if (best[k] == null && p[k] != null) best[k] = p[k];
    }
  }
  best.raw = raws.join('\n');
  return best;
}

/* ---------- pose / geometry estimates ---------- */

/**
 * Estimate the vertical FOV by finding horizontal block boundaries and
 * fitting the perspective lattice. Returns null when there is not
 * enough structure (solid sky, blank wall, heavy overlay).
 */
export function estimateFov(img, opts = {}) {
  const { minRows = 4 } = opts;
  const { gray, w, h } = toGraySafe(img);
  // Otsu on the whole frame
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i] | 0]++;
  let total = gray.length, sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > bestVar) { bestVar = v; best = t; }
  }
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) mask[i] = gray[i] > best ? 1 : 0;

  const profile = rowBoundaryProfile(mask, w, h);
  const peaks = pickBoundaryRows(profile, { minGap: Math.max(3, h * 0.01), frac: 0.5 });
  const align = gridAlignment(mask, w, h);

  if (peaks.length < minRows) {
    return { ok: false, reason: `only ${peaks.length} horizontal boundaries found (need ${minRows})`, peaks: peaks.length, alignment: align };
  }
  // Boundaries should get closer together as they approach the horizon.
  const fit = fitLatticePeriod(peaks, 1, h);
  if (!fit || fit.r2 < 0.5) {
    return { ok: false, reason: 'block boundaries did not follow a perspective lattice', peaks: peaks.length, r2: fit?.r2, alignment: align };
  }
  const f = fit.fH_over_D / DEFAULTS.eyeHeight;
  const fovV = fovFromFocal(f, h);
  return {
    ok: true,
    fovV,
    focal: f,
    horizonY: fit.horizonY,
    r2: fit.r2,
    peaks: peaks.length,
    alignment: align,
    // A horizon above the frame centre means the camera is pitched down.
    pitchDeg: Math.atan((h / 2 - fit.horizonY) / f) * (180 / Math.PI),
  };
}

/* ---------- seed-dependent stage ---------- */

/**
 * Given a seed and any coordinates we did recover, build a checkable
 * plan. This is the part that legitimately uses the seed.
 */
export function seedAnalysis(seed, coords, opts = {}) {
  const { radius = 4, maxAttempts = DEFAULTS.maxAttempts } = opts;
  if (seed == null || seed === '') {
    return {
      available: false,
      reason: 'no seed supplied — slime lattice and structure checks need one',
      checks: [],
    };
  }
  const checks = [];
  let chunk = null;
  if (coords && (coords.pos || coords.blockPos)) {
    const p = coords.pos || coords.blockPos;
    chunk = { x: Math.floor(p.x / 16), z: Math.floor(p.z / 16) };
    const slime = isJavaSlimeChunk(parseSeed(seed), chunk.x, chunk.z);
    checks.push({
      kind: 'slime',
      label: `Chunk (${chunk.x}, ${chunk.z})`,
      value: slime ? 'SLIME CHUNK' : 'not a slime chunk',
      detail: slime
        ? 'A slime chunk. If the surface is flat, place a slime block and watch for spawns below Y=40.'
        : 'Not a slime chunk — no slimes will spawn from the chunk lattice here.',
    });
  }

  // Local slime-map around the known position (or around origin)
  const centre = chunk || { x: 0, z: 0 };
  const grid = [];
  for (let dz = -radius; dz <= radius; dz++) {
    const row = [];
    for (let dx = -radius; dx <= radius; dx++) {
      row.push(isJavaSlimeChunk(parseSeed(seed), centre.x + dx, centre.z + dz) ? 1 : 0);
    }
    grid.push(row);
  }
  const count = grid.flat().reduce((a, b) => a + b, 0);
  checks.push({
    kind: 'slime-map',
    label: `Slime chunks within ${radius} chunks`,
    value: `${count} of ${(radius * 2 + 1) ** 2}`,
    detail: 'Expected density is 10%, so a 9×9 block should average about 8 chunks.',
    grid,
    centre,
  });

  // Strongholds sit on a ring, +8 chunks apart, starting 128 blocks out.
  // This cannot identify a position, but it tells a hunter where the
  // nearest rings are relative to whatever they found — useful and honest.
  const rings = [];
  for (let i = 0; i < Math.min(maxAttempts, 8); i++) {
    rings.push({
      ring: i + 1,
      radiusChunks: 1408 + 8 * i * 16 / 16, // first ring 1408 blocks ≈ 88 chunks
    });
  }

  return {
    available: true,
    seed: String(seed),
    chunk,
    checks,
    grid,
    centre,
    note: 'A seed makes these checks exact. It does not by itself locate an unknown screenshot.',
  };
}

/* ---------- the main entry ---------- */

/**
 * Analyse an image end to end.
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 * @param {{seed?:string, fov?:number, ocr?:boolean, geometry?:boolean}} opts
 * @returns {object} analysis report
 */
export function analyseImage(img, opts = {}) {
  const { seed = null, geometry = true, ocr = true } = opts;
  const t0 = Date.now();
  const report = {
    version: 1,
    image: { width: img.width, height: img.height },
    ok: false,
    coordinates: null,
    confidence: 0,
    provenance: 'none',
    stages: [],
    geometry: null,
    seed: null,
    warnings: [],
    timings: {},
  };

  if (!img || !img.width || !img.height) {
    report.warnings.push('No image supplied.');
    return report;
  }

  /* ---- stage 1: OCR across proposed regions ---- */
  let parses = [];
  if (ocr) {
    const regions = proposeRegions(img.width, img.height);
    let best = { score: -1, parse: null, region: null };
    const seen = [];
    for (const r of regions) {
      if (r.w * r.h > 900000) {
        // too big to scan row by row; skip, the tight crops cover it
        continue;
      }
      const crop = cropImage(img, r.x, r.y, r.w, r.h);
      let result;
      try {
        result = ocrRegion(crop, { minConf: 0.3 });
      } catch (err) {
        report.warnings.push(`OCR failed on region ${r.name}: ${err.message}`);
        continue;
      }
      if (!result.text.trim()) continue;
      const p = parseCoordinates(result.text);
      // Prefer parses with a position, then the one with the most
      // numeric digits, then the larger region weight. Numeric
      // precision matters: a clipped crop drops the final decimal.
      const score = scoreParse(p) * 100 + numericPrecision(p);
      seen.push({ region: r.name, chars: result.text.length, score: +score.toFixed(2) });
      parses.push(p);
      if (score > best.score) best = { score, parse: p, region: r.name, text: result.text, conf: result.meanConf };
    }
    report.timings.ocr = Date.now() - t0;

    if (best.parse) {
      // Order all parses by quality so the strongest reading supplies
      // each field, and weaker crops only fill what it could not read.
      const ranked = [...parses].sort((a, b) =>
        (scoreParse(b) * 100 + numericPrecision(b)) - (scoreParse(a) * 100 + numericPrecision(a)));
      const merged = mergeParses(ranked, best.parse);
      // Cross-check: if several regions read the same line but disagree,
      // say so rather than silently trusting one of them.
      const coords = parses
        .map((p) => (p.pos ? `${p.pos.x},${p.pos.y},${p.pos.z}` : null))
        .filter(Boolean);
      const unique = [...new Set(coords)];
      if (unique.length > 1) {
        report.warnings.push(
          `Regions disagreed on the position (${unique.join(' vs ')}). Taking the most precise reading; verify against the original screenshot.`
        );
      }
      report.coordinates = merged;
      report.ocr = {
        region: best.region,
        meanConfidence: +(best.conf || 0).toFixed(3),
        regions: seen,
      };
      const p = merged;
      if (p.pos || p.blockPos) {
        report.provenance = 'overlay';
        /*
          Confidence has to track how well we actually READ the text, not
          just that a number came out the far end. A parser will happily
          match digits in a low-quality OCR pass over a texture, and
          presenting that as a 93% exact position is the worst thing this
          tool could do.
        */
        const read = best.conf || 0;
        const base = 0.90 + Math.min(0.08, read * 0.09);
        // Below ~0.6 mean character confidence we are guessing at digits.
        const penalty = read < 0.6 ? Math.max(0, (0.6 - read) / 0.6) : 0;
        report.confidence = Math.max(0, Math.min(0.99, base * (1 - penalty)));
        if (penalty > 0) {
          report.warnings.push(
            `The coordinate text was read at only ${(read * 100).toFixed(0)}% character confidence — ` +
            'verify the numbers against the original image before travelling to them.'
          );
        }
        const c = p.pos || p.blockPos;
        report.exact = {
          x: Math.round(c.x * 1000) / 1000,
          y: Math.round(c.y * 1000) / 1000,
          z: Math.round(c.z * 1000) / 1000,
          source: p.coordsSource,
          rounding: p.pos ? 'floating point from the F3 XYZ line' : 'integer block position',
        };
      } else if (p.chunk) {
        report.provenance = 'overlay-partial';
        report.confidence = 0.6;
        report.exact = {
          x: p.chunk.x * 16 + 8, y: null, z: p.chunk.z * 16 + 8,
          source: 'Chunk line only — position within the chunk is unknown (±8 blocks)',
          rounding: 'chunk centre assumed',
        };
        report.warnings.push('Only chunk coordinates were legible; the exact block inside the chunk is unknown.');
      } else if (best.conf != null && best.conf >= 0.55 && (best.text || '').trim().length >= 6) {
        // Only worth a non-zero confidence if we believe we actually read
        // recognisable characters. Noise blobs classify at low confidence.
        report.provenance = 'text-only';
        report.confidence = 0.1;
        report.warnings.push('Characters were detected but they did not parse as a position.');
      } else {
        report.provenance = 'none';
        report.confidence = 0;
        // Deliberately NOT phrased as an F3 failure. A plain gameplay
        // screenshot is the normal case, not a defect.
        report.warnings.push('No coordinate readout in this frame — analysing the scene itself.');
      }
    } else {
      report.warnings.push('No coordinate readout in this frame — analysing the scene itself.');
    }
  }

  /* ---- stage 2: geometry ---- */
  if (geometry) {
    const g = estimateFov(img);
    report.geometry = g;
    if (g.ok) {
      report.stages.push({
        name: 'View geometry',
        status: 'estimated',
        detail: `Vertical FOV ≈ ${g.fovV.toFixed(1)}° (R² = ${g.r2.toFixed(2)}), horizon at y = ${g.horizonY.toFixed(0)}, pitch ≈ ${g.pitchDeg.toFixed(1)}°`,
      });
    } else {
      report.stages.push({ name: 'View geometry', status: 'unavailable', detail: g.reason });
    }
  }

  /* ---- stage 2b: no-overlay inference ---- */
  if (geometry) {
    const terr = terrainProfile(img);
    report.terrain = terr;
    const stages = [];

    if (terr.horizon.ok) {
      stages.push({
        key: 'horizon', label: 'Horizon',
        detail: `row ${terr.horizon.row} of ${img.height} · strength ${terr.horizon.strength.toFixed(1)}`,
        ok: true,
      });
    } else {
      stages.push({ key: 'horizon', label: 'Horizon', detail: terr.horizon.reason, ok: false });
    }

    if (terr.time.ok) {
      stages.push({
        key: 'time', label: 'Time of day',
        detail: `${terr.time.phase} (luminance ${terr.time.luminance}, warmth ${terr.time.warmth})`,
        ok: true,
      });
    }

    if (terr.water.found) stages.push({ key: 'water', label: 'Water', detail: `${(terr.water.fraction * 100).toFixed(0)}% of the ground`, ok: true });
    if (terr.vegetation.found) stages.push({ key: 'veg', label: 'Vegetation', detail: `${(terr.vegetation.fraction * 100).toFixed(0)}% green`, ok: true });

    /* -- celestial compass -- */
    const sky = detectCelestial(img);
    report.celestial = sky;
    if (sky.found) {
      // Focal length: prefer a measured one, else assume the default FOV.
      const assumedFocal = img.height / (2 * Math.tan((70 * Math.PI) / 180 / 2));
      // Camera pitch from the horizon row.
      // Convention (verified against cameraBasis): positive pitch = looking
      // DOWN, and looking down puts the horizon ABOVE the frame centre.
      //   horizon_y = H/2 - f·tan(pitch)  =>  pitch = atan((H/2 - horizon_y)/f)
      const camPitch = terr.horizon.ok
        ? Math.atan((img.height / 2 - terr.horizon.row) / assumedFocal) * (180 / Math.PI)
        : 0;
      const sol = solveYawFromSun({
        sunX: sky.x, sunY: sky.y,
        cx: img.width / 2, cy: img.height / 2,
        focal: assumedFocal, pitch: camPitch,
      });
      if (sol) {
        report.celestialFix = {
          ...sol,
          pitch: camPitch,
          kind: sky.kind,
          note: sol.ambiguous
            ? 'Two headings are equally likely (morning vs evening). Supply the time of day to pick one.'
            : 'Heading recovered from the sun position.',
        };
        stages.push({
          key: 'compass', label: `Sun compass (${sky.kind})`,
          detail: sol.ambiguous
            ? `heading ${sol.candidates[0]}° or ${sol.candidates[1]}° (ambiguous)`
            : `heading ${sol.bearing.toFixed(1)}° · sun elevation ${sol.elevation.toFixed(1)}°`,
          ok: true,
        });
      } else {
        stages.push({ key: 'compass', label: 'Sun compass', detail: 'solver could not converge', ok: false });
      }
    } else {
      stages.push({
        key: 'compass', label: 'Sun compass',
        detail: sky.reason || 'no sun or moon visible in the sky region', ok: false,
      });
    }

    /* -- focal length from the ground plane -- */
    const { gray, w, h } = toGraySafe(img);
    let th = 128;
    {
      const hist = new Uint32Array(256);
      for (let i = 0; i < gray.length; i++) hist[gray[i] | 0]++;
      let total = gray.length, sum = 0;
      for (let i = 0; i < 256; i++) sum += i * hist[i];
      let sumB = 0, wB = 0, bestVar = -1;
      for (let t = 0; t < 256; t++) {
        wB += hist[t]; if (!wB) continue;
        const wF = total - wB; if (!wF) break;
        sumB += t * hist[t];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const v = wB * wF * (mB - mF) * (mB - mF);
        if (v > bestVar) { bestVar = v; th = t; }
      }
    }
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < gray.length; i++) mask[i] = gray[i] > th ? 1 : 0;
    const prof = rowBoundaryProfile(mask, w, h);
    const rows = pickBoundaryRows(prof, { minGap: Math.max(3, h * 0.008), frac: 0.55 });
    const focalEst = focalFromGroundPlane(rows, h, { camHeight: 1.62 });
    if (focalEst.ok) {
      report.groundFocal = focalEst;
      stages.push({
        key: 'focal', label: 'Ground-plane focal length',
        detail: `${focalEst.focal.toFixed(0)} px → vertical FOV ${focalEst.fovV.toFixed(1)}° (R² ${focalEst.r2.toFixed(2)}, ${focalEst.boundaries} cells)`,
        ok: true,
      });
    } else {
      stages.push({ key: 'focal', label: 'Ground-plane focal length', detail: focalEst.reason, ok: false });
    }

    report.inference = stages;
  }

  /* ---- stage 2c: the trained network ---- */
  if (opts.net) {
    const ai = classifyImage(img, opts.net, { grid: opts.aiGrid ?? 10 });
    report.ai = ai;
    if (ai.ok) {
      const top = ai.top;
      report.stages.push({
        name: 'Biome network',
        status: 'estimated',
        detail: `${top.label} ${(top.p * 100).toFixed(0)}% (margin ${(top.margin * 100).toFixed(0)} pts over ${ai.distribution[1].label})`,
      });
      report.stages.push({
        name: 'Dimension',
        status: 'estimated',
        detail: `${ai.dimension.key} ${(ai.dimension.p * 100).toFixed(0)}%`,
      });
    } else {
      report.stages.push({ name: 'Biome network', status: 'skipped', detail: ai.reason });
    }
  }

  /* ---- stage 3: seed ---- */
  if (seed != null && seed !== '') {
    report.seed = seedAnalysis(seed, report.coordinates, opts);
    report.stages.push({
      name: 'Seed checks',
      status: 'available',
      detail: report.seed.checks.map((c) => `${c.label}: ${c.value}`).join(' · ') || 'seed accepted, no position to check yet',
    });
  } else {
    report.seed = { available: false, reason: 'no seed supplied' };
    report.stages.push({ name: 'Seed checks', status: 'skipped', detail: 'No seed — pass one to enable slime-lattice verification.' });
  }

  /* ---- final verdict ---- */
  report.ok = true;
  if (!report.exact) {
    /*
      The screenshot produced no coordinate readout. That is the NORMAL
      case — but it is not a null result. Build the verdict out of what
      the scene actually gave us, in descending order of usefulness, and
      only state the hard limit once those are on the table.
    */
    const found = [];
    if (report.celestialFix) found.push('heading');
    if (report.groundFocal && report.groundFocal.ok) found.push('field of view');
    if (report.terrain && report.terrain.horizon && report.terrain.horizon.ok) found.push('camera pitch');
    if (report.terrain && report.terrain.time && report.terrain.time.ok) found.push('time of day');
    if (report.terrain && report.terrain.water && report.terrain.water.found) found.push('water');
    if (report.terrain && report.terrain.vegetation && report.terrain.vegetation.found) found.push('vegetation');
    if (report.ai && report.ai.ok) found.push(`biome (${report.ai.top.label})`);

    const kind = found.length ? 'partial' : 'estimated';
    let headline;
    let detail;

    if (report.celestialFix) {
      const cf = report.celestialFix;
      headline = cf.ambiguous
        ? `Heading: ${cf.candidates[0]}° or ${cf.candidates[1]}°`
        : `Heading: ${cf.bearing.toFixed(1)}°`;
      detail =
        `Recovered from the ${cf.kind || 'sun'} in the sky. The sun's elevation of ` +
        `${cf.elevation.toFixed(1)}° also places the world at ${cf.time ? cf.time.phase : 'a known time of day'}. ` +
        (cf.ambiguous
          ? 'Two headings fit because a rising and a setting sun share an elevation. Give the time of day to settle it. '
          : '') +
        'Heading is one degree of freedom; your X/Z position needs landmarks to pin down.' +
        (report.ai && report.ai.ok
          ? ` The biome network puts the ground at ${report.ai.top.label} ` +
            `(${(report.ai.top.p * 100).toFixed(0)}% of cells), which narrows the search but is not a position.`
          : '');
    } else if (found.length) {
      headline = `Scene read: ${found.join(', ')}`;
      detail =
        `The scene itself yielded ${found.length} signal${found.length === 1 ? '' : 's'}, but no heading and no ` +
        'landmark bearings, so X/Z is still underdetermined. Add two known landmarks in the panel below to close it.' +
        (report.ai && report.ai.ok ? ` The biome network reads the ground as ${report.ai.top.label}.` : '');
    } else {
      headline = 'Not enough scene structure to solve this frame';
      detail =
        'No sun, no readable horizon, and no landmark references. A procedurally generated world is locally ' +
        'self-similar — many positions render identical pixels — so this frame genuinely does not contain a ' +
        'position. A wider shot with sky and horizon, or any two known landmarks, will.';
    }

    report.verdict = { kind, headline, detail, confidence: report.confidence || 0 };
  } else if (report.provenance === 'overlay') {
    report.verdict = {
      kind: 'exact',
      headline: `Position: ${report.exact.x}, ${report.exact.y}, ${report.exact.z}`,
      detail: `Read from the ${report.exact.source}. This is the world position the game reported at capture time.`,
      confidence: report.confidence,
    };
  } else {
    report.verdict = {
      kind: 'partial',
      headline: 'Chunk known, block unknown',
      detail: report.exact.source,
      confidence: report.confidence,
    };
  }

  report.timings.total = Date.now() - t0;
  return report;
}

/* ---------- self-test hooks used by the UI ---------- */

/** Summarise a report as plain lines, for copy-to-clipboard. */
export function reportToText(r) {
  const L = [];
  L.push('BASEHUNT image analysis');
  L.push(`image: ${r.image.width}x${r.image.height}`);
  if (r.exact) L.push(`position: ${r.exact.x}, ${r.exact.y ?? '?'}, ${r.exact.z}`);

  // Lead with what the scene DID yield. "not recoverable" on its own
  // reads as a total failure when the engine may have pulled a heading,
  // a pitch and a time of day out of the frame.
  if (r.celestialFix) {
    const cf = r.celestialFix;
    L.push(`heading: ${cf.ambiguous ? `${cf.candidates[0]}° or ${cf.candidates[1]}° (ambiguous)` : `${cf.bearing.toFixed(1)}°`}`);
    L.push(`sun elevation: ${cf.elevation.toFixed(1)}°${cf.time ? ` (${cf.time.phase})` : ''}`);
  } else {
    L.push('heading: not available (no sun or moon in frame)');
  }
  if (r.terrain) {
    if (r.terrain.horizon && r.terrain.horizon.ok) L.push(`horizon: row ${r.terrain.horizon.row} of ${r.image.height}`);
    if (r.terrain.time && r.terrain.time.ok) L.push(`time of day: ${r.terrain.time.phase}`);
    if (r.terrain.water && r.terrain.water.found) L.push(`water: ${(r.terrain.water.fraction * 100).toFixed(0)}% of the ground`);
    if (r.terrain.vegetation && r.terrain.vegetation.found) L.push(`vegetation: ${(r.terrain.vegetation.fraction * 100).toFixed(0)}%`);
  }
  if (r.groundFocal && r.groundFocal.ok) {
    L.push(`focal length: ${r.groundFocal.focal.toFixed(0)} px (fov ${r.groundFocal.fovV.toFixed(1)}°)`);
  }
  if (r.ai && r.ai.ok) {
    L.push(`biome (network): ${r.ai.top.label} ${(r.ai.top.p * 100).toFixed(0)}%` +
      ` (then ${r.ai.distribution[1].label} ${(r.ai.distribution[1].p * 100).toFixed(0)}%)`);
    L.push(`dimension (network): ${r.ai.dimension.key} ${(r.ai.dimension.p * 100).toFixed(0)}%`);
  } else if (r.ai) {
    L.push(`biome (network): unavailable — ${r.ai.reason}`);
  }
  if (!r.exact) L.push('position: needs two known landmarks — open the resection panel');
  L.push(`confidence in an exact position: ${(r.confidence * 100).toFixed(1)}%`);
  L.push(`provenance: ${r.provenance}`);
  if (r.coordinates) {
    const c = r.coordinates;
    if (c.biome) L.push(`biome: ${c.biome}`);
    if (c.facing) L.push(`facing: ${c.facing}${c.yaw != null ? ` (${c.yaw}°)` : ''}`);
    if (c.seed) L.push(`seed on screen: ${c.seed}`);
    if (c.dimension) L.push(`dimension: ${c.dimension}`);
  }
  if (r.inference && r.inference.length) {
    L.push('scene signals:');
    for (const st of r.inference) {
      L.push(`  ${st.ok ? 'yes' : 'no '} ${st.label}: ${st.detail}`);
    }
  }
  if (r.geometry && r.geometry.ok) {
    L.push(`fov: ~${r.geometry.fovV.toFixed(1)}° (r2 ${r.geometry.r2.toFixed(2)})`);
    L.push(`pitch: ~${r.geometry.pitchDeg.toFixed(1)}°`);
  }
  for (const w of r.warnings || []) L.push(`note: ${w}`);
  return L.join('\n');
}
