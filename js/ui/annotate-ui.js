/* ============================================================
   annotate-ui.js — draw on the screenshot, get the maths.

   The canvas is an overlay drawn on top of the preview. Marks are kept
   in image-pixel coordinates so zooming and scrolling cannot corrupt
   them. All the actual geometry is in lib/annotate.js; this file only
   captures clicks and paints the read-out.
   ============================================================ */

import { analyseDrawing, analyseBox, TOOLS, focalFromVerticalFov } from '../lib/annotate.js';
import { scanImage, sceneComposition } from '../lib/regions.js';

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
  imgData: null,      // the pixels, so the vision scan can read them
  found: [],          // objects the scan put boxes around
  scanning: false,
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
/**
 * Run the vision pass over the whole image.
 *
 * This is the "look at the picture" button: it segments the frame, keeps
 * the things that are actually things, and boxes each one with its name
 * and measured size.
 */
export function runVisionScan() {
  if (!state.imgData) {
    const out = el('annoOut');
    if (out) out.innerHTML = '<div class="scan-warn">Load an image first — there is nothing to look at.</div>';
    return { ok: false, reason: 'no image' };
  }
  state.scanning = true;
  const cam = { focal: state.focal };
  const res = scanImage(state.imgData, null, { camera: cam, maxObjects: 12 });
  state.scanning = false;

  if (!res.ok) {
    const out = el('annoOut');
    if (out) out.innerHTML = `<div class="scan-warn">${res.reason}</div>`;
    return res;
  }

  state.found = res.objects;
  // Switch to the scan view: a found object is not a user mark, so it is
  // kept in its own list and repainted from there.
  repaint();
  renderReadout();
  return res;
}

/** Fast repaint during a drag: only the box layer changes. */
function renderBoxOverlay() {
  repaint();
}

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

  // Objects the vision scan found, each boxed and named.
  for (const o of state.found) {
    const b = o.box;
    const w = b.x2 - b.x1, h = b.y2 - b.y1;
    // Confidence drives the border: solid when sure, dashed when not.
    ctx.strokeStyle = o.confidence > 0.6 ? '#8ef2b0' : '#f2c46b';
    ctx.lineWidth = 2;
    ctx.setLineDash(o.confidence > 0.6 ? [] : [5, 4]);
    ctx.strokeRect(b.x1, b.y1, w, h);
    ctx.setLineDash([]);

    // Corner ticks so the box reads as a measuring frame.
    const t = Math.min(16, w / 4, h / 4);
    ctx.strokeStyle = 'rgba(142,242,176,.55)';
    ctx.lineWidth = 1;
    [[b.x1, b.y1, 1, 1], [b.x2, b.y1, -1, 1], [b.x1, b.y2, 1, -1], [b.x2, b.y2, -1, -1]]
      .forEach(([cx0, cy0, sx0, sy0]) => {
        ctx.beginPath();
        ctx.moveTo(cx0 + sx0 * t, cy0); ctx.lineTo(cx0, cy0); ctx.lineTo(cx0, cy0 + sy0 * t);
        ctx.stroke();
      });

    // Label plate above the box.
    const label = o.kind;
    ctx.font = '600 11px ui-monospace, monospace';
    const tw = ctx.measureText(label).width;
    const ly = Math.max(0, b.y1 - 18);
    ctx.fillStyle = 'rgba(6,10,13,.88)';
    ctx.fillRect(b.x1, ly, tw + 12, 17);
    ctx.fillStyle = o.confidence > 0.6 ? '#8ef2b0' : '#f2c46b';
    ctx.fillText(label, b.x1 + 6, ly + 12);
  }

  // Saved measurement boxes, each labelled with what it measured.
  const boxes = (state.boxes || []).slice();
  if (state.dragBox) boxes.push(state.dragBox);
  for (const b of boxes) {
    const x1 = Math.min(b.x1, b.x2), y1 = Math.min(b.y1, b.y2);
    const w = Math.abs(b.x2 - b.x1), h = Math.abs(b.y2 - b.y1);
    ctx.strokeStyle = '#9b8cff';
    ctx.lineWidth = 2;
    ctx.strokeRect(x1, y1, w, h);
    // Corner ticks, so the box reads as a measuring frame rather than a crop.
    ctx.strokeStyle = '#9b8cff88';
    ctx.lineWidth = 1;
    const t = Math.min(14, w / 4, h / 4);
    [[x1, y1, 1, 1], [x1 + w, y1, -1, 1], [x1, y1 + h, 1, -1], [x1 + w, y1 + h, -1, -1]]
      .forEach(([cx0, cy0, sx0, sy0]) => {
        ctx.beginPath();
        ctx.moveTo(cx0 + sx0 * t, cy0); ctx.lineTo(cx0, cy0); ctx.lineTo(cx0, cy0 + sy0 * t);
        ctx.stroke();
      });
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
  const boxes = state.boxes || [];
  // Scan results count as content. Omitting them here made the empty-state
  // overwrite the scan read-out on the very next repaint, so the scanner
  // appeared to find nothing even when it had.
  const hasAnything = drawing.landmarks.length || drawing.horizon || drawing.sun ||
    boxes.length || state.found.length;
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

  /* ---- what the vision pass saw ---- */
  if (state.found.length) {
    const head = document.createElement('div');
    head.className = 'ev-key';
    head.style.marginBottom = '10px';
    head.textContent = `Scanner found ${state.found.length} object${state.found.length === 1 ? '' : 's'}`;
    out.appendChild(head);

    // Composition line: what the frame is mostly made of.
    const comp = sceneComposition(state.imgData);
    if (comp.ok && comp.kinds.length) {
      const mix = comp.kinds.slice(0, 4)
        .map((k) => `${k.kind} ${(k.fraction * 100).toFixed(0)}%`).join(' · ');
      const line = document.createElement('div');
      line.className = 'measure-note';
      line.style.marginBottom = '12px';
      line.textContent = `Composition by area: ${mix}`;
      out.appendChild(line);
    }

    state.found.forEach((o, i) => {
      const m = o.measurement;
      const card = document.createElement('div');
      card.className = 'measure-card';
      let html = `<div class="measure-title">Object ${i + 1} · ${o.kind}` +
        ` <span style="color:${o.confidence > 0.6 ? 'var(--lime)' : 'var(--amber)'}">` +
        `${(o.confidence * 100).toFixed(0)}%</span></div>`;
      html += `<div class="measure-row"><span>Box</span><code>${Math.round(o.widthPx)}×${Math.round(o.heightPx)} px</code></div>`;
      html += `<div class="measure-row"><span>Fills its box</span><code>${(o.fill * 100).toFixed(0)}%</code></div>`;
      if (m && m.angular) {
        html += `<div class="measure-row"><span>Angular size</span><code>${m.angular.thetaH.toFixed(1)}° × ${m.angular.thetaV.toFixed(1)}°</code></div>`;
      }
      if (m && m.atGroundSize) {
        html += `<div class="measure-row"><span>Distance</span><code>${m.atGroundSize.distance.toFixed(1)} blocks</code></div>`;
        html += `<div class="measure-row win"><span>Size</span><code>${m.atGroundSize.blocksWide.toFixed(1)} × ${m.atGroundSize.blocksTall.toFixed(1)} blocks</code></div>`;
        if (m.snap && m.snap.plausible) {
          html += `<div class="measure-row"><span>Whole blocks</span><code>${m.snap.blocks}</code></div>`;
        }
      } else if (m) {
        html += `<div class="measure-row dim"><span>Distance</span><code>not on the ground</code></div>`;
        html += `<div class="measure-note">${m.groundReason || 'box does not meet the ground plane'}</div>`;
      }
      card.innerHTML = html;
      out.appendChild(card);
    });
  }

  /* ---- measurement boxes come first: they answer "how big is that?" ---- */
  if (boxes.length) {
    const boxHead = document.createElement('div');
    boxHead.className = 'ev-key';
    boxHead.style.marginBottom = '10px';
    boxHead.textContent = boxes.length === 1 ? 'Measured shape' : `Measured shapes (${boxes.length})`;
    out.appendChild(boxHead);

    boxes.forEach((b, i) => {
      const m = analyseBox(b, p);
      const card = document.createElement('div');
      card.className = 'measure-card';
      if (!m.ok) {
        card.innerHTML = `<div class="scan-warn">${m.reason}</div>`;
        out.appendChild(card);
        return;
      }
      const mm = m.measurement;
      const a = mm.angular;

      // The angular size is exact. Everything below it is conditional,
      // and the card is laid out to make that obvious.
      let html = `<div class="measure-title">Shape ${i + 1} · ${Math.round(a.widthPx)}×${Math.round(a.heightPx)} px</div>`;
      html += `<div class="measure-row"><span>Angular size</span><code>${a.thetaH.toFixed(2)}° × ${a.thetaV.toFixed(2)}°</code></div>`;
      html += `<div class="measure-note">exact from the pixels and the focal length — no distance needed</div>`;
      html += `<div class="measure-row"><span>Aspect</span><code>${a.aspect.toFixed(2)} : 1</code></div>`;

      if (mm.atGround) {
        const s = mm.atGroundSize;
        html += `<div class="measure-row"><span>Distance (ground)</span><code>${s.distance.toFixed(1)} blocks</code></div>`;
        html += `<div class="measure-row"><span>Size in blocks</span><code>${s.blocksWide.toFixed(2)} × ${s.blocksTall.toFixed(2)}</code></div>`;
        html += `<div class="measure-note">±${s.blocksPerPx.toFixed(2)} blocks per pixel of click error</div>`;
        if (mm.snap && mm.snap.plausible) {
          html += `<div class="measure-row win"><span>Snaps to</span><code>${mm.snap.blocks} block${mm.snap.blocks === 1 ? '' : 's'}</code></div>`;
        }
      } else {
        html += `<div class="measure-row dim"><span>Distance</span><code>unknown</code></div>`;
        html += `<div class="measure-note">${mm.groundReason || 'the box does not sit on the ground'}</div>`;
      }

      // Always show the dependence rather than one fabricated number.
      html += `<details class="measure-details"><summary>Size at each distance</summary><div class="measure-scale">`;
      for (const s of mm.scaling) {
        html += `<span><code>${s.distance}b</code> → ${s.blocks.toFixed(2)}</span>`;
      }
      html += `</div><p class="measure-note">Blocks tall, if the shape were at that distance.</p></details>`;

      card.innerHTML = html;
      out.appendChild(card);
    });
  }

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
  // "scan" is an ACTION, not a drawing mode: clicking it runs the vision
  // pass immediately and leaves the previous tool armed, because after
  // scanning you usually want to keep drawing.
  if (key === 'scan') {
    runVisionScan();
    const hint = el('annoHint');
    const t = TOOLS.find((x) => x.key === 'scan');
    if (hint && t) hint.textContent = t.hint;
    return;
  }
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
      // Minecraft's slider is VERTICAL. Read it that way.
      const fovV = parseFloat(fovSel.value);
      const height = cv.height || 859;
      state.focal = focalFromVerticalFov(fovV, height);
      const f = el('annoFocal');
      if (f) f.value = state.focal.toFixed(0);
      renderReadout();
    });
  }

  const clearBtn = el('annoClear');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      state.marks = [];
      state.boxes = [];
      state.found = [];
      state.pending = null;
      state.dragBox = null;
      repaint();
      renderReadout();
    });
  }

  const undoBtn = el('annoUndo');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => {
      if (state.boxes && state.boxes.length) state.boxes.pop();
      else state.marks.pop();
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
    if (state.pending) {
      const pt = toImage(e);
      if (!pt) return;
      state.pending._cx = pt.x;
      state.pending._cy = pt.y;
      repaint();
    }
    // Box tool: dragging paints the rectangle live.
    if (state.dragging && state.tool === 'box') {
      const pt = toImage(e);
      if (!pt) return;
      state.dragBox = { x1: state.dragging.x, y1: state.dragging.y, x2: pt.x, y2: pt.y };
      renderBoxOverlay();
    }
  });

  // Box drag start.
  cv.addEventListener('pointerdown', (e) => {
    if (state.tool !== 'box') return;
    const pt = toImage(e);
    if (!pt) return;
    e.preventDefault();
    state.dragging = pt;
    state.dragBox = { x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    renderBoxOverlay();
  });

  // Box drag end.
  window.addEventListener('pointerup', () => {
    if (!state.dragging) return;
    const b = state.dragBox;
    state.dragging = null;
    if (!b || Math.abs(b.x2 - b.x1) < 4 || Math.abs(b.y2 - b.y1) < 4) {
      state.dragBox = null;
      repaint();
      return;
    }
    state.boxes = state.boxes || [];
    state.boxes.push(b);
    state.dragBox = null;
    renderBoxOverlay();
    renderReadout();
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
  // Keep the pixels: the vision scan has to read them, and re-deriving
  // them from the canvas would lose the original frame's colour.
  state.imgData = imgData || null;
  state.found = [];
  state.marks = [];
  state.pending = null;
  state.width = cv ? cv.width : 0;
  state.height = cv ? cv.height : 0;
  // Default the focal length from the actual frame and the slider.
  if (state.height) {
    const fovSel = el('annoFov');
    const fovV = fovSel ? parseFloat(fovSel.value) : 70;
    state.focal = focalFromVerticalFov(fovV, state.height);
    const fEl = el('annoFocal');
    if (fEl) fEl.value = state.focal.toFixed(0);
  }
  repaint();
  renderReadout();
}
