/* ============================================================
   annotate.test.mjs — the maths behind drawing on a screenshot.

   The claim being tested: if you mark two landmarks and tell the tool
   where they are, it returns YOUR position. So the test builds a scene
   from a known camera, projects the landmarks the way a renderer would,
   treats those pixels as clicks, and checks that the solve lands back on
   the camera.
   ============================================================ */

import {
  analyseDrawing, markToBearingOffset, pitchFromHorizon,
  focalFromHorizontalFov, fovHFromFocal, solveFromMarks, measurePair,
} from '../js/lib/annotate.js';
import { bearingBetween } from '../js/lib/resection.js';
import { focalFromFov, fovFromFocal } from '../js/lib/vision.js';

let pass = 0, fail = 0;
const ok = (c, n, extra = '') => {
  if (c) { pass++; console.log('  ✓', n); }
  else { fail++; console.log('  ✗', n, extra); }
};
const close = (a, b, tol, n) => ok(Math.abs(a - b) <= tol, n, `got ${a}, want ${b} ±${tol}`);

/* ------------------------------------------------------------------ */
console.log('Focal length and FOV');
{
  const f = focalFromHorizontalFov(70, 1600);
  // 1600 px wide at 70° horizontal: f = 800 / tan(35°)
  const expect = 800 / Math.tan((35 * Math.PI) / 180);
  close(f, expect, 1e-9, 'horizontal FOV 70° over 1600 px gives the right focal length');
  close(fovHFromFocal(f, 1600), 70, 1e-9, 'and it inverts back to 70°');
  ok(Math.abs(fovHFromFocal(focalFromHorizontalFov(100, 1920), 1920) - 100) < 1e-9,
    'round-trips at a different width and FOV');
}

/* ------------------------------------------------------------------ */
console.log('Click -> bearing offset');
{
  const focal = 733;
  const cx = 800;
  // A mark exactly on the principal point is dead ahead.
  close(markToBearingOffset({ x: cx, y: 300 }, cx, focal), 0, 1e-12, 'a centred mark is 0° off-axis');
  // A mark one focal length to the right is exactly 45°.
  close(markToBearingOffset({ x: cx + focal, y: 300 }, cx, focal), 45, 1e-9, 'x = f is 45°');
  // ...and symmetrically to the left.
  close(markToBearingOffset({ x: cx - focal, y: 300 }, cx, focal), -45, 1e-9, 'x = −f is −45°');
}

/* ------------------------------------------------------------------ */
console.log('Drawn horizon -> camera pitch');
{
  const height = 859, focal = 733;
  // Horizon at the centre means level.
  close(pitchFromHorizon(height / 2, height, focal).pitch, 0, 1e-9, 'a centred horizon is zero pitch');
  // Horizon ABOVE centre means looking DOWN, which is positive pitch in
  // this project's convention (verified against cameraBasis).
  const above = pitchFromHorizon(height / 2 - 100, height, focal).pitch;
  ok(above > 0, `a horizon above centre is positive pitch (${above.toFixed(2)}°)`);
  const below = pitchFromHorizon(height / 2 + 100, height, focal).pitch;
  ok(below < 0, `a horizon below centre is negative pitch (${below.toFixed(2)}°)`);
  close(above, -below, 1e-9, 'the two cases are symmetric');
}

/* ------------------------------------------------------------------ */
console.log('Full solve: mark landmarks, get your position back');
{
  const W = 1600, H = 859;
  const focal = focalFromHorizontalFov(95, W);
  const cam = { x: -600, z: 920 };
  const camYaw = 240;
  const camBearing = ((camYaw + 180) % 360 + 360) % 360;

  const landmarks = [
    { name: 'spawn', x: 0, z: 0 },
    { name: 'old base', x: 640, z: 480 },
    { name: 'tower', x: -220, z: 900 },
  ];

  // Project each landmark into a pixel the way a camera would, then feed
  // those pixels in as if they were clicks.
  const clicks = landmarks.map((m) => {
    const { bearing } = bearingBetween(cam, m);
    const off = ((bearing - camBearing + 540) % 360) - 180;
    return {
      name: m.name,
      x: W / 2 + Math.tan((off * Math.PI) / 180) * focal,
      y: H * 0.6,
      x_world: m.x,
      z_world: m.z,
    };
  });

  const drawing = analyseDrawing(
    { landmarks: clicks, horizon: null, sun: null },
    { width: W, height: H, focal, camYaw }
  );

  ok(drawing.fix && drawing.fix.ok, 'a three-landmark drawing solves');
  if (drawing.fix && drawing.fix.ok) {
    const err = Math.hypot(drawing.fix.x - cam.x, drawing.fix.z - cam.z);
    ok(err < 0.01, `recovers the camera position (error ${err.toFixed(4)} blocks)`);
    close(drawing.fix.x, cam.x, 0.01, 'X is exact');
    close(drawing.fix.z, cam.z, 0.01, 'Z is exact');
  }

  // Two landmarks alone must also work.
  const two = analyseDrawing(
    { landmarks: clicks.slice(0, 2) },
    { width: W, height: H, focal, camYaw }
  );
  ok(two.fix && two.fix.ok, 'two landmarks are enough');
  if (two.fix && two.fix.ok) {
    const err = Math.hypot(two.fix.x - cam.x, two.fix.z - cam.z);
    ok(err < 0.01, `two-ray solve is exact too (error ${err.toFixed(4)})`);
  }
}

/* ------------------------------------------------------------------ */
console.log('The solve refuses what it cannot do');
{
  const W = 1600, H = 859, focal = 733;
  // One landmark is not enough and saying "0 / 0" would be a lie.
  const one = analyseDrawing(
    { landmarks: [{ x: 900, y: 500, x_world: 0, z_world: 0 }] },
    { width: W, height: H, focal, camYaw: 0 }
  );
  ok(!one.fix, 'one landmark produces no fix at all');
  const f = one.findings.find((x) => x.kind === 'position');
  ok(f && !f.usable, 'and the read-out says the fix is unusable');
  ok(/at least two/i.test(f.detail), `with a reason that names the shortfall (${f && f.detail})`);

  // Marks without world coordinates must be reported, not silently dropped.
  const noWorld = analyseDrawing(
    { landmarks: [{ x: 100, y: 500 }, { x: 900, y: 500 }] },
    { width: W, height: H, focal, camYaw: 0 }
  );
  ok(!noWorld.fix, 'two marks with no world positions give no fix');
  const f2 = noWorld.findings.find((x) => x.kind === 'position');
  ok(f2 && /world coordinates/i.test(f2.detail), 'and explain that coordinates are missing');

  // Degenerate geometry: two landmarks in line with the camera.
  const collinear = analyseDrawing(
    { landmarks: [
      { x: 800, y: 500, x_world: 0, z_world: 0 },
      { x: 802, y: 500, x_world: 100, z_world: 0 },
    ] },
    { width: W, height: H, focal, camYaw: 180 }
  );
  ok(!collinear.fix || !collinear.fix.ok || collinear.fix.quality === 'unusable' ||
     collinear.fix.condition > 12,
    'near-collinear landmarks are reported as badly conditioned, not answered confidently');
}

/* ------------------------------------------------------------------ */
console.log('Sun click -> heading');
{
  const W = 1600, H = 859, focal = 733;
  // Put the sun a known amount off-centre and check the solver reads it.
  const d = analyseDrawing(
    { sun: { x: W / 2, y: H / 2 - 0.5 * focal } },
    { width: W, height: H, focal, camYaw: 0, pitch: 0 }
  );
  ok(d.sun && d.sun.ok, 'a clicked sun produces a heading');
  if (d.sun && d.sun.ok) {
    ok(Array.isArray(d.sun.candidates) && d.sun.candidates.length === 2,
      'two candidate headings are offered');
    ok(d.sun.ambiguous === true, 'the morning/evening ambiguity is flagged');
    ok(Math.abs(d.sun.elevation - 26.565) < 0.01,
      `elevation matches the geometry (${d.sun.elevation.toFixed(2)}° vs 26.57°)`);
  }
  // No sun marked -> no heading claimed.
  const none = analyseDrawing({ landmarks: [] }, { width: W, height: H, focal, camYaw: 0 });
  ok(!none.sun, 'no sun marked means no heading is invented');
}

/* ------------------------------------------------------------------ */
console.log('Combining horizon, sun and landmarks');
{
  const W = 1600, H = 859;
  const focal = focalFromHorizontalFov(90, W);
  // Chosen so every landmark falls inside a 90° horizontal FOV — marks
  // behind the camera cannot be clicked, so a spread like this is the
  // only physically valid setup.
  const camYaw = 290;
  const cam = { x: -490, z: 130 };
  const camBearing = ((camYaw + 180) % 360 + 360) % 360;

  const pts = [
    { name: 'a', x: 0, z: 0 },
    { name: 'b', x: 500, z: 200 },
    { name: 'c', x: -300, z: 400 },
  ];
  const marks = pts.map((m) => {
    const { bearing } = bearingBetween(cam, m);
    const off = ((bearing - camBearing + 540) % 360) - 180;
    return { name: m.name, x: W / 2 + Math.tan((off * Math.PI) / 180) * focal, y: H * 0.65, x_world: m.x, z_world: m.z };
  });

  const d = analyseDrawing(
    {
      landmarks: marks,
      horizon: [{ x: 0, y: 430 }, { x: W, y: 430 }],
      sun: null,
    },
    { width: W, height: H, focal, camYaw }
  );

  ok(d.findings.length >= 2, 'drawing a horizon and landmarks gives several findings');
  const pitch = d.findings.find((x) => x.kind === 'pitch');
  ok(pitch && pitch.usable, 'the pitch finding is present and usable');
  const pos = d.findings.find((x) => x.kind === 'position');
  ok(pos && pos.value.includes('/'), 'the position finding has X / Z in it');
  if (d.fix && d.fix.ok) {
    const err = Math.hypot(d.fix.x - cam.x, d.fix.z - cam.z);
    ok(err < 0.01, `the combined drawing still solves exactly (error ${err.toFixed(4)})`);
  }
}

/* ------------------------------------------------------------------ */
console.log('Measure tool');
{
  const W = 1600, H = 859, focal = 733;
  const m = measurePair({ x: 400, y: 500 }, { x: 1200, y: 500 }, { width: W, height: H, focal });
  ok(m.ok, 'measuring two points works');
  close(m.pixelDistance, 800, 1e-9, 'pixel distance is exact');
  close(m.inclination, 0, 1e-9, 'a horizontal pair has zero inclination');
  // A vertical pair is a right angle.
  const v = measurePair({ x: 400, y: 200 }, { x: 400, y: 600 }, { width: W, height: H, focal });
  close(Math.abs(v.inclination), 90, 1e-9, 'a vertical pair is ±90°');
}

/* ------------------------------------------------------------------ */
console.log('Empty drawing is not a crash and not a claim');
{
  const d = analyseDrawing({ landmarks: [], horizon: null, sun: null },
    { width: 800, height: 600, focal: 600 });
  ok(d.ok === true, 'an empty drawing returns cleanly');
  ok(d.findings.length === 0, 'and claims nothing');
}

/* ------------------------------------------------------------------ */
console.log('Vertical FOV is consistent with the vision module');
{
  const W = 1600, H = 859, focal = 900;
  const d = analyseDrawing({ landmarks: [] }, { width: W, height: H, focal });
  close(d.fovV, fovFromFocal(focal, H), 1e-9, 'annotate and vision agree on vertical FOV');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
