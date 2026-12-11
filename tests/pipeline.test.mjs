/* ============================================================
   pipeline.test.mjs — End-to-end image analysis tests.

   Builds synthetic screenshots (sky + terrain + F3 overlay) and
   verifies the pipeline recovers the exact coordinates, that it
   refuses to invent coordinates when there is no overlay, and that
   seed handling is correct.
   ============================================================ */
import { createCanvas } from '@napi-rs/canvas';
import { FONT } from '../js/lib/ocr.js';
import {
  analyseImage, reportToText, proposeRegions, cropImage, mergeParses,
  seedAnalysis, estimateFov,
} from '../js/lib/pipeline.js';
import { isJavaSlimeChunk } from '../js/lib/slime.js';

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, x); } };

/* ---------- synthetic screenshot builder ---------- */
function renderTextSprite(str, px) {
  const cw = 5 * px + px;
  const W = str.length * cw + 16, H = 7 * px + 16;
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#101010';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#ffffff';
  let x = 8;
  for (const ch of str) {
    const rows = FONT[ch] || FONT[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (rows[gy][gx] === '1') ctx.fillRect(x + gx * px, 8 + gy * px, px, px);
      }
    }
    x += cw;
  }
  return c;
}

function makeScreenshot({ overlay = null, px = 4, W = 1280, H = 720, terrain = true } = {}) {
  const shot = createCanvas(W, H);
  const ctx = shot.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#6ea8e0');
  g.addColorStop(0.55, '#8fc4ea');
  g.addColorStop(0.56, '#5a7d3a');
  g.addColorStop(1, '#2f4a1c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  if (terrain) {
    for (let y = Math.floor(H * 0.56); y < H; y += 18) {
      ctx.fillStyle = (Math.floor(y / 18) % 2) ? '#4d6b31' : '#5a7d3a';
      ctx.fillRect(0, y, W, 17);
    }
  }
  if (overlay) ctx.drawImage(renderTextSprite(overlay, px), 10, 10);
  return ctx.getImageData(0, 0, W, H);
}

/* ---------- tests ---------- */

console.log('Exact coordinate recovery');
{
  const cases = [
    ['XYZ: 123.456 / 64.0 / -789.012', '123.456, 64, -789.012'],
    ['XYZ: -2518.500 / 71.0000 / 3844.250', '-2518.5, 71, 3844.25'],
    ['Block: 160 64 -45', '160, 64, -45'],
    ['XYZ: 0.000 / 90.0 / 0.000', '0, 90, 0'],
    ['XYZ: 29999999.0 / 255.0 / -29999999.0', '29999999, 255, -29999999'],
  ];
  for (const [overlay, want] of cases) {
    const rep = analyseImage(makeScreenshot({ overlay }), {});
    const got = rep.exact ? `${rep.exact.x}, ${rep.exact.y}, ${rep.exact.z}` : 'NONE';
    ok(got === want, `${overlay.slice(0, 34)}… → ${got}`, `want ${want}`);
  }
}

console.log('Glyph size robustness');
{
  for (const px of [3, 4, 5, 6]) {
    const rep = analyseImage(makeScreenshot({ overlay: 'XYZ: 512.0 / 70.0 / -1024.0', px }), {});
    const got = rep.exact ? `${rep.exact.x}, ${rep.exact.y}, ${rep.exact.z}` : 'NONE';
    ok(got === '512, 70, -1024', `${px}px glyphs → ${got}`);
  }
}

console.log('Honesty: no overlay, no coordinates');
{
  // This is the most important test in the suite. A landscape with no
  // HUD must NOT produce invented coordinates.
  const rep = analyseImage(makeScreenshot({ overlay: null }), {});
  ok(rep.ok === true, 'pipeline completes without crashing');
  ok(rep.exact === undefined, 'no coordinates are invented');
  ok(rep.confidence === 0, 'confidence is exactly 0');
  // The verdict must LEAD with what the scene yielded, and only state the
  // hard limit after that. It must never blame the absence of an F3 menu.
  ok(rep.verdict.kind === 'estimated' || rep.verdict.kind === 'partial',
    `verdict kind is ${rep.verdict.kind}`);
  ok(rep.verdict.headline.length > 0, 'verdict has a headline');
  ok(!/F3|HUD|overlay/i.test(rep.verdict.headline + ' ' + rep.verdict.detail),
    'verdict does not blame a missing overlay');
  ok(/landmark|self-similar|signal/i.test(rep.verdict.detail),
    'verdict names what would actually close the gap');
  ok(rep.provenance === 'none', 'provenance recorded as none');
}

console.log('Honesty: partial overlay');
{
  const rep = analyseImage(makeScreenshot({ overlay: 'Chunk: 7 -50' }), {});
  ok(rep.provenance === 'overlay-partial', 'chunk-only overlay detected as partial');
  ok(rep.exact && rep.exact.y === null, 'Y is reported unknown, not guessed');
  ok(rep.warnings.some((w) => /chunk/i.test(w)), 'warning explains the chunk limitation');
  ok(rep.confidence < 0.7, `confidence held at ${(rep.confidence * 100).toFixed(0)}% for a chunk-only read`);
}

console.log('Confidence is calibrated, not inflated');
{
  const rep = analyseImage(makeScreenshot({ overlay: 'XYZ: 123.456 / 64.0 / -789.012' }), {});
  ok(rep.confidence > 0.9, `exact read scores high (${(rep.confidence * 100).toFixed(1)}%)`);
  ok(rep.confidence < 1.0, 'never claims 100% — OCR can always misread');
}

console.log('Seed handling');
{
  const seed = '12345';

  // no seed -> seed stage unavailable, not fabricated
  const noSeed = analyseImage(makeScreenshot({ overlay: 'XYZ: 160 / 64 / 160' }), {});
  ok(noSeed.seed.available === false, 'without a seed the stage reports unavailable');
  ok(/no seed/i.test(noSeed.seed.reason), 'reason explains the missing seed');

  // with seed -> slime check is deterministic and matches the library
  const withSeed = analyseImage(makeScreenshot({ overlay: 'XYZ: 160 / 64 / 160' }), { seed });
  ok(withSeed.seed.available === true, 'with a seed the stage runs');
  const chunk = { x: Math.floor(160 / 16), z: Math.floor(160 / 16) };
  const expectSlime = isJavaSlimeChunk(Number(seed), chunk.x, chunk.z);
  const slimeCheck = withSeed.seed.checks.find((c) => c.kind === 'slime');
  ok(slimeCheck != null, 'slime verdict produced');
  ok(slimeCheck.value === (expectSlime ? 'SLIME CHUNK' : 'not a slime chunk'),
    `slime verdict agrees with the verified library (${slimeCheck.value})`);
  ok(withSeed.seed.grid.length === 9 && withSeed.seed.grid[0].length === 9, 'local slime map is 9×9');
}

console.log('Region proposal sanity');
{
  const regions = proposeRegions(1920, 1080);
  ok(regions.length >= 4, `${regions.length} regions proposed`);
  ok(regions.every((r) => r.x >= 0 && r.y >= 0 && r.x + r.w <= 1920 && r.y + r.h <= 1080),
    'all regions lie inside the image');
  const crop = cropImage({ width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4).fill(9) }, 10, 20, 30, 40);
  ok(crop.width === 30 && crop.height === 40, 'crop dimensions correct');
  ok(crop.data[0] === 9, 'crop copies pixel data');
  // out-of-bounds crops must clamp, not throw
  const clamp = cropImage({ width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) }, 90, 90, 50, 50);
  ok(clamp.width === 10 && clamp.height === 10, 'crop clamps to image bounds');
}

console.log('Parse merging prefers the best reading');
{
  const first = { pos: { x: 1, y: 2, z: 3 }, raw: 'a' };
  const better = { pos: { x: 1, y: 2, z: 3.456 }, biome: 'minecraft:plains', raw: 'b' };
  const merged = mergeParses([first, better], better);
  ok(merged.pos.z === 3.456, 'preferred parse wins for coordinates');
  ok(merged.biome === 'minecraft:plains', 'fields are merged across parses');
}

console.log('Geometry stage reports honestly');
{
  // A frame with regular horizontal banding should yield an FOV estimate.
  const striped = makeScreenshot({ terrain: true });
  const g1 = estimateFov(striped);
  ok(typeof g1.ok === 'boolean', 'geometry always returns a decision');

  // A flat image has no lattice, so it must decline.
  const flat = createCanvas(640, 480);
  const fctx = flat.getContext('2d');
  fctx.fillStyle = '#808080';
  fctx.fillRect(0, 0, 640, 480);
  const g2 = estimateFov(fctx.getImageData(0, 0, 640, 480));
  ok(g2.ok === false, 'flat image produces no FOV claim');
  ok(typeof g2.reason === 'string' && g2.reason.length > 0, `declines with a reason: "${g2.reason}"`);
}

console.log('Performance');
{
  const shot = makeScreenshot({ overlay: 'XYZ: 123.456 / 64.0 / -789.012' });
  const t = Date.now();
  analyseImage(shot, { seed: '12345' });
  const ms = Date.now() - t;
  ok(ms < 2000, `full 1280×720 analysis in ${ms}ms (budget 2000ms)`);
}

console.log('Report text export');
{
  const rep = analyseImage(makeScreenshot({ overlay: 'XYZ: 10 / 20 / 30' }), { seed: '99' });
  const txt = reportToText(rep);
  ok(/position: 10, 20, 30/.test(txt), 'export contains the position');
  ok(/confidence/.test(txt), 'export contains confidence');
  const none = reportToText(analyseImage(makeScreenshot({}), {}));
  // The export must report the scene read, not just a bare failure.
  ok(/heading:/.test(none), 'export reports the heading line even when absent');
  ok(/landmark/.test(none), 'export points at the resection path');
  ok(!/F3\/HUD/.test(none), 'export does not blame a missing overlay');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
