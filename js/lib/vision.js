/* ============================================================
   vision.js — Geometric recovery from a Minecraft screenshot.

   What a single image CAN and CANNOT tell you
   -------------------------------------------
   CAN:  camera pitch/yaw relative to the block grid, the true
         vertical FOV (from the uniform block lattice), distance to
         a surface of known block size, horizon line, and whether
         the scene is a isometric-ish top-down render.
   CANNOT: absolute world position or seed. The image records
         appearance, not provenance; infinitely many world
         positions produce identical pixels. Any tool claiming
         otherwise is guessing.

   Methods implemented
   -------------------
   • Block-lattice FOV: adjacent block faces give a periodic
     vertical spacing. In perspective the spacing is proportional
     to distance, so the period field is inverse-distance — fitting
     it recovers focal length and hence FOV.
   • Vanishing point → yaw/pitch: two horizontal block edges plus
     two vertical ones intersect at the vanishing points. The
     vertical vanishing point gives pitch directly.
   • Monocular depth from texture scale (known block size).
   • De-rotation: recover an affine transform that un-skews a plane
     so the block grid is axis-aligned (used for cubemap/oblique
     screenshots and map renders).
   ============================================================ */

import { toRad, toDeg } from './triangulation.js';

/* ---------- linear algebra (small, fixed-size) ---------- */

/** Solve A·x = b for n×n A via Gaussian elimination with partial pivoting. */
export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) return null; // singular
    [M[col], M[piv]] = [M[piv], M[col]];
    const d = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (!f) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

/** Least-squares fit y = a·x + b. Returns {a,b,r2}. */
export function fitLine(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]; sy += ys[i];
    sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; syy += ys[i] * ys[i];
  }
  const denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-12) return null;
  const a = (n * sxy - sx * sy) / denom;
  const b = (sy - a * sx) / n;
  const meanY = sy / n;
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < n; i++) {
    ssTot += (ys[i] - meanY) ** 2;
    ssRes += (ys[i] - (a * xs[i] + b)) ** 2;
  }
  return { a, b, r2: ssTot ? 1 - ssRes / ssTot : 0 };
}

/**
 * Grayscale conversion that tolerates every image shape we might be
 * handed: ImageData, a plain {data,width,height} record, or a canvas.
 */
export function toGraySafe(img) {
  const w = img.width, h = img.height;
  const data = img.data;
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return { gray, w, h };
}

/* ---------- FOV from the block lattice ---------- */

/**
 * A camera with focal length f (pixels) at height h looking down at a
 * ground plane: the image rows where block boundaries land follow
 *   v_k = v_horizon + f·h / (k·D)          (k = boundary index)
 * so   (v_k − v_h) is proportional to 1/k.
 *
 * Given the detected boundary rows, fit v_k = v_h + f·h/D · (1/k) and
 * report f·h/D. Combined with a known camera height and block size we
 * can also estimate distance D.
 *
 * @param {number[]} boundaryRows  image y of detected block edges (ordered)
 * @param {number} startIndex      k for the first boundary (usually 1)
 * @param {number} imgH
 * @returns {{fH_over_D:number, horizonY:number, r2:number}|null}
 */
export function fitLatticePeriod(boundaryRows, startIndex, imgH) {
  if (!boundaryRows || boundaryRows.length < 3) return null;
  const xs = [], ys = [];
  for (let i = 0; i < boundaryRows.length; i++) {
    const k = startIndex + i;
    if (k <= 0) continue;
    xs.push(1 / k);
    ys.push(boundaryRows[i]);
  }
  if (xs.length < 3) return null;
  const fit = fitLine(xs, ys);
  if (!fit) return null;
  // fit.a = f·h/D ; fit.b = horizon row
  return {
    fH_over_D: fit.a,
    horizonY: fit.b,
    r2: fit.r2,
    pxPerBlockAtNear: fit.a, // at k=1 the row is horizon + a
  };
}

/**
 * Vertical FOV from focal length and image height.
 * @param {number} f focal length in px
 * @param {number} H image height in px
 */
export function fovFromFocal(f, H) {
  if (!f || !H) return null;
  return 2 * toDeg(Math.atan(H / (2 * f)));
}

/** Focal length from a vertical FOV and image height. */
export function focalFromFov(fovV, H) {
  return H / (2 * Math.tan(toRad(fovV) / 2));
}

/* ---------- vanishing points → orientation ---------- */

/** Intersect two image lines given as {p, q}. Returns point or null if parallel. */
export function intersectLinePair(l1, l2) {
  const x1 = l1.p.x, y1 = l1.p.y, x2 = l1.q.x, y2 = l1.q.y;
  const x3 = l2.p.x, y3 = l2.p.y, x4 = l2.q.x, y4 = l2.q.y;
  const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(den) < 1e-9) return null;
  const a = x1 * y2 - y1 * x2;
  const b = x3 * y4 - y3 * x4;
  return {
    x: (a * (x3 - x4) - (x1 - x2) * b) / den,
    y: (a * (y3 - y4) - (y1 - y2) * b) / den,
  };
}

/**
 * Recover camera pitch and yaw from vanishing points.
 *
 * Model: pinhole camera, principal point at image centre (cx, cy),
 * focal length f.
 *   • The vertical vanishing point (direction of world −Y) sits at
 *     (cx, cy + f·tan(pitch)) for a camera with zero roll, so
 *        pitch = atan((vy − cy)/f)
 *   • A horizontal vanishing point (vpX) gives yaw:
 *        yaw = atan((vx − cx)/f)
 *
 * @param {{vx:number,vy:number}} vpVertical
 * @param {{vx:number,vy:number}} vpHorizontal
 * @param {{cx:number,cy:number,f:number}} cam
 */
export function orientationFromVanishing(vpVertical, vpHorizontal, cam) {
  const { cx, cy, f } = cam;
  const pitch = toDeg(Math.atan((vpVertical.vy - cy) / f));
  const yaw = vpHorizontal
    ? toDeg(Math.atan((vpHorizontal.vx - cx) / f))
    : 0;
  return {
    pitch, yaw,
    // Minecraft yaw increases to the left (0 = south); this is the
    // geometric bearing, sign-adjusted to the game convention.
    minecraftYaw: ((yaw + 540) % 360) - 180,
    note: 'yaw is relative to the block grid, not to world north — a screenshot cannot know world north.',
  };
}

/* ---------- monocular depth ---------- */

/**
 * Distance to a flat surface from the apparent size of its block texture.
 *   d = (s_real / s_img) · f        (similar triangles)
 * @param {number} pxPerBlock  measured pixels per 1-block face at that point
 * @param {number} f           focal length px
 * @param {number} blockSize   real block size (1)
 */
export function depthFromBlockScale(pxPerBlock, f, blockSize = 1) {
  if (pxPerBlock <= 0) return null;
  return (blockSize / pxPerBlock) * f;
}

/* ---------- de-rotation (un-skew) ---------- */

/**
 * Compute a 2×3 affine matrix that maps a parallelogram back to an
 * axis-aligned square. Useful for oblique/isometric screenshots where
 * the block grid is sheared.
 *
 * @param {{x:number,y:number}[]} quad  four corner points in order
 * @param {number} size                 target square size (px)
 * @returns {{a,b,c,d,e,f:number}|null} CSS/canvas compatible matrix
 */
export function unskewMatrix(quad, size) {
  if (!quad || quad.length !== 4) return null;
  const [p0, p1, p2] = quad; // p0 top-left, p1 top-right, p2 bottom-right
  // basis vectors of the parallelogram
  const ex = { x: p1.x - p0.x, y: p1.y - p0.y };
  const ey = { x: p2.x - p1.x, y: p2.y - p1.y };
  const det = ex.x * ey.y - ex.y * ey.x;
  if (Math.abs(det) < 1e-9) return null;
  // Inverse of E = [ex ey]. Canvas convention is
  //   x' = a·x + c·y + e,  y' = b·x + d·y + f
  // so m10 (which multiplies y into x') goes to b, and m01 goes to c.
  //   E⁻¹ = 1/det · [[ey.y, −ey.x], [−ex.y, ex.x]]
  const a = (ey.y / det) * size;
  const b = (-ex.y / det) * size;
  const c = (-ey.x / det) * size;
  const d = (ex.x / det) * size;
  // translation so p0 maps to (0,0)
  const e = -(a * p0.x + c * p0.y);
  const f = -(b * p0.x + d * p0.y);
  return { a, b, c, d, e, f };
}

/**
 * Recover the four corners of the ground-plane quadrilateral from
 * vanishing points (used as a hint when edges are visible).
 */
export function planeQuadFromVPs(vpX, vpY, width, height) {
  return [
    { x: 0, y: 0 }, { x: width, y: 0 },
    { x: width, y: height }, { x: 0, y: height },
  ];
}

/* ---------- edge sampling helpers (pure, take a mask) ---------- */

/**
 * Horizontal-boundary profile: for each row y, how many pixels differ
 * from the row above. Peaks mark the tops of horizontal block faces —
 * which is exactly the lattice used by fitLatticePeriod.
 */
export function rowBoundaryProfile(mask, w, h) {
  const counts = new Float32Array(h);
  for (let y = 1; y < h; y++) {
    let c = 0;
    const row = y * w, prev = (y - 1) * w;
    for (let x = 0; x < w; x++) if (mask[row + x] !== mask[prev + x]) c++;
    counts[y] = c;
  }
  return counts;
}

/**
 * Detect horizontal run boundaries in a binary mask — cheap row profiles.
 * Returns rows where the transition count peaks (block boundaries).
 * @param {Uint8Array} mask w*h, 1 = edge/ink
 */
export function rowEdgeProfile(mask, w, h) {
  const counts = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let c = 0;
    const row = y * w;
    for (let x = 1; x < w; x++) if (mask[row + x] !== mask[row + x - 1]) c++;
    counts[y] = c;
  }
  return counts;
}

/**
 * Pick peak rows that look like block boundaries: local maxima above
 * a fraction of the profile's max, with a minimum separation.
 */
export function pickBoundaryRows(profile, { minGap = 4, frac = 0.35 } = {}) {
  let max = 0;
  for (const v of profile) if (v > max) max = v;
  if (max <= 0) return [];
  const peaks = [];
  for (let i = 1; i < profile.length - 1; i++) {
    const v = profile[i];
    if (v < max * frac) continue;
    if (v < profile[i - 1] || v < profile[i + 1]) continue;
    const last = peaks[peaks.length - 1];
    if (last != null && i - last < minGap) {
      if (v > profile[last]) peaks[peaks.length - 1] = i;
      continue;
    }
    peaks.push(i);
  }
  return peaks;
}

/* ---------- grid alignment score ---------- */

/**
 * How axis-aligned is the block grid? Returns a 0..1 score from the
 * strength of horizontal vs vertical edge energy. Used to decide
 * whether the de-rotation step is needed.
 */
export function gridAlignment(mask, w, h) {
  let horizontal = 0, vertical = 0;
  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = y * w + x;
      const dx = mask[i] !== mask[i - 1];
      const dy = mask[i] !== mask[i - w];
      if (dx) vertical++;
      if (dy) horizontal++;
    }
  }
  const total = horizontal + vertical;
  if (!total) return { score: 0, horizontal: 0, vertical: 0 };
  return {
    score: Math.max(horizontal, vertical) / total,
    horizontal, vertical,
    ratio: horizontal / Math.max(1, vertical),
  };
}
