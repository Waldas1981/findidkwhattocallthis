/* ============================================================
   astro.js — Celestial compass.

   Why this works
   --------------
   Minecraft's rendering applies no axial tilt: the sun travels a
   perfect vertical circle in the east–west plane, passing through the
   zenith at noon. Its world azimuth is therefore always exactly 90°
   (east) while rising or 270° (west) while setting. That single
   constraint lets a sun or moon in a screenshot recover the camera's
   heading without any overlay.

   Verified against minecraft.wiki (Sun, Daylight cycle):
     • "The sun and moon rise in the east and set in the west."
     • "The sun's trajectory forms a perfect vertical circle
        perpendicular to the ground plane, passing directly through the
        zenith at noon. This occurs because the rendering logic does not
        apply any Z-axis rotation or offset to simulate axial tilt."

   The 180° ambiguity
   ------------------
   A sun 30° above the eastern horizon and one 30° above the western
   horizon are pixel-identical apart from which side of the sky they
   sit on. From one still frame, "morning" and "evening" cannot be
   distinguished by colour either — dawn and dusk use the same fog.
   So the heading is reported as a pair 180° apart unless the caller
   supplies the time of day. Claiming otherwise would be a guess.

   World axes used throughout (standard Minecraft):
     +X = east,  −Z = north,  +Y = up
     Minecraft yaw: 0° = south (+Z), 90° = west (−X)
     Compass bearing: north = 0°, east = 90°
   ============================================================ */

import { toRad, toDeg } from './triangulation.js';

/** 20 real minutes, 24000 ticks. */
export const DAY_TICKS = 24000;
export const TICKS_PER_DEGREE = DAY_TICKS / 360;

/**
 * Sun position on its vertical circle.
 * @param {number} ticks game time (0 = dawn/day start, 6000 = noon)
 * @returns {{elevation:number, eastComponent:number, phase:'rising'|'setting'|'night'}}
 */
export function sunState(ticks) {
  const t = ((ticks % DAY_TICKS) + DAY_TICKS) % DAY_TICKS;
  // Minecraft clock: 0 = dawn (sun on the eastern horizon), 6000 = noon
  // (zenith), 12000 = dusk (western horizon), 18000 = midnight (nadir).
  // The elevation is therefore sin(t/24000 · 360°), and the sun is on the
  // eastern half of its circle while that sine is rising.
  const theta = (t / DAY_TICKS) * 360;
  const elevation = Math.sin(toRad(theta)) * 90;
  // cos(theta) > 0 for the first half of the arc = eastern sky.
  const eastComponent = Math.cos(toRad(theta));
  return {
    elevation,
    eastComponent,
    phase: eastComponent >= 0 ? 'rising' : 'setting',
    theta,
  };
}

/** Inverse: elevation -> the two possible tick values (AM and PM). */
export function ticksFromElevation(elevationDeg) {
  const e = Math.max(-90, Math.min(90, elevationDeg));
  const s = e / 90;
  const theta = toDeg(Math.asin(s));          // -90..90, rising arc
  const rising = ((theta / 360) * DAY_TICKS + DAY_TICKS) % DAY_TICKS;
  // the setting arc mirrors through the western half
  const setting = (((180 - theta) / 360) * DAY_TICKS + DAY_TICKS) % DAY_TICKS;
  return { rising, setting };
}

/**
 * Name the part of the day a tick value falls in.
 *
 * Minecraft's clock: 0 = sunrise, 6000 = noon, 12000 = sunset,
 * 18000 = midnight. These bands are the ones a player would actually
 * use to describe a screenshot.
 */
export function phaseFromTicks(ticks) {
  const t = ((ticks % DAY_TICKS) + DAY_TICKS) % DAY_TICKS;
  if (t < 1000) return 'sunrise';
  if (t < 5000) return 'morning';
  if (t < 7000) return 'midday';
  if (t < 11000) return 'afternoon';
  if (t < 13000) return 'sunset';
  if (t < 17000) return 'night';
  return 'late night';
}

/** Minecraft yaw -> compass bearing. bearing = yaw + 180 (mod 360). */
export function yawToBearing(yaw) {
  return ((yaw + 180) % 360 + 360) % 360;
}

/** Compass bearing -> Minecraft yaw. */
export function bearingToYaw(bearing) {
  return ((bearing - 180) % 360 + 360) % 360;
}

/**
 * Unit vector for a compass bearing + elevation, in world axes
 * (x = east, z = south, y = up). Note bearing 0 = north = −z.
 */
export function bearingElevationToDir(bearingDeg, elevationDeg) {
  const b = toRad(bearingDeg), e = toRad(elevationDeg);
  const c = Math.cos(e);
  return {
    x: c * Math.sin(b),        // east component
    y: Math.sin(e),            // up
    z: -c * Math.cos(b),       // south component (north is −z)
  };
}

/**
 * Rotate a camera-space direction into world space.
 *
 * Camera convention: looking down −Z, +X right, +Y up.
 * Rotation order: roll, then pitch, then yaw (applied to the vector).
 *
 * @param {{x:number,y:number,z:number}} v camera-space direction
 * @param {{yaw:number,pitch:number,roll:number}} o degrees
 */
export function cameraBasis(o) {
  const yaw = toRad(o.yaw || 0);
  const pitch = toRad(o.pitch || 0);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);

  // Minecraft: yaw 0 = south (+Z), yaw 90 = west (−X);
  //            pitch positive = looking down.
  //   forward = (−sin yaw · cos pitch, −sin pitch, cos yaw · cos pitch)
  const forward = { x: -sy * cp, y: -sp, z: cy * cp };
  //   right = normalise(cross(forward, worldUp))
  const right = { x: -cy, y: 0, z: -sy };
  //   up    = cross(right, forward)
  const up = {
    x: -sy * sp,
    y: cp,
    z: cy * sp,
  };
  // Roll rotates right/up about the forward axis.
  const r = toRad(o.roll || 0);
  const cr = Math.cos(r), sr = Math.sin(r);
  const rightR = {
    x: right.x * cr + up.x * sr,
    y: right.y * cr + up.y * sr,
    z: right.z * cr + up.z * sr,
  };
  const upR = {
    x: up.x * cr - right.x * sr,
    y: up.y * cr - right.y * sr,
    z: up.z * cr - right.z * sr,
  };
  return { forward, right: rightR, up: upR };
}

/**
 * Rotate a camera-space direction into world space.
 * Camera convention: +X right, +Y up, −Z forward.
 */
export function cameraToWorld(v, o) {
  const { forward, right, up } = cameraBasis(o);
  // world = x·right + y·up + z·(−forward)
  return {
    x: v.x * right.x + v.y * up.x - v.z * forward.x,
    y: v.x * right.y + v.y * up.y - v.z * forward.y,
    z: v.x * right.z + v.y * up.z - v.z * forward.z,
  };
}

/** World direction -> camera-space direction (the exact inverse above). */
export function worldToCamera(w, o) {
  const { forward, right, up } = cameraBasis(o);
  return {
    x: w.x * right.x + w.y * right.y + w.z * right.z,
    y: w.x * up.x + w.y * up.y + w.z * up.z,
    z: -(w.x * forward.x + w.y * forward.y + w.z * forward.z),
  };
}

/**
 * Project a world direction to pixel coordinates.
 * @returns {{x:number,y:number,visible:boolean,depth:number}}
 */
export function projectToPixel(w, o, focal, cx, cy) {
  const c = worldToCamera(w, o);
  const depth = -c.z;
  if (depth <= 1e-9) return { x: NaN, y: NaN, visible: false, depth };
  return {
    x: cx + (focal * c.x) / depth,
    y: cy - (focal * c.y) / depth,
    visible: true,
    depth,
  };
}

/** Compass bearing of a world direction, in degrees. */
export function dirToBearing(d) {
  return (toDeg(Math.atan2(d.x, -d.z)) + 360) % 360;
}

/** Elevation of a world direction, in degrees. */
export function dirToElevation(d) {
  const horiz = Math.hypot(d.x, d.z);
  return toDeg(Math.atan2(d.y, horiz));
}

/**
 * Solar azimuth in world compass degrees for a given sun state.
 * The sun lies exactly in the east–west plane, so this is 90 or 270.
 */
export function sunAzimuth(state) {
  return state.eastComponent >= 0 ? 90 : 270;
}

/**
 * Recover camera yaw from the sun's screen position.
 *
 * We know the sun's world azimuth is exactly 90° or 270°. Given where
 * the sun appears in the frame, the focal length, and the camera pitch
 * and roll, there is exactly one yaw that satisfies it. We solve for it
 * by bisection over the residual bearing error, which is monotonic in
 * yaw across the plausible range.
 *
 * @param {object} p
 * @param {number} p.sunX        sun pixel x
 * @param {number} p.sunY        sun pixel y
 * @param {number} p.cx          principal point x (usually width/2)
 * @param {number} p.cy          principal point y (usually height/2)
 * @param {number} p.focal       focal length in pixels
 * @param {number} p.pitch       camera pitch, degrees
 * @param {number} [p.roll]      camera roll, degrees (0 for vanilla)
 * @param {number} [p.assumeAzimuth] force 90 or 270 when time is known
 * @returns {{yaw:number, bearing:number, elevation:number,
 *            candidates:number[], ambiguous:boolean, residual:number}|null}
 */
export function solveYawFromSun(p) {
  const { sunX, sunY, cx, cy, focal, pitch } = p;
  const roll = p.roll || 0;
  if (!(focal > 0)) return null;

  // Camera-space ray through the sun pixel.
  const camDir = { x: sunX - cx, y: -(sunY - cy), z: -focal };

  const residualAt = (yaw) => {
    const w = cameraToWorld(camDir, { yaw, pitch, roll });
    return { bearing: dirToBearing(w), elevation: dirToElevation(w) };
  };

  // The sun's elevation in world space does not depend on yaw, so we can
  // read it off once and use it to disambiguate sunrise vs sunset later.
  const probe = residualAt(0);
  const sunElevation = probe.elevation;

  const azs = p.assumeAzimuth != null ? [p.assumeAzimuth] : [90, 270];
  const candidates = [];
  let bestResidual = Infinity;

  for (const targetAzimuth of azs) {
    // Find yaw in [0,360) minimising circular error to the target azimuth.
    let bestYaw = null, bestErr = Infinity;
    const N = 720;                       // 0.5° scan, then refine
    for (let i = 0; i < N; i++) {
      const yaw = (i * 360) / N;
      const { bearing } = residualAt(yaw);
      let err = bearing - targetAzimuth;
      err = ((err + 540) % 360) - 180;
      if (Math.abs(err) < bestErr) { bestErr = Math.abs(err); bestYaw = yaw; }
    }
    // refine by golden-section-ish bisection on the signed error
    if (bestYaw != null) {
      let lo = bestYaw - 1, hi = bestYaw + 1;
      for (let k = 0; k < 40; k++) {
        const mid = (lo + hi) / 2;
        const { bearing } = residualAt(mid);
        let err = ((bearing - targetAzimuth + 540) % 360) - 180;
        if (err > 0) lo = mid; else hi = mid;
      }
      const yaw = (lo + hi) / 2;
      const { bearing } = residualAt(yaw);
      let err = Math.abs(((bearing - targetAzimuth + 540) % 360) - 180);
      if (err < bestResidual) bestResidual = err;
      candidates.push({ yaw: ((yaw % 360) + 360) % 360, azimuth: targetAzimuth, error: err });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.error - b.error);
  const best = candidates[0];

  return {
    yaw: best.yaw,
    bearing: yawToBearing(best.yaw),
    elevation: sunElevation,
    candidates: candidates.map((c) => Math.round(c.yaw * 10) / 10),
    ambiguous: candidates.length > 1 &&
      Math.abs(((candidates[0].yaw - candidates[1].yaw + 540) % 360) - 180) > 170,
    residual: best.error,
    time: (() => {
      const ticks = ticksFromElevation(sunElevation);
      // Without knowing morning from evening we can still name the
      // ELEVATION band honestly: a low sun is dawn or dusk.
      const phase = phaseFromTicks(ticks.rising);
      return {
        ...ticks,
        phase,
        phaseSetting: phaseFromTicks(ticks.setting),
        // true unless we can rule out the mirror case
        phaseAmbiguous: candidates.length > 1,
      };
    })(),
  };
}

/**
 * Detect the sun or moon in a frame.
 *
 * Both are small, very bright, low-saturation blobs. The moon is dimmer
 * and greyer than the sun. We scan the upper portion of the image (they
 * are never below the horizon while visible) for the brightest compact
 * region whose colour is near-neutral and whose size is plausible.
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 * @returns {{found:boolean, x?:number, y?:number, radius?:number,
 *            brightness?:number, kind?:'sun'|'moon', score?:number}}
 */
export function detectCelestial(img, opts = {}) {
  const { width: W, height: H, data } = img;
  if (!W || !H) return { found: false };
  const skyLimit = Math.floor(H * (opts.skyFraction ?? 0.62));

  // Coarse pass: block-average to find bright regions cheaply.
  const B = 4;
  const bw = Math.floor(W / B), bh = Math.floor(skyLimit / B);
  if (bw < 2 || bh < 2) return { found: false };
  const blocks = new Float32Array(bw * bh);
  const sat = new Float32Array(bw * bh);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0, mn = 255, mx = 0, n = 0;
      for (let y = 0; y < B; y++) {
        const yy = by * B + y;
        for (let x = 0; x < B; x++) {
          const i = (yy * W + bx * B + x) * 4;
          const r = data[i], g = data[i + 1], bl = data[i + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
          sum += lum; n++;
          const hi = Math.max(r, g, bl), lo = Math.min(r, g, bl);
          if (hi < mn) mn = hi;
          if (hi > mx) mx = hi;
          void lo;
        }
      }
      const idx = by * bw + bx;
      blocks[idx] = sum / n;
      sat[idx] = mx > 0 ? (mx - mn) / mx : 0;
    }
  }

  // Brightest block sets the reference; the disc should be near it.
  let peak = 0;
  for (let i = 0; i < blocks.length; i++) if (blocks[i] > peak) peak = blocks[i];
  if (peak < 120) return { found: false, reason: `no bright region (peak luminance ${peak.toFixed(0)})` };

  const threshold = Math.max(150, peak * 0.85);
  const seen = new Uint8Array(bw * bh);
  let best = null;

  for (let start = 0; start < blocks.length; start++) {
    if (blocks[start] < threshold || seen[start]) continue;
    // flood fill 4-connected
    const stack = [start];
    seen[start] = 1;
    let n = 0, sx = 0, sy = 0, mnx = bw, mxx = 0, mny = bh, mxy = 0, satSum = 0;
    while (stack.length) {
      const idx = stack.pop();
      const x = idx % bw, y = (idx / bw) | 0;
      n++; sx += x; sy += y; satSum += sat[idx];
      if (x < mnx) mnx = x; if (x > mxx) mxx = x;
      if (y < mny) mny = y; if (y > mxy) mxy = y;
      const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [dx, dy] of nb) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
        const ni = ny * bw + nx;
        if (blocks[ni] >= threshold && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
      }
    }
    if (n < 1) continue;
    const wBlocks = mxx - mnx + 1, hBlocks = mxy - mny + 1;
    const aspect = wBlocks / Math.max(1, hBlocks);
    const fill = n / (wBlocks * hBlocks);
    // A sun/moon disc: roughly square, well filled, compact relative to frame.
    const areaFrac = (wBlocks * hBlocks) / (bw * bh);
    const plausible =
      aspect > 0.45 && aspect < 2.2 &&
      fill > 0.45 &&
      areaFrac < 0.06 &&
      wBlocks <= bw * 0.35 && hBlocks <= bh * 0.35;
    if (!plausible) continue;

    const cxB = sx / n, cyB = sy / n;
    const meanSat = satSum / n;
    const score = (blocks[start] / 255) * fill * (1 - Math.min(1, meanSat));
    if (!best || score > best.score) {
      best = {
        found: true,
        x: cxB * B + B / 2,
        y: cyB * B + B / 2,
        radius: (Math.max(wBlocks, hBlocks) * B) / 2,
        brightness: peak,
        kind: meanSat < 0.16 && peak > 200 ? 'sun' : 'moon',
        score,
        saturation: meanSat,
      };
    }
  }

  return best || { found: false, reason: 'no sun-like or moon-like disc found' };
}
