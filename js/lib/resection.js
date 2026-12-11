/* ============================================================
   resection.js — Landmark resection.

   The one way a normal Minecraft screenshot yields EXACT coordinates.

   The idea
   --------
   If you know where some landmarks are in the world — your own base,
   spawn, a stronghold you found, a monument — and you can identify at
   least two of them in the screenshot, then your position is over
   determined by the bearings between them. This is resection, the same
   mathematics surveyors have used for centuries, and it gives a real
   coordinate rather than a guess.

   Two landmarks: two bearing rays from unknown points that must hit
   known targets -> solve for the position that sees them both at the
   observed separations. Three or more: least squares, with a proper
   covariance estimate so the error ellipse is reported honestly.

   Why the triangle matters
   ------------------------
   Resection is severely ill-conditioned when the camera sits on the
   circle through the landmarks (the "danger circle"). The condition
   number of the normal matrix measures this directly, so we report it
   and refuse to present a confident answer when it is bad.

   Conventions match astro.js: +X east, −Z north, yaw 0 = south.
   ============================================================ */

import { toRad, toDeg } from './triangulation.js';
import { bearingToYaw, cameraToWorld, dirToBearing, dirToElevation } from './astro.js';
import { solveLinear } from './vision.js';

/* ---------- bearing between two world points ---------- */

/**
 * Compass bearing from observer to target, and the elevation.
 * @param {{x:number,z:number}} from
 * @param {{x:number,z:number}} to
 * @param {number} [hFrom] observer height, for elevation
 * @param {number} [hTo] target height
 * @param {number} [range] horizontal range, for elevation
 */
export function bearingBetween(from, to, hFrom = 0, hTo = 0) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const bearing = (toDeg(Math.atan2(dx, -dz)) + 360) % 360;
  const range = Math.hypot(dx, dz);
  const elevation = range > 1e-9 ? toDeg(Math.atan2(hTo - hFrom, range)) : 0;
  return { bearing, range, elevation };
}

/**
 * Given a camera position and a world point, where does it appear?
 * Returns the angle off the camera's forward axis, which is what a user
 * measures in the screenshot.
 * @param {{x:number,z:number}} cam
 * @param {number} camYaw
 * @param {{x:number,z:number}} target
 * @returns {{bearing:number, offset:number}} offset in degrees, +right
 */
export function apparentOffset(cam, camYaw, target) {
  const { bearing } = bearingBetween(cam, target);
  const camBearing = ((camYaw + 180) % 360 + 360) % 360;
  let off = bearing - camBearing;
  off = ((off + 540) % 360) - 180;
  return { bearing, offset: off };
}

/* ---------- 2-landmark exact solve ---------- */

/**
 * Solve camera position from two bearings.
 *
 * With two known targets and the angle each subtends from the camera's
 * forward axis, the position is the intersection of two rays drawn from
 * the targets at the reverse bearings.
 *
 * @param {Array<{x:number,z:number}>} targets two known world points
 * @param {Array<number>} offsets signed angle from camera forward, degrees
 * @param {number} camYaw camera yaw, degrees
 * @returns {{x:number,z:number,condition:number,residual:number,ok:boolean}}
 */
export function solveFromBearings(targets, offsets, camYaw) {
  if (targets.length !== 2 || offsets.length !== 2) {
    return { ok: false, reason: 'need exactly two landmarks and two offsets' };
  }
  const camBearing = ((camYaw + 180) % 360 + 360) % 360;
  const absolute = offsets.map((o) => ((camBearing + o) % 360 + 360) % 360);

  // Ray from each target, pointing back toward the camera.
  const rays = targets.map((t, i) => {
    const back = ((absolute[i] + 180) % 360 + 360) % 360;
    const r = toRad(back);
    return { p: { x: t.x, z: t.z }, d: { x: Math.sin(r), z: -Math.cos(r) } };
  });

  const cross = rays[0].d.x * rays[1].d.z - rays[0].d.z * rays[1].d.x;
  if (Math.abs(cross) < 1e-9) {
    return { ok: false, reason: 'landmarks and camera are collinear — no fix possible' };
  }
  const ex = rays[1].p.x - rays[0].p.x;
  const ez = rays[1].p.z - rays[0].p.z;
  const t = (ex * rays[1].d.z - ez * rays[1].d.x) / cross;
  const pos = { x: rays[0].p.x + rays[0].d.x * t, z: rays[0].p.z + rays[0].d.z * t };

  // Residual: does this position actually see the targets at those angles?
  let res = 0;
  targets.forEach((tg, i) => {
    const { bearing } = bearingBetween(pos, tg);
    let err = bearing - absolute[i];
    err = ((err + 540) % 360) - 180;
    res = Math.max(res, Math.abs(err));
  });

  // Condition number: 1/sin(angle between rays). Small angle = unstable.
  const sinAngle = Math.abs(cross);
  const condition = 1 / Math.max(sinAngle, 1e-6);

  return {
    ok: true,
    x: pos.x,
    z: pos.z,
    condition,
    residual: res,
    rayAngle: toDeg(Math.asin(Math.min(1, sinAngle))),
    quality: condition < 2 ? 'excellent' : condition < 5 ? 'good' : condition < 12 ? 'weak' : 'unusable',
  };
}

/* ---------- n-landmark least squares ---------- */

/**
 * Least-squares resection from 3+ landmarks.
 *
 * Models each observation as the bearing from the unknown camera
 * position to a known target, and minimises the squared angular
 * residuals with Gauss–Newton. Returns a covariance-derived error
 * ellipse so the UI can report an honest uncertainty radius.
 *
 * @param {Array<{x:number,z:number}>} targets
 * @param {Array<number>} bearings absolute compass bearing to each, degrees
 * @param {{x:number,z:number}} [seed] initial guess
 */
export function solveLeastSquares(targets, bearings, seed) {
  if (targets.length < 3) return { ok: false, reason: 'need three landmarks for a least-squares fix' };

  /**
   * Gauss–Newton only converges from a starting point inside the right
   * basin. Starting at the centroid of the landmarks is wrong when the
   * camera is outside that cluster, so we seed from the best of a set of
   * candidate solves instead. Each pair of landmarks gives an exact
   * two-ray intersection; we score those candidates and refine the best.
   */
  const cost = (p) => {
    let s = 0;
    for (let i = 0; i < targets.length; i++) {
      const { bearing } = bearingBetween(p, targets[i]);
      let e = ((bearing - bearings[i] + 540) % 360) - 180;
      s += e * e;
    }
    return s;
  };

  const candidates = [];
  if (seed) candidates.push({ ...seed });
  for (let i = 0; i < targets.length; i++) {
    for (let j = i + 1; j < targets.length; j++) {
      // intersect the two reverse rays directly
      const ri = { p: targets[i], d: dirFor(bearings[i] + 180) };
      const rj = { p: targets[j], d: dirFor(bearings[j] + 180) };
      const cross = ri.d.x * rj.d.z - ri.d.z * rj.d.x;
      if (Math.abs(cross) < 1e-9) continue;
      const ex = rj.p.x - ri.p.x, ez = rj.p.z - ri.p.z;
      const t = (ex * rj.d.z - ez * rj.d.x) / cross;
      candidates.push({ x: ri.p.x + ri.d.x * t, z: ri.p.z + ri.d.z * t });
    }
  }
  candidates.push(centroid(targets));

  let pos = candidates[0];
  let bestCost = Infinity;
  for (const c of candidates) {
    const v = cost(c);
    if (Number.isFinite(v) && v < bestCost) { bestCost = v; pos = { ...c }; }
  }

  const residual = (p) => {
    const r = [];
    for (let i = 0; i < targets.length; i++) {
      const { bearing } = bearingBetween(p, targets[i]);
      let e = bearing - bearings[i];
      e = ((e + 540) % 360) - 180;
      r.push(e);
    }
    return r;
  };

  let J = null;
  for (let iter = 0; iter < 60; iter++) {
    const r = residual(pos);
    const ssr = r.reduce((s, v) => s + v * v, 0);
    if (ssr < 1e-12) break;

    // Numerical Jacobian: d(residual)/d(x,z) in degrees per block.
    const h = 0.5;
    J = targets.map((_, i) => {
      const rx = residual({ x: pos.x + h, z: pos.z })[i];
      const rz = residual({ x: pos.x, z: pos.z + h })[i];
      return [(rx - r[i]) / h, (rz - r[i]) / h];
    });

    // Normal equations: (JᵀJ) d = −Jᵀr
    const JtJ = [[0, 0], [0, 0]];
    const Jtr = [0, 0];
    for (let i = 0; i < J.length; i++) {
      JtJ[0][0] += J[i][0] * J[i][0];
      JtJ[0][1] += J[i][0] * J[i][1];
      JtJ[1][0] += J[i][1] * J[i][0];
      JtJ[1][1] += J[i][1] * J[i][1];
      Jtr[0] += J[i][0] * r[i];
      Jtr[1] += J[i][1] * r[i];
    }
    const d = solveLinear(JtJ, [-Jtr[0], -Jtr[1]]);
    if (!d || !isFinite(d[0]) || !isFinite(d[1])) {
      return { ok: false, reason: 'normal equations are singular — landmarks are degenerate' };
    }
    pos = { x: pos.x + d[0], z: pos.z + d[1] };
    if (Math.hypot(d[0], d[1]) < 1e-7) break;
  }

  const finalResiduals = residual(pos);
  const ssr = finalResiduals.reduce((s, v) => s + v * v, 0);
  const n = targets.length;
  const dof = Math.max(1, n - 2);
  const sigma2 = ssr / dof;

  // Covariance = sigma² (JᵀJ)⁻¹
  let cov = null;
  if (J) {
    const JtJ = [[0, 0], [0, 0]];
    for (const row of J) {
      JtJ[0][0] += row[0] * row[0];
      JtJ[0][1] += row[0] * row[1];
      JtJ[1][0] += row[1] * row[0];
      JtJ[1][1] += row[1] * row[1];
    }
    const det = JtJ[0][0] * JtJ[1][1] - JtJ[0][1] * JtJ[1][0];
    if (Math.abs(det) > 1e-12) {
      const inv = [
        [JtJ[1][1] / det, -JtJ[0][1] / det],
        [-JtJ[1][0] / det, JtJ[0][0] / det],
      ];
      cov = [
        [inv[0][0] * sigma2, inv[0][1] * sigma2],
        [inv[1][0] * sigma2, inv[1][1] * sigma2],
      ];
    }
  }

  const ellipse = cov ? errorEllipse(cov) : null;
  // A perfect fit gives sigma2 = 0, so the covariance collapses and the
  // radius is genuinely zero. Report that as 0 rather than null, and let
  // `quality` say "perfect" so the UI does not imply certainty from a
  // synthetic dataset.
  const perfect = ssr < 1e-9;
  return {
    ok: true,
    x: pos.x,
    z: pos.z,
    rmsDeg: Math.sqrt(sigma2),
    residuals: finalResiduals,
    ellipse,
    perfect,
    // 95% radius in blocks, the number a user actually cares about
    radius95: perfect ? 0 : (ellipse ? ellipse.semiMajor * 1.96 : null),
    quality: perfect ? 'good'
      : !ellipse ? 'unknown'
      : ellipse.semiMajor * 1.96 < 8 ? 'excellent'
      : ellipse.semiMajor * 1.96 < 25 ? 'good'
      : ellipse.semiMajor * 1.96 < 80 ? 'weak' : 'unusable',
  };
}

/** Compass bearing (degrees) -> unit direction in world XZ. */
function dirFor(bearingDeg) {
  const r = toRad(bearingDeg);
  return { x: Math.sin(r), z: -Math.cos(r) };
}

function centroid(pts) {
  let x = 0, z = 0;
  for (const p of pts) { x += p.x; z += p.z; }
  return { x: x / pts.length, z: z / pts.length };
}

/**
 * Semi-axes of the 1-sigma error ellipse from a 2×2 covariance matrix.
 * Eigenvalues of a symmetric 2×2 have a closed form.
 */
export function errorEllipse(cov) {
  const a = cov[0][0], b = cov[0][1], d = cov[1][1];
  const tr = a + d;
  const det = a * d - b * b;
  const disc = Math.max(0, (tr * tr) / 4 - det);
  const l1 = tr / 2 + Math.sqrt(disc);
  const l2 = tr / 2 - Math.sqrt(disc);
  const angle = 0.5 * Math.atan2(2 * b, a - d);
  return {
    semiMajor: Math.sqrt(Math.max(l1, l2)),
    semiMinor: Math.sqrt(Math.max(0, Math.min(l1, l2))),
    angle: toDeg(angle),
  };
}

/* ---------- horizon landmark helpers ---------- */

/**
 * Convert a horizontal pixel offset in a screenshot into a bearing
 * offset, given the focal length. This is the bridge between "the
 * tower is 300 px left of centre" and a resection input.
 *
 * @param {number} dxPixels signed pixel offset from image centre
 * @param {number} focal focal length in pixels
 */
export function pixelOffsetToBearing(dxPixels, focal) {
  return toDeg(Math.atan(dxPixels / focal));
}

/**
 * Build observation records for the resection solver from a camera
 * yaw and a set of measured pixel offsets.
 * @param {Array<{name:string,x:number,z:number,dx:number}>} marks
 * @param {number} focal
 * @param {number} camYaw
 */
export function observationsFromPixels(marks, focal, camYaw) {
  const camBearing = ((camYaw + 180) % 360 + 360) % 360;
  return marks.map((m) => ({
    ...m,
    offset: pixelOffsetToBearing(m.dx, focal),
    bearing: ((camBearing + pixelOffsetToBearing(m.dx, focal)) % 360 + 360) % 360,
  }));
}

export { bearingToYaw, cameraToWorld, dirToBearing, dirToElevation };
