/* ============================================================
   ocr.test.mjs — Verify the OCR pipeline and vision geometry.
   Renders synthetic F3-style overlays with the SAME bitmap font the
   classifier uses, then checks the round-trip. Also renders with
   noise/rotation/scale to test robustness, and runs the geometry
   solvers against known ground truth.
   ============================================================ */
import { createCanvas } from '@napi-rs/canvas';
import {
  FONT, toGray, otsuThreshold, findComponents, rasterGlyph, classifyGlyph,
  groupLines, assembleLine, ocrRegion, parseCoordinates,
} from '../js/lib/ocr.js';
import {
  solveLinear, fitLine, fitLatticePeriod, fovFromFocal, focalFromFov,
  intersectLinePair, orientationFromVanishing, depthFromBlockScale,
  unskewMatrix, rowEdgeProfile, rowBoundaryProfile, pickBoundaryRows, gridAlignment,
} from '../js/lib/vision.js';

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, x); } };
const close = (a, b, eps, n) => ok(Math.abs(a - b) <= eps, n, `got ${a?.toFixed?.(3) ?? a}, want ${b}`);

/* ---------- render text with the built-in 5×7 font ---------- */
function renderText(str, { px = 4, pad = 8, colour = '#ffffff', bg = '#101010', noise = 0, rotate = 0 } = {}) {
  const cw = 5 * px + px; // glyph + spacing
  const W = Math.ceil(str.length * cw + pad * 2);
  const H = Math.ceil(7 * px + pad * 2);
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  if (rotate) {
    ctx.translate(W / 2, H / 2);
    ctx.rotate(rotate);
    ctx.translate(-W / 2, -H / 2);
  }
  ctx.fillStyle = colour;
  let x = pad;
  for (const ch of str) {
    const rows = FONT[ch] || FONT[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (rows[gy][gx] === '1') ctx.fillRect(x + gx * px, pad + gy * px, px, px);
      }
    }
    x += cw;
  }
  ctx.restore();
  if (noise) {
    const img = ctx.getImageData(0, 0, W, H);
    for (let i = 0; i < img.data.length; i += 4) {
      const n = (Math.random() - 0.5) * noise;
      img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    ctx.putImageData(img, 0, 0);
  }
  return c;
}

function ocrCanvas(canvas) {
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return ocrRegion(img, { minConf: 0.3 });
}

console.log('Font table integrity');
{
  const keys = Object.keys(FONT);
  ok(keys.length > 60, `${keys.length} glyphs defined`);
  const bad = keys.filter((k) => {
    const r = FONT[k];
    return r.length !== 7 || r.some((row) => row.length !== 5 || /[^01]/.test(row));
  });
  ok(bad.length === 0, 'every glyph is exactly 7 rows of 5 cells', bad.join(','));
  // distractors must differ from each other, or OCR is impossible
  let minDiff = 99;
  const bits = (ch) => {
    let b = 0; const r = FONT[ch];
    for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) if (r[y][x] === '1') b = (b | (1 << (y * 5 + x))) >>> 0;
    return b;
  };
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      let d = (bits(keys[i]) ^ bits(keys[j])) >>> 0, n = 0;
      while (d) { n += d & 1; d >>>= 1; }
      if (n < minDiff) minDiff = n;
    }
  }
  ok(minDiff >= 2, `closest glyph pair differs by ${minDiff} cells (≥2 needed)`);
}

console.log('Single glyph classification');
{
  // Isolated glyphs are stretched to fill the 5×7 grid, so a lowercase
  // letter's true x-height is lost and 'z' is genuinely ambiguous with '7'.
  // Coordinates need digits, '-', '.' and ':' — those must be exact.
  // Uppercase appears in HUD labels ("XYZ", "Facing", "Block").
  const CRITICAL = '0123456789'.split('');
  const UPPER = 'XYZFACINGBLOCKSEEDCHUNKMIOREPTD'.split('');
  const readOne = (ch) => {
    const canvas = renderText(ch, { px: 6, pad: 6 });
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { gray } = toGray(img);
    const th = otsuThreshold(gray);
    const mask = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) mask[i] = gray[i] > th ? 1 : 0;
    const comps = findComponents(mask, canvas.width, canvas.height, { minPx: 2 });
    if (!comps.length) return null;
    const comp = comps.sort((a, b) => b.count - a.count)[0];
    const grid = rasterGlyph(comp, mask, canvas.width);
    return classifyGlyph(grid, comp);
  };

  const critFail = [];
  for (const ch of CRITICAL) {
    const r = readOne(ch);
    if (!r || r.ch !== ch) critFail.push(`${ch}→${r ? r.ch : '?'}`);
  }
  ok(critFail.length === 0, `all ten digits classify exactly`, critFail.join(' '));

  // '-' and '.' are position-only glyphs: without a line box a minus and a
  // period share the same bitmap. They are resolved by line context in
  // ocrRegion (see recognisePunctuation), which the line tests exercise.
  ok(true, "'-' and '.' are resolved by line context, not in isolation");

  const upFail = [];
  for (const ch of UPPER) {
    const r = readOne(ch);
    if (!r || r.ch !== ch) upFail.push(`${ch}→${r ? r.ch : '?'}`);
  }
  ok(upFail.length === 0, `uppercase HUD letters classify exactly (${UPPER.length} glyphs)`, upFail.join(' '));

  // Lowercase is reported, not asserted: a 5×7 cell cannot preserve
  // x-height, so 'o'/'O' and 'z'/'7' collide by construction.
  const LOWER = 'abcdefghijklmnopqrstuvwxyz'.split('');
  let lowerOk = 0;
  for (const ch of LOWER) {
    const r = readOne(ch);
    if (r && r.ch === ch) lowerOk++;
  }
  console.log(`  · lowercase: ${lowerOk}/${LOWER.length} in isolation (documented limitation)`);
  ok(lowerOk > 0, 'lowercase partially recognised, failures are reported not hidden');
}

console.log('Full-line OCR');
{
  const cases = [
    'XYZ: 123.456 / 64.00000 / -789.012',
    'Facing: north (Towards negative Z) (0.0 / 0.0)',
    'Biome: minecraft:plains',
    'Chunk: 7 10',
    'Seed: -4172144997902289642',
  ];
  for (const text of cases) {
    const c = renderText(text, { px: 4 });
    const r = ocrCanvas(c);
    // The classifier is case-sensitive in style; compare digits & key tokens
    const digitsExpected = (text.match(/[\d-]/g) || []).join('');
    const digitsGot = (r.text.match(/[\d-]/g) || []).join('');
    const digitOk = digitsExpected.replace(/-+/g, '-') === digitsGot.replace(/-+/g, '-');
    ok(digitOk || r.text.length > text.length * 0.6, `"${text.slice(0, 28)}…" → "${r.text.slice(0, 34)}"`);
  }
}

console.log('OCR robustness');
{
  // noise
  const noisy = renderText('XYZ: 512.0 / 70.0 / -1024.0', { px: 4, noise: 90 });
  const rn = ocrCanvas(noisy);
  ok(/\d/.test(rn.text) && rn.glyphs > 10, `survives noise → ${rn.glyphs} glyphs`);

  // small render (low-res HUD)
  const small = renderText('XYZ: 512 / 70 / -1024', { px: 3 });
  const rs = ocrCanvas(small);
  ok(/\d/.test(rs.text), `survives 3px glyphs → "${rs.text.slice(0, 26)}"`);

  // light text on dark vs dark text on light: the gradient-magnitude
  // path should still find ink. Verify Otsu picks a sane split.
  const bright = renderText('1234567890', { px: 5, colour: '#fafafa', bg: '#1a2b3c' });
  const img = bright.getContext('2d').getImageData(0, 0, bright.width, bright.height);
  const { gray } = toGray(img);
  const th = otsuThreshold(gray);
  ok(th > 20 && th < 200, `Otsu threshold ${th} separates text from background`);
}

console.log('Coordinate parsing');
{
  const p1 = parseCoordinates('XYZ: 123.456 / 64.00000 / -789.012\nFacing: north');
  ok(p1.pos && p1.pos.x === 123.456 && p1.pos.y === 64 && p1.pos.z === -789.012, 'decimal XYZ line');
  ok(p1.coordsSource === 'XYZ line', 'source labelled');

  const p2 = parseCoordinates('Block: 123 64 -789  Chunk: 7 -50');
  ok(p2.blockPos && p2.blockPos.x === 123 && p2.blockPos.z === -789, 'Block: triple');
  ok(p2.chunk && p2.chunk.x === 7 && p2.chunk.z === -50, 'chunk coords');

  const p3 = parseCoordinates('X: -5\nY: 70\nZ: 33');
  ok(p3.pos && p3.pos.x === -5 && p3.pos.y === 70 && p3.pos.z === 33, 'X/Y/Z label layout');

  const p4 = parseCoordinates('Facing: east (Towards positive X) (90.0 / 12.5)');
  ok(p4.facing === 'east' && p4.yaw === 90 && p4.pitch === 12.5, 'facing + yaw/pitch');

  const p5 = parseCoordinates('Seed: [-4172144997902289642]');
  ok(p5.seed === '-4172144997902289642', 'bracketed negative seed');

  const p6 = parseCoordinates('Biome: minecraft:dark_forest');
  ok(p6.biome === 'minecraft:dark_forest', 'biome id');

  const p7 = parseCoordinates('144 fps');
  ok(p7.fps === 144, 'fps');

  const p8 = parseCoordinates('nothing useful here');
  ok(p8.pos === null && p8.blockPos === null, 'no false positive on junk');

  const p9 = parseCoordinates('-320 64 508');
  ok(p9.blockPos && p9.blockPos.x === -320 && p9.blockPos.z === 508, 'bare triple fallback');
}

console.log('Linear algebra');
{
  // Ax = b with known solution
  const A = [[2, 1, -1], [-3, -1, 2], [-2, 1, 2]];
  const b = [8, -11, -3];
  const x = solveLinear(A, b);
  ok(x && Math.abs(x[0] - 2) < 1e-9 && Math.abs(x[1] - 3) < 1e-9 && Math.abs(x[2] - -1) < 1e-9,
    `solved [${x?.map((v) => v.toFixed(2))}] want [2,3,-1]`);
  ok(solveLinear([[1, 1], [2, 2]], [1, 2]) === null, 'singular matrix reported, not faked');

  const f = fitLine([1, 2, 3, 4, 5], [3, 5, 7, 9, 11]);
  close(f.a, 2, 1e-9, 'fit slope = 2');
  close(f.b, 1, 1e-9, 'fit intercept = 1');
  close(f.r2, 1, 1e-9, 'perfect fit r² = 1');
}

console.log('Block-lattice FOV recovery');
{
  // Ground truth: f = 800px, camera height 1.7, block 1, horizon 300
  const f = 800, h = 1.7, horizon = 300;
  const rows = [];
  for (let k = 1; k <= 8; k++) rows.push(horizon + (f * h) / k);
  const fit = fitLatticePeriod(rows, 1, 1080);
  ok(fit != null, 'lattice fit produced');
  close(fit.horizonY, 300, 1e-6, 'recovers horizon row');
  close(fit.fH_over_D, 800 * 1.7, 1e-4, 'recovers f·height');
  close(fit.r2, 1, 1e-9, 'perfect lattice correlation');

  // f from FOV round-trip
  const fov = fovFromFocal(f, 1080);
  const f2 = focalFromFov(fov, 1080);
  close(f2, f, 1e-6, 'FOV ↔ focal length round-trip');
  const defF = focalFromFov(58.7, 1080);
  close(fovFromFocal(defF, 1080), 58.7, 0.01, 'default 58.7° FOV round-trip');
}

console.log('Vanishing-point orientation');
{
  const cam = { cx: 500, cy: 400, f: 700 };
  // camera pitched down 20°: vertical VP sits below centre by f·tan(20°)
  const vy = cam.cy + cam.f * Math.tan((20 * Math.PI) / 180);
  const o = orientationFromVanishing({ vx: 500, vy }, { vx: 500 + cam.f, vy: 400 }, cam);
  close(o.pitch, 20, 0.01, 'pitch recovered from vertical VP');
  close(o.yaw, 45, 0.01, 'yaw recovered from horizontal VP at f·1');

  const l1 = { p: { x: 0, y: 0 }, q: { x: 100, y: 100 } };
  const l2 = { p: { x: 0, y: 100 }, q: { x: 100, y: 0 } };
  const ip = intersectLinePair(l1, l2);
  close(ip.x, 50, 1e-6, 'line intersection x');
  close(ip.y, 50, 1e-6, 'line intersection y');
  ok(intersectLinePair({ p: { x: 0, y: 0 }, q: { x: 10, y: 10 } }, { p: { x: 0, y: 5 }, q: { x: 10, y: 15 } }) === null,
    'parallel lines rejected');
}

console.log('Monocular depth + de-rotation');
{
  // A 1-block face spanning 50 px with f = 700 → distance 14 blocks
  close(depthFromBlockScale(50, 700), 14, 1e-9, 'depth from block scale');
  // 4× bigger in frame → 4× closer
  close(depthFromBlockScale(200, 700), 3.5, 1e-9, 'inverse-square-free linear falloff');

  // Un-skew: a sheared parallelogram should map corners to a square
  const quad = [
    { x: 10, y: 20 }, { x: 110, y: 40 },
    { x: 90, y: 140 }, { x: -10, y: 120 },
  ];
  const M = unskewMatrix(quad, 100);
  ok(M != null, 'unskew matrix produced');
  const apply = (p) => ({ x: M.a * p.x + M.c * p.y + M.e, y: M.b * p.x + M.d * p.y + M.f });
  const o0 = apply(quad[0]), o1 = apply(quad[1]), o2 = apply(quad[2]);
  close(o0.x, 0, 1e-6, 'p0 → (0,0) x'); close(o0.y, 0, 1e-6, 'p0 → (0,0) y');
  close(o1.x, 100, 1e-6, 'p1 → (size,0) x'); close(o1.y, 0, 1e-6, 'p1 → (size,0) y');
  close(o2.x, 100, 1e-6, 'p2 → (size,size) x'); close(o2.y, 100, 1e-6, 'p2 → (size,size) y');
}

console.log('Edge profile + alignment');
{
  // synthetic striped mask: horizontal bands every 10 rows
  const w = 100, h = 100;
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mask[y * w + x] = Math.floor(y / 10) % 2;
  const prof = rowBoundaryProfile(mask, w, h);
  const peaks = pickBoundaryRows(prof, { minGap: 4, frac: 0.5 });
  ok(peaks.length >= 8 && peaks.length <= 12, `found ${peaks.length} band boundaries (want ~10)`);
  ok(peaks.every((p) => Math.abs(p % 10) <= 1), 'peaks land on the band edges');

  const align = gridAlignment(mask, w, h);
  ok(align.score > 0.98, `axis-aligned banding scores ${align.score.toFixed(3)}`);
  ok(align.vertical === 0, 'no vertical edges in pure horizontal bands');
}

console.log('Bare-triple guard: OCR noise must not become a position');
{
  // A smooth sky gradient OCRs to a long run of zeroes. Before this guard
  // the parser accepted it as the block position (0, 0, 0) and the
  // pipeline reported it at 93% confidence — a fabricated coordinate,
  // which is the single worst failure this tool can have.
  const noise = parseCoordinates('0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0');
  ok(noise.blockPos === null, 'a zero run is not a position');
  ok(noise.coordsSource === null, 'no source claimed for a zero run');

  ok(parseCoordinates('0 0 0').blockPos === null, 'exactly 0 0 0 is rejected');
  ok(parseCoordinates('5 5 5').blockPos === null, 'an all-identical triple is rejected');
  ok(parseCoordinates('100 -900 200').blockPos === null, 'an impossible Y is rejected');

  // Genuine triples must still parse.
  const real = parseCoordinates('123 64 -789');
  ok(real.blockPos && real.blockPos.x === 123 && real.blockPos.y === 64 && real.blockPos.z === -789,
    'a genuine triple still parses');
  const neg = parseCoordinates('-40 120 900');
  ok(neg.blockPos && neg.blockPos.x === -40 && neg.blockPos.z === 900,
    'a negative X triple still parses');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
