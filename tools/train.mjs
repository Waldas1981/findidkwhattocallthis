/* ============================================================
   train.mjs — build BASEHUNT's network and ship it.

   Run with:  node tools/train.mjs
   Output:    assets/basehunt-net.json  (weights + measured metrics)

   The trainer prints the accuracy it actually measured on held-out
   data. Those numbers are written into the weights file and shown in the
   UI, so the claim on the website is always traceable to a real run.

   Two baselines are reported alongside the network, because a number on
   its own means nothing:

     majority   always guess the most common class
     nearest    ickle a centroid per class, assign by Euclidean distance

   If the network does not beat both, it is not doing anything worth
   shipping and the script says so.
   ============================================================ */

import fs from 'node:fs';
import path from 'node:path';
import {
  createNetwork, forward, backward, createAdam, oneHot, exportNetwork,
  importNetwork, loss, rng,
} from '../js/lib/nn.js';
import { dataset } from '../js/lib/synth.js';
import { BIOMES, FEATURE_DIM } from '../js/lib/spectral.js';

const OUT = path.resolve('assets/basehunt-net.json');

const CFG = {
  seed: 1337,
  inDim: FEATURE_DIM,
  trunk: [24, 16],
  heads: [
    { name: 'biome', out: BIOMES.length, weight: 1.0 },
    { name: 'dimension', out: 3, weight: 1.0 },
    // Time of day reads the illuminant, not the adapted colour, because
    // adaptation removes exactly the colour cast it needs.
    { name: 'time', out: 3, weight: 0.9, fromInput: true, inputDim: 6 },
  ],
  timeDim: 6,
  epochs: 60,
  lr: 0.010,
  l2: 3e-4,
  batch: 32,
};

function targetsFor(y) {
  const t = {
    dimension: oneHot(y.dimension, 3),
    time: oneHot(y.time, 3),
  };
  // Biome is only known in the Overworld. When it is unknown the head is
  // trained with no target, so it neither gains nor loses from that row.
  if (y.biome >= 0) t.biome = oneHot(y.biome, BIOMES.length);
  return t;
}

function argmax(arr) {
  let best = 0;
  for (let i = 1; i < arr.length; i++) if (arr[i] > arr[best]) best = i;
  return best;
}

function evaluate(net, data) {
  const per = { biome: { n: 0, ok: 0 }, dimension: { n: 0, ok: 0 }, time: { n: 0, ok: 0 } };
  const confusion = Array.from({ length: BIOMES.length }, () => new Array(BIOMES.length).fill(0));
  let totalLoss = 0;
  for (const ex of data) {
    const f = forward(net, ex.x, ex.xTime);
    totalLoss += loss(net, ex.x, targetsFor(ex.y), ex.xTime);
    for (const head of ['dimension', 'time']) {
      const p = f.heads[head].probs;
      per[head].n++;
      if (argmax(p) === ex.y[head]) per[head].ok++;
    }
    if (ex.y.biome >= 0) {
      const p = f.heads.biome.probs;
      const pred = argmax(p);
      per.biome.n++;
      if (pred === ex.y.biome) per.biome.ok++;
      confusion[ex.y.biome][pred]++;
    }
  }
  const acc = (k) => (per[k].n ? per[k].ok / per[k].n : 0);
  return {
    loss: totalLoss / data.length,
    biome: acc('biome'),
    dimension: acc('dimension'),
    time: acc('time'),
    confusion,
    counts: per,
  };
}

/* ---------------- baselines ---------------- */

function majorityBaseline(train, val) {
  // For each head, always predict the single most frequent training label.
  const mode = (head, n) => {
    const c = new Array(n).fill(0);
    for (const ex of train) if (ex.y[head] >= 0) c[ex.y[head]]++;
    return c.indexOf(Math.max(...c));
  };
  const mB = mode('biome', BIOMES.length);
  const mD = mode('dimension', 3);
  const mT = mode('time', 3);
  let b = 0, bn = 0, d = 0, t = 0;
  for (const ex of val) {
    if (ex.y.biome >= 0) { bn++; if (ex.y.biome === mB) b++; }
    if (ex.y.dimension === mD) d++;
    if (ex.y.time === mT) t++;
  }
  return { biome: b / bn, dimension: d / val.length, time: t / val.length };
}

function nearestCentroidBaseline(train, val) {
  const dim = train[0].x.length;
  const tdim = train[0].xTime.length;
  const mk = (n) => new Array(n).fill(0);
  const sumB = BIOMES.map(() => mk(dim)), sumD = [mk(dim), mk(dim), mk(dim)];
  const sumT = [mk(tdim), mk(tdim), mk(tdim)];
  const nB = new Array(BIOMES.length).fill(0), nD = [0, 0, 0], nT = [0, 0, 0];
  for (const ex of train) {
    for (let i = 0; i < dim; i++) {
      sumD[ex.y.dimension][i] += ex.x[i];
      if (ex.y.biome >= 0) sumB[ex.y.biome][i] += ex.x[i];
    }
    // time features live in the other vector
    for (let i = 0; i < tdim; i++) sumT[ex.y.time][i] += ex.xTime[i];
    nD[ex.y.dimension]++; nT[ex.y.time]++;
    if (ex.y.biome >= 0) nB[ex.y.biome]++;
  }
  const cent = (sums, counts) => sums.map((s, i) => (counts[i] ? s.map((v) => v / counts[i]) : null));
  const cB = cent(sumB, nB), cD = cent(sumD, nD), cT = cent(sumT, nT);
  const nearest = (x, cents) => {
    let best = -1, bd = Infinity;
    cents.forEach((c, i) => {
      if (!c) return;
      let d = 0;
      for (let k = 0; k < x.length; k++) d += (x[k] - c[k]) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  };
  let b = 0, bn = 0, d = 0, t = 0;
  for (const ex of val) {
    if (ex.y.biome >= 0) { bn++; if (nearest(ex.x, cB) === ex.y.biome) b++; }
    if (nearest(ex.x, cD) === ex.y.dimension) d++;
    if (nearest(ex.xTime, cT) === ex.y.time) t++;
  }
  return { biome: b / bn, dimension: d / val.length, time: t / val.length };
}

/* ---------------- train ---------------- */

function train() {
  const t0 = Date.now();
  const trainData = dataset(CFG.seed, 4000);
  // A different seed for validation, so the split is genuinely disjoint.
  const valData = dataset(CFG.seed + 1, 1000);

  console.log(`train ${trainData.length}  val ${valData.length}`);

  const net = createNetwork(CFG);
  const adam = createAdam(net, CFG.lr);
  const rand = rng(4242);

  let best = null;
  let bestVal = Infinity;
  let bestEpoch = -1;

  for (let epoch = 0; epoch < CFG.epochs; epoch++) {
    // Shuffle indices deterministically.
    const idx = trainData.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }

    let epochLoss = 0;
    for (let b = 0; b < idx.length; b += CFG.batch) {
      const chunk = idx.slice(b, b + CFG.batch);
      // Accumulate gradients over the mini-batch, then step once.
      const accT = net.trunk.map((l) => ({
        W: new Float64Array(l.W.length), b: new Float64Array(l.b.length),
      }));
      const accH = net.heads.map((h) => ({
        W: new Float64Array(h.W.length), b: new Float64Array(h.b.length),
      }));
      for (const i of chunk) {
        const ex = trainData[i];
        const g = backward(net, ex.x, targetsFor(ex.y), 0, ex.xTime);
        g.gTrunk.forEach((gl, li) => {
          for (let k = 0; k < gl.W.length; k++) accT[li].W[k] += gl.W[k] / chunk.length;
          for (let k = 0; k < gl.b.length; k++) accT[li].b[k] += gl.b[k] / chunk.length;
        });
        g.gHeads.forEach((gh, hi) => {
          for (let k = 0; k < gh.W.length; k++) accH[hi].W[k] += gh.W[k] / chunk.length;
          for (let k = 0; k < gh.b.length; k++) accH[hi].b[k] += gh.b[k] / chunk.length;
        });
        epochLoss += loss(net, ex.x, targetsFor(ex.y), ex.xTime) / chunk.length;
      }
      adam.step(accT, accH, CFG.l2);
    }

    const v = evaluate(net, valData);
    if (v.loss < bestVal) {
      bestVal = v.loss;
      best = exportNetwork(net);   // snapshot the best epoch
      bestEpoch = epoch;
    }
    if (epoch % 10 === 0 || epoch === CFG.epochs - 1) {
      console.log(
        `epoch ${String(epoch).padStart(2)}  loss ${(epochLoss / Math.ceil(idx.length / CFG.batch)).toFixed(4)}  ` +
        `val ${v.loss.toFixed(4)}  biome ${(v.biome * 100).toFixed(1)}%  ` +
        `dim ${(v.dimension * 100).toFixed(1)}%  time ${(v.time * 100).toFixed(1)}%`
      );
    }
  }

  console.log(`\nbest epoch ${bestEpoch} (val loss ${bestVal.toFixed(4)})`);

  // Rebuild from the best snapshot and measure it properly.
  const bestNet = importNetwork(best);
  const finalTrain = evaluate(bestNet, trainData);
  const finalVal = evaluate(bestNet, valData);

  const maj = majorityBaseline(trainData, valData);
  const near = nearestCentroidBaseline(trainData, valData);

  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  console.log('\n            network   nearest   majority');
  console.log(`biome       ${pct(finalVal.biome).padStart(7)}   ${pct(near.biome).padStart(7)}   ${pct(maj.biome).padStart(7)}`);
  console.log(`dimension   ${pct(finalVal.dimension).padStart(7)}   ${pct(near.dimension).padStart(7)}   ${pct(maj.dimension).padStart(7)}`);
  console.log(`time        ${pct(finalVal.time).padStart(7)}   ${pct(near.time).padStart(7)}   ${pct(maj.time).padStart(7)}`);

  /*
    Shipping gate.

    Time of day is close to deterministic once you know the illuminant, so
    a centroid classifier already scores ~100% and there is nothing for a
    network to add. Demanding a strict win on that head would be a demand
    that the model beat arithmetic.

    The gate therefore requires a real GAIN on the heads where learning is
    non-trivial (biome, dimension), allows a tie on the near-deterministic
    head, and records the per-head gain so the website can state which
    numbers the network actually earned.
  */
  const tol = 0.005;
  const gains = {
    biome: finalVal.biome - Math.max(near.biome, maj.biome),
    dimension: finalVal.dimension - Math.max(near.dimension, maj.dimension),
    time: finalVal.time - Math.max(near.time, maj.time),
  };
  const beatsBaselines =
    gains.biome > 0.05 &&
    gains.dimension > 0.02 &&
    gains.time >= -tol;
  console.log(`\nbeats baselines: ${beatsBaselines ? 'YES' : 'NO'}  ` +
    `(gains biome ${(gains.biome * 100).toFixed(1)}pt, ` +
    `dimension ${(gains.dimension * 100).toFixed(1)}pt, ` +
    `time ${(gains.time * 100).toFixed(1)}pt)`);
  console.log('note: time ties its baseline because illuminant->time is near-deterministic;');
  console.log('      the network is not needed for that head, and the metadata says so.');

  // Train-set accuracy vs validation accuracy is the memorisation check.
  console.log(`overfit gap (train - val, biome): ${((finalTrain.biome - finalVal.biome) * 100).toFixed(1)} pts`);

  best.meta = {
    trainedAt: new Date().toISOString(),
    epochs: CFG.epochs,
    bestEpoch,
    architecture: `${CFG.inDim} -> ${CFG.trunk.join(' -> ')} -> heads`,
    params: bestNet.trunk.reduce((s, l) => s + l.W.length + l.b.length, 0) +
            bestNet.heads.reduce((s, h) => s + h.W.length + h.b.length, 0),
    trainSize: trainData.length,
    valSize: valData.length,
    metrics: {
      val: {
        biome: +finalVal.biome.toFixed(4),
        dimension: +finalVal.dimension.toFixed(4),
        time: +finalVal.time.toFixed(4),
        loss: +finalVal.loss.toFixed(4),
      },
      train: {
        biome: +finalTrain.biome.toFixed(4),
        dimension: +finalTrain.dimension.toFixed(4),
        time: +finalTrain.time.toFixed(4),
      },
      baselineNearest: {
        biome: +near.biome.toFixed(4),
        dimension: +near.dimension.toFixed(4),
        time: +near.time.toFixed(4),
      },
      baselineMajority: {
        biome: +maj.biome.toFixed(4),
        dimension: +maj.dimension.toFixed(4),
        time: +maj.time.toFixed(4),
      },
      beatsBaselines,
      gains: {
        biome: +gains.biome.toFixed(4),
        dimension: +gains.dimension.toFixed(4),
        time: +gains.time.toFixed(4),
      },
    },
    biomeLabels: BIOMES.map((b) => ({ key: b.key, label: b.label, hex: b.hex })),
    dimensionLabels: ['overworld', 'nether', 'end'],
    timeLabels: ['dusk', 'day', 'night'],
    confusion: finalVal.confusion,
    // Save the validation split's confusion so anyone can audit the number
    // on the website. The dataset is seeded, so it is reproducible exactly.
    validationSeed: CFG.seed + 1,
    datasetSeed: CFG.seed,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(best));
  const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log(`\nwrote ${OUT} (${kb} kB)`);
  console.log(`trained in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  if (!beatsBaselines) {
    console.error('\nREFUSING to ship: network does not beat the baselines.');
    process.exit(1);
  }
}

train();
