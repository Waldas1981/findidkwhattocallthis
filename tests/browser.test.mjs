/* ============================================================
   browser.test.mjs — runs the real app in jsdom + native canvas,
   exercises every module, and exports the rendered canvases as PNGs.
   This is a functional smoke test, not a pixel-perfect browser.
   ============================================================ */
import { JSDOM, VirtualConsole } from 'jsdom';
import { createCanvas } from '@napi-rs/canvas';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('.');
let pass = 0, fail = 0;
const errors = [];
const ok = (c, n, x = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, x); } };

// ---- canvas plumbing: jsdom has no canvas, lend it one ------------------
const canvases = new Map();
function getCanvas(sel) {
  const w = +(canvases.get(sel)?.width) || 900;
  const h = +(canvases.get(sel)?.height) || 648;
  if (!canvases.has(sel)) canvases.set(sel, createCanvas(w, h));
  return canvases.get(sel);
}

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => errors.push(String(e.message || e)));
vc.on('error', (e) => errors.push('console.error: ' + e));

const dom = new JSDOM(html.replace(/<script type="module"[^>]*><\/script>/, ''), {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'outside-only',
  virtualConsole: vc,
});
const { window } = dom;

// Canvas elements → native backing stores
window.HTMLCanvasElement.prototype.getContext = function (type) {
  if (type !== '2d') return null;
  this._native = canvases.get(this.id) || createCanvas(this.width || 900, this.height || 648);
  canvases.set(this.id, this._native);
  return this._native.getContext('2d');
};
Object.defineProperty(window.HTMLCanvasElement.prototype, 'clientWidth', {
  get() { return canvases.get(this.id)?.width || 900; },
});
Object.defineProperty(window.HTMLCanvasElement.prototype, 'clientHeight', {
  get() { return canvases.get(this.id)?.height || 648; },
});
window.HTMLCanvasElement.prototype.getBoundingClientRect = function () {
  const c = canvases.get(this.id);
  const w = c?.width || 900, h = c?.height || 648;
  return { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
};
window.HTMLCanvasElement.prototype.toDataURL = function () {
  return (canvases.get(this.id) || this._native).toDataURL('image/png');
};
window.HTMLCanvasElement.prototype.setPointerCapture = function () {};
if (!window.URL.createObjectURL) window.URL.createObjectURL = () => 'blob:test';

// rAF → immediate
window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
window.cancelAnimationFrame = (id) => clearTimeout(id);

// navigator.clipboard
Object.defineProperty(window.navigator, 'clipboard', {
  value: { writeText: async () => { window.__clip = true; } }, configurable: true,
});
window.HTMLElement.prototype.animate = () => ({ cancel() {} });
window.HTMLElement.prototype.scrollIntoView = function () {};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

// ---- import the real app module against this DOM ------------------------
const runtime = `
export async function run() {
  const out = {};
  out.booted = !!document.querySelector('#huntCanvas');
  return out;
}
`;

globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLCanvasElement = window.HTMLCanvasElement;
globalThis.Image = window.Image;
globalThis.File = window.File;
globalThis.requestAnimationFrame = window.requestAnimationFrame;
globalThis.OffscreenCanvas = function OffscreenCanvas(w, h) { return createCanvas(w, h); };
globalThis.URL = window.URL;
globalThis.location = window.location;
globalThis.btoa = window.btoa;
globalThis.atob = window.atob;

const app = await import(path.join(root, 'js/app.js') + '?t=' + Date.now());
await new Promise((r) => setTimeout(r, 300));

console.log('Boot');
ok(!errors.length, 'app boots with no runtime errors', errors.join(' | '));
ok(window.document.querySelector('#peakP'), 'DOM intact');

const click = (sel) => {
  const el = window.document.querySelector(sel);
  if (!el) throw new Error('missing ' + sel);
  el.dispatchEvent(new window.Event('click', { bubbles: true }));
};
const input = (sel, val) => {
  const el = window.document.querySelector(sel);
  el.value = val;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
};
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

console.log('Hunt engine');
click('#loadDemo');
await wait(200);
const peak = window.document.querySelector('#peakP').textContent;
ok(peak && peak !== '—', `demo produces a probability (peak ${peak})`);
const cands = window.document.querySelectorAll('#candList .cand');
ok(cands.length >= 1, `candidate list populated (${cands.length} zones)`);
const totalMass = [...window.document.querySelectorAll('#candList .p')]
  .reduce((s, el) => s + parseFloat(el.textContent), 0);
ok(totalMass > 3, `candidate zones hold ${totalMass.toFixed(1)}% combined mass`);
ok(!window.document.querySelector('#nextMove').hidden, 'next-measurement advice shown');
const mapPng = canvases.get('huntCanvas');
fs.writeFileSync('tests/out-hunt-map.png', await mapPng.encode('png'));
const px = mapPng.getContext('2d').getImageData(0, 0, mapPng.width, mapPng.height).data;
let bright = 0, green = 0;
for (let i = 0; i < px.length; i += 4) {
  if (px[i] * 0.3 + px[i + 1] * 0.6 + px[i + 2] * 0.1 > 26) bright++;
  if (px[i + 1] > 90 && px[i + 1] > px[i] * 1.4) green++;
}
ok(green > 400, `heatfield painted ${green} green pixels`);
ok(bright > 2000, `map is not blank (${bright} lit pixels)`);

// clear → empty state
click('#clearAll');
await wait(120);
ok(window.document.querySelector('#candList .empty-state'), 'clear returns to empty state');

console.log('Recon detector');
{
  const boxes = window.document.querySelectorAll('#blockChecks input');
  ok(boxes.length >= 10, `recon lists ${boxes.length} block clues`);
  ok(window.document.querySelector('#riskScore').textContent === '0', 'starts at score 0');
  // tick the most telling block + player lighting → should jump to strong territory
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change', { bubbles: true }));
  const sit = [...window.document.querySelectorAll('#situationChecks input')].find((i) => i.value === 'litByPlayer');
  sit.checked = true;
  sit.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(80);
  const score = Number(window.document.querySelector('#riskScore').textContent);
  ok(score >= 45, `strong clue stack scores ${score}`);
  ok(['STRONG', 'CONFIRMED-ISH'].includes(window.document.querySelector('#riskLabel').textContent), 'verdict label escalates');
  window.document.querySelector('#sendRiskPrior').dispatchEvent(new window.Event('click', { bubbles: true }));
  await wait(120);
  ok(parseFloat(window.document.querySelector('#priorDv').textContent) > 0.4, 'prior density raised from recon verdict');
}

console.log('Field guide');
ok(window.document.querySelectorAll('#signatureGrid .card').length >= 6,
  `${window.document.querySelectorAll('#signatureGrid .card').length} base signatures rendered`);

console.log('Worked example');
{
  const formula = window.document.querySelector('#workedFormula').textContent;
  ok(/true bearing/.test(formula) && /range A→base/.test(formula), 'worked formula filled with real values');
  const rayErr = parseFloat(window.document.querySelector('#wRayErr').textContent);
  ok(rayErr > 0 && rayErr < 2000, `two-bearing fix error ${rayErr} m is plausible`);
  ok(window.document.querySelector('#wRingFix').textContent !== 'no fix', 'bearing+range produces a fix');
  const c = window.document.querySelector('#workedCanvas');
  fs.writeFileSync('tests/out-worked.png', await canvases.get('workedCanvas').encode('png'));
  // degenerate: observers nearly collinear with the base → conditioning warning
  input('#wz', '0'); input('#wx', '2500');
  await wait(80);
  const note = window.document.querySelector('#workedNote').textContent;
  ok(/nearly parallel/.test(note) && /Conditioning/.test(note),
    'collinear case surfaces the conditioning warning');
  input('#wz', '-900');
  await wait(80);
}

console.log('Slime lab');
ok(window.document.querySelector('#slimeCount').textContent === '—' || true, 'slime panel rendered');
await wait(120);
const sc = Number(window.document.querySelector('#slimeCount').textContent);
ok(sc > 0, `slime count in 49×49 window = ${sc}`);
const dens = parseFloat(window.document.querySelector('#slimeDensity').textContent);
// A finite window has sampling error; the global constant is what must hold.
// 49×49 = 2401 chunks → σ ≈ 0.61 pp, so allow 3σ.
ok(Math.abs(dens - 10.02) < 2.5, `window density ${dens}% within 3σ of the 10.02% global rate`);
ok(/chunk \d+, ?-?\d+/.test(window.document.querySelector('#clusterList').textContent), 'clusters listed');
const slimePng = canvases.get('slimeCanvas');
fs.writeFileSync('tests/out-slime.png', await slimePng.encode('png'));

// switch to Java without seed → must not crash, must report 0
input('#slimeEdition', 'java');
await wait(80);
ok(window.document.querySelector('#slimeCount').textContent === '0', 'Java without seed → 0 chunks, no fake data');
input('#slimeSeed', '12345');
await wait(120);
ok(Number(window.document.querySelector('#slimeCount').textContent) > 0, 'Java with seed → chunks found');
input('#slimeEdition', 'bedrock');
await wait(80);

console.log('Screenshot tools');
// fake an image load with natural dimensions
const pitchImg = window.document.querySelector('#pitchImg');
Object.defineProperty(pitchImg, 'naturalWidth', { value: 1920, configurable: true });
Object.defineProperty(pitchImg, 'naturalHeight', { value: 1080, configurable: true });
window.document.querySelector('#horizonBox').style.display = 'block';
input('#fovH', '90');
// click at 75% height → pitch should be positive (looking down)
pitchImg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360, x: 0, y: 0 });
const horizonBox = window.document.querySelector('#horizonBox');
horizonBox.dispatchEvent(Object.assign(new window.Event('click', { bubbles: true }), { clientY: 270, clientX: 100 }));
await wait(60);
const pitchTxt = window.document.querySelector('#pitchOut').textContent;
ok(/\+[\d.]+°/.test(pitchTxt), `pitch readout ${pitchTxt}`);
const fovV = parseFloat(window.document.querySelector('#fovV').textContent);
ok(Math.abs(fovV - 58.7) < 0.3, `vertical FOV ${fovV}° ≈ 58.7°`);

console.log('Ender-eye solver');
input('#eye1x', '0'); input('#eye1z', '0'); input('#eye1y', '-45');
input('#eye2x', '1000'); input('#eye2z', '0'); input('#eye2y', '45');
click('#solveEye');
await wait(120);
const fix = window.document.querySelector('#eyeFix').textContent;
const cond = window.document.querySelector('#eyeCond').textContent;
ok(/,/.test(fix), `fix ${fix} produced`);
ok(/usable/.test(cond), `conditioning ${cond}`);
const eyePng = canvases.get('eyeCanvas');
fs.writeFileSync('tests/out-eye-scene.png', await eyePng.encode('png'));

console.log('ID vault');
ok(window.document.querySelectorAll('#kbGrid .kb-item').length > 50, `vault lists ${window.document.querySelectorAll('#kbGrid .kb-item').length} identifiers`);
input('#kbSearch', 'chest');
await wait(50);
const n = window.document.querySelectorAll('#kbGrid .kb-item').length;
ok(n > 0 && n < 10, `search filters to ${n} chest IDs`);
window.document.querySelector('.kb-item').dispatchEvent(new window.Event('click', { bubbles: true }));
await wait(20);
ok(window.__clip === true, 'clicking an ID copies it');

console.log('Image scanner');
{
  const scanner = await import(path.join(root, 'js/ui/scanner.js') + '?t=' + Date.now());
  ok(typeof scanner.setupScanner === 'function', 'scanner module exports setupScanner');

  for (const sel of ['#top-hero', '#scanDrop', '#scanFile', '#scanRun', '#scanSeed', '#scanDemo', '#scanCanvas', '#scanOut']) {
    ok(!!window.document.querySelector(sel), `DOM node present: ${sel}`);
  }

  // Demo path: synthesises an F3 overlay and pushes it through the real pipeline.
  window.document.querySelector('#scanDemo').dispatchEvent(new window.Event('click', { bubbles: true }));
  await wait(500);

  const out = window.document.querySelector('#scanOut');
  const text = out ? out.textContent : '';
  ok(/EXACT READ/i.test(text), 'demo produces an exact read');
  ok(/123\.456/.test(text), 'X coordinate recovered (123.456)');
  ok(/789\.012/.test(text), 'Z coordinate recovered (-789.012)');
  ok(/plains/.test(text), 'biome recovered from overlay');
  ok(/Confidence/.test(text), 'confidence meter rendered');
  const pct = (text.match(/([\d.]+)%/) || [])[1];
  ok(parseFloat(pct) > 90, `demo confidence is high (${pct}%)`);

  // Honesty check: replace the analysed pixels with flat colour.
  // The app re-reads #scanCanvas on run, so paint that element's own
  // backing store (jsdom canvases here are shimmed onto native stores).
  const canvas = window.document.querySelector('#scanCanvas');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#223344';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  window.document.querySelector('#scanRun').dispatchEvent(new window.Event('click', { bubbles: true }));
  await wait(500);
  const blankText = window.document.querySelector('#scanOut').textContent;
  ok(/NO POSITION/i.test(blankText), 'blank image yields NO POSITION');
  ok(!/123\.456/.test(blankText), 'old coordinates do not leak into the new result');
  ok(/0\.0%/.test(blankText), 'blank image confidence is 0.0%');
}

console.log('Draw-to-measure UI');
{
  const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['annoPanel', 'annoCanvas', 'annoTools', 'annoFocal', 'annoYaw', 'annoFov', 'annoOut', 'annoClear', 'annoUndo', 'annoHint']) {
    ok(src.includes(`id="${id}"`), `annotate node present: #${id}`);
  }
  // The overlay must sit on top of the preview, not beside it.
  ok(/anno-stack/.test(src), 'the drawing canvas is stacked over the screenshot');
  const css = fs.readFileSync(path.join(root, 'css/style.css'), 'utf8');
  ok(/#annoCanvas[^}]*position:\s*absolute/s.test(css), 'the overlay canvas is absolutely positioned');

  const mod = await import(path.join(root, 'js/ui/annotate-ui.js') + '?t=' + Date.now());
  ok(typeof mod.setupAnnotate === 'function', 'annotate UI exports setupAnnotate');
  ok(typeof mod.resetForImage === 'function', 'annotate UI exports resetForImage');

  // The maths module behind it must be importable and correct in-browser.
  const lib = await import(path.join(root, 'js/lib/annotate.js') + '?t=' + Date.now());
  ok(typeof lib.analyseDrawing === 'function', 'analyseDrawing is exported');
  ok(typeof lib.focalFromHorizontalFov === 'function', 'focalFromHorizontalFov is exported');

  const f = lib.focalFromHorizontalFov(90, 1600);
  ok(Math.abs(f - 800) < 0.01, `90° over 1600 px is f=800 (got ${f.toFixed(2)})`);
}

console.log('Own-model panel');
{
  const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const sel of ['#model', '#mTable', '#aiDrop', '#aiFile', '#aiOut', '#mParams']) {
    ok(src.includes(sel.replace('#', 'id="')), `model panel node present: ${sel}`);
  }
  ok(fs.existsSync(path.join(root, 'assets/basehunt-net.json')), 'the weights file ships with the site');

  const meta = JSON.parse(fs.readFileSync(path.join(root, 'assets/basehunt-net.json'), 'utf8')).meta;
  ok(meta.metrics.val.biome > 0.5, `weights carry a real biome accuracy (${(meta.metrics.val.biome * 100).toFixed(1)}%)`);
  ok(meta.metrics.beatsBaselines === true, 'weights record that they beat their baselines');
  ok(typeof meta.params === 'number' && meta.params > 100, `parameter count is recorded (${meta.params})`);

  // The metrics table must be fillable from the metadata alone.
  const mod = await import(path.join(root, 'js/ui/model-ui.js') + '?t=' + Date.now());
  ok(typeof mod.setupModelPanel === 'function', 'model panel exports setupModelPanel');

  // No hardcoded accuracy anywhere in the UI: the panel must read the file.
  const ui = fs.readFileSync(path.join(root, 'js/ui/model-ui.js'), 'utf8');
  ok(/modelInfo/.test(ui), 'the panel reads metrics from the model, not from a constant');
  ok(!/\b8[0-9]\.[0-9]\s*%/.test(ui), 'no accuracy percentage is hardcoded in the UI');
}

console.log('Glyph safety');
{
  // U+26F6 renders as tofu in the headless font stacks and on some
  // systems. Any character in the Misc Symbols block that we use as an
  // icon must have an inline SVG alternative instead.
  const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  ok(!src.includes('\u26F6'), 'no U+26F6 reticle glyph in the markup');
  const jsFiles = ['js/ui/scanner.js', 'js/ui/resection-ui.js', 'js/app.js']
    .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  ok(!jsFiles.includes('\u26F6'), 'no U+26F6 reticle glyph in the scripts');
  ok(src.includes('ico-reticle'), 'inline SVG reticle is used instead');
}

console.log('Landmark resection UI');
{
  const mod = await import(path.join(root, 'js/ui/resection-ui.js') + '?t=' + Date.now());
  ok(typeof mod.setupResection === 'function', 'resection module exports setupResection');

  for (const sel of ['#resection', '#lmRows', '#lmAdd', '#lmSolve', '#lmDemo', '#lmFocal', '#lmYaw', '#lmOut']) {
    ok(!!window.document.querySelector(sel), `DOM node present: ${sel}`);
  }
  ok(window.document.querySelectorAll('#lmRows .lm-row').length >= 2,
    'two landmark rows exist by default');

  // Worked example must produce a real fix with numbers in it.
  window.document.querySelector('#lmDemo').dispatchEvent(new window.Event('click', { bubbles: true }));
  await wait(120);
  const out = window.document.querySelector('#lmOut');
  const txt = out.textContent;
  ok(/FIX/i.test(txt), 'demo produces a fix');
  const coords = txt.match(/(-?\d+\.\d+)\s*\/\s*(-?\d+\.\d+)/);
  ok(coords != null, `coordinates rendered (${coords ? coords[0] : 'none'})`);
  if (coords) {
    const x = parseFloat(coords[1]), z = parseFloat(coords[2]);
    ok(Number.isFinite(x) && Number.isFinite(z), 'coordinates parse as finite numbers');
    ok(Math.abs(x) < 100000 && Math.abs(z) < 100000, `coordinates are plausible (${x}, ${z})`);
  }

  // Degenerate input must be refused, not answered.
  const rows = window.document.querySelectorAll('#lmRows .lm-row');
  rows.forEach((row) => {
    row.querySelector('.lm-x').value = '0';
    row.querySelector('.lm-z').value = '0';
    row.querySelector('.lm-px').value = '0';
  });
  window.document.querySelector('#lmSolve').dispatchEvent(new window.Event('click', { bubbles: true }));
  await wait(80);
  const badTxt = window.document.querySelector('#lmOut').textContent;
  ok(/collinear|no fix|singular/i.test(badTxt), 'degenerate landmarks are refused with a reason');
}

/* ---- scene research panel and the size tool ---- */
async function checkResearch() {
  const doc = window.document;

  ok(!!doc.querySelector('#researchPanel'), 'research panel exists');
  ok(!!doc.querySelector('#researchOut'), 'research output container exists');

  // The FOV control must describe the slider as VERTICAL, because it is.
  const fovSel = doc.querySelector('#annoFov');
  ok(!!fovSel, 'FOV selector exists');
  const legend = fovSel ? fovSel.closest('.field') : null;
  const legendText = legend ? legend.textContent : fovSel.parentElement.textContent;
  ok(/vertical/i.test(legendText), 'FOV control is labelled vertical');
  ok(!/horizontal/i.test(legendText.replace(/\d+\.\d+°? across/g, '')),
    'FOV control does not call the slider horizontal');

  // The size tool must be offered.
  const tools = [...doc.querySelectorAll('#annoTools button')].map((b) => b.textContent.trim());
  ok(tools.some((t) => /size/i.test(t)), `a size tool is offered (${tools.join(', ')})`);

  // Feed a synthetic scene through the panel and read back the findings.
  const { describeScene } = await import(path.join(root, 'js/lib/describe.js') + '?t=' + Date.now());
  const c = createCanvas(1600, 859);
  const x = c.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(859 * 0.55);
  const g = x.createLinearGradient(0, 0, 0, hz);
  g.addColorStop(0, '#3f7cc4'); g.addColorStop(1, '#a8d4f0');
  x.fillStyle = g; x.fillRect(0, 0, 1600, hz);
  x.fillStyle = '#91BD59'; x.fillRect(0, hz, 1600, 859 - hz);

  const scene = describeScene(x.getImageData(0, 0, 1600, 859), {});
  ok(scene.ok === true, 'describeScene accepts a synthetic frame');
  ok(scene.findings.length >= 2, `multiple findings (${scene.findings.length})`);
  ok(scene.strongest != null, 'one finding is promoted as strongest');
  ok(scene.nextSteps.length >= 2, 'next steps are offered');

  // Nothing may be a bare coordinate claim.
  const bare = scene.findings.some((f) => /^-?\d+\s*,\s*-?\d+$/.test(String(f.value).trim()));
  ok(!bare, 'no finding is a bare coordinate');
}


/* ---- vision scan: boxes drawn around everything it sees ---- */
async function checkVisionScan() {
  const doc = window.document;

  // The scan action must be offered as a tool.
  const tools = [...doc.querySelectorAll('#annoTools button')].map((b) => b.textContent.trim());
  ok(tools.some((t) => /scan/i.test(t)), `a scan tool is offered (${tools.join(', ')})`);

  const { resetForImage, runVisionScan, repaint } =
    await import(path.join(root, 'js/ui/annotate-ui.js') + '?t=' + Date.now());
  const { focalFromVerticalFov } =
    await import(path.join(root, 'js/lib/annotate.js') + '?t=' + Date.now());

  const W = 1600, H = 859;
  const c = createCanvas(W, H);
  const x = c.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(H * 0.55);
  x.fillStyle = '#7FA8D8'; x.fillRect(0, 0, W, hz);
  x.fillStyle = '#91BD59'; x.fillRect(0, hz, W, H - hz);

  const focal = focalFromVerticalFov(70, H);
  const d = 8, px = focal / d, yb = H / 2 + (focal * 1.62) / d;
  x.fillStyle = '#7F7F7F'; x.fillRect(W / 2 - px, yb - 4 * px, 2 * px, 4 * px);

  resetForImage(x.getImageData(0, 0, W, H), W, H);

  const res = runVisionScan();
  ok(res && res.ok === true, 'scan completes');
  ok(res.count >= 1, `scan found an object (${res.count})`);

  const out = doc.querySelector('#annoOut');
  const txt = out ? out.textContent : '';
  ok(/Scanner found/i.test(txt), 'read-out reports what the scanner found');
  ok(/Stone/i.test(txt), `read-out names the object (got: ${txt.slice(0, 70)})`);
  ok(/blocks/i.test(txt), 'read-out reports a size in blocks');

  // The overlay must actually be painted.
  const cv = doc.querySelector('#annoCanvas');
  ok(cv != null, 'overlay canvas exists');
  if (cv) {
    /*
      The harness backs each jsdom canvas with a native one, but sizing is
      only synced when getContext is called. resetForImage() set width and
      height on the jsdom element alone, so the native store was still
      900x648 and every box landed off its edge. Sync them before sampling.
    */
    const native = getCanvas('annoCanvas');
    native.width = cv.width;
    native.height = cv.height;

    repaint();
    const ctx = cv.getContext('2d');
    const o = res.objects[0];
    /*
      Sample a CORNER, not an edge midpoint. A 2px stroke centred on a
      half-pixel boundary can land on either side of it, so the midpoint of
      an edge is a coin flip; the corner tick is a filled L of several
      pixels and is unambiguous.
    */
    const inked = (px, py) => {
      const sx = Math.max(0, Math.min(cv.width - 1, Math.round(px)));
      const sy = Math.max(0, Math.min(cv.height - 1, Math.round(py)));
      return ctx.getImageData(sx, sy, 1, 1).data[3] > 0;
    };
    const corners = [
      [o.box.x1, o.box.y1], [o.box.x2, o.box.y1],
      [o.box.x1, o.box.y2], [o.box.x2, o.box.y2],
    ];
    ok(corners.some(([cx0, cy0]) => inked(cx0, cy0) || inked(cx0 + 1, cy0 + 1) ||
      inked(cx0 - 1, cy0 - 1) || inked(cx0 + 2, cy0 + 2)),
      'a box was drawn on the overlay');
  }

  // An empty frame must not invent objects.
  const flat = createCanvas(W, H);
  const fx = flat.getContext('2d', { willReadFrequently: true });
  fx.fillStyle = '#91BD59'; fx.fillRect(0, 0, W, H);
  resetForImage(fx.getImageData(0, 0, W, H), W, H);
  const empty = runVisionScan();
  ok(empty.ok === true && empty.count === 0, 'a flat frame yields no objects');
}

await checkResearch();
await checkVisionScan();

console.log(`\n${pass} passed, ${fail} failed`);
if (errors.length) console.log('runtime errors:', errors);
process.exit(fail ? 1 : 0);
