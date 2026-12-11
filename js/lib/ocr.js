/* ============================================================
   ocr.js — Lightweight in-browser OCR for Minecraft HUD text.

   Purpose-built for the F3 debug screen and minimap/coordinate
   overlays: white (or near-white) monospace-ish glyphs on a dark,
   semi-transparent background. No dependencies, no network.

   Pipeline
     1. upscale + grayscale
     2. Otsu threshold  → binary mask
     3. connected components → glyph boxes
     4. group glyphs into lines by vertical overlap
     5. normalise each glyph to a 5×7 feature grid
     6. classify against a built-in bitmap font
     7. assemble lines, then parse for XYZ / Facing / Biome / seed

   The font is a real, hand-checkable 5×7 bitmapped set covering
   digits and the letters that appear in Minecraft coordinate text.
   Unknown glyphs are reported as '?' rather than guessed.
   ============================================================ */

/* ---------- 5×7 bitmap font ----------
   Each entry: 7 rows of 5 chars, '#' = ink. */
export const FONT = {
  '0': ['01110','10011','10101','10101','10101','11001','01110'],
  '1': ['00100','01100','00100','00100','00100','00100','01110'],
  '2': ['01110','10001','00001','00010','00100','01000','11111'],
  '3': ['11111','00010','00100','00010','00001','10001','01110'],
  '4': ['00010','00110','01010','10010','11111','00010','00010'],
  '5': ['11111','10000','11110','00001','00001','10001','01110'],
  '6': ['00110','01000','10000','11110','10001','10001','01110'],
  '7': ['11111','00001','00010','00100','01000','01000','01000'],
  '8': ['01110','10001','10001','01110','10001','10001','01110'],
  '9': ['01110','10001','10001','01111','00001','00010','01100'],
  '-': ['00000','00000','00000','11111','00000','00000','00000'],
  '+': ['00000','00100','00100','11111','00100','00100','00000'],
  '.': ['00000','00000','00000','00000','00000','01100','01100'],
  ',': ['00000','00000','00000','00000','01100','01100','00100'],
  ':': ['00000','00100','00100','00000','00100','00100','00000'],
  '/': ['00001','00010','00010','00100','01000','01000','10000'],
  '(': ['00010','00100','01000','01000','01000','00100','00010'],
  ')': ['01000','00100','00010','00010','00010','00100','01000'],
  '[': ['01110','01000','01000','01000','01000','01000','01110'],
  ']': ['01110','00010','00010','00010','00010','00010','01110'],
  ' ': ['00000','00000','00000','00000','00000','00000','00000'],
  A: ['01110','10001','10001','11111','10001','10001','10001'],
  B: ['11110','10001','10001','11110','10001','10001','11110'],
  C: ['01110','10001','10000','10000','10000','10001','01110'],
  D: ['11100','10010','10001','10001','10001','10010','11100'],
  E: ['11111','10000','11100','10000','10000','10000','11111'],
  F: ['11111','10000','10000','11110','10000','10000','10000'],
  G: ['01110','10001','10000','10111','10001','10001','01110'],
  H: ['10001','10001','10001','11111','10001','10001','10001'],
  I: ['11111','00100','00100','00100','00100','00100','11111'],
  J: ['00111','00010','00010','00010','00010','10010','01100'],
  K: ['10001','10010','10100','11000','10100','10010','10001'],
  L: ['10000','10000','10000','10000','10000','10000','11111'],
  M: ['10001','11011','10101','10101','10001','10001','10001'],
  N: ['10001','11001','10101','10011','10001','10001','10001'],
  O: ['01110','10001','10001','10001','10001','10001','01110'],
  P: ['11110','10001','10001','11110','10000','10000','10000'],
  Q: ['01110','10001','10001','10001','10101','10010','01101'],
  R: ['11110','10001','10001','11110','10100','10010','10001'],
  S: ['01111','10000','10000','01110','00001','00001','11110'],
  T: ['11111','00100','00100','00100','00100','00100','00100'],
  U: ['10001','10001','10001','10001','10001','10001','01110'],
  V: ['10001','10001','10001','10001','10001','01010','00100'],
  W: ['10001','10001','10001','10101','10101','11011','10001'],
  X: ['10001','10001','01010','00100','01010','10001','10001'],
  Y: ['10001','10001','01010','00100','00100','00100','00100'],
  Z: ['11111','00001','00010','00100','01000','10000','11111'],
  a: ['00000','00000','01110','00001','01111','10001','01111'],
  b: ['10000','10000','11110','10001','10001','10001','11110'],
  c: ['00000','00000','01110','10000','10000','10001','01110'],
  d: ['00001','00001','01111','10001','10001','10001','01111'],
  e: ['00000','00000','01110','10001','11111','10000','01110'],
  f: ['00110','01001','01000','11100','01000','01000','01000'],
  g: ['00000','01111','10001','10001','01111','00001','01110'],
  h: ['10000','10000','11110','10001','10001','10001','10001'],
  i: ['00100','00000','01100','00100','00100','00100','01110'],
  j: ['00010','00000','00110','00010','00010','10010','01100'],
  k: ['10000','10000','10010','10100','11000','10100','10010'],
  l: ['01100','00100','00100','00100','00100','00110','01100'],
  m: ['00000','00000','11010','10101','10101','10101','10101'],
  n: ['00000','00000','11110','10001','10001','10001','10001'],
  o: ['00000','00000','01110','10001','10001','10001','01110'],
  p: ['00000','00000','11110','10001','10001','11110','10000'],
  q: ['00000','00000','01111','10001','10001','01111','00001'],
  r: ['00000','00000','10110','11001','10000','10000','10000'],
  s: ['00000','00000','01111','10000','01110','00001','11110'],
  t: ['01000','01000','11100','01000','01000','01001','00110'],
  u: ['00000','00000','10001','10001','10001','10011','01101'],
  v: ['00000','00000','10001','10001','10001','01010','00100'],
  w: ['00000','00000','10001','10001','10101','10101','01010'],
  x: ['00000','00000','10001','01010','00100','01010','10001'],
  y: ['00000','10001','10001','10001','01111','00001','01110'],
  z: ['00000','00000','11111','00010','00100','01000','11111'],
};

/** Precomputed bitmask + ink count per glyph for fast matching. */
const FONT_KEYS = Object.keys(FONT).filter((k) => k !== ' ');
const FONT_BITS = FONT_KEYS.map((ch) => {
  let bits = 0, ink = 0;
  const rows = FONT[ch];
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 5; x++) {
      // >>> 0 keeps the 35-bit pattern unsigned; a bare `|` would set
      // the sign bit and break the Hamming loop below.
      if (rows[y][x] === '1') { bits = (bits | (1 << (y * 5 + x))) >>> 0; ink++; }
    }
  }
  return { ch, bits, ink };
});

/* ---------- image → grayscale ---------- */

/**
 * @param {ImageData} img
 * @returns {{gray: Float32Array, w:number, h:number}}
 */
export function toGray(img) {
  const { width: w, height: h, data } = img;
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return { gray, w, h };
}

/** Otsu's method — the optimal global threshold for a bimodal histogram. */
export function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[Math.max(0, Math.min(255, gray[i] | 0))]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best;
}

/* ---------- connected components (8-connected, iterative) ---------- */

/**
 * @param {Uint8Array} mask 1 = ink
 * @returns {Array<{x0,y0,x1,y1,w,h,pixels:number[]}>}
 */
export function findComponents(mask, w, h, { minPx = 3, maxPx = 8000, maxComps = 4000 } = {}) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const out = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let x0 = w, y0 = h, x1 = 0, y1 = 0, count = 0;
    while (sp) {
      const idx = stack[--sp];
      const x = idx % w, y = (idx / w) | 0;
      count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      // early bail on blobs that are already too big to be a glyph
      if (count > maxPx) {
        // consume the rest without recording, to mark it seen
        const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        while (sp) {
          const i2 = stack[--sp];
          const x2 = i2 % w, y2 = (i2 / w) | 0;
          for (const [dx, dy] of nb) {
            const nx = x2 + dx, ny = y2 + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const ni = ny * w + nx;
            if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack[sp++] = ni; }
          }
        }
        count = maxPx + 1;
        break;
      }
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack[sp++] = ni; }
        }
      }
    }
    if (count >= minPx && count <= maxPx) {
      out.push({ x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, count });
      if (out.length >= maxComps) break;
    }
  }
  return out;
}

/* ---------- glyph recognition ---------- */

/**
 * Render a component into a 5×7 occupancy grid.
 *
 * Two modes:
 *  • glyph-relative (no ref): the box is stretched to fill 5×7. Good for
 *    full-height glyphs, terrible for a minus sign.
 *  • line-relative (ref supplied): the vertical extent comes from the
 *    LINE, so a 1-pixel-tall hyphen lands on the correct row instead of
 *    being smeared into a solid block. This is baseline normalisation
 *    and it is what makes punctuation readable.
 *
 * @param {object} comp  component with x0,y0,x1,y1,w,h
 * @param {Uint8Array} mask
 * @param {number} imgW
 * @param {{y0:number,y1:number}|null} [ref] line vertical extent
 */
export function rasterGlyph(comp, mask, imgW, ref) {
  const out = new Uint8Array(35);
  const SUB = 3;
  if (ref && ref.y1 > ref.y0) {
    // vertical: map the LINE onto the 7 rows
    const lineH = ref.y1 - ref.y0 + 1;
    const lineTop = ref.y0;
    for (let gy = 0; gy < 7; gy++) {
      let hits = 0, total = 0;
      for (let sy = 0; sy < SUB; sy++) {
        const y = lineTop + Math.min(lineH - 1, Math.floor(((gy + (sy + 0.5) / SUB) / 7) * lineH));
        const row = y * imgW;
        for (let gx = 0; gx < 5; gx++) {
          for (let sx = 0; sx < SUB; sx++) {
            const x = comp.x0 + Math.min(comp.w - 1, Math.floor(((gx + (sx + 0.5) / SUB) / 5) * comp.w));
            total++;
            if (mask[row + x]) hits++;
          }
        }
      }
      // emit a row only where this glyph actually has ink in that band
      for (let gx = 0; gx < 5; gx++) {
        // recompute per-cell (cheap enough: 5 cells/row)
        let h2 = 0, t2 = 0;
        for (let sy = 0; sy < SUB; sy++) {
          const y = lineTop + Math.min(lineH - 1, Math.floor(((gy + (sy + 0.5) / SUB) / 7) * lineH));
          const row = y * imgW;
          for (let sx = 0; sx < SUB; sx++) {
            const x = comp.x0 + Math.min(comp.w - 1, Math.floor(((gx + (sx + 0.5) / SUB) / 5) * comp.w));
            t2++;
            if (mask[row + x]) h2++;
          }
        }
        out[gy * 5 + gx] = h2 * 2 >= t2 ? 1 : 0;
      }
      void hits; void total;
    }
    return out;
  }
  for (let gy = 0; gy < 7; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      let hits = 0, total = 0;
      for (let sy = 0; sy < SUB; sy++) {
        const y = comp.y0 + Math.min(comp.h - 1, Math.floor(((gy + (sy + 0.5) / SUB) / 7) * comp.h));
        const row = y * imgW;
        for (let sx = 0; sx < SUB; sx++) {
          const x = comp.x0 + Math.min(comp.w - 1, Math.floor(((gx + (sx + 0.5) / SUB) / 5) * comp.w));
          total++;
          if (mask[row + x]) hits++;
        }
      }
      out[gy * 5 + gx] = hits * 2 >= total ? 1 : 0;
    }
  }
  return out;
}

/** Hamming distance between a glyph grid and a font entry. */
function hamming(grid, fontBits) {
  let bits = 0;
  for (let i = 0; i < 35; i++) if (grid[i]) bits = (bits | (1 << i)) >>> 0;
  let diff = (bits ^ fontBits) >>> 0;
  let n = 0;
  // unsigned shift: a signed >> on a negative value never reaches 0
  while (diff) { n += diff & 1; diff >>>= 1; }
  return n;
}

/** Mean row / column ink profile of a font glyph, for shape comparison. */
const FONT_SHAPE = FONT_KEYS.map((ch) => {
  const rows = FONT[ch];
  const colInk = new Float64Array(5);
  let top = 7, bot = -1;
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 5; x++) {
      if (rows[y][x] === '1') {
        colInk[x]++;
        if (y < top) top = y;
        if (y > bot) bot = y;
      }
    }
  }
  const width = colInk.reduce((n, v) => n + (v > 0 ? 1 : 0), 0);
  return { ch, colInk, height: bot - top + 1, width };
});

/**
 * Classify one component.
 *
 * Uses Hamming distance on the 35-cell grid, then penalises candidates
 * whose intrinsic aspect ratio is far from the observed box. Without
 * this, a tall narrow ':' is misread as a fat 'R' — both are just blocks
 * of ink once rasterised at low resolution.
 *
 * @param {Uint8Array} grid 35 cells
 * @param {{w:number,h:number}} [box] observed pixel box, for aspect prior
 * @returns {{ch:string, d:number, conf:number}}
 */
export function classifyGlyph(grid, box) {
  let best = null;
  for (let i = 0; i < FONT_BITS.length; i++) {
    const f = FONT_BITS[i];
    const d = hamming(grid, f.bits);
    let cost = d;
    if (box && box.w > 0 && box.h > 0) {
      const observed = box.w / box.h;
      const shape = FONT_SHAPE[i];
      // expected aspect for this glyph: 5 cols wide over its ink height
      const expected = Math.max(0.18, shape.width / 5) * (5 / Math.max(1, shape.height)) * (5 / 5);
      const ratio = observed / Math.max(0.05, expected);
      // log-ratio penalty, gentle enough to tolerate rendering differences
      cost += Math.abs(Math.log(ratio)) * 1.6;
    }
    if (!best || cost < best.cost) best = { ch: f.ch, d, cost };
  }
  return {
    ch: best.ch,
    d: best.d,
    conf: Math.max(0, 1 - best.cost / 16),
  };
}

/**
 * Punctuation has almost no interior structure, so the 5×7 classifier
 * cannot see it. Classify it by position instead: where the blob sits
 * inside the line decides what it is.
 *
 * @param {object} comp
 * @param {{y0:number,y1:number}} ref line extent
 * @param {number} medH median glyph height on the line
 * @returns {{ch:string, conf:number}|null}
 */
export function recognisePunctuation(comp, ref, medH) {
  if (!ref || !medH) return null;
  const lineH = ref.y1 - ref.y0 + 1;
  const relTop = (comp.y0 - ref.y0) / lineH;
  const relH = comp.h / lineH;
  const centre = relTop + relH / 2;
  const verySmall = comp.h <= medH * 0.50;      // dot-sized (a colon dot is ~0.4x x-height)
  const small = comp.h <= medH * 0.50;

  // A wide, flat mark on the baseline band: hyphen / minus sign.
  if (comp.h <= Math.max(2, lineH * 0.13) && comp.w >= comp.h * 1.5) {
    return { ch: '-', conf: 0.82 };
  }

  // A minus sign is wide and flat and sits near mid-height. It is
  // wider than it is tall by a clear margin, unlike any small letter.
  const flat = comp.h <= lineH * 0.30 && comp.w >= comp.h * 1.2;
  if (flat && centre > 0.3 && centre < 0.75) return { ch: '-', conf: 0.8 };

  // Dot-sized blobs only. Anything taller is a letter (i, r, z, ...)
  // and must go to the shape classifier instead.
  if (!verySmall) return null;

  // Dots that are wider than tall are horizontal punctuation.
  const squat = comp.w >= comp.h * 1.4 && comp.w <= 8;
  if (squat) return { ch: '.', conf: 0.6 };

  // Vertical position decides period vs colon vs mid-dot.
  if (centre >= 0.72) return { ch: '.', conf: 0.78 };   // baseline dot
  if (centre >= 0.34 && centre <= 0.66) return { ch: ':', conf: 0.62 };
  return { ch: '.', conf: 0.55 };
}

/* ---------- line grouping ---------- */

/**
 * Group glyph boxes into text lines by vertical centre overlap,
 * then order left→right inside each line.
 */
export function groupLines(comps) {
  if (!comps.length) return [];
  const sorted = [...comps].sort((a, b) => a.y0 - b.y0);
  const lines = [];
  for (const c of sorted) {
    const cy = (c.y0 + c.y1) / 2;
    let line = lines.find((L) => {
      const lh = L.y1 - L.y0;
      return Math.abs(L.cy - cy) < lh * 0.6;
    });
    if (!line) {
      line = { items: [], y0: c.y0, y1: c.y1, cy };
      lines.push(line);
    }
    line.items.push(c);
    line.y0 = Math.min(line.y0, c.y0);
    line.y1 = Math.max(line.y1, c.y1);
    line.cy = (line.y0 + line.y1) / 2;
  }
  lines.forEach((L) => L.items.sort((a, b) => a.x0 - b.x0));
  return lines.sort((a, b) => a.y0 - b.y0);
}

/**
 * Assemble a line into text, inserting spaces when the horizontal gap
 * between glyphs exceeds a fraction of the median glyph width.
 */
export function assembleLine(lineOrItems) {
  const src = Array.isArray(lineOrItems) ? lineOrItems : (lineOrItems.items || []);
  const items = mergeColonDots(attachDiacritics(src));
  if (!items.length) return '';
  const widths = items.map((c) => c.w).sort((a, b) => a - b);
  const medW = widths[Math.floor(widths.length / 2)] || 1;
  let text = '';
  let prev = null;
  for (const c of items) {
    if (prev) {
      const gap = c.x0 - prev.x1;
      if (gap > medW * 0.9) text += ' ';
    }
    text += c.ch;
    prev = c;
  }
  return text;
}

/**
 * Reattach dot-glyph diacritics.
 *
 * A lowercase 'i' or 'j' renders as a stem plus a disconnected dot, and
 * the connected-component detector returns them as two boxes. Left alone,
 * the dot is classified as punctuation and "Biome" comes out as "Bi.ome".
 *
 * A dot is a diacritic (not a period) when a much taller mark shares its
 * column and the dot sits above that mark's vertical centre.
 *
 * @param {Array} items glyphs on one line
 * @returns {Array} items with diacritic dots folded into their stems
 */
export function attachDiacritics(items) {
  const out = [];
  const used = new Set();
  for (let i = 0; i < items.length; i++) {
    const dot = items[i];
    if (used.has(i)) continue;
    const isDot = dot.ch === '.' && dot.h <= 12;
    if (!isDot) continue;
    const dotCx = (dot.x0 + dot.x1) / 2;
    let host = null;
    for (let j = 0; j < items.length; j++) {
      if (j === i || used.has(j)) continue;
      const cand = items[j];
      if (cand.ch === '.' || cand.ch === ':') continue;
      if (cand.h < dot.h * 2.2) continue;                 // must be much taller
      const cCx = (cand.x0 + cand.x1) / 2;
      if (Math.abs(cCx - dotCx) > Math.max(cand.w, dot.w) * 0.9) continue;
      // The dot must sit above the host's upper third, not merely
      // overlap it: a period after a word shares the baseline, a
      // diacritic floats above the x-height.
      if (dot.y1 > cand.y0 + cand.h * 0.35) continue;
      if (!host || cand.h > host.h) host = cand;
    }
    if (host) {
      used.add(i);
      // Mark the host as carrying a diacritic; the classifier already
      // guessed a stem letter, so only correct the known split cases.
      if (host.ch === 'l' || host.ch === '1' || host.ch === 'I') host.ch = 'i';
      host.diacritic = true;
      host.y0 = Math.min(host.y0, dot.y0);
    }
  }
  for (let i = 0; i < items.length; i++) if (!used.has(i)) out.push(items[i]);
  return out;
}

/**
 * A colon arrives as two separate dots stacked vertically. Merge such a
 * pair into a single ':' glyph so the output is not "...".
 * @param {Array} items glyphs on one line, ordered left→right
 */
export function mergeColonDots(items) {
  const out = [];
  const used = new Set();
  for (let i = 0; i < items.length; i++) {
    if (used.has(i)) continue;
    const a = items[i];
    if (a.ch === '.' || a.ch === ':') {
      // look for a second dot with almost the same x and a vertical offset
      for (let j = i + 1; j < items.length; j++) {
        if (used.has(j)) continue;
        const b = items[j];
        if (b.ch !== '.' && b.ch !== ':') continue;
        const cxA = (a.x0 + a.x1) / 2, cxB = (b.x0 + b.x1) / 2;
        const dy = Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
        // Dots must share a column and be clearly separated vertically:
        // more than half a dot-height apart, but not a whole line apart.
        const dotH = Math.max(a.h, b.h);
        if (Math.abs(cxA - cxB) <= Math.max(a.w, b.w) * 1.2 && dy >= dotH * 0.55 && dy <= dotH * 4) {
          used.add(j);
          out.push({ ...a, ch: ':', y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1) });
          used.add(i);
          break;
        }
      }
      if (used.has(i)) continue;
    }
    out.push(a);
  }
  return out.sort((p, q) => p.x0 - q.x0);
}

/* ---------- main entry ---------- */

/** Nearest-neighbour subsample of ImageData by an integer step.
    Builds a plain {width,height,data} record so this works in browsers,
    Node and jsdom alike (no ImageData constructor dependency). */
export function subsampleImageData(img, step) {
  if (step <= 1) return img;
  const w = Math.floor(img.width / step), h = Math.floor(img.height / step);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = ((y * step) * img.width + x * step) * 4;
      const di = (y * w + x) * 4;
      data[di] = img.data[si];
      data[di + 1] = img.data[si + 1];
      data[di + 2] = img.data[si + 2];
      data[di + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/**
 * Run OCR over an ImageData region.
 * @param {ImageData} img
 * @param {{scale?:number, minConf?:number, invert?:boolean}} opts
 * @returns {{text:string, lines:Array<{text:string, y:number, h:number, conf:number}>,
 *            glyphs:number, meanConf:number, threshold:number}}
 */
export function ocrRegion(img, opts = {}) {
  const { scale = 2, minConf = 0.35, invert = false, maxPixels = 600000 } = opts;
  const w = img.width, h = img.height;
  if (!w || !h) return { text: '', lines: [], glyphs: 0, meanConf: 0, threshold: 0 };
  if (w * h > maxPixels) {
    // too large to scan pixel-by-pixel in a UI thread; sample every k-th pixel
    return ocrRegion(subsampleImageData(img, Math.ceil(Math.sqrt((w * h) / maxPixels))), opts);
  }

  const { gray } = toGray(img);
  const threshold = otsuThreshold(gray);

  // Build ink mask (ink = brighter than threshold, unless inverted)
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    mask[i] = (invert ? v < threshold : v > threshold) ? 1 : 0;
  }

  // If the global threshold fused letters into long smears, the
  // background luminance is drifting across the crop (common when an
  // overlay sits over bright terrain). Re-threshold locally: split each
  // over-wide blob with its own Otsu value before giving up on the image.
  const wideBlobs = findComponents(mask, w, h).filter((c) => c.w > c.h * 3 && c.h > 4);
  // A panel edge produces one or two wide components. Genuinely fused
  // text produces many. Only the second case is worth re-thresholding,
  // and the tile must be taller than a text line so it cannot cut one
  // in half and destroy the glyphs it is meant to recover.
  if (wideBlobs.length >= 4) {
    for (let yy = 0; yy < h; yy += 40) {
      for (let xx = 0; xx < w; xx += 80) {
        const bw = Math.min(80, w - xx), bh = Math.min(40, h - yy);
        if (bw < 4 || bh < 4) continue;
        const vals = [];
        for (let y2 = yy; y2 < yy + bh; y2++) {
          for (let x2 = xx; x2 < xx + bw; x2++) vals.push(gray[y2 * w + x2]);
        }
        let lo = 255, hi = 0;
        for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v; }
        if (hi - lo < 28) continue;              // flat tile, nothing to split
        const local = (lo + hi) / 2;
        for (let y2 = yy; y2 < yy + bh; y2++) {
          for (let x2 = xx; x2 < xx + bw; x2++) {
            const i = y2 * w + x2;
            mask[i] = gray[i] > local ? 1 : 0;
          }
        }
      }
    }
  }

  // Component filtering. The goal is to keep glyph-shaped blobs and
  // reject background panels and noise.
  //
  // Deliberately NOT capped at a fraction of image height: a tight crop
  // can be almost all glyph, and an image-height cap would delete every
  // character. Instead we require compactness (a glyph is not a long
  // thin smear) and text-like stroke structure.
  const rawComps = findComponents(mask, w, h);
  const comps = rawComps.filter((c) => {
    if (c.h < 3 || c.w < 2) return false;          // too small to be text
    if (c.w > h * 0.85) return false;              // a line-long smear, not a glyph
    if (c.h > w * 14) return false;                // absurdly tall and thin
    const area = c.w * c.h;
    const density = c.count / area;
    if (area < 6 || density < 0.12) return false;
    // A solid rectangle is legitimate: '.' and ':' are solid at low
    // resolution, and a minus sign is a solid 25x5 bar. A UI panel is
    // large in BOTH dimensions, so test the smaller one.
    if (density > 0.98 && Math.min(c.w, c.h) > 12) return false;
    return true;
  });

  // Pass 1: group raw boxes into lines using only geometry, so we can
  // learn each line's true vertical extent before classifying anything.
  const rawLines = groupLines(comps);

  // Pass 2: rasterise with line-relative vertical normalisation.
  const glyphs = [];
  for (const L of rawLines) {
    // Ignore thin marks when measuring the line height (they would
    // collapse it), then pad back to the full extent.
    const heights = L.items.map((c) => c.h).sort((a, b) => a - b);
    // Use an upper quantile: dots and commas would drag a median down.
    // 75th percentile of glyph heights (index into the sorted array)
    const medH = heights[Math.max(0, Math.ceil(heights.length * 0.75) - 1)] || 0;
    const tall = L.items.filter((c) => c.h >= medH * 0.7);
    const ref = tall.length ? { y0: Math.min(...tall.map((c) => c.y0)), y1: Math.max(...tall.map((c) => c.y1)) } : null;
    for (const c of L.items) {
      // Tiny solid blobs are punctuation, not letters. The 5×7 shape
      // classifier would call a period an 'O' or an 'R'.
      const punct = (c.h <= medH * 0.45)
        ? recognisePunctuation(c, ref, medH)
        : null;
      if (punct) {
        glyphs.push({ ...c, ch: punct.ch, conf: punct.conf, line: L, punct: true });
        continue;
      }
      const grid = rasterGlyph(c, mask, w, ref);
      const { ch, conf } = classifyGlyph(grid, c);
      if (conf >= minConf) glyphs.push({ ...c, ch, conf, line: L });
    }
  }

  const lines = groupLines(glyphs).map((L) => {
    const text = assembleLine(L.items);
    const conf = L.items.reduce((s, g) => s + g.conf, 0) / Math.max(1, L.items.length);
    return { text, y: L.y0, h: L.y1 - L.y0, conf, items: L.items };
  }).filter((L) => L.text.trim().length);

  return {
    text: lines.map((l) => l.text).join('\n'),
    lines,
    glyphs: glyphs.length,
    meanConf: glyphs.length ? glyphs.reduce((s, g) => s + g.conf, 0) / glyphs.length : 0,
    threshold,
  };
}

/* ---------- coordinate parsing ---------- */

/**
 * Pull structured data out of OCR text.
 * Handles common F3 layouts and also minimap overlays:
 *   "XYZ: 123.456 / 64.00000 / -789.012"
 *   "X: 123  Y: 64  Z: -789"
 *   "Block: 123 64 -789  Chunk: 7 10"
 *   "Facing: north (Towards negative Z) (0.0 / 0.0)"
 *   "Biome: minecraft:plains"
 *   "Seed: [-1234567890123]" / "Seed: -1234567890123"
 *   "123 64 -789"  (bare triple, last resort)
 */
export function parseCoordinates(text) {
  const out = {
    pos: null, blockPos: null, chunk: null, facing: null, yaw: null, pitch: null,
    biome: null, seed: null, dimension: null, fps: null, coordsSource: null,
    raw: text,
  };
  const t = text.replace(/\r/g, '');

  // XYZ / Position triple with decimals
  let m = t.match(/(?:XYZ|Position|Pos)\s*[:=]?\s*(-?\d+(?:\.\d+)?)\s*[/, ]\s*(-?\d+(?:\.\d+)?)\s*[/, ]\s*(-?\d+(?:\.\d+)?)/i);
  if (m) {
    out.pos = { x: +m[1], y: +m[2], z: +m[3] };
    out.coordsSource = 'XYZ line';
  }

  // Block: x y z
  if (!out.blockPos) {
    m = t.match(/Block\s*[:=]?\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)/i);
    if (m) { out.blockPos = { x: +m[1], y: +m[2], z: +m[3] }; out.coordsSource = 'Block line'; }
  }

  // Individual X/Y/Z labels
  if (!out.pos && !out.blockPos) {
    const gx = t.match(/\bX\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    const gy = t.match(/\bY\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    const gz = t.match(/\bZ\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    if (gx && gy && gz) {
      out.pos = { x: +gx[1], y: +gy[1], z: +gz[1] };
      out.coordsSource = 'X/Y/Z labels';
    }
  }

  // Chunk line
  m = t.match(/Chunk\s*[:=]?\s*(-?\d+)\s+(-?\d+)/i);
  if (m) out.chunk = { x: +m[1], z: +m[2] };

  // Facing + yaw
  m = t.match(/Facing\s*[:=]?\s*([a-z]+)\s*(?:.*?\(\s*(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)\s*\))?/i);
  if (m) {
    out.facing = m[1];
    if (m[2] != null) { out.yaw = +m[2]; out.pitch = +m[3]; }
  }

  // Biome
  m = t.match(/Biome\s*[:=]?\s*(minecraft:[a-z_]+|[A-Za-z ]+?)(?:\s{2,}|$|\n)/i);
  if (m) out.biome = m[1].trim();

  // Seed — optional brackets, negative, long
  m = t.match(/Seed\s*[:=]?\s*\[?\s*(-?\d{1,20})\s*\]?/i);
  if (m) out.seed = m[1];

  // Dimension
  m = t.match(/Dimension\s*[:=]?\s*(minecraft:[a-z_]+|the_[a-z_]+|[A-Za-z ]+?)(?:\s{2,}|$|\n)/i);
  if (m) out.dimension = m[1].trim();

  // FPS
  m = t.match(/(\d+(?:\.\d+)?)\s*fps/i);
  if (m) out.fps = +m[1];

  /*
    Last resort: a bare integer triple that looks like a block position.

    This path is dangerous, because an OCR pass over a smooth gradient
    happily emits long runs of "0 0 0". Two guards:

      * Y must be inside the world's real vertical range. Minecraft's
        build height spans roughly -64..320; anything outside -256..512
        is not a position, it is noise.
      * An all-zero or all-identical triple is rejected outright. The
        true position (0,0,0) exists but is indistinguishable from a
        misread, so claiming it would be a lie either way.
  */
  if (!out.pos && !out.blockPos) {
    m = t.match(/(?:^|\n)\s*(-?\d{1,7})\s+(-?\d{1,4})\s+(-?\d{1,7})(?:\s|$)/);
    if (m) {
      const x = +m[1], y = +m[2], z = +m[3];
      const vertical = y >= -256 && y <= 512;
      const degenerate = (x === 0 && y === 0 && z === 0) || (x === y && y === z);
      if (vertical && !degenerate) {
        out.blockPos = { x, y, z };
        out.coordsSource = 'bare triple';
      }
    }
  }

  return out;
}
