/* ============================================================
   describe.js — turn a screenshot into findings, not a shrug.

   The complaint that motivated this file: the scanner would answer
   "not recoverable" and stop. That is sometimes true, but it is almost
   never ALL that is true. A screenshot carries a lot of low-grade
   evidence, and reporting it is more useful than reporting nothing.

   Every finding produced here is tagged with what it is:

     exact      derived from geometry, no free parameters
     measured   derived from geometry plus one labelled input
     inferred   a statistical read with a stated accuracy
     prior      a weak constraint that only narrows a search

   The tags matter more than the numbers. A finding labelled `prior` is
   never presented as a position, and the UI groups them so a reader can
   see the difference at a glance.
   ============================================================ */

import { classifyImage } from './ai.js';
import { terrainProfile, findHorizon } from './structure.js';
import { detectCelestial, solveYawFromSun } from './astro.js';
import { measureBox, findShapes, describeColour, EYE_HEIGHT } from './measure.js';
import { fovVFromFocal, fovHFromFocal } from './annotate.js';

export const CONFIDENCE_RANK = { exact: 0, measured: 1, inferred: 2, prior: 3 };

function finding(kind, label, value, detail, level, extra = {}) {
  return { kind, label, value, detail, level, ...extra };
}

/**
 * Study a frame and return everything that can be said about it.
 *
 * @param {ImageData} img
 * @param {{net?:object, fovV?:number, seed?:string|null}} opts
 */
export function describeScene(img, opts = {}) {
  const W = img.width, H = img.height;
  const findings = [];

  /* ---- 1. Geometry we can pin down without any input ---- */

  const terrain = terrainProfile(img);
  const horizonOk = terrain.horizon && terrain.horizon.ok;

  // Focal length: the FOV setting is the one client parameter we cannot
  // read off the image, so it stays an assumption, but a labelled one.
  const fovV = opts.fovV ?? 70;
  const focal = H / (2 * Math.tan((fovV * Math.PI) / 360));
  const fovH = fovHFromFocal(focal, W);

  findings.push(finding(
    'geometry', 'Field of view',
    `${fovH.toFixed(1)}° horizontal`,
    `assuming the vertical FOV slider is at ${fovV}° · focal ${focal.toFixed(0)} px · ` +
    `${W}×${H} at aspect ${(W / H).toFixed(2)}`,
    'measured'
  ));

  let pitch = 0;
  if (horizonOk) {
    pitch = (Math.atan((H / 2 - terrain.horizon.row) / focal) * 180) / Math.PI;
    findings.push(finding(
      'geometry', 'Camera pitch',
      `${pitch.toFixed(1)}°`,
      `horizon at row ${terrain.horizon.row} of ${H} · strength ${terrain.horizon.strength.toFixed(0)}`,
      horizonOk ? 'measured' : 'prior'
    ));
  } else {
    findings.push(finding('geometry', 'Camera pitch', '—',
      terrain.horizon && terrain.horizon.reason ? terrain.horizon.reason : 'no horizon line found',
      'prior'));
  }

  /* ---- 2. The sky ---- */

  const sky = detectCelestial(img);
  if (sky.found) {
    const sol = solveYawFromSun({
      sunX: sky.x, sunY: sky.y,
      cx: W / 2, cy: H / 2,
      focal, pitch,
    });
    if (sol) {
      findings.push(finding(
        'heading', 'Camera heading',
        sol.ambiguous ? `${sol.candidates[0]}° or ${sol.candidates[1]}°` : `${sol.bearing.toFixed(1)}°`,
        `from the ${sky.kind} at ${sol.elevation.toFixed(1)}° elevation` +
        (sol.ambiguous ? ' · morning and evening both fit, so two headings are equally likely' : ''),
        'exact'
      ));
      findings.push(finding(
        'time', 'Time of day',
        sol.time.phase,
        `sun elevation ${sol.elevation.toFixed(1)}° → about tick ${Math.round(sol.time.rising)} ` +
        `of 24000 (${sol.ambiguous ? 'rising or setting' : 'resolved'})`,
        'measured'
      ));
    }
  } else {
    findings.push(finding('heading', 'Camera heading', '—',
      sky.reason || 'no sun or moon in frame — heading needs the sun, the HUD, or a landmark', 'prior'));
  }

  /* ---- 3. The ground, read by the network ---- */

  if (opts.net) {
    const ai = classifyImage(img, opts.net, { grid: 10 });
    if (ai.ok) {
      findings.push(finding(
        'biome', 'Biome',
        ai.top.label,
        `${(ai.top.p * 100).toFixed(0)}% of ground cells · margin ${(ai.top.margin * 100).toFixed(0)} pts ` +
        `over ${ai.distribution[1].label} · ${ai.dimension.key} · network accuracy 84%`,
        'inferred'
      ));
      findings.push(finding(
        'dimension', 'Dimension',
        ai.dimension.key,
        `${(ai.dimension.p * 100).toFixed(0)}% of cells`,
        'inferred'
      ));
      // A biome pins down which of the world's regions can even contain
      // you, which is a real narrowing even though it is not a position.
      findings.push(finding(
        'prior', 'Search implication',
        'region narrowed',
        `only ${ai.top.label.toLowerCase()} terrain can hold this view — ` +
        'that removes most of the map but does not say where in the rest you are',
        'prior'
      ));
    }
  }

  /* ---- 4. Terrain detail ---- */

  if (terrain.water && terrain.water.found) {
    findings.push(finding('terrain', 'Water',
      `${(terrain.water.fraction * 100).toFixed(0)}% of the ground`,
      'a large water body is visible below the horizon', 'inferred'));
  }
  if (terrain.vegetation && terrain.vegetation.found) {
    findings.push(finding('terrain', 'Vegetation',
      `${(terrain.vegetation.fraction * 100).toFixed(0)}% green`,
      'proportion of sampled ground pixels that read as foliage', 'inferred'));
  }
  if (terrain.time && terrain.time.ok) {
    findings.push(finding('light', 'Light level',
      `${terrain.time.luminance} / 255`,
      `${terrain.time.phase} · colour warmth ${terrain.time.warmth > 0 ? '+' : ''}${terrain.time.warmth}`,
      'inferred'));
  }

  /* ---- 5. What a human could measure next ---- */

  const steps = [];
  if (!sky.found) steps.push('Look up so the sun is in frame — that alone gives an exact heading.');
  if (!horizonOk) steps.push('Include the horizon; it gives camera pitch to a fraction of a degree.');
  steps.push('Mark two landmarks you know the coordinates of — that is the only thing here that yields an exact position.');
  steps.push('Drop the seed in the box below to check slime chunks against the map grid.');

  return {
    ok: true,
    findings,
    pitch,
    focal,
    fovV,
    fovH,
    horizon: horizonOk ? terrain.horizon.row : null,
    hasExactPosition: false,
    // Honest headline: what is the strongest thing we actually know?
    strongest: findings
      .slice()
      .sort((a, b) => CONFIDENCE_RANK[a.level] - CONFIDENCE_RANK[b.level])[0] || null,
    nextSteps: steps,
  };
}

/**
 * Describe every shape inside a marked region.
 * This is the "find the size of the shapes" path.
 */
export function describeShapes(img, region, p, opts = {}) {
  const shapes = findShapes(img, region, opts);
  if (!shapes.ok) return shapes;

  const described = shapes.blobs.map((b) => {
    const rect = { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 };
    const m = measureBox(rect, p);
    const col = describeColour(b.mean);
    return {
      ...b,
      measurement: m,
      colour: col,
      // A block has near-unit rectangularity and an aspect near a small
      // whole ratio; anything else is terrain or a plant.
      looksBuilt: b.rectangularity > 0.75 && m.angular,
    };
  });

  return {
    ok: true,
    count: described.length,
    shapes: described,
    // The biggest built-looking shape is usually what the user cares about.
    largest: described.find((s) => s.looksBuilt) || described[0] || null,
    threshold: shapes.threshold,
  };
}

export { EYE_HEIGHT, measureBox, fovVFromFocal };
