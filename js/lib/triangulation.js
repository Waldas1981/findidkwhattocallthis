/* ============================================================
   triangulation.js — Geometric position solving
   Minecraft conventions: Y-up, X east, Z south.
   Yaw: 0° = south (+Z), 90° = west (−X), −90°/270° = east (+X).
   All inputs in metres (blocks). No DOM.
   ============================================================ */

export const toRad = (d) => (d * Math.PI) / 180;
export const toDeg = (r) => (r * 180) / Math.PI;

/** Wrap an angle in degrees to (−180, 180]. */
export function normAngle(a) {
  a = ((a + 180) % 360 + 360) % 360 - 180;
  return a;
}
export const angDiff = (a, b) => normAngle(a - b);

/** Unit direction vector for a Minecraft yaw. */
export function yawDir(yawDeg) {
  const r = toRad(yawDeg);
  return { x: -Math.sin(r), z: Math.cos(r) };
}

/** Bearing (yaw) from A to B, in Minecraft convention. */
export function bearingTo(ax, az, bx, bz) {
  return toDeg(Math.atan2(-(bx - ax), bz - az));
}

/** Distance between two world points. */
export function dist(ax, az, bx, bz) {
  return Math.hypot(bx - ax, bz - az);
}

const cross = (ax, az, bx, bz) => ax * bz - az * bx;

/* ------------------------------------------------------------------
   Ray × Ray — two bearing lines.
   A: origin (ax,az), yaw yA. B: origin (bx,bz), yaw yB.
   Returns the intersection and a conditioning number.
   condition = |sin(angle between rays)|. Below ~0.05 the fix is
   geometrically unstable (nearly parallel rays) — reported honestly.
------------------------------------------------------------------- */
export function intersectRays(ax, az, yA, bx, bz, yB) {
  const u = yawDir(yA), v = yawDir(yB);
  const denom = cross(u.x, u.z, v.x, v.z);
  const cond = Math.abs(denom);
  const losX = bx - ax, losZ = bz - az;
  const t = cross(losX, losZ, v.x, v.z) / denom; // along A
  const s = cross(losX, losZ, u.x, u.z) / denom; // along B
  const x = ax + u.x * t, z = az + u.z * t;
  // residual: perpendicular distance of the other ray's solution
  const res = Math.abs(s) * (1 - cond * cond) ** 0.5;
  return {
    x, z, cond,
    angleBetween: toDeg(Math.asin(Math.min(1, cond))) * (denom >= 0 ? 1 : -1),
    forwardA: t >= 0, forwardB: s >= 0,
    spread: Math.abs(t - s) * cond, // gap between the two lines' closest approach
    stable: cond > 0.05 && t >= 0 && s >= 0,
  };
}

/* ------------------------------------------------------------------
   Ray × annulus — bearing line through a distance band.
   The useful case: an observer measures distance d to a base somewhere
   in the world, and the search line passes near that base. We want the
   segment(s) of the line lying inside |r − d| ≤ tol, where r is the
   distance from the band's centre. Handles the observer being inside
   the outer circle (the normal case, since r_obs ≈ d).
------------------------------------------------------------------- */
export function intersectRayRing(ax, az, yaw, cx, cz, d, tol) {
  const u = yawDir(yaw);
  const f = ax - cx, g = az - cz; // vector from centre to observer
  const rMax = Math.max(0, d + tol), rMin = Math.max(0, d - tol);
  const b = 2 * (f * u.x + g * u.z);
  const f2 = f * f + g * g;

  // Roots of |ray(t) − centre|² = R²  →  t² + b·t + (f² − R²) = 0
  const rootsFor = (R) => {
    const c = f2 - R * R;
    const disc = b * b - 4 * c;
    if (disc < 0) return [];
    const s = Math.sqrt(disc);
    return [(-b - s) / 2, (-b + s) / 2].filter((t) => t > 0).sort((p, q) => p - q);
  };
  const inBand = (t) => {
    const r = Math.hypot(f + u.x * t, g + u.z * t);
    return r >= rMin - 1e-9 && r <= rMax + 1e-9;
  };

  const breaks = [0, ...rootsFor(rMin), ...rootsFor(rMax)].sort((p, q) => p - q);
  const intervals = [];
  for (let i = 0; i < breaks.length - 1; i++) {
    const t0 = breaks[i], t1 = breaks[i + 1];
    if (t1 - t0 < 1e-9) continue;
    if (inBand((t0 + t1) / 2)) intervals.push([t0, t1]);
  }
  if (!intervals.length) {
    // miss distance: perpendicular distance of the line from the band
    const lineDist = Math.abs(cross(f, g, u.x, u.z));
    const miss = lineDist > rMax ? lineDist - rMax : lineDist < rMin ? rMin - lineDist : 0;
    return { hit: false, miss, intervals: [], band: [rMin, rMax] };
  }
  return {
    hit: true,
    intervals,
    t0: intervals[0][0],
    t1: intervals[intervals.length - 1][1],
    band: [rMin, rMax],
    observerInBand: inBand(0),
  };
}


/* ------------------------------------------------------------------
   Circle × Circle — two independently measured distances.
   Classic trilateration pair solution (law of cosines). Up to two
   candidate points remain; a third measurement disambiguates.
------------------------------------------------------------------- */
export function intersectRings(ax, az, rA, bx, bz, rB) {
  const d = dist(ax, az, bx, bz);
  if (d < 1e-6) return { hit: false, reason: 'same-origin' };
  if (d > rA + rB) return { hit: false, reason: 'apart', gap: d - rA - rB };
  if (d < Math.abs(rA - rB)) return { hit: false, reason: 'nested', gap: Math.abs(rA - rB) - d };
  const a = (rA * rA - rB * rB + d * d) / (2 * d);
  const h2 = rA * rA - a * a;
  const h = Math.sqrt(Math.max(0, h2));
  const ux = (bx - ax) / d, uz = (bz - az) / d;
  const mx = ax + ux * a, mz = az + uz * a;
  const p1 = { x: mx - uz * h, z: mz + ux * h };
  const p2 = { x: mx + uz * h, z: mz - ux * h };
  return { hit: true, points: [p1, p2], quality: h > 30 ? 'good' : h > 5 ? 'weak' : 'tangent' };
}

/* ------------------------------------------------------------------
   Deterministic Fibonacci spiral — even point distribution on a
   disc (golden-angle, lowest discrepancy for N points).
------------------------------------------------------------------- */
export function spiralPoints(cx, cz, rMax, n) {
  const out = [];
  const GOLD = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const r = rMax * Math.sqrt((i + 0.5) / n);
    const th = i * GOLD;
    out.push({ x: cx + r * Math.cos(th), z: cz + r * Math.sin(th) });
  }
  return out;
}

/* ------------------------------------------------------------------
   Screenshot geometry: pitch from horizon offset.
   fovH  — horizontal FOV in degrees (90° at default16:9; sprint changes it)
   w,h   — viewport pixels
   crossY — crosshair y (usually h/2)
   horizonY — horizon line y measured in the screenshot
------------------------------------------------------------------- */
export function pitchFromHorizon({ fovH, w, h, crossY, horizonY }) {
  const fovV = 2 * toDeg(Math.atan(Math.tan(toRad(fovH / 2)) * (h / w)));
  const f = h / 2 / Math.tan(toRad(fovV / 2)); // focal length in pixels
  const pitch = toDeg(Math.atan((horizonY - crossY) / f));
  return { fovV, focalPx: f, pitch, note: 'pitch > 0 means camera aimed below the horizon' };
}

/** Subtense method: apparent width w_px of an object at distance d with pixel scale k (px/degree). */
export function sizeFromPixels(px, pxPerDeg) {
  const angular = px / pxPerDeg;
  return angular;
}

/** Convert log/count of evidence into an odds multiplier for the Bayes engine. */
export function oddsFromLikelihood(likelihoodRatio) {
  return Math.max(0.01, Math.min(100, likelihoodRatio));
}
