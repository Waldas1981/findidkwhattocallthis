/* ============================================================
   measure.test.mjs — the shape-size engine.

   Every assertion compares the engine's answer against a number that
   was CONSTRUCTED from the projection maths, not eyeballed:
   a block of size s at distance d projects to f*s/d pixels and its base
   lands on row H/2 + f*1.62/d. If the engine is right it inverts that
   exactly, and if it drifts the residual says by how much.
   ============================================================ */

import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';

import {
  EYE_HEIGHT, angularSize, sizeVsDistance, distanceToGroundPoint,
  impliedBlockCounts, findShapes, measureBox, describeColour,
} from '../js/lib/measure.js';
import { focalFromVerticalFov, fovHFromFocal } from '../js/lib/annotate.js';
import { describeShapes, describeScene, CONFIDENCE_RANK } from '../js/lib/describe.js';

let passed = 0;
const ok = (name, fn) => { fn(); passed++; };
const near = (a, b, tol, msg) =>
  assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b} +- ${tol}, got ${a}`);

/* ---------- pure geometry ---------- */

const W = 1600, H = 859, FOVV = 70;
const focal = focalFromVerticalFov(FOVV, H);
const P = { width: W, height: H, focal };
const deg = (r) => (r * 180) / Math.PI;
const box = (w, h, d) => {
  // A face of w x h blocks at distance d, sitting on the ground.
  const pxw = (focal * w) / d;
  const pxh = (focal * h) / d;
  const yBase = H / 2 + (focal * EYE_HEIGHT) / d;
  return { x1: W / 2 - pxw / 2, y1: yBase - pxh, x2: W / 2 + pxw / 2, y2: yBase };
};

ok('focal matches the vertical FOV definition', () => {
  near(focal, H / (2 * Math.tan((FOVV * Math.PI) / 360)), 1e-9);
});

ok('vertical 70 on a 16:9 screen gives the wiki horizontal figure', () => {
  // minecraft.wiki/w/Options: 70 vertical -> 102.4 horizontal at 16:9.
  // Our frame is 1600x859 (1.863), a shade wider, so slightly over.
  near(fovHFromFocal(focal, W), 105.0, 0.3, 'horizontal FOV');
});

ok('angular size is the exact 2*atan form', () => {
  const a = angularSize(box(1, 1, 8), focal, P);
  assert.equal(a.ok, true);
  near(a.thetaH, deg(2 * Math.atan((focal / 8) / (2 * focal))), 1e-9);
});

ok('a face subtending the full height reports the FOV itself', () => {
  const a = angularSize({ x1: 0, y1: 0, x2: 100, y2: H }, focal, P);
  near(a.thetaV, FOVV, 1e-9);
});

ok('angular size is monotonic in distance', () => {
  const xs = [1, 2, 4, 8, 16].map((d) => angularSize(box(1, 1, d), focal, P).thetaV);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] < xs[i - 1]);
});

ok('ground distance inverts the projection exactly', () => {
  for (const d of [1, 2, 5, 17, 100]) {
    const y = H / 2 + (focal * EYE_HEIGHT) / d;
    const back = distanceToGroundPoint(y, P);
    if (!back.ok) continue; // past the bottom edge is legitimately unknown
    near(back.distance, d, 1e-9, `d=${d}`);
  }
});

ok('the horizon row carries no distance, and says so', () => {
  const r = distanceToGroundPoint(H / 2, P);
  assert.equal(r.ok, false);
  assert.ok(/horizon|infinite/i.test(r.reason));
});

ok('distance above the horizon is refused, not faked', () => {
  assert.equal(distanceToGroundPoint(H / 2 - 50, P).ok, false);
});

ok('size scales linearly with distance', () => {
  // theta is fixed by the box, so doubling distance doubles blocks.
  const a = angularSize(box(1, 1, 8), focal, P);
  const one = sizeVsDistance(a.thetaV, [10]);
  const two = sizeVsDistance(a.thetaV, [20]);
  near(two[0].blocks / one[0].blocks, 2, 1e-9);
});

ok('a 1x1 block reads back as 1x1 at every distance', () => {
  for (const d of [2, 4, 8, 16, 32, 64]) {
    const m = measureBox(box(1, 1, d), P);
    near(m.atGroundSize.blocksTall, 1, 1e-6, `height at ${d}b`);
    near(m.atGroundSize.blocksWide, 1, 1e-6, `width at ${d}b`);
    near(m.groundDistance.distance, d, 1e-6, `distance at ${d}b`);
  }
});

ok('a 2-block tower reads 2 tall, 1 wide', () => {
  const m = measureBox(box(1, 2, 8), P);
  near(m.atGroundSize.blocksTall, 2, 1e-6);
  near(m.atGroundSize.blocksWide, 1, 1e-6);
});

ok('a 3x3 wall reads 3x3', () => {
  const m = measureBox(box(3, 3, 12), P);
  near(m.atGroundSize.blocksTall, 3, 1e-6);
  near(m.atGroundSize.blocksWide, 3, 1e-6);
});

ok('whole-block sizes snap, with the residual reported', () => {
  const m = measureBox(box(1, 2, 8), P);
  assert.equal(m.snap.blocks, 2);
  assert.ok(m.snap.residual < 0.02);
  assert.equal(m.snap.plausible, true);
});

ok('implied block counts are a curve, not one guess', () => {
  const a = angularSize(box(1, 2, 8), focal, P);
  const imp = impliedBlockCounts(a.thetaV);
  assert.ok(imp.length >= 4);
  // The 2-block hypothesis must recover the distance we drew at.
  const two = imp.find((x) => x.blocks === 2);
  near(two.distance, 8, 0.05);
  // And distance grows with the block count, monotonically.
  for (let i = 1; i < imp.length; i++) assert.ok(imp[i].distance > imp[i - 1].distance);
});

ok('sizeVsDistance returns a curve over increasing range', () => {
  const a = angularSize(box(1, 1, 8), focal, P);
  const c = sizeVsDistance(a.thetaV);
  assert.ok(c.length >= 4);
  for (let i = 1; i < c.length; i++) {
    assert.ok(c[i].distance > c[i - 1].distance);
    assert.ok(c[i].blocks > c[i - 1].blocks);
  }
});

ok('measureBox reports the dependence instead of one number', () => {
  const m = measureBox(box(1, 2, 8), P);
  assert.ok(Array.isArray(m.scaling) && m.scaling.length >= 4);
  assert.ok(Array.isArray(m.implied) && m.implied.length >= 4);
});

ok('a box below the horizon gets a distance; above it does not', () => {
  assert.equal(measureBox({ x1: 700, y1: 600, x2: 760, y2: 640 }, P).groundDistance.ok, true);
  assert.equal(measureBox({ x1: 700, y1: 100, x2: 760, y2: 140 }, P).groundDistance.ok, false);
});

ok('an off-axis box is flagged as a lower bound', () => {
  const centred = measureBox(box(1, 1, 12), P).angular;
  assert.equal(centred.centred, true);
  const edge = measureBox({ x1: W - 120, y1: H - 200, x2: W - 40, y2: H - 120 }, P).angular;
  assert.ok(edge.offAxisDeg > 8);
  assert.equal(edge.centred, false);
});

ok('measureBox rejects a degenerate box', () => {
  assert.equal(measureBox({ x1: 10, y1: 10, x2: 10, y2: 10 }, P).ok, false);
});

/* ---------- segmentation on a rendered scene ---------- */

function scene() {
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(H * 0.55);
  ctx.fillStyle = '#a8d4f0'; ctx.fillRect(0, 0, W, hz);       // sky
  ctx.fillStyle = '#91BD59'; ctx.fillRect(0, hz, W, H - hz);  // plains grass

  const d = 8;
  const px = focal / d;
  const yBase = H / 2 + (focal * EYE_HEIGHT) / d;
  ctx.fillStyle = '#6b4a2a';                                   // dark oak-ish
  ctx.fillRect(W / 2 - px / 2, yBase - 2 * px, px, 2 * px);

  return { img: ctx.getImageData(0, 0, W, H), d, px, yBase };
}

ok('segmentation accepts both corner conventions', () => {
  const { img, px, yBase } = scene();
  const bx = W / 2 - px / 2, by = yBase - 2 * px;
  const pad = 20;
  // The NaN-bounds bug returned 0 blobs from a perfectly good box, which
  // reads exactly like a real "nothing here". Both spellings must agree.
  const a = findShapes(img, { x1: bx - pad, y1: by - pad, x2: bx + px + pad, y2: yBase + pad });
  const b = findShapes(img, { x0: bx - pad, y0: by - pad, x1: bx + px + pad, y1: yBase + pad });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.ok(a.blobs.length > 0);
  assert.equal(a.blobs.length, b.blobs.length);
  near(a.blobs[0].widthPx, b.blobs[0].widthPx, 1e-9);
});

ok('segmentation rejects NaN bounds instead of reporting "no shapes"', () => {
  const { img } = scene();
  const r = findShapes(img, { x0: 700, y0: 400, x1: 780 });
  assert.equal(r.ok, false);
  assert.ok(/finite/i.test(r.reason));
});

ok('a tight box finds exactly the tower', () => {
  const { img, px, yBase } = scene();
  const bx = W / 2 - px / 2, by = yBase - 2 * px;
  const r = findShapes(img, { x1: bx - 20, y1: by - 20, x2: bx + px + 20, y2: yBase + 20 });
  assert.equal(r.ok, true);
  assert.equal(r.blobs.length, 1);
  near(r.blobs[0].widthPx, px, 4, 'width');
  near(r.blobs[0].heightPx, 2 * px, 6, 'height');
  assert.ok(r.blobs[0].rectangularity > 0.9);
});

ok('the background field is never reported as a shape', () => {
  const { img } = scene();
  const r = findShapes(img, { x1: 0, y1: Math.round(H * 0.5), x2: W - 1, y2: H - 1 });
  for (const b of r.blobs) {
    assert.ok(b.borderSides < 2, 'blob touches two or more edges');
    assert.ok(b.fillsRegion < 0.55, 'blob covers most of the region');
  }
});

ok('wide bands are not mistaken for objects', () => {
  const c = createCanvas(400, 200);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#91BD59'; ctx.fillRect(0, 0, 400, 200);
  ctx.fillStyle = '#a8d4f0'; ctx.fillRect(0, 60, 400, 20);   // 20:1 band
  const r = findShapes(ctx.getImageData(0, 0, 400, 200),
    { x1: 0, y1: 0, x2: 399, y2: 199 });
  for (const b of r.blobs) {
    assert.ok(Math.max(b.aspect, 1 / b.aspect) <= 6.01, `band aspect ${b.aspect} survived`);
  }
});

/* ---------- full description ---------- */

ok('describeShapes measures the tower it isolated', () => {
  const { img, px, yBase, d } = scene();
  const bx = W / 2 - px / 2, by = yBase - 2 * px;
  const res = describeShapes(
    img, { x1: bx - 20, y1: by - 20, x2: bx + px + 20, y2: yBase + 20 }, P
  );
  assert.equal(res.ok, true);
  assert.equal(res.count, 1);
  const m = res.largest.measurement;
  near(m.groundDistance.distance, d, 0.3, 'distance');
  near(m.atGroundSize.blocksTall, 2, 0.15, 'height');
  near(m.atGroundSize.blocksWide, 1, 0.15, 'width');
  assert.equal(m.snap.blocks, 2);
});

ok('describeShapes returns a reason, not a crash, on a bad box', () => {
  const { img } = scene();
  const res = describeShapes(img, { x1: 5, y1: 5, x2: 6, y2: 6 }, P);
  assert.equal(res.ok, false);
  assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
});

ok('describeColour names a tint and reports its confidence', () => {
  const grass = describeColour({ r: 0x91, g: 0xbd, b: 0x59 });
  assert.ok(grass.nearestTint);
  assert.equal(typeof grass.confident, 'boolean');
});

ok('describeColour is stable under a small perturbation', () => {
  const a = describeColour({ r: 0x91, g: 0xbd, b: 0x59 });
  const b = describeColour({ r: 0x93, g: 0xbb, b: 0x5b });
  assert.equal(a.nearestTint.key, b.nearestTint.key);
});

/* ---------- "never just say idk" ---------- */

function skyScene() {
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(H * 0.55);
  const g = ctx.createLinearGradient(0, 0, 0, hz);
  g.addColorStop(0, '#3f7cc4'); g.addColorStop(1, '#a8d4f0');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, hz);
  ctx.fillStyle = '#91BD59'; ctx.fillRect(0, hz, W, H - hz);
  return ctx.getImageData(0, 0, W, H);
}

ok('a bare frame still yields several graded findings', () => {
  const r = describeScene(skyScene(), {});
  assert.equal(r.ok, true);
  assert.ok(r.findings.length >= 2, `only ${r.findings.length} findings`);
  assert.ok(r.strongest, 'no strongest finding');
  for (const f of r.findings) assert.ok(f.level in CONFIDENCE_RANK, `bad level ${f.level}`);
});

ok('the strongest finding is the most confident one', () => {
  const r = describeScene(skyScene(), {});
  const best = r.findings.reduce(
    (a, b) => (CONFIDENCE_RANK[a.level] <= CONFIDENCE_RANK[b.level] ? a : b)
  );
  assert.equal(r.strongest.level, best.level);
});

ok('findings never claim an exact position', () => {
  const r = describeScene(skyScene(), {});
  assert.equal(r.hasExactPosition, false);
  for (const f of r.findings) {
    assert.ok(!/^\s*-?\d+\s*,\s*-?\d+\s*$/.test(String(f.value)),
      `a bare coordinate appeared: ${f.value}`);
  }
});

ok('describeScene reports a field of view with its assumption attached', () => {
  const r = describeScene(skyScene(), { fovV: 70 });
  const fov = r.findings.find((f) => f.label === 'Field of view');
  assert.ok(fov);
  near(r.focal, focal, 1e-6);
  assert.ok(/70/.test(fov.detail), 'the assumed FOV is not stated');
});

ok('changing the FOV changes the focal length as the maths says', () => {
  const a = describeScene(skyScene(), { fovV: 70 });
  const b = describeScene(skyScene(), { fovV: 110 });
  assert.ok(b.focal < a.focal);
  near(a.focal / b.focal,
    Math.tan((110 * Math.PI) / 360) / Math.tan((70 * Math.PI) / 360), 1e-9);
});

ok('describeScene always offers a next step', () => {
  const r = describeScene(skyScene(), {});
  assert.ok(r.nextSteps.length >= 2);
  assert.ok(r.nextSteps.some((s) => /landmark|seed/i.test(s)));
});

console.log(`\n  measure: ${passed} passed\n`);
