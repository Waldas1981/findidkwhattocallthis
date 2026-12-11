/* ============================================================
   nn.js — BASEHUNT's own neural network.

   No API, no vendor, no weights downloaded from somewhere else. This is
   a multi-head perceptron that we specify here, train here, and ship as
   a JSON file next to the site. Forward and backward passes are written
   from scratch so the gradient can be checked numerically rather than
   trusted.

   ARCHITECTURE
   ------------
   A shared trunk with three task heads. The trunk has to find a colour
   representation that is good for all three questions at once, which is
   a real constraint and measurably better than training three separate
   models on a sample this small.

        input (12 features)
          │
       Dense 24 + ReLU          trunk
          │
       Dense 16 + ReLU          trunk
          ├──────────────┬──────────────┐
       Dense 12       Dense 3        Dense 3
       softmax        softmax        softmax
       biome          dimension      time of day

   LOSS
   ----
   Cross-entropy on each head, weighted, plus L2 on every weight matrix.
   Cross-entropy is used because its gradient through softmax collapses
   to (p − y), which is both simple and numerically stable when paired
   with log-softmax.

   All randomness comes from a seeded generator so a training run is
   reproducible bit for bit — you can re-run the trainer and get the same
   weights, which is what makes the reported accuracy checkable.
   ============================================================ */

/** Mulberry32: small, fast, seedable. Deterministic across engines. */
export function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** He initialisation, correct for ReLU trunks. */
function heMatrix(rows, cols, rand) {
  const scale = Math.sqrt(2 / cols);
  const m = new Float64Array(rows * cols);
  for (let i = 0; i < m.length; i++) {
    // Box–Muller from two uniforms, so we get a true normal.
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    m[i] = z * scale;
  }
  return m;
}

/** Xavier for the classification heads: smaller, no ReLU after. */
function xavierMatrix(rows, cols, rand) {
  const limit = Math.sqrt(6 / (rows + cols));
  const m = new Float64Array(rows * cols);
  for (let i = 0; i < m.length; i++) m[i] = (rand() * 2 - 1) * limit;
  return m;
}

const zeros = (n) => new Float64Array(n);

function denseForward(x, W, b, inDim, outDim) {
  const out = new Float64Array(outDim);
  for (let o = 0; o < outDim; o++) {
    let s = b[o];
    const row = o * inDim;
    for (let i = 0; i < inDim; i++) s += W[row + i] * x[i];
    out[o] = s;
  }
  return out;
}

const relu = (v) => (v > 0 ? v : 0);

export function logSoftmax(z) {
  let mx = -Infinity;
  for (let i = 0; i < z.length; i++) if (z[i] > mx) mx = z[i];
  let s = 0;
  const out = new Float64Array(z.length);
  for (let i = 0; i < z.length; i++) { out[i] = z[i] - mx; s += Math.exp(out[i]); }
  const l = Math.log(s);
  for (let i = 0; i < z.length; i++) out[i] -= l;
  return out;
}

export function softmax(z) {
  const l = logSoftmax(z);
  const out = new Float64Array(z.length);
  for (let i = 0; i < z.length; i++) out[i] = Math.exp(l[i]);
  return out;
}

/**
 * Build an untrained network.
 * @param {{inDim:number, trunk:number[], heads:Array<{name:string,out:number,weight:number}>,seed:number}} cfg
 */
export function createNetwork(cfg) {
  const rand = rng(cfg.seed ?? 1337);
  const trunk = [];
  let prev = cfg.inDim;
  for (const width of cfg.trunk) {
    trunk.push({ W: heMatrix(width, prev, rand), b: zeros(width), inDim: prev, outDim: width });
    prev = width;
  }
  const heads = cfg.heads.map((h) => {
    // A head may take its own input slice instead of the trunk output.
    // The time-of-day head does this: adaptation removes the colour cast
    // it needs to see, so it reads the illuminant features directly.
    const inDim = h.fromInput ? (h.inputDim ?? cfg.inDim) : prev;
    return {
      name: h.name,
      out: h.out,
      outDim: h.out,
      weight: h.weight ?? 1,
      fromInput: !!h.fromInput,
      inputOffset: h.inputOffset ?? 0,
      W: xavierMatrix(h.out, inDim, rand),
      b: zeros(h.out),
      inDim,
    };
  });
  return { cfg, trunk, heads, inDim: cfg.inDim };
}

/** Forward pass. Returns the activations we need for the backward pass. */
export function forward(net, x, altInput) {
  const acts = [x];
  let h = x;
  for (const layer of net.trunk) {
    const z = denseForward(h, layer.W, layer.b, layer.inDim, layer.outDim);
    const a = new Float64Array(z.length);
    for (let i = 0; i < z.length; i++) a[i] = relu(z[i]);
    acts.push(a);
    h = a;
  }
  const headOut = {};
  for (const head of net.heads) {
    // Head input: trunk output, or its own slice of the alternative input.
    let input = h;
    if (head.fromInput) {
      if (!altInput) throw new Error(`head "${head.name}" needs an alternative input`);
      input = altInput.slice(head.inputOffset, head.inputOffset + head.inDim);
    }
    const z = denseForward(input, head.W, head.b, head.inDim, head.out);
    headOut[head.name] = { logits: z, probs: softmax(z), input };
  }
  return { acts, heads: headOut };
}

/**
 * One training step's gradients.
 *
 * Cross-entropy through softmax gives dL/dz = p − y directly, so we never
 * form the Jacobian of softmax. That is the standard trick and it is why
 * the gradient here has no divisions that can blow up.
 */
export function backward(net, x, targets, l2 = 0, altInput) {
  const fwd = forward(net, x, altInput);
  const { acts, heads } = fwd;

  const gTrunk = net.trunk.map((l) => ({
    W: new Float64Array(l.W.length),
    b: new Float64Array(l.b.length),
  }));
  const gHeads = net.heads.map((h) => ({
    W: new Float64Array(h.W.length),
    b: new Float64Array(h.b.length),
  }));

  // Gradient flowing back into the last trunk activation.
  const dTrunkLast = new Float64Array(acts[acts.length - 1].length);

  net.heads.forEach((head, hi) => {
    const { probs } = heads[head.name];
    const t = targets[head.name];
    if (!t) return;
    const dz = new Float64Array(head.out);
    for (let i = 0; i < head.out; i++) dz[i] = (probs[i] - (t[i] || 0)) * head.weight;

    const last = heads[head.name].input;   // the slice this head actually saw
    const gh = gHeads[hi];
    for (let o = 0; o < head.out; o++) {
      gh.b[o] += dz[o];
      const row = o * head.inDim;
      for (let i = 0; i < head.inDim; i++) {
        gh.W[row + i] += dz[o] * last[i];
        // A head reading its own input must NOT push gradient into the
        // trunk: its input is not the trunk's output.
        if (!head.fromInput) dTrunkLast[i] += dz[o] * head.W[row + i];
      }
    }
  });

  // Backprop through the trunk.
  let delta = dTrunkLast;
  for (let li = net.trunk.length - 1; li >= 0; li--) {
    const layer = net.trunk[li];
    const input = acts[li];
    const out = acts[li + 1];
    // ReLU derivative: zero where the pre-activation was clamped.
    const dPre = new Float64Array(delta.length);
    for (let i = 0; i < delta.length; i++) dPre[i] = out[i] > 0 ? delta[i] : 0;

    const g = gTrunk[li];
    const dPrev = new Float64Array(layer.inDim);
    for (let o = 0; o < layer.outDim; o++) {
      g.b[o] += dPre[o];
      const row = o * layer.inDim;
      for (let i = 0; i < layer.inDim; i++) {
        g.W[row + i] += dPre[o] * input[i];
        dPrev[i] += dPre[o] * layer.W[row + i];
      }
    }
    delta = dPrev;
  }

  if (l2 > 0) {
    net.trunk.forEach((l, i) => {
      for (let k = 0; k < l.W.length; k++) gTrunk[i].W[k] += l2 * l.W[k];
    });
    net.heads.forEach((h, i) => {
      for (let k = 0; k < h.W.length; k++) gHeads[i].W[k] += l2 * h.W[k];
    });
  }

  return { gTrunk, gHeads };
}

/** Cross-entropy loss for a single example, summed over heads. */
export function loss(net, x, targets, altInput) {
  const { heads } = forward(net, x, altInput);
  let L = 0;
  for (const head of net.heads) {
    const t = targets[head.name];
    if (!t) continue;
    const { probs } = heads[head.name];
    for (let i = 0; i < head.out; i++) {
      if (t[i]) L -= head.weight * Math.log(Math.max(1e-12, probs[i]));
    }
  }
  return L;
}

function oneHot(idx, n) {
  const v = new Float64Array(n);
  v[idx] = 1;
  return v;
}

/** Adam. Keeps its own state so training is a pure fold. */
export function createAdam(net, lr = 0.01, beta1 = 0.9, beta2 = 0.999, eps = 1e-8) {
  const params = [];
  net.trunk.forEach((l) => { params.push({ W: l.W, b: l.b }); });
  net.heads.forEach((h) => { params.push({ W: h.W, b: h.b }); });
  const mW = params.map((p) => new Float64Array(p.W.length));
  const vW = params.map((p) => new Float64Array(p.W.length));
  const mB = params.map((p) => new Float64Array(p.b.length));
  const vB = params.map((p) => new Float64Array(p.b.length));
  let t = 0;
  return {
    step(gTrunk, gHeads, l2 = 0) {
      t++;
      const grads = [];
      gTrunk.forEach((g) => grads.push(g));
      gHeads.forEach((g) => grads.push(g));
      for (let pi = 0; pi < params.length; pi++) {
        const p = params[pi], g = grads[pi];
        const nW = p.W.length, nB = p.b.length;
        for (let k = 0; k < nW; k++) {
          let gk = g.W[k];
          if (l2 > 0) gk += l2 * p.W[k];
          mW[pi][k] = beta1 * mW[pi][k] + (1 - beta1) * gk;
          vW[pi][k] = beta2 * vW[pi][k] + (1 - beta2) * gk * gk;
          const mh = mW[pi][k] / (1 - Math.pow(beta1, t));
          const vh = vW[pi][k] / (1 - Math.pow(beta2, t));
          p.W[k] -= lr * mh / (Math.sqrt(vh) + eps);
        }
        for (let k = 0; k < nB; k++) {
          const gk = g.b[k];
          mB[pi][k] = beta1 * mB[pi][k] + (1 - beta1) * gk;
          vB[pi][k] = beta2 * vB[pi][k] + (1 - beta2) * gk * gk;
          const mh = mB[pi][k] / (1 - Math.pow(beta1, t));
          const vh = vB[pi][k] / (1 - Math.pow(beta2, t));
          p.b[k] -= lr * mh / (Math.sqrt(vh) + eps);
        }
      }
    },
  };
}

export { oneHot };

/**
 * Serialise to plain JSON. Weights are rounded to 6 significant figures,
 * which is invisible to the classifier and roughly halves the file.
 */
export function exportNetwork(net, meta = {}) {
  const r = (v) => Math.round(v * 1e6) / 1e6;
  return {
    format: 'basehunt-net',
    version: 1,
    inDim: net.inDim,
    trunk: net.trunk.map((l) => ({
      inDim: l.inDim, outDim: l.outDim,
      W: Array.from(l.W, r), b: Array.from(l.b, r),
    })),
    heads: net.heads.map((h) => ({
      name: h.name, out: h.out, weight: h.weight, inDim: h.inDim,
      fromInput: !!h.fromInput, inputOffset: h.inputOffset ?? 0,
      W: Array.from(h.W, r), b: Array.from(h.b, r),
    })),
    meta,
  };
}

export function importNetwork(json) {
  if (!json || json.format !== 'basehunt-net') throw new Error('not a BASEHUNT network');
  return {
    inDim: json.inDim,
    cfg: { inDim: json.inDim, trunk: json.trunk.map((l) => l.outDim), heads: json.heads },
    trunk: json.trunk.map((l) => ({
      W: Float64Array.from(l.W), b: Float64Array.from(l.b),
      inDim: l.inDim, outDim: l.outDim,
    })),
    heads: json.heads.map((h) => ({
      name: h.name, out: h.out, outDim: h.out, weight: h.weight, inDim: h.inDim,
      fromInput: !!h.fromInput, inputOffset: h.inputOffset ?? 0,
      W: Float64Array.from(h.W), b: Float64Array.from(h.b),
    })),
    meta: json.meta || {},
  };
}
