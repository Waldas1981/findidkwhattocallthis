/* ============================================================
   regions.test.mjs — does it actually SEE the picture?

   Two things are being tested, and they are different:
     GEOMETRY  where things are and how big — must always work
     LABELS    what things are made of — must work in good light, and
               must DEGRADE HONESTLY rather than guess in bad light
   ============================================================ */

import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { scanImage, sceneComposition, nearestPalette, normaliseLight, PALETTE } from '../js/lib/regions.js';
import { focalFromVerticalFov } from '../js/lib/annotate.js';

let passed = 0;
const ok = (name, fn) => { fn(); passed++; };
const near = (a, b, tol, msg) =>
  assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b} +- ${tol}, got ${a}`);

const W = 1600, H = 859, focal = focalFromVerticalFov(70, H);

/**
 * A scene whose contents are known exactly.
 * `tint` is drawn over everything to simulate a change in light level.
 */
function scene(tint) {
  const c = createCanvas(W, H);
  const x = c.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(H * 0.55);
  x.fillStyle = '#7FA8D8'; x.fillRect(0, 0, W, hz);            // sky
  x.fillStyle = '#91BD59'; x.fillRect(0, hz, W, H - hz);       // grass

  const d = 8, px = focal / d, yb = H / 2 + (focal * 1.62) / d;
  x.fillStyle = '#7F7F7F';                                      // stone
  x.fillRect(W / 2 - px, yb - 4 * px, 2 * px, 4 * px);

  const d2 = 16, px2 = focal / d2, yb2 = H / 2 + (focal * 1.62) / d2;
  x.fillStyle = '#9C7B4E';                                      // planks
  x.fillRect(350, yb2 - 3 * px2, 4 * px2, 3 * px2);

  if (tint) { x.fillStyle = tint; x.fillRect(0, 0, W, H); }
  return x.getImageData(0, 0, W, H);
}

/* ---------- the palette ---------- */

ok('every palette entry names itself', () => {
  // A lookup table that cannot reproduce its own entries is broken.
  for (const p of PALETTE) {
    const v = parseInt(p.hex.slice(1), 16);
    const got = nearestPalette((v >> 16) & 255, (v >> 8) & 255, v & 255);
    assert.equal(got.key, p.key, `${p.label} was named ${got.label}`);
  }
});

ok('naming ignores light level, because Minecraft light is monochromatic', () => {
  /*
    Dimming multiplies LINEAR light. Scaling the sRGB bytes directly is the
    wrong model — the transfer function makes it a hue shift as well as a
    darkening, which is exactly what tripped this test the first time.
  */
  const toLin = (b) => { b /= 255; return b <= 0.04045 ? b / 12.92 : ((b + 0.055) / 1.055) ** 2.4; };
  const toSrgb = (v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));

  const v = parseInt('91BD59', 16);
  const ch = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  const full = nearestPalette(ch[0], ch[1], ch[2]);
  // 30% light, applied where light actually acts.
  const dimCh = ch.map((c) => toSrgb(toLin(c) * 0.3));
  const dim = nearestPalette(dimCh[0], dimCh[1], dimCh[2]);
  assert.equal(dim.key, full.key, `dimmed to ${dim.key}`);
});

ok('naming ignores a uniform blue cast', () => {
  /*
    A colour cast is multiplicative in LINEAR light. Scaling the sRGB byte
    is not the same operation, and treating them as interchangeable is the
    mistake this test made on its first two attempts.
  */
  const toLin = (b) => { b /= 255; return b <= 0.04045 ? b / 12.92 : ((b + 0.055) / 1.055) ** 2.4; };
  const toSrgb = (v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));

  const v = parseInt('9C7B4E', 16);
  const ch = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  const plain = nearestPalette(ch[0], ch[1], ch[2]);
  // 1.6x blue in linear light: a twilight cast, not a darkening.
  const castCh = [ch[0], ch[1], toSrgb(Math.min(1, toLin(ch[2]) * 1.6))];
  const cast = nearestPalette(castCh[0], castCh[1], castCh[2]);
  assert.equal(cast.key, plain.key, `cast to ${cast.key}`);
});

ok('normaliseLight reports no correction on a black frame', () => {
  const sample = new Uint8ClampedArray(4 * 100);
  const r = normaliseLight(sample, 10, 10);
  assert.equal(r.ok, false);
});

ok('normaliseLight clamps a wild cast instead of over-correcting', () => {
  // A pure-red frame would need infinite gain; the clamp must hold.
  const sample = new Uint8ClampedArray(4 * 100);
  for (let i = 0; i < 100; i++) { sample[i * 4] = 255; }
  const r = normaliseLight(sample, 10, 10);
  assert.ok(r.ok);
  for (const g of r.gains) assert.ok(g >= 1 / 2.6 - 1e-9 && g <= 2.6 + 1e-9);
});

/* ---------- geometry ---------- */

ok('a scene is scanned and both objects are found', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  assert.equal(r.ok, true);
  assert.equal(r.count, 2, `found ${r.count}`);
});

ok('both objects are placed where they were drawn', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  const tower = r.objects.find((o) => o.box.x1 > W / 2 - 300 && o.box.x1 < W / 2);
  const hut = r.objects.find((o) => o.box.x1 < 600);
  assert.ok(tower, 'tower not found');
  assert.ok(hut, 'hut not found');
  // Drawn at x = W/2-px to W/2+px, i.e. 700..900; sampling stride allows slop.
  near(tower.box.x1, W / 2 - focal / 8, 30, 'tower left edge');
  assert.ok(hut.box.x1 < 420 && hut.box.x1 > 300, `hut left edge ${hut.box.x1}`);
});

ok('the tower measures 2 x 4 blocks at 8 blocks away', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  const tower = r.objects.find((o) => o.kindKey === 'stone');
  assert.ok(tower, 'no stone object');
  const m = tower.measurement;
  near(m.atGroundSize.blocksWide, 2, 0.25, 'width');
  near(m.atGroundSize.blocksTall, 4, 0.3, 'height');
  near(m.atGroundSize.distance, 8, 0.4, 'distance');
});

ok('the hut measures 4 x 3 blocks at 16 blocks away', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  const hut = r.objects.find((o) => o.kindKey === 'planks');
  assert.ok(hut, 'no planks object');
  const m = hut.measurement;
  near(m.atGroundSize.blocksWide, 4, 0.4, 'width');
  near(m.atGroundSize.blocksTall, 3, 0.35, 'height');
  near(m.atGroundSize.distance, 16, 1.0, 'distance');
});

ok('sky and ground are never reported as objects', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  for (const o of r.objects) {
    assert.ok(o.borderSides < 2, `${o.kind} touches ${o.borderSides} edges`);
    assert.ok(o.fillsRegion < 0.55, `${o.kind} covers ${(o.fillsRegion * 100) | 0}% of the frame`);
  }
});

ok('an empty flat frame yields no objects', () => {
  const c = createCanvas(W, H);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#91BD59'; x.fillRect(0, 0, W, H);
  const r = scanImage(x.getImageData(0, 0, W, H), null, { camera: { focal } });
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
});

ok('objects are ranked with the most object-like first', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  for (let i = 1; i < r.objects.length; i++) {
    assert.ok(r.objects[i - 1].score >= r.objects[i].score, 'not sorted by score');
  }
});

/* ---------- honesty in bad light ---------- */

ok('a daylight frame is named correctly and confidently', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  const kinds = r.objects.map((o) => o.kindKey).sort();
  assert.deepEqual(kinds, ['planks', 'stone']);
  for (const o of r.objects) assert.ok(o.confidence > 0.8, `${o.kind} only ${o.confidence}`);
});

ok('a daylight frame is not light-corrected', () => {
  // Grey-world is wrong for a blue sky over green grass; applying it here
  // measured 1.48/0.83/0.89 gains and renamed planks as terracotta.
  const r = scanImage(scene(), null, { camera: { focal } });
  assert.equal(r.lightCorrected, false);
});

ok('a night frame is still MEASURED correctly', () => {
  // The label may not survive darkness. The size must.
  const r = scanImage(scene('rgba(10,14,40,0.72)'), null, { camera: { focal } });
  assert.ok(r.count >= 1, 'night scan found nothing at all');
  const tower = r.objects
    .filter((o) => o.measurement && o.measurement.atGroundSize)
    .sort((a, b) => b.measurement.atGroundSize.blocksTall - a.measurement.atGroundSize.blocksTall)[0];
  assert.ok(tower, 'no measurable object at night');
  near(tower.measurement.atGroundSize.blocksTall, 4, 0.5, 'night height');
  near(tower.measurement.atGroundSize.distance, 8, 0.6, 'night distance');
});

ok('a night frame is light-corrected', () => {
  const r = scanImage(scene('rgba(10,14,40,0.72)'), null, { camera: { focal } });
  assert.equal(r.lightCorrected, true);
});

ok('a night frame does not claim to know the material', () => {
  // Stone came back as "Lava" before this was fixed. A wrong confident
  // label is worse than an honest unknown.
  const r = scanImage(scene('rgba(10,14,40,0.72)'), null, { camera: { focal } });
  for (const o of r.objects) {
    if (o.confidence < 0.35) {
      assert.ok(/^Unidentified/.test(o.kind), `low confidence but named "${o.kind}"`);
      assert.equal(o.kindUncertain, true);
    }
  }
  const confident = r.objects.filter((o) => o.confidence >= 0.35);
  for (const o of confident) assert.ok(!/^Unidentified/.test(o.kind));
});

ok('confidence is damped by how dark the frame was', () => {
  const day = scanImage(scene(), null, { camera: { focal } });
  const night = scanImage(scene('rgba(10,14,40,0.72)'), null, { camera: { focal } });
  const dMax = Math.max(...day.objects.map((o) => o.confidence));
  const nMax = Math.max(...night.objects.map((o) => o.confidence));
  assert.ok(nMax < dMax, `night ${nMax} was not damped below day ${dMax}`);
});

/* ---------- regions and conventions ---------- */

ok('scanImage accepts both corner spellings', () => {
  const img = scene();
  const a = scanImage(img, { x1: 0, y1: 0, x2: W - 1, y2: H - 1 }, { camera: { focal } });
  const b = scanImage(img, { x0: 0, y0: 0, x1: W - 1, y1: H - 1 }, { camera: { focal } });
  assert.equal(a.count, b.count);
});

ok('scanImage rejects NaN bounds instead of returning a clean empty result', () => {
  const r = scanImage(scene(), { x0: 0, y0: 0, x1: 100 });
  assert.equal(r.ok, false);
  assert.ok(/finite/i.test(r.reason));
});

ok('scanImage refuses a tiny region', () => {
  const r = scanImage(scene(), { x1: 0, y1: 0, x2: 4, y2: 4 });
  assert.equal(r.ok, false);
});

ok('cropping changes what is seen', () => {
  const img = scene();
  const all = scanImage(img, null, { camera: { focal } });
  // The left half contains the hut only.
  const left = scanImage(img, { x1: 0, y1: 0, x2: Math.round(W * 0.45), y2: H - 1 }, { camera: { focal } });
  assert.ok(all.count > left.count, 'cropping did not reduce the object count');
});

ok('boxes are returned in full-image coordinates under downsampling', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  assert.ok(r.stride >= 1);
  for (const o of r.objects) {
    assert.ok(o.box.x1 >= 0 && o.box.x2 <= W, `box x out of frame: ${o.box.x1}..${o.box.x2}`);
    assert.ok(o.box.y1 >= 0 && o.box.y2 <= H, `box y out of frame: ${o.box.y1}..${o.box.y2}`);
    assert.ok(o.box.x2 > o.box.x1 && o.box.y2 > o.box.y1);
  }
});

ok('a scan stays fast enough to run on a click', () => {
  const img = scene();
  const t0 = Date.now();
  scanImage(img, null, { camera: { focal } });
  const ms = Date.now() - t0;
  assert.ok(ms < 1500, `scan took ${ms}ms`);
});

/* ---------- composition ---------- */

ok('composition reports an area-weighted mix', () => {
  const comp = sceneComposition(scene());
  assert.equal(comp.ok, true);
  assert.ok(comp.kinds.length >= 1);
  const sum = comp.kinds.reduce((a, k) => a + k.fraction, 0);
  near(sum, 1, 1e-9, 'fractions must sum to 1');
});

ok('composition is sorted by area', () => {
  const comp = sceneComposition(scene());
  for (let i = 1; i < comp.kinds.length; i++) {
    assert.ok(comp.kinds[i - 1].areaPx >= comp.kinds[i].areaPx);
  }
});

ok('scan summary counts the families it found', () => {
  const r = scanImage(scene(), null, { camera: { focal } });
  assert.ok(r.summary.headline.includes(String(r.count)));
  const total = Object.values(r.summary.families).reduce((a, b) => a + b, 0);
  assert.equal(total, r.count);
});

console.log(`\n  regions: ${passed} passed\n`);
