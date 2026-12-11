/* ============================================================
   bayes.js — Bayesian search grid for hidden base hunting.

   A cell's odds of containing the base are:

     P = sigmoid( logit(prior(distance from spawn))
                + Σ wᵢ · log LRᵢ(direction, distance) )

   Every measurement contributes a likelihood RATIO:
     LR > 1 confirms (cells consistent with the sighting),
     LR < 1 refutes (cells the sighting rules out).
   That asymmetry is what lets two agreeing sightings beat the prior
   instead of merely punishing it.

   Rings: +kR inside [d−tol, d+tol]; exponential decay outside.
   Rays : circular Gaussian on the bearing, times a range gate, minus
          a small constant so off-bearing cells are mildly refuted.

   Log-odds keep thousands of factors stable and let the UI animate
   evidence weights live.
   ============================================================ */

export const LOGIT = (p) => Math.log(p / (1 - p));
export const SIGMOID = (l) => 1 / (1 + Math.exp(-l));
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* Sharpening constants (log-odds units). One clean sighting should be
   persuasive but never certain; two agreeing sightings should be strong. */
export const KR = 2.2; // ring peak
export const KD = 2.2; // ray peak

/**
 * Prior probability that a given world cell holds the base.
 * @param {number} d metres from spawn
 * @param {{density:number, spread:number}} opts
 *   density: prior at spawn (0–1); spread: e-folding distance in metres.
 */
export function basePrior(d, { density = 0.22, spread = 900 } = {}) {
  if (!isFinite(d)) return 0.22;
  const p = density * Math.exp(-d / Math.max(50, spread));
  return clamp(p, 0.002, 0.9);
}

/** Circular-Gaussian log-likelihood for an angular error (deg). */
export function dirLogLik(errDeg, sigmaDeg) {
  const s = Math.max(1, sigmaDeg);
  return -0.5 * (errDeg / s) ** 2;
}

/** Ring log-likelihood RATIO (log scale), peak +kR inside the band. */
export function ringLogLik(r, d, tol, k = KR) {
  const lo = Math.max(0, d - tol), hi = d + tol, tau = Math.max(1, tol * 0.5);
  if (r >= lo && r <= hi) return k;
  const over = r > hi ? r - hi : lo - r;
  return -k * Math.min(1, over / tau);
}

/**
 * Range gate for sightings: full confidence within maxRange,
 * smooth exponential decay beyond it.
 */
export function rangeGate(d, maxRange) {
  if (d <= maxRange) return 1;
  return Math.exp(-(d - maxRange) / (0.35 * maxRange + 1));
}

/** Ray log-likelihood ratio (log scale): +kD on-axis, mildly negative far off. */
export function rayLogLik(errDeg, d, sigmaDeg, maxRange, k = KD) {
  const core = Math.exp(dirLogLik(errDeg, sigmaDeg)) * rangeGate(d, maxRange);
  return k * (core - 0.25);
}

/**
 * Compute the posterior grid.
 * @param {object} cfg
 *  - extent: half-size of the grid square in metres
 *  - n: grid resolution (cells per side)
 *  - prior: {density, spread}
 *  - origin: {x,z} (usually spawn 0,0)
 *  - sites: [{x,z, weight, family:'ring'|'ray'|'both', d?, tol?, yaw?, sigma?, maxRange?}]
 * @returns {{n:number, extent:number, prob:Float32Array, max:number,
 *            best:Array(zone centroids), entropyBits:number, massPct:number, step:number}}
 */
export function computePosterior({ extent, n, prior, origin = { x: 0, z: 0 }, sites }) {
  const prob = new Float32Array(n * n);
  const step = (2 * extent) / n; // metres per cell
  const valid = (sites || []).filter((s) => s.weight > 0);
  let max = 0;

  for (let j = 0; j < n; j++) {
    const z = -extent + (j + 0.5) * step;
    for (let i = 0; i < n; i++) {
      const x = -extent + (i + 0.5) * step;
      const rSpawn = Math.hypot(x - origin.x, z - origin.z);
      let ll = LOGIT(basePrior(rSpawn, prior));
      for (let s = 0; s < valid.length; s++) {
        const site = valid[s];
        const dx = x - site.x, dz = z - site.z;
        const r = Math.hypot(dx, dz);
        if (site.family !== 'ray' && site.d > 0) {
          ll += site.weight * ringLogLik(r, site.d, Math.max(1, site.tol));
        }
        if (site.family !== 'ring') {
          const brg = (Math.atan2(-dx, dz) * 180) / Math.PI;
          const err = Math.abs(norm180(brg - site.yaw));
          ll += site.weight * rayLogLik(err, r, Math.max(0.5, site.sigma), site.maxRange || 3000);
        }
      }
      const p = SIGMOID(ll);
      prob[j * n + i] = p;
      if (p > max) max = p;
    }
  }

  const { entropyBits, massPct } = summarise(prob, max);
  const best = topCandidates(prob, n, extent, 6, 0.3);
  return { n, extent, prob, max, best, entropyBits, massPct, step };
}

const norm180 = (a) => ((a + 540) % 360) - 180;

/** Normalised probability mass, entropy (bits), and hot-zone share. */
export function summarise(prob, max) {
  let sum = 0;
  for (let i = 0; i < prob.length; i++) sum += prob[i];
  let H = 0;
  const eps = 1e-12;
  for (let i = 0; i < prob.length; i++) {
    const p = prob[i] / sum;
    if (p > eps) H -= p * Math.log2(p);
  }
  const lim = 0.5 * max;
  let m = 0;
  for (let i = 0; i < prob.length; i++) if (prob[i] >= lim) m += prob[i];
  return { entropyBits: H, massPct: sum ? (m / sum) * 100 : 0 };
}

/** Peak probability inside a cell neighbourhood. */
function localPeak(prob, n, i, j, rad) {
  let m = 0;
  for (let y = Math.max(0, j - rad); y <= Math.min(n - 1, j + rad); y++) {
    for (let x = Math.max(0, i - rad); x <= Math.min(n - 1, i + rad); x++) {
      const v = prob[y * n + x];
      if (v > m) m = v;
    }
  }
  return m;
}

/**
 * Turn the hot field into actionable candidate coordinates.
 *
 * Cells above frac·max are grouped into 4-connected zones (4-connectivity
 * matters: with 8-connectivity a thin ring welds itself to the prior ridge
 * inside it and the pair collapses to the map centre).
 *
 * Each zone reports:
 *   x, z     — the most probable single cell (the place to walk to)
 *   centroid — mass-weighted average of the zone (for drawing / spread)
 *   p        — that cell's posterior probability
 *   mass     — share of total probability mass held by the zone
 *   radius   — effective radius √(cells/π)·step, a measure of slop
 */
export function topCandidates(prob, n, extent, k = 6, frac = 0.5) {
  const step = (2 * extent) / n;
  let max = 0, total = 0;
  for (let i = 0; i < prob.length; i++) { total += prob[i]; if (prob[i] > max) max = prob[i]; }
  const thresh = frac * max;
  const seen = new Uint8Array(prob.length);
  const clusters = [];

  for (let startIdx = 0; startIdx < prob.length; startIdx++) {
    if (seen[startIdx] || prob[startIdx] < thresh) continue;
    const stack = [startIdx];
    seen[startIdx] = 1;
    let mass = 0, wx = 0, wz = 0, bestP = -1, bestX = 0, bestZ = 0, cells = 0;
    while (stack.length) {
      const idx = stack.pop();
      const ci = idx % n, cj = (idx / n) | 0;
      const p = prob[idx];
      const x = -extent + (ci + 0.5) * step;
      const z = -extent + (cj + 0.5) * step;
      mass += p; cells++;
      wx += p * x; wz += p * z;
      if (p > bestP) { bestP = p; bestX = x; bestZ = z; }
      // 4-neighbour flood: keeps thin bands from welding into one blob
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = ci + dx, nj = cj + dz;
        if (ni < 0 || nj < 0 || ni >= n || nj >= n) continue;
        const ni2 = nj * n + ni;
        if (!seen[ni2] && prob[ni2] >= thresh) { seen[ni2] = 1; stack.push(ni2); }
      }
    }
    clusters.push({
      x: bestX, z: bestZ, centroid: { x: wx / mass, z: wz / mass }, p: bestP,
      mass: total ? mass / total : 0, cells,
      radius: Math.sqrt(cells / Math.PI) * step,
    });
  }
  // A candidate must be both probable (top 25% by mass) and not a sliver of
  // noise. Ranking is by peak probability — "walk here first".
  clusters.sort((a, b) => b.mass - a.mass);
  const top = clusters[0];
  const keep = clusters.filter((c, i) => i === 0 || (c.mass >= 0.02 && c.mass >= (top?.mass ?? 0) * 0.25));
  keep.sort((a, b) => b.p - a.p);
  return keep.slice(0, k);
}

/**
 * Recommend the next measurement by expected posterior concentration.
 * For each hotspot we simulate the PERFECT measurement you could take
 * from it (a clean ring of radius = its distance from spawn, tight tol;
 * or a clean bearing through it) and score how much probability mass
 * the resulting posterior would concentrate. Reports the assumption.
 * @returns {{measure:{family:'ring'|'ray', d?:number, tol?:number, yaw?:number, x:number, z:number},
 *            gainBits:number, assumption:string, options:Array}|null}
 */
export function recommendNextMeasurement({ extent, n, prior, sites, origin = { x: 0, z: 0 } }) {
  const base = computePosterior({ extent, n, prior, sites, origin });
  const coarseN = Math.min(70, n);
  const options = [];
  for (const hotspot of base.best.slice(0, 3)) {
    const d = Math.hypot(hotspot.x - origin.x, hotspot.z - origin.z);
    const trial = [
      { family: 'ring', x: origin.x, z: origin.z, d, tol: Math.max(40, d * 0.03) },
      { family: 'ray', x: origin.x, z: origin.z, yaw: 0, sigma: 1.5, d: 0 },
    ];
    for (const t of trial) {
      if (t.family === 'ray') {
        // perfect bearing would be taken from the hotspot itself, looking at the site
        t.x = hotspot.x; t.z = hotspot.z;
        t.yaw = (Math.atan2(-(origin.x - hotspot.x), origin.z - hotspot.z) * 180) / Math.PI;
      }
      const after = computePosterior({
        extent, n: coarseN, prior, origin,
        sites: [...(sites || []), { ...t, weight: 1 }],
      });
      options.push({
        measure: t,
        gainBits: Math.max(0, base.entropyBits - after.entropyBits),
        hotspot,
      });
    }
  }
  if (!options.length) return null;
  options.sort((a, b) => b.gainBits - a.gainBits);
  return {
    ...options[0],
    assumption: 'Assumes the measurement comes back clean (small error). Real error shrinks the gain.',
    options: options.slice(0, 4),
  };
}
