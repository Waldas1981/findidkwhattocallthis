/* ============================================================
   model-ui.js — the panel for BASEHUNT's own network.

   Everything shown here comes from the weights file's own metadata or
   from a live forward pass. Nothing is hardcoded, so the panel cannot
   drift away from what the model actually scored.
   ============================================================ */

import { loadModel, classifyImage, modelInfo } from '../lib/ai.js';
import { BIOMES } from '../lib/spectral.js';

const el = (id) => document.getElementById(id);
const pct = (v) => `${(v * 100).toFixed(1)}%`;

const HEAD_LABELS = { biome: 'Biome', dimension: 'Dimension', time: 'Time of day' };

/** Fill the metrics table straight from the shipped weights' metadata. */
function renderMetrics(net) {
  const table = el('mTable');
  const info = modelInfo(net);
  if (el('mParams')) el('mParams').textContent = String(info.params);
  if (el('mWhen') && info.trainedAt) {
    el('mWhen').textContent = `${info.trainedAt.slice(0, 10)} · epoch ${info.bestEpoch}`;
  }
  if (!table) return;

  const m = info.metrics;
  if (!m) {
    table.innerHTML = '<tr><td colspan="4" class="dim">This model file carries no metrics.</td></tr>';
    return;
  }

  table.innerHTML = '';
  for (const head of ['biome', 'dimension', 'time']) {
    const net_ = m.val[head];
    const near = m.baselineNearest[head];
    const maj = m.baselineMajority[head];
    const best = Math.max(near, maj);
    const cls = net_ > best + 0.005 ? 'win' : Math.abs(net_ - best) <= 0.005 ? 'tie' : 'lose';
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td>${HEAD_LABELS[head]}</td>` +
      `<td class="${cls}">${pct(net_)}</td>` +
      `<td class="lose">${pct(near)}</td>` +
      `<td class="lose">${pct(maj)}</td>`;
    table.appendChild(tr);
  }

  const note = el('mNote');
  if (note) {
    const g = m.gains || {};
    const parts = [];
    if (g.biome > 0.01) parts.push(`the biome head is <strong>${(g.biome * 100).toFixed(1)} points</strong> better than the best baseline`);
    if (g.dimension > 0.01) parts.push(`dimension by <strong>${(g.dimension * 100).toFixed(1)} points</strong>`);
    if (Math.abs(g.time) <= 0.02) parts.push('the time head <strong>ties</strong> its baseline, because once you know the sky colour the time is nearly determined — a network adds nothing there, and we do not pretend it does');
    note.innerHTML = parts.length ? `Honest read: ${parts.join('; ')}.` : '';
  }
}

/** Draw the per-cell grid so you can see where the network was confident. */
function renderCells(out, result) {
  const n = result.grid;
  const wrap = document.createElement('div');
  wrap.className = 'ai-cells';
  wrap.style.setProperty('--n', String(n));

  // Build a lookup by grid position.
  const map = new Map();
  for (const c of result.cells) map.set(`${c.gx},${c.gz}`, c);

  for (let gz = 0; gz < n; gz++) {
    for (let gx = 0; gx < n; gx++) {
      const cell = map.get(`${gx},${gz}`);
      const d = document.createElement('div');
      d.className = 'ai-cell';
      if (cell) {
        const bio = BIOMES[cell.biome];
        d.style.background = bio ? bio.hex : `rgb(${cell.mean.r},${cell.mean.g},${cell.mean.b})`;
        d.style.opacity = String(0.25 + 0.75 * Math.min(1, cell.prob));
        d.title = `${bio ? bio.label : '?'} ${(cell.prob * 100).toFixed(0)}%  ·  source rgb(${cell.mean.r},${cell.mean.g},${cell.mean.b})`;
      } else {
        d.style.background = 'rgba(255,255,255,.04)';
        d.title = 'no data (too dark or no ground)';
      }
      wrap.appendChild(d);
    }
  }
  out.appendChild(wrap);
}

function renderResult(result, net) {
  const out = el('aiOut');
  if (!out) return;
  out.innerHTML = '';

  if (!result.ok) {
    const w = document.createElement('div');
    w.className = 'scan-warn';
    w.textContent = `Could not classify this frame: ${result.reason}`;
    out.appendChild(w);
    return;
  }

  const head = document.createElement('div');
  head.className = 'ev-key';
  head.style.margin = '16px 0 8px';
  head.textContent = `Ground vote across ${result.cells.length} cells`;
  out.appendChild(head);

  // Distribution bars.
  const bars = document.createElement('div');
  bars.className = 'ai-bar';
  result.distribution.forEach((d, i) => {
    const row = document.createElement('div');
    row.className = 'ai-bar-row';
    row.innerHTML =
      `<span class="ai-bar-label">${d.label}</span>` +
      `<span class="ai-bar-track"><span class="ai-bar-fill${i ? ' second' : ''}" style="width:${(d.p * 100).toFixed(1)}%"></span></span>` +
      `<span class="ai-bar-pct">${(d.p * 100).toFixed(1)}%</span>`;
    bars.appendChild(row);
  });
  out.appendChild(bars);

  // Dimension + time.
  const facts = document.createElement('div');
  facts.className = 'evidence';
  facts.innerHTML =
    `<div class="ev-row"><span class="ev-key">Dimension</span><span class="ev-val"><code>${result.dimension.key} · ${(result.dimension.p * 100).toFixed(0)}%</code></span></div>` +
    `<div class="ev-row"><span class="ev-key">Time of day</span><span class="ev-val"><code>${result.time.key} · ${(result.time.p * 100).toFixed(0)}%</code></span></div>` +
    `<div class="ev-row"><span class="ev-key">Sky cast</span><span class="ev-val"><code>rgb(${Math.round(result.skyCast.r * 100)}, ${Math.round(result.skyCast.g * 100)}, ${Math.round(result.skyCast.b * 100)})</code></span></div>` +
    `<div class="ev-row"><span class="ev-key">Margin over 2nd</span><span class="ev-val"><code>${(result.top.margin * 100).toFixed(1)} pts</code></span></div>`;
  out.appendChild(facts);

  // The honest caveat, computed rather than hardcoded.
  const note = document.createElement('div');
  note.className = result.top.margin > 0.25 ? 'conf-note' : 'scan-warn';
  if (result.top.margin > 0.25) {
    note.textContent =
      `The ground is consistently ${result.top.label.toLowerCase()}. This is a biome hint, ` +
      'not a position — biome narrows the search but never fixes coordinates.';
  } else {
    note.textContent =
      `The vote is split between ${result.distribution[0].label} and ` +
      `${result.distribution[1].label}. This frame genuinely contains more than one biome, ` +
      'or the light is washing the colour out. Treat it as a coin-flip between them.';
  }
  out.appendChild(note);

  renderCells(out, result);
}

export function setupModelPanel() {
  const drop = el('aiDrop');
  const file = el('aiFile');
  if (!drop) return;

  let net = null;
  loadModel()
    .then((n) => { net = n; renderMetrics(n); })
    .catch((err) => {
      const t = el('mTable');
      if (t) t.innerHTML = `<tr><td colspan="4" class="dim">Could not load the model: ${err.message}</td></tr>`;
    });

  const run = async (f) => {
    if (!f || !file?.accept?.includes('image')) return;
    const out = el('aiOut');
    if (out) out.innerHTML = '<div class="scan-empty"><p>Running the network…</p></div>';
    try {
      const bmp = await createImageBitmap(f);
      // Downscale: 640px is plenty for a mean-colour vote and keeps the
      // forward pass fast on a laptop.
      const scale = Math.min(1, 640 / Math.max(bmp.width, bmp.height));
      const w = Math.round(bmp.width * scale);
      const h = Math.round(bmp.height * scale);
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      if (!net) net = await loadModel();
      const t0 = performance.now();
      const res = classifyImage(img, net, { grid: 10 });
      const ms = performance.now() - t0;
      renderResult(res, net);
      const timing = document.createElement('div');
      timing.className = 'dim';
      timing.style.cssText = 'font-family:var(--mono);font-size:9.5px;margin-top:10px';
      timing.textContent = `${w}×${h} · full forward pass in ${ms.toFixed(0)} ms on ${res.cells.length} cells`;
      el('aiOut').appendChild(timing);
    } catch (err) {
      if (out) out.innerHTML = `<div class="scan-warn">That file could not be read as an image (${err.message}).</div>`;
    }
  };

  file?.addEventListener('change', () => run(file.files?.[0]));

  // Drag and drop.
  ['dragenter', 'dragover'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    run(f);
  });
}
