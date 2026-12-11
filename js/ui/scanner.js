/* ============================================================
   scanner.js — UI controller for the image scanner.

   Browser-only. Loads an image file, draws it to a canvas, hands the
   pixels to pipeline.analyseImage, and renders the verdict.

   Nothing is uploaded: the file is read with FileReader, decoded by
   the browser, and analysed in this tab.
   ============================================================ */

import { analyseImage, reportToText, cropImage } from '../lib/pipeline.js';
import { loadModel } from '../lib/ai.js';
import { describeScene } from '../lib/describe.js';
import { setupAnnotate, resetForImage } from './annotate-ui.js';
import { FONT } from '../lib/ocr.js';

/** Maximum dimension we will analyse. Larger images are downscaled. */
const MAX_DIM = 1600;

const el = (id) => document.getElementById(id);

/* ---------- synthetic overlay, for the demo button ---------- */

/**
 * Draw text using the same 5×7 bitmap the OCR engine uses, so the demo
 * is a genuine end-to-end test rather than a mock.
 */
function drawBitmapText(ctx, text, x0, y0, px, colour) {
  ctx.fillStyle = colour;
  let x = x0;
  const cw = 5 * px + px;
  for (const ch of text) {
    const rows = FONT[ch] || FONT[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (rows[gy][gx] === '1') ctx.fillRect(x + gx * px, y0 + gy * px, px, px);
      }
    }
    x += cw;
  }
  return x;
}

/**
 * Build a demo screenshot: sky, terrain, and a synthetic F3 block.
 * Returns the canvas and its pixels so callers never have to round-trip
 * through drawImage(canvas) — some environments reject that.
 */
function makeDemoImage() {
  const W = 1280, H = 720;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });

  const sky = ctx.createLinearGradient(0, 0, 0, H * 0.56);
  sky.addColorStop(0, '#4a7fc4');
  sky.addColorStop(1, '#a8d4f0');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H * 0.56);

  // distant hills
  ctx.fillStyle = '#4e6b3a';
  ctx.beginPath();
  ctx.moveTo(0, H * 0.56);
  for (let x = 0; x <= W; x += 40) {
    ctx.lineTo(x, H * 0.56 - 22 * Math.sin(x / 190) - 12 * Math.sin(x / 61));
  }
  ctx.lineTo(W, H * 0.56);
  ctx.closePath();
  ctx.fill();

  // ground with block-scale banding
  ctx.fillStyle = '#3e5c2a';
  ctx.fillRect(0, H * 0.56, W, H * 0.44);
  for (let y = H * 0.56, i = 0; y < H; y += 24, i++) {
    ctx.fillStyle = i % 2 ? '#456331' : '#39541f';
    ctx.fillRect(0, y, W, 23);
  }

  // F3-style panel top-left
  const lines = [
    'XYZ: 123.456 / 64.0 / -789.012',
    'Block: 123 64 -789',
    'Chunk: 7 -50',
    'Facing: north (0.0 / 0.0)',
    'Biome: minecraft:plains',
  ];
  // Size the panel to the text, exactly as the real F3 overlay does.
  // A fixed-width panel clips long coordinate lines and the last digits
  // are lost — which is the single most common OCR failure in practice.
  // Line pitch must exceed the glyph height (7 rows x PX) or the
  // descenders of one line touch the caps of the next and every line
  // merges into a single tall blob.
  const PX = 4, GLYPH_H = 7 * PX, LINE = GLYPH_H + 8, PAD = 12;
  const longest = Math.max(...lines.map((l) => l.length));
  const panelW = longest * (5 * PX + PX) + PAD * 2;
  const panelH = lines.length * LINE + PAD;
  ctx.fillStyle = '#101010';
  ctx.fillRect(6, 6, panelW, panelH);

  let y = 6 + PAD - 4;
  for (const line of lines) {
    drawBitmapText(ctx, line, 6 + PAD, y, PX, '#f2f2f2');
    y += LINE;
  }
  const data = ctx.getImageData(0, 0, W, H);
  return { canvas: c, data };
}

/* ---------- rendering ---------- */

function fmt(n, digits = 3) {
  if (n == null || Number.isNaN(n)) return '?';
  const r = Math.round(n * 10 ** digits) / 10 ** digits;
  return String(r);
}

function confidenceNote(c, report) {
  if (c >= 0.9) return 'Exact position read from the frame. Re-check the last digit against the source image.';
  if (c >= 0.5) return 'Chunk known, exact block unknown.';
  if (c > 0) return 'Text was detected but it did not parse as a position.';
  // Nothing exact — say what the scene DID give us rather than just "zero".
  if (report && report.celestialFix) return 'No exact position, but the sky gave a real heading. See below.';
  if (report && report.terrain && report.terrain.horizon && report.terrain.horizon.ok) {
    return 'No exact position. The scene structure was read — see the signals below.';
  }
  return 'Nothing certain in this frame — and nothing invented.';
}

function renderVerdict(report, mount) {
  mount.innerHTML = '';

  const kind = report.verdict ? report.verdict.kind : 'estimated';
  const cls = kind === 'exact' ? 'verdict-exact' : kind === 'partial' ? 'verdict-partial' : 'verdict-none';
  const card = document.createElement('div');
  card.className = `verdict ${cls}`;

  /* ---- head ---- */
  const head = document.createElement('div');
  head.className = 'verdict-head';
  const kindLabel = { exact: 'EXACT READ', partial: 'PARTIAL READ', estimated: 'NO POSITION' }[kind] || 'RESULT';
  const dotColour = { exact: 'var(--lime)', partial: 'var(--amber)', estimated: 'var(--red)' }[kind] || 'var(--dim)';
  head.innerHTML = `<span class="verdict-kind"><i class="dot" style="background:${dotColour};box-shadow:0 0 8px ${dotColour}"></i>${kindLabel}</span>
    <span>${report.timings && report.timings.total != null ? report.timings.total + ' MS' : ''}</span>`;
  card.appendChild(head);

  /* ---- body ---- */
  const body = document.createElement('div');
  body.className = 'verdict-body';

  const coord = document.createElement('div');
  if (report.exact) {
    coord.className = 'coord-line';
    const y = report.exact.y == null ? '?' : fmt(report.exact.y);
    coord.innerHTML = `<span class="lbl">World position (X / Y / Z)</span>` +
      `${fmt(report.exact.x)}<span class="sep"> / </span>${y}<span class="sep"> / </span>${fmt(report.exact.z)}`;
  } else {
    coord.className = 'coord-line missing';
    coord.textContent = 'No position recoverable from this image';
  }
  body.appendChild(coord);

  if (report.verdict && report.verdict.detail) {
    const sub = document.createElement('p');
    sub.className = 'verdict-sub';
    sub.textContent = report.verdict.detail;
    body.appendChild(sub);
  }

  /* ---- confidence ---- */
  const pct = Math.round((report.confidence || 0) * 1000) / 10;
  const meter = document.createElement('div');
  meter.className = 'conf-meter';
  const fillCls = pct < 50 ? 'low' : pct < 85 ? 'mid' : '';
  meter.innerHTML = `
    <div class="conf-top"><span>Confidence</span><b>${pct.toFixed(1)}%</b></div>
    <div class="conf-track"><div class="conf-fill ${fillCls}"></div></div>
    <div class="conf-note">${confidenceNote(report.confidence || 0, report)}</div>`;
  body.appendChild(meter);
  card.appendChild(body);

  /* ---- evidence table ---- */
  const ev = document.createElement('div');
  ev.style.padding = '0 16px 16px';
  const rows = [];

  const p = report.coordinates || {};
  if (p.biome) rows.push(['Biome', `<code>${p.biome}</code>`]);
  if (p.facing) rows.push(['Facing', `${p.facing}${p.yaw != null ? ` <code>${p.yaw}°</code>` : ''}`]);
  if (p.dimension) rows.push(['Dimension', `<code>${p.dimension}</code>`]);
  if (p.seed) rows.push(['Seed on screen', `<code>${p.seed}</code>`]);
  if (p.chunk) rows.push(['Chunk', `<code>${p.chunk.x}, ${p.chunk.z}</code>`]);
  if (p.coordsSource) rows.push(['Read from', p.coordsSource]);
  if (report.ocr) {
    rows.push(['OCR region', `<code>${report.ocr.region}</code><span class="tag-mini ${report.ocr.meanConfidence > 0.5 ? 'ok' : 'warn'}">${Math.round(report.ocr.meanConfidence * 100)}% glyph match</span>`]);
  }

  if (rows.length) {
    const table = document.createElement('div');
    table.className = 'evidence';
    for (const [k, v] of rows) {
      const r = document.createElement('div');
      r.className = 'ev-row';
      r.innerHTML = `<span class="ev-key">${k}</span><span class="ev-val">${v}</span>`;
      table.appendChild(r);
    }
    ev.appendChild(table);
  } else {
    ev.remove();
  }
  if (ev.parentNode || ev.style.padding) card.appendChild(ev);

  /* ---- geometry ---- */
  if (report.geometry) {
    const g = report.geometry;
    const row = document.createElement('div');
    row.style.cssText = 'padding:0 16px 16px';
    const box = document.createElement('div');
    box.className = 'evidence';
    const inner = document.createElement('div');
    inner.className = 'ev-row';
    if (g.ok) {
      inner.innerHTML = `<span class="ev-key">Geometry</span><span class="ev-val">
        Vertical FOV <code>${g.fovV.toFixed(1)}°</code>
        <span class="tag-mini ok">R² ${g.r2.toFixed(2)}</span><br>
        Horizon row <code>${g.horizonY.toFixed(0)}</code> · pitch <code>${g.pitchDeg.toFixed(1)}°</code>
        <span class="tag-mini">${g.peaks} boundaries</span></span>`;
    } else {
      inner.innerHTML = `<span class="ev-key">Geometry</span><span class="ev-val">
        <span class="tag-mini warn">UNAVAILABLE</span> ${g.reason}</span>`;
    }
    box.appendChild(inner);
    row.appendChild(box);
    card.appendChild(row);
  }

  /* ---- warnings ---- */
  if (report.warnings && report.warnings.length) {
    const w = document.createElement('div');
    w.style.cssText = 'padding:0 16px 16px;display:flex;flex-direction:column;gap:8px';
    for (const warn of report.warnings) {
      const d = document.createElement('div');
      d.className = 'scan-warn';
      d.textContent = warn;
      w.appendChild(d);
    }
    card.appendChild(w);
  }

  /* ---- seed map ---- */
  if (report.seed && report.seed.available && report.seed.grid) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:0 16px 16px';
    const grid = report.seed.grid;
    const n = grid.length;
    const cell = 13, gap = 2;
    const side = n * cell + (n - 1) * gap;
    const map = document.createElement('div');
    map.className = 'seed-map';
    map.style.gridTemplateColumns = `repeat(${n}, ${cell}px)`;
    const centre = report.seed.centre || { x: 0, z: 0 };
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const d = document.createElement('div');
        d.className = 'seed-cell' + (grid[z][x] ? ' on' : '');
        if (centre && z === Math.floor(n / 2) && x === Math.floor(n / 2)) d.className += ' centre';
        d.title = `chunk ${centre.x - Math.floor(n / 2) + x}, ${centre.z - Math.floor(n / 2) + z}`;
        map.appendChild(d);
      }
    }
    const label = document.createElement('div');
    label.className = 'ev-key';
    label.textContent = 'Slime lattice';
    label.style.marginBottom = '8px';
    wrap.appendChild(label);
    wrap.appendChild(map);
    const note = document.createElement('div');
    note.className = 'conf-note';
    const count = grid.flat().reduce((a, b) => a + b, 0);
    note.textContent = `${count} slime chunks in this ${n}×${n} window · cyan outline marks the analysed chunk · seed ${report.seed.seed}`;
    wrap.appendChild(note);
    card.appendChild(wrap);
  }

  /* ---- the trained network's read of the ground ---- */
  if (report.ai) {
    const ai = report.ai;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:0 16px 16px';
    const head = document.createElement('div');
    head.className = 'ev-key';
    head.style.marginBottom = '8px';
    head.textContent = 'Biome network';
    wrap.appendChild(head);

    if (!ai.ok) {
      const w = document.createElement('div');
      w.className = 'scan-warn';
      w.textContent = ai.reason;
      wrap.appendChild(w);
    } else {
      const bars = document.createElement('div');
      bars.className = 'ai-bar';
      ai.distribution.slice(0, 3).forEach((d, i) => {
        const row = document.createElement('div');
        row.className = 'ai-bar-row';
        row.innerHTML =
          `<span class="ai-bar-label">${d.label}</span>` +
          `<span class="ai-bar-track"><span class="ai-bar-fill${i ? ' second' : ''}" style="width:${(d.p * 100).toFixed(1)}%"></span></span>` +
          `<span class="ai-bar-pct">${(d.p * 100).toFixed(1)}%</span>`;
        bars.appendChild(row);
      });
      wrap.appendChild(bars);

      const facts = document.createElement('div');
      facts.className = 'evidence';
      facts.innerHTML =
        `<div class="ev-row"><span class="ev-key">Dimension</span><span class="ev-val"><code>${ai.dimension.key} · ${(ai.dimension.p * 100).toFixed(0)}%</code></span></div>` +
        `<div class="ev-row"><span class="ev-key">Time of day</span><span class="ev-val"><code>${ai.time.key} · ${(ai.time.p * 100).toFixed(0)}%</code></span></div>` +
        `<div class="ev-row"><span class="ev-key">Cells analysed</span><span class="ev-val"><code>${ai.cells.length}</code></span></div>`;
      wrap.appendChild(facts);

      const note = document.createElement('div');
      note.className = ai.top.margin > 0.25 ? 'conf-note' : 'scan-warn';
      note.textContent = ai.top.margin > 0.25
        ? `The ground reads consistently ${ai.top.label.toLowerCase()}. That narrows where you are — it is never a position.`
        : `The vote is split between ${ai.distribution[0].label} and ${ai.distribution[1].label}. This frame contains more than one biome, or the light is washing the colour out.`;
      wrap.appendChild(note);
    }
    card.appendChild(wrap);
  }

  /* ---- celestial heading: the overlay-free path ---- */
  if (report.celestialFix) {
    const cf = report.celestialFix;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:0 16px 16px';
    const head = document.createElement('div');
    head.className = 'ev-key';
    head.style.marginBottom = '8px';
    head.textContent = 'Heading from the sky';
    wrap.appendChild(head);

    const card2 = document.createElement('div');
    card2.className = 'conf-note';
    const amb = cf.ambiguous;
    const main = amb
      ? `Two headings fit this sun position: <code>${cf.candidates[0]}°</code> or <code>${cf.candidates[1]}°</code>.`
      : `Camera heading <code>${cf.bearing.toFixed(1)}°</code>.`;
    card2.innerHTML = main + ` The sun sits at <code>${cf.elevation.toFixed(1)}°</code> above the horizon, ` +
      `which places the world in <code>${cf.time ? cf.time.phase : 'an unknown part of'}</code> the day.`;
    wrap.appendChild(card2);

    if (amb) {
      const why = document.createElement('div');
      why.className = 'scan-warn';
      why.textContent = 'Why two? A rising and a setting sun pass through the same elevation twice a day. '
        + 'Give the solver the time of day — or tick "rising" — and it collapses to one heading.';
      wrap.appendChild(why);
    }
    card.appendChild(wrap);
  }

  /* ---- inference stages: what was mined from the image ---- */
  if (report.inference && report.inference.length) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:0 16px 16px';
    const head = document.createElement('div');
    head.className = 'ev-key';
    head.style.marginBottom = '8px';
    head.textContent = 'What the scene gave up';
    wrap.appendChild(head);
    const list = document.createElement('div');
    list.className = 'stages';
    for (const st of report.inference) {
      const row = document.createElement('div');
      row.className = `stage ${st.ok ? 'done' : 'skip'}`;
      row.innerHTML = `<span class="stage-ico">${st.ok ? '✓' : '–'}</span><span><span class="stage-name">${st.label}</span> — <span class="stage-detail">${st.detail}</span></span>`;
      list.appendChild(row);
    }
    wrap.appendChild(list);
    card.appendChild(wrap);
  }

  /* ---- stages ---- */
  if (report.stages && report.stages.length) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:0 16px 16px';
    const list = document.createElement('div');
    list.className = 'stages';
    for (const s of report.stages) {
      const cls = s.status === 'available' || s.status === 'done' ? 'done' : s.status === 'estimated' ? 'est' : 'skip';
      const ico = cls === 'done' ? '✓' : cls === 'est' ? '≈' : '–';
      const row = document.createElement('div');
      row.className = `stage ${cls}`;
      row.innerHTML = `<span class="stage-ico">${ico}</span><span><span class="stage-name">${s.name}</span> — <span class="stage-detail">${s.detail}</span></span>`;
      list.appendChild(row);
    }
    wrap.appendChild(list);
    card.appendChild(wrap);
  }

  /* ---- actions ---- */
  const actions = document.createElement('div');
  actions.style.cssText = 'padding:0 16px 16px;display:flex;gap:8px;flex-wrap:wrap';
  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn btn-sm';
  copyBtn.textContent = 'Copy report';
  copyBtn.addEventListener('click', async () => {
    const txt = reportToText(report);
    try {
      await navigator.clipboard.writeText(txt);
      copyBtn.textContent = 'Copied ✓';
    } catch {
      copyBtn.textContent = 'Copy failed';
    }
    setTimeout(() => { copyBtn.textContent = 'Copy report'; }, 1600);
  });
  actions.appendChild(copyBtn);

  if (report.exact && report.exact.y != null) {
    const tp = document.createElement('button');
    tp.className = 'btn btn-sm';
    tp.textContent = 'Copy /tp command';
    tp.addEventListener('click', async () => {
      const cmd = `/tp @s ${fmt(report.exact.x)} ${fmt(report.exact.y)} ${fmt(report.exact.z)}`;
      try {
        await navigator.clipboard.writeText(cmd);
        tp.textContent = 'Copied ✓';
      } catch { tp.textContent = 'Copy failed'; }
      setTimeout(() => { tp.textContent = 'Copy /tp command'; }, 1600);
    });
    actions.appendChild(tp);
  }
  card.appendChild(actions);

  mount.appendChild(card);

  // animate the meter after insertion
  requestAnimationFrame(() => {
    const fill = mount.querySelector('.conf-fill');
    if (fill) fill.style.width = `${Math.max(pct, 0)}%`;
  });
}

/* ---------- state ---------- */

const state = {
  image: null,        // HTMLImageElement
  imageData: null,    // ImageData of the drawn canvas
  lastReport: null,
  busy: false,
};

/* ---------- load an image onto the canvas ---------- */

function drawToCanvas(img) {
  const canvas = el('scanCanvas');
  if (!canvas) return null;
  let w = img.width || img.naturalWidth;
  let h = img.height || img.naturalHeight;
  const scale = Math.min(1, MAX_DIM / Math.max(w, h));
  w = Math.round(w * scale);
  h = Math.round(h * scale);
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

/**
 * The trained network. Loaded once, reused for every scan. If it fails to
 * load the scan still runs — it just loses the AI stage rather than the
 * whole analysis.
 */
let netPromise = null;
function getNet() {
  if (!netPromise) netPromise = loadModel().catch(() => null);
  return netPromise;
}

function showPreview(imgData, label) {
  const prev = el('scanPreview');
  const meta = el('scanMeta');
  if (prev) prev.hidden = false;
  const anno = el('annoPanel');
  if (anno) anno.hidden = false;
  // Size the drawing overlay to the image so pixel marks stay exact.
  resetForImage(imgData, imgData.width, imgData.height);
  if (meta) {
    const mp = (imgData.width * imgData.height) / 1e6;
    meta.innerHTML = `<span><b>${imgData.width}×${imgData.height}</b> px</span>
      <span><b>${mp.toFixed(2)}</b> MP</span>
      <span>${label}</span>`;
  }
}

/* ---------- run the analysis ---------- */

function runAnalysis() {
  if (state.busy || !state.imageData) return;

  // Always re-read the visible canvas rather than trusting the cached
  // copy: the user may have edited, re-dropped, or zoomed, and a stale
  // buffer would silently analyse the wrong pixels.
  const canvasEl = el('scanCanvas');
  if (canvasEl && canvasEl.width && canvasEl.height) {
    try {
      const ctx = canvasEl.getContext('2d', { willReadFrequently: true });
      const fresh = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      if (fresh && fresh.data) state.imageData = fresh;
    } catch {
      /* keep the cached copy if the canvas is not readable */
    }
  }
  const btn = el('scanRun');
  const out = el('scanOut');
  const seed = (el('scanSeed') && el('scanSeed').value.trim()) || null;

  state.busy = true;
  if (btn) { btn.disabled = true; btn.textContent = 'Analysing…'; }
  if (out) {
    out.innerHTML = `<div class="scan-empty"><div class="scan-empty-glyph">◌</div><p>Reading the scene — sky, horizon, lattice, terrain, text…</p></div>`;
  }

  // Yield a frame so the "Analysing…" state paints before we block.
  getNet().then((net) => setTimeout(() => {
    let report;
    try {
      report = analyseImage(state.imageData, { seed, net });
    } catch (err) {
      if (out) {
        out.innerHTML = '';
        const d = document.createElement('div');
        d.className = 'scan-warn';
        d.textContent = `Analysis failed: ${err.message}`;
        out.appendChild(d);
      }
      state.busy = false;
      if (btn) { btn.disabled = false; btn.innerHTML = 'Analyse image <svg class="ico-reticle" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="4.2"/><path d="M8 0.6v3.2M8 12.2v3.2M0.6 8h3.2M12.2 8h3.2"/></svg>'; }
      return;
    }
    state.lastReport = report;
    if (out) renderVerdict(report, out);
    renderResearch(state.imageData, net);
    state.busy = false;
    if (btn) { btn.disabled = false; btn.innerHTML = 'Analyse image <svg class="ico-reticle" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="4.2"/><path d="M8 0.6v3.2M8 12.2v3.2M0.6 8h3.2M12.2 8h3.2"/></svg>'; }
  }, 30));
}

/* ---------- scene research panel ---------- */

const LEVEL_STYLE = {
  exact: { color: 'var(--lime)', label: 'EXACT' },
  measured: { color: 'var(--cyan)', label: 'MEASURED' },
  inferred: { color: 'var(--amber)', label: 'INFERRED' },
  prior: { color: 'var(--dim)', label: 'PRIOR' },
};

function renderResearch(img, net) {
  const panel = el('researchPanel');
  const out = el('researchOut');
  if (!panel || !out || !img) return;

  const scene = describeScene(img, { net });
  panel.hidden = false;
  out.innerHTML = '';

  // Headline: the strongest thing we actually know. Never "idk".
  const head = document.createElement('div');
  head.className = 'research-head';
  const st = scene.strongest;
  if (st) {
    const s = LEVEL_STYLE[st.level] || LEVEL_STYLE.prior;
    head.innerHTML = `<span class="research-badge" style="color:${s.color};border-color:${s.color}">${s.label}</span>
      <span class="research-strongest">${st.label}: <strong>${st.value}</strong></span>`;
  } else {
    head.innerHTML = '<span class="research-strongest">Nothing could be read from this frame.</span>';
  }
  out.appendChild(head);

  // Grouped findings, exact first.
  const grid = document.createElement('div');
  grid.className = 'research-grid';
  for (const f of scene.findings) {
    const s = LEVEL_STYLE[f.level] || LEVEL_STYLE.prior;
    const card = document.createElement('div');
    card.className = 'research-card';
    card.innerHTML =
      `<div class="research-card-top">
         <span class="research-badge" style="color:${s.color};border-color:${s.color}">${s.label}</span>
         <span class="research-label">${f.label}</span>
       </div>
       <div class="research-value" style="color:${s.color}">${f.value}</div>
       <div class="research-detail">${f.detail}</div>`;
    grid.appendChild(card);
  }
  out.appendChild(grid);

  // Next steps: what would make this better.
  if (scene.nextSteps.length) {
    const steps = document.createElement('div');
    steps.className = 'research-steps';
    steps.innerHTML = '<div class="ev-key" style="margin-bottom:8px">To close the gap</div>' +
      scene.nextSteps.map((t) => `<div class="research-step">${t}</div>`).join('');
    out.appendChild(steps);
  }
}

/* ---------- wire up ---------- */

export function setupScanner() {
  const drop = el('scanDrop');
  const file = el('scanFile');
  const runBtn = el('scanRun');
  const demoBtn = el('scanDemo');
  const seedInput = el('scanSeed');
  if (!drop || !file) return;

  const loadFile = (f) => {
    if (!f || !/^image\//.test(f.type)) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        state.image = img;
        state.imageData = drawToCanvas(img);
        if (!state.imageData) return;
        showPreview(state.imageData, f.name);
        if (runBtn) runBtn.disabled = false;
        // auto-run: the whole point is one drop and a result
        runAnalysis();
      };
      img.onerror = () => {
        const out = el('scanOut');
        if (out) out.innerHTML = '<div class="scan-warn">That file could not be decoded as an image.</div>';
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(f);
  };

  setupAnnotate();

  drop.addEventListener('click', () => file.click());
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); file.click(); }
  });
  file.addEventListener('change', () => {
    if (file.files && file.files[0]) loadFile(file.files[0]);
  });

  ['dragenter', 'dragover'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  if (runBtn) runBtn.addEventListener('click', runAnalysis);
  if (seedInput) {
    seedInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && state.lastReport) runAnalysis();
    });
    seedInput.addEventListener('change', () => {
      if (state.lastReport) runAnalysis();
    });
  }

  if (demoBtn) {
    demoBtn.addEventListener('click', () => {
      const { canvas: demoCanvas, data } = makeDemoImage();
      state.imageData = data;

      // Draw the demo into the visible canvas by copying pixels, which
      // works everywhere (drawImage between canvases does not).
      const canvas = el('scanCanvas');
      if (canvas) {
        canvas.width = demoCanvas.width;
        canvas.height = demoCanvas.height;
        canvas.getContext('2d').putImageData(data, 0, 0);
      }
      showPreview(data, 'synthetic F3 overlay');
      if (seedInput && !seedInput.value) seedInput.value = '-4172144997902289642';
      if (runBtn) runBtn.disabled = false;
      runAnalysis();
    });
  }
}
