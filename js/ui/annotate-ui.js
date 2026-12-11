/* ============================================================
   annotate-ui.js — draw on the screenshot, get the maths.

   The canvas is an overlay drawn on top of the preview. Marks are kept
   in image-pixel coordinates so zooming and scrolling cannot corrupt
   them. All the actual geometry is in lib/annotate.js; this file only
   captures clicks and paints the read-out.
   ============================================================ */

import { analyseDrawing, TOOLS, focalFromHorizontalFov } from '../lib/annotate.js';

const el = (id) => document.getElementById(id);

const state = {
  marks: [],          // {tool, x, y, x_world, z_world, name}
  tool: 'landmark',
  pending: null,      // first click of a two-point tool
  width: 0,
  height: 0,
  focal: 733,
  camYaw: 0,
  showGrid: false,
};

const COLORS = {
  landmark: '#5effaa',
  horizon: '#56e7ff',
  sun: '#ffc46b',
  measure: '#9b8cff',
};

function ctxOf() {
  const cv = el('annoCanvas');
  return cv ? cv.getContext('2d') : null;
}

/** Repaint the overlay from the mark list. Cheap: a few dozen marks. */
export function repaint() {
  const cv = el('annoCanvas');
  const ctx = ctxOf();
  if (!cv || !ctx) return;

  ctx.clearRect(0, 0, cv.width, cv.height);

  // Horizon reference: the principal point, so you can see what "level"
  // means for this frame.
  ctx.strokeStyle = 'rgba(86,231,255,.22)';
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(0, cv.height / 2);
  ctx.lineTo(cv.width, cv.height / 2);
  ctx.stroke();
  ctx.setLineDash([]);

  // Thirds, as a composition guide.
  if (state.showGrid) {
    ctx.strokeStyle = 'rgba(255,255,255,.10)';
    for (let i = 1; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo((cv.width * i) / 3, 0);
      ctx.lineTo((cv.width * i) / 3, cv.height);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, (cv.height * i) / 3);
      ctx.lineTo(cv.width, (cv.height * i) / 3);
      ctx.stroke();
    }
  }

  // Saved horizon line.
  const horizons = state.marks.filter((m) => m.tool === 'horizon');
  for (let i = 0; i + 1 < horizons.length; i += 2) {
    const a = horizons[i], b = horizons[i + 1];
    ctx.strokeStyle = COLORS.horizon;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    const yMid = (a.y + b.y) / 2;
    ctx.fillStyle = COLORS.horizon;
    ctx.font = '11px monospace';
    ctx.fillText(`horizon row ${yMid.toFixed(0)}`, Math.min(a.x, b.x) + 6, yMid - 7);
  }

  // Marks.
  for (const m of state.marks) {
    if (m.tool === 'horizon') {
      drawDot(ctx, m.x, m.y, COLORS.horizon, 4);
      continue;
    }
    if (m.tool === 'sun') {
      ctx.strokeStyle = COLORS.sun;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(m.x, m.y, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(m.x - 20, m.y); ctx.lineTo(m.x - 8, m.y);
      ctx.moveTo(m.x + 8, m.y); ctx.lineTo(m.x + 20, m.y);
      ctx.moveTo(m.x, m.y - 20); ctx.lineTo(m.x, m.y - 8);
      ctx.moveTo(m.x, m.y + 8); ctx.lineTo(m.x, m.y + 20);
      ctx.stroke();
      continue;
    }
    drawDot(ctx, m.x, m.y, COLORS[m.tool] || '#fff', 5);
    if (m.name) {
      ctx.fillStyle = COLORS[m.tool] || '#fff';
      ctx.font = '11px monospace';
      ctx.fillText(m.name, m.x + 9, m.y - 6);
    }
    // Draw the bearing ray from the principal point: this is the actual
    // geometric quantity the solver uses, so showing it makes the maths
    // visible rather than magic.
    ctx.strokeStyle = (COLORS[m.tool] || '#fff') + '55';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cv.width / 2, cv.height / 2);
    ctx.lineTo(m.x, m.y);
    ctx.stroke();
  }

  // In-progress rubber band.
  if (state.pending) {
    const p = state.pending;
    ctx.strokeStyle = COLORS[state.tool] + '99';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p._cx ?? p.x, p._cy ?? p.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

function drawDot(ctx, x, y, color, r) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,.65)';
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** Convert a mouse event to image-pixel coordinates. */
function toImage(e) {
  const cv = el('annoCanvas');
  if (!cv) return null;
  const rect = cv.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    x: ((e.clientX - rect.left) / rect.width) * cv.width,
    y: ((e.clientY - rect.top) / rect.height) * cv.height,
  };
}

function currentParams() {
  const cv = el('annoCanvas');
  return {
    width: cv ? cv.width : state.width,
    height: cv ? cv.height : state.height,
    focal: state.focal,
    camYaw: state.camYaw,
  };
}

function renderReadout() {
  const out = el('annoOut');
  if (!out) return;

  const drawing = {
    landmarks: state.marks.filter((m) => m.tool === 'landmark'),
    horizon: state.marks.filter((m) => m.tool === 'horizon').length >= 2
      ? state.marks.filter((m) => m.tool === 'horizon')
      : null,
    sun: state.marks.find((m) => m.tool === 'sun') || null,
  };

  const p = currentParams();
  const hasAnything = drawing.landmarks.length || drawing.horizon || drawing.sun;
  if (!hasAnything) {
    out.innerHTML = `<div class="empty-state">
      <div class="scan-empty-glyph">◬</div>
      <p>Draw on the image.</p>
      <p class="dim">Pick a landmark, the horizon, or the sun. Each mark gives the solver
         something real — an angle, a pitch, a heading — and the numbers appear here.</p>
    </div>`;
    return;
  }

  const res = analyseDrawing(drawing, p);
  out.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'ev-key';
  head.style.marginBottom = '10px';
  head.textContent = 'Read from your drawing';
  out.appendChild(head);

  const table = document.createElement('div');
  table.className = 'evidence';
  for (const f of res.findings) {
    const row = document.createElement('div');
    row.className = 'ev-row';
    row.innerHTML = `<span class="ev-key">${f.label}</span>
      <span class="ev-val"><code style="color:${f.usable ? 'var(--lime)' : 'var(--dim)'}">${f.value}</code></span>`;
    table.appendChild(row);
    if (f.detail) {
      const d = document.createElement('div');
      d.className = 'dim';
      d.style.cssText = 'font-family:var(--mono);font-size:10px;padding:0 0 10px 0;line-height:1.5';
      d.textContent = f.detail;
      table.appendChild(d);
    }
  }
  out.appendChild(table);

  // Landmark table with editable world coordinates.
  const marks = state.marks.filter((m) => m.tool === 'landmark');
  if (marks.length) {
    const wrap = document.createElement('div');
    wrap.style.marginTop = '14px';
    const label = document.createElement('div');
    label.className = 'ev-key';
    label.style.marginBottom = '8px';
    label.textContent = 'Landmark world positions';
    wrap.appendChild(label);

    marks.forEach((m, i) => {
      const row = document.createElement('div');
      row.className = 'lm-row';
      row.style.gridTemplateColumns = 'minmax(0,1.2fr) minmax(0,1fr) minmax(0,1fr) 28px';
      row.innerHTML =
        `<input class="lm-name" type="text" value="${m.name || `#${i + 1}`}" aria-label="name">` +
        `<input class="lm-x" type="number" step="any" placeholder="X" value="${m.x_world ?? ''}" aria-label="X">` +
        `<input class="lm-z" type="number" step="any" placeholder="Z" value="${m.z_world ?? ''}" aria-label="Z">` +
        `<button class="lm-del" type="button" aria-label="Remove">×</button>`;
      row.querySelector('.lm-name').addEventListener('input', (e) => { m.name = e.target.value; repaint(); });
      row.querySelector('.lm-x').addEventListener('input', (e) => {
        m.x_world = e.target.value === '' ? undefined : parseFloat(e.target.value);
        renderReadout();
      });
      row.querySelector('.lm-z').addEventListener('input', (e) => {
        m.z_world = e.target.value === '' ? undefined : parseFloat(e.target.value);
        renderReadout();
      });
      row.querySelector('.lm-del').addEventListener('click', () => {
        state.marks = state.marks.filter((x) => x !== m);
        repaint();
        renderReadout();
      });
      wrap.appendChild(row);
    });
    wrap.appendChild(Object.assign(document.createElement('p'), {
      className: 'dim',
      style: 'font-family:var(--mono);font-size:10px;margin-top:8px;line-height:1.5',
      textContent: 'Type the real world X/Z of each landmark you marked. The solver turns '
        + 'those positions plus the pixel offsets into your own X/Z.',
    }));
    out.appendChild(wrap);
  }

  // Practical warning when the landmarks bunch up in frame.
  if (res.fix && res.fix.ok === false) {
    const w = document.createElement('div');
    w.className = 'scan-warn';
    w.style.marginTop = '12px';
    w.textContent = res.fix.reason;
    out.appendChild(w);
  }

  const meta = document.createElement('div');
  meta.className = 'dim';
  meta.style.cssText = 'font-family:var(--mono);font-size:9.5px;margin-top:12px;line-height:1.6';
  meta.textContent =
    `focal ${res.focal.toFixed(0)} px · horizontal FOV ${res.fovH.toFixed(1)}° · ` +
    `vertical FOV ${res.fovV.toFixed(1)}° · camera yaw ${p.camYaw.toFixed(0)}°`;
  out.appendChild(meta);
}

function setTool(key) {
  state.tool = key;
  state.pending = null;
  document.querySelectorAll('#annoTools .tool-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === key);
  });
  const hint = el('annoHint');
  const t = TOOLS.find((x) => x.key === key);
  if (hint && t) hint.textContent = t.hint;
  const cv = el('annoCanvas');
  if (cv) cv.style.cursor = 'crosshair';
  repaint();
}

export function setupAnnotate() {
  const cv = el('annoCanvas');
  const tools = el('annoTools');
  if (!cv || !tools) return;

  // Tool buttons.
  tools.innerHTML = '';
  for (const t of TOOLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tool-btn' + (t.key === state.tool ? ' active' : '');
    b.dataset.tool = t.key;
    b.textContent = t.label;
    b.title = t.hint;
    b.addEventListener('click', () => setTool(t.key));
    tools.appendChild(b);
  }
  setTool('landmark');

  // Inputs.
  for (const id of ['annoFocal', 'annoYaw']) {
    const node = el(id);
    if (!node) continue;
    node.addEventListener('input', () => {
      if (id === 'annoFocal') state.focal = Math.max(20, parseFloat(node.value) || 733);
      else state.camYaw = parseFloat(node.value) || 0;
      renderReadout();
    });
  }

  const fovSel = el('annoFov');
  if (fovSel) {
    fovSel.addEventListener('change', () => {
      const fovH = parseFloat(fovSel.value);
      const width = cv.width || 1600;
      state.focal = focalFromHorizontalFov(fovH, width);
      const f = el('annoFocal');
      if (f) f.value = state.focal.toFixed(0);
      renderReadout();
    });
  }

  const clearBtn = el('annoClear');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      state.marks = [];
      state.pending = null;
      repaint();
      renderReadout();
    });
  }

  const undoBtn = el('annoUndo');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => {
      state.marks.pop();
      repaint();
      renderReadout();
    });
  }

  // Clicking the overlay.
  cv.addEventListener('click', (e) => {
    const pt = toImage(e);
    if (!pt) return;

    if (state.tool === 'measure') {
      if (!state.pending) {
        state.pending = { ...pt, tool: 'measure' };
        renderReadout();
      } else {
        state.pending = null;
        renderReadout();
      }
      return;
    }

    if (state.tool === 'horizon' || state.tool === 'sun') {
      // Two-point tools: horizon needs a pair, the sun needs one.
      const existing = state.marks.filter((m) => m.tool === state.tool);
      if (state.tool === 'sun') {
        state.marks = state.marks.filter((m) => m.tool !== 'sun');
        state.marks.push({ tool: 'sun', ...pt });
      } else {
        if (existing.length >= 2) state.marks = state.marks.filter((m) => m.tool !== 'horizon');
        state.marks.push({ tool: 'horizon', ...pt });
      }
      repaint();
      renderReadout();
      return;
    }

    // Landmark tool.
    state.marks.push({ tool: 'landmark', ...pt, name: '', x_world: undefined, z_world: undefined });
    repaint();
    renderReadout();
  });

  // Rubber band for the two-point tools.
  cv.addEventListener('pointermove', (e) => {
    if (!state.pending) return;
    const pt = toImage(e);
    if (!pt) return;
    state.pending._cx = pt.x;
    state.pending._cy = pt.y;
    repaint();
  });

  repaint();
  renderReadout();
}

/** Called by the scanner when a new image is loaded. */
export function resetForImage(imgData, width, height) {
  const cv = el('annoCanvas');
  if (cv) {
    cv.width = width || (imgData ? imgData.width : 0);
    cv.height = height || (imgData ? imgData.height : 0);
  }
  state.marks = [];
  state.pending = null;
  state.width = cv ? cv.width : 0;
  state.height = cv ? cv.height : 0;
  repaint();
  renderReadout();
}
