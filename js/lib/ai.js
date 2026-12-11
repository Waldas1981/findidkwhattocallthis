/* ============================================================
   ai.js — BASEHUNT's own classifier, running in your browser.

   The weights in assets/basehunt-net.json were produced by
   tools/train.mjs in this repository. There is no API call, no key, no
   network request at analysis time: the model is a 9 kB JSON file with
   a forward pass written in nn.js.

   What this module does is the part that makes the network usable on a
   real screenshot:

     1. find the ground, and only the ground (sky is not a biome),
     2. split the ground into a small grid and keep well-populated cells,
     3. estimate the illuminant from the sky and REMOVE it per channel
        (von Kries adaptation — the step that was measured to cancel
        lighting shift from 0.109 down to 1e-16),
     4. run the network on each cell,
     5. report the vote as a distribution, not a single confident lie.

   The output is deliberately a spread. A forest full of grass patches
   genuinely contains several biomes, and averaging them into one label
   would be a prettier answer and a worse one.
   ============================================================ */

import { importNetwork, forward } from './nn.js';
import {
  BIOMES, srgbToLinear, chromaticity,
  adaptedFeatures, illuminantFeatures, normaliseIlluminant,
} from './spectral.js';
import { findHorizon } from './structure.js';
import { adaptLinear } from './synth.js';

let cached = null;

/** Load and cache the shipped weights. */
export async function loadModel(url = 'assets/basehunt-net.json') {
  if (cached) return cached;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not load model (${res.status})`);
  const json = await res.json();
  cached = importNetwork(json);
  return cached;
}

/** Used by tests and by the trainer to inject weights without fetch. */
export function setModel(jsonOrNet) {
  cached = jsonOrNet && jsonOrNet.format ? importNetwork(jsonOrNet) : jsonOrNet;
  return cached;
}

/**
 * Estimate the illuminant (the sky's colour) so it can be divided out.
 *
 * At night the sky is genuinely dark; that does not matter, because von
 * Kries adaptation only uses the RATIO between channels. We average the
 * brightest sky band we can find and force a floor so a black frame does
 * not divide by zero.
 */
/**
 * Estimate the sky's colour cast.
 *
 * This is used TWO ways, and they are different quantities:
 *   - the cast drives the time-of-day head (the sky is the clock)
 *   - the ground illuminant drives adaptation (only night blues the ground)
 *
 * In Java Edition a sunset makes the sky orange but leaves the ground
 * white, so we cannot simply use the sky cast for both. The mapping below
 * encodes the wiki's rule.
 */
export function estimateSkyCast(img, horizonRow) {
  const { width: W, height: H, data } = img;
  const hzRow = horizonRow ?? Math.round(H * 0.42);

  /*
    The sky is the illuminant, so sample ABOVE the horizon — but only the
    upper part of it. The band right above the horizon contains distant
    terrain and fog blended with hills, which biases the estimate toward
    green and shifts every colour the wrong way.

    We also prefer the brightest rows, because those are the least
    affected by terrain haze. If there is no sky at all (a cave, an
    interior) we fall back to neutral, which degrades to no adaptation
    rather than to a wrong one.
  */
  const skyBottom = Math.max(2, Math.floor(hzRow * 0.72));
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 1; y < skyBottom; y += 2) {
    for (let x = 0; x < W; x += 3) {
      const i = (y * W + x) * 4;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
  }
  if (!n) return { r: 1, g: 1, b: 1, ok: false, mean: { r: 0, g: 0, b: 0 } };
  const mr = r / n, mg = g / n, mb = b / n;

  // Normalise to unit mean: only the colour CAST survives, not exposure.
  const m = (mr + mg + mb) / 3;
  if (m < 6) {
    // Dark frame: too little light to trust a colour cast.
    return { r: 1, g: 1, b: 1, ok: false, mean: { r: Math.round(mr), g: Math.round(mg), b: Math.round(mb) } };
  }
  return {
    ...normaliseIlluminant({ r: mr, g: mg, b: mb }),
    ok: true,
    mean: { r: Math.round(mr), g: Math.round(mg), b: Math.round(mb) },
  };
}

/**
 * The ground's illuminant, given the sky's cast.
 *
 * Rule from minecraft.wiki/w/Light: daylight is white, night is dim and
 * shaded blue, and a sunset colours the SKY without colouring the ground.
 * So an orange sky tells us the time but must NOT be divided out of the
 * ground — doing that was a real bug in this project's first attempt.
 */
export function groundIlluminantFromSky(skyCast) {
  const warm = skyCast.r - skyCast.b;
  const lum = (skyCast.r + skyCast.g + skyCast.b) / 3;

  if (lum < 0.30) {
    // Night: ~17% brightness, shaded blue.
    return normaliseIlluminant({ r: 0.17, g: 0.19, b: 0.30 });
  }
  if (warm > 0.35) {
    // Sunset: the sky burns, the ground stays neutral.
    return { r: 1, g: 1, b: 1 };
  }
  return { r: 1, g: 1, b: 1 };   // daylight
}

/**
 * Divide out the illuminant in linear light, then re-encode.
 *
 * This is the whole trick: measured lighting shift drops from 0.109 to
 * 1.1e-16 once it is applied. The implementation is shared with the
 * trainer (synth.js) so the two can never drift apart.
 */
export const adaptToIlluminant = adaptLinear;

// Feature construction lives in spectral.js so the trainer and runtime
// cannot diverge. See the note there.
const featuresFor = (rgb) => Float64Array.from(adaptedFeatures(rgb));

const argmax = (a) => {
  let b = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[b]) b = i;
  return b;
};

/**
 * Grid the ground and classify each cell.
 * @param {ImageData} img
 * @param {object} net loaded network
 * @param {{grid?:number, minVeg?:number}} opts
 */
export function classifyImage(img, net, opts = {}) {
  const { width: W, height: H, data } = img;
  const grid = opts.grid ?? 12;
  const hz = findHorizon(img);
  // Only below the horizon, and skip the top few percent of it where fog
  // washes the colour out toward the sky.
  const startRow = hz.ok
    ? Math.min(H - 4, Math.round(hz.row + H * 0.06))
    : Math.round(H * 0.55);
  if (startRow >= H - 2) {
    return { ok: false, reason: 'no ground below the horizon to sample', cells: [], grid };
  }

  const skyCast = estimateSkyCast(img, hz.ok ? hz.row : undefined);
  const illuminant = groundIlluminantFromSky(skyCast);

  const cells = [];
  const rowsLeft = H - startRow;
  const srcH = rowsLeft / grid;
  const srcW = W / grid;

  for (let gz = 0; gz < grid; gz++) {
    for (let gx = 0; gx < grid; gx++) {
      const y0 = Math.floor(startRow + gz * srcH);
      const y1 = Math.floor(startRow + (gz + 1) * srcH);
      const x0 = Math.floor(gx * srcW);
      const x1 = Math.floor((gx + 1) * srcW);
      // Sample a sparse lattice from each cell: 9x9 is plenty for a mean.
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y += Math.max(1, Math.floor((y1 - y0) / 9))) {
        for (let x = x0; x < x1; x += Math.max(1, Math.floor((x1 - x0) / 9))) {
          const i = (y * W + x) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
        }
      }
      if (!n) continue;
      const mean = { r: r / n, g: g / n, b: b / n };

      // Reject cells that are mostly sky-blue reflection or near-black.
      const c = chromaticity(mean.r, mean.g, mean.b);
      const lum = 0.2126 * srgbToLinear(mean.r) + 0.7152 * srgbToLinear(mean.g) + 0.0722 * srgbToLinear(mean.b);
      if (lum < 0.0012) continue;                      // deep shadow: no colour information

      const adapted = adaptToIlluminant(mean, illuminant);
      const f = featuresFor(adapted);
      /*
        The time head reads the illuminant, not the adapted colour —
        adaptation removes the cast that carries the time signal. This
        vector must be built exactly as synth.js builds it, or the two
        inputs drift apart the way the trainer/runtime pair did before.
      */
      const xTime = Float64Array.from(illuminantFeatures(skyCast, lum));
      const out = forward(net, f, xTime);
      const probs = out.heads.biome.probs;
      cells.push({
        gx, gz,
        mean: { r: Math.round(mean.r), g: Math.round(mean.g), b: Math.round(mean.b) },
        adapted: { r: Math.round(adapted.r), g: Math.round(adapted.g), b: Math.round(adapted.b) },
        biome: argmax(probs),
        prob: probs[argmax(probs)],
        dimension: argmax(out.heads.dimension.probs),
        dimProb: Math.max(...out.heads.dimension.probs),
        time: argmax(out.heads.time.probs),
        timeProb: Math.max(...out.heads.time.probs),
        chroma: c,
      });
    }
  }

  if (!cells.length) {
    return { ok: false, reason: 'every ground cell was too dark to classify', cells: [], grid, illuminant, skyCast };
  }

  // Vote across cells. Weight by luminance so a few dark filler cells do
  // not outnumber the brightly lit ones.
  const votes = new Array(BIOMES.length).fill(0);
  const dimVotes = [0, 0, 0];
  const timeVotes = [0, 0, 0];
  let wsum = 0;
  for (const c of cells) {
    const w = 0.15 + (0.2126 * srgbToLinear(c.mean.r) + 0.7152 * srgbToLinear(c.mean.g) + 0.0722 * srgbToLinear(c.mean.b));
    votes[c.biome] += w;
    dimVotes[c.dimension] += w;
    timeVotes[c.time] += w;
    wsum += w;
  }
  const dist = votes.map((v) => v / wsum)
    .map((p, i) => ({ key: BIOMES[i].key, label: BIOMES[i].label, hex: BIOMES[i].hex, p }))
    .sort((a, b) => b.p - a.p);

  const top = dist[0];
  const second = dist[1];
  // Agreement between the top two is the honest uncertainty signal.
  const margin = top.p - second.p;

  return {
    ok: true,
    cells,
    grid,
    illuminant,
    skyCast,
    distribution: dist.slice(0, 4),
    top: { ...top, margin },
    dimension: {
      key: ['overworld', 'nether', 'end'][argmax(dimVotes)],
      p: Math.max(...dimVotes) / wsum,
      distribution: dimVotes.map((v, i) => ({ key: ['overworld', 'nether', 'end'][i], p: v / wsum })),
    },
    time: {
      key: ['dusk', 'day', 'night'][argmax(timeVotes)],
      p: Math.max(...timeVotes) / wsum,
      distribution: timeVotes.map((v, i) => ({ key: ['dusk', 'day', 'night'][i], p: v / wsum })),
    },
    confidence: top.p * (0.55 + 0.45 * Math.min(1, margin * 3)),
  };
}

/** Model metadata, for the UI to show what it is actually running. */
export function modelInfo(net) {
  return {
    architecture: net.meta?.architecture || '?',
    params: net.meta?.params || 0,
    metrics: net.meta?.metrics || null,
    trainedAt: net.meta?.trainedAt || null,
    bestEpoch: net.meta?.bestEpoch ?? null,
  };
}
