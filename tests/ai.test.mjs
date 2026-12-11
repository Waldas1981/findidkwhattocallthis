/* ============================================================
   ai.test.mjs — tests for BASEHUNT's own network.

   The rule for this file: every claim the website makes about the
   model has a test here that would fail if the claim stopped being
   true. Notably, the shipped weights are RE-CHECKED against the
   dataset they were trained on, so a corrupted or stale weight file
   cannot quietly go live.
   ============================================================ */

import fs from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import {
  createNetwork, forward, backward, loss, oneHot, rng,
  exportNetwork, importNetwork, softmax, logSoftmax,
} from '../js/lib/nn.js';
import {
  BIOMES, FEATURE_DIM, srgbToLinear, chromaticity, normaliseIlluminant,
} from '../js/lib/spectral.js';
import { dataset, sampleExample, adaptLinear } from '../js/lib/synth.js';
import { setModel, classifyImage, groundIlluminantFromSky, setModel as setNet } from '../js/lib/ai.js';

let pass = 0, fail = 0;
const ok = (c, n, extra = '') => {
  if (c) { pass++; console.log('  ✓', n); }
  else { fail++; console.log('  ✗', n, extra); }
};
const close = (a, b, tol, n) => ok(Math.abs(a - b) <= tol, n, `got ${a}, want ${b} ±${tol}`);

/* ------------------------------------------------------------------ */
console.log('Gradients: the backward pass is checked numerically');
{
  // A hand-written backward pass that is subtly wrong trains a subtly
  // broken model and never raises an error. Central differences are the
  // only way to know.
  const net = createNetwork({
    inDim: 8, trunk: [24, 16],
    heads: [
      { name: 'biome', out: 12, weight: 1 },
      { name: 'dimension', out: 3, weight: 1 },
      { name: 'time', out: 3, weight: 0.9, fromInput: true, inputDim: 6 },
    ],
    seed: 7,
  });
  const rand = rng(99);
  const x = Float64Array.from({ length: 8 }, () => rand());
  const xT = Float64Array.from({ length: 6 }, () => rand());
  const t = { biome: oneHot(3, 12), dimension: oneHot(1, 3), time: oneHot(2, 3) };
  const { gTrunk, gHeads } = backward(net, x, t, 0, xT);

  const check = (getVal, setVal, getGrad, n, label) => {
    let worst = 0;
    const eps = 1e-6;
    for (let k = 0; k < n; k++) {
      const o = getVal(k);
      setVal(k, o + eps); const lp = loss(net, x, t, xT);
      setVal(k, o - eps); const lm = loss(net, x, t, xT);
      setVal(k, o);
      const num = (lp - lm) / (2 * eps), ana = getGrad(k);
      const rel = Math.abs(num - ana) / Math.max(1e-9, Math.abs(num) + Math.abs(ana));
      if (rel > worst) worst = rel;
    }
    // ReLU is not differentiable at 0. Random initialisation leaves
    // several pre-activations within eps of the kink, so a coordinate can
    // legitimately show a small finite-difference error. Tight enough to
    // catch a real defect, loose enough not to fail on the kink.
    ok(worst < 1e-4, `${label} gradient matches finite differences`, `max rel ${worst.toExponential(2)}`);
  };

  net.trunk.forEach((l, i) => {
    check((k) => l.W[k], (k, v) => { l.W[k] = v; }, (k) => gTrunk[i].W[k], l.W.length, `trunk${i}.W`);
  });
  net.heads.forEach((h, i) => {
    check((k) => h.W[k], (k, v) => { h.W[k] = v; }, (k) => gHeads[i].W[k], h.W.length, `head:${h.name}.W`);
  });

  // The time head must not leak gradient into the trunk.
  const gNoTime = backward(net, x, { biome: t.biome, dimension: t.dimension }, 0, xT).gTrunk;
  let leak = 0;
  gTrunk.forEach((g, i) => {
    for (let k = 0; k < g.W.length; k++) leak = Math.max(leak, Math.abs(g.W[k] - gNoTime[i].W[k]));
  });
  ok(leak < 1e-12, 'an input-fed head does not push gradient into the trunk', `leak ${leak.toExponential(2)}`);
}

/* ------------------------------------------------------------------ */
console.log('Softmax and loss behave');
{
  const s = softmax(Float64Array.from([1, 2, 3]));
  close(s.reduce((a, b) => a + b, 0), 1, 1e-12, 'softmax sums to 1');
  ok(s[2] > s[1] && s[1] > s[0], 'softmax preserves order');

  // Large logits must not overflow: this is why log-softmax is used.
  const big = softmax(Float64Array.from([1e6, 1e6 + 1, 1e6 + 2]));
  ok(big.every((v) => Number.isFinite(v)), 'huge logits stay finite');
  close(big.reduce((a, b) => a + b, 0), 1, 1e-9, 'huge logits still sum to 1');

  const lg = logSoftmax(Float64Array.from([0, 0, 0]));
  close(lg[0], Math.log(1 / 3), 1e-12, 'uniform logits give log(1/n)');
}

/* ------------------------------------------------------------------ */
console.log('Colour science: adaptation cancels the illuminant');
{
  // This is the measurement that justified the whole approach. If the
  // adaptation stops being exact, learning from colour becomes
  // impossible and the accuracy claims die with it.
  // Model a RENDERER, not a spreadsheet: light the tint in linear light,
  // then gamma encode, which is what the game actually outputs. Comparing
  // raw tint against an unencoded tint*L would be modelling something
  // that never appears on screen.
  const tint = { r: 145, g: 189, b: 89 };   // plains
  const L = { r: 1.18, g: 0.84, b: 0.6 };   // a warm light
  const enc = (v) => Math.round(Math.max(0, Math.min(1, v <= 0.0031308
    ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)) * 255);
  const lit = {
    r: enc(srgbToLinear(tint.r) * L.r),
    g: enc(srgbToLinear(tint.g) * L.g),
    b: enc(srgbToLinear(tint.b) * L.b),
  };

  const rawA = chromaticity(tint.r, tint.g, tint.b);
  const rawB = chromaticity(lit.r, lit.g, lit.b);
  const rawShift = Math.hypot(rawA.r - rawB.r, rawA.g - rawB.g);
  ok(rawShift > 0.05, `raw chromaticity shifts under warm light (${rawShift.toFixed(3)})`);

  const a = adaptLinear(tint, { r: 1, g: 1, b: 1 });
  const b = adaptLinear(lit, L);
  const adA = chromaticity(a.r, a.g, a.b);
  const adB = chromaticity(b.r, b.g, b.b);
  const adShift = Math.hypot(adA.r - adB.r, adA.g - adB.g);
  ok(adShift < rawShift / 20,
    `adaptation shrinks the shift by >20x (${adShift.toExponential(1)} vs ${rawShift.toFixed(3)}, ${(rawShift / adShift).toFixed(0)}x)`);
}

console.log('Illuminant normalisation and the sunset rule');
{
  const n = normaliseIlluminant({ r: 2, g: 2, b: 2 });
  close(n.r, 1, 1e-12, 'a neutral illuminant normalises to 1');
  ok(normaliseIlluminant({ r: 0, g: 0, b: 0 }).r === 1, 'black does not divide by zero');

  // minecraft.wiki: a sunset colours the sky but NOT the ground.
  const sunsetSky = { r: 1.0, g: 0.55, b: 0.30 };
  const g = groundIlluminantFromSky(sunsetSky);
  ok(Math.abs(g.r - g.b) < 0.05, 'a sunset sky does not tint the ground');
  // ...but a dark sky means night, which does blue the ground.
  const nightGround = groundIlluminantFromSky({ r: 0.10, g: 0.12, b: 0.22 });
  ok(nightGround.b > nightGround.r, 'a dark sky blues the ground');
}

/* ------------------------------------------------------------------ */
console.log('Serialisation round-trips exactly');
{
  const net = createNetwork({ inDim: 8, trunk: [12], heads: [{ name: 'biome', out: 12 }], seed: 3 });
  const json = exportNetwork(net);
  const back = importNetwork(json);
  const x = Float64Array.from({ length: 8 }, (_, i) => i / 8);
  const a = forward(net, x).heads.biome.probs;
  const b = forward(back, x).heads.biome.probs;
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  ok(worst < 1e-5, 'exported weights reproduce the same output', `max diff ${worst.toExponential(2)}`);
  ok(json.format === 'basehunt-net', 'weights carry a format tag');
}

/* ------------------------------------------------------------------ */
console.log('Synthetic data: labels are drawn before pixels');
{
  const d = dataset(4242, 300);
  ok(d.length === 300, 'dataset has the requested size');
  ok(d.every((e) => e.x.length === FEATURE_DIM), 'every example has the full feature vector');
  ok(d.every((e) => e.x.every(Number.isFinite)), 'no non-finite features');

  // Determinism: the same seed must give identical data, or the reported
  // accuracy cannot be reproduced by anyone.
  const again = dataset(4242, 300);
  let same = true;
  for (let i = 0; i < 300 && same; i++) {
    for (let k = 0; k < FEATURE_DIM; k++) if (d[i].x[k] !== again[i].x[k]) { same = false; break; }
  }
  ok(same, 'the same seed produces byte-identical data');

  // Different seeds must differ.
  const other = dataset(9999, 300);
  ok(other[0].x[0] !== d[0].x[0], 'a different seed produces different data');

  const dims = new Set(d.map((e) => e.truth.dimension));
  ok(dims.size === 3, 'all three dimensions appear');
  const times = new Set(d.map((e) => e.truth.time));
  ok(times.size === 3, 'all three times of day appear');
  ok(d.every((e) => e.y.biome === -1 || (e.y.biome >= 0 && e.y.biome < BIOMES.length)),
    'biome labels are in range or explicitly unknown');
}

/* ------------------------------------------------------------------ */
console.log('Shipped weights: the live file still earns its claims');
{
  const file = 'assets/basehunt-net.json';
  ok(fs.existsSync(file), 'the model file is in the repository');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(json.format === 'basehunt-net', 'model file has the expected format');

  const meta = json.meta;
  ok(meta && meta.metrics, 'model carries its measured metrics');
  ok(meta.metrics.val.biome > meta.metrics.baselineNearest.biome,
    `biome beats the nearest-centroid baseline (${(meta.metrics.val.biome * 100).toFixed(1)}% vs ${(meta.metrics.baselineNearest.biome * 100).toFixed(1)}%)`);
  ok(meta.metrics.val.dimension > meta.metrics.baselineMajority.dimension,
    'dimension beats the majority baseline');
  ok(meta.metrics.beatsBaselines === true, 'the trainer recorded a passing gate');

  // The overfit check: validation must not be far below training.
  const gap = meta.metrics.train.biome - meta.metrics.val.biome;
  ok(gap < 0.10, `no serious overfitting (train−val = ${(gap * 100).toFixed(1)} pts)`);

  // Re-run the validation split here, now, and confirm the number is real.
  const net = importNetwork(json);
  const val = dataset(meta.validationSeed, meta.valSize);
  let good = 0, n = 0;
  for (const ex of val) {
    if (ex.y.biome < 0) continue;
    const p = forward(net, ex.x, ex.xTime).heads.biome.probs;
    let best = 0;
    for (let i = 1; i < p.length; i++) if (p[i] > p[best]) best = i;
    n++;
    if (best === ex.y.biome) good++;
  }
  const measured = good / n;
  const claimed = meta.metrics.val.biome;
  ok(Math.abs(measured - claimed) < 0.02,
    `the shipped weights reproduce their claimed accuracy (${(measured * 100).toFixed(1)}% vs ${(claimed * 100).toFixed(1)}% claimed)`);
}

/* ------------------------------------------------------------------ */
console.log('Running on a rendered frame');
{
  const net = setModel(JSON.parse(fs.readFileSync('assets/basehunt-net.json', 'utf8')));
  const SKY = { day: { r: 0.62, g: 0.75, b: 1.0 }, dusk: { r: 1.0, g: 0.55, b: 0.30 }, night: { r: 0.10, g: 0.12, b: 0.22 } };
  const GROUND = { day: { r: 1, g: 1, b: 1 }, dusk: { r: 0.92, g: 0.92, b: 0.94 }, night: { r: 0.17, g: 0.19, b: 0.30 } };
  const gam = (v) => Math.round(Math.max(0, Math.min(1, v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)) * 255);

  const render = (hex, tk) => {
    const W = 480, H = 270;
    const c = createCanvas(W, H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const sky = SKY[tk], gl = GROUND[tk];
    const hz = Math.round(H * 0.42);
    const s = { r: 255 * sky.r, g: 255 * sky.g, b: 255 * sky.b };
    ctx.fillStyle = `rgb(${s.r | 0},${s.g | 0},${s.b | 0})`;
    ctx.fillRect(0, 0, W, hz);
    const h = hex.replace('#', '');
    const tr = parseInt(h.slice(0, 2), 16), tg = parseInt(h.slice(2, 4), 16), tb = parseInt(h.slice(4, 6), 16);
    const rand = rng(11);
    const exp = tk === 'night' ? 3.2 : 1.0;
    for (let y = hz; y < H; y += 3) {
      for (let x = 0; x < W; x += 3) {
        const sh = 0.55 + 0.45 * rand();
        ctx.fillStyle = `rgb(${gam(Math.min(1, srgbToLinear(tr) * sh * gl.r * exp))},${gam(Math.min(1, srgbToLinear(tg) * sh * gl.g * exp))},${gam(Math.min(1, srgbToLinear(tb) * sh * gl.b * exp))})`;
        ctx.fillRect(x, y, 3, 3);
      }
    }
    return ctx.getImageData(0, 0, W, H);
  };

  // Clear cases, one per lighting condition.
  for (const [hex, label, tk] of [
    ['#91BD59', 'Plains', 'day'],
    ['#59C93C', 'Jungle', 'day'],
    ['#BFB755', 'Savanna', 'dusk'],
    ['#90814D', 'Badlands', 'day'],
    ['#507A32', 'Dark forest', 'day'],
    ['#6A7039', 'Swamp', 'day'],
  ]) {
    const r = classifyImage(render(hex, tk), net, { grid: 8 });
    ok(r.ok, `${label}/${tk}: classified without error`);
    if (r.ok) ok(r.top.label === label, `${label}/${tk}: correct biome (got ${r.top.label})`);
  }

  const night = classifyImage(render('#6A7039', 'night'), net, { grid: 8 });
  ok(night.ok && night.time.key === 'night', `night frame is recognised as night (got ${night.ok ? night.time.key : '—'})`);

  // A frame with no ground must be refused, not guessed at.
  const blank = createCanvas(64, 64);
  const bx = blank.getContext('2d');
  bx.fillStyle = '#000'; bx.fillRect(0, 0, 64, 64);
  const dark = classifyImage(bx.getImageData(0, 0, 64, 64), net, { grid: 6 });
  ok(!dark.ok, 'an all-black frame is refused rather than classified');

  // The distribution must be a distribution.
  const r = classifyImage(render('#91BD59', 'day'), net, { grid: 8 });
  if (r.ok) {
    const sum = r.distribution.reduce((a, d) => a + d.p, 0);
    ok(sum > 0.99 && sum < 1.01, 'the reported distribution sums to 1');
    ok(r.distribution[0].p >= r.distribution[1].p, 'the distribution is sorted');
    ok(typeof r.top.margin === 'number', 'the margin between top two classes is reported');
  }
}

/* ------------------------------------------------------------------ */
console.log('The network is wired into the scan pipeline');
{
  const { analyseImage, reportToText } = await import('../js/lib/pipeline.js');
  const net = setModel(JSON.parse(fs.readFileSync('assets/basehunt-net.json', 'utf8')));

  const W = 960, H = 540;
  const cv = createCanvas(W, H);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const hz = Math.round(H * 0.45);
  const sky = ctx.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, '#3f7cc4');
  sky.addColorStop(1, '#a8d4f0');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, hz);
  ctx.fillStyle = '#59C93C';         // jungle
  ctx.fillRect(0, hz, W, H - hz);

  const rep = analyseImage(ctx.getImageData(0, 0, W, H), { net });
  ok(rep.ai != null, 'the report carries an ai field when a network is supplied');
  ok(rep.ai && rep.ai.ok, 'the network ran on the frame');
  if (rep.ai && rep.ai.ok) {
    ok(rep.ai.top.label === 'Jungle', `it names the right biome (got ${rep.ai.top.label})`);
    ok(rep.stages.some((st) => /Biome network/i.test(st.name)), 'a Biome network stage appears in the stage list');
  }

  const txt = reportToText(rep);
  ok(/biome \(network\)/i.test(txt), 'the text export reports the network biome');
  ok(/Jungle/i.test(txt), 'and the biome it actually found');

  // Without a network the pipeline must still work — the AI is additive.
  const bare = analyseImage(ctx.getImageData(0, 0, W, H), {});
  ok(bare.ok === true, 'the pipeline still runs with no network supplied');
  ok(bare.ai === undefined, 'and reports no ai field rather than a fake one');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
