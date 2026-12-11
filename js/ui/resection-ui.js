/* ============================================================
   resection-ui.js — the landmark panel.

   Lets a user type in known landmarks and the angle each one appears
   at in their screenshot, then solves for their exact position.

   This is the one part of the site that produces exact coordinates
   without an F3 overlay, and it is honest about the geometry: two
   landmarks give a fix only if they are well separated in the frame,
   three or more give a proper least-squares fit with an error ellipse.
   ============================================================ */

import { solveFromBearings, solveLeastSquares, bearingBetween } from '../lib/resection.js';
import { pixelOffsetToBearing } from '../lib/resection.js';

const el = (id) => document.getElementById(id);

/** Read the landmark table into structured rows. */
function readMarks() {
  const rows = document.querySelectorAll('#lmRows .lm-row');
  const marks = [];
  rows.forEach((row) => {
    const name = row.querySelector('.lm-name').value.trim() || `landmark ${marks.length + 1}`;
    const x = parseFloat(row.querySelector('.lm-x').value);
    const z = parseFloat(row.querySelector('.lm-z').value);
    const px = parseFloat(row.querySelector('.lm-px').value);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    if (!Number.isFinite(px)) return;
    marks.push({ name, x, z, px });
  });
  return marks;
}

function addRow(seed = {}) {
  const wrap = el('lmRows');
  if (!wrap) return;
  const idx = wrap.children.length + 1;
  const row = document.createElement('div');
  row.className = 'lm-row';
  row.innerHTML = `
    <input class="lm-name" type="text" placeholder="name" value="${seed.name || ''}" aria-label="Landmark name">
    <input class="lm-x" type="number" step="any" placeholder="X" value="${seed.x ?? ''}" aria-label="Landmark X">
    <input class="lm-z" type="number" step="any" placeholder="Z" value="${seed.z ?? ''}" aria-label="Landmark Z">
    <input class="lm-px" type="number" step="any" placeholder="px" value="${seed.px ?? ''}" aria-label="Pixel offset from centre">
    <button class="lm-del" type="button" aria-label="Remove landmark">×</button>
  `;
  row.querySelector('.lm-del').addEventListener('click', () => {
    row.remove();
    renumber();
  });
  wrap.appendChild(row);
}

function renumber() {
  const wrap = el('lmRows');
  if (wrap) wrap.dataset.count = String(wrap.children.length);
}

function clearResult() {
  const out = el('lmOut');
  if (out) out.innerHTML = '';
}

function showError(msg) {
  const out = el('lmOut');
  if (!out) return;
  out.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'scan-warn';
  d.textContent = msg;
  out.appendChild(d);
}

function renderFix(fix, marks, focal, yaw, mode) {
  const out = el('lmOut');
  if (!out) return;
  out.innerHTML = '';

  const card = document.createElement('div');
  const good = fix.quality === 'excellent' || fix.quality === 'good';
  card.className = `verdict ${good ? 'verdict-exact' : 'verdict-partial'}`;

  const head = document.createElement('div');
  head.className = 'verdict-head';
  head.innerHTML = `<span class="verdict-kind"><i class="dot" style="background:${good ? 'var(--lime)' : 'var(--amber)'};box-shadow:0 0 8px ${good ? 'var(--lime)' : 'var(--amber)'}"></i>${mode === 'lsq' ? 'LEAST-SQUARES FIX' : 'RESECTION FIX'}</span>
    <span>${marks.length} landmarks</span>`;
  card.appendChild(head);

  const body = document.createElement('div');
  body.className = 'verdict-body';

  const coord = document.createElement('div');
  coord.className = 'coord-line';
  coord.innerHTML = `<span class="lbl">Your position (X / Z)</span>` +
    `${fix.x.toFixed(1)}<span class="sep"> / </span>${fix.z.toFixed(1)}`;
  body.appendChild(coord);

  const radius = mode === 'lsq' ? fix.radius95 : null;
  const stat = document.createElement('p');
  stat.className = 'verdict-sub';
  stat.innerHTML = mode === 'lsq'
    ? `95% confidence radius <code>${radius.toFixed(1)} blocks</code> · RMS angular error <code>${fix.rmsDeg.toFixed(3)}°</code>`
    : `Ray separation <code>${fix.rayAngle.toFixed(1)}°</code> · conditioning <code>${fix.condition.toFixed(2)}</code> (${fix.quality})`;
  body.appendChild(stat);
  card.appendChild(body);

  const rows = [
    ['Camera yaw', `${yaw.toFixed(1)}°`],
    ['Focal length', `${focal.toFixed(0)} px`],
  ];
  if (mode === 'lsq' && fix.ellipse) {
    rows.push(['Error ellipse', `${fix.ellipse.semiMajor.toFixed(1)} × ${fix.ellipse.semiMinor.toFixed(1)} blocks`]);
  }
  if (mode !== 'lsq') rows.push(['Residual', `${fix.residual.toFixed(4)}°`]);

  const ev = document.createElement('div');
  ev.style.padding = '0 16px 16px';
  const table = document.createElement('div');
  table.className = 'evidence';
  for (const [k, v] of rows) {
    const r = document.createElement('div');
    r.className = 'ev-row';
    r.innerHTML = `<span class="ev-key">${k}</span><span class="ev-val"><code>${v}</code></span>`;
    table.appendChild(r);
  }
  ev.appendChild(table);
  card.appendChild(ev);

  // Verdict text
  const verdict = document.createElement('div');
  verdict.style.cssText = 'padding:0 16px 16px';
  const note = document.createElement('div');
  note.className = good ? 'conf-note' : 'scan-warn';
  note.textContent = good
    ? 'Landmark geometry is sound. This is a real fix, not an estimate.'
    : mode === 'lsq'
      ? 'The error radius is large — the landmarks are bunched together in the frame, which makes angles hard to pin down.'
      : 'These two landmarks are nearly in line with you. Move until they are clearly separated in the frame, or add a third landmark.';
  verdict.appendChild(note);
  card.appendChild(verdict);

  // Copy the /tp
  const actions = document.createElement('div');
  actions.style.cssText = 'padding:0 16px 16px';
  const btn = document.createElement('button');
  btn.className = 'btn btn-sm';
  btn.textContent = 'Copy coordinates';
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(`${fix.x.toFixed(1)} ${fix.z.toFixed(1)}`);
      btn.textContent = 'Copied ✓';
    } catch { btn.textContent = 'Copy failed'; }
    setTimeout(() => { btn.textContent = 'Copy coordinates'; }, 1500);
  });
  actions.appendChild(btn);
  card.appendChild(actions);

  out.appendChild(card);
}

function solve() {
  const marks = readMarks();
  const focal = parseFloat(el('lmFocal')?.value);
  const yaw = parseFloat(el('lmYaw')?.value);

  if (marks.length < 2) return showError('Enter at least two landmarks with X, Z and a pixel offset.');
  if (!Number.isFinite(focal) || focal <= 0) return showError('Focal length must be a positive number.');
  if (!Number.isFinite(yaw)) return showError('Enter your camera yaw (0–360).');

  // pixel offset -> signed bearing offset
  const offsets = marks.map((m) => pixelOffsetToBearing(m.px, focal));

  if (marks.length === 2) {
    const fix = solveFromBearings(
      marks.map((m) => ({ x: m.x, z: m.z })), offsets, yaw
    );
    if (!fix.ok) return showError(fix.reason);
    return renderFix(fix, marks, focal, yaw, 'two');
  }

  const camBearing = ((yaw + 180) % 360 + 360) % 360;
  const bearings = offsets.map((o) => ((camBearing + o) % 360 + 360) % 360);
  const fix = solveLeastSquares(marks.map((m) => ({ x: m.x, z: m.z })), bearings);
  if (!fix.ok) return showError(fix.reason);
  return renderFix(fix, marks, focal, yaw, 'lsq');
}

/** Load a worked example so the panel is never an empty puzzle. */
function loadExample() {
  const wrap = el('lmRows');
  if (!wrap) return;
  wrap.innerHTML = '';
  // A realistic scenario: you know spawn and your old base, you are
  // somewhere south-east of both, and they appear either side of centre.
  // A consistent scenario: standing at roughly (-600, 920) facing
  // bearing 60°, all three landmarks fall inside a 70° field of view.
  // Every landmark here is IN FRONT of the camera — a landmark behind
  // you cannot be given a pixel offset at all.
  addRow({ name: 'spawn', x: 0, z: 0, px: -354 });
  addRow({ name: 'old base', x: 640, z: 480, px: 129 });
  addRow({ name: 'tower', x: -220, z: 900, px: 356 });
  el('lmFocal').value = '700';
  el('lmYaw').value = '240';
  renumber();
  solve();
}

export function setupResection() {
  const addBtn = el('lmAdd');
  const solveBtn = el('lmSolve');
  const demoBtn = el('lmDemo');
  const wrap = el('lmRows');
  if (!wrap) return;

  // Start with two empty rows so the shape of the input is obvious.
  addRow();
  addRow();
  renumber();

  if (addBtn) addBtn.addEventListener('click', () => { addRow(); renumber(); clearResult(); });
  if (solveBtn) solveBtn.addEventListener('click', solve);
  if (demoBtn) demoBtn.addEventListener('click', loadExample);

  // Clear the result whenever the inputs change.
  wrap.addEventListener('input', clearResult);
  for (const id of ['lmFocal', 'lmYaw']) {
    const node = el(id);
    if (node) node.addEventListener('input', clearResult);
  }
}
