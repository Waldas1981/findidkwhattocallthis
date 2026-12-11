/* ============================================================
   annotate.js — the maths behind drawing on a screenshot.

   Everything the annotation canvas can measure is computed here, as
   pure functions over a list of marks, so it can be tested without a
   DOM. The UI in js/ui/annotate-ui.js is only presentation.

   THREE THINGS YOU CAN DO BY DRAWING

   1. Landmark pick -> resection.
      Mark two or more points you know the world position of. Each mark
      gives a pixel offset from the image centre, which converts to a
      bearing offset through the focal length:
          beta = atan(dx / f)
      Feed those to resection.js and you get an exact X/Z.

   2. Horizon line -> camera pitch.
      The horizon is where elevation 0 projects. Drawing it and reading
      its row gives
          pitch = atan((H/2 - y_horizon) / f)
      which the sun compass needs, and which is otherwise assumed.

   3. Sun click -> heading.
      Click the sun and the solve is exact rather than detected. Same
      solver, better input.

   The focal length is the one quantity drawing cannot invent. It is set
   by the FOV, which is a client setting, so it is an input with a
   clearly-labelled default and the resulting error is reported.
   ============================================================ */

import { pixelOffsetToBearing, solveFromBearings, solveLeastSquares } from './resection.js';
import { solveYawFromSun } from './astro.js';
import { focalFromFov, fovFromFocal } from './vision.js';
import { measureBox } from './measure.js';

export const TOOLS = [
  { key: 'landmark', label: 'Landmark', hint: 'Click a landmark you know the X/Z of' },
  { key: 'horizon', label: 'Horizon', hint: 'Click two points along the horizon' },
  { key: 'sun', label: 'Sun or moon', hint: 'Click the centre of the sun or moon' },
  { key: 'measure', label: 'Measure', hint: 'Click two points to read the angle between them' },
  { key: 'box', label: 'Size a shape', hint: 'Drag a box around a shape to measure it in blocks' },
  { key: 'scan', label: 'Scan image', hint: 'The scanner finds everything it can see, boxes each one and measures it' },
];

/**
 * Pixel offset from the principal point -> bearing offset.
 * Positive pixels to the right of centre are clockwise (increasing yaw).
 */
export function markToBearingOffset(mark, cx, focal) {
  return pixelOffsetToBearing(mark.x - cx, focal);
}

/** Camera pitch implied by a drawn horizon line. */
export function pitchFromHorizon(horizonY, height, focal) {
  const cy = height / 2;
  return {
    pitch: Math.atan((cy - horizonY) / focal) * (180 / Math.PI),
    // How wrong is this if the focal length is wrong? First-order.
    perPx: (180 / Math.PI) * (focal / (focal * focal + (cy - horizonY) ** 2)),
  };
}

/**
 * Minecraft's FOV slider is VERTICAL. Verified against the wiki's own
 * table: setting 70 on a 16:9 display gives 102.4° horizontal, and
 *     2·atan(tan(70/2)·16/9) = 102.4°
 * matches exactly. Treating the slider as horizontal (an easy mistake,
 * and one this project made at first) puts the focal length off by about
 * 30%, which turns a 500-block baseline into a 150-block error.
 */
export function focalFromVerticalFov(fovVDeg, height) {
  return height / (2 * Math.tan((fovVDeg * Math.PI) / 360));
}

/** Horizontal FOV implied by a focal length and image width. */
export function fovHFromFocal(focal, width) {
  return (2 * Math.atan(width / (2 * focal)) * 180) / Math.PI;
}

/** Vertical FOV implied by a focal length and image height. */
export function fovVFromFocal(focal, height) {
  return (2 * Math.atan(height / (2 * focal)) * 180) / Math.PI;
}

/** Focal length from a horizontal FOV. Kept for callers that really mean horizontal. */
export function focalFromHorizontalFov(fovHDeg, width) {
  return width / (2 * Math.tan((fovHDeg * Math.PI) / 360));
}

/** Horizontal FOV from a vertical one, at a given aspect ratio. */
export function horizontalFromVertical(fovVDeg, aspect) {
  return (2 * Math.atan(Math.tan((fovVDeg * Math.PI) / 360) * aspect) * 180) / Math.PI;
}

/** Every FOV the user might have set, with both axes spelled out. */
export function fovSummary(focal, width, height) {
  return {
    focal,
    fovH: fovHFromFocal(focal, width),
    fovV: fovVFromFocal(focal, height),
    aspect: width / height,
  };
}

/**
 * Solve a position from landmark marks.
 *
 * @param {Array<{x:number,y:number,x_world:number,z_world:number,name?:string}>} marks
 * @param {{width:number,height:number,focal:number,camYaw:number}} p
 */
export function solveFromMarks(marks, p) {
  const usable = marks.filter(
    (m) => Number.isFinite(m.x_world) && Number.isFinite(m.z_world)
  );
  if (usable.length < 2) {
    return {
      ok: false,
      reason: `need two landmarks with world coordinates — ${usable.length} given`,
    };
  }

  const cx = p.width / 2;
  const offsets = usable.map((m) => markToBearingOffset(m, cx, p.focal));
  const camBearing = ((p.camYaw + 180) % 360 + 360) % 360;
  const bearings = offsets.map((o) => ((camBearing + o) % 360 + 360) % 360);
  const targets = usable.map((m) => ({ x: m.x_world, z: m.z_world }));

  // Angular spread tells us whether the two-ray solve is conditioned at
  // all, before we bother running it.
  const spread = Math.max(...offsets) - Math.min(...offsets);

  if (usable.length === 2) {
    const fix = solveFromBearings(targets, offsets, p.camYaw);
    if (!fix.ok) return { ok: false, reason: fix.reason, spread };
    return { ok: true, kind: 'two-ray', ...fix, used: usable, offsets, spread };
  }
  const fix = solveLeastSquares(targets, bearings);
  if (!fix.ok) return { ok: false, reason: fix.reason, spread };
  return { ok: true, kind: 'least-squares', ...fix, used: usable, offsets, spread };
}

/** Solve heading from a clicked sun. */
export function solveFromSunClick(point, p) {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { ok: false, reason: 'no sun marked' };
  }
  const sol = solveYawFromSun({
    sunX: point.x,
    sunY: point.y,
    cx: p.width / 2,
    cy: p.height / 2,
    focal: p.focal,
    pitch: p.pitch || 0,
    assumeAzimuth: p.assumeAzimuth,
  });
  if (!sol) return { ok: false, reason: 'the sun solver did not converge' };
  return { ok: true, ...sol };
}

/**
 * Angle between two drawn points, in degrees, together with the bearing
 * offset each one represents. Used by the Measure tool to explain the
 * geometry without committing to a solve.
 */
export function measurePair(a, b, p) {
  const cx = p.width / 2;
  const oa = markToBearingOffset(a, cx, p.focal);
  const ob = markToBearingOffset(b, cx, p.focal);
  const dx = b.x - a.x, dy = b.y - a.y;
  const px = Math.hypot(dx, dy);
  return {
    ok: true,
    pixelDistance: px,
    offA: oa,
    offB: ob,
    angularSeparation: Math.abs(ob - oa),
    // A drawn line's inclination, useful for a horizon drawn freehand.
    inclination: (Math.atan2(dy, dx) * 180) / Math.PI,
    midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  };
}

/**
 * The full read-out for a drawing session.
 * This is what the panel displays, and what the tests pin.
 */
/**
 * Measure a box drawn around a shape.
 * The box must sit on the ground for the distance step to work, so the
 * bottom edge is what matters — it is the contact line with the world.
 */
export function analyseBox(box, p, opts = {}) {
  if (!box || !Number.isFinite(box.x1)) {
    return { ok: false, reason: 'no box drawn' };
  }
  const rect = {
    x1: Math.min(box.x1, box.x2),
    y1: Math.min(box.y1, box.y2),
    x2: Math.max(box.x1, box.x2),
    y2: Math.max(box.y1, box.y2),
  };
  if (Math.abs(rect.x2 - rect.x1) < 3 || Math.abs(rect.y2 - rect.y1) < 3) {
    return { ok: false, reason: 'the box is too small to measure — draw it wider' };
  }
  return { ok: true, rect, measurement: measureBox(rect, p, opts) };
}

export function analyseDrawing(drawing, p) {
  const out = {
    ok: true,
    focal: p.focal,
    fovH: fovHFromFocal(p.focal, p.width),
    fovV: fovFromFocal(p.focal, p.height),
    findings: [],
  };

  const marks = drawing.landmarks || [];
  const horizon = drawing.horizon || null;
  const sun = drawing.sun || null;

  // 1. Horizon -> pitch.
  let pitch = p.pitch || 0;
  if (horizon && horizon.length === 2) {
    const yMid = (horizon[0].y + horizon[1].y) / 2;
    const pr = pitchFromHorizon(yMid, p.height, p.focal);
    pitch = pr.pitch;
    out.pitch = {
      ...pr,
      y: yMid,
      inclination: (Math.atan2(horizon[1].y - horizon[0].y, horizon[1].x - horizon[0].x) * 180) / Math.PI,
    };
    out.findings.push({
      kind: 'pitch',
      label: 'Camera pitch',
      value: `${pr.pitch.toFixed(1)}°`,
      detail: `horizon at row ${yMid.toFixed(0)} of ${p.height}`,
      usable: true,
    });
  }

  // 2. Sun -> heading.
  if (sun) {
    const sol = solveFromSunClick(sun, { ...p, pitch });
    out.sun = sol;
    if (sol.ok) {
      out.findings.push({
        kind: 'heading',
        label: 'Heading from the sun',
        value: sol.ambiguous
          ? `${sol.candidates[0]}° or ${sol.candidates[1]}°`
          : `${sol.bearing.toFixed(1)}°`,
        detail: `sun at ${sol.elevation.toFixed(1)}° elevation${sol.ambiguous ? ' · morning/evening ambiguous' : ''}`,
        usable: true,
        ambiguous: sol.ambiguous,
      });
    } else {
      out.findings.push({ kind: 'heading', label: 'Heading from the sun', value: '—', detail: sol.reason, usable: false });
    }
  }

  // 3. Landmarks -> position.
  const withWorld = marks.filter((m) => Number.isFinite(m.x_world) && Number.isFinite(m.z_world));
  out.landmarkCount = marks.length;
  out.locatedCount = withWorld.length;

  if (marks.length) {
    // Without a yaw we still know the ANGLES between landmarks, which is
    // enough to report the geometry even when we cannot solve.
    const offsets = marks.map((m) => markToBearingOffset(m, p.width / 2, p.focal));
    out.angles = offsets.map((o, i) => ({ name: marks[i].name || `#${i + 1}`, offset: o }));

    if (withWorld.length >= 2) {
      const fix = solveFromMarks(marks, { ...p, pitch });
      out.fix = fix;
      if (fix.ok) {
        out.findings.push({
          kind: 'position',
          label: 'Position',
          value: `${fix.x.toFixed(1)} / ${fix.z.toFixed(1)}`,
          detail: fix.kind === 'two-ray'
            ? `two-ray intersection · conditioning ${fix.condition.toFixed(2)} (${fix.quality})`
            : `least-squares over ${withWorld.length} landmarks · 95% radius ${fix.radius95.toFixed(1)} blocks`,
          usable: fix.quality === 'excellent' || fix.quality === 'good',
          quality: fix.quality,
        });
      } else {
        out.findings.push({ kind: 'position', label: 'Position', value: '—', detail: fix.reason, usable: false });
      }
    } else {
      out.findings.push({
        kind: 'position',
        label: 'Position',
        value: '—',
        detail: `${withWorld.length} of ${marks.length} marks have world coordinates. ` +
          'Mark at least two landmarks and type where they actually are.',
        usable: false,
      });
    }
  }

  return out;
}
